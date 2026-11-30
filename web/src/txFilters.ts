// Activity filters: the URL query string <-> state <-> API params, plus the period labels. Pure (no React, no DOM), so the
// server test suite covers it. The URL and the API share param names; multi-value params are repeated (?merchant=a&merchant=b).

export type TxKind = 'spend' | 'income' | 'transfer';
export interface TxFilters {
  q: string;
  /** 'YYYY-MM', 'all', or null = not chosen (current month, unless a date range is set). */
  month: string | null;
  from: string;
  to: string;
  merchant: string[];
  category: string[];
  account: string[];
  kind: TxKind[];
  by: ('auto' | 'rule' | 'user')[];
  status: ('pending' | 'posted')[];
  channel: ('online' | 'in_store' | 'other')[];
  min: string;
  max: string;
  desc: boolean;
  uncategorized: boolean;
}

export const EMPTY_FILTERS: TxFilters = {
  q: '', month: null, from: '', to: '', merchant: [], category: [], account: [], kind: [], by: [], status: [], channel: [],
  min: '', max: '', desc: false, uncategorized: false,
};

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT_RE = /^\d{1,12}(\.\d{1,2})?$/;
const pick = <T extends string>(vals: string[], allowed: readonly T[]): T[] => [...new Set(vals.filter((v): v is T => (allowed as readonly string[]).includes(v)))];
const many = (sp: URLSearchParams, k: string) => sp.getAll(k).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);

export function parseFilters(sp: URLSearchParams): TxFilters {
  const from = DATE_RE.test(sp.get('from') ?? '') ? sp.get('from')! : '';
  const to = DATE_RE.test(sp.get('to') ?? '') ? sp.get('to')! : '';
  const m = sp.get('month');
  return {
    q: (sp.get('q') ?? '').slice(0, 200),
    // A date range replaces the month: the two never combine, so the period label is always unambiguous.
    month: from || to ? null : m === 'all' ? 'all' : m && MONTH_RE.test(m) ? m : null,
    from, to,
    merchant: [...new Set(many(sp, 'merchant'))].slice(0, 100),
    category: [...new Set(many(sp, 'category'))].slice(0, 100),
    account: [...new Set(many(sp, 'account'))].slice(0, 100),
    kind: pick(many(sp, 'kind'), ['spend', 'income', 'transfer'] as const),
    by: pick(many(sp, 'by'), ['auto', 'rule', 'user'] as const),
    status: pick(many(sp, 'status'), ['pending', 'posted'] as const),
    channel: pick(many(sp, 'channel'), ['online', 'in_store', 'other'] as const),
    min: AMOUNT_RE.test(sp.get('min') ?? '') ? sp.get('min')! : '',
    max: AMOUNT_RE.test(sp.get('max') ?? '') ? sp.get('max')! : '',
    desc: sp.get('desc') === '1',
    uncategorized: sp.get('uncategorized') === '1',
  };
}

/** The URL form: only what differs from the default. */
export function filtersToParams(f: TxFilters): URLSearchParams {
  const p = new URLSearchParams();
  if (f.q) p.set('q', f.q);
  if (f.month) p.set('month', f.month);
  if (f.from) p.set('from', f.from);
  if (f.to) p.set('to', f.to);
  for (const k of ['merchant', 'category', 'account', 'kind', 'by', 'status', 'channel'] as const) for (const v of f[k]) p.append(k, v);
  if (f.min) p.set('min', f.min);
  if (f.max) p.set('max', f.max);
  if (f.desc) p.set('desc', '1');
  if (f.uncategorized) p.set('uncategorized', '1');
  return p;
}

/** The month the list is scoped to: null = all time (or a custom date range). */
export function effectiveMonth(f: TxFilters, current: string): string | null {
  if (f.month === 'all') return null;
  if (f.month) return f.month;
  return f.from || f.to ? null : current;
}

/** The server's params: the URL form with the default month made explicit (absent month = no month filter). */
export function apiParams(f: TxFilters, current: string): URLSearchParams {
  const p = filtersToParams({ ...f, month: null });
  const m = effectiveMonth(f, current);
  if (m) p.set('month', m);
  return p;
}

/** Filters other than the period and the text search; a lone type is shown by the quick type chips instead of a chip. */
export function filterGroupCount(f: TxFilters): number {
  return (f.merchant.length ? 1 : 0) + (f.category.length ? 1 : 0) + (f.account.length ? 1 : 0) + (f.kind.length > 1 ? 1 : 0)
    + (f.by.length ? 1 : 0) + (f.status.length ? 1 : 0) + (f.channel.length ? 1 : 0) + (f.min || f.max ? 1 : 0)
    + (f.desc ? 1 : 0) + (f.uncategorized ? 1 : 0) + (f.from || f.to ? 1 : 0);
}
export const hasAnyFilter = (f: TxFilters): boolean => filterGroupCount(f) > 0 || f.kind.length > 0 || !!f.q;

// ---- period labels -------------------------------------------------------------------------------------------

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** "Nov" in the current year, "Oct 2025" otherwise. */
export function monthLabel(month: string, today: string): string {
  const [y, m] = month.split('-').map(Number);
  return y === Number(today.slice(0, 4)) ? MONTHS[m - 1] : `${MONTHS[m - 1]} ${y}`;
}
/** "Oct 3", or "Oct 3, 2025" when the year is not the current one. */
export function dayLabelShort(date: string, today: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}${y === Number(today.slice(0, 4)) ? '' : `, ${y}`}`;
}

/** The period in a few characters: "Nov", "Oct 2025", "All", "Oct 3 – Nov 12", "Since Oct 3", "Until Nov 12". */
export function periodLabel(f: TxFilters, current: string, today: string): string {
  const m = effectiveMonth(f, current);
  if (m) return monthLabel(m, today);
  if (!f.from && !f.to) return 'All';
  if (f.from && f.to) {
    // A range that is exactly one calendar month reads as that month.
    const [y, mo] = f.from.split('-').map(Number);
    if (f.from === `${f.from.slice(0, 7)}-01` && f.to === `${f.from.slice(0, 7)}-${String(daysIn(y, mo)).padStart(2, '0')}`) return monthLabel(f.from.slice(0, 7), today);
    return `${dayLabelShort(f.from, today)} – ${dayLabelShort(f.to, today)}`;
  }
  return f.from ? `Since ${dayLabelShort(f.from, today)}` : `Until ${dayLabelShort(f.to, today)}`;
}
/** "Nov Activity", "All Activity", "Oct 3 – Nov 12 Activity". */
export const activityTitle = (f: TxFilters, current: string, today: string): string => `${periodLabel(f, current, today)} Activity`;
