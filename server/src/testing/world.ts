import request from 'supertest';
import { createApp } from '../app';
import { setFirestoreForTests } from '../lib/db';
import { encryptToken } from '../lib/crypto';
import { EnvRepo } from '../lib/envRepo';
import { MemoryEnvironmentStore } from '../lib/environments';
import { MemoryUserStore, type Role, type StoredUser } from '../lib/users';
import { BCRYPT_TEST_COST, CSRF, baseEnv, seedUser, sessionCookie } from '../testHelpers';
import { createSessionToken, COOKIE_NAME } from '../lib/auth';
import { SECRET } from '../testHelpers';
import { FakeFirestore } from './fakeFirestore';

/** App + in-memory user/env stores + fake Firestore, for multi-environment tests. Call `makeWorld()` in beforeEach. */
export interface World {
  fake: FakeFirestore;
  users: MemoryUserStore;
  envs: MemoryEnvironmentStore;
  app: ReturnType<typeof createApp>;
  /** Create an environment with a fixed id. */
  env(id: string, name?: string): Promise<void>;
  /** Seed a user (with TOTP) holding the given memberships; returns a ready session cookie for `envId` (default: its first). */
  user(username: string, memberships: Record<string, Role>, opts?: { platformOwner?: boolean; displayName?: string; envId?: string; lastEnvId?: string }): Promise<{ user: StoredUser; cookie: string; totpSecret: string }>;
  get(path: string, cookie: string): request.Test;
  send(method: 'post' | 'patch' | 'put' | 'delete', path: string, cookie: string, body?: object): request.Test;
  repo(envId: string): EnvRepo;
  /** Put one of each finance document into an environment (ids prefixed with the env id so they are recognisable). */
  seedFinance(envId: string): Promise<{ itemId: string; accountId: string; txId: string; goalId: string; costId: string }>;
}

export function makeWorld(): World {
  baseEnv();
  const fake = new FakeFirestore();
  setFirestoreForTests(fake);
  const users = new MemoryUserStore();
  const envs = new MemoryEnvironmentStore();
  const app = createApp({ userStore: users, envStore: envs, bcryptCost: BCRYPT_TEST_COST });
  const world: World = {
    fake, users, envs, app,
    async env(id, name = id) { await envs.create(name, null, new Date(), id); },
    async user(username, memberships, opts = {}) {
      const { user, totpSecret } = await seedUser(users, {
        username, displayName: opts.displayName ?? `${username[0].toUpperCase()}${username.slice(1)} Tester`, memberships, platformOwner: opts.platformOwner,
      });
      if (opts.lastEnvId) await users.mutate(user.id, () => ({ patch: { lastEnvId: opts.lastEnvId! } }));
      const fresh = (await users.getById(user.id))!;
      const env = opts.envId ?? Object.keys(memberships)[0] ?? null;
      const cookie = env ? `${COOKIE_NAME}=${createSessionToken(fresh.id, fresh.sessionVersion, SECRET, env)}` : sessionCookie(fresh);
      return { user: fresh, cookie, totpSecret };
    },
    get: (path, cookie) => request(app).get(path).set('Cookie', cookie),
    send: (method, path, cookie, body = {}) => request(app)[method](path).set(CSRF).set('Cookie', cookie).send(body),
    repo: (envId) => new EnvRepo(envId),
    async seedFinance(envId) {
      const r = new EnvRepo(envId);
      const itemId = `${envId}-item`, accountId = `${envId}-acct`, txId = `${envId}-tx`;
      const now = new Date().toISOString();
      await r.items.set(itemId, { institutionName: `Bank ${envId}`, accessTokenEnc: await encryptToken('access-secret'), cursor: null, status: 'ok', error: null, createdAt: now, lastSyncAt: now });
      await r.accounts.set(accountId, { itemId, institutionName: `Bank ${envId}`, name: `Checking ${envId}`, officialName: null, mask: '0001', type: 'depository', subtype: 'checking', group: 'cash', current: 1000, available: 1000, limit: null, currency: 'USD', hidden: false, updatedAt: now });
      const date = new Date().toISOString().slice(0, 10);
      await r.transactions.set(txId, { itemId, accountId, date, month: date.slice(0, 7), name: `Coffee ${envId}`, merchantName: null, amount: 5, pfcPrimary: null, pfcDetailed: null, category: 'dining', userCategory: null, kind: 'spend', pending: false, logoUrl: null, updatedAt: now });
      await r.settings.set('budgets', { limits: { dining: envId === 'envA' ? 111 : 222 }, updatedAt: now });
      await r.snapshots.set(date, { date, netWorth: 1000, assets: 1000, liabilities: 0, groups: { cash: 1000 }, balances: { [accountId]: 1000 } });
      const goalId = await r.goals.add({ name: `Goal ${envId}`, targetAmount: 500, targetDate: null, source: 'manual', accountIds: [], startingBalance: null, manualAmount: 10, contributions: [], createdAt: now, archived: false });
      const costId = await r.recurringCosts.add({ name: `Cost ${envId}`, amount: 12, dayOfMonth: 5, category: 'bills', matchMerchant: null, active: true, createdAt: now, updatedAt: now });
      return { itemId, accountId, txId, goalId, costId };
    },
  };
  return world;
}

export function resetWorld(): void {
  setFirestoreForTests(null);
}
