import { Router } from 'express';
import { z } from 'zod';
import { audit } from '../lib/audit';
import { COOKIE_NAME, setSessionCookie, verifySessionToken, type AuthMiddleware } from '../lib/auth';
import { ENV_NAME_MAX, envPlaidInfo, type EnvironmentStore } from '../lib/environments';
import type { UserStore } from '../lib/users';
import { parseBody } from './util';

export interface EnvironmentsRouterDeps { store: UserStore; envStore: EnvironmentStore; mw: AuthMiddleware }

/** Mounted behind requireSession; works for users with no active environment. */
export function environmentsRouter(deps: EnvironmentsRouterDeps): Router {
  const { store, envStore, mw } = deps;
  const r = Router();

  const mine = async (userId: string) => {
    const u = (await store.getById(userId))!;
    const out = [];
    for (const [id, role] of Object.entries(u.memberships)) {
      const e = await envStore.get(id);
      if (e) out.push({ id, name: e.name, role, ...envPlaidInfo(e) });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  };

  r.get('/', async (req, res) => {
    res.json({ current: req.envId ?? null, environments: await mine(req.user!.id) });
  });

  r.post('/switch', async (req, res) => {
    const body = parseBody(z.object({ envId: z.string().min(1).max(128) }).strict(), req, res);
    if (!body) return;
    const out = await store.mutate(req.user!.id, (u) => {
      if (!u.memberships[body.envId]) return { abort: 'not_member' };
      return { patch: { lastEnvId: body.envId } };
    });
    mw.invalidate(req.user!.id);
    if (!out.ok) return void res.status(out.reason === 'not_member' ? 403 : 409).json({ error: out.reason === 'not_member' ? 'You are not a member of that environment' : 'Conflict, try again' });
    if (!out.user) return void res.status(409).json({ error: 'Conflict, try again' });
    // Re-issue the cookie for the new environment; same session version, so other devices stay signed in.
    const tok = verifySessionToken(req.cookies?.[COOKIE_NAME]);
    if (tok) setSessionCookie(res, out.user, body.envId);
    const env = await envStore.get(body.envId);
    audit('env_switched', { userId: out.user.id, username: out.user.username, ip: req.ip ?? null, envId: body.envId, envName: env?.name });
    res.json({ ok: true, current: body.envId, environments: await mine(req.user!.id) });
  });

  /** An admin of an environment can rename it (the platform owner uses /api/platform/environments/:id). */
  r.patch('/:id', async (req, res) => {
    const body = parseBody(z.object({ name: z.string().trim().min(1).max(ENV_NAME_MAX) }).strict(), req, res);
    if (!body) return;
    const id = String(req.params.id);
    const u = await store.getById(req.user!.id);
    if (!u || u.memberships[id] !== 'admin') return void res.status(404).json({ error: 'Not found' }); // not yours: indistinguishable from missing
    const before = await envStore.get(id);
    const env = before && (await envStore.update(id, { name: body.name }));
    if (!env) return void res.status(404).json({ error: 'Not found' });
    audit('env_renamed', { actorId: u.id, actorUsername: u.username, ip: req.ip ?? null, envId: id, envName: env.name, changes: [`from:${before!.name}`] });
    res.json({ id, name: env.name });
  });

  return r;
}
