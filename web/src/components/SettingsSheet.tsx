import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { api, errMsg } from '../api';
import { timeAgo } from '../format';
import { useMe, useSyncAll } from '../hooks';
import { Sheet } from './Sheet';
import { ErrorBanner, TestBadge } from './bits';
import { ChangePasswordSheet } from './ChangePassword';
import { PeopleSheet } from './PeopleSheet';
import { EnvSwitchSheet } from './EnvSwitchSheet';
import { EnvNameSheet } from './EnvNameSheet';
import { PlatformEnvsSheet } from './PlatformEnvsSheet';
import { RecoveryCodesSheet } from './RecoveryCodesSheet';
import { NameSheet } from './NameSheet';
import { CategoriesSheet } from './CategoriesSheet';

export function SettingsSheet({ lastSyncAt, onClose }: { lastSyncAt: string | null; onClose: () => void }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const sync = useSyncAll();
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [seeding, setSeeding] = useState(false);
  const [panel, setPanel] = useState<'password' | 'codes' | 'people' | 'name' | 'env' | 'platform' | 'envname' | 'categories' | null>(null);
  const meData = useMe().data;
  const me = meData?.user;
  const envName = meData?.environment?.name;

  const logout = async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch {
      /* leave anyway */
    }
    qc.clear();
    nav('/login', { replace: true });
  };

  const seed = async () => {
    setSeeding(true);
    setErr(null);
    try {
      await api('/api/dev/seed', { method: 'POST' });
      await qc.invalidateQueries();
      setNote('Sandbox data seeded');
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setSeeding(false);
    }
  };

  const rowBtn = { background: 'transparent', border: 0, borderTop: '1px solid var(--line-soft)' } as const;

  if (panel === 'password') return <ChangePasswordSheet onClose={onClose} />;
  if (panel === 'name' && me) return <NameSheet current={me.displayName} onClose={onClose} />;
  if (panel === 'codes') return <RecoveryCodesSheet onClose={onClose} />;
  if (panel === 'people' && me) return <PeopleSheet meId={me.id} onClose={onClose} />;
  if (panel === 'envname' && meData?.environment) return <EnvNameSheet envId={meData.environment.id} current={meData.environment.name} onClose={onClose} />;
  if (panel === 'categories') return <CategoriesSheet onClose={onClose} />;
  if (panel === 'env') return <EnvSwitchSheet onClose={onClose} />;
  if (panel === 'platform') return <PlatformEnvsSheet onClose={onClose} />;

  return (
    <Sheet title="Settings" onClose={onClose}>
      {err && <ErrorBanner message={err} />}
      <div>
        <button className="row" style={rowBtn} disabled={sync.isPending}
          onClick={() => sync.mutate(undefined, { onSuccess: (r) => setNote(r.skipped ? 'Already synced a moment ago' : 'Synced'), onError: (e) => setErr(errMsg(e)) })}>
          <span className="row-mid">
            <span className="row-title">{sync.isPending ? 'Syncing…' : 'Sync now'}</span>
            <span className="row-sub">{note ?? `Last synced ${timeAgo(lastSyncAt)}`}</span>
          </span>
        </button>
        <button className="row" style={rowBtn} onClick={() => { onClose(); nav('/wealth#connections'); }}>
          <span className="row-mid"><span className="row-title">Connections</span><span className="row-sub">Linked institutions</span></span>
        </button>
        {me && (
          <div className="row" role="group" aria-label="Signed in as">
            <span className="row-mid"><span className="row-title">{me.displayName}</span><span className="row-sub">@{me.username} · {me.role === 'admin' ? 'Admin' : 'Member'}{envName ? ` · ${envName}` : ''}{meData?.environment?.plaidMode === 'sandbox' && <TestBadge />}</span></span>
          </div>
        )}
        {(meData?.environments.length ?? 0) > 1 && (
          <button className="row" style={rowBtn} onClick={() => setPanel('env')}>
            <span className="row-mid"><span className="row-title">Environment</span><span className="row-sub">{envName ?? 'Choose one'} · Switch household</span></span>
          </button>
        )}
        <button className="row" style={rowBtn} onClick={() => setPanel('categories')}>
          <span className="row-mid"><span className="row-title">Categories</span><span className="row-sub">Add your own for budgets and transactions</span></span>
        </button>
        <button className="row" style={rowBtn} onClick={() => setPanel('name')}>
          <span className="row-mid"><span className="row-title">Your name</span><span className="row-sub">{me?.displayName ?? ''}</span></span>
        </button>
        <button className="row" style={rowBtn} onClick={() => setPanel('password')}>
          <span className="row-mid"><span className="row-title">Change password</span><span className="row-sub">Signs out your other devices</span></span>
        </button>
        <button className="row" style={rowBtn} onClick={() => setPanel('codes')}>
          <span className="row-mid"><span className="row-title">Recovery codes</span><span className="row-sub">Generate a new set</span></span>
        </button>
        {me?.role === 'admin' && (
          <button className="row" style={rowBtn} onClick={() => setPanel('people')}>
            <span className="row-mid"><span className="row-title">People</span><span className="row-sub">Add and manage who is in {envName ?? 'this household'}</span></span>
          </button>
        )}
        {me?.role === 'admin' && meData?.environment && (
          <button className="row" style={rowBtn} onClick={() => setPanel('envname')}>
            <span className="row-mid"><span className="row-title">Environment name</span><span className="row-sub">{meData.environment.name}</span></span>
          </button>
        )}
        {me?.platformOwner && (
          <button className="row" style={rowBtn} onClick={() => setPanel('platform')}>
            <span className="row-mid"><span className="row-title">Environments</span><span className="row-sub">Create and manage households</span></span>
          </button>
        )}
        <div className="row" role="group" aria-label="Appearance">
          <span className="row-mid"><span className="row-title">Appearance</span></span>
          <span className="row-sub">Alpine</span>
        </div>
        {import.meta.env.DEV && (
          <button className="row" style={rowBtn} disabled={seeding} onClick={seed}>
            <span className="row-mid"><span className="row-title">{seeding ? 'Seeding…' : 'Seed sandbox data'}</span><span className="row-sub">Development only</span></span>
          </button>
        )}
        <button className="row" style={rowBtn} onClick={logout}>
          <span className="row-mid"><span className="row-title" style={{ color: 'var(--over-text)' }}>Log out</span></span>
        </button>
      </div>
    </Sheet>
  );
}
