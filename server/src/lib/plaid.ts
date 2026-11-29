import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid';
import { getConfig } from './config';

/** Each Reserve environment links banks in exactly one Plaid environment. Items remember theirs. */
export type PlaidMode = 'sandbox' | 'production';
export const PLAID_MODES: readonly PlaidMode[] = ['sandbox', 'production'];
export const isPlaidMode = (v: unknown): v is PlaidMode => v === 'sandbox' || v === 'production';
/** The mode of an item or environment that predates per-environment modes: everything stored before was sandbox. */
export const modeOrSandbox = (v: { plaidMode?: PlaidMode } | undefined | null): PlaidMode => v?.plaidMode ?? 'sandbox';

/** Thrown when a mode has no credentials configured (in practice: no PLAID_PRODUCTION_SECRET). Never crashes the process. */
export class PlaidNotConfiguredError extends Error {
  constructor(readonly mode: PlaidMode) {
    super(`plaid_not_configured:${mode}`);
  }
}

/** Plaid uses one client id for every environment and a separate secret per environment. */
function secretFor(mode: PlaidMode): string {
  const cfg = getConfig();
  return mode === 'production' ? cfg.plaidProductionSecret : cfg.plaidSecret;
}

export function plaidConfigured(mode: PlaidMode): boolean {
  return !!getConfig().plaidClientId && !!secretFor(mode);
}

const clients = new Map<PlaidMode, PlaidApi>();

/** The Plaid client for one mode, created on first use. Throws PlaidNotConfiguredError without credentials. */
export function plaid(mode: PlaidMode): PlaidApi {
  let client = clients.get(mode);
  if (!client) {
    if (!plaidConfigured(mode)) throw new PlaidNotConfiguredError(mode);
    client = new PlaidApi(
      new Configuration({
        basePath: PlaidEnvironments[mode],
        baseOptions: {
          headers: {
            'PLAID-CLIENT-ID': getConfig().plaidClientId,
            'PLAID-SECRET': secretFor(mode),
            'Plaid-Version': '2020-09-14',
          },
        },
      }),
    );
    clients.set(mode, client);
  }
  return client;
}

/** For tests: drop the cached clients (and so re-read credentials from config). */
export function resetPlaidClients(): void {
  clients.clear();
}

export interface RedactedError {
  error_type?: string;
  error_code?: string;
  request_id?: string;
  status?: number;
  message?: string;
}

/**
 * Reduce any error to a loggable shape. Plaid SDK (axios) errors embed request
 * config including secrets and access tokens, so the raw error is never logged.
 */
export function redactPlaidError(err: unknown): RedactedError {
  const e = err as any;
  const data = e?.response?.data;
  if (data && typeof data === 'object') {
    return {
      error_type: data.error_type,
      error_code: data.error_code,
      request_id: data.request_id,
      status: e.response?.status,
    };
  }
  return { status: e?.response?.status, message: typeof e?.message === 'string' ? e.message.slice(0, 200) : 'unknown error' };
}

export const plaidErrorCode = (err: unknown): string | undefined => (err as any)?.response?.data?.error_code;

export function logPlaidError(context: string, err: unknown): void {
  console.error(`[plaid] ${context}`, JSON.stringify(redactPlaidError(err)));
}
