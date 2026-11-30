import type { Request, Response } from 'express';
import type { ZodType } from 'zod';
import type { AccountDoc } from '../lib/db';
import type { CategorySet } from '../lib/categories';
import { loadCategories } from '../lib/categoryLoader';
import type { EnvRepo } from '../lib/envRepo';

/** Parse a request body with zod; on failure respond 400 and return undefined. */
export function parseBody<T>(schema: ZodType<T>, req: Request, res: Response): T | undefined {
  const r = schema.safeParse(req.body ?? {});
  if (!r.success) {
    res.status(400).json({ error: 'Invalid request' });
    return undefined;
  }
  return r.data;
}

export async function loadAccounts(repo: EnvRepo): Promise<(AccountDoc & { id: string })[]> {
  return repo.accounts.list();
}

export const round2 = (n: number) => Math.round(n * 100) / 100;

const catCache = new WeakMap<Request, Promise<CategorySet>>();
/** The environment's categories (built-ins + custom), loaded once per request. */
export function categoriesFor(req: Request): Promise<CategorySet> {
  let p = catCache.get(req);
  if (!p) { p = loadCategories(req.repo!); catCache.set(req, p); }
  return p;
}
