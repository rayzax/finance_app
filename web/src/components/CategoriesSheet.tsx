import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errMsg } from '../api';
import { invalidateCategoryData, useCategories } from '../hooks';
import { catKind, type Category, type CategoryUsage } from '../types';
import { Sheet } from './Sheet';
import { ErrorBanner } from './bits';
import { CategoryAvatar } from './CategoryAvatar';

export const KIND_LABEL = { spend: 'Spending', income: 'Income', transfer: 'Transfer' } as const;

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

const KIND_ORDER = { spend: 0, income: 1, transfer: 2 } as const;
/** Spending first (A to Z, the Other fallback last), then income, then transfer. */
const sortCats = (list: Category[]) =>
  [...list].sort((a, b) => KIND_ORDER[catKind(a)] - KIND_ORDER[catKind(b)] || Number(a.key === 'other') - Number(b.key === 'other') || a.label.localeCompare(b.label));

/** Manage this household's categories (any member): rename or delete any of them (Other, Income and Transfer are required), add your own, restore defaults. */
export function CategoriesSheet({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const cats = useCategories(true);
  const [panel, setPanel] = useState<Panel>({ t: 'list' });
  const [showDeleted, setShowDeleted] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const back = () => setPanel({ t: 'list' });
  const changed = () => invalidateCategoryData(qc);
  const restoreOne = useMutation({
    mutationFn: (key: string) => api(`/api/categories/${key}/restore`, { method: 'POST' }),
    onSuccess: changed,
  });
  const restoreAll = useMutation({
    mutationFn: () => api<{ restored: string[]; skipped: string[] }>('/api/categories/restore-defaults', { method: 'POST' }),
    onSuccess: async () => { await changed(); setConfirmAll(false); },
  });

  const visible = (cats.data ?? []).filter((c) => !c.deleted);
  if (panel.t === 'edit') return <EditPanel cat={panel.cat} onBack={back} onClose={onClose} onChanged={changed} onDelete={(c) => setPanel({ t: 'delete', cat: c })} />;
  if (panel.t === 'delete') return <DeletePanel cat={panel.cat} all={visible} onBack={back} onClose={onClose} onChanged={changed} />;

  const deleted = (cats.data ?? []).filter((c) => c.deleted);
  const err = restoreOne.error ?? restoreAll.error;
  return (
    <Sheet title="Categories" onClose={onClose}>
      {cats.isError && <ErrorBanner message="Couldn't load categories." onRetry={() => cats.refetch()} />}
      <button className="btn-gold" onClick={() => setPanel({ t: 'edit' })}>Add category</button>
      <section aria-label="Categories">
        {sortCats(visible).map((c) => (
          <button key={c.key} className="row" aria-label={`Edit ${c.label}`} onClick={() => setPanel({ t: 'edit', cat: c })}>
            <CategoryAvatar catKey={c.key} label={c.label} />
            <span className="row-mid">
              <span className="row-title">{c.label}</span>
              <span className="row-sub">{KIND_LABEL[catKind(c)]}{c.required ? ' · Required' : ''}</span>
            </span>
          </button>
        ))}
      </section>
      {deleted.length > 0 && (
        <section aria-label="Deleted categories">
          <button className="link-btn" style={{ textAlign: 'left' }} aria-expanded={showDeleted} onClick={() => setShowDeleted((v) => !v)}>
            {showDeleted ? 'Hide' : 'Show'} deleted ({deleted.length})
          </button>
          {showDeleted && sortCats(deleted).map((c) => (
            <div key={c.key} className="row">
              <span className="row-mid"><span className="row-title" style={{ color: 'var(--muted-2)' }}>{c.label}</span><span className="row-sub">{KIND_LABEL[catKind(c)]}</span></span>
              <button className="btn-ghost" style={{ color: 'var(--gold)' }} aria-label={`Restore ${c.label}`} disabled={restoreOne.isPending} onClick={() => restoreOne.mutate(c.key)}>Restore</button>
            </div>
          ))}
        </section>
      )}
      {err && <ErrorBanner message={errMsg(err)} />}
      {restoreAll.data && restoreAll.data.skipped.length > 0 && (
        <ErrorBanner message={`Not restored because another category has the name: ${restoreAll.data.skipped.join(', ')}. Rename that one first.`} />
      )}
      {!confirmAll
        ? <button className="btn-ghost" onClick={() => { restoreAll.reset(); setConfirmAll(true); }}>Restore default categories</button>
        : (
          <div className="stack" style={{ gap: 10 }}>
            <p className="hint" style={{ color: 'var(--ivory)' }}>
              This brings back every deleted built-in category and resets built-in names to their defaults. Transactions you already moved stay where they are, and your own categories are kept.
            </p>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn-ghost" style={{ flex: 1 }} onClick={() => setConfirmAll(false)}>Cancel</button>
              <button className="btn-gold" style={{ flex: 1 }} disabled={restoreAll.isPending} onClick={() => restoreAll.mutate()}>{restoreAll.isPending ? 'Restoring…' : 'Restore'}</button>
            </div>
          </div>
        )}
    </Sheet>
  );
}

function EditPanel({ cat, onBack, onClose, onChanged, onDelete }: { cat?: Category; onBack: () => void; onClose: () => void; onChanged: () => Promise<unknown>; onDelete: (c: Category) => void }) {
  const builtin = !!cat && !cat.custom;
  const [label, setLabel] = useState(cat?.label ?? '');
  const [kind, setKind] = useState<'spend' | 'income'>(cat ? (catKind(cat) === 'income' ? 'income' : 'spend') : 'spend');
  const usage = useQuery({ queryKey: ['category-usage', cat?.key], enabled: !!cat && !builtin, queryFn: () => api<CategoryUsage>(`/api/categories/${cat!.key}/usage`) });
  const locked = !!cat && (usage.data?.transactions ?? 1) > 0;
  const save = useMutation({
    mutationFn: () => cat
      ? api(`/api/categories/${cat.key}`, { method: 'PATCH', body: { label: label.trim(), ...(!builtin && kind !== catKind(cat) ? { kind } : {}) } })
      : api('/api/categories', { method: 'POST', body: { label: label.trim(), kind } }),
    onSuccess: async () => { await onChanged(); onBack(); },
  });
  const ok = label.trim().length > 0 && label.trim().length <= 32 && (!cat || label.trim() !== cat.label || (!builtin && kind !== catKind(cat)));
  return (
    <Sheet title={cat ? 'Edit category' : 'Add category'} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ok && !save.isPending) save.mutate(); }}>
        <label className="stack" style={{ gap: 8 }}>
          <span className="label">Name</span>
          <input className="field" data-autofocus maxLength={32} autoComplete="off" placeholder="Pets" value={label} onChange={(e) => setLabel(e.target.value)} />
        </label>
        {!builtin && (
          <div className="stack" style={{ gap: 8 }}>
            <span className="label">Type</span>
            <KindSeg value={kind} onChange={setKind} disabled={locked} />
            {locked && usage.data && <span className="row-sub">The type is fixed while transactions use this category.</span>}
          </div>
        )}
        {cat?.required && <span className="row-sub">Required: the app relies on this category, so it can be renamed but not deleted.</span>}
        {save.isError && <ErrorBanner message={errMsg(save.error)} />}
        <button className="btn-gold" type="submit" disabled={!ok || save.isPending}>{save.isPending ? 'Saving…' : cat ? 'Save' : 'Add category'}</button>
        <button className="btn-ghost" type="button" onClick={onBack}>Back</button>
        {cat && !cat.required && <button className="btn-danger" type="button" onClick={() => onDelete(cat)}>Delete category</button>}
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
    onSuccess: async () => { await onChanged(); onBack(); },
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
