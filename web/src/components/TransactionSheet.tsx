import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, errMsg } from '../api';
import { fullDay, money } from '../format';
import { invalidateCategoryData, useCategories, useTransactionDetail } from '../hooks';
import type { Category, Tx, TxDetail } from '../types';
import { Sheet } from './Sheet';
import { ErrorBanner } from './bits';
import { KindSeg } from './CategoriesSheet';
import { TxAvatar } from './TxAvatar';

const NEW = '__new__';
const CHANNEL: Record<string, string> = { online: 'Online', 'in store': 'In store', other: 'Other' };
const HOW: Record<TxDetail['categorizedBy'], string> = { plaid: 'Auto (Plaid)', rule: 'Merchant rule', user: 'Set by you' };
/** Logos are only shown from the host the CSP already allows. */
const LOGO_HOST = 'plaid-merchant-logos.plaid.com';

const safeHref = (w: string) => {
  const u = /^https?:\/\//i.test(w) ? w : `https://${w}`;
  try { return ['http:', 'https:'].includes(new URL(u).protocol) ? u : null; } catch { return null; }
};
const host = (w: string) => w.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/^www\./, '');
const logoOk = (u?: string) => { try { return !!u && new URL(u).protocol === 'https:' && new URL(u).host === LOGO_HOST; } catch { return false; } };

function Link({ href }: { href: string }) {
  const h = safeHref(href);
  return h ? <a href={h} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--gold)' }}>{host(href)}</a> : <span>{host(href)}</span>;
}

export function TransactionSheet({ tx, onClose }: { tx: Tx; onClose: () => void }) {
  const qc = useQueryClient();
  const cats = useCategories();
  const detail = useTransactionDetail(tx.id);
  const d = detail.data;
  const [category, setCategory] = useState(tx.category);
  const [apply, setApply] = useState(false);
  const [newName, setNewName] = useState('');
  const [newKind, setNewKind] = useState<'spend' | 'income'>(tx.kind === 'income' ? 'income' : 'spend');
  const creating = category === NEW;
  const save = useMutation({
    mutationFn: async () => {
      let key = category;
      if (creating) key = (await api<Category>('/api/categories', { method: 'POST', body: { label: newName.trim(), kind: newKind } })).key;
      return api<Tx>(`/api/transactions/${encodeURIComponent(tx.id)}`, { method: 'PATCH', body: { category: key, applyToMerchant: apply } });
    },
    onSuccess: async () => {
      await invalidateCategoryData(qc);
      onClose();
    },
    // A category created before the recategorize failed still exists: refresh the list so the retry does not duplicate it.
    onError: () => { void qc.invalidateQueries({ queryKey: ['categories'] }); },
  });
  const name = tx.merchantName || tx.name;
  const out = tx.amount > 0;
  const changed = category !== tx.category;
  const row = (k: string, v: React.ReactNode, mono = false) => (
    <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start', gap: 16 }}>
      <span className="row-sub" style={{ flexShrink: 0, paddingTop: 2 }}>{k}</span>
      <span style={{ fontSize: mono ? 13 : 15, textAlign: 'right', minWidth: 0, overflowWrap: 'anywhere', ...(mono ? { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', color: 'var(--muted-2)' } : {}) }}>{v}</span>
    </div>
  );
  const loc = d?.location;
  const place = loc ? [loc.address, [[loc.city, loc.region].filter(Boolean).join(', '), loc.postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', ') : '';
  const store = loc?.storeNumber ? `Store #${loc.storeNumber}` : '';
  const cps = d?.counterparties ?? [];

  return (
    <Sheet title="Transaction" onClose={onClose}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <TxAvatar tx={tx} />
        <div style={{ minWidth: 0 }}>
          <div className="row-title" style={{ whiteSpace: 'normal' }}>{name}</div>
          {tx.pending && <span className="row-sub">Pending</span>}
        </div>
      </div>
      <div className={'serif tnum' + (tx.kind === 'income' ? ' pos' : '')} style={{ fontSize: 40, fontWeight: 600, lineHeight: 1 }}>
        {out ? '−' : '+'}{money(Math.abs(tx.amount))}
      </div>

      <label style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <span className="label">Category{tx.userCategory ? ' · set by you' : ''}</span>
        <select className="field" value={category} onChange={(e) => setCategory(e.target.value)} disabled={cats.isPending}>
          {!cats.data && <option value={tx.category}>{tx.categoryLabel}</option>}
          {cats.data?.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
          {cats.data && <option value={NEW}>+ New category</option>}
        </select>
      </label>
      {creating && (
        <div className="stack" style={{ gap: 10 }}>
          <input className="field" data-autofocus maxLength={32} autoComplete="off" placeholder="New category name" aria-label="New category name" value={newName} onChange={(e) => setNewName(e.target.value)} />
          <KindSeg value={newKind} onChange={setNewKind} label="New category type" />
        </div>
      )}
      <button className="switch-row" role="switch" aria-checked={apply} onClick={() => setApply((a) => !a)}>
        <span style={{ flex: 1 }}>
          <span className="row-title" style={{ display: 'block', whiteSpace: 'normal' }}>Apply to future transactions</span>
          <span className="row-sub">From {name}</span>
        </span>
        <span className="switch" aria-hidden="true" />
      </button>
      {cats.isError && <ErrorBanner message="Couldn't load categories." onRetry={() => cats.refetch()} />}
      {save.isError && <ErrorBanner message={errMsg(save.error)} />}
      <button className="btn-gold" disabled={save.isPending || (creating ? !newName.trim() : !changed && !apply)} onClick={() => save.mutate()}>
        {save.isPending ? 'Saving…' : creating ? 'Create and apply' : 'Save'}
      </button>

      <section aria-label="Details">
        <span className="label">Details</span>
        {detail.isPending && <div className="sk" aria-hidden="true" style={{ height: 110, borderRadius: 12, marginTop: 10 }} />}
        {detail.isError && <ErrorBanner message="Couldn't load details." onRetry={() => detail.refetch()} />}
        <div>
          {row('Date', fullDay(tx.date))}
          {d?.authorizedDate && d.authorizedDate !== tx.date && row('Authorized', fullDay(d.authorizedDate))}
          {tx.pending && row('Status', 'Pending')}
          {row('Account', `${tx.accountName}${d?.accountMask ? ` ••${d.accountMask}` : ''}`)}
          {d?.originalDescription && row('Bank description', d.originalDescription, true)}
          {d?.plaidCategory?.path && row('Plaid category', (<>{d.plaidCategory.path}{d.plaidCategory.confidence && <span className="row-sub" style={{ display: 'block' }}>{d.plaidCategory.confidence}</span>}</>))}
          {d && row('Categorized', HOW[d.categorizedBy])}
          {d?.paymentChannel && row('Payment', CHANNEL[d.paymentChannel] ?? d.paymentChannel)}
          {(place || store) && row('Location', (<>{place}{place && store && <br />}{store}</>))}
          {d?.website && row('Website', <Link href={d.website} />)}
          {cps.length > 0 && row('Counterparties', (
            <span style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-end' }}>
              {cps.map((c, i) => (
                <span key={i} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {logoOk(c.logoUrl) && <img src={c.logoUrl} alt="" width={20} height={20} style={{ borderRadius: 10 }} />}
                  <span>{c.name}{c.type && <span className="row-sub"> · {c.type}</span>}</span>
                </span>
              ))}
            </span>
          ))}
          {d?.checkNumber && row('Check number', d.checkNumber)}
        </div>
      </section>
    </Sheet>
  );
}
