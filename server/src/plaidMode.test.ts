import { createHash } from 'node:crypto';
import request from 'supertest';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Stand-in for the Plaid SDK: records which base path (environment) and secret each call was made with.
const sdk = vi.hoisted(() => {
  const state = {
    calls: [] as { env: 'sandbox' | 'production'; secret: string; clientId: string; method: string; args: any }[],
    created: [] as string[],
    linkError: undefined as undefined | ((args: any) => unknown),
  };
  return state;
});
vi.mock('plaid', async (orig) => {
  const real = await orig<typeof import('plaid')>();
  class FakePlaidApi {
    private env: 'sandbox' | 'production';
    private secret: string;
    private clientId: string;
    constructor(cfg: { basePath: string; baseOptions: { headers: Record<string, string> } }) {
      this.env = cfg.basePath === real.PlaidEnvironments.production ? 'production' : 'sandbox';
      this.secret = cfg.baseOptions.headers['PLAID-SECRET'];
      this.clientId = cfg.baseOptions.headers['PLAID-CLIENT-ID'];
      sdk.created.push(this.env);
    }
    private rec(method: string, args: any) { sdk.calls.push({ env: this.env, secret: this.secret, clientId: this.clientId, method, args }); }
    linkTokenCreate = async (args: any) => {
      this.rec('linkTokenCreate', args);
      const e = sdk.linkError?.(args);
      if (e) throw e;
      return { data: { link_token: `link-${this.env}` } };
    };
    itemPublicTokenExchange = async (args: any) => { this.rec('itemPublicTokenExchange', args); return { data: { item_id: `item-${this.env}`, access_token: `tok-${this.env}` } }; };
    accountsGet = async (args: any) => {
      this.rec('accountsGet', args);
      return { data: { accounts: [{ account_id: `acc-${args.access_token}`, name: 'Checking', official_name: null, mask: '1', type: 'depository', subtype: 'checking', balances: { current: 1, available: 1, limit: null, iso_currency_code: 'USD' } }] } };
    };
    transactionsSync = async (args: any) => { this.rec('transactionsSync', args); return { data: { added: [], modified: [], removed: [], next_cursor: 'c', has_more: false } }; };
    transactionsRecurringGet = async (args: any) => { this.rec('transactionsRecurringGet', args); return { data: { inflow_streams: [], outflow_streams: [] } }; };
    itemRemove = async (args: any) => { this.rec('itemRemove', args); return { data: {} }; };
    webhookVerificationKeyGet = async (args: any) => { this.rec('webhookVerificationKeyGet', args); throw new Error('unknown kid'); };
  }
  return { ...real, PlaidApi: FakePlaidApi };
});

import { createApp } from './app';
import { runCli, type CliIo } from './cli/admin';
import { COOKIE_NAME, createSessionToken } from './lib/auth';
import { encryptToken } from './lib/crypto';
import { setFirestoreForTests } from './lib/db';
import { EnvRepo } from './lib/envRepo';
import { envPlaidMode, FirestoreEnvironmentStore, MemoryEnvironmentStore } from './lib/environments';
import { migratePlaidModes, runMigration } from './lib/migrate';
import { plaid, plaidConfigured, PlaidNotConfiguredError, resetPlaidClients } from './lib/plaid';
import { _resetSyncState, syncAll, syncItem } from './lib/sync';
import { MemoryUserStore } from './lib/users';
import { FakeFirestore } from './testing/fakeFirestore';
import { BCRYPT_TEST_COST, CSRF, SECRET, baseEnv, restoreEnv, saveEnv, seedUser } from './testHelpers';

const CREDS = { PLAID_CLIENT_ID: 'client-1', PLAID_SECRET: 'sbx-secret', PLAID_PRODUCTION_SECRET: 'prod-secret', PUBLIC_URL: 'https://reserve.example.com' };

let fake: FakeFirestore;
let envs: MemoryEnvironmentStore;
let users: MemoryUserStore;
let app: ReturnType<typeof createApp>;

const cookieFor = (u: { id: string; sessionVersion: number }, envId: string) => `${COOKIE_NAME}=${createSessionToken(u.id, u.sessionVersion, SECRET, envId)}`;
async function addItem(envId: string, id: string, token: string, plaidMode?: 'sandbox' | 'production') {
  await new EnvRepo(envId).items.set(id, {
    institutionName: `Bank ${token}`, accessTokenEnc: await encryptToken(token), ...(plaidMode ? { plaidMode } : {}), cursor: null, status: 'ok', error: null,
    newAccountsAvailable: false, createdAt: new Date().toISOString(), lastSyncAt: null,
  });
}

beforeAll(saveEnv);
afterAll(() => { restoreEnv(); setFirestoreForTests(null); });
async function setup(creds: Record<string, string | undefined> = CREDS, webhook?: Parameters<typeof createApp>[0] extends infer D ? (D extends { webhook?: infer W } ? W : never) : never) {
  baseEnv(creds);
  resetPlaidClients();
  sdk.calls.length = 0; sdk.created.length = 0; sdk.linkError = undefined;
  _resetSyncState();
  fake = new FakeFirestore();
  setFirestoreForTests(fake);
  envs = new MemoryEnvironmentStore();
  users = new MemoryUserStore();
  await envs.create('Test Home', null, new Date(), 'sbx', 'sandbox');
  await envs.create('Parents', null, new Date(), 'prod', 'production');
  app = createApp({ userStore: users, envStore: envs, bcryptCost: BCRYPT_TEST_COST, webhook });
}
beforeEach(() => setup());
afterEach(() => setFirestoreForTests(null));

describe('one Plaid client per mode, created lazily', () => {
  it('uses the sandbox secret for sandbox and the production secret for production, one client each', () => {
    expect(sdk.created).toEqual([]); // nothing is created at startup
    const s1 = plaid('sandbox');
    expect(plaid('sandbox')).toBe(s1);
    expect(sdk.created).toEqual(['sandbox']); // production still not created
    const p1 = plaid('production');
    expect(plaid('production')).toBe(p1);
    expect(p1).not.toBe(s1);
    expect(sdk.created).toEqual(['sandbox', 'production']);
  });

  it('sends client id + the right secret to the right environment', async () => {
    await plaid('sandbox').accountsGet({ access_token: 'x' });
    await plaid('production').accountsGet({ access_token: 'y' });
    expect(sdk.calls.map((c) => [c.env, c.clientId, c.secret])).toEqual([
      ['sandbox', 'client-1', 'sbx-secret'],
      ['production', 'client-1', 'prod-secret'],
    ]);
  });

  it('without a production secret: production is unavailable (typed error, no crash), sandbox still works', async () => {
    await setup({ ...CREDS, PLAID_PRODUCTION_SECRET: undefined });
    expect(plaidConfigured('sandbox')).toBe(true);
    expect(plaidConfigured('production')).toBe(false);
    expect(() => plaid('production')).toThrow(PlaidNotConfiguredError);
    expect(() => plaid('sandbox')).not.toThrow();
  });
});

describe('link token and exchange follow the environment\'s mode', () => {
  let alice: Awaited<ReturnType<typeof seedUser>>['user'];
  beforeEach(async () => {
    alice = (await seedUser(users, { username: 'alice', memberships: { sbx: 'admin', prod: 'admin' } })).user;
  });
  const post = (path: string, envId: string, body: object = {}) => request(app).post(path).set(CSRF).set('Cookie', cookieFor(alice, envId)).send(body);

  it('creates the link token in the active environment\'s Plaid environment, with redirect_uri for OAuth banks', async () => {
    expect((await post('/api/plaid/link-token', 'sbx')).body).toEqual({ link_token: 'link-sandbox' });
    expect((await post('/api/plaid/link-token', 'prod')).body).toEqual({ link_token: 'link-production' });
    expect(sdk.calls.map((c) => c.env)).toEqual(['sandbox', 'production']);
    for (const c of sdk.calls) {
      expect(c.args.redirect_uri).toBe('https://reserve.example.com/oauth-return');
      expect(c.args.webhook).toBe('https://reserve.example.com/api/plaid/webhook');
    }
  });

  it('omits redirect_uri when PUBLIC_URL is not set', async () => {
    await setup({ ...CREDS, PUBLIC_URL: undefined });
    alice = (await seedUser(users, { username: 'alice', memberships: { sbx: 'admin' } })).user;
    expect((await post('/api/plaid/link-token', 'sbx')).status).toBe(200);
    expect('redirect_uri' in sdk.calls[0].args).toBe(false);
  });

  it('retries without redirect_uri when Plaid rejects it as not registered, so ordinary banks keep working', async () => {
    sdk.linkError = (args) => (args.redirect_uri ? { response: { status: 400, data: { error_type: 'INVALID_REQUEST', error_code: 'INVALID_FIELD', error_message: 'OAuth redirect URI must be configured in the developer dashboard.' } } } : undefined);
    const res = await post('/api/plaid/link-token', 'sbx');
    expect(res.status).toBe(200);
    expect(sdk.calls).toHaveLength(2);
    expect(sdk.calls[0].args.redirect_uri).toBeDefined();
    expect(sdk.calls[1].args.redirect_uri).toBeUndefined();
  });

  it('does not retry for an INVALID_FIELD that is not about the redirect URI', async () => {
    sdk.linkError = () => ({ response: { status: 400, data: { error_code: 'INVALID_FIELD', error_message: 'client_name is too long' } } });
    expect((await post('/api/plaid/link-token', 'sbx')).status).toBe(502);
    expect(sdk.calls).toHaveLength(1);
  });

  it('does not retry for other Plaid errors', async () => {
    sdk.linkError = () => ({ response: { status: 400, data: { error_code: 'INVALID_API_KEYS' } } });
    expect((await post('/api/plaid/link-token', 'sbx')).status).toBe(502);
    expect(sdk.calls).toHaveLength(1);
  });

  it('update mode uses the ITEM\'s mode, whatever the environment says now', async () => {
    await addItem('prod', 'item-p', 'tokP', 'production');
    await addItem('sbx', 'item-legacy', 'tokL'); // no plaidMode: legacy, sandbox
    await post('/api/plaid/link-token', 'prod', { itemId: 'item-p' });
    await post('/api/plaid/link-token', 'sbx', { itemId: 'item-legacy' });
    expect(sdk.calls.map((c) => c.env)).toEqual(['production', 'sandbox']);
  });

  it('exchange uses the environment\'s mode and stamps it on the item', async () => {
    const a = await post('/api/plaid/exchange', 'prod', { public_token: 'public-x', institution: { institution_id: 'ins_1', name: 'Chase' } });
    expect(a.body).toEqual({ ok: true, itemId: 'item-production' });
    const b = await post('/api/plaid/exchange', 'sbx', { public_token: 'public-y', institution: { institution_id: 'ins_2', name: 'Platypus' } });
    expect(b.body).toEqual({ ok: true, itemId: 'item-sandbox' });
    expect((await new EnvRepo('prod').items.get('item-production'))).toMatchObject({ plaidMode: 'production', envId: 'prod' });
    expect((await new EnvRepo('sbx').items.get('item-sandbox'))).toMatchObject({ plaidMode: 'sandbox', envId: 'sbx' });
    // the initial sync of each item ran in that item's Plaid environment
    expect(sdk.calls.filter((c) => c.method === 'transactionsSync').map((c) => c.env).sort()).toEqual(['production', 'sandbox']);
  });

  it('removing an item calls Plaid in the item\'s mode', async () => {
    await addItem('prod', 'item-p', 'tokP', 'production');
    await addItem('sbx', 'item-s', 'tokS', 'sandbox');
    await request(app).delete('/api/items/item-p').set(CSRF).set('Cookie', cookieFor(alice, 'prod'));
    await request(app).delete('/api/items/item-s').set(CSRF).set('Cookie', cookieFor(alice, 'sbx'));
    expect(sdk.calls.filter((c) => c.method === 'itemRemove').map((c) => [c.env, c.args.access_token])).toEqual([['production', 'tokP'], ['sandbox', 'tokS']]);
  });

  it('/me reports each environment\'s mode and whether linking is available', async () => {
    const me = await request(app).get('/api/auth/me').set('Cookie', cookieFor(alice, 'prod'));
    expect(me.body.environment).toMatchObject({ id: 'prod', plaidMode: 'production', plaidAvailable: true });
    expect(me.body.environments.map((e: { id: string; plaidMode: string }) => [e.id, e.plaidMode])).toEqual([['prod', 'production'], ['sbx', 'sandbox']]);
  });
});

describe('missing production secret', () => {
  let alice: Awaited<ReturnType<typeof seedUser>>['user'];
  beforeEach(async () => {
    await setup({ ...CREDS, PLAID_PRODUCTION_SECRET: undefined });
    alice = (await seedUser(users, { username: 'alice', memberships: { sbx: 'admin', prod: 'admin' } })).user;
  });
  const post = (path: string, envId: string, body: object = {}) => request(app).post(path).set(CSRF).set('Cookie', cookieFor(alice, envId)).send(body);

  it('answers link-token and exchange for a production environment with bank_linking_unavailable, calling Plaid not at all', async () => {
    const lt = await post('/api/plaid/link-token', 'prod');
    expect(lt.status).toBe(503);
    expect(lt.body).toEqual({ error: 'bank_linking_unavailable' });
    const ex = await post('/api/plaid/exchange', 'prod', { public_token: 'p', institution: { name: 'X' } });
    expect(ex.status).toBe(503);
    expect(ex.body).toEqual({ error: 'bank_linking_unavailable' });
    expect(sdk.calls).toEqual([]);
    expect(await new EnvRepo('prod').items.list()).toEqual([]);
  });

  it('the sandbox environment is unaffected', async () => {
    expect((await post('/api/plaid/link-token', 'sbx')).body).toEqual({ link_token: 'link-sandbox' });
  });

  it('/me says linking is unavailable for production only', async () => {
    const me = await request(app).get('/api/auth/me').set('Cookie', cookieFor(alice, 'sbx'));
    const by = Object.fromEntries(me.body.environments.map((e: { id: string }) => [e.id, e]));
    expect(by.prod).toMatchObject({ plaidMode: 'production', plaidAvailable: false });
    expect(by.sbx).toMatchObject({ plaidMode: 'sandbox', plaidAvailable: true });
  });

  it('syncing an existing production item records an error on the item instead of throwing', async () => {
    await addItem('prod', 'item-p', 'tokP', 'production');
    const r = await syncItem('item-p');
    expect(r.status).toBe('error');
    expect((await new EnvRepo('prod').items.get('item-p'))).toMatchObject({ status: 'error', error: 'Bank linking is not configured' });
    await expect(syncAll()).resolves.toBeUndefined(); // the scheduled run goes on
  });
});

describe('sync, refresh and the scheduler use the item\'s mode', () => {
  it('each item syncs against its own Plaid environment', async () => {
    await addItem('sbx', 'item-s', 'tokS', 'sandbox');
    await addItem('prod', 'item-p', 'tokP', 'production');
    await addItem('sbx', 'item-old', 'tokO'); // legacy, no mode
    await syncAll();
    const by = (tok: string) => [...new Set(sdk.calls.filter((c) => c.args.access_token === tok).map((c) => c.env))];
    expect(by('tokS')).toEqual(['sandbox']);
    expect(by('tokP')).toEqual(['production']);
    expect(by('tokO')).toEqual(['sandbox']);
    expect(sdk.calls.filter((c) => c.args.access_token === 'tokP').map((c) => c.method).sort()).toEqual(['accountsGet', 'transactionsRecurringGet', 'transactionsSync']);
  });
});

describe('webhook verification is bound to the item\'s Plaid environment', () => {
  let sbxKey: Awaited<ReturnType<typeof generateKeyPair>>;
  let prodKey: Awaited<ReturnType<typeof generateKeyPair>>;
  let sbxJwk: JWK;
  let prodJwk: JWK;
  const sha = (s: string) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
  beforeAll(async () => {
    sbxKey = await generateKeyPair('ES256');
    prodKey = await generateKeyPair('ES256');
    sbxJwk = { ...(await exportJWK(sbxKey.publicKey)), kid: 'sbx-kid', alg: 'ES256', use: 'sig' };
    prodJwk = { ...(await exportJWK(prodKey.publicKey)), kid: 'prod-kid', alg: 'ES256', use: 'sig' };
  });
  const synced: string[] = [];
  beforeEach(async () => {
    synced.length = 0;
    await setup(CREDS, {
      getKey: async (kid, mode) => {
        if (mode === 'sandbox' && kid === 'sbx-kid') return sbxJwk;
        if (mode === 'production' && kid === 'prod-kid') return prodJwk;
        throw new Error('unknown kid');
      },
      sync: async (id) => { synced.push(id); },
    });
    await addItem('sbx', 'item-s', 'tokS', 'sandbox');
    await addItem('prod', 'item-p', 'tokP', 'production');
    await addItem('sbx', 'item-legacy', 'tokL');
  });
  const hook = async (signer: 'sandbox' | 'production', itemId: string) => {
    const body = JSON.stringify({ webhook_type: 'TRANSACTIONS', webhook_code: 'SYNC_UPDATES_AVAILABLE', item_id: itemId });
    const key = signer === 'sandbox' ? sbxKey : prodKey;
    const kid = signer === 'sandbox' ? 'sbx-kid' : 'prod-kid';
    const jwt = await new SignJWT({ request_body_sha256: sha(body) }).setProtectedHeader({ alg: 'ES256', kid }).setIssuedAt(Math.floor(Date.now() / 1000)).sign(key.privateKey);
    return request(app).post('/api/plaid/webhook').set('Content-Type', 'application/json').set('Plaid-Verification', jwt).send(body);
  };

  it('accepts a webhook verified by the same environment the item lives in', async () => {
    expect((await hook('production', 'item-p')).status).toBe(200);
    expect((await hook('sandbox', 'item-s')).status).toBe(200);
    expect((await hook('sandbox', 'item-legacy')).status).toBe(200); // legacy item = sandbox
    expect(synced).toEqual(['item-p', 'item-s', 'item-legacy']);
  });

  it('rejects a sandbox-verified webhook for a production item, and the reverse; nothing is synced or changed', async () => {
    const a = await hook('sandbox', 'item-p');
    expect(a.status).toBe(401);
    expect(a.body).toEqual({ error: 'Invalid webhook' });
    expect((await hook('production', 'item-s')).status).toBe(401);
    expect((await hook('production', 'item-legacy')).status).toBe(401);
    expect(synced).toEqual([]);
    expect((await new EnvRepo('prod').items.get('item-p'))?.status).toBe('ok');
  });

  it('a mismatched ITEM error webhook cannot flip a production item to login_required', async () => {
    const body = JSON.stringify({ webhook_type: 'ITEM', webhook_code: 'ERROR', item_id: 'item-p' });
    const jwt = await new SignJWT({ request_body_sha256: sha(body) }).setProtectedHeader({ alg: 'ES256', kid: 'sbx-kid' }).setIssuedAt(Math.floor(Date.now() / 1000)).sign(sbxKey.privateKey);
    const res = await request(app).post('/api/plaid/webhook').set('Content-Type', 'application/json').set('Plaid-Verification', jwt).send(body);
    expect(res.status).toBe(401);
    expect((await new EnvRepo('prod').items.get('item-p'))?.status).toBe('ok');
  });

  it('still rejects unsigned or badly signed webhooks, and a webhook for an unknown item is a no-op', async () => {
    expect((await request(app).post('/api/plaid/webhook').set('Content-Type', 'application/json').send('{}')).status).toBe(401);
    expect((await hook('sandbox', 'nope')).status).toBe(200);
    expect(synced).toEqual([]);
  });
});

describe('OAuth return route', () => {
  it('is served by the SPA fallback with a CSP that allows Plaid Link, and is not cached', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Reserve</title>');
    try {
      process.env.STATIC_DIR = dir;
      const { resetConfig } = await import('./lib/config');
      resetConfig();
      const spa = createApp({ userStore: users, envStore: envs, bcryptCost: BCRYPT_TEST_COST });
      const res = await request(spa).get('/oauth-return?oauth_state_id=abc-123');
      expect(res.status).toBe(200);
      expect(res.text).toContain('<title>Reserve</title>');
      expect(res.headers['cache-control']).toBe('no-cache');
      const csp = res.headers['content-security-policy'];
      expect(csp).toContain("script-src 'self' https://cdn.plaid.com");
      expect(csp).toContain('frame-src https://cdn.plaid.com');
    } finally {
      delete process.env.STATIC_DIR;
      (await import('./lib/config')).resetConfig();
    }
  });
});

describe('platform owner: choosing and changing the mode', () => {
  let owner: Awaited<ReturnType<typeof seedUser>>['user'];
  let member: Awaited<ReturnType<typeof seedUser>>['user'];
  beforeEach(async () => {
    owner = (await seedUser(users, { username: 'owner', memberships: { sbx: 'admin' }, platformOwner: true })).user;
    member = (await seedUser(users, { username: 'ann', memberships: { prod: 'admin' } })).user;
  });
  const send = (method: 'post' | 'patch', path: string, who: { id: string; sessionVersion: number }, envId: string, body: object) =>
    request(app)[method](path).set(CSRF).set('Cookie', cookieFor(who, envId)).send(body);
  const newEnv = (extra: object = {}) => send('post', '/api/platform/environments', owner, 'sbx', { name: 'Dad', admin: { username: 'dad', displayName: 'Dad', temporaryPassword: 'Maple-Lantern-Quartz-42-Bridge!' }, ...extra });

  it('new environments default to production; the owner can pick sandbox', async () => {
    const a = await newEnv();
    expect(a.status).toBe(201);
    expect(a.body.environment.plaidMode).toBe('production');
    expect(envPlaidMode(await envs.get(a.body.environment.id))).toBe('production');
    const b = await newEnv({ name: 'Playground', admin: { username: 'playground', displayName: 'Play', temporaryPassword: 'Maple-Lantern-Quartz-42-Bridge!' }, plaidMode: 'sandbox' });
    expect(b.body.environment.plaidMode).toBe('sandbox');
    expect((await envs.get(b.body.environment.id))?.plaidMode).toBe('sandbox');
    expect((await newEnv({ name: 'Bad', plaidMode: 'development' })).status).toBe(400);
  });

  it('lists each environment with its mode and whether it has items', async () => {
    await addItem('sbx', 'item-s', 'tokS', 'sandbox');
    const r = await request(app).get('/api/platform/environments').set('Cookie', cookieFor(owner, 'sbx'));
    const by = Object.fromEntries(r.body.environments.map((e: { id: string }) => [e.id, e]));
    expect(by.sbx).toMatchObject({ plaidMode: 'sandbox', hasItems: true });
    expect(by.prod).toMatchObject({ plaidMode: 'production', hasItems: false });
    expect(r.body.productionAvailable).toBe(true);
  });

  it('changes the mode while the environment has no items (audited), and keeps the name', async () => {
    const r = await send('patch', '/api/platform/environments/prod', owner, 'sbx', { plaidMode: 'sandbox' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: 'prod', name: 'Parents', plaidMode: 'sandbox' });
    expect((await envs.get('prod'))?.plaidMode).toBe('sandbox');
    const both = await send('patch', '/api/platform/environments/prod', owner, 'sbx', { name: 'Mom and Dad', plaidMode: 'production' });
    expect(both.body).toEqual({ id: 'prod', name: 'Mom and Dad', plaidMode: 'production' });
  });

  it('refuses to change the mode when the environment has linked items, and changes nothing', async () => {
    await addItem('sbx', 'item-s', 'tokS', 'sandbox');
    const r = await send('patch', '/api/platform/environments/sbx', owner, 'sbx', { plaidMode: 'production' });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/linked institutions/);
    expect((await envs.get('sbx'))?.plaidMode).toBe('sandbox');
    // setting the mode it already has is harmless
    expect((await send('patch', '/api/platform/environments/sbx', owner, 'sbx', { plaidMode: 'sandbox' })).status).toBe(200);
  });

  it('is owner-only: an environment admin cannot change the mode, and an empty patch is invalid', async () => {
    expect((await send('patch', '/api/platform/environments/prod', member, 'prod', { plaidMode: 'sandbox' })).status).toBe(403);
    expect((await send('patch', '/api/environments/prod', member, 'prod', { plaidMode: 'sandbox' })).status).toBe(400);
    expect((await envs.get('prod'))?.plaidMode).toBe('production');
    expect((await send('patch', '/api/platform/environments/prod', owner, 'sbx', {})).status).toBe(400);
  });
});

describe('Plaid mode migration', () => {
  const fenv = () => new FirestoreEnvironmentStore();
  const legacyEnv = (name: string, extra: object = {}) => ({ name, createdAt: '2026-01-01T00:00:00Z', createdBy: null, ...extra });

  it('gives the existing prod-shaped Home environment (no plaidMode) sandbox, and stamps its items', async () => {
    fake.seed('environments', 'home', legacyEnv('Home', { migration: { completedAt: '2026-11-01T00:00:00Z' } }));
    fake.seed('items', 'i1', { envId: 'home', institutionName: 'Bank', accessTokenEnc: 'dev:x', status: 'ok' });
    fake.seed('items', 'i2', { envId: 'home', institutionName: 'Bank 2', accessTokenEnc: 'dev:y', status: 'ok' });
    expect(await migratePlaidModes(fenv())).toEqual({ environments: 1, items: 2 });
    expect((await fenv().get('home'))?.plaidMode).toBe('sandbox');
    expect(fake.dump('items').i1).toMatchObject({ plaidMode: 'sandbox', envId: 'home' });
    // the completed-migration marker is untouched
    expect((await fenv().get('home'))?.migration?.completedAt).toBe('2026-11-01T00:00:00Z');
  });

  it('is idempotent and never overwrites an existing mode (production stays production, items follow their own env)', async () => {
    fake.seed('environments', 'home', legacyEnv('Home'));
    fake.seed('environments', 'real', legacyEnv('Parents', { plaidMode: 'production' }));
    fake.seed('items', 'i-home', { envId: 'home', institutionName: 'A', accessTokenEnc: 'x', status: 'ok' });
    fake.seed('items', 'i-real', { envId: 'real', institutionName: 'B', accessTokenEnc: 'x', status: 'ok' });
    fake.seed('items', 'i-set', { envId: 'real', institutionName: 'C', accessTokenEnc: 'x', status: 'ok', plaidMode: 'production' });
    fake.seed('items', 'i-orphan', { envId: 'gone', institutionName: 'D', accessTokenEnc: 'x', status: 'ok' });
    fake.seed('items', 'i-noenv', { institutionName: 'E', accessTokenEnc: 'x', status: 'ok' });
    expect(await migratePlaidModes(fenv())).toEqual({ environments: 1, items: 2 });
    expect((await fenv().get('home'))?.plaidMode).toBe('sandbox');
    expect((await fenv().get('real'))?.plaidMode).toBe('production');
    expect(fake.dump('items')['i-home'].plaidMode).toBe('sandbox');
    expect(fake.dump('items')['i-real'].plaidMode).toBe('production');
    expect(fake.dump('items')['i-orphan'].plaidMode).toBeUndefined();
    expect(fake.dump('items')['i-noenv'].plaidMode).toBeUndefined();
    const snapshot = JSON.stringify(fake.dump('environments')) + JSON.stringify(fake.dump('items'));
    expect(await migratePlaidModes(fenv())).toEqual({ environments: 0, items: 0 });
    expect(await migratePlaidModes(fenv())).toEqual({ environments: 0, items: 0 });
    expect(JSON.stringify(fake.dump('environments')) + JSON.stringify(fake.dump('items'))).toBe(snapshot);
  });

  it('a run racing a mode change does not clobber it (the write only happens while the mode is missing)', async () => {
    fake.seed('environments', 'e', legacyEnv('E'));
    await fenv().update('e', { plaidMode: 'production' });
    expect(await fenv().ensurePlaidMode('e', 'sandbox')).toBe(false);
    expect((await fenv().get('e'))?.plaidMode).toBe('production');
  });

  it('the environments migration creates Home as sandbox', async () => {
    fake.seed('users', 'u1', { username: 'drew', role: 'admin', createdAt: '2026-01-01' });
    fake.seed('items', 'item1', { institutionName: 'Bank', accessTokenEnc: 'x', status: 'ok' });
    await runMigration({ envStore: fenv(), now: () => Date.now(), bootstrapUsername: 'drew' });
    expect((await fenv().get('home'))?.plaidMode).toBe('sandbox');
    await migratePlaidModes(fenv());
    expect(fake.dump('items').item1.plaidMode).toBe('sandbox');
  });
});

describe('admin CLI: list-envs and set-env-mode', () => {
  let out: string;
  let err: string;
  const io = (): CliIo => ({ out: (s) => { out += s; }, err: (s) => { err += s + '\n'; }, ask: async () => '' });
  const run = (...argv: string[]) => runCli([...argv, '--project', 'proj-x', '--yes'], io(), { env: {}, bcryptCost: 4, operator: 'tester@box' });
  beforeEach(() => {
    out = ''; err = '';
    fake.seed('environments', 'home', { name: 'Home', createdAt: '2026-01-01T00:00:00Z', createdBy: null, plaidMode: 'sandbox' });
    fake.seed('environments', 'p1', { name: 'Parents', createdAt: '2026-02-01T00:00:00Z', createdBy: null, plaidMode: 'production' });
    fake.seed('environments', 'old', { name: 'Old', createdAt: '2026-03-01T00:00:00Z', createdBy: null });
    fake.seed('items', 'i1', { envId: 'home', institutionName: 'B', accessTokenEnc: 'x', status: 'ok', plaidMode: 'sandbox' });
  });

  it('list-envs shows each environment\'s mode, people and items (JSON too)', async () => {
    expect(await run('list-envs')).toBe(0);
    expect(out).toMatch(/home\s+Home\s+sandbox\s+0\s+1/);
    expect(out).toMatch(/p1\s+Parents\s+production/);
    expect(out).toMatch(/old\s+Old\s+sandbox\*/);
    out = '';
    await run('list-envs', '--json');
    expect(JSON.parse(out)).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'p1', plaidMode: 'production', items: 0 })]));
  });

  it('set-env-mode changes an item-free environment (by name) and refuses one with items', async () => {
    expect(await run('set-env-mode', 'parents', 'sandbox')).toBe(0);
    expect((await new FirestoreEnvironmentStore().get('p1'))?.plaidMode).toBe('sandbox');
    expect(await run('set-env-mode', 'home', 'production')).toBe(2);
    expect(err).toMatch(/linked institutions/);
    expect((await new FirestoreEnvironmentStore().get('home'))?.plaidMode).toBe('sandbox');
    expect(await run('set-env-mode', 'nope', 'sandbox')).toBe(2);
    expect(await run('set-env-mode', 'home', 'staging')).toBe(2);
  });

  it('migrate also fills in missing modes', async () => {
    expect(await run('migrate')).toBe(0);
    expect((await new FirestoreEnvironmentStore().get('old'))?.plaidMode).toBe('sandbox');
  });
});
