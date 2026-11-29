export interface PolicyReason { code: string; message: string }

export class ApiError extends Error {
  status: number;
  /** Password-policy failures, when the server sent them (400 on password routes). */
  reasons: PolicyReason[];
  constructor(status: number, message: string, reasons: PolicyReason[] = []) {
    super(message);
    this.status = status;
    this.reasons = reasons;
  }
}

let onNoEnvironment: (() => void) | null = null;
/** Called when any request answers 403 no_environment (the user was removed from, or never had, an environment). */
export function setNoEnvironmentHandler(fn: (() => void) | null) {
  onNoEnvironment = fn;
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null) {
  onUnauthorized = fn;
}

let onPasswordChangeRequired: (() => void) | null = null;
/** Called when any request answers 403 password_change_required (routes to the change-password screen). */
export function setPasswordChangeHandler(fn: (() => void) | null) {
  onPasswordChangeRequired = fn;
}

interface Opts {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** do not treat a 401 as "session expired" (used by login and the auth probe) */
  noRedirect?: boolean;
}

export async function api<T>(path: string, opts: Opts = {}): Promise<T> {
  const headers: Record<string, string> = { 'X-Requested-With': 'reserve' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, {
    method: opts.method ?? 'GET',
    headers,
    credentials: 'same-origin',
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401 && !opts.noRedirect) {
    onUnauthorized?.();
    throw new ApiError(401, 'Signed out');
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* empty body */
  }
  if (res.status === 403 && (data as { error?: string } | null)?.error === 'password_change_required') {
    onPasswordChangeRequired?.();
    throw new ApiError(403, 'Change your password to continue');
  }
  if (res.status === 403 && (data as { error?: string } | null)?.error === 'no_environment') {
    onNoEnvironment?.();
    throw new ApiError(403, 'No environment');
  }
  if (!res.ok) {
    const body = data as { error?: string; reasons?: PolicyReason[] } | null;
    throw new ApiError(res.status, body?.error ?? `Request failed (${res.status})`, Array.isArray(body?.reasons) ? body.reasons : []);
  }
  return data as T;
}

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');
