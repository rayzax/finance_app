import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setFirestoreForTests } from './lib/db';
import { EnvRepo } from './lib/envRepo';
import { FirestoreEnvironmentStore } from './lib/environments';
import { runMigration } from './lib/migrate';
import { FirestoreUserStore } from './lib/users';
import { FakeFirestore } from './testing/fakeFirestore';
import { baseEnv, restoreEnv, saveEnv } from './testHelpers';

let fake: FakeFirestore;
const envStore = () => new FirestoreEnvironmentStore();
const migrate = (bootstrapUsername = 'drew') => runMigration({ envStore: envStore(), now: () => Date.UTC(2026, 10, 29), bootstrapUsername });

const legacyUser = (username: string, role: 'admin' | 'member', createdAt: string) => ({
  username, displayName: username, initials: 'XX', passwordHash: 'hash', role, totpSecretEnc: null, totpPendingEnc: null, totpEnabled: true,
  totpLastStep: 0, recoveryCodes: [], mustChangePassword: false, sessionVersion: 1, disabled: false, failedLogins: 0,
  failedWindowStart: null, lockedUntil: null, createdAt, createdBy: null, lastLoginAt: null,
});

function seedLegacy(f: FakeFirestore, txCount = 3) {
  f.seed('users', 'u-drew', legacyUser('drew', 'admin', '2026-01-01'));
  f.seed('users', 'u-gf', legacyUser('sam', 'member', '2026-02-01'));
  f.seed('users', 'u-adm2', legacyUser('pat', 'admin', '2026-01-15'));
  f.seed('items', 'item1', { institutionName: 'Bank', accessTokenEnc: 'dev:x', status: 'ok' });
  f.seed('accounts', 'acc1', { itemId: 'item1', name: 'Checking' });
  for (let i = 0; i < txCount; i++) f.seed('transactions', `tx${String(i).padStart(4, '0')}`, { itemId: 'item1', accountId: 'acc1', date: '2026-11-01', month: '2026-11', kind: 'spend', amount: i });
  f.seed('merchantRules', 'netflix', { category: 'bills' });
  f.seed('snapshots', '2026-11-01', { date: '2026-11-01', netWorth: 10 });
  f.seed('snapshots', '2026-11-02', { date: '2026-11-02', netWorth: 11 });
  f.seed('recurring', 'item1', { inflow: [], outflow: [] });
  f.seed('settings', 'budgets', { limits: { dining: 100 } });
  f.seed('recurringCosts', 'c1', { name: 'Rent' });
  f.seed('goals', 'g1', { name: 'Trip' });
}

beforeAll(saveEnv);
afterAll(() => { restoreEnv(); setFirestoreForTests(null); });
beforeEach(() => { baseEnv(); fake = new FakeFirestore(); setFirestoreForTests(fake); });
afterEach(() => setFirestoreForTests(null));

describe('environments migration', () => {
  it('fresh install: nothing to do', async () => {
    expect((await migrate()).status).toBe('fresh');
    expect(await envStore().list()).toEqual([]);
  });

  it('creates Home, converts roles to memberships, marks the bootstrap user platform owner, stamps and re-keys data', async () => {
    seedLegacy(fake);
    const res = await migrate();
    expect(res.status).toBe('migrated');
    expect(res.counts).toMatchObject({ users: 3, items: 1, accounts: 1, transactions: 3, merchantRules: 1, snapshots: 2, recurring: 1, settings: 1, recurringCosts: 1, goals: 1 });

    const envs = await envStore().list();
    expect(envs.map((e) => [e.id, e.name])).toEqual([['home', 'Home']]);
    expect(envs[0].migration?.completedAt).toBeTruthy();

    const users = await new FirestoreUserStore().list();
    const by = Object.fromEntries(users.map((u) => [u.username, u]));
    expect(by.drew).toMatchObject({ memberships: { home: 'admin' }, platformOwner: true, lastEnvId: 'home' });
    expect(by.pat).toMatchObject({ memberships: { home: 'admin' }, platformOwner: false });
    expect(by.sam).toMatchObject({ memberships: { home: 'member' }, platformOwner: false });

    const home = new EnvRepo('home');
    expect((await home.items.get('item1'))?.envId).toBe('home');
    expect((await home.accounts.get('acc1'))?.envId).toBe('home');
    expect((await home.transactions.list()).length).toBe(3);
    expect((await home.goals.get('g1'))?.envId).toBe('home');
    expect((await home.recurringCosts.get('c1'))?.envId).toBe('home');
    expect((await home.recurring.get('item1'))?.envId).toBe('home');
    // collections keyed by non-unique ids moved to <env>__<id>
    expect(Object.keys(fake.dump('snapshots')).sort()).toEqual(['home__2026-11-01', 'home__2026-11-02']);
    expect(Object.keys(fake.dump('settings'))).toEqual(['home__budgets']);
    expect(Object.keys(fake.dump('merchantRules'))).toEqual(['home__netflix']);
    expect((await home.settings.get('budgets'))?.limits).toEqual({ dining: 100 });
    expect((await home.snapshots.get('2026-11-02'))?.netWorth).toBe(11);
    expect((await home.snapshots.list()).map((s) => s.date).sort()).toEqual(['2026-11-01', '2026-11-02']);
  });

  it('is idempotent: a second run changes nothing and reports already_done', async () => {
    seedLegacy(fake);
    await migrate();
    const snapshot = JSON.stringify(['users', 'items', 'accounts', 'transactions', 'snapshots', 'settings', 'merchantRules', 'goals', 'environments'].map((c) => fake.dump(c)));
    const again = await migrate();
    expect(again).toEqual({ status: 'already_done', counts: {} });
    expect(JSON.stringify(['users', 'items', 'accounts', 'transactions', 'snapshots', 'settings', 'merchantRules', 'goals', 'environments'].map((c) => fake.dump(c)))).toBe(snapshot);
    expect((await envStore().list()).length).toBe(1);
  });

  it('survives a crash halfway: Home exists, some docs are stamped, the rest are finished on the next run', async () => {
    seedLegacy(fake);
    await envStore().create('Home', null, new Date(), 'home'); // created, but no completion marker
    fake.seed('transactions', 'tx0000', { itemId: 'item1', accountId: 'acc1', date: '2026-11-01', month: '2026-11', kind: 'spend', amount: 0, envId: 'home' });
    fake.seed('users', 'u-drew', { ...legacyUser('drew', 'admin', '2026-01-01'), memberships: { home: 'admin' }, platformOwner: true, lastEnvId: 'home' });
    const res = await migrate();
    expect(res.status).toBe('migrated');
    expect(res.counts.transactions).toBe(2); // only the unstamped two
    expect(res.counts.users).toBe(2); // drew already converted
    for (const d of Object.values(fake.dump('transactions'))) expect((d as { envId?: string }).envId).toBe('home');
    expect((await new FirestoreUserStore().getByUsername('drew' as never)) ?? null).not.toBeUndefined();
    expect((await migrate()).status).toBe('already_done');
  });

  it('handles more than 500 documents (batches stay within the 500-write limit)', async () => {
    seedLegacy(fake, 1203);
    for (let i = 0; i < 700; i++) fake.seed('snapshots', `2024-${String(i).padStart(4, '0')}`, { date: `d${i}`, netWorth: i });
    const res = await migrate(); // the fake throws on any batch over 500 operations
    expect(res.counts.transactions).toBe(1203);
    expect(res.counts.snapshots).toBe(702);
    expect(Object.values(fake.dump('transactions')).every((d) => (d as { envId?: string }).envId === 'home')).toBe(true);
    expect(Object.keys(fake.dump('snapshots')).every((k) => k.startsWith('home__'))).toBe(true);
    expect(Object.keys(fake.dump('snapshots'))).toHaveLength(702);
  });

  it('falls back to the oldest admin as platform owner when the bootstrap username is not an account', async () => {
    seedLegacy(fake);
    await migrate('someone-else');
    const users = await new FirestoreUserStore().list();
    expect(users.filter((u) => u.platformOwner).map((u) => u.username)).toEqual(['drew']); // oldest admin (2026-01-01)
  });

  it('leaves hand-made environments alone (no Home to migrate into)', async () => {
    seedLegacy(fake);
    await envStore().create('Custom', null, new Date(), 'abc');
    expect((await migrate()).status).toBe('skipped_envs_exist');
    expect(fake.dump('transactions').tx0000).not.toHaveProperty('envId');
  });

  it('a fresh install that already bootstrapped Home just gets the completion marker', async () => {
    await envStore().create('Home', null, new Date(), 'home');
    fake.seed('users', 'u1', { ...legacyUser('drew', 'admin', '2026-01-01'), memberships: { home: 'admin' }, platformOwner: true, lastEnvId: null });
    expect((await migrate()).status).toBe('migrated');
    expect((await migrate()).status).toBe('already_done');
  });
});
