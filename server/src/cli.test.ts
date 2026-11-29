import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runCli, parseArgs, resolveTarget, CliError, type CliIo } from './cli/admin';
import { checkPassword } from './lib/auth';
import { setFirestoreForTests } from './lib/db';
import { FirestoreEnvironmentStore } from './lib/environments';
import { checkPasswordPolicy } from './lib/passwordPolicy';
import { FirestoreUserStore, newUserDoc } from './lib/users';
import { FakeFirestore } from './testing/fakeFirestore';
import { baseEnv, hashPw, restoreEnv, saveEnv } from './testHelpers';

let fake: FakeFirestore;
let out: string;
let err: string;
let answers: string[];
const io = (): CliIo => ({ out: (s) => { out += s; }, err: (s) => { err += s + '\n'; }, ask: async () => answers.shift() ?? '' });
const run = (...argv: string[]) => runCli([...argv, '--project', 'proj-x'], io(), { env: {}, bcryptCost: 4, operator: 'tester@box' });

async function seedAlice() {
  const store = new FirestoreUserStore();
  const doc = newUserDoc({ username: 'alice', displayName: 'Alice', memberships: { home: 'admin' }, platformOwner: true, passwordHash: hashPw(), mustChangePassword: false, createdBy: null, now: new Date() });
  Object.assign(doc, { totpEnabled: true, totpSecretEnc: 'dev:secret', recoveryCodes: ['h1', 'h2'], failedLogins: 7, lockedUntil: '2999-01-01T00:00:00Z', sessionVersion: 3 });
  return store.create(doc);
}

beforeAll(saveEnv);
afterAll(() => { restoreEnv(); setFirestoreForTests(null); });
beforeEach(() => { baseEnv(); fake = new FakeFirestore(); setFirestoreForTests(fake); out = ''; err = ''; answers = []; });
afterEach(() => setFirestoreForTests(null));

describe('admin CLI', () => {
  it('reset-password: prints a compliant temporary password once on stdout and stores only its hash', async () => {
    const u = await seedAlice();
    answers = ['proj-x'];
    expect(await run('reset-password', 'alice')).toBe(0);
    const pw = out.trim();
    expect(out.split('\n').filter(Boolean)).toHaveLength(1); // stdout is only the password
    expect(checkPasswordPolicy(pw, { username: 'alice', displayName: 'Alice' }).ok).toBe(true);
    expect(pw.length).toBe(20);
    const after = (await new FirestoreUserStore().getById(u.id))!;
    expect(await checkPassword(pw, after.passwordHash)).toBe(true);
    expect(after.passwordHash).not.toContain(pw);
    expect(after).toMatchObject({ mustChangePassword: true, failedLogins: 0, failedWindowStart: null, lockedUntil: null, sessionVersion: 4, totpEnabled: true });
    expect(after.recoveryCodes).toEqual(['h1', 'h2']); // MFA untouched without --reset-mfa
    expect(err).not.toContain(pw);
    expect(JSON.stringify(fake.dump('adminAudit'))).not.toContain(pw);
  });

  it('reset-password --reset-mfa also clears TOTP and recovery codes', async () => {
    const u = await seedAlice();
    expect(await run('reset-password', 'alice', '--reset-mfa', '--yes')).toBe(0);
    expect(await new FirestoreUserStore().getById(u.id)).toMatchObject({ totpEnabled: false, totpSecretEnc: null, totpPendingEnc: null, recoveryCodes: [], totpLastStep: 0 });
  });

  it('asks for the project id and aborts on a wrong answer (nothing changes)', async () => {
    const u = await seedAlice();
    answers = ['wrong'];
    expect(await run('reset-password', 'alice')).toBe(1);
    expect(out).toBe('');
    expect((await new FirestoreUserStore().getById(u.id))!.sessionVersion).toBe(3);
  });

  it('writes an audit event (stderr line + durable adminAudit doc) for each command, naming the operator', async () => {
    await seedAlice();
    await run('reset-password', 'alice', '--yes');
    await run('list-users');
    await run('migrate', '--yes');
    const events = Object.values(fake.dump('adminAudit')).map((d) => (d as { event: string }).event).sort();
    expect(events).toEqual(['cli_list_users', 'cli_migrate', 'cli_reset_password']);
    expect(JSON.stringify(fake.dump('adminAudit'))).toContain('tester@box');
    expect(err).toContain('"event":"cli_reset_password"');
    expect(err).toContain('"actorUsername":"cli:tester@box"');
  });

  it('unknown user while other users exist is an error that points at list-users', async () => {
    await seedAlice();
    expect(await run('reset-password', 'nobody', '--yes')).toBe(2);
    expect(err).toMatch(/No user "nobody".*list-users/);
    expect(out).toBe('');
  });

  it('with no users at all it creates the platform owner + Home admin (and migrates legacy data first)', async () => {
    fake.seed('items', 'item1', { institutionName: 'Bank', accessTokenEnc: 'dev:x' }); // legacy data, no users
    fake.seed('transactions', 'tx1', { itemId: 'item1', date: '2026-01-01', month: '2026-01' });
    expect(await run('reset-password', 'drew', '--yes')).toBe(0);
    const pw = out.trim();
    const drew = (await new FirestoreUserStore().getByUsername('drew'))!;
    expect(drew).toMatchObject({ platformOwner: true, memberships: { home: 'admin' }, mustChangePassword: true, totpEnabled: false });
    expect(await checkPassword(pw, drew.passwordHash)).toBe(true);
    expect((await new FirestoreEnvironmentStore().get('home'))?.name).toBe('Home');
    expect((fake.dump('items').item1 as { envId: string }).envId).toBe('home');
    expect((fake.dump('transactions').tx1 as { envId: string }).envId).toBe('home');
    expect(Object.keys(fake.dump('adminAudit')).length).toBe(1);
  });

  it('list-users never prints hashes or secrets and shows memberships by environment name', async () => {
    await new FirestoreEnvironmentStore().create('Home', null, new Date(), 'home');
    await seedAlice();
    expect(await run('list-users')).toBe(0);
    expect(out).toMatch(/alice\s+true\s+Home:admin\s+true\s+false/);
    for (const secret of ['dev:secret', 'h1', '$2', 'passwordHash', 'totpSecretEnc']) expect(out).not.toContain(secret);
    out = '';
    await run('list-users', '--json');
    const rows = JSON.parse(out);
    expect(rows[0]).toEqual({ username: 'alice', platformOwner: true, mfaEnrolled: true, disabled: false, memberships: [{ environment: 'Home', role: 'admin' }] });
  });

  it('migrate converts and reports; running it twice is harmless', async () => {
    fake.seed('goals', 'g1', { name: 'x' });
    expect(await run('migrate', '--yes')).toBe(0);
    expect(err).toContain('Migration: migrated');
    expect(await run('migrate', '--yes')).toBe(0);
    expect(err).toContain('Migration: already_done');
  });

  it('argument and target errors are clear', async () => {
    expect(() => parseArgs(['list-users', '--wat'])).toThrow(/Unknown option --wat/);
    expect(() => parseArgs(['migrate', '--project'])).toThrow(CliError);
    expect(() => resolveTarget(new Map(), {})).toThrow(/No project\. Pass --project/);
    expect(resolveTarget(new Map(), { GOOGLE_CLOUD_PROJECT: 'p' })).toMatchObject({ projectId: 'p', database: 'finance', kmsKeyName: 'projects/p/locations/us-central1/keyRings/reserve/cryptoKeys/plaid-tokens' });
    expect(resolveTarget(new Map([['project', 'q'], ['region', 'europe-west1']]), { KMS_KEY_NAME: 'explicit' })).toMatchObject({ projectId: 'q', kmsKeyName: 'explicit' });
    expect(await runCli(['list-users'], io(), { env: {} })).toBe(2);
    expect(err).toContain('No project');
    err = '';
    expect(await runCli(['bogus', '--project', 'p'], io(), { env: {} })).toBe(2);
    expect(err).toContain('Unknown command');
    expect(await runCli(['reset-password', 'Bad Name!', '--project', 'p', '--yes'], io(), { env: {} })).toBe(2);
  });

  it('turns credential failures into the gcloud hint', async () => {
    setFirestoreForTests({ collection: () => { throw new Error('Could not load the default credentials.'); } });
    expect(await runCli(['list-users', '--project', 'p'], io(), { env: {} })).toBe(1);
    expect(err).toContain('gcloud auth application-default login');
  });
});

