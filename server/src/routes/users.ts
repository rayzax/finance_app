import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { audit } from '../lib/audit';
import { hashPassword, type AuthMiddleware } from '../lib/auth';
import type { EnvironmentStore } from '../lib/environments';
import { addMemberToEnv } from '../lib/members';
import { checkPasswordPolicy, policyErrorBody } from '../lib/passwordPolicy';
import {
  activeAdminsOf, deriveInitials, normalizeUsername, toPublicUser, USERNAME_RE,
  type Role, type StoredUser, type UserDoc, type UserStore,
} from '../lib/users';
import { parseBody } from './util';

export interface UsersRouterDeps {
  store: UserStore;
  envStore: EnvironmentStore;
  mw: AuthMiddleware;
  now: () => number;
  bcryptCost?: number;
}

const tempPassword = z.string().min(1).max(1024);
const createSchema = z.object({
  username: z.string().transform(normalizeUsername).pipe(z.string().regex(USERNAME_RE)),
  displayName: z.string().trim().min(1).max(60),
  role: z.enum(['admin', 'member']),
  temporaryPassword: tempPassword.optional(),
}).strict();
const patchSchema = z.object({
  displayName: z.string().trim().min(1).max(60).optional(),
  role: z.enum(['admin', 'member']).optional(),
}).strict();
export const resetPwSchema = z.object({ temporaryPassword: tempPassword }).strict();

export const GUARD_MESSAGES: Record<string, string> = {
  self: 'You cannot do that to your own account',
  last_admin: 'This environment needs at least one active admin',
  other_envs: 'This person belongs to more than one environment. Ask the platform owner to do this.',
  other_envs_name: 'This person belongs to more than one environment, so only they can change their name.',
};

/**
 * Pure guard shared by PATCH and DELETE, per environment.
 * - An admin may not remove or demote themselves.
 * - The last active admin of the environment may not be removed or demoted.
 */
export function adminGuard(
  actorId: string, target: StoredUser, envId: string, all: StoredUser[],
  change: { remove?: boolean; demote?: boolean },
): 'self' | 'last_admin' | null {
  const isAdmin = target.memberships[envId] === 'admin';
  const losesAdmin = Boolean(change.remove || (change.demote && isAdmin));
  if (!losesAdmin) return null;
  if (target.id === actorId) return 'self';
  const admins = activeAdminsOf(all, envId);
  if (isAdmin && !target.disabled && admins.length <= 1 && admins.includes(target.id)) return 'last_admin';
  return null;
}

const without = <T extends object>(o: T, key: string): T => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key)) as T;
const inEnv = (u: StoredUser, envId: string) => Boolean(u.memberships[envId]);

/**
 * People of the ACTIVE environment, for its admins (mounted behind requireEnv + requireEnvAdmin). Nothing here can
 * reach a user outside the environment: every target must hold a membership in it, otherwise 404.
 *
 * Trade-off for password / MFA reset: a person who belongs to several environments has ONE set of credentials, so
 * an admin of one household resetting them would affect the others. We take the restrictive option: for anyone in
 * more than one environment only the platform owner may reset (routes/platform.ts); an env admin gets 403.
 */
export function usersRouter(deps: UsersRouterDeps): Router {
  const { store, envStore, mw, now } = deps;
  const r = Router();
  const envOf = (req: Request) => req.envId!;
  const actor = (req: Request) => ({ actorId: req.user!.id, actorUsername: req.user!.username, ip: req.ip ?? null, envId: envOf(req) });
  const notFound = (res: Response) => res.status(404).json({ error: 'Not found' });
  const reject = (res: Response, reason: string) => {
    if (reason === 'not_found' || reason === 'not_member') return notFound(res);
    const msg = GUARD_MESSAGES[reason];
    if (msg) return res.status(reason === 'other_envs' || reason === 'other_envs_name' ? 403 : 400).json({ error: msg });
    return res.status(409).json({ error: 'Conflict, try again' });
  };

  r.get('/', async (req, res) => {
    const envId = envOf(req);
    const members = (await store.list()).filter((u) => inEnv(u, envId));
    res.json({ users: members.map((u) => toPublicUser(u, envId)) });
  });

  r.post('/', async (req, res) => {
    const body = parseBody(createSchema, req, res);
    if (!body) return;
    const envId = envOf(req);
    const out = await addMemberToEnv({ store, now, bcryptCost: deps.bcryptCost }, {
      envId, username: body.username, displayName: body.displayName, role: body.role,
      temporaryPassword: body.temporaryPassword, createdBy: req.user!.id,
    });
    if (!out.ok) return void res.status(out.status).json(out.body);
    const env = await envStore.get(envId);
    if (out.created) audit('user_created', { ...actor(req), userId: out.user.id, username: out.user.username, envName: env?.name, changes: [`role:${body.role}`] });
    audit('membership_added', { ...actor(req), userId: out.user.id, username: out.user.username, envName: env?.name, changes: [`role:${body.role}`, out.created ? 'new_account' : 'existing_account'] });
    res.status(201).json({ ...toPublicUser(out.user, envId), existing: !out.created });
  });

  r.patch('/:id', async (req, res) => {
    const body = parseBody(patchSchema, req, res);
    if (!body) return;
    const envId = envOf(req);
    const id = String(req.params.id);
    const out = await store.mutate(id, (u, all) => {
      if (!inEnv(u, envId)) return { abort: 'not_member' };
      const guard = adminGuard(req.user!.id, u, envId, all, { demote: body.role === 'member' });
      if (guard) return { abort: guard };
      const patch: Partial<UserDoc> = {};
      if (body.displayName !== undefined) {
        // The name is global (it shows in every environment the person is in), so only a single-household person is editable here.
        if (Object.keys(u.memberships).length > 1 && u.id !== req.user!.id) return { abort: 'other_envs_name' };
        patch.displayName = body.displayName;
        patch.initials = deriveInitials(body.displayName);
      }
      if (body.role !== undefined) patch.memberships = { ...u.memberships, [envId]: body.role as Role };
      return { patch };
    });
    mw.invalidate(id);
    if (!out.ok) return void reject(res, out.reason);
    const env = await envStore.get(envId);
    audit('user_updated', { ...actor(req), userId: id, username: out.user!.username, envName: env?.name, changes: Object.keys(body) });
    if (body.role !== undefined) audit('membership_role_changed', { ...actor(req), userId: id, username: out.user!.username, envName: env?.name, changes: [`role:${body.role}`] });
    res.json(toPublicUser(out.user!, envId));
  });

  r.post('/:id/reset-password', async (req, res) => {
    const body = parseBody(resetPwSchema, req, res);
    if (!body) return;
    const envId = envOf(req);
    const id = String(req.params.id);
    const target = await store.getById(id);
    if (!target || !inEnv(target, envId)) return void notFound(res);
    const verdict = checkPasswordPolicy(body.temporaryPassword, { username: target.username, displayName: target.displayName });
    if (!verdict.ok) return void res.status(400).json(policyErrorBody(verdict));
    const passwordHash = await hashPassword(body.temporaryPassword, deps.bcryptCost);
    const out = await store.mutate(id, (u) => {
      if (!inEnv(u, envId)) return { abort: 'not_member' };
      if (Object.keys(u.memberships).length > 1) return { abort: 'other_envs' };
      return {
        patch: {
          passwordHash, mustChangePassword: true, sessionVersion: u.sessionVersion + 1,
          failedLogins: 0, failedWindowStart: null, lockedUntil: null,
        },
      };
    });
    mw.invalidate(id);
    if (!out.ok) return void reject(res, out.reason);
    audit('user_password_reset', { ...actor(req), userId: id, username: out.user!.username });
    res.json({ ok: true });
  });

  r.post('/:id/reset-mfa', async (req, res) => {
    const envId = envOf(req);
    const id = String(req.params.id);
    const out = await store.mutate(id, (u) => {
      if (!inEnv(u, envId)) return { abort: 'not_member' };
      if (Object.keys(u.memberships).length > 1) return { abort: 'other_envs' };
      return {
        patch: {
          totpSecretEnc: null, totpPendingEnc: null, totpEnabled: false, totpLastStep: 0, recoveryCodes: [],
          sessionVersion: u.sessionVersion + 1, failedLogins: 0, failedWindowStart: null, lockedUntil: null,
        },
      };
    });
    mw.invalidate(id);
    if (!out.ok) return void reject(res, out.reason);
    audit('user_mfa_reset', { ...actor(req), userId: id, username: out.user!.username });
    res.json({ ok: true });
  });

  /** Remove the person from THIS environment. The account itself (and any other membership) stays; only the platform owner disables accounts. */
  r.delete('/:id', async (req, res) => {
    const envId = envOf(req);
    const id = String(req.params.id);
    let username = '';
    const out = await store.mutate(id, (u, all) => {
      if (!inEnv(u, envId)) return { abort: 'not_member' };
      const guard = adminGuard(req.user!.id, u, envId, all, { remove: true });
      if (guard) return { abort: guard };
      username = u.username;
      return {
        patch: {
          memberships: without(u.memberships, envId),
          lastEnvId: u.lastEnvId === envId ? null : u.lastEnvId,
          // No sessionVersion bump: they may still belong elsewhere. The session resolves its environment from the
          // memberships on every request, so access to this one ends within the user cache TTL (30 s).
        },
      };
    });
    mw.invalidate(id);
    if (!out.ok) return void reject(res, out.reason);
    const env = await envStore.get(envId);
    audit('membership_removed', { ...actor(req), userId: id, username, envName: env?.name });
    res.json({ ok: true });
  });

  return r;
}
