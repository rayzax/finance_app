import { useState } from 'react';
import { errMsg } from '../api';
import { useMe, useSwitchEnvironment } from '../hooks';
import { Ico } from '../icons';
import { Sheet } from './Sheet';
import { ErrorBanner, TestBadge } from './bits';

/** Pick the active environment (shown only to people who belong to more than one). */
export function EnvSwitchSheet({ onClose }: { onClose: () => void }) {
  const me = useMe().data;
  const sw = useSwitchEnvironment();
  const [err, setErr] = useState<string | null>(null);
  const current = me?.environment?.id;

  const pick = (id: string) => {
    if (id === current) return onClose();
    setErr(null);
    sw.mutate(id, { onSuccess: onClose, onError: (e) => setErr(errMsg(e)) });
  };

  return (
    <Sheet title="Environment" onClose={onClose}>
      <p className="hint">Each environment is a separate household with its own accounts, spending and goals. Switching changes everything you see.</p>
      {err && <ErrorBanner message={err} />}
      <div role="radiogroup" aria-label="Environment">
        {(me?.environments ?? []).map((e) => (
          <button key={e.id} className="row" role="radio" aria-checked={e.id === current} disabled={sw.isPending}
            style={{ background: 'transparent', border: 0, borderTop: '1px solid var(--line-soft)', textAlign: 'left' }} onClick={() => pick(e.id)}>
            <span className="row-mid">
              <span className="row-title">{e.name}{e.plaidMode === 'sandbox' && <TestBadge />}</span>
              <span className="row-sub">{e.role === 'admin' ? 'Admin' : 'Member'}</span>
            </span>
            <span style={{ color: 'var(--gold)', width: 18, height: 18 }}>{e.id === current && <Ico name="check" size={18} sw={2.2} />}</span>
          </button>
        ))}
      </div>
    </Sheet>
  );
}
