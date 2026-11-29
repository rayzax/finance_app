import { FieldPath } from '@google-cloud/firestore';
import { audit } from './audit';
import { db, FINANCE_COLLECTIONS, rawCol, type FinanceCollection } from './db';
import { HOME_ENV_ID, HOME_ENV_NAME, type EnvironmentStore } from './environments';
import { ID_SEP } from './envRepo';
import { modeOrSandbox } from './plaid';
import type { Role, UserDoc } from './users';

/**
 * One-time migration from the single shared household to environments. Idempotent: safe to run twice, concurrently, or
 * after a crash halfway.
 *
 *  - Fresh install (no users, no data, no environments): nothing to do (bootstrap login creates "Home").
 *  - Otherwise, creates the environment "Home" (fixed id `home`, create-if-absent), then
 *      1. gives every user without `memberships` a membership in Home carrying their old global role, sets
 *         `lastEnvId`, and marks the bootstrap user (BOOTSTRAP_ADMIN_USERNAME; failing that the oldest admin) as the
 *         platform owner. The legacy `role` field is left in place, unused;
 *      2. stamps `envId: "home"` on every finance document that has none (batched, <= 500 writes per batch);
 *         snapshots, merchantRules and settings, whose ids were not globally unique (date, merchant, "budgets"), are
 *         moved to `home__<id>` (copy + delete);
 *      3. records `migration.completedAt` on the Home environment, after which startup only reads that one document.
 *  - If environments exist but none is the migrated Home, someone created them by hand: nothing is touched.
 */
export type MigrationStatus = 'fresh' | 'already_done' | 'skipped_envs_exist' | 'migrated';
export interface MigrationResult { status: MigrationStatus; counts: Record<string, number> }

const PAGE = 500;
const MOVED: ReadonlySet<FinanceCollection> = new Set(['snapshots', 'merchantRules', 'settings']);

async function* pages(c: { orderBy: (f: FieldPath) => FirebaseFirestore.Query }): AsyncGenerator<FirebaseFirestore.QueryDocumentSnapshot[]> {
  let last: string | undefined;
  for (;;) {
    let q = c.orderBy(FieldPath.documentId()).limit(PAGE);
    if (last !== undefined) q = q.startAfter(last);
    const snap = await q.get();
    if (snap.empty) return;
    yield snap.docs;
    if (snap.size < PAGE) return;
    last = snap.docs[snap.docs.length - 1].id;
  }
}

const hasEnv = (d: FirebaseFirestore.QueryDocumentSnapshot) => typeof d.data().envId === 'string' && d.data().envId !== '';

async function countUnstamped(name: FinanceCollection): Promise<number> {
  let n = 0;
  for await (const docs of pages(rawCol[name]() as never)) n += docs.filter((d) => !hasEnv(d)).length;
  return n;
}

async function stamp(name: FinanceCollection, envId: string): Promise<number> {
  let n = 0;
  const coll = rawCol[name]();
  for await (const docs of pages(coll as never)) {
    const legacy = docs.filter((d) => !hasEnv(d));
    if (!legacy.length) continue;
    const moved = MOVED.has(name);
    // A moved doc costs two writes, so keep every batch within 500 operations.
    const per = moved ? PAGE / 2 : PAGE;
    for (let i = 0; i < legacy.length; i += per) {
      const batch = db().batch();
      for (const d of legacy.slice(i, i + per)) {
        if (moved) {
          batch.set(coll.doc(`${envId}${ID_SEP}${d.id}`), { ...d.data(), envId });
          batch.delete(d.ref);
        } else {
          batch.set(d.ref, { envId }, { merge: true });
        }
      }
      await batch.commit();
    }
    n += legacy.length;
  }
  return n;
}

export async function runMigration(deps: { envStore: EnvironmentStore; now: () => number; bootstrapUsername: string }): Promise<MigrationResult> {
  const { envStore } = deps;
  const home = await envStore.get(HOME_ENV_ID);
  if (home?.migration?.completedAt) return { status: 'already_done', counts: {} };
  const envs = await envStore.list();
  if (envs.length > 0 && !home) return { status: 'skipped_envs_exist', counts: {} };

  const userSnap = await rawCol.users().get();
  const legacyUsers = userSnap.docs.filter((d) => (d.data() as Partial<UserDoc>).memberships === undefined);
  const unstamped: Record<string, number> = {};
  for (const name of FINANCE_COLLECTIONS) unstamped[name] = await countUnstamped(name);
  const hasLegacyData = Object.values(unstamped).some((n) => n > 0);

  if (!home && !legacyUsers.length && !hasLegacyData && userSnap.empty) return { status: 'fresh', counts: {} };

  const env = await envStore.create(HOME_ENV_NAME, null, new Date(deps.now()), HOME_ENV_ID, 'sandbox'); // pre-environment data is sandbox data
  const counts: Record<string, number> = {};

  // ---- users ----
  const everyone = userSnap.docs.map((d) => ({ id: d.id, ref: d.ref, data: d.data() as Partial<UserDoc> & { createdAt?: string } }));
  const ownerAlready = everyone.some((u) => u.data.platformOwner === true);
  let ownerId: string | undefined;
  if (!ownerAlready) {
    ownerId = everyone.find((u) => u.data.username === deps.bootstrapUsername)?.id;
    ownerId ??= everyone
      .filter((u) => u.data.role === 'admin')
      .sort((a, b) => String(a.data.createdAt).localeCompare(String(b.data.createdAt)))[0]?.id;
  }
  const legacyIds = new Set(legacyUsers.map((d) => d.id));
  let userWrites = 0;
  for (let i = 0; i < everyone.length; i += PAGE) {
    const batch = db().batch();
    let ops = 0;
    for (const u of everyone.slice(i, i + PAGE)) {
      const patch: Partial<UserDoc> = {};
      if (legacyIds.has(u.id)) {
        const role: Role = u.data.role === 'admin' ? 'admin' : 'member';
        patch.memberships = { [env.id]: role };
        patch.lastEnvId = env.id;
        patch.platformOwner = u.id === ownerId;
      } else if (u.id === ownerId) {
        patch.platformOwner = true;
      }
      if (Object.keys(patch).length) { batch.set(u.ref, patch, { merge: true }); ops++; }
    }
    if (ops) { await batch.commit(); userWrites += ops; }
  }
  counts.users = userWrites;

  // ---- finance documents ----
  for (const name of FINANCE_COLLECTIONS) counts[name] = await stamp(name, env.id);

  await envStore.update(env.id, { migration: { completedAt: new Date(deps.now()).toISOString(), counts } });
  audit('env_migrated', { envId: env.id, envName: env.name, changes: Object.entries(counts).map(([k, v]) => `${k}:${v}`) });
  return { status: 'migrated', counts };
}

/**
 * Per-environment Plaid mode migration. Idempotent and safe to run concurrently or repeatedly (every start runs it):
 *  1. every environment without `plaidMode` gets `sandbox` (written only if still missing, in a transaction). Today's
 *     only environment, "Home", holds sandbox data; real environments are created afterwards with `production`;
 *  2. every item without `plaidMode` is stamped with its environment's mode, so the item is self-describing from then on.
 * When everything is already stamped this costs one read of the environments and of the items.
 */
export interface PlaidModeMigrationResult { environments: number; items: number }

export async function migratePlaidModes(envStore: EnvironmentStore): Promise<PlaidModeMigrationResult> {
  let environments = 0;
  const modes = new Map<string, ReturnType<typeof modeOrSandbox>>();
  for (const env of await envStore.list()) {
    if (!env.plaidMode && (await envStore.ensurePlaidMode(env.id, 'sandbox'))) environments++;
  }
  for (const env of await envStore.list()) modes.set(env.id, modeOrSandbox(env));

  let items = 0;
  for await (const docs of pages(rawCol.items() as never)) {
    const todo = docs.filter((d) => {
      const x = d.data();
      return !x.plaidMode && typeof x.envId === 'string' && modes.has(x.envId);
    });
    for (let i = 0; i < todo.length; i += PAGE) {
      const batch = db().batch();
      for (const d of todo.slice(i, i + PAGE)) batch.set(d.ref, { plaidMode: modes.get(d.data().envId) }, { merge: true });
      await batch.commit();
    }
    items += todo.length;
  }
  if (environments || items) audit('env_migrated', { changes: [`plaidMode:environments:${environments}`, `plaidMode:items:${items}`] });
  return { environments, items };
}
