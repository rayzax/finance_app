import { hostname, userInfo } from 'node:os';
import { createInterface } from 'node:readline';
import { audit, setAuditSink, type AuditEvent } from '../lib/audit';
import { hashPassword } from '../lib/auth';
import { resetConfig } from '../lib/config';
import { rawCol } from '../lib/db';
import { envPlaidMode, FirestoreEnvironmentStore, HOME_ENV_ID, HOME_ENV_NAME, setEnvPlaidMode } from '../lib/environments';
import { countEnvItems, EnvRepo } from '../lib/envRepo';
import { _resetSyncState, syncItem } from '../lib/sync';
import { isPlaidMode } from '../lib/plaid';
import { migratePlaidModes, runMigration } from '../lib/migrate';
import { generateTemporaryPassword } from '../lib/passwordPolicy';
import { FirestoreUserStore, newUserDoc, normalizeUsername, USERNAME_RE, type StoredUser } from '../lib/users';

/**
 * Break-glass admin CLI. Talks straight to Firestore with the operator's own Application Default Credentials
 * (`gcloud auth application-default login`), bypassing the web app. Run it through scripts/admin.sh.
 *
 *   reset-password <username> [--reset-mfa]   new compliant temporary password (printed ONCE on stdout), forces a change
 *   migrate                                   convert a single-household database to environments (idempotent)
 *   list-users                                username, platformOwner, memberships, mfaEnrolled, disabled (no secrets)
 *   list-envs                                 id, name, plaidMode (sandbox|production), members, linked items
 *   backfill-tx-details [--env <id|name>]     Re-fetch every linked item's transaction history so older transactions pick up
                                            the extra Plaid details (bank description, location, ...). Resets each item's
                                            sync cursor and syncs; hand-set categories are kept. Needs the Plaid keys in the
                                            environment (PLAID_CLIENT_ID, PLAID_SECRET, PLAID_PRODUCTION_SECRET).
  set-env-mode <env> <sandbox|production>   change an environment's Plaid mode (only while it has no linked items)
 *
 * Options: --project <id> (or GOOGLE_CLOUD_PROJECT), --database <name> (or FIRESTORE_DATABASE, default "finance"),
 *          --region <r> (KMS key location, default us-central1), --yes (skip the confirmation), --json (list-users, list-envs).
 * stdout carries only the command's result (the password, or the table), so it is safe to capture; everything else is stderr.
 */
export interface CliIo {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Ask a question on the terminal; resolves the typed line. */
  ask: (q: string) => Promise<string>;
}
export interface CliDeps { env?: NodeJS.ProcessEnv; bcryptCost?: number; now?: () => number; operator?: string }

export class CliError extends Error {}

export const USAGE = `Usage: admin <command> [options]

Commands:
  reset-password <username> [--reset-mfa]   Issue a new temporary password (printed once on stdout). The person must
                                            choose their own at next sign-in. --reset-mfa also clears their authenticator
                                            and recovery codes so they enroll again. If the username does not exist and
                                            there are no users at all, it is created as platform owner + admin of "Home".
  migrate                                   Convert a single-household database to environments (idempotent).
  list-users                                List accounts (no hashes or secrets). --json for machine-readable output.
  list-envs                                 List environments with their Plaid mode, people and linked items. --json too.
  set-env-mode <env> <sandbox|production>   Change an environment's Plaid mode, by id or name. Refused while it has
                                            linked institutions (remove them in the app first).

Options:
  --project <id>     GCP project (or GOOGLE_CLOUD_PROJECT). Required unless FIRESTORE_EMULATOR_HOST is set.
  --database <name>  Firestore database (or FIRESTORE_DATABASE). Default: finance
  --region <region>  Region of the KMS key ring. Default: us-central1
  --yes              Do not ask for confirmation.

Credentials: gcloud auth application-default login   (your own account; needs Firestore access on the project)`;

interface Parsed { command: string; positional: string[]; flags: Map<string, string | true> }
const VALUE_FLAGS = new Set(['project', 'database', 'region', 'env']);
const BOOL_FLAGS = new Set(['reset-mfa', 'yes', 'json', 'help']);

export function parseArgs(argv: string[]): Parsed {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const [name, inline] = a.slice(2).split(/=(.*)/s, 2);
    if (VALUE_FLAGS.has(name)) {
      const v = inline ?? argv[++i];
      if (!v || v.startsWith('--')) throw new CliError(`--${name} needs a value`);
      flags.set(name, v);
    } else if (BOOL_FLAGS.has(name)) flags.set(name, true);
    else throw new CliError(`Unknown option --${name}\n\n${USAGE}`);
  }
  return { command: positional[0] ?? '', positional: positional.slice(1), flags };
}

/** Where to connect, from args then environment. Throws CliError with what to do when something is missing. */
export function resolveTarget(flags: Map<string, string | true>, env: NodeJS.ProcessEnv) {
  const emulator = env.FIRESTORE_EMULATOR_HOST?.trim() || undefined;
  const projectId = (flags.get('project') as string | undefined) ?? env.GOOGLE_CLOUD_PROJECT?.trim();
  if (!projectId) {
    throw new CliError('No project. Pass --project <project-id> (or set GOOGLE_CLOUD_PROJECT), or use scripts/admin.sh <project-id> <command>.');
  }
  const database = (flags.get('database') as string | undefined) ?? env.FIRESTORE_DATABASE?.trim() ?? 'finance';
  const region = (flags.get('region') as string | undefined) ?? env.REGION?.trim() ?? 'us-central1';
  const kmsKeyName = env.KMS_KEY_NAME?.trim() || `projects/${projectId}/locations/${region}/keyRings/reserve/cryptoKeys/plaid-tokens`;
  return { projectId, database, emulator, kmsKeyName };
}

const describeCredsError = (e: unknown): string | undefined => {
  const m = e instanceof Error ? e.message : String(e);
  if (/default credentials|Could not load|invalid_grant|reauth|UNAUTHENTICATED/i.test(m)) {
    return 'Google credentials are missing or expired. Run: gcloud auth application-default login';
  }
  if (/PERMISSION_DENIED/i.test(m)) return `Permission denied. Your Google account needs Firestore access (roles/datastore.user) on the project. (${m})`;
  return undefined;
};

export async function runCli(argv: string[], io: CliIo, deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  try {
    const { command, positional, flags } = parseArgs(argv);
    if (flags.has('help') || !command || command === 'help') {
      io.err(USAGE);
      return command || flags.has('help') ? 0 : 2;
    }
    if (!['reset-password', 'migrate', 'list-users', 'list-envs', 'set-env-mode', 'backfill-tx-details'].includes(command)) throw new CliError(`Unknown command "${command}"\n\n${USAGE}`);

    const target = resolveTarget(flags, env);
    process.env.GOOGLE_CLOUD_PROJECT = target.projectId;
    process.env.FIRESTORE_DATABASE = target.database;
    process.env.KMS_KEY_NAME = target.kmsKeyName;
    resetConfig();
    // Audit lines go to stderr here, so stdout stays clean for the password / table.
    setAuditSink((l) => io.err(l));

    const where = target.emulator ? `emulator ${target.emulator}` : `PRODUCTION project ${target.projectId}, database ${target.database}`;
    io.err(`Target: ${where}`);

    const users = new FirestoreUserStore();
    const envs = new FirestoreEnvironmentStore();
    const operator = deps.operator ?? `${userInfo().username}@${hostname()}`;
    const record = async (event: AuditEvent, fields: { userId?: string | null; username?: string | null; changes?: string[] } = {}) => {
      audit(event, { ...fields, actorUsername: `cli:${operator}` });
      // Durable record too: CLI actions bypass the app, so there is no Cloud Run request log to find them in.
      await rawCol.adminAudit().add({ event, at: new Date(now()).toISOString(), operator, project: target.projectId, ...fields });
    };
    const confirm = async (what: string) => {
      if (flags.has('yes') || target.emulator) return;
      const typed = (await io.ask(`${what}\nType the project id (${target.projectId}) to continue: `)).trim();
      if (typed !== target.projectId) throw new CliError('Aborted.');
    };

    if (command === 'list-users') {
      const names = new Map((await envs.list()).map((e) => [e.id, e.name]));
      const rows = (await users.list()).map((u) => ({
        username: u.username, platformOwner: u.platformOwner, mfaEnrolled: u.totpEnabled, disabled: u.disabled,
        memberships: Object.entries(u.memberships).map(([id, role]) => ({ environment: names.get(id) ?? id, role })),
      }));
      await record('cli_list_users');
      if (flags.has('json')) io.out(JSON.stringify(rows, null, 2) + '\n');
      else {
        const line = (c: string[]) => c.map((x, i) => x.padEnd([20, 14, 40, 12, 9][i])).join('  ').trimEnd();
        io.out([line(['USERNAME', 'PLATFORMOWNER', 'MEMBERSHIPS', 'MFAENROLLED', 'DISABLED']),
          ...rows.map((r) => line([r.username, String(r.platformOwner), r.memberships.map((m) => `${m.environment}:${m.role}`).join(',') || '-', String(r.mfaEnrolled), String(r.disabled)]))].join('\n') + '\n');
      }
      return 0;
    }

    if (command === 'list-envs') {
      const members = (await users.list());
      const rows = [];
      for (const e of await envs.list()) {
        rows.push({
          id: e.id, name: e.name, plaidMode: envPlaidMode(e), plaidModeStored: !!e.plaidMode,
          members: members.filter((u) => u.memberships[e.id]).length, items: await countEnvItems(e.id),
        });
      }
      await record('cli_list_envs');
      if (flags.has('json')) io.out(JSON.stringify(rows, null, 2) + '\n');
      else {
        const line = (c: string[]) => c.map((x, i) => x.padEnd([26, 24, 12, 8, 6][i])).join('  ').trimEnd();
        io.out([line(['ID', 'NAME', 'PLAIDMODE', 'MEMBERS', 'ITEMS']),
          ...rows.map((r) => line([r.id, r.name, r.plaidMode + (r.plaidModeStored ? '' : '*'), String(r.members), String(r.items)]))].join('\n') + '\n');
        if (rows.some((r) => !r.plaidModeStored)) io.err('* no mode stored yet (treated as sandbox); it is written at the next server start or with: migrate');
      }
      return 0;
    }

    if (command === 'backfill-tx-details') {
      const all = await envs.list();
      const want = flags.get('env') as string | undefined;
      const picked = want ? all.filter((e) => e.id === want || e.name.toLowerCase() === want.toLowerCase()) : all;
      if (!picked.length) throw new CliError(want ? `No environment "${want}". Run list-envs to see them.` : 'No environments.');
      await confirm(`Re-sync the full transaction history of ${picked.length} environment(s) to fill in transaction details.`);
      _resetSyncState();
      const lines: string[] = [];
      for (const e of picked) {
        const repo = new EnvRepo(e.id);
        for (const item of await repo.items.list()) {
          await repo.items.merge(item.id, { cursor: null });
          const res = await syncItem(item.id);
          lines.push(`${e.id}/${item.institutionName}: ${res.status} (${res.added} transactions refreshed)`);
        }
      }
      await record('cli_backfill_tx_details', { changes: lines.length ? lines : ['no items'] });
      io.out(lines.join('\n') + (lines.length ? '\n' : ''));
      return 0;
    }

    if (command === 'set-env-mode') {
      if (positional.length !== 2 || !isPlaidMode(positional[1])) throw new CliError(`set-env-mode needs <environment> and sandbox|production\n\n${USAGE}`);
      const all = await envs.list();
      const want = positional[0];
      const env = all.find((e) => e.id === want) ?? all.find((e) => e.name.toLowerCase() === want.toLowerCase());
      if (!env) throw new CliError(`No environment "${want}". Run list-envs to see them.`);
      await confirm(`Set the Plaid mode of "${env.name}" (${env.id}) to ${positional[1]}.`);
      const out = await setEnvPlaidMode(envs, env.id, positional[1]);
      if (!out.ok) throw new CliError(out.reason === 'has_items' ? `"${env.name}" has linked institutions. Remove them in the app first; the mode cannot change under existing items.` : `No environment "${want}".`);
      await record('cli_set_env_mode', { changes: [`env:${env.id}`, `plaidMode:${envPlaidMode(env)}->${positional[1]}`] });
      io.err(out.changed ? `"${env.name}" is now ${positional[1]}.` : `"${env.name}" was already ${positional[1]}.`);
      return 0;
    }

    if (command === 'migrate') {
      await confirm('This converts the database to environments (idempotent; take a Firestore export first if you have not).');
      const res = await runMigration({ envStore: envs, now, bootstrapUsername: (env.BOOTSTRAP_ADMIN_USERNAME?.trim() || 'drew').toLowerCase() });
      const modes = await migratePlaidModes(envs);
      await record('cli_migrate', { changes: [`status:${res.status}`, ...Object.entries(res.counts).map(([k, v]) => `${k}:${v}`), `plaidMode:environments:${modes.environments}`, `plaidMode:items:${modes.items}`] });
      io.err(`Migration: ${res.status} ${JSON.stringify(res.counts)}`);
      io.err(`Plaid modes: ${JSON.stringify(modes)}`);
      return 0;
    }

    // ---- reset-password ----
    if (positional.length !== 1) throw new CliError(`reset-password needs exactly one username\n\n${USAGE}`);
    const username = normalizeUsername(positional[0]);
    if (!USERNAME_RE.test(username)) throw new CliError(`"${positional[0]}" is not a valid username (3-32 of a-z 0-9 . _ -)`);
    const resetMfa = flags.has('reset-mfa');
    const cost = deps.bcryptCost;

    let user: StoredUser | undefined = await users.getByUsername(username);
    if (!user) {
      if (!(await users.isEmpty())) throw new CliError(`No user "${username}". Run list-users to see the accounts.`);
      await confirm(`There are no users at all. This creates "${username}" as platform owner and admin of the environment "${HOME_ENV_NAME}".`);
      // Legacy single-household data (if any) is converted first, so it lands in Home before the owner exists.
      await runMigration({ envStore: envs, now, bootstrapUsername: username });
      await envs.create(HOME_ENV_NAME, null, new Date(now()), HOME_ENV_ID, 'sandbox');
      const temp = generateTemporaryPassword();
      user = await users.create(newUserDoc({
        username, displayName: username, memberships: { [HOME_ENV_ID]: 'admin' }, platformOwner: true,
        passwordHash: await hashPassword(temp, cost), mustChangePassword: true, createdBy: null, now: new Date(now()),
      }));
      await runMigration({ envStore: envs, now, bootstrapUsername: username }); // finalize (marks Home complete)
      await record('cli_bootstrap_owner', { userId: user.id, username, changes: ['platformOwner', `admin:${HOME_ENV_ID}`] });
      io.err(`Created platform owner "${username}" (admin of ${HOME_ENV_NAME}). They set up two-step sign-in at first sign-in. Temporary password follows on stdout; it is not shown again.`);
      io.out(temp + '\n');
      return 0;
    }

    await confirm(`Reset the password${resetMfa ? ' and two-step sign-in' : ''} of "${username}" and sign them out everywhere.`);
    const temp = generateTemporaryPassword();
    const passwordHash = await hashPassword(temp, cost);
    const out = await users.mutate(user.id, (u) => ({
      patch: {
        passwordHash, mustChangePassword: true, sessionVersion: u.sessionVersion + 1,
        failedLogins: 0, failedWindowStart: null, lockedUntil: null,
        ...(resetMfa ? { totpSecretEnc: null, totpPendingEnc: null, totpEnabled: false, totpLastStep: 0, recoveryCodes: [] } : {}),
      },
    }));
    if (!out.ok) throw new CliError(`Could not update "${username}" (${out.reason}). Try again.`);
    await record('cli_reset_password', { userId: user.id, username, changes: ['password', 'lockout_cleared', ...(resetMfa ? ['mfa_reset'] : [])] });
    if (user.disabled) io.err('Note: this account is DISABLED. The reset does not enable it; a platform owner can enable it in the app.');
    io.err(`Password reset for "${username}"${resetMfa ? ' (two-step sign-in cleared: they enroll again)' : ''}. They must change it at next sign-in. Temporary password follows on stdout; it is not shown again.`);
    io.out(temp + '\n');
    return 0;
  } catch (e) {
    if (e instanceof CliError) { io.err(`Error: ${e.message}`); return e.message === 'Aborted.' ? 1 : 2; }
    io.err(`Error: ${describeCredsError(e) ?? (e instanceof Error ? e.message : String(e))}`);
    return 1;
  } finally {
    setAuditSink(null);
  }
}

if (require.main === module) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const io: CliIo = {
    out: (s) => void process.stdout.write(s),
    err: (s) => void process.stderr.write(s.endsWith('\n') ? s : s + '\n'),
    ask: (q) => new Promise((resolve) => rl.question(q, resolve)),
  };
  void runCli(process.argv.slice(2), io).then((code) => { rl.close(); process.exit(code); });
}
