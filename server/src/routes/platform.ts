import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { audit } from '../lib/audit';
import { hashPassword, type AuthMiddleware } from '../lib/auth';
import { countEnvItems } from '../lib/envRepo';
import { ENV_NAME_MAX, type EnvironmentStore } from '../lib/environments';
import { addMemberToEnv } from '../lib/members';
import { checkPasswordPolicy, policyErrorBody } from '../lib/passwordPolicy';
import { normalizeUsername, USERNAME_RE, type StoredUser, type UserStore } from '../lib/users';
import { parseBody } from './util';
import { resetPwSchema } from './users';

export interface PlatformRouterDeps {
  store: UserStore;
  envStore: EnvironmentStore;
  mw: AuthMiddleware;
  now: () => number;
  bcryptCost?: number;
}

const envName = z.string().trim().min(1).max(ENV_NAME_MAX);
const firstAdmin = z.object({
  username: z.string().transform(normalizeUsername).pipe(z.string().regex(USERNAME_RE)),
  displayName: z.string().trim().min(1).max(60),
  temporaryPassword: z.string().min(1).max(1024).optional(),
}).strict();

/**
 * Platform-owner routes (mounted behind requirePlatformOwner). The owner manages the SET of environments and who
 * administers them. It deliberately has no route to finance data: that is only reachable through an environment the
 * caller is a member of, exactly like everyone else. To keep that true:
 *   - the owner can only add an admin to an environment that has none (a new one), never to a household that already
 *     has its own admins;
 *   - an environment can be deleted only when it has no members and no linked institutions.
 * Resetting someone's password/MFA is account recovery (and the only way for people in several environments). It is
 * audit-logged, and it does mean the owner can regain access to that account; that is inherent to a reset.
 */
export function platformRouter(deps: PlatformRouterDeps): Router {
  const { store, envStore, mw, now } = deps;
  const r = Router();
  const actor = (req: Request) => ({ actorId: req.user!.id, actorUsername: req.user!.username, ip: req.ip ?? null });

  const summarize = async (users: StoredUser[]) => {
    const envs = await envStore.list();
    return envs.map((e) => {
      const members = users.filter((u) => u.memberships[e.id]);
      return {
        id: e.id, name: e.name, createdAt: e.createdAt, memberCount: members.length,
        admins: members.filter((u) => u.memberships[e.id] === 'admin').map((u) => ({ id: u.id, displayName: u.displayName, username: u.username })),
      };
    });
  };

  r.get('/environments', async (_req, res) => {
    res.json({ environments: await summarize(await store.list()) });
  });

  r.post('/environments', async (req, res) => {
    const body = parseBody(z.object({ name: envName, admin: firstAdmin }).strict(), req, res);
    if (!body) return;
    // Validate everything that can fail BEFORE creating the environment, so a bad request leaves nothing behind.
    const existing = await store.getByUsername(body.admin.username);
    if (!existing) {
      if (!body.admin.temporaryPassword) return void res.status(400).json({ error: 'A temporary password is required for a new account' });
      const v = checkPasswordPolicy(body.admin.temporaryPassword, { username: body.admin.username, displayName: body.admin.displayName });
      if (!v.ok) return void res.status(400).json(policyErrorBody(v));
    }
    const env = await envStore.create(body.name, req.user!.id, new Date(now()));
    const out = await addMemberToEnv({ store, now, bcryptCost: deps.bcryptCost }, {
      envId: env.id, username: body.admin.username, displayName: body.admin.displayName, role: 'admin',
      temporaryPassword: body.admin.temporaryPassword, createdBy: req.user!.id,
    });
    if (!out.ok) {
      await envStore.remove(env.id);
      return void res.status(out.status).json(out.body);
    }
    mw.invalidate(out.user.id);
    audit('env_created', { ...actor(req), envId: env.id, envName: env.name });
    if (out.created) audit('user_created', { ...actor(req), userId: out.user.id, username: out.user.username, envId: env.id, changes: ['role:admin'] });
    audit('membership_added', { ...actor(req), userId: out.user.id, username: out.user.username, envId: env.id, envName: env.name, changes: ['role:admin', out.created ? 'new_account' : 'existing_account'] });
    res.status(201).json({ environment: { id: env.id, name: env.name }, admin: { id: out.user.id, username: out.user.username, displayName: out.user.displayName }, existing: !out.created });
  });

  r.post('/environments/:id/admins', async (req, res) => {
    const body = parseBody(firstAdmin, req, res);
    if (!body) return;
    const id = String(req.params.id);
    const env = await envStore.get(id);
    if (!env) return void res.status(404).json({ error: 'Not found' });
    const users = await store.list();
    if (users.some((u) => u.memberships[id] === 'admin')) {
      return void res.status(409).json({ error: 'This environment already has an admin. Its admins manage its people.' });
    }
    const out = await addMemberToEnv({ store, now, bcryptCost: deps.bcryptCost }, {
      envId: id, username: body.username, displayName: body.displayName, role: 'admin',
      temporaryPassword: body.temporaryPassword, createdBy: req.user!.id,
    });
    if (!out.ok) return void res.status(out.status).json(out.body);
    mw.invalidate(out.user.id);
    if (out.created) audit('user_created', { ...actor(req), userId: out.user.id, username: out.user.username, envId: id, changes: ['role:admin'] });
    audit('membership_added', { ...actor(req), userId: out.user.id, username: out.user.username, envId: id, envName: env.name, changes: ['role:admin', out.created ? 'new_account' : 'existing_account'] });
    res.status(201).json({ admin: { id: out.user.id, username: out.user.username, displayName: out.user.displayName }, existing: !out.created });
  });

  r.patch('/environments/:id', async (req, res) => {
    const body = parseBody(z.object({ name: envName }).strict(), req, res);
    if (!body) return;
    const id = String(req.params.id);
    const before = await envStore.get(id);
    const env = before && (await envStore.update(id, { name: body.name }));
    if (!env) return void res.status(404).json({ error: 'Not found' });
    audit('env_renamed', { ...actor(req), envId: id, envName: env.name, changes: [`from:${before!.name}`] });
    res.json({ id, name: env.name });
  });

  r.delete('/environments/:id', async (req, res) => {
    const id = String(req.params.id);
    const env = await envStore.get(id);
    if (!env) return void res.status(404).json({ error: 'Not found' });
    const members = (await store.list()).filter((u) => u.memberships[id]);
    if (members.length || (await countEnvItems(id)) > 0) {
      return void res.status(409).json({ error: 'Only an empty environment can be deleted (no people, no linked institutions)' });
    }
    await envStore.remove(id);
    audit('env_deleted', { ...actor(req), envId: id, envName: env.name });
    res.json({ ok: true });
  });

  // ---- accounts, platform-wide: disabling and credential recovery ----
  const publicUser = (u: StoredUser) => ({
    id: u.id, username: u.username, displayName: u.displayName, disabled: u.disabled, platformOwner: u.platformOwner,
    totpEnabled: u.totpEnabled, environmentCount: Object.keys(u.memberships).length,
  });
  const notFound = (res: Response) => res.status(404).json({ error: 'Not found' });

  r.get('/users', async (_req, res) => {
    res.json({ users: (await store.list()).map(publicUser) });
  });

  r.patch('/users/:id', async (req, res) => {
    const body = parseBody(z.object({ disabled: z.boolean() }).strict(), req, res);
    if (!body) return;
    const id = String(req.params.id);
    if (id === req.user!.id) return void res.status(400).json({ error: 'You cannot do that to your own account' });
    const out = await store.mutate(id, (u) => ({
      patch: { disabled: body.disabled, ...(body.disabled && !u.disabled ? { sessionVersion: u.sessionVersion + 1 } : {}) },
    }));
    mw.invalidate(id);
    if (!out.ok) return void notFound(res);
    audit(body.disabled ? 'user_disabled' : 'user_enabled', { ...actor(req), userId: id, username: out.user!.username });
    res.json(publicUser(out.user!));
  });

  r.post('/users/:id/reset-password', async (req, res) => {
    const body = parseBody(resetPwSchema, req, res);
    if (!body) return;
    const id = String(req.params.id);
    const target = await store.getById(id);
    if (!target) return void notFound(res);
    const v = checkPasswordPolicy(body.temporaryPassword, { username: target.username, displayName: target.displayName });
    if (!v.ok) return void res.status(400).json(policyErrorBody(v));
    const passwordHash = await hashPassword(body.temporaryPassword, deps.bcryptCost);
    const out = await store.mutate(id, (u) => ({
      patch: { passwordHash, mustChangePassword: true, sessionVersion: u.sessionVersion + 1, failedLogins: 0, failedWindowStart: null, lockedUntil: null },
    }));
    mw.invalidate(id);
    if (!out.ok) return void notFound(res);
    audit('user_password_reset', { ...actor(req), userId: id, username: out.user!.username, reason: 'platform_owner' });
    res.json({ ok: true });
  });

  r.post('/users/:id/reset-mfa', async (req, res) => {
    const id = String(req.params.id);
    const out = await store.mutate(id, (u) => ({
      patch: {
        totpSecretEnc: null, totpPendingEnc: null, totpEnabled: false, totpLastStep: 0, recoveryCodes: [],
        sessionVersion: u.sessionVersion + 1, failedLogins: 0, failedWindowStart: null, lockedUntil: null,
      },
    }));
    mw.invalidate(id);
    if (!out.ok) return void notFound(res);
    audit('user_mfa_reset', { ...actor(req), userId: id, username: out.user!.username, reason: 'platform_owner' });
    res.json({ ok: true });
  });

  return r;
}
