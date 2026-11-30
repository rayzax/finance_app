/**
 * Structured auth/audit log lines (one JSON object per line, Cloud Logging picks up `severity`).
 * Never pass passwords, codes, secrets or tokens in `fields`; only ids, usernames and the client IP.
 */
export type AuditEvent =
  | 'login_success' | 'login_failure' | 'login_locked' | 'bootstrap_admin_created'
  | 'mfa_success' | 'mfa_failure' | 'mfa_recovery_code_used' | 'mfa_rate_limited'
  | 'mfa_enrolled' | 'recovery_codes_regenerated'
  | 'password_changed' | 'password_change_failure'
  | 'user_created' | 'user_updated' | 'user_deleted' | 'user_password_reset' | 'user_mfa_reset'
  | 'env_created' | 'env_renamed' | 'env_deleted' | 'env_switched' | 'env_migrated' | 'env_mode_changed'
  | 'membership_added' | 'membership_removed' | 'membership_role_changed' | 'user_disabled' | 'user_enabled'
  | 'category_created' | 'category_renamed' | 'category_deleted'
  | 'builtin_category_renamed' | 'builtin_category_deleted' | 'builtin_category_restored' | 'builtin_categories_restored'
  | 'password_policy_upgrade_required'
  | 'cli_reset_password' | 'cli_migrate' | 'cli_set_env_mode' | 'cli_list_envs' | 'cli_list_users' | 'cli_bootstrap_owner' | 'cli_backfill_tx_details'
  | 'logout';

export interface AuditFields {
  userId?: string | null;
  username?: string | null;
  ip?: string | null;
  actorId?: string | null;
  actorUsername?: string | null;
  /** The environment the event happened in (or about). */
  envId?: string | null;
  envName?: string | null;
  reason?: string;
  changes?: string[];
}

let sink: (line: string) => void = (l) => console.log(l);
/** Tests capture the log here. */
export function setAuditSink(fn: ((line: string) => void) | null) {
  sink = fn ?? ((l) => console.log(l));
}

const WARN = new Set<AuditEvent>(['login_failure', 'login_locked', 'mfa_failure', 'mfa_rate_limited', 'password_change_failure']);

export function audit(event: AuditEvent, fields: AuditFields = {}): void {
  sink(JSON.stringify({ severity: WARN.has(event) ? 'WARNING' : 'INFO', message: `auth:${event}`, event, ...fields }));
}
