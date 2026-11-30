import { GROUP_ORDER, LIABILITY_GROUPS, type Group } from './categories';
import { addDays, diffDays, todayStr } from './dates';
import type { EnvRepo } from './envRepo';

/**
 * Net-worth history reconstructed from transactions.
 *
 * Plaid gives no historical balances, so the daily `snapshots` (written at sync time) start the day an environment is
 * linked. To draw a useful line we walk each account's CURRENT balance backward through its posted transactions.
 * Plaid's sign: a positive amount is money LEAVING the account.
 *   - asset (depository, investment): balance falls by `amount`, so going back in time we ADD it;
 *   - liability (credit, loan; the balance is the amount owed): owed rises by `amount` (a purchase), so going back we SUBTRACT it.
 * Pending transactions are ignored. Investment market movement is not in the transactions, so those accounts are only
 * right to the extent that contributions and withdrawals explain their balance (reported through `hasInvestments`).
 */
export const HISTORY_DAYS = 730;
export const HISTORY_DOC = 'history';

export interface HistoryPoint { date: string; netWorth: number; assets: number; liabilities: number; groups: Record<string, number> }
export interface HistoryDoc { points: HistoryPoint[]; hasInvestments: boolean; builtAt: string }
export interface SeriesPoint { date: string; value: number; estimated?: true }

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface HistAccount { id: string; group: string; current: number; hidden?: boolean }
export interface HistTx { accountId: string; date: string; amount: number; pending?: boolean }

/** How a transaction changes the account's own balance (an asset's balance, or a liability's amount owed). */
export const balanceEffect = (group: string, amount: number): number => (LIABILITY_GROUPS.has(group as Group) ? amount : -amount);

/**
 * Pure: end-of-day balance of one account for every day in [start, end] (inclusive), `end` being the day `current`
 * belongs to. balance(D) = current minus the effect of the posted transactions dated after D.
 */
export function reconstructBalances(
  account: { group: string; current: number }, txs: { date: string; amount: number; pending?: boolean }[], start: string, end: string,
): { date: string; balance: number }[] {
  const days = diffDays(end, start);
  if (days < 0) return [];
  const delta = new Array<number>(days + 1).fill(0); // effect of the transactions dated on day i
  let beyond = 0; // dated after `end` (should not happen): they are part of the current balance too
  for (const t of txs) {
    if (t.pending) continue;
    const i = diffDays(t.date, start);
    if (i > days) beyond += balanceEffect(account.group, t.amount);
    else if (i >= 0) delta[i] += balanceEffect(account.group, t.amount);
    // earlier than `start`: already inside the balance at the start of the window, which we never go below
  }
  const out = new Array<{ date: string; balance: number }>(days + 1);
  let bal = account.current - beyond;
  for (let i = days; i >= 0; i--) {
    out[i] = { date: addDays(start, i), balance: round2(bal) };
    bal -= delta[i];
  }
  return out;
}

/**
 * Pure: daily net-worth points from the earliest posted transaction (at most `maxDays` back) through `today`.
 * Hidden accounts are excluded, like the live total.
 */
export function buildHistory(accounts: HistAccount[], txs: HistTx[], today: string, maxDays = HISTORY_DAYS): HistoryDoc {
  const visible = accounts.filter((a) => !a.hidden);
  const ids = new Set(visible.map((a) => a.id));
  const floor = addDays(today, -maxDays);
  const byAccount = new Map<string, HistTx[]>();
  let earliest = '';
  for (const t of txs) {
    if (t.pending || !ids.has(t.accountId) || t.date > today) continue;
    if (t.date < floor) continue; // older than the window: already inside the balance at its start
    (byAccount.get(t.accountId) ?? byAccount.set(t.accountId, []).get(t.accountId)!).push(t);
    if (!earliest || t.date < earliest) earliest = t.date;
  }
  const hasInvestments = visible.some((a) => a.group === 'investments' || a.group === 'retirement');
  if (!earliest) return { points: [], hasInvestments, builtAt: new Date().toISOString() };

  const n = diffDays(today, earliest) + 1;
  const sums = Array.from({ length: n }, () => ({ assets: 0, liabilities: 0, groups: Object.fromEntries(GROUP_ORDER.map((g) => [g, 0])) as Record<string, number> }));
  for (const a of visible) {
    const g = GROUP_ORDER.includes(a.group as Group) ? a.group : 'other';
    const series = reconstructBalances({ group: g, current: a.current }, byAccount.get(a.id) ?? [], earliest, today);
    series.forEach((p, i) => {
      sums[i].groups[g] += p.balance;
      if (LIABILITY_GROUPS.has(g as Group)) sums[i].liabilities += p.balance; else sums[i].assets += p.balance;
    });
  }
  const points = sums.map((s, i) => ({
    date: addDays(earliest, i),
    netWorth: round2(s.assets - s.liabilities), assets: round2(s.assets), liabilities: round2(s.liabilities),
    groups: Object.fromEntries(Object.entries(s.groups).map(([k, v]) => [k, round2(v)])),
  }));
  return { points, hasInvestments, builtAt: new Date().toISOString() };
}

/**
 * Pure: the chart series. A real snapshot always wins for its date; estimated points fill every other day before
 * today (before the first snapshot and any gaps) inside [start, today). Today's live value is appended by the caller.
 */
export function mergeSeries(
  snapshots: { date: string; netWorth: number }[], estimated: { date: string; netWorth: number }[], today: string, start: string | null,
): SeriesPoint[] {
  const real = new Map<string, number>();
  for (const s of snapshots) if (s.date < today && (!start || s.date >= start)) real.set(s.date, s.netWorth);
  const out = new Map<string, SeriesPoint>();
  for (const e of estimated) {
    if (e.date >= today || (start && e.date < start) || real.has(e.date)) continue;
    out.set(e.date, { date: e.date, value: e.netWorth, estimated: true });
  }
  for (const [date, value] of real) out.set(date, { date, value });
  return [...out.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// ---- persistence ----------------------------------------------------------------------------------------------
/**
 * The reconstruction is persisted (one document per environment, `settings/<env>__history`) at sync time rather than
 * computed on every read: it needs every posted transaction (a few thousand reads) and Cloud Run instances are
 * short-lived, so an in-memory cache would be cold exactly when it matters. A summary read then costs one extra
 * document read. It is rebuilt when balances or transactions change (sync, hiding an account, removing a connection).
 */
export async function refreshHistory(repo: EnvRepo, today: string = todayStr()): Promise<HistoryDoc> {
  const [accounts, txs] = await Promise.all([repo.accounts.list(), repo.transactions.query().get()]);
  const doc = buildHistory(accounts, txs.docs.map((d) => d.data() as HistTx), today);
  await repo.settings.set(HISTORY_DOC, { history: doc } as never);
  return doc;
}

/** Stored history, built on first use for environments that existed before this feature. */
export async function loadHistory(repo: EnvRepo): Promise<HistoryDoc> {
  const stored = (await repo.settings.get(HISTORY_DOC))?.history;
  return stored ?? refreshHistory(repo);
}

/** Never lets a failed rebuild fail the caller (sync, hide). */
export async function refreshHistorySafe(repo: EnvRepo): Promise<void> {
  try { await refreshHistory(repo); } catch (e) { console.error(JSON.stringify({ severity: 'WARNING', message: 'history refresh failed', error: String((e as Error)?.message ?? e) })); }
}
