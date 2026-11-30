import type { Transaction as PlaidTx, RemovedTransaction, AccountBase } from 'plaid';
import { db, AccountDoc, ItemDoc, TransactionDoc, TransactionCounterparty } from './db';
import { loadCategories } from './categoryLoader';
import { EnvRepo, findItemAnyEnv, listAllItems } from './envRepo';
import { decryptToken } from './crypto';
import { modeOrSandbox, plaid, plaidErrorCode, logPlaidError, PlaidNotConfiguredError, type PlaidMode } from './plaid';
import { accountGroup, BUILTIN_SET, CategorySet, mapCategory, normalizeMerchant, GROUP_ORDER, LIABILITY_GROUPS, Group } from './categories';
import { monthOf, todayStr } from './dates';
import { refreshHistorySafe } from './history';

const MUTATION_ERROR = 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION';
const BATCH_LIMIT = 400;
const MAX_SYNC_TRIES = 3;

export interface SyncPage {
  added: PlaidTx[];
  modified: PlaidTx[];
  removed: RemovedTransaction[];
  next_cursor: string;
  has_more: boolean;
}
export type FetchPage = (cursor: string | undefined) => Promise<SyncPage>;

export interface Changes {
  added: PlaidTx[];
  modified: PlaidTx[];
  removed: RemovedTransaction[];
  nextCursor: string;
}

/**
 * Page through /transactions/sync until has_more is false. If Plaid reports a mutation
 * during pagination, restart from the ORIGINAL cursor (up to `maxTries` attempts).
 */
export async function collectChanges(
  fetchPage: FetchPage,
  startCursor: string | null | undefined,
  maxTries = MAX_SYNC_TRIES,
  errorCode: (e: unknown) => string | undefined = plaidErrorCode,
): Promise<Changes> {
  for (let attempt = 1; ; attempt++) {
    try {
      const out: Changes = { added: [], modified: [], removed: [], nextCursor: startCursor ?? '' };
      let cursor: string | undefined = startCursor || undefined;
      for (;;) {
        const page = await fetchPage(cursor);
        out.added.push(...page.added);
        out.modified.push(...page.modified);
        out.removed.push(...page.removed);
        cursor = page.next_cursor;
        out.nextCursor = page.next_cursor;
        if (!page.has_more) return out;
      }
    } catch (e) {
      if (errorCode(e) === MUTATION_ERROR && attempt < maxTries) continue;
      throw e;
    }
  }
}

export type WriteOp =
  | { type: 'set'; ref: FirebaseFirestore.DocumentReference; data: object; merge?: boolean }
  | { type: 'delete'; ref: FirebaseFirestore.DocumentReference };

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export async function commitOps(ops: WriteOp[], size = BATCH_LIMIT): Promise<void> {
  for (const part of chunk(ops, size)) {
    const batch = db().batch();
    for (const op of part) {
      if (op.type === 'set') (op.merge ? batch.set(op.ref, op.data, { merge: true }) : batch.set(op.ref, op.data));
      else batch.delete(op.ref);
    }
    await batch.commit();
  }
}

const str = (v: unknown, max = 300): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
/** Only http(s) URLs are kept, so a stored value can never be a `javascript:` link. */
const url = (v: unknown): string | undefined => {
  const s = str(v, 500);
  if (!s) return undefined;
  try { return ['http:', 'https:'].includes(new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`).protocol) ? s : undefined; } catch { return undefined; }
};
const compact = <T extends object>(o: T): T | undefined => {
  const e = Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  return Object.keys(e).length ? (e as T) : undefined;
};

/** Pure: the optional Plaid details we keep. An explicit allow-list: payment_meta and coordinates are never copied. */
export function transactionDetails(tx: PlaidTx): Partial<TransactionDoc> {
  const t = tx as PlaidTx & Record<string, any>;
  const loc = t.location ?? {};
  const counterparties = (Array.isArray(t.counterparties) ? t.counterparties : []).slice(0, 5).map((c: any) => compact({
    name: str(c?.name, 120) ?? '', type: str(c?.type, 40), website: url(c?.website), logoUrl: url(c?.logo_url), confidenceLevel: str(c?.confidence_level, 40),
  })).filter((c: any) => c && c.name) as TransactionCounterparty[];
  const out: Partial<TransactionDoc> = {
    originalDescription: str(t.original_description),
    authorizedDate: str(t.authorized_date, 10),
    authorizedDatetime: str(t.authorized_datetime, 40),
    datetime: str(t.datetime, 40),
    paymentChannel: str(t.payment_channel, 40),
    location: compact({
      address: str(loc.address), city: str(loc.city, 100), region: str(loc.region, 100), postalCode: str(loc.postal_code, 20),
      country: str(loc.country, 10), storeNumber: str(loc.store_number, 40),
    }),
    website: url(t.website),
    merchantEntityId: str(t.merchant_entity_id, 100),
    pfcConfidence: str(t.personal_finance_category?.confidence_level, 40),
    counterparties: counterparties.length ? counterparties : undefined,
    checkNumber: str(t.check_number, 40),
    transactionCode: str(t.transaction_code, 40),
    pendingTransactionId: str(t.pending_transaction_id, 100),
    isoCurrencyCode: str(t.iso_currency_code, 10),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

/** Pure: build the Firestore doc for a Plaid transaction, keeping a hand-set category. */
export function buildTransactionDoc(
  tx: PlaidTx,
  ctx: { envId: string; itemId: string; existingUserCategory?: string | null; merchantRule?: string | null; now?: string; cats?: CategorySet },
): TransactionDoc {
  const pfc = tx.personal_finance_category;
  // Plaid's mapping lands in a built-in this environment may have deleted: follow its recorded reassignment.
  const mapped = (ctx.cats ?? BUILTIN_SET).resolve(mapCategory(pfc?.primary, pfc?.detailed));
  const userCategory = ctx.existingUserCategory || null;
  const category = userCategory || ctx.merchantRule || mapped;
  return {
    envId: ctx.envId,
    itemId: ctx.itemId,
    accountId: tx.account_id,
    date: tx.date,
    month: monthOf(tx.date),
    name: tx.name,
    merchantName: tx.merchant_name ?? null,
    amount: tx.amount,
    pfcPrimary: pfc?.primary ?? null,
    pfcDetailed: pfc?.detailed ?? null,
    category,
    userCategory,
    kind: (ctx.cats ?? BUILTIN_SET).kind(category),
    pending: tx.pending,
    logoUrl: tx.logo_url ?? tx.personal_finance_category_icon_url ?? null,
    updatedAt: ctx.now ?? new Date().toISOString(),
    ...transactionDetails(tx),
  };
}

// ---- locking / debounce -------------------------------------------------

const inFlight = new Map<string, Promise<SyncResult>>();
/** One run at a time per environment ('*' = the scheduled run over every environment). */
const allInFlight = new Map<string, Promise<void>>();
const lastManualSyncAt = new Map<string, number>();
export const SYNC_DEBOUNCE_MS = 60_000;

export interface SyncResult { itemId: string; status: ItemDoc['status']; added: number; modified: number; removed: number }

/**
 * Sync one item; concurrent calls for the same item share a single run. The environment comes from the stored item
 * (webhooks and the scheduler have no session), and every write below inherits it. Unknown or un-stamped items are a no-op.
 */
export function syncItem(itemId: string): Promise<SyncResult> {
  const running = inFlight.get(itemId);
  if (running) return running;
  const p = doSyncItem(itemId).finally(() => inFlight.delete(itemId));
  inFlight.set(itemId, p);
  return p;
}

/**
 * Sync every item of one environment (`envId`) or of all of them (scheduled run), then write the net-worth snapshot of
 * each environment that was synced. Concurrent calls with the same scope share one run.
 */
export function syncAll(envId?: string): Promise<void> {
  const key = envId ?? '*';
  const running = allInFlight.get(key);
  if (running) return running;
  const p = (async () => {
    const items = envId
      ? (await new EnvRepo(envId).items.list()).map((i) => ({ id: i.id, envId }))
      : await listAllItems();
    for (const it of items) await syncItem(it.id);
    const envIds = envId ? [envId] : [...new Set(items.map((i) => i.envId))];
    for (const e of envIds) {
      const repo = new EnvRepo(e);
      await writeSnapshot(repo);
      await refreshHistorySafe(repo);
    }
  })().finally(() => { allInFlight.delete(key); });
  allInFlight.set(key, p);
  return p;
}

/** For POST /api/sync: returns false (skipped) if this environment ran a manual sync within the debounce window. */
export function claimManualSync(envId: string, now = Date.now()): boolean {
  if (now - (lastManualSyncAt.get(envId) ?? 0) < SYNC_DEBOUNCE_MS) return false;
  lastManualSyncAt.set(envId, now);
  return true;
}
export function _resetSyncState(): void {
  inFlight.clear(); allInFlight.clear(); lastManualSyncAt.clear();
}

// ---- the sync itself ------------------------------------------------------

async function doSyncItem(itemId: string): Promise<SyncResult> {
  const result: SyncResult = { itemId, status: 'ok', added: 0, modified: 0, removed: 0 };
  const found = await findItemAnyEnv(itemId);
  if (!found) return result;
  const repo = new EnvRepo(found.envId);
  const itemRef = repo.items.ref(itemId);
  const item = found.item;
  const mode = modeOrSandbox(item); // the item's own Plaid environment, never the environment's current setting

  try {
    const accessToken = await decryptToken(item.accessTokenEnc);
    const accounts = await upsertAccounts(repo, itemId, item.institutionName, accessToken, mode);

    const changes = await collectChanges(
      async (cursor) => (await plaid(mode).transactionsSync({
        access_token: accessToken,
        cursor,
        count: 500,
        options: { include_personal_finance_category: true, include_original_description: true },
      })).data as unknown as SyncPage,
      item.cursor,
    );
    await applyChanges(repo, itemId, changes);
    result.added = changes.added.length;
    result.modified = changes.modified.length;
    result.removed = changes.removed.length;
    // Webhook-driven syncs (no snapshot run) still keep the net-worth history current once transactions arrive.
    if (result.added + result.modified + result.removed > 0) await refreshHistorySafe(repo);

    // Cursor is saved only after all writes succeeded.
    await itemRef.set({ cursor: changes.nextCursor }, { merge: true });

    await refreshRecurring(repo, itemId, accessToken, accounts, mode);

    await itemRef.set({ status: 'ok', error: null, lastSyncAt: new Date().toISOString() }, { merge: true });
    result.status = 'ok';
  } catch (e) {
    logPlaidError(`sync item ${itemId}`, e);
    const code = plaidErrorCode(e);
    if (e instanceof PlaidNotConfiguredError) {
      result.status = 'error';
      await itemRef.set({ status: 'error', error: 'Bank linking is not configured' }, { merge: true });
    } else if (code === 'ITEM_LOGIN_REQUIRED') {
      result.status = 'login_required';
      await itemRef.set({ status: 'login_required', error: 'Login required' }, { merge: true });
    } else {
      result.status = 'error';
      await itemRef.set({ status: 'error', error: code ? `Plaid error: ${code}` : 'Sync failed' }, { merge: true });
    }
  }
  return result;
}

async function upsertAccounts(repo: EnvRepo, itemId: string, institutionName: string, accessToken: string, mode: PlaidMode): Promise<string[]> {
  const res = await plaid(mode).accountsGet({ access_token: accessToken });
  const list: AccountBase[] = res.data.accounts;
  const { own, foreign } = await repo.accounts.getMany(list.map((a) => a.account_id));
  const now = new Date().toISOString();
  const ops: WriteOp[] = list.filter((a) => !foreign.has(a.account_id)).map((a) => {
    const prev = own.get(a.account_id);
    const data: AccountDoc = {
      envId: repo.envId,
      itemId,
      institutionName,
      name: a.name,
      officialName: a.official_name ?? null,
      mask: a.mask ?? null,
      type: String(a.type),
      subtype: a.subtype ? String(a.subtype) : null,
      group: accountGroup(String(a.type), a.subtype ? String(a.subtype) : null),
      current: a.balances.current ?? 0,
      available: a.balances.available ?? null,
      limit: a.balances.limit ?? null,
      currency: a.balances.iso_currency_code ?? 'USD',
      hidden: prev?.hidden ?? false,
      updatedAt: now,
    };
    return { type: 'set', ref: repo.accounts.ref(a.account_id), data };
  });
  await commitOps(ops);
  return list.map((a) => a.account_id);
}

async function loadMerchantRules(repo: EnvRepo, cats: CategorySet): Promise<Map<string, string>> {
  return new Map((await repo.merchantRules.list()).filter((d) => cats.isKey(d.category)).map((d) => [d.id, String(d.category)]));
}

async function applyChanges(repo: EnvRepo, itemId: string, c: Changes): Promise<void> {
  const upserts = [...c.added, ...c.modified];
  const cats = upserts.length ? await loadCategories(repo) : BUILTIN_SET;
  // A rule whose category is not valid in this environment (stale or foreign) is ignored.
  const rules = upserts.length ? await loadMerchantRules(repo, cats) : new Map<string, string>();
  const ops: WriteOp[] = [];

  for (const part of chunk(upserts, BATCH_LIMIT)) {
    const { own, foreign } = await repo.transactions.getMany(part.map((t) => t.transaction_id));
    for (const tx of part) {
      if (foreign.has(tx.transaction_id)) continue; // never overwrite another environment's document
      const prev = own.get(tx.transaction_id);
      const rule = rules.get(normalizeMerchant(tx.merchant_name || tx.name)) ?? null;
      ops.push({
        type: 'set',
        ref: repo.transactions.ref(tx.transaction_id),
        data: buildTransactionDoc(tx, { envId: repo.envId, itemId, existingUserCategory: prev?.userCategory, merchantRule: rule, cats }),
      });
    }
  }
  const removedIds = c.removed.map((r) => r.transaction_id).filter((x): x is string => !!x);
  for (const part of chunk(removedIds, BATCH_LIMIT)) {
    const { own } = await repo.transactions.getMany(part);
    for (const id of part) if (own.has(id)) ops.push({ type: 'delete', ref: repo.transactions.ref(id) });
  }
  await commitOps(ops);
}

const NOT_ENOUGH_HISTORY = new Set(['PRODUCT_NOT_READY', 'PRODUCTS_NOT_SUPPORTED', 'NO_ACCOUNTS', 'INSUFFICIENT_TRANSACTIONS']);

export function mapStream(s: any, direction: 'in' | 'out') {
  return {
    streamId: s.stream_id,
    accountId: s.account_id,
    description: s.merchant_name || s.description || 'Recurring',
    frequency: s.frequency,
    lastDate: s.last_date ?? null,
    predictedNextDate: s.predicted_next_date ?? null,
    averageAmount: Math.abs(s.average_amount?.amount ?? 0),
    isActive: s.is_active !== false,
    status: s.status ?? null,
    direction,
  };
}

async function refreshRecurring(repo: EnvRepo, itemId: string, accessToken: string, accountIds: string[], mode: PlaidMode): Promise<void> {
  if (!accountIds.length) return;
  try {
    const res = await plaid(mode).transactionsRecurringGet({ access_token: accessToken, account_ids: accountIds });
    await repo.recurring.ref(itemId).set({
      envId: repo.envId,
      inflow: res.data.inflow_streams.map((s) => mapStream(s, 'in')),
      outflow: res.data.outflow_streams.map((s) => mapStream(s, 'out')),
      updatedAt: new Date().toISOString(),
    });
  } catch (e) {
    const code = plaidErrorCode(e);
    if (code === 'ITEM_LOGIN_REQUIRED') throw e;
    // Not enough history yet (or recurring unavailable) is not a sync failure.
    if (!code || !NOT_ENOUGH_HISTORY.has(code)) logPlaidError(`recurring ${itemId}`, e);
  }
}

// ---- net-worth snapshot -----------------------------------------------------

export interface Totals {
  netWorth: number; assets: number; liabilities: number; groups: Record<Group, number>;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Pure: totals over non-hidden accounts using `current` balances. */
export function computeTotals(accounts: { group: string; current: number; hidden?: boolean }[]): Totals {
  const groups = Object.fromEntries(GROUP_ORDER.map((g) => [g, 0])) as Record<Group, number>;
  let assets = 0, liabilities = 0;
  for (const a of accounts) {
    if (a.hidden) continue;
    const g = (GROUP_ORDER.includes(a.group as Group) ? a.group : 'other') as Group;
    groups[g] += a.current;
    if (LIABILITY_GROUPS.has(g)) liabilities += a.current; else assets += a.current;
  }
  for (const g of GROUP_ORDER) groups[g] = round2(groups[g]);
  return { netWorth: round2(assets - liabilities), assets: round2(assets), liabilities: round2(liabilities), groups };
}

export async function writeSnapshot(repo: EnvRepo, date: string = todayStr()): Promise<void> {
  const accounts = await repo.accounts.list();
  const totals = computeTotals(accounts);
  // Per-account balances (all accounts, hidden included) let savings goals estimate their recent rate.
  const balances = Object.fromEntries(accounts.map((a) => [a.id, a.current]));
  await repo.snapshots.set(date, { date, ...totals, balances });
}
