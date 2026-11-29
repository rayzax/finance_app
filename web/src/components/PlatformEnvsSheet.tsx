import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError, errMsg } from '../api';
import { usePlatformEnvs } from '../hooks';
import type { PlaidMode, PlatformEnv } from '../types';
import { Sheet } from './Sheet';
import { ErrorBanner, Loading, Skeleton, TestBadge } from './bits';
import { CopyButton, generateTempPassword } from './authBits';

type View =
  | { k: 'list' }
  | { k: 'new' }
  | { k: 'env'; id: string }
  | { k: 'admin'; id: string }
  | { k: 'delete'; id: string }
  | { k: 'password'; envName: string; name: string; username: string; password: string }
  | { k: 'existing'; envName: string; name: string; username: string };

const USERNAME_RE = /^[a-z0-9._-]{3,32}$/;
const rowBtn = { background: 'transparent', border: 0, borderTop: '1px solid var(--line-soft)', textAlign: 'left' } as const;

const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;
const adminsText = (e: PlatformEnv) => (e.admins.length ? `Admin: ${e.admins.map((a) => a.displayName).join(', ')}` : 'No admin yet');

/** Platform owner only: create, rename and delete environments and name their first admin. Shows no finance data. */
export function PlatformEnvsSheet({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const q = usePlatformEnvs();
  const [view, setView] = useState<View>({ k: 'list' });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [envName, setEnvName] = useState('');
  const [username, setUsername] = useState('');
  const [name, setName] = useState('');
  const [rename, setRename] = useState('');
  const [mode, setMode] = useState<PlaidMode>('production');
  const envs = q.data?.environments ?? [];
  const productionAvailable = q.data?.productionAvailable !== false;
  const find = (id: string) => envs.find((e) => e.id === id);
  const refresh = () => qc.invalidateQueries({ queryKey: ['platform-envs'] });
  const go = (v: View) => { setErr(null); setView(v); };
  const titles: Record<View['k'], string> = { list: 'Environments', new: 'New environment', env: 'Environment', admin: 'First admin', delete: 'Are you sure?', password: 'Temporary password', existing: 'Admin assigned' };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try { await fn(); } catch (ex) {
      setErr(ex instanceof ApiError && ex.reasons.length ? ex.reasons.map((r) => r.message).join(' ') : errMsg(ex));
    } finally { setBusy(false); }
  };
  const u = username.trim().toLowerCase();
  const adminOk = USERNAME_RE.test(u) && name.trim().length > 0;
  const adminBad = u && !USERNAME_RE.test(u) ? 'Username: 3 to 32 characters, a-z 0-9 . _ -' : null;

  const modeToggle = (value: PlaidMode, onPick: (m: PlaidMode) => void, label: string) => (
    <div className="seg" role="group" aria-label={label}>
      <button type="button" aria-pressed={value === 'sandbox'} onClick={() => onPick('sandbox')}>Test (sandbox)</button>
      <button type="button" aria-pressed={value === 'production'} onClick={() => onPick('production')}>Production</button>
    </div>
  );
  const modeHint = (m: PlaidMode) => (m === 'sandbox'
    ? "Fake banks from Plaid's sandbox, for trying things out. Marked with a Test badge."
    : productionAvailable ? 'Real banks. Use this for an actual household.' : "Real banks. Bank linking isn't available until the production Plaid secret is configured on the server; the environment can be created now.");

  const adminFields = (
    <>
      <label className="stack" style={{ gap: 8 }}>
        <span className="sr-only">Admin username</span>
        <input className="field" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="Admin username" value={username}
          onChange={(e) => setUsername(e.target.value)} aria-invalid={!!adminBad} aria-describedby={adminBad ? 'adm-bad' : undefined} />
      </label>
      {adminBad && <p id="adm-bad" style={{ color: 'var(--over-text)', fontSize: 13 }}>{adminBad}</p>}
      <label className="stack" style={{ gap: 8 }}>
        <span className="sr-only">Admin display name</span>
        <input className="field" autoComplete="off" maxLength={60} placeholder="Admin display name" value={name} onChange={(e) => setName(e.target.value)} />
      </label>
    </>
  );

  const afterAdmin = (res: { existing: boolean }, env: string) => {
    void refresh();
    return res.existing ? go({ k: 'existing', envName: env, name: name.trim(), username: u }) : null;
  };

  const list = (
    <>
      {q.isPending && <><Loading /><Skeleton h={56} r={12} /><Skeleton h={56} r={12} /></>}
      {q.isError && <ErrorBanner message="Couldn't load environments." onRetry={() => q.refetch()} />}
      <div>
        {envs.map((e) => (
          <button key={e.id} className="row" style={rowBtn} onClick={() => { setRename(e.name); setMode(e.plaidMode); go({ k: 'env', id: e.id }); }}>
            <span className="row-mid">
              <span className="row-title">{e.name}{e.plaidMode === 'sandbox' && <TestBadge />}</span>
              <span className="row-sub">{people(e.memberCount)} · {adminsText(e)}</span>
            </span>
          </button>
        ))}
      </div>
      <p className="hint">You manage which households exist and who runs them. You cannot see any household&apos;s finances unless you are a member of it.</p>
      <button className="btn-gold" onClick={() => { setEnvName(''); setUsername(''); setName(''); setMode('production'); go({ k: 'new' }); }}>New environment</button>
    </>
  );

  const newForm = (
    <form className="stack" onSubmit={(e) => {
      e.preventDefault();
      if (busy || !envName.trim() || !adminOk) return;
      const password = generateTempPassword();
      void run(async () => {
        const res = await api<{ existing: boolean; environment: { name: string } }>('/api/platform/environments', {
          method: 'POST', body: { name: envName.trim(), plaidMode: mode, admin: { username: u, displayName: name.trim(), temporaryPassword: password } },
        });
        await refresh();
        go(res.existing ? { k: 'existing', envName: res.environment.name, name: name.trim(), username: u } : { k: 'password', envName: res.environment.name, name: name.trim(), username: u, password });
      });
    }}>
      <label className="stack" style={{ gap: 8 }}>
        <span className="sr-only">Environment name</span>
        <input className="field" autoComplete="off" maxLength={60} placeholder="Environment name (e.g. The Parents)" value={envName} onChange={(e) => setEnvName(e.target.value)} data-autofocus />
      </label>
      <span className="label">Bank connections</span>
      {modeToggle(mode, setMode, 'Plaid mode')}
      <p className="hint">{modeHint(mode)} You can change this later only while no banks are linked.</p>
      <span className="label">First admin</span>
      {adminFields}
      <p className="hint">They manage this household&apos;s people. A temporary password is generated; if the username already has an account they are added without changing their sign-in.</p>
      {err && <ErrorBanner message={err} />}
      <button className="btn-gold" type="submit" disabled={busy || !envName.trim() || !adminOk}>{busy ? 'Creating…' : 'Create'}</button>
      <button type="button" className="link-btn" style={{ color: 'var(--muted-2)' }} onClick={() => go({ k: 'list' })}>Cancel</button>
    </form>
  );

  const envView = (e: PlatformEnv) => (
    <>
      <form className="stack" onSubmit={(ev) => {
        ev.preventDefault();
        if (busy || !rename.trim() || rename.trim() === e.name) return;
        void run(async () => { await api(`/api/platform/environments/${e.id}`, { method: 'PATCH', body: { name: rename.trim() } }); await refresh(); });
      }}>
        <label className="stack" style={{ gap: 8 }}>
          <span className="sr-only">Environment name</span>
          <input className="field" maxLength={60} value={rename} onChange={(ev) => setRename(ev.target.value)} />
        </label>
        <button className="btn-gold" type="submit" disabled={busy || !rename.trim() || rename.trim() === e.name}>{busy ? 'Saving…' : 'Rename'}</button>
      </form>
      <div className="stack" style={{ gap: 8 }}>
        <span className="label">Bank connections</span>
        {e.hasItems ? (
          <p className="hint">{e.plaidMode === 'sandbox' ? 'Test (sandbox)' : 'Production'}. The mode can&apos;t change while banks are linked; remove them in the environment first.</p>
        ) : (
          <>
            {modeToggle(mode, setMode, 'Plaid mode')}
            <p className="hint">{modeHint(mode)}</p>
            <button className="btn-ghost" disabled={busy || mode === e.plaidMode}
              onClick={() => run(async () => { await api(`/api/platform/environments/${e.id}`, { method: 'PATCH', body: { plaidMode: mode } }); await refresh(); })}>
              {busy ? 'Saving…' : 'Save mode'}
            </button>
          </>
        )}
      </div>
      <div>
        <div className="row" style={{ borderTop: 0 }}><span className="row-mid"><span className="row-title">{people(e.memberCount)}</span><span className="row-sub">{adminsText(e)}</span></span></div>
        {e.admins.length === 0 && (
          <button className="row" style={rowBtn} onClick={() => { setUsername(''); setName(''); go({ k: 'admin', id: e.id }); }}>
            <span className="row-mid"><span className="row-title">Assign first admin</span><span className="row-sub">Someone has to run this household</span></span>
          </button>
        )}
        {e.memberCount === 0 && (
          <button className="row" style={rowBtn} onClick={() => go({ k: 'delete', id: e.id })}>
            <span className="row-mid"><span className="row-title" style={{ color: 'var(--over-text)' }}>Delete environment</span><span className="row-sub">Only possible while it has no people or linked banks</span></span>
          </button>
        )}
      </div>
      {err && <ErrorBanner message={err} />}
      <button className="link-btn" onClick={() => go({ k: 'list' })}>Back</button>
    </>
  );

  const adminForm = (e: PlatformEnv) => (
    <form className="stack" onSubmit={(ev) => {
      ev.preventDefault();
      if (busy || !adminOk) return;
      const password = generateTempPassword();
      void run(async () => {
        const res = await api<{ existing: boolean }>(`/api/platform/environments/${e.id}/admins`, { method: 'POST', body: { username: u, displayName: name.trim(), temporaryPassword: password } });
        if (afterAdmin(res, e.name) === null) go({ k: 'password', envName: e.name, name: name.trim(), username: u, password });
      });
    }}>
      {adminFields}
      {err && <ErrorBanner message={err} />}
      <button className="btn-gold" type="submit" disabled={busy || !adminOk}>{busy ? 'Assigning…' : 'Assign admin'}</button>
      <button type="button" className="link-btn" style={{ color: 'var(--muted-2)' }} onClick={() => go({ k: 'env', id: e.id })}>Cancel</button>
    </form>
  );

  let body;
  if (view.k === 'list') body = list;
  else if (view.k === 'new') body = newForm;
  else if (view.k === 'password') {
    body = (
      <>
        <p className="hint">{view.name} can sign in as @{view.username} and run {view.envName} with this password. It is shown only once. They will be asked to change it.</p>
        <div className="secret-box">
          <code className="mono" style={{ fontSize: 16, letterSpacing: '.04em' }} aria-label="Temporary password">{view.password}</code>
          <CopyButton text={view.password} className="btn-ghost" />
        </div>
        <button className="btn-gold" onClick={() => go({ k: 'list' })}>Done</button>
      </>
    );
  } else if (view.k === 'existing') {
    body = (
      <>
        <p className="hint">{view.name} (@{view.username}) already had an account and is now an admin of {view.envName}. Their password and two-step sign-in are unchanged.</p>
        <button className="btn-gold" onClick={() => go({ k: 'list' })}>Done</button>
      </>
    );
  } else {
    const e = find(view.id);
    if (!e) body = list;
    else if (view.k === 'env') body = envView(e);
    else if (view.k === 'admin') body = adminForm(e);
    else body = (
      <>
        <p style={{ fontSize: 15, lineHeight: 1.45 }}>Delete the empty environment {e.name}? This cannot be undone.</p>
        {err && <ErrorBanner message={err} />}
        <button className="btn-danger" disabled={busy} onClick={() => run(async () => { await api(`/api/platform/environments/${e.id}`, { method: 'DELETE' }); await refresh(); go({ k: 'list' }); })}>{busy ? 'Working…' : 'Delete'}</button>
        <button className="btn-ghost" onClick={() => go({ k: 'env', id: e.id })}>Cancel</button>
      </>
    );
  }

  return <Sheet title={titles[view.k]} onClose={onClose}>{body}</Sheet>;
}
