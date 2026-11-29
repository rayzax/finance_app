import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EnvMismatchError } from './lib/envRepo';
import { makeWorld, resetWorld, type World } from './testing/world';
import { restoreEnv, saveEnv } from './testHelpers';

let w: World;
let A: Awaited<ReturnType<World['seedFinance']>>;
let B: Awaited<ReturnType<World['seedFinance']>>;
let alice: { cookie: string };
let bob: { cookie: string };

beforeAll(saveEnv);
afterAll(() => { restoreEnv(); resetWorld(); });
beforeEach(async () => {
  w = makeWorld();
  await w.env('envA', 'Household A');
  await w.env('envB', 'Household B');
  A = await w.seedFinance('envA');
  B = await w.seedFinance('envB');
  alice = await w.user('alice', { envA: 'admin' });
  bob = await w.user('bob', { envB: 'admin' });
});
afterEach(() => resetWorld());

const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe('tenant isolation: lists', () => {
  it('each environment sees only its own accounts, items, transactions, goals, costs, budgets and net-worth series', async () => {
    for (const [who, own, other] of [[alice, A, B], [bob, B, A]] as const) {
      const acc = await w.get('/api/accounts', who.cookie);
      expect(acc.status).toBe(200);
      expect(JSON.stringify(acc.body)).not.toContain(other.accountId);
      expect(acc.body.groups[0].accounts.map((a: { id: string }) => a.id)).toEqual([own.accountId]);
      expect(ids(acc.body.items)).toEqual([own.itemId]);

      const tx = await w.get('/api/transactions', who.cookie);
      expect(tx.body.days.flatMap((d: { items: { id: string }[] }) => d.items.map((t) => t.id))).toEqual([own.txId]);
      const csv = await w.get('/api/transactions.csv', who.cookie);
      expect(csv.text).toContain(own.txId.replace('-tx', '')); // "Coffee envX"
      expect(csv.text).not.toContain(other.txId.replace('-tx', ''));

      const goals = await w.get('/api/goals', who.cookie);
      expect(ids(goals.body.goals)).toEqual([own.goalId]);
      const costs = await w.get('/api/recurring-costs', who.cookie);
      expect(ids(costs.body.items)).toEqual([own.costId]);

      const summary = await w.get('/api/summary?range=ALL', who.cookie);
      expect(summary.body.netWorth).toBe(1000);
      expect(summary.body.series.length).toBeGreaterThan(0);
    }
    expect((await w.get('/api/budgets', alice.cookie)).body.categories.find((c: { key: string }) => c.key === 'dining').limit).toBe(111);
    expect((await w.get('/api/budgets', bob.cookie)).body.categories.find((c: { key: string }) => c.key === 'dining').limit).toBe(222);
  });

  it('writes to settings (budgets) are per environment', async () => {
    expect((await w.send('put', '/api/budgets', alice.cookie, { limits: { dining: 999 } })).status).toBe(200);
    expect((await w.get('/api/budgets', alice.cookie)).body.categories.find((c: { key: string }) => c.key === 'dining').limit).toBe(999);
    expect((await w.get('/api/budgets', bob.cookie)).body.categories.find((c: { key: string }) => c.key === 'dining').limit).toBe(222);
    expect(Object.keys(w.fake.dump('settings')).sort()).toEqual(['envA__budgets', 'envB__budgets']);
  });

  it('the same snapshot date in two environments never collides', async () => {
    const snaps = w.fake.dump('snapshots');
    const keys = Object.keys(snaps);
    expect(keys).toHaveLength(2);
    expect(new Set(Object.values(snaps).map((s) => (s as { envId: string }).envId))).toEqual(new Set(['envA', 'envB']));
  });
});

describe('tenant isolation: by id', () => {
  it('another environment\'s documents are 404 for read-modify-delete, and stay untouched', async () => {
    const tx = await w.send('patch', `/api/transactions/${B.txId}`, alice.cookie, { category: 'groceries' });
    expect(tx.status).toBe(404);
    expect((await w.send('patch', `/api/accounts/${B.accountId}`, alice.cookie, { hidden: true })).status).toBe(404);
    expect((await w.send('patch', `/api/goals/${B.goalId}`, alice.cookie, { name: 'pwned' })).status).toBe(404);
    expect((await w.send('post', `/api/goals/${B.goalId}/contribute`, alice.cookie, { amount: 5 })).status).toBe(404);
    expect((await w.send('delete', `/api/goals/${B.goalId}`, alice.cookie)).status).toBe(404);
    expect((await w.send('patch', `/api/recurring-costs/${B.costId}`, alice.cookie, { name: 'pwned' })).status).toBe(404);
    expect((await w.send('delete', `/api/recurring-costs/${B.costId}`, alice.cookie)).status).toBe(404);
    expect((await w.send('delete', `/api/items/${B.itemId}`, alice.cookie)).status).toBe(404);
    expect((await w.send('post', `/api/items/${B.itemId}/sync`, alice.cookie)).status).toBe(404);
    expect((await w.send('post', '/api/plaid/link-token', alice.cookie, { itemId: B.itemId })).status).toBe(404);

    const b = w.repo('envB');
    expect((await b.transactions.get(B.txId))?.category).toBe('dining');
    expect((await b.accounts.get(B.accountId))?.hidden).toBe(false);
    expect((await b.goals.get(B.goalId))?.name).toBe('Goal envB');
    expect((await b.goals.get(B.goalId))?.contributions).toEqual([]);
    expect((await b.recurringCosts.get(B.costId))?.name).toBe('Cost envB');
    expect(await b.items.get(B.itemId)).toBeDefined();
  });

  it('a goal cannot link another environment\'s account', async () => {
    const res = await w.send('post', '/api/goals', alice.cookie, { name: 'x', targetAmount: 10, source: 'accounts', accountIds: [B.accountId] });
    expect(res.status).toBe(400);
  });

  it('own documents still work (control)', async () => {
    expect((await w.send('patch', `/api/transactions/${A.txId}`, alice.cookie, { category: 'groceries' })).status).toBe(200);
    expect((await w.send('patch', `/api/goals/${A.goalId}`, alice.cookie, { name: 'renamed' })).body.name).toBe('renamed');
    expect((await w.send('delete', `/api/recurring-costs/${A.costId}`, alice.cookie)).status).toBe(200);
  });

  it('created documents are stamped with the session environment', async () => {
    const g = await w.send('post', '/api/goals', alice.cookie, { name: 'new', targetAmount: 10, source: 'manual' });
    const c = await w.send('post', '/api/recurring-costs', alice.cookie, { name: 'rent', amount: 10, dayOfMonth: 1 });
    expect((await w.repo('envA').goals.get(g.body.id))?.envId).toBe('envA');
    expect((await w.repo('envA').recurringCosts.get(c.body.id))?.envId).toBe('envA');
    expect(await w.repo('envB').goals.get(g.body.id)).toBeUndefined();
  });
});

describe('platform owner and members of nothing', () => {
  it('a platform owner who is not a member of an environment cannot read or modify it', async () => {
    const owner = await w.user('owner', { envB: 'member' }, { platformOwner: true }); // owner belongs to B only
    // sees only B's data
    expect(ids((await w.get('/api/goals', owner.cookie)).body.goals)).toEqual([B.goalId]);
    // a forged session token naming A does not help: the environment must be one of their memberships
    const forged = await w.user('owner2', { envB: 'member' }, { platformOwner: true, envId: 'envA' });
    expect(ids((await w.get('/api/goals', forged.cookie)).body.goals)).toEqual([B.goalId]);
    expect((await w.send('patch', `/api/goals/${A.goalId}`, owner.cookie, { name: 'x' })).status).toBe(404);
    // ...and cannot switch into it
    const sw = await w.send('post', '/api/environments/switch', owner.cookie, { envId: 'envA' });
    expect(sw.status).toBe(403);
  });

  it('a platform owner with no membership has no data at all, but can manage environments', async () => {
    const owner = await w.user('owner', {}, { platformOwner: true });
    for (const p of ['/api/accounts', '/api/transactions', '/api/goals', '/api/recurring-costs', '/api/budgets', '/api/summary', '/api/cashflow']) {
      expect(await w.get(p, owner.cookie), p).toMatchObject({ status: 403, body: { error: 'no_environment' } });
    }
    expect((await w.get('/api/platform/environments', owner.cookie)).status).toBe(200);
    const list = JSON.stringify((await w.get('/api/platform/environments', owner.cookie)).body);
    for (const secret of [A.accountId, A.txId, 'Checking', 'Coffee', 'access-secret']) expect(list).not.toContain(secret);
  });

  it('a user with zero memberships who is not platform owner gets a clear no_environment state', async () => {
    const nobody = await w.user('nobody', {});
    expect(await w.get('/api/accounts', nobody.cookie)).toMatchObject({ status: 403, body: { error: 'no_environment' } });
    const me = await w.get('/api/auth/me', nobody.cookie);
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ environment: null, environments: [], user: { envId: null, role: null } });
    expect((await w.get('/api/users', nobody.cookie)).status).toBe(403);
  });
});

describe('switching environments', () => {
  it('a two-environment user lands in their last-used one, can list and switch, and data follows', async () => {
    const dave = await w.user('dave', { envA: 'member', envB: 'admin' }, { lastEnvId: 'envB', envId: 'envB' });
    expect((await w.get('/api/auth/me', dave.cookie)).body.environment).toMatchObject({ id: 'envB', role: 'admin' });
    const list = await w.get('/api/environments', dave.cookie);
    expect(list.body).toMatchObject({ current: 'envB' });
    expect(list.body.environments.map((e: { id: string; role: string }) => `${e.id}:${e.role}`)).toEqual(['envA:member', 'envB:admin']);
    expect(ids((await w.get('/api/goals', dave.cookie)).body.goals)).toEqual([B.goalId]);

    const sw = await w.send('post', '/api/environments/switch', dave.cookie, { envId: 'envA' });
    expect(sw.status).toBe(200);
    const cookie = (sw.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('reserve_session='))!.split(';')[0];
    expect(ids((await w.get('/api/goals', cookie)).body.goals)).toEqual([A.goalId]);
    expect((await w.get('/api/auth/me', cookie)).body.user).toMatchObject({ envId: 'envA', role: 'member' }); // role is per environment
    expect((await w.get('/api/users', cookie)).status).toBe(403); // member in A: not an admin there
    expect((await w.users.getById(dave.user.id))!.lastEnvId).toBe('envA');
    expect((await w.send('post', '/api/environments/switch', cookie, { envId: 'nope' })).status).toBe(403);
  });

  it('with several environments and no last-used one the pick is deterministic', async () => {
    const eve = await w.user('eve', { envB: 'member', envA: 'member' }, { envId: undefined });
    const noClaim = await w.get('/api/auth/me', eve.cookie);
    expect(noClaim.body.environment.id).toBe('envB'); // first membership used as the token claim above
  });
});

describe('structural guarantees', () => {
  it('route code never touches the raw, unscoped collections', () => {
    const dir = path.resolve(__dirname, 'routes');
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.ts') && !x.endsWith('.test.ts'))) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/rawCol|\bcol\.[a-z]+\(\)|db\(\)\.collection/);
    }
  });

  it('the repository refuses to overwrite another environment\'s document, and by-id reads verify the env', async () => {
    const a = w.repo('envA');
    await expect(a.transactions.set(B.txId, { ...(await w.repo('envB').transactions.get(B.txId))! } as never)).rejects.toBeInstanceOf(EnvMismatchError);
    expect(await a.transactions.get(B.txId)).toBeUndefined();
    expect(await a.transactions.merge(B.txId, { category: 'x' })).toBe(false);
    expect(await a.transactions.delete(B.txId)).toBe(false);
    const many = await a.transactions.getMany([A.txId, B.txId, 'missing']);
    expect([...many.own.keys()]).toEqual([A.txId]);
    expect([...many.foreign]).toEqual([B.txId]);
    expect((await a.transactions.query().get()).docs.map((d) => d.id)).toEqual([A.txId]);
  });
});
