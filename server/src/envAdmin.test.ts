import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setAuditSink } from './lib/audit';
import { checkPassword } from './lib/auth';
import { totpAt } from './lib/totp';
import { makeWorld, resetWorld, type World } from './testing/world';
import { CSRF, PASSWORD, restoreEnv, saveEnv } from './testHelpers';

let w: World;
let logs: Record<string, unknown>[];
let owner: Awaited<ReturnType<World['user']>>;
let a1: Awaited<ReturnType<World['user']>>;
let a1b: Awaited<ReturnType<World['user']>>;
let m1: Awaited<ReturnType<World['user']>>;
let a2: Awaited<ReturnType<World['user']>>;
let both: Awaited<ReturnType<World['user']>>;
const GOOD_TEMP = 'Fresh-Temp-Passw0rd-Q!';
const events = (name: string) => logs.filter((l) => l.event === name);
let ipSeq = 0;

beforeAll(saveEnv);
afterAll(() => { restoreEnv(); resetWorld(); setAuditSink(null); });
beforeEach(async () => {
  logs = [];
  setAuditSink((l) => logs.push(JSON.parse(l)));
  w = makeWorld();
  await w.env('home', 'Home');
  await w.env('e1', 'Household One');
  await w.env('e2', 'Household Two');
  owner = await w.user('owner', { home: 'admin' }, { platformOwner: true });
  a1 = await w.user('adam', { e1: 'admin' });
  a1b = await w.user('abby', { e1: 'admin' });
  m1 = await w.user('mona', { e1: 'member' });
  a2 = await w.user('zoe', { e2: 'admin' });
  both = await w.user('both', { e1: 'member', e2: 'admin' }, { envId: 'e1' });
});
afterEach(() => resetWorld());

const usernames = (r: { body: { users: { username: string }[] } }) => r.body.users.map((u) => u.username).sort();

describe('environment admin: scope', () => {
  it('lists only the people of the active environment, with their role in it', async () => {
    const r1 = await w.get('/api/users', a1.cookie);
    expect(usernames(r1)).toEqual(['abby', 'adam', 'both', 'mona']);
    expect(r1.body.users.find((u: { username: string }) => u.username === 'both')).toMatchObject({ role: 'member', otherEnvironments: 1 });
    const r2 = await w.get('/api/users', a2.cookie);
    expect(usernames(r2)).toEqual(['both', 'zoe']);
    expect(r2.body.users.find((u: { username: string }) => u.username === 'both')).toMatchObject({ role: 'admin' });
    expect((await w.get('/api/users', m1.cookie)).status).toBe(403); // members cannot
    expect((await w.get('/api/users', owner.cookie)).body.users.map((u: { username: string }) => u.username)).toEqual(['owner']); // owner administers Home only
  });

  it('cannot reach, change or reset anyone outside the environment (404)', async () => {
    for (const [method, path, body] of [
      ['patch', `/api/users/${a2.user.id}`, { role: 'member' }],
      ['delete', `/api/users/${a2.user.id}`, {}],
      ['post', `/api/users/${a2.user.id}/reset-password`, { temporaryPassword: GOOD_TEMP }],
      ['post', `/api/users/${a2.user.id}/reset-mfa`, {}],
    ] as const) {
      expect((await w.send(method, path, a1.cookie, body)).status, path).toBe(404);
    }
    expect((await w.users.getById(a2.user.id))!.memberships).toEqual({ e2: 'admin' });
  });

  it('an admin of one environment is only a member of the other one they are not admin in', async () => {
    const asMemberOfE1 = await w.user('dual', { e1: 'member', e2: 'admin' }, { envId: 'e1' });
    expect((await w.get('/api/users', asMemberOfE1.cookie)).status).toBe(403);
    const asAdminOfE2 = { cookie: (await w.user('dual2', { e1: 'member', e2: 'admin' }, { envId: 'e2' })).cookie };
    expect((await w.get('/api/users', asAdminOfE2.cookie)).status).toBe(200);
  });
});

describe('environment admin: rename', () => {
  it('an admin renames their own environment (audited); members and other households cannot', async () => {
    const r = await w.send('patch', '/api/environments/e1', a1.cookie, { name: '  The Smiths ' });
    expect(r.body).toEqual({ id: 'e1', name: 'The Smiths' });
    expect((await w.envs.get('e1'))!.name).toBe('The Smiths');
    expect(events('env_renamed')[0]).toMatchObject({ envId: 'e1', envName: 'The Smiths', actorUsername: 'adam' });
    expect((await w.send('patch', '/api/environments/e1', m1.cookie, { name: 'x' })).status).toBe(404); // member
    expect((await w.send('patch', '/api/environments/e1', a2.cookie, { name: 'x' })).status).toBe(404); // admin elsewhere
    expect((await w.send('patch', '/api/environments/e1', owner.cookie, { name: 'x' })).status).toBe(404); // platform owner uses /api/platform
    expect((await w.send('patch', '/api/environments/e1', a1.cookie, { name: '' })).status).toBe(400);
    expect((await w.envs.get('e1'))!.name).toBe('The Smiths');
  });
});

describe('environment admin: adding people and roles', () => {
  it('creates a new account with a policy-compliant temporary password (must change, no MFA)', async () => {
    const r = await w.send('post', '/api/users', a1.cookie, { username: 'Newbie', displayName: 'New Bie', role: 'member', temporaryPassword: GOOD_TEMP });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ username: 'newbie', role: 'member', existing: false });
    const u = (await w.users.getByUsername('newbie'))!;
    expect(u).toMatchObject({ memberships: { e1: 'member' }, platformOwner: false, mustChangePassword: true, totpEnabled: false });
    expect(await checkPassword(GOOD_TEMP, u.passwordHash)).toBe(true);
    expect(events('user_created')).toHaveLength(1);
    expect(events('membership_added')[0]).toMatchObject({ envId: 'e1', username: 'newbie', actorUsername: 'adam' });
  });

  it('rejects a weak temporary password with the specific reasons, and requires one for a new account', async () => {
    const weak = await w.send('post', '/api/users', a1.cookie, { username: 'weakling', displayName: 'Weak Ling', role: 'member', temporaryPassword: 'password' });
    expect(weak.status).toBe(400);
    expect(weak.body.reasons.map((x: { code: string }) => x.code)).toEqual(expect.arrayContaining(['too_short', 'no_upper', 'no_digit', 'no_symbol']));
    expect(await w.users.getByUsername('weakling')).toBeUndefined();
    const none = await w.send('post', '/api/users', a1.cookie, { username: 'nopass', displayName: 'No Pass', role: 'member' });
    expect(none.status).toBe(400);
    const ctxWord = await w.send('post', '/api/users', a1.cookie, { username: 'zed', displayName: 'Zed', role: 'member', temporaryPassword: 'Zq7!mWxK2-ZED-pLvN8rT' });
    expect(ctxWord.body.reasons[0].code).toBe('context');
  });

  it('adding an existing account from another environment only adds the membership (credentials untouched)', async () => {
    const before = (await w.users.getById(a2.user.id))!;
    const r = await w.send('post', '/api/users', a1.cookie, { username: 'zoe', displayName: 'Hijack', role: 'member', temporaryPassword: GOOD_TEMP });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ id: a2.user.id, existing: true, role: 'member' });
    const after = (await w.users.getById(a2.user.id))!;
    expect(after.memberships).toEqual({ e2: 'admin', e1: 'member' });
    expect(after.passwordHash).toBe(before.passwordHash);
    expect(after.displayName).toBe(before.displayName);
    expect(after.sessionVersion).toBe(before.sessionVersion);
    expect(await w.send('post', '/api/users', a1.cookie, { username: 'zoe', displayName: 'x', role: 'member' })).toMatchObject({ status: 409 });
  });

  it('changes a role within the environment only, and audits it', async () => {
    const r = await w.send('patch', `/api/users/${m1.user.id}`, a1.cookie, { role: 'admin' });
    expect(r.status).toBe(200);
    expect((await w.users.getById(m1.user.id))!.memberships).toEqual({ e1: 'admin' });
    // 'both' is admin of e2 and member of e1: promoting in e1 must not touch e2
    await w.send('patch', `/api/users/${both.user.id}`, a1.cookie, { role: 'admin' });
    expect((await w.users.getById(both.user.id))!.memberships).toEqual({ e1: 'admin', e2: 'admin' });
    expect(events('membership_role_changed').map((e) => e.envId)).toEqual(['e1', 'e1']);
  });

  it('only changes the display name of people who belong to a single environment', async () => {
    expect((await w.send('patch', `/api/users/${m1.user.id}`, a1.cookie, { displayName: 'Mona Lisa' })).status).toBe(200);
    expect((await w.send('patch', `/api/users/${both.user.id}`, a1.cookie, { displayName: 'Renamed' })).status).toBe(403);
    expect((await w.users.getById(both.user.id))!.displayName).not.toBe('Renamed');
  });
});

describe('environment admin: guard rails are per environment', () => {
  it('cannot remove or demote yourself', async () => {
    for (const r of [await w.send('delete', `/api/users/${a1.user.id}`, a1.cookie), await w.send('patch', `/api/users/${a1.user.id}`, a1.cookie, { role: 'member' })]) {
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/own account/);
    }
  });

  it('the last admin of an environment cannot be removed or demoted, whatever happens in other environments', async () => {
    // e1 has two admins; remove one, then the remaining one is protected from a (stale-cache) actor
    expect((await w.send('delete', `/api/users/${a1b.user.id}`, a1.cookie)).status).toBe(200);
    expect((await w.get('/api/users', a1.cookie)).status).toBe(200); // warm the actor's cache
    await w.users.mutate(a1.user.id, () => ({ patch: { disabled: true } })); // the actor stops counting as active
    const t = await w.user('tara', { e1: 'admin' });
    for (const r of [await w.send('delete', `/api/users/${t.user.id}`, a1.cookie), await w.send('patch', `/api/users/${t.user.id}`, a1.cookie, { role: 'member' })]) {
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/at least one active admin/);
    }
    // 'both' being an admin of e2 does not count as an e1 admin
    expect((await w.users.getById(t.user.id))!.memberships.e1).toBe('admin');
  });

  it('removing someone from this environment leaves their other membership and sessions alone; access here ends', async () => {
    const before = (await w.users.getById(both.user.id))!;
    expect((await w.send('delete', `/api/users/${both.user.id}`, a1.cookie)).status).toBe(200);
    const after = (await w.users.getById(both.user.id))!;
    expect(after.memberships).toEqual({ e2: 'admin' });
    expect(after.sessionVersion).toBe(before.sessionVersion);
    expect(events('membership_removed')[0]).toMatchObject({ envId: 'e1', username: 'both' });
    // their old e1 session now resolves to their remaining environment, not e1
    const me = await w.get('/api/auth/me', both.cookie);
    expect(me.body.environment.id).toBe('e2');
  });

  it('env admins cannot disable accounts; only the platform owner can (and not their own)', async () => {
    expect((await w.send('patch', `/api/users/${m1.user.id}`, a1.cookie, { disabled: true })).status).toBe(400);
    expect((await w.send('patch', `/api/platform/users/${m1.user.id}`, a1.cookie, { disabled: true })).status).toBe(403);
    expect((await w.send('patch', `/api/platform/users/${m1.user.id}`, owner.cookie, { disabled: true })).status).toBe(200);
    expect((await w.users.getById(m1.user.id))!).toMatchObject({ disabled: true, sessionVersion: 2 });
    expect((await w.send('patch', `/api/platform/users/${owner.user.id}`, owner.cookie, { disabled: true })).status).toBe(400);
    expect(events('user_disabled')).toHaveLength(1);
  });
});

describe('password / MFA reset for people in several environments', () => {
  it('env admins may reset single-environment people', async () => {
    expect((await w.send('post', `/api/users/${m1.user.id}/reset-password`, a1.cookie, { temporaryPassword: GOOD_TEMP })).status).toBe(200);
    expect((await w.users.getById(m1.user.id))!).toMatchObject({ mustChangePassword: true, sessionVersion: 2 });
    expect((await w.send('post', `/api/users/${m1.user.id}/reset-mfa`, a1.cookie)).status).toBe(200);
    expect((await w.users.getById(m1.user.id))!.totpEnabled).toBe(false);
  });

  it('...but NOT people who belong to more than one: 403 for env admins, allowed for the platform owner', async () => {
    const before = (await w.users.getById(both.user.id))!;
    for (const cookie of [a1.cookie, a2.cookie]) {
      const pw = await w.send('post', `/api/users/${both.user.id}/reset-password`, cookie, { temporaryPassword: GOOD_TEMP });
      expect(pw.status).toBe(403);
      expect(pw.body.error).toMatch(/more than one environment/);
      expect((await w.send('post', `/api/users/${both.user.id}/reset-mfa`, cookie)).status).toBe(403);
    }
    expect((await w.users.getById(both.user.id))!.passwordHash).toBe(before.passwordHash);
    expect((await w.send('post', `/api/platform/users/${both.user.id}/reset-password`, owner.cookie, { temporaryPassword: GOOD_TEMP })).status).toBe(200);
    expect(await checkPassword(GOOD_TEMP, (await w.users.getById(both.user.id))!.passwordHash)).toBe(true);
    expect((await w.send('post', `/api/platform/users/${both.user.id}/reset-mfa`, owner.cookie)).status).toBe(200);
    expect((await w.send('post', `/api/platform/users/${both.user.id}/reset-password`, owner.cookie, { temporaryPassword: 'weak' })).status).toBe(400);
    expect(events('user_password_reset').pop()).toMatchObject({ reason: 'platform_owner' });
  });
});

describe('platform owner: environments', () => {
  it('only the platform owner reaches /api/platform', async () => {
    for (const c of [a1.cookie, m1.cookie]) {
      expect((await w.get('/api/platform/environments', c)).status).toBe(403);
      expect((await w.send('post', '/api/platform/environments', c, { name: 'X', admin: { username: 'xx1', displayName: 'X', temporaryPassword: GOOD_TEMP } })).status).toBe(403);
    }
    expect((await request(w.app).get('/api/platform/environments')).status).toBe(401);
  });

  it('creates an environment with its first admin (new account, temporary password) and audits both', async () => {
    const r = await w.send('post', '/api/platform/environments', owner.cookie, { name: '  The Parents ', admin: { username: 'Mum', displayName: 'Mum Parent', temporaryPassword: GOOD_TEMP } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ environment: { name: 'The Parents' }, admin: { username: 'mum' }, existing: false });
    const envId = r.body.environment.id as string;
    const mum = (await w.users.getByUsername('mum'))!;
    expect(mum).toMatchObject({ memberships: { [envId]: 'admin' }, mustChangePassword: true, platformOwner: false });
    expect(await checkPassword(GOOD_TEMP, mum.passwordHash)).toBe(true);
    expect(events('env_created')[0]).toMatchObject({ envId, envName: 'The Parents', actorUsername: 'owner' });
    expect(events('membership_added')[0]).toMatchObject({ envId, username: 'mum' });
    // the owner did NOT become a member, so still cannot see the data of the new environment
    expect((await w.users.getById(owner.user.id))!.memberships).toEqual({ home: 'admin' });
  });

  it('validates before creating anything: a weak temporary password leaves no environment behind', async () => {
    const before = (await w.envs.list()).length;
    const r = await w.send('post', '/api/platform/environments', owner.cookie, { name: 'Weak', admin: { username: 'weakadmin', displayName: 'Weak', temporaryPassword: 'Short1!' } });
    expect(r.status).toBe(400);
    expect(r.body.reasons.length).toBeGreaterThan(0);
    expect((await w.envs.list()).length).toBe(before);
    expect(await w.users.getByUsername('weakadmin')).toBeUndefined();
    expect((await w.send('post', '/api/platform/environments', owner.cookie, { name: 'NoPw', admin: { username: 'nopwadmin', displayName: 'N' } })).status).toBe(400);
    expect((await w.send('post', '/api/platform/environments', owner.cookie, { name: '', admin: { username: 'abc', displayName: 'A', temporaryPassword: GOOD_TEMP } })).status).toBe(400);
  });

  it('can name an existing account as the first admin (no password change)', async () => {
    const before = (await w.users.getById(a2.user.id))!;
    const r = await w.send('post', '/api/platform/environments', owner.cookie, { name: 'Third', admin: { username: 'zoe', displayName: 'ignored' } });
    expect(r.status).toBe(201);
    expect(r.body.existing).toBe(true);
    const after = (await w.users.getById(a2.user.id))!;
    expect(Object.keys(after.memberships)).toHaveLength(2);
    expect(after.passwordHash).toBe(before.passwordHash);
  });

  it('lists environments with member counts and admin names, and nothing financial', async () => {
    const r = await w.get('/api/platform/environments', owner.cookie);
    const byName = Object.fromEntries(r.body.environments.map((e: { name: string }) => [e.name, e]));
    expect(byName['Household One']).toMatchObject({ memberCount: 4 });
    expect(byName['Household One'].admins.map((x: { username: string }) => x.username).sort()).toEqual(['abby', 'adam']);
    expect(byName['Household Two']).toMatchObject({ memberCount: 2 });
    expect(Object.keys(byName['Household One']).sort()).toEqual(['admins', 'createdAt', 'hasItems', 'id', 'memberCount', 'name', 'plaidMode']);
  });

  it('renames (audited) and deletes only empty environments', async () => {
    expect((await w.send('patch', '/api/platform/environments/e1', owner.cookie, { name: 'Renamed One' })).body).toMatchObject({ id: 'e1', name: 'Renamed One' });
    expect(events('env_renamed')[0]).toMatchObject({ envId: 'e1', envName: 'Renamed One', changes: ['from:Household One'] });
    expect((await w.send('patch', '/api/platform/environments/nope', owner.cookie, { name: 'x' })).status).toBe(404);
    expect((await w.send('delete', '/api/platform/environments/e1', owner.cookie)).status).toBe(409); // has members
    await w.env('empty', 'Empty');
    await w.seedFinance('empty');
    expect((await w.send('delete', '/api/platform/environments/empty', owner.cookie)).status).toBe(409); // no members, but a linked institution
    await w.repo('empty').items.delete('empty-item');
    expect((await w.send('delete', '/api/platform/environments/empty', owner.cookie)).status).toBe(200);
    expect(await w.envs.get('empty')).toBeUndefined();
    expect(events('env_deleted')[0]).toMatchObject({ envId: 'empty' });
  });

  it('assigns a first admin only to an environment that has none (never into a household with its own admins)', async () => {
    const created = await w.env('fresh', 'Fresh');
    void created;
    const ok = await w.send('post', '/api/platform/environments/fresh/admins', owner.cookie, { username: 'newadmin', displayName: 'New Admin', temporaryPassword: GOOD_TEMP });
    expect(ok.status).toBe(201);
    const again = await w.send('post', '/api/platform/environments/fresh/admins', owner.cookie, { username: 'owner', displayName: 'Owner' });
    expect(again.status).toBe(409);
    const intoE1 = await w.send('post', '/api/platform/environments/e1/admins', owner.cookie, { username: 'owner', displayName: 'Owner' });
    expect(intoE1.status).toBe(409);
    expect((await w.users.getById(owner.user.id))!.memberships).toEqual({ home: 'admin' });
  });

  it('the owner has no door to another environment\'s data, and no platform route returns any', async () => {
    const ownerOnlyHome = await w.get('/api/accounts', owner.cookie);
    expect(ownerOnlyHome.status).toBe(200); // Home's data (empty), not e1's
    expect(ownerOnlyHome.body.groups).toEqual([]);
    await w.seedFinance('e1');
    expect((await w.get('/api/accounts', owner.cookie)).body.groups).toEqual([]);
    expect((await w.send('post', '/api/environments/switch', owner.cookie, { envId: 'e1' })).status).toBe(403);
    expect(JSON.stringify((await w.get('/api/platform/users', owner.cookie)).body)).not.toMatch(/accessToken|access-secret|Checking/);
  });
});

describe('login picks the environment', () => {
  const loginAs = async (username: string, secret: string) => {
    const ip = `10.9.${Math.floor(++ipSeq / 200)}.${ipSeq % 200}`;
    const l = await request(w.app).post('/api/auth/login').set(CSRF).set('X-Forwarded-For', ip).send({ username, password: PASSWORD });
    expect(l.status).toBe(200);
    const pending = (l.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('reserve_pending='))!.split(';')[0];
    const m = await request(w.app).post('/api/auth/mfa').set(CSRF).set('Cookie', pending).set('X-Forwarded-For', ip).send({ code: totpAt(secret, Date.now()) });
    expect(m.status).toBe(200);
    return (m.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('reserve_session='))!.split(';')[0];
  };

  it('the only environment, or the last-used one when there are several', async () => {
    const single = await loginAs('mona', m1.totpSecret);
    expect((await w.get('/api/auth/me', single)).body.environment.id).toBe('e1');
    await w.users.mutate(both.user.id, () => ({ patch: { lastEnvId: 'e2' } }));
    const two = await loginAs('both', both.totpSecret);
    expect((await w.get('/api/auth/me', two)).body.environment.id).toBe('e2');
    expect((await w.get('/api/auth/me', two)).body.user.role).toBe('admin');
  });

  it('a switch is remembered for the next login and audited', async () => {
    const cookie = await loginAs('both', both.totpSecret);
    const sw = await w.send('post', '/api/environments/switch', cookie, { envId: 'e1' });
    expect(sw.status).toBe(200);
    expect(events('env_switched')[0]).toMatchObject({ envId: 'e1', username: 'both' });
    expect((await w.users.getById(both.user.id))!.lastEnvId).toBe('e1');
  });
});
