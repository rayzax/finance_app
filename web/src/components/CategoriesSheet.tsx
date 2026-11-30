import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errMsg } from '../api';
import { invalidateCategoryData, useCategories } from '../hooks';
import { catKind, type Category, type CategoryUsage } from '../types';
import { Sheet } from './Sheet';
import { ErrorBanner } from './bits';
import { CategoryAvatar } from './CategoryAvatar';

export const KIND_LABEL = { spend: 'Spending', income: 'Income' } as const;

export function KindSeg({ value, onChange, disabled, label = 'Type' }: { value: 'spend' | 'income'; onChange: (k: 'spend' | 'income') => void; disabled?: boolean; label?: string }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {(['spend', 'income'] as const).map((k) => (
        <button key={k} type="button" aria-pressed={value === k} disabled={disabled} onClick={() => onChange(k)}>{KIND_LABEL[k]}</button>
      ))}
    </div>
  );
}

type Panel = { t: 'list' } | { t: 'edit'; cat?: Category } | { t: 'delete'; cat: Category };

/** Manage the environment's custom categories (any member). Built-ins are listed read-only. */
export function CategoriesSheet({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const cats = useCategories();
  const [panel, setPanel] = useState<Panel>({ t: 'list' });
  const back = () => setPanel({ t: 'list' });
  const changed = () => invalidateCategoryData(qc);

  if (panel.t === 'edit') return <EditPanel cat={panel.cat} onBack={back} onClose={onClose} onChanged={changed} onDelete={(c) => setPanel({ t: 'delete', cat: c })} />;
  if (panel.t === 'delete') return <DeletePanel cat={panel.cat} all={cats.data ?? []} onBack={back} onClose={onClose} onChanged={changed} />;

  const custom = (cats.data ?? []).filter((c) => c.custom);
  const builtin = (cats.data ?? []).filter((c) => !c.custom);
  return (
    <Sheet title="Categories" onClose={onClose}>
      {cats.isError && <ErrorBanner message="Couldn't load categories." onRetry={() => cats.refetch()} />}
      <button className="btn-gold" onClick={() => setPanel({ t: 'edit' })}>Add category</button>
      <section aria-label="Your categories">
        <span className="label">Yours</span>
        {custom.length === 0 && <p className="hint" style={{ padding: '8px 0 4px' }}>No custom categories yet. Add one for things like Pets or Side income.</p>}
        {custom.map((c) => (
          <button key={c.key} className="row" aria-label={`Edit ${c.label}`} onClick={() => setPanel({ t: 'edit', cat: c })}>
            <CategoryAvatar catKey={c.key} label={c.label} />
            <span className="row-mid"><span className="row-title">{c.label}</span><span className="row-sub">{KIND_LABEL[catKind(c) === 'income' ? 'income' : 'spend']}</span></span>
          </button>
        ))}
      </section>
      <section aria-label="Built-in categories">
        <span className="label">Built in</span>
        {builtin.map((c) => (
          <div key={c.key} className="row" style={{ minHeight: 40, padding: '8px 0' }}>
            <span className="row-mid"><span className="row-title" style={{ color: 'var(--muted-2)' }}>{c.label}</span></span>
          </div>
        ))}
      </section>
    </Sheet>
  );
}

function EditPanel({ cat, onBack, onClose, onChanged, onDelete }: { cat?: Category; onBack: () => void; onClose: () => void; onChanged: () => Promise<unknown>; onDelete: (c: Category) => void }) {
  const [label, setLabel] = useState(cat?.label ?? '');
  const [kind, setKind] = useState<'spend' | 'income'>(cat ? (catKind(cat) === 'income' ? 'income' : 'spend') : 'spend');
  const usage = useQuery({ queryKey: ['category-usage', cat?.key], enabled: !!cat, queryFn: () => api<CategoryUsage>(`/api/categories/${cat!.key}/usage`) });
  const locked = !!cat && (usage.data?.transactions ?? 1) > 0;
  const save = useMutation({
    mutationFn: () => cat
      ? api(`/api/categories/${cat.key}`, { method: 'PATCH', body: { label: label.trim(), ...(kind !== catKind(cat) ? { kind } : {}) } })
      : api('/api/categories', { method: 'POST', body: { label: label.trim(), kind } }),
    onSuccess: async () => { await onChanged(); onBack(); },
  });
  const ok = label.trim().length > 0 && label.trim().length <= 32 && (!cat || label.trim() !== cat.label || kind !== catKind(cat));
  return (
    <Sheet title={cat ? 'Edit category' : 'Add category'} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ok && !save.isPending) save.mutate(); }}>
        <label className="stack" style={{ gap: 8 }}>
          <span className="label">Name</span>
          <input className="field" data-autofocus maxLength={32} autoComplete="off" placeholder="Pets" value={label} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <div className="stack" style={{ gap: 8 }}>
          <span className="label">Type</span>
          <KindSeg value={kind} onChange={setKind} disabled={locked} />
          {locked && usage.data && <span className="row-sub">The type is fixed while transactions use this category.</span>}
        </div>
        {save.isError && <ErrorBanner message={errMsg(save.error)} />}
        <button className="btn-gold" type="submit" disabled={!ok || save.isPending}>{save.isPending ? 'Saving…' : cat ? 'Save' : 'Add category'}</button>
        <button className="btn-ghost" type="button" onClick={onBack}>Back</button>
        {cat && <button className="btn-danger" type="button" onClick={() => onDelete(cat)}>Delete category</button>}
      </form>
    </Sheet>
  );
}

function DeletePanel({ cat, all, onBack, onClose, onChanged }: { cat: Category; all: Category[]; onBack: () => void; onClose: () => void; onChanged: () => Promise<unknown> }) {
  const kind = catKind(cat);
  const targets = all.filter((c) => c.key !== cat.key && catKind(c) === kind);
  const [to, setTo] = useState(kind === 'income' ? 'income' : 'other');
  const usage = useQuery({ queryKey: ['category-usage', cat.key], queryFn: () => api<CategoryUsage>(`/api/categories/${cat.key}/usage`) });
  const del = useMutation({
    mutationFn: () => api(`/api/categories/${cat.key}?reassignTo=${encodeURIComponent(to)}`, { method: 'DELETE' }),
    onSuccess: async () => { await onChanged(); onClose(); },
  });
  const n = usage.data?.transactions;
  return (
    <Sheet title="Delete category" onClose={onClose}>
      <div className="stack">
        <p className="hint" style={{ fontSize: 14, color: 'var(--ivory)' }}>
          {n === undefined ? 'Checking what uses this category…' : (
            <>Delete <b>{cat.label}</b>? {n} transaction{n === 1 ? '' : 's'} will move to the category below
              {usage.data && (usage.data.rules || usage.data.recurring || usage.data.budget) ? ', along with its merchant rules, monthly limit and recurring costs' : ''}.</>
          )}
        </p>
        <label className="stack" style={{ gap: 8 }}>
          <span className="label">Move to</span>
          <select className="field" value={to} onChange={(e) => setTo(e.target.value)}>
            {targets.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
          </select>
        </label>
        {usage.isError && <ErrorBanner message="Couldn't count affected transactions." onRetry={() => usage.refetch()} />}
        {del.isError && <ErrorBanner message={errMsg(del.error)} />}
        <button className="btn-danger" disabled={del.isPending || !usage.data} onClick={() => del.mutate()}>{del.isPending ? 'Deleting…' : 'Delete and move'}</button>
        <button className="btn-ghost" onClick={onBack}>Cancel</button>
      </div>
    </Sheet>
  );
}
