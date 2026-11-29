import { createContext, createElement, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { usePlaidLink, type PlaidLinkOnSuccessMetadata } from 'react-plaid-link';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError, errMsg } from './api';
import { useMe } from './hooks';

export const LINKING_UNAVAILABLE = "Bank linking isn't available yet for this environment.";

/**
 * OAuth banks leave the page: Link goes to the bank and the bank returns to /oauth-return, a fresh page load. The link
 * token that started the flow must be handed to Link again there, so it is kept across the trip. sessionStorage is the
 * natural home (per tab, gone with it); a short-lived localStorage copy covers an installed (home-screen) app that was
 * evicted from memory while the user was at the bank. Link tokens expire on their own and cannot move money.
 */
const SAVED_KEY = 'reserve.plaid.link';
const SAVED_MAX_AGE_MS = 30 * 60_000;
interface SavedLink { token: string; itemId?: string; at: number }

function saveLink(v: SavedLink) {
  const raw = JSON.stringify(v);
  try { sessionStorage.setItem(SAVED_KEY, raw); } catch { /* storage blocked */ }
  try { localStorage.setItem(SAVED_KEY, raw); } catch { /* storage blocked */ }
}
function loadLink(): SavedLink | null {
  for (const store of [() => sessionStorage, () => localStorage]) {
    try {
      const raw = store().getItem(SAVED_KEY);
      const v = raw ? (JSON.parse(raw) as SavedLink) : null;
      if (v && typeof v.token === 'string' && Date.now() - v.at < SAVED_MAX_AGE_MS) return v;
    } catch { /* unreadable: try the next */ }
  }
  return null;
}
function clearLink() {
  try { sessionStorage.removeItem(SAVED_KEY); } catch { /* ignore */ }
  try { localStorage.removeItem(SAVED_KEY); } catch { /* ignore */ }
}

/**
 * start()          -> link a new account
 * start(itemId)    -> update mode (Reconnect); on success we sync that item (never debounced)
 */
function usePlaidImpl() {
  const qc = useQueryClient();
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receivedRedirectUri, setReceivedRedirectUri] = useState<string | undefined>(undefined);
  const itemRef = useRef<string | undefined>(undefined);
  // The active environment's Plaid mode may have no credentials on the server yet (production before its secret exists).
  const available = useMe().data?.environment?.plaidAvailable !== false;

  const onSuccess = useCallback(
    async (publicToken: string | null, meta: PlaidLinkOnSuccessMetadata) => {
      setBusy(true);
      try {
        if (itemRef.current) {
          await api(`/api/items/${encodeURIComponent(itemRef.current)}/sync`, { method: 'POST' });
        } else {
          await api('/api/plaid/exchange', {
            method: 'POST',
            body: {
              public_token: publicToken ?? '',
              institution: { institution_id: meta.institution?.institution_id ?? '', name: meta.institution?.name ?? 'Institution' },
            },
          });
        }
        await qc.invalidateQueries();
      } catch (e) {
        setError(errMsg(e));
      } finally {
        clearLink();
        setBusy(false);
        setToken(null);
        setReceivedRedirectUri(undefined);
      }
    },
    [qc],
  );

  const { open, ready } = usePlaidLink({
    token,
    receivedRedirectUri,
    onSuccess,
    onExit: (err) => {
      if (err) setError(err.display_message || err.error_message || 'Plaid Link closed with an error');
      clearLink();
      setToken(null);
      setReceivedRedirectUri(undefined);
    },
  });

  useEffect(() => {
    if (token && ready) open();
  }, [token, ready, open]);

  const start = useCallback(async (itemId?: string) => {
    setError(null);
    if (!available) { setError(LINKING_UNAVAILABLE); return; }
    setBusy(true);
    try {
      itemRef.current = itemId;
      const r = await api<{ link_token: string }>('/api/plaid/link-token', { method: 'POST', body: itemId ? { itemId } : {} });
      saveLink({ token: r.link_token, itemId, at: Date.now() });
      setToken(r.link_token);
    } catch (e) {
      setError(e instanceof ApiError && e.message === 'bank_linking_unavailable' ? LINKING_UNAVAILABLE : errMsg(e));
    } finally {
      setBusy(false);
    }
  }, [available]);

  /** On /oauth-return: re-open Link where the bank handed the user back. False when the saved link token is gone. */
  const resume = useCallback((): boolean => {
    const saved = loadLink();
    if (!saved) return false;
    itemRef.current = saved.itemId;
    setReceivedRedirectUri(window.location.href);
    setToken(saved.token);
    return true;
  }, []);

  // True from the moment a link flow starts until Link has closed and the result was handled.
  const active = busy || token !== null;

  return { start, resume, active, available, busy, error, clearError: () => setError(null) };
}

// One Plaid Link instance for the whole app: usePlaidLink injects Plaid's script on every mount,
// and loading it more than once is unsupported.
type PlaidApi = ReturnType<typeof usePlaidImpl>;
const PlaidContext = createContext<PlaidApi | null>(null);

export function PlaidProvider({ children }: { children: ReactNode }) {
  return createElement(PlaidContext.Provider, { value: usePlaidImpl() }, children);
}

export function usePlaid(): PlaidApi {
  const v = useContext(PlaidContext);
  if (!v) throw new Error('usePlaid must be used inside PlaidProvider');
  return v;
}
