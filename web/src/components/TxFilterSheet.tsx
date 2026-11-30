import { useMemo, useState } from 'react';
import { monthYear, recentMonths } from '../format';
import { useCategories, useTxFacets } from '../hooks';
import { Ico } from '../icons';
import { EMPTY_FILTERS, type TxFilters } from '../txFilters';
import { Sheet } from './Sheet';
import { ErrorBanner } from './bits';

interface Opt { key: string; label: string; sub?: string }
const SHOWN = 60;

function MultiList({ label, options, value, onChange, searchable = false, empty }: {
  label: string; options: Opt[]; value: string[]; onChange: (v: string[]) => void; searchable?: boolean; empty: string;
}) {
  const [text, setText] = useState('');
  const needle = text.trim().toLowerCase();
  const shown = useMemo(() => {
    const sel = new Set(value);
    const hit = options.filter((o) => !needle || o.label.toLowerCase().includes(needle));
    // Picked ones first, so they stay in view while you search for more.
    return [...hit.filter((o) => sel.has(o.key)), ...hit.filter((o) => !sel.has(o.key))];
  }, [options, value, needle]);
  const toggle = (k: string) => onChange(value.includes(k) ? value.filter((x) => x !== k) : [...value, k]);
  return (
    <section className="stack" style={{ gap: 8 }} aria-label={label}>
      <span className="label">{label}{value.length > 0 && ` · ${value.length}`}</span>
      {searchable && (
        <label className="search">
          <Ico name="search" />
          <span className="sr-only">Search {label.toLowerCase()}s</span>
          <input type="search" placeholder={`Search ${label.toLowerCase()}s`} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" />
        </label>
      )}
      <div role="group" aria-label={label} style={{ maxHeight: 220, overflowY: 'auto' }}>
        {options.length === 0 && <p className="muted" style={{ fontSize: 14, padding: '6px 0' }}>{empty}</p>}
        {options.length > 0 && shown.length === 0 && <p className="muted" style={{ fontSize: 14, padding: '6px 0' }}>No matches.</p>}
        {shown.slice(0, SHOWN).map((o) => (
          <button key={o.key} className="row press" role="checkbox" aria-checked={value.includes(o.key)} onClick={() => toggle(o.key)}>
            <span className="check-box" aria-hidden="true">{value.includes(o.key) && <Ico name="check" size={16} sw={2.4} />}</span>
            <span className="row-mid">
              <span className="row-title">{o.label}</span>
              {o.sub && <span className="row-sub">{o.sub}</span>}
            </span>
          </button>
        ))}
        {shown.length > SHOWN && <p className="row-sub" style={{ padding: '8px 0' }}>Showing {SHOWN} of {shown.length}. Search to narrow.</p>}
      </div>
    </section>
  );
}

function Chips<T extends string>({ label, options, value, onChange }: { label: string; options: { k: T; label: string }[]; value: T[]; onChange: (v: T[]) => void }) {
  return (
    <section className="stack" style={{ gap: 8 }} aria-label={label}>
      <span className="label">{label}</span>
      <div className="chips" role="group" aria-label={label} style={{ flexWrap: 'wrap' }}>
        {options.map((o) => (
          <button key={o.k} className="chip" aria-pressed={value.includes(o.k)} onClick={() => onChange(value.includes(o.k) ? value.filter((x) => x !== o.k) : [...value, o.k])}>{o.label}</button>
        ))}
      </div>
    </section>
  );
}

const Toggle = ({ title, sub, on, onChange }: { title: string; sub: string; on: boolean; onChange: (v: boolean) => void }) => (
  <button className="switch-row" role="switch" aria-checked={on} onClick={() => onChange(!on)}>
    <span style={{ flex: 1 }}>
      <span className="row-title" style={{ display: 'block', whiteSpace: 'normal' }}>{title}</span>
      <span className="row-sub">{sub}</span>
    </span>
    <span className="switch" aria-hidden="true" />
  </button>
);

export function TxFilterSheet({ filters, month, onApply, onClose }: { filters: TxFilters; month: string | null; onApply: (f: TxFilters) => void; onClose: () => void }) {
  const [d, setD] = useState<TxFilters>(filters);
  const facets = useTxFacets(true);
  const cats = useCategories();
  const set = <K extends keyof TxFilters>(k: K, v: TxFilters[K]) => setD((p) => ({ ...p, [k]: v }));
  const merchants = useMemo<Opt[]>(() => (facets.data?.merchants ?? []).map((m) => ({ key: m.key, label: m.label, sub: `${m.count} transaction${m.count === 1 ? '' : 's'}` })), [facets.data]);
  const accounts = useMemo<Opt[]>(() => (facets.data?.accounts ?? []).map((a) => ({ key: a.id, label: `${a.name}${a.mask ? ` ••${a.mask}` : ''}`, sub: a.institutionName })), [facets.data]);
  const categories = useMemo<Opt[]>(() => (cats.data ?? []).map((c) => ({ key: c.key, label: c.label })), [cats.data]);
  const range = !!(d.from || d.to);
  // The select shows the month the list is on now unless the draft changed it.
  const monthValue = range ? '' : d.month ?? month ?? 'all';
  const months = recentMonths(25);

  return (
    <Sheet title="Filter" onClose={onClose}>
      {(facets.isError || cats.isError) && <ErrorBanner message="Couldn't load filter options." onRetry={() => { void facets.refetch(); void cats.refetch(); }} />}

      <section className="stack" style={{ gap: 8 }} aria-label="Period">
        <span className="label">Month</span>
        <select className="field" aria-label="Month" value={monthValue} onChange={(e) => setD((p) => ({ ...p, month: e.target.value, from: '', to: '' }))}>
          {range && <option value="">Custom range</option>}
          <option value="all">All time</option>
          {!months.includes(monthValue) && monthValue !== '' && monthValue !== 'all' && <option value={monthValue}>{monthYear(monthValue)}</option>}
          {months.map((m) => <option key={m} value={m}>{monthYear(m)}</option>)}
        </select>
        <div className="pair">
          <label className="stack" style={{ gap: 6, minWidth: 0 }}>
            <span className="row-sub">After (on or after)</span>
            <input className="field" style={{ minWidth: 0 }} type="date" value={d.from} max={d.to || undefined} onChange={(e) => setD((p) => ({ ...p, from: e.target.value, month: null }))} />
          </label>
          <label className="stack" style={{ gap: 6, minWidth: 0 }}>
            <span className="row-sub">Before (on or before)</span>
            <input className="field" style={{ minWidth: 0 }} type="date" value={d.to} min={d.from || undefined} onChange={(e) => setD((p) => ({ ...p, to: e.target.value, month: null }))} />
          </label>
        </div>
      </section>

      <Chips label="Type" value={d.kind} onChange={(v) => set('kind', v)} options={[{ k: 'spend', label: 'Spending' }, { k: 'income', label: 'Income' }, { k: 'transfer', label: 'Transfer' }]} />
      <MultiList label="Merchant" searchable options={merchants} value={d.merchant} onChange={(v) => set('merchant', v)} empty={facets.isPending ? 'Loading…' : 'No merchants yet.'} />
      <MultiList label="Category" options={categories} value={d.category} onChange={(v) => set('category', v)} empty="Loading…" />
      <MultiList label="Account" options={accounts} value={d.account} onChange={(v) => set('account', v)} empty={facets.isPending ? 'Loading…' : 'No accounts.'} />

      <section className="stack" style={{ gap: 8 }} aria-label="Amount">
        <span className="label">Amount</span>
        <div className="pair">
          <input className="field" inputMode="decimal" placeholder="Min $" aria-label="Minimum amount" value={d.min} onChange={(e) => set('min', e.target.value.replace(/[^0-9.]/g, ''))} />
          <input className="field" inputMode="decimal" placeholder="Max $" aria-label="Maximum amount" value={d.max} onChange={(e) => set('max', e.target.value.replace(/[^0-9.]/g, ''))} />
        </div>
      </section>

      <Chips label="Categorized by" value={d.by} onChange={(v) => set('by', v)} options={[{ k: 'auto', label: 'Auto (Plaid)' }, { k: 'rule', label: 'Merchant rule' }, { k: 'user', label: 'Set by you' }]} />
      <Chips label="Status" value={d.status} onChange={(v) => set('status', v)} options={[{ k: 'pending', label: 'Pending' }, { k: 'posted', label: 'Posted' }]} />
      <Chips label="Payment channel" value={d.channel} onChange={(v) => set('channel', v)} options={[{ k: 'online', label: 'Online' }, { k: 'in_store', label: 'In store' }, { k: 'other', label: 'Other' }]} />

      <div>
        <Toggle title="Uncategorized only" sub="Transactions in Other" on={d.uncategorized} onChange={(v) => set('uncategorized', v)} />
        <Toggle title="Has bank description" sub="Where the bank sent the original text" on={d.desc} onChange={(v) => set('desc', v)} />
      </div>

      <div className="pair">
        <button className="btn-ghost" onClick={() => setD({ ...EMPTY_FILTERS, q: d.q, month: d.month, from: d.from, to: d.to })}>Reset filters</button>
        <button className="btn-gold" style={{ minHeight: 44 }} onClick={() => { onApply(d); onClose(); }}>Apply</button>
      </div>
    </Sheet>
  );
}
