import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { Ridge } from '../icons';
import type { Me } from '../types';
import { PlatformEnvsSheet } from './PlatformEnvsSheet';

/** A signed-in user who belongs to no environment: there is no data to show, only a clear explanation. */
export function NoEnvironmentScreen({ me }: { me: Me }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const logout = async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* leave anyway */ }
    qc.clear();
    nav('/login', { replace: true });
  };
  return (
    <main className="screen" style={{ minHeight: '100dvh', justifyContent: 'center', gap: 22 }}>
      <Ridge className="ridge" />
      <h1 className="serif" style={{ fontSize: 34, fontWeight: 600, textAlign: 'center', lineHeight: 1.05 }}>No environment yet</h1>
      <p className="hint" style={{ textAlign: 'center' }}>
        {me.user.platformOwner
          ? 'You are not a member of any household, so there are no accounts to show. Create an environment and name its first admin.'
          : 'Your account is not part of any household yet. Ask the person who runs yours to add you, then sign in again.'}
      </p>
      {me.user.platformOwner && <button className="btn-gold" onClick={() => setOpen(true)}>Manage environments</button>}
      <button type="button" className="link-btn" style={{ color: 'var(--muted-2)' }} onClick={logout}>Sign out</button>
      {open && <PlatformEnvsSheet onClose={() => setOpen(false)} />}
    </main>
  );
}
