import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { audit } from '../lib/audit';
import { CUSTOM_LABEL_MAX, type CategoryEntry } from '../lib/categories';
import { CategoryRuleError, categoryUsage, createCategory, deleteCategory, restoreBuiltin, restoreDefaults, updateCategory } from '../lib/customCategories';
import { categoriesFor, parseBody } from './util';

const label = z.string().trim().min(1).max(CUSTOM_LABEL_MAX).refine((s) => !/[\u0000-\u001f\u007f]/.test(s));
const kind = z.enum(['spend', 'income']);

type Out = Pick<CategoryEntry, 'key' | 'label' | 'kind' | 'custom' | 'required'> & { deleted?: true };
const out = (c: Out) => ({ key: c.key, label: c.label, kind: c.kind, custom: c.custom, required: c.required, ...(c.deleted ? { deleted: true as const } : {}) });

const STATUS: Record<CategoryRuleError['code'], number> = { duplicate: 409, cap: 409, kind_in_use: 409, not_found: 404, builtin: 400, bad_target: 400, required: 400 };

function fail(e: unknown, res: Response): boolean {
  if (e instanceof CategoryRuleError) { res.status(STATUS[e.code]).json({ error: e.message, code: e.code }); return true; }
  return false;
}

const who = (req: Request) => ({ userId: req.user!.id, username: req.user!.username, ip: req.ip ?? null, envId: req.repo!.envId });

/** Per-environment custom categories. Any member of the environment may create, rename or delete. */
export function categoriesRouter(): Router {
  const r = Router();

  r.get('/categories', async (req, res) => {
    const cats = await categoriesFor(req);
    // ?includeDeleted=1 appends the built-ins this environment deleted (default labels), flagged `deleted`, for the restore list.
    res.json([...cats.all.map(out), ...(req.query.includeDeleted ? cats.deleted.map((c) => out({ ...c, deleted: true })) : [])]);
  });

  r.get('/categories/:key/usage', async (req, res) => {
    const key = String(req.params.key);
    const c = (await categoriesFor(req)).get(key);
    if (!c) return void res.status(404).json({ error: 'Category not found' });
    res.json(await categoryUsage(req.repo!, key));
  });

  r.post('/categories/restore-defaults', async (req, res) => {
    try {
      const result = await restoreDefaults(req.repo!);
      audit('builtin_categories_restored', { ...who(req), changes: [`restored:${result.restored.length}`, `skipped:${result.skipped.length}`] });
      res.json({ ok: true, ...result });
    } catch (e) { if (!fail(e, res)) throw e; }
  });

  r.post('/categories/:key/restore', async (req, res) => {
    const key = String(req.params.key);
    try {
      const doc = await restoreBuiltin(req.repo!, key);
      audit('builtin_category_restored', { ...who(req), changes: [`key:${key}`, `label:${doc.label}`] });
      res.json({ ok: true, ...doc });
    } catch (e) { if (!fail(e, res)) throw e; }
  });

  r.post('/categories', async (req, res) => {
    const body = parseBody(z.object({ label, kind }).strict(), req, res);
    if (!body) return;
    try {
      const doc = await createCategory(req.repo!, body, req.user!.id);
      audit('category_created', { ...who(req), changes: [`key:${doc.key}`, `label:${doc.label}`, `kind:${doc.kind}`] });
      res.status(201).json(out({ key: doc.key, label: doc.label, kind: doc.kind, custom: true, required: false }));
    } catch (e) { if (!fail(e, res)) throw e; }
  });

  r.patch('/categories/:key', async (req, res) => {
    const body = parseBody(z.object({ label: label.optional(), kind: kind.optional() }).strict().refine((b) => b.label !== undefined || b.kind !== undefined), req, res);
    if (!body) return;
    const key = String(req.params.key);
    try {
      const before = (await categoriesFor(req)).get(key);
      const doc = await updateCategory(req.repo!, key, body);
      audit(doc.custom ? 'category_renamed' : 'builtin_category_renamed', { ...who(req), changes: [`key:${key}`, `from:${before?.label}`, `to:${doc.label}`, ...(body.kind ? [`kind:${doc.kind}`] : [])] });
      res.json(out(doc));
    } catch (e) { if (!fail(e, res)) throw e; }
  });

  r.delete('/categories/:key', async (req, res) => {
    const q = z.object({ reassignTo: z.string().min(1).max(64).optional() }).safeParse({ reassignTo: typeof req.query.reassignTo === 'string' ? req.query.reassignTo : undefined });
    if (!q.success) return void res.status(400).json({ error: 'Invalid request' });
    const key = String(req.params.key);
    try {
      const before = (await categoriesFor(req)).get(key);
      const { moved } = await deleteCategory(req.repo!, key, q.data.reassignTo);
      audit(before?.custom ? 'category_deleted' : 'builtin_category_deleted', { ...who(req), changes: [`key:${key}`, `label:${before?.label}`, `reassignTo:${q.data.reassignTo ?? 'default'}`, `moved:${moved}`] });
      res.json({ ok: true, moved });
    } catch (e) { if (!fail(e, res)) throw e; }
  });

  return r;
}
