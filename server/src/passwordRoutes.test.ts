import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setAuditSink } from './lib/audit';
import { checkPassword } from './lib/auth';
import { totpAt } from './lib/totp';
import { makeWorld, resetWorld, type World } from './testing/world';
import { CSRF, PASSWORD, restoreEnv, saveEnv, seedUser, sessionCookie } from './testHelpers';

let w: World;
let logs: Record<string, unknown>[];
let ipSeq = 0;
const ip = () => `10.8.${Math.floor(++ipSeq / 200)}.${ipSeq % 200}`;
const STRONG = 'Violet-Harbor-Anchor-58-Lamp!';

beforeAll(saveEnv);
afterAll(() => { restoreEnv(); resetWorld(); setAuditSink(null); });
beforeEach(async () => {
  logs = [];
  setAuditSink((l) => logs.push(JSON.parse(l)));
  w = makeWorld();
  await w.env('home', 'Home');
});
afterEach(() => resetWorld());

const login = (username: string, password: string) => request(w.app).post('/api/auth/login').set(CSRF).set('X-Forwarded-For', ip()).send({ username, password });
const cookieOf = (res: { headers: Record<string, unknown> }, name: string) => (res.headers['set-cookie'] as string[]).find((c) => c.startsWith(`${name}=`))!.split(';')[0];
const changePw = (cookie: string, currentPassword: string, newPassword: string) =>
  request(w.app).post('/api/auth/password').set(CSRF).set('Cookie', cookie).set('X-Forwarded-For', ip()).send({ currentPassword, newPassword });

describe('changing a password enforces the policy on the server', () => {
  it('rejects weak passwords with specific reasons, never changing anything', async () => {
    const { user, cookie } = await w.user('alice', { home: 'member' });
    const cases: [string, string][] = [
      ['Short1!', 'too_short'], ['alllowercase-and-long-enough-1!', 'no_upper'], ['NoDigitsInThisOneAtAll!!', 'no_digit'],
      ['NoSymbolsButLongEnough123', 'no_symbol'], ['Password123!Password', 'common'], ['Zq7!mWxK2-alice-pLvN8rT', 'context'],
      ['Zq7!mWxK2pppp-LvN8rTxx', 'repeated'], ['Ab1!' + 'x'.repeat(125), 'too_long'],
    ];
    for (const [pw, code] of cases) {
      const r = await changePw(cookie, PASSWORD, pw);
      expect(r.status, pw).toBe(400);
      expect(r.body.reasons.map((x: { code: string }) => x.code), pw).toContain(code);
      expect(typeof r.body.error).toBe('string');
    }
    expect((await w.users.getById(user.id))!.sessionVersion).toBe(1);
  });

  it('rejects reusing the current password, but accepts a strong new one and any length up to 128 (not truncated)', async () => {
    const { user, cookie } = await w.user('alice', { home: 'member' });
    const same = await changePw(cookie, PASSWORD, PASSWORD);
    expect(same.status).toBe(400);
    expect(same.body.reasons.map((x: { code: string }) => x.code)).toEqual(['same_as_current']);

    const long = 'Qw3!' + 'kQxW'.repeat(30); // 124 characters, well over bcrypt's 72 bytes
    const ok = await changePw(cookie, PASSWORD, long);
    expect(ok.status).toBe(200);
    const stored = (await w.users.getById(user.id))!;
    expect(stored.passwordHash.startsWith('bcrypt-sha256$')).toBe(true);
    expect(await checkPassword(long, stored.passwordHash)).toBe(true);
    expect(await checkPassword(long.slice(0, 72), stored.passwordHash)).toBe(false); // the tail matters
    expect(await checkPassword(long.slice(0, 80) + 'z'.repeat(44), stored.passwordHash)).toBe(false);
    expect((await login('alice', long)).status).toBe(200);
  });

  it('the forced first-sign-in change (pending token) is checked too', async () => {
    const { user } = await seedUser(w.users, { username: 'newhire', displayName: 'New Hire', memberships: { home: 'member' }, mfa: false, mustChangePassword: true });
    const l = await login('newhire', PASSWORD);
    expect(l.body).toEqual({ next: 'change_password' });
    const pending = cookieOf(l, 'reserve_pending');
    const weak = await changePw(pending, PASSWORD, 'newhire-newhire-1!A');
    expect(weak.status).toBe(400);
    expect(weak.body.reasons.map((x: { code: string }) => x.code)).toContain('context');
    expect((await changePw(pending, PASSWORD, STRONG)).body).toEqual({ ok: true, next: 'enroll' });
    expect((await w.users.getById(user.id))!.mustChangePassword).toBe(false);
  });
});

describe('existing accounts that fail the policy must choose a new password at login', () => {
  const legacy = (pw: string) => bcrypt.hashSync(pw, 4); // plain bcrypt, as every pre-policy account has

  it('with two-step sign-in set up: MFA first, then every data route is gated until the password changes', async () => {
    const { user, totpSecret } = await seedUser(w.users, { username: 'oldtimer', displayName: 'Old Timer', memberships: { home: 'member' }, password: 'weakpass123' });
    await w.users.mutate(user.id, () => ({ patch: { passwordHash: legacy('weakpass123') } }));
    const l = await login('oldtimer', 'weakpass123');
    expect(l.status).toBe(200);
    expect(l.body).toEqual({ next: 'mfa' });
    expect((await w.users.getById(user.id))!.mustChangePassword).toBe(true);
    expect(logs.some((e) => e.event === 'password_policy_upgrade_required' && e.username === 'oldtimer')).toBe(true);
    const m = await request(w.app).post('/api/auth/mfa').set(CSRF).set('Cookie', cookieOf(l, 'reserve_pending')).set('X-Forwarded-For', ip()).send({ code: totpAt(totpSecret, Date.now()) });
    expect(m.body).toMatchObject({ ok: true, mustChangePassword: true });
    const session = cookieOf(m, 'reserve_session');
    expect(await w.get('/api/accounts', session)).toMatchObject({ status: 403, body: { error: 'password_change_required' } });
    const done = await changePw(session, 'weakpass123', STRONG);
    expect(done.status).toBe(200);
    expect((await w.get('/api/accounts', cookieOf(done, 'reserve_session'))).status).toBe(200);
    expect((await login('oldtimer', 'weakpass123')).status).toBe(401);
    expect((await w.users.getById(user.id))!.mustChangePassword).toBe(false);
  });

  it('without two-step sign-in yet: straight to the change-password step (before enrolling)', async () => {
    const { user } = await seedUser(w.users, { username: 'oldtimer2', displayName: 'Old Timer', memberships: { home: 'member' }, mfa: false });
    await w.users.mutate(user.id, () => ({ patch: { passwordHash: legacy('weakpass123') } }));
    expect((await login('oldtimer2', 'weakpass123')).body).toEqual({ next: 'change_password' });
  });

  it('a compliant password on a legacy hash logs in normally and is not forced to change', async () => {
    const { user } = await seedUser(w.users, { username: 'fine', displayName: 'Fine Person', memberships: { home: 'member' } });
    await w.users.mutate(user.id, () => ({ patch: { passwordHash: legacy(STRONG) } }));
    expect((await login('fine', STRONG)).body).toEqual({ next: 'mfa' });
    expect((await w.users.getById(user.id))!.mustChangePassword).toBe(false);
  });

  it('a wrong password never triggers the upgrade (it only follows a correct login)', async () => {
    const { user } = await seedUser(w.users, { username: 'oldtimer3', displayName: 'Old Timer', memberships: { home: 'member' } });
    await w.users.mutate(user.id, () => ({ patch: { passwordHash: legacy('weakpass123') } }));
    expect((await login('oldtimer3', 'not the password')).status).toBe(401);
    expect((await w.users.getById(user.id))!.mustChangePassword).toBe(false);
  });
});

describe('sanity', () => {
  it('seeded sessions work for the default compliant test password', async () => {
    const { user } = await seedUser(w.users, { username: 'zed', memberships: { home: 'member' } });
    expect((await w.get('/api/auth/me', sessionCookie(user))).status).toBe(200);
  });
});
