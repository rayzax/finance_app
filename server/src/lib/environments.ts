import { randomBytes } from 'node:crypto';
import { db, rawCol } from './db';
import { countEnvItems } from './envRepo';
import { modeOrSandbox, plaidConfigured, type PlaidMode } from './plaid';

/** `environments/{envId}`: one per household. Members live on the user docs (`memberships`). */
export interface EnvironmentDoc {
  name: string;
  createdAt: string;
  createdBy: string | null;
  /**
   * Which Plaid environment this household links banks in. New environments are `production`; the migration gives every
   * environment without one `sandbox` (the original "Home" holds sandbox data). Absent only before that migration ran.
   */
  plaidMode?: PlaidMode;
  /** Set on the "Home" environment created from pre-environment data; the migration reads and writes it. */
  migration?: { completedAt: string | null; counts?: Record<string, number> };
}
export type StoredEnvironment = EnvironmentDoc & { id: string };

/** The fixed id of the first environment (migrated data, or the fresh-install bootstrap), so concurrent starts cannot create two. */
export const HOME_ENV_ID = 'home';
export const HOME_ENV_NAME = 'Home';
export const ENV_NAME_MAX = 60;

export interface EnvironmentStore {
  list(): Promise<StoredEnvironment[]>;
  get(id: string): Promise<StoredEnvironment | undefined>;
  /** With a fixed `id` this is create-if-absent and returns the existing document when there is one. */
  create(name: string, createdBy: string | null, now: Date, id?: string, plaidMode?: PlaidMode): Promise<StoredEnvironment>;
  /** Set `plaidMode` only if the document has none. True when it was written. Safe to run concurrently. */
  ensurePlaidMode(id: string, mode: PlaidMode): Promise<boolean>;
  update(id: string, patch: Partial<EnvironmentDoc>): Promise<StoredEnvironment | undefined>;
  remove(id: string): Promise<boolean>;
}

const sorted = (l: StoredEnvironment[]) => l.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name));

export class FirestoreEnvironmentStore implements EnvironmentStore {
  async list() {
    const snap = await rawCol.environments().get();
    return sorted(snap.docs.map((d) => ({ id: d.id, ...(d.data() as EnvironmentDoc) })));
  }
  async get(id: string) {
    const d = await rawCol.environments().doc(id).get();
    return d.exists ? { id: d.id, ...(d.data() as EnvironmentDoc) } : undefined;
  }
  async create(name: string, createdBy: string | null, now: Date, id = randomBytes(12).toString('hex'), plaidMode: PlaidMode = 'production') {
    const doc: EnvironmentDoc = { name, createdAt: now.toISOString(), createdBy, plaidMode };
    const ref = rawCol.environments().doc(id);
    const out = await db().runTransaction(async (tx) => {
      const cur = await tx.get(ref);
      if (cur.exists) return { id, ...(cur.data() as EnvironmentDoc) };
      tx.set(ref, doc);
      return { id, ...doc };
    });
    return out;
  }
  async ensurePlaidMode(id: string, mode: PlaidMode) {
    const ref = rawCol.environments().doc(id);
    return db().runTransaction(async (tx) => {
      const cur = await tx.get(ref);
      if (!cur.exists || (cur.data() as EnvironmentDoc).plaidMode) return false;
      tx.set(ref, { plaidMode: mode }, { merge: true });
      return true;
    });
  }
  async update(id: string, patch: Partial<EnvironmentDoc>) {
    const ref = rawCol.environments().doc(id);
    if (!(await ref.get()).exists) return undefined;
    await ref.set(patch, { merge: true });
    return this.get(id);
  }
  async remove(id: string) {
    const ref = rawCol.environments().doc(id);
    if (!(await ref.get()).exists) return false;
    await ref.delete();
    return true;
  }
}

export class MemoryEnvironmentStore implements EnvironmentStore {
  envs = new Map<string, EnvironmentDoc>();
  async list() { return sorted([...this.envs.entries()].map(([id, e]) => ({ id, ...structuredClone(e) }))); }
  async get(id: string) { const e = this.envs.get(id); return e ? { id, ...structuredClone(e) } : undefined; }
  async create(name: string, createdBy: string | null, now: Date, id = randomBytes(12).toString('hex'), plaidMode: PlaidMode = 'production') {
    const cur = this.envs.get(id);
    if (cur) return { id, ...structuredClone(cur) };
    const doc: EnvironmentDoc = { name, createdAt: now.toISOString(), createdBy, plaidMode };
    this.envs.set(id, doc);
    return { id, ...structuredClone(doc) };
  }
  async ensurePlaidMode(id: string, mode: PlaidMode) {
    const cur = this.envs.get(id);
    if (!cur || cur.plaidMode) return false;
    this.envs.set(id, { ...cur, plaidMode: mode });
    return true;
  }
  async update(id: string, patch: Partial<EnvironmentDoc>) {
    const cur = this.envs.get(id);
    if (!cur) return undefined;
    this.envs.set(id, { ...cur, ...patch });
    return this.get(id);
  }
  async remove(id: string) { return this.envs.delete(id); }
}

/** The effective mode of an environment document (a missing one means sandbox, as the migration would set). */
export const envPlaidMode = (e: { plaidMode?: PlaidMode } | undefined | null): PlaidMode => modeOrSandbox(e);

/** What the web needs to know about an environment's Plaid mode: the mode, and whether linking can work right now. */
export const envPlaidInfo = (e: { plaidMode?: PlaidMode }) => ({ plaidMode: envPlaidMode(e), plaidAvailable: plaidConfigured(envPlaidMode(e)) });

export type SetModeResult = { ok: true; env: StoredEnvironment; changed: boolean } | { ok: false; reason: 'not_found' | 'has_items' };

/**
 * Change an environment's Plaid mode. Allowed only while it has no linked items: an item lives in one Plaid
 * environment, so flipping the mode under existing items would strand them. Shared by the platform route and the CLI.
 * (The check and the write are not atomic; the only writer of items is a signed-in member linking a bank, and the owner
 * flipping the mode at that exact moment is not something worth a transaction.)
 */
export async function setEnvPlaidMode(envStore: EnvironmentStore, id: string, mode: PlaidMode): Promise<SetModeResult> {
  const env = await envStore.get(id);
  if (!env) return { ok: false, reason: 'not_found' };
  if (envPlaidMode(env) === mode && env.plaidMode) return { ok: true, env, changed: false };
  if ((await countEnvItems(id)) > 0) return { ok: false, reason: 'has_items' };
  const updated = await envStore.update(id, { plaidMode: mode });
  return updated ? { ok: true, env: updated, changed: true } : { ok: false, reason: 'not_found' };
}
