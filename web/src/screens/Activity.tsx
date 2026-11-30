import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { currentMonth, money, monthYear, todayISO } from '../format';
import { useCategories, useSyncAll, useTransactions, useTxFacets } from '../hooks';
import { Ico } from '../icons';
import { EMPTY_FILTERS, activityTitle, apiParams, effectiveMonth, filterGroupCount, filtersToParams, hasAnyFilter, parseFilters, periodLabel, type TxFilters } from '../txFilters';
import type { Tx } from '../types';
import { ErrorBanner, Loading, Skeleton } from '../components/bits';
import { MonthPicker } from '../components/MonthPicker';
import { PullToRefresh } from '../components/PullToRefresh';
import { TransactionSheet } from '../components/TransactionSheet';
import { TxAvatar } from '../components/TxAvatar';
import { TxFilterSheet } from '../components/TxFilterSheet';

const KINDS = [{ k: '', label: 'All' }, { k: 'spend', label: 'Spending' }, { k: 'income', label: 'Income' }, { k: 'transfer', label: 'Transfers' }] as const;
const BY: Record<string, string> = { auto: 'Auto (Plaid)', rule: 'Merchant rule', user: 'Set by you' };
const KIND_LABEL: Record<string, string> = { spend: 'Spending', income: 'Income', transfer: 'Transfer' };
const CHANNEL: Record<string, string> = { online: 'Online', in_store: 'In store', other: 'Other channel' };

const shiftMonth = (m: string, n: number) => {
  const [y, mo] = m.split('-').map(Number);
  const t = y * 12 + (mo - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
};
/** Long titles shrink instead of wrapping (the row holds a 44px export button too). */
const titleSize = (s: string) => (s.length <= 15 ? 34 : s.length <= 22 ? 28 : s.length <= 30 ? 22 : 18);

export default function Activity() {
  const [sp, setSp] = useSearchParams();
  const filters = useMemo(() => parseFilters(sp), [sp]);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const current = currentMonth();
  const today = todayISO();
  const month = effectiveMonth(filters, current);
  /** Filters live in the URL: a change is a history entry (back works), typing in the search box only replaces it. */
  const apply = (next: TxFilters, replace = false) => setSp(filtersToParams(next), { replace });

  const [text, setText] = useState(filters.q);
  const [open, setOpen] = useState<Tx | null>(null);
  const [picker, setPicker] = useState(false);
  const [sheet, setSheet] = useState(false);
  const sync = useSyncAll();
  const params = apiParams(filters, current).toString();
  const tx = useTransactions(params);
  const sentinel = useRef<HTMLDivElement>(null);
  const cats = useCategories();
  const facets = useTxFacets(filters.merchant.length > 0 || filters.account.length > 0);

  useEffect(() => {
    const t = window.setTimeout(() => {
      const q = text.trim();
      if (q !== filtersRef.current.q) apply({ ...filtersRef.current, q }, true);
    }, 300);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);
  useEffect(() => { if (filters.q !== text.trim()) setText(filters.q); /* back/forward changed it */ // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters.q]);

  const { hasNextPage, isFetchingNextPage, fetchNextPage, isError } = tx;
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver((es) => {
      if (es[0].isIntersecting && hasNextPage && !isFetchingNextPage && !isError) fetchNextPage();
    }, { rootMargin: '400px' });
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, isError]);

  const pages = tx.data?.pages;
  const days = useMemo(() => {
    const out: { date: string; label: string; items: Tx[] }[] = [];
    for (const p of pages ?? []) for (const d of p.days) {
      const last = out[out.length - 1];
      if (last && last.date === d.date) last.items = [...last.items, ...d.items];
      else out.push({ ...d, items: [...d.items] });
    }
    return out;
  }, [pages]);
  const totals = pages?.[0]?.totals ?? null;

  const period = periodLabel(filters, current, today);
  const title = activityTitle(filters, current, today);
  const catLabel = (k: string) => cats.data?.find((c) => c.key === k)?.label ?? k;
  const merchantLabel = (k: string) => facets.data?.merchants.find((m) => m.key === k)?.label ?? k;
  const accountLabel = (id: string) => { const a = facets.data?.accounts.find((x) => x.id === id); return a ? `${a.name}${a.mask ? ` ••${a.mask}` : ''}` : 'Account'; };
  const drop = <K extends 'merchant' | 'category' | 'account' | 'kind' | 'by' | 'status' | 'channel'>(k: K, v: string) =>
    apply({ ...filters, [k]: (filters[k] as string[]).filter((x) => x !== v) } as TxFilters);
  const chips: { id: string; label: string; remove: () => void }[] = [
    ...(filters.from || filters.to ? [{ id: 'range', label: period, remove: () => apply({ ...filters, from: '', to: '' }) }] : []),
    ...filters.merchant.map((v) => ({ id: `m:${v}`, label: merchantLabel(v), remove: () => drop('merchant', v) })),
    ...filters.category.map((v) => ({ id: `c:${v}`, label: catLabel(v), remove: () => drop('category', v) })),
    ...filters.account.map((v) => ({ id: `a:${v}`, label: accountLabel(v), remove: () => drop('account', v) })),
    ...(filters.kind.length > 1 ? [{ id: 'kind', label: filters.kind.map((k) => KIND_LABEL[k]).join(' + '), remove: () => apply({ ...filters, kind: [] }) }] : []),
    ...(filters.min || filters.max ? [{ id: 'amt', label: filters.min && filters.max ? `$${filters.min} – $${filters.max}` : filters.min ? `Over $${filters.min}` : `Under $${filters.max}`, remove: () => apply({ ...filters, min: '', max: '' }) }] : []),
    ...filters.by.map((v) => ({ id: `b:${v}`, label: BY[v], remove: () => drop('by', v) })),
    ...filters.status.map((v) => ({ id: `s:${v}`, label: v === 'pending' ? 'Pending' : 'Posted', remove: () => drop('status', v) })),
    ...filters.channel.map((v) => ({ id: `ch:${v}`, label: CHANNEL[v], remove: () => drop('channel', v) })),
    ...(filters.uncategorized ? [{ id: 'unc', label: 'Uncategorized', remove: () => apply({ ...filters, uncategorized: false }) }] : []),
    ...(filters.desc ? [{ id: 'desc', label: 'Has bank description', remove: () => apply({ ...filters, desc: false }) }] : []),
  ];
  const count = filterGroupCount(filters);
  const clearAll = () => { setText(''); apply({ ...EMPTY_FILTERS, month: filters.month === 'all' ? 'all' : null }); };
  const setMonth = (m: string) => apply({ ...filters, from: '', to: '', month: m === current ? null : m });
  const canStep = !!month && !filters.from && !filters.to;
  const pillLabel = month ? monthYear(month) : filters.from || filters.to ? period : 'All time';
  const csv = `/api/transactions.csv?${params}`;
  const filtered = hasAnyFilter(filters);

  return (
    <PullToRefresh onRefresh={() => sync.mutateAsync()}>
      <main className="screen">
        <div className="title-row" style={{ gap: 12 }}>
          <h1 className="h1" style={{ fontSize: titleSize(title), minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</h1>
          <a className="round-btn press" aria-label="Export transactions as CSV" href={csv} download>
            <Ico name="export" />
          </a>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }} role="group" aria-label="Month">
          <button className="round-btn press" aria-label="Previous month" disabled={!canStep} onClick={() => setMonth(shiftMonth(month!, -1))}>
            <span style={{ transform: 'rotate(90deg)', display: 'flex' }}><Ico name="chevron" size={18} sw={2} /></span>
          </button>
          <button className="pill-btn" style={{ flex: 1, justifyContent: 'center', minWidth: 0 }} onClick={() => setPicker(true)} aria-haspopup="dialog">
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{pillLabel}</span><Ico name="chevron" size={14} sw={2} />
          </button>
          <button className="round-btn press" aria-label="Next month" disabled={!canStep || month! >= current} onClick={() => setMonth(shiftMonth(month!, 1))}>
            <span style={{ transform: 'rotate(-90deg)', display: 'flex' }}><Ico name="chevron" size={18} sw={2} /></span>
          </button>
        </div>
        <div className="tiles">
          <div className="tile">
            <span className="label">Spent · {period}</span>
            {totals ? <span className="val tnum">{money(totals.spent)}</span> : <Skeleton w={110} h={26} />}
          </div>
          <div className="tile">
            <span className="label">Earned · {period}</span>
            {totals ? <span className="val tnum pos">{money(totals.earned)}</span> : <Skeleton w={110} h={26} />}
          </div>
        </div>
        {totals && <p className="muted tnum" style={{ fontSize: 12, marginTop: -6 }} aria-live="polite">{totals.count.toLocaleString('en-US')} transaction{totals.count === 1 ? '' : 's'}{filtered ? ' · filtered' : ''}</p>}
        <div style={{ display: 'flex', gap: 8 }}>
          <label className="search" style={{ flex: 1, minWidth: 0 }}>
            <Ico name="search" />
            <span className="sr-only">Search transactions</span>
            <input type="search" placeholder="Search transactions" value={text} onChange={(e) => setText(e.target.value)} enterKeyHint="search" autoComplete="off" />
          </label>
          <button className="pill-btn" style={{ height: 46, flexShrink: 0 }} onClick={() => setSheet(true)} aria-haspopup="dialog" aria-label={count ? `Filter, ${count} active` : 'Filter'}>
            <Ico name="filter" size={16} sw={2} />Filter{count > 0 && <span className="badge" aria-hidden="true">{count}</span>}
          </button>
        </div>
        <div className="chips" role="group" aria-label="Type">
          {KINDS.map((f) => {
            const on = f.k ? filters.kind.length === 1 && filters.kind[0] === f.k : filters.kind.length === 0;
            return <button key={f.k} className="chip" aria-pressed={on} onClick={() => apply({ ...filters, kind: f.k ? [f.k] : [] })}>{f.label}</button>;
          })}
        </div>
        {(chips.length > 0 || filters.q) && (
          <div className="fchips" role="group" aria-label="Active filters">
            {chips.map((c) => (
              <button key={c.id} className="fchip press" aria-label={`Remove filter ${c.label}`} onClick={c.remove}><span>{c.label}</span><Ico name="close" size={14} sw={2} /></button>
            ))}
            <button className="textlink" style={{ padding: '0 4px' }} onClick={clearAll}>Clear all</button>
          </div>
        )}

        {tx.isPending && (
          <div aria-hidden="true" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <Loading />
            {Array.from({ length: 7 }, (_, i) => <div key={i} style={{ display: 'flex', gap: 12, alignItems: 'center', height: 56 }}><Skeleton w={38} h={38} r={19} /><div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}><Skeleton w="55%" h={14} /><Skeleton w="30%" h={11} /></div><Skeleton w={60} h={14} /></div>)}
          </div>
        )}
        {tx.isError && <ErrorBanner message="Couldn't load transactions." onRetry={() => tx.refetch()} />}
        {tx.isSuccess && days.length === 0 && <p className="muted" style={{ textAlign: 'center', padding: '24px 0', fontSize: 14 }}>{filtered || (month && month !== current) ? 'No matching transactions.' : 'No transactions yet.'}</p>}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {days.map((g) => (
            <section key={g.date} style={{ display: 'flex', flexDirection: 'column' }}>
              <h2 style={{ margin: '0 0 4px', fontSize: 11, letterSpacing: '.14em', textTransform: 'uppercase', color: 'var(--muted)', fontWeight: 600 }}>{g.label}</h2>
              {g.items.map((t) => {
                const inc = t.kind === 'income';
                return (
                  <button key={t.id} onClick={() => setOpen(t)} className="press"
                    style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%', minHeight: 56, padding: '8px 0', border: 0, borderBottom: '1px solid rgba(201,168,106,.09)', background: 'transparent', textAlign: 'left' }}>
                    <TxAvatar tx={t} />
                    <span style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                      <span className="row-title">{t.merchantName || t.name}</span>
                      <span className="row-sub">
                        {t.categoryLabel}
                        {t.pending && <span style={{ marginLeft: 8, padding: '1px 7px', border: '1px solid var(--line)', borderRadius: 8, fontSize: 11, color: 'var(--muted-2)' }}>Pending</span>}
                      </span>
                    </span>
                    <span className={'row-amt' + (inc ? ' pos' : '')}>{t.amount > 0 ? '−' : '+'}{money(Math.abs(t.amount))}</span>
                  </button>
                );
              })}
            </section>
          ))}
        </div>
        <div ref={sentinel} style={{ height: 1 }} />
        {isFetchingNextPage && <Skeleton h={56} r={12} />}
        {tx.isFetchNextPageError && <ErrorBanner message="Couldn't load more." onRetry={() => fetchNextPage()} />}
      </main>
      {open && <TransactionSheet tx={open} onClose={() => setOpen(null)} />}
      {picker && <MonthPicker value={month ?? 'all'} allTime count={25} onPick={(m) => (m === 'all' ? apply({ ...filters, from: '', to: '', month: 'all' }) : setMonth(m))} onClose={() => setPicker(false)} />}
      {sheet && <TxFilterSheet filters={filters} month={month} onApply={(f) => apply(f)} onClose={() => setSheet(false)} />}
    </PullToRefresh>
  );
}
