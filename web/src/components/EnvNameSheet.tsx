import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, errMsg } from '../api';
import { Sheet } from './Sheet';
import { ErrorBanner } from './bits';

/** Environment admins: rename the household shown in Settings and the switcher. */
export function EnvNameSheet({ envId, current, onClose }: { envId: string; current: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(current);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ok = name.trim().length > 0 && name.trim() !== current;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ok || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await api(`/api/environments/${envId}`, { method: 'PATCH', body: { name: name.trim() } });
      await qc.invalidateQueries({ queryKey: ['me'] });
      onClose();
    } catch (ex) {
      setErr(errMsg(ex));
      setBusy(false);
    }
  };

  return (
    <Sheet title="Environment name" onClose={onClose}>
      <form onSubmit={submit} className="stack">
        <p className="hint">The name of this household, shown to everyone in it.</p>
        <label className="stack" style={{ gap: 8 }}>
          <span className="sr-only">Environment name</span>
          <input className="field" maxLength={60} placeholder="Environment name" value={name} onChange={(e) => setName(e.target.value)} data-autofocus />
        </label>
        {err && <ErrorBanner message={err} />}
        <button className="btn-gold" type="submit" disabled={!ok || busy}>{busy ? 'Saving…' : 'Save'}</button>
      </form>
    </Sheet>
  );
}
