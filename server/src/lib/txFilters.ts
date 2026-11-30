import { FieldPath } from '@google-cloud/firestore';
import { z } from 'zod';
import type { TransactionDoc } from './db';
import { isDateStr, isMonth } from './dates';
import { normalizeMerchant, type CategorySet } from './categories';

/**
 * Filters for GET /api/transactions, /api/transactions.csv and the facets. Multi-value params may be repeated
 * (`merchant=a&merchant=b`) or comma separated (`merchant=a,b`): merchant keys (normalized), category keys, account
 * ids and the enums never contain a comma. Every filter combines with AND; values inside one filter combine with OR.
 *
 * Firestore does the work where an existing index serves it: a single month (envId+month+date), else a single kind
 * (envId+kind+date), and a date range on either (or on envId+date). Everything else is applied in memory: an
 * environment holds at most a few thousand transactions, so a scan is cheap and needs no new composite index.
 */
const KINDS = ['spend', 'income', 'transfer'] as const;
const BY = ['auto', 'rule', 'user'] as const;
const STATUS = ['pending', 'posted'] as const;
const CHANNELS = ['online', 'in_store', 'other'] as const;

const list = <T extends string>(item: z.ZodType<T, T>, max = 100) =>
  z.union([z.string(), z.array(z.string())]).optional().transform((v) =>
    v === undefined ? [] : [...new Set((Array.isArray(v) ? v : [v]).flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean))],
  ).pipe(z.array(item).max(max));
const bool = z.enum(['1', 'true']).optional().transform((v) => !!v);
const amount = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/).optional().transform((v) => (v === undefined ? undefined : Number(v)));
const date = z.string().refine(isDateStr).optional();

export const txFilterSchema = z.object({
  q: z.string().max(200).optional().transform((v) => (v ?? '').trim().toLowerCase()),
  month: z.string().refine(isMonth).optional(),
  from: date,
  to: date,
  merchant: list(z.string().max(100)),
  category: list(z.string().max(64)),
  account: list(z.string().max(128)),
  kind: list(z.enum(KINDS)),
  by: list(z.enum(BY)),
  status: list(z.enum(STATUS)),
  channel: list(z.enum(CHANNELS)),
  min: amount,
  max: amount,
  desc: bool,
  uncategorized: bool,
});
export type TxFilter = z.output<typeof txFilterSchema>;

export function parseTxFilter(query: unknown): { ok: true; filter: TxFilter } | { ok: false } {
  const r = txFilterSchema.safeParse(query ?? {});
  return r.success ? { ok: true, filter: r.data } : { ok: false };
}

export const merchantKey = (t: Pick<TransactionDoc, 'merchantName' | 'name'>): string => normalizeMerchant(t.merchantName || t.name);

export interface MatchCtx {
  cats: CategorySet;
  hiddenAccounts: Set<string>;
  /** merchant key -> rule category; only needed for the `by` filter */
  rules?: Map<string, string>;
}

/** True when `filter` needs the merchant rules (to tell "merchant rule" from "auto"). */
export const needsRules = (f: TxFilter): boolean => f.by.length > 0 && f.by.length < BY.length;

export function categorizedBy(t: TransactionDoc, rules: Map<string, string>): 'user' | 'rule' | 'auto' {
  if (t.userCategory) return 'user';
  return rules.get(merchantKey(t)) === t.category ? 'rule' : 'auto';
}

/** Firestore constraints for the parts an existing index serves. Returns the query and whether it is already narrowed. */
export function applyIndexed(base: FirebaseFirestore.Query, f: TxFilter): FirebaseFirestore.Query {
  let q = base;
  if (f.month) q = q.where('month', '==', f.month);
  else if (f.kind.length === 1) q = q.where('kind', '==', f.kind[0]);
  if (f.from) q = q.where('date', '>=', f.from);
  if (f.to) q = q.where('date', '<=', f.to);
  return q.orderBy('date', 'desc').orderBy(FieldPath.documentId(), 'desc');
}

/** True when the filter has anything that is applied in memory (so a page may need several Firestore reads). */
export function hasMemoryFilters(f: TxFilter): boolean {
  return !!(f.q || f.merchant.length || f.category.length || f.account.length || f.by.length || f.status.length || f.channel.length
    || f.min !== undefined || f.max !== undefined || f.desc || f.uncategorized || f.kind.length > 1 || (f.month && f.kind.length));
}

const CHANNEL_OF = (t: TransactionDoc): (typeof CHANNELS)[number] =>
  t.paymentChannel === 'online' ? 'online' : t.paymentChannel === 'in store' ? 'in_store' : 'other';

/** Pure predicate over one stored transaction (hidden accounts are always out). The indexed parts are re-checked here: it is the source of truth. */
export function matchesTx(t: TransactionDoc & { id?: string }, f: TxFilter, c: MatchCtx): boolean {
  if (c.hiddenAccounts.has(t.accountId)) return false;
  if (f.month && t.month !== f.month) return false;
  if (f.from && t.date < f.from) return false;
  if (f.to && t.date > f.to) return false;
  if (f.kind.length && !f.kind.includes(t.kind)) return false;
  if (f.account.length && !f.account.includes(t.accountId)) return false;
  if (f.category.length && !f.category.includes(t.category)) return false;
  if (f.merchant.length && !f.merchant.includes(merchantKey(t))) return false;
  if (f.status.length && f.status.length < STATUS.length && !f.status.includes(t.pending ? 'pending' : 'posted')) return false;
  if (f.channel.length && !f.channel.includes(CHANNEL_OF(t))) return false;
  const abs = Math.abs(t.amount);
  if (f.min !== undefined && abs < f.min - 0.005) return false;
  if (f.max !== undefined && abs > f.max + 0.005) return false;
  if (f.desc && !t.originalDescription) return false;
  if (f.uncategorized && c.cats.resolve(t.category) !== 'other') return false;
  if (f.by.length && f.by.length < BY.length && !f.by.includes(categorizedBy(t, c.rules ?? new Map()))) return false;
  if (f.q && !`${t.name} ${t.merchantName ?? ''} ${c.cats.label(t.category)}`.toLowerCase().includes(f.q)) return false;
  return true;
}

export interface Totals { count: number; spent: number; earned: number }
export const emptyTotals = (): Totals => ({ count: 0, spent: 0, earned: 0 });
/** Refunds reduce spending; income amounts are negative in Plaid's sign. Transfers count as transactions only. */
export function addToTotals(tot: Totals, t: Pick<TransactionDoc, 'kind' | 'amount'>): void {
  tot.count++;
  if (t.kind === 'spend') tot.spent += t.amount;
  else if (t.kind === 'income') tot.earned -= t.amount;
}

/**
 * Walk the (indexed, newest first) query in pages, yielding the matching transactions. `cursor` is `[date, id]` of the
 * last row already delivered. The consumer stops iterating when it has enough.
 */
export async function* scanTransactions(
  base: FirebaseFirestore.Query, f: TxFilter, ctx: MatchCtx, opts: { cursor?: [string, string]; pageSize: number },
): AsyncGenerator<TransactionDoc & { id: string }> {
  const q = applyIndexed(base, f);
  let cursor = opts.cursor;
  for (let i = 0; i < 200; i++) {
    const snap = await (cursor ? q.startAfter(cursor[0], cursor[1]) : q).limit(opts.pageSize).get();
    for (const d of snap.docs) {
      const t = { id: d.id, ...(d.data() as TransactionDoc) };
      if (matchesTx(t, f, ctx)) yield t;
    }
    if (snap.size < opts.pageSize) return;
    const last = snap.docs[snap.docs.length - 1];
    cursor = [String(last.data().date), last.id];
  }
}
