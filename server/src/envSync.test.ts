import { createHash } from 'node:crypto';
import request from 'supertest';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from './app';
import { encryptToken } from './lib/crypto';
import { MemoryEnvironmentStore } from './lib/environments';
import { _resetSyncState, claimManualSync, syncAll, syncItem } from './lib/sync';
import { MemoryUserStore } from './lib/users';
import { FakeFirestore } from './testing/fakeFirestore';
import { setFirestoreForTests } from './lib/db';
import { EnvRepo } from './lib/envRepo';
import { COOKIE_NAME, createSessionToken } from './lib/auth';
import { BCRYPT_TEST_COST, CSRF, SECRET, baseEnv, restoreEnv, saveEnv, seedUser } from './testHelpers';

// A Plaid stand-in: every access token "tok-X" owns account "acc-X" and transaction "tx-X".
const plaidMock = vi.hoisted(() => ({
  client: {
    accountsGet: async ({ access_token }: { access_token: string }) => ({
      data: { accounts: [{ account_id: `acc-${access_token}`, name: `Checking ${access_token}`, official_name: null, mask: '1', type: 'depository', subtype: 'checking', balances: { current: 100, available: 100, limit: null, iso_currency_code: 'USD' } }] },
    }),
    transactionsSync: async (args: { access_token: string }) => { plaidMock.syncArgs.push(args); const { access_token } = args; return {
      data: {
        added: [{ transaction_id: `tx-${access_token}`, account_id: `acc-${access_token}`, date: '2026-11-18', name: 'Shop', merchant_name: null, amount: 9, pending: false, personal_finance_category: { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE' } }],
        modified: [], removed: [], next_cursor: `cur-${access_token}`, has_more: false,
      },
    }; },
    transactionsRecurringGet: async () => ({ data: { inflow_streams: [], outflow_streams: [] } }),
    itemPublicTokenExchange: async () => ({ data: { item_id: 'item-new', access_token: 'tokNew' } }),
    linkTokenCreate: async (args: unknown) => { plaidMock.linkArgs.push(args); return { data: { link_token: 'link-1' } }; },
  },
  linkArgs: [] as unknown[],
  syncArgs: [] as Record<string, any>[],
}));
vi.mock('./lib/plaid', async (orig) => ({ ...(await orig<typeof import('./lib/plaid')>()), plaid: () => plaidMock.client }));

let fake: FakeFirestore;
const repoA = () => new EnvRepo('envA');
const repoB = () => new EnvRepo('envB');

async function addItem(envId: string, itemId: string, token: string) {
  await new EnvRepo(envId).items.set(itemId, {
    institutionName: `Bank ${token}`, accessTokenEnc: await encryptToken(token), cursor: null, status: 'ok', error: null,
    newAccountsAvailable: false, createdAt: new Date().toISOString(), lastSyncAt: null,
  });
}

beforeAll(saveEnv);
afterAll(() => { restoreEnv(); setFirestoreForTests(null); });
beforeEach(async () => {
  baseEnv({ PLAID_CLIENT_ID: 'client', PLAID_SECRET: 'sandbox-secret', PLAID_PRODUCTION_SECRET: 'prod-secret' });
  fake = new FakeFirestore();
  setFirestoreForTests(fake);
  _resetSyncState();
  await addItem('envA', 'item-A', 'tokA');
  await addItem('envB', 'item-B', 'tokB');
});
afterEach(() => setFirestoreForTests(null));

describe('sync request options', () => {
  it('asks Plaid for original descriptions and personal finance categories', async () => {
    plaidMock.syncArgs.length = 0;
    await syncItem('item-A');
    expect(plaidMock.syncArgs[0].options).toEqual({ include_personal_finance_category: true, include_original_description: true });
  });
});

describe('sync writes inherit the item\'s environment', () => {
  it('syncItem stamps accounts, transactions, recurring and the item with the item\'s env, and touches nothing of the other env', async () => {
    const res = await syncItem('item-B');
    expect(res.status).toBe('ok');
    const b = repoB();
    expect((await b.accounts.get('acc-tokB'))?.envId).toBe('envB');
    expect((await b.transactions.get('tx-tokB'))?.envId).toBe('envB');
    expect((await b.recurring.get('item-B'))?.envId).toBe('envB');
    expect((await b.items.get('item-B'))).toMatchObject({ envId: 'envB', cursor: 'cur-tokB', status: 'ok' });
    // nothing leaked into A
    expect((await repoA().accounts.list())).toEqual([]);
    expect((await repoA().transactions.list())).toEqual([]);
    expect((await repoA().items.get('item-A'))?.cursor).toBeNull();
    for (const col of ['accounts', 'transactions', 'recurring']) {
      for (const d of Object.values(fake.dump(col))) expect((d as { envId: string }).envId).toBe('envB');
    }
  });

  it('syncAll() (the scheduler) syncs every environment and writes one snapshot per environment', async () => {
    await syncAll();
    expect((await repoA().accounts.get('acc-tokA'))?.envId).toBe('envA');
    expect((await repoB().accounts.get('acc-tokB'))?.envId).toBe('envB');
    const snaps = Object.entries(fake.dump('snapshots'));
    expect(snaps.map(([id, d]) => `${(d as { envId: string }).envId}:${id.split('__')[0]}`).sort()).toEqual(['envA:envA', 'envB:envB']);
    const a = (await repoA().snapshots.list())[0];
    expect(Object.keys(a.balances)).toEqual(['acc-tokA']); // each snapshot only covers its own accounts
  });

  it('syncAll(envId) (manual sync) only syncs that environment', async () => {
    await syncAll('envA');
    expect((await repoA().accounts.list()).length).toBe(1);
    expect((await repoB().accounts.list()).length).toBe(0);
    expect((await repoB().items.get('item-B'))?.lastSyncAt).toBeNull();
  });

  it('manual-sync debounce is per environment', () => {
    expect(claimManualSync('envA', 1_000_000)).toBe(true);
    expect(claimManualSync('envA', 1_000_100)).toBe(false);
    expect(claimManualSync('envB', 1_000_100)).toBe(true);
  });

  it('never overwrites a document that belongs to another environment', async () => {
    // a transaction id that already exists in env A is not clobbered by env B's sync
    await repoA().transactions.set('tx-tokB', { itemId: 'item-A', accountId: 'acc-x', date: '2026-01-01', month: '2026-01', name: 'A only', merchantName: null, amount: 1, pfcPrimary: null, pfcDetailed: null, category: 'other', userCategory: null, kind: 'spend', pending: false, logoUrl: null, updatedAt: '' });
    await syncItem('item-B');
    expect((await repoA().transactions.get('tx-tokB'))?.name).toBe('A only');
    expect(await repoB().transactions.get('tx-tokB')).toBeUndefined();
  });

  it('an unknown or un-stamped item is a no-op', async () => {
    fake.seed('items', 'legacy', { institutionName: 'Old', accessTokenEnc: await encryptToken('tokL'), status: 'ok' }); // no envId
    expect((await syncItem('legacy')).added).toBe(0);
    expect((await syncItem('nope')).added).toBe(0);
    expect(fake.dump('accounts')).toEqual({});
  });
});

describe('webhooks resolve the environment from the stored item', () => {
  let signing: Awaited<ReturnType<typeof generateKeyPair>>;
  let jwk: JWK;
  const sha = (s: string) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
  beforeAll(async () => {
    signing = await generateKeyPair('ES256');
    jwk = { ...(await exportJWK(signing.publicKey)), kid: 'wh-1', alg: 'ES256', use: 'sig' };
  });
  const post = async (body: object, sync?: (id: string) => Promise<unknown>) => {
    const text = JSON.stringify(body);
    const app = createApp({ userStore: new MemoryUserStore(), envStore: new MemoryEnvironmentStore(), bcryptCost: BCRYPT_TEST_COST, webhook: { getKey: async () => jwk, sync } });
    const jwt = await new SignJWT({ request_body_sha256: sha(text) }).setProtectedHeader({ alg: 'ES256', kid: 'wh-1' }).setIssuedAt(Math.floor(Date.now() / 1000)).sign(signing.privateKey);
    return request(app).post('/api/plaid/webhook').set('Content-Type', 'application/json').set('Plaid-Verification', jwt).send(text);
  };

  it('item errors / login-repaired / new-accounts update the item inside ITS environment only', async () => {
    expect((await post({ webhook_type: 'ITEM', webhook_code: 'ERROR', item_id: 'item-B' })).status).toBe(200);
    expect((await repoB().items.get('item-B'))?.status).toBe('login_required');
    expect((await repoA().items.get('item-A'))?.status).toBe('ok');
    await post({ webhook_type: 'ITEM', webhook_code: 'NEW_ACCOUNTS_AVAILABLE', item_id: 'item-A' });
    expect((await repoA().items.get('item-A'))?.newAccountsAvailable).toBe(true);
    expect((await repoB().items.get('item-B'))?.newAccountsAvailable).toBe(false);
  });

  it('transaction updates sync the item by id; with the real sync the data lands in the item\'s environment', async () => {
    const calls: string[] = [];
    await post({ webhook_type: 'TRANSACTIONS', webhook_code: 'SYNC_UPDATES_AVAILABLE', item_id: 'item-B' }, async (id) => { calls.push(id); });
    expect(calls).toEqual(['item-B']);
    await post({ webhook_type: 'TRANSACTIONS', webhook_code: 'SYNC_UPDATES_AVAILABLE', item_id: 'item-A' }); // real syncItem
    expect((await repoA().transactions.get('tx-tokA'))?.envId).toBe('envA');
    expect(await repoB().transactions.get('tx-tokA')).toBeUndefined();
  });

  it('a webhook for an unknown item changes nothing', async () => {
    const before = JSON.stringify(fake.dump('items'));
    expect((await post({ webhook_type: 'ITEM', webhook_code: 'ERROR', item_id: 'ghost' })).status).toBe(200);
    expect(JSON.stringify(fake.dump('items'))).toBe(before);
  });
});

describe('linking a bank attributes the item to the session\'s environment', () => {
  it('exchange stamps the new item (and everything its first sync writes) with the caller\'s env; link tokens are per environment', async () => {
    const users = new MemoryUserStore();
    const { user } = await seedUser(users, { username: 'alice', memberships: { envA: 'admin' } });
    const app = createApp({ userStore: users, envStore: new MemoryEnvironmentStore(), bcryptCost: BCRYPT_TEST_COST });
    const cookie = `${COOKIE_NAME}=${createSessionToken(user.id, user.sessionVersion, SECRET, 'envA')}`;

    const lt = await request(app).post('/api/plaid/link-token').set(CSRF).set('Cookie', cookie).send({});
    expect(lt.body).toEqual({ link_token: 'link-1' });
    expect(JSON.stringify(plaidMock.linkArgs[0])).toContain('env-envA');
    // update mode for an item of another environment is a 404
    expect((await request(app).post('/api/plaid/link-token').set(CSRF).set('Cookie', cookie).send({ itemId: 'item-B' })).status).toBe(404);

    const ex = await request(app).post('/api/plaid/exchange').set(CSRF).set('Cookie', cookie).send({ public_token: 'public-x', institution: { institution_id: 'ins_1', name: 'New Bank' } });
    expect(ex.body).toEqual({ ok: true, itemId: 'item-new' });
    const item = await repoA().items.get('item-new');
    expect(item).toMatchObject({ envId: 'envA', institutionName: 'New Bank', status: 'ok' });
    expect((await repoA().accounts.get('acc-tokNew'))?.envId).toBe('envA');
    expect(await repoB().items.get('item-new')).toBeUndefined();
    expect(await repoB().accounts.get('acc-tokNew')).toBeUndefined();
  });
});
