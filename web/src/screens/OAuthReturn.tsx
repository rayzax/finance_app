import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Ridge } from '../icons';
import { usePlaid } from '../plaid';

/**
 * Where an OAuth bank sends the user back (`/oauth-return?oauth_state_id=...`). Re-opens Plaid Link with the link token
 * saved before the trip and the full return URL; Link finishes the bank step, then the usual exchange runs.
 */
export default function OAuthReturn() {
  const plaid = usePlaid();
  const nav = useNavigate();
  const [missing, setMissing] = useState(false);
  const started = useRef(false);
  const sawActive = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (!plaid.resume()) setMissing(true);
  }, [plaid]);

  // Once the flow has run (Link opened, finished or closed, exchange done) go back to the connections list.
  useEffect(() => {
    if (plaid.active) sawActive.current = true;
    else if (sawActive.current) nav('/wealth#connections', { replace: true });
  }, [plaid.active, nav]);

  if (missing) {
    return (
      <main className="screen" style={{ justifyContent: 'center', gap: 18, minHeight: '70dvh' }}>
        <Ridge className="ridge" />
        <h1 className="serif" style={{ fontSize: 30, fontWeight: 600, textAlign: 'center', lineHeight: 1.1 }}>Couldn&apos;t resume linking</h1>
        <p className="hint" style={{ textAlign: 'center' }}>
          Your bank sent you back, but this app has lost track of the connection you started. This can happen when the bank returns you to a different browser than the one you began in. Nothing was linked. Please start again from Wealth.
        </p>
        <button className="btn-gold" onClick={() => nav('/wealth#connections', { replace: true })}>Back to Wealth</button>
      </main>
    );
  }
  return (
    <main className="screen" style={{ justifyContent: 'center', alignItems: 'center', gap: 14, minHeight: '70dvh' }}>
      <span className="label wide" role="status">Finishing your bank connection…</span>
      {plaid.error && <p className="hint" role="alert" style={{ textAlign: 'center' }}>{plaid.error}</p>}
    </main>
  );
}
