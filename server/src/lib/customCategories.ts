import { randomBytes } from 'node:crypto';
import { CUSTOM_CATEGORY_CAP, CUSTOM_LABEL_MAX, type CustomKind } from './categories';
import type { CategoryDoc } from './db';
import type { EnvRepo } from './envRepo';
import { loadCategories } from './categoryLoader';
import { commitOps, type WriteOp } from './sync';

const BATCH = 500;

export const newCategoryKey = (): string => `c_${randomBytes(9).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '')}`;

export type CategoryError = 'duplicate' | 'cap' | 'kind_in_use' | 'not_found' | 'builtin' | 'bad_target';
export class CategoryRuleError extends Error {
  constructor(readonly code: CategoryError, message: string) { super(message); }
}

// One writer per environment at a time inside this process, so two quick requests cannot both pass the duplicate / cap check.
const locks = new Map<string, Promise<unknown>>();
export function withEnvLock<T>(envId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(envId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  locks.set(envId, next);
  const clear = () => { if (locks.get(envId) === next) locks.delete(envId); };
  next.then(clear, clear);
  return next;
}

export async function createCategory(repo: EnvRepo, input: { label: string; kind: CustomKind }, userId: string): Promise<CategoryDoc & { id: string }> {
  return withEnvLock(repo.envId, async () => {
    const cats = await loadCategories(repo);
    if (cats.customList.length >= CUSTOM_CATEGORY_CAP) throw new CategoryRuleError('cap', `You can have at most ${CUSTOM_CATEGORY_CAP} custom categories`);
    if (cats.labelTaken(input.label)) throw new CategoryRuleError('duplicate', 'A category with that name already exists');
    const key = newCategoryKey();
    const doc: Omit<CategoryDoc, 'envId'> = { key, label: input.label, kind: input.kind, createdAt: new Date().toISOString(), createdBy: userId };
    await repo.categories.set(key, doc);
    return { ...doc, envId: repo.envId, id: key };
  });
}

export interface CategoryUsage { transactions: number; rules: number; budget: boolean; recurring: number }

export async function categoryUsage(repo: EnvRepo, key: string): Promise<CategoryUsage> {
  const [txs, rules, settings, costs] = await Promise.all([
    repo.transactions.query().where('category', '==', key).get(),
    repo.merchantRules.list(),
    repo.settings.get('budgets'),
    repo.recurringCosts.list(),
  ]);
  return {
    transactions: txs.size,
    rules: rules.filter((r) => r.category === key).length,
    budget: key in (settings?.limits ?? {}),
    recurring: costs.filter((c) => c.category === key).length,
  };
}

export async function updateCategory(repo: EnvRepo, key: string, patch: { label?: string; kind?: CustomKind }): Promise<CategoryDoc & { id: string }> {
  return withEnvLock(repo.envId, async () => {
    const cats = await loadCategories(repo);
    const cur = cats.get(key);
    if (!cur?.custom) throw new CategoryRuleError(cur ? 'builtin' : 'not_found', cur ? 'Built-in categories cannot be changed' : 'Category not found');
    if (patch.label !== undefined && cats.labelTaken(patch.label, key)) throw new CategoryRuleError('duplicate', 'A category with that name already exists');
    if (patch.kind !== undefined && patch.kind !== cur.kind) {
      const u = await categoryUsage(repo, key);
      // Once transactions use it the kind is fixed; budget limits and recurring costs only exist for spending.
      if (u.transactions > 0 || (patch.kind === 'income' && (u.budget || u.recurring > 0))) {
        throw new CategoryRuleError('kind_in_use', 'The type can’t change while the category is in use');
      }
    }
    const merged: Partial<Omit<CategoryDoc, 'envId'>> = {};
    if (patch.label !== undefined) merged.label = patch.label;
    if (patch.kind !== undefined) merged.kind = patch.kind;
    if (Object.keys(merged).length) await repo.categories.merge(key, merged);
    return (await repo.categories.get(key))!;
  });
}

/** Page through a query that stops matching once its documents are rewritten, applying `mk` to each batch (<= 500 writes). */
async function drain(q: FirebaseFirestore.Query, mk: (docs: FirebaseFirestore.QueryDocumentSnapshot[]) => WriteOp[]): Promise<number> {
  let n = 0;
  for (;;) {
    const snap = await q.limit(BATCH).get();
    if (snap.empty) return n;
    await commitOps(mk(snap.docs), BATCH);
    n += snap.size;
  }
}

/**
 * Move everything that uses `key` to `to`, then remove the category. Idempotent: if it fails halfway the category still
 * exists and the same call can be repeated. Returns how many transactions moved.
 */
export async function deleteCategory(repo: EnvRepo, key: string, reassignTo: string | undefined): Promise<{ moved: number }> {
  return withEnvLock(repo.envId, async () => {
    const cats = await loadCategories(repo);
    const cur = cats.get(key);
    if (!cur?.custom) throw new CategoryRuleError(cur ? 'builtin' : 'not_found', cur ? 'Built-in categories cannot be deleted' : 'Category not found');
    const to = reassignTo ?? (cur.kind === 'income' ? 'income' : 'other');
    const target = cats.get(to);
    if (!target || to === key) throw new CategoryRuleError('bad_target', 'Choose another category to move transactions to');
    // Budget limits and recurring costs are spending-only, so a spending category moves to a spending one; income stays income.
    if (target.kind !== cur.kind) throw new CategoryRuleError('bad_target', cur.kind === 'spend' ? 'Choose a spending category' : 'Choose an income category');
    const now = new Date().toISOString();
    const toKind = cats.kind(to);

    const moved = await drain(repo.transactions.query().where('category', '==', key), (docs) => docs.map((d) => ({
      type: 'set' as const, ref: d.ref, merge: true,
      data: { category: to, kind: toKind, updatedAt: now, ...(d.data().userCategory === key ? { userCategory: to } : {}) },
    })));

    const ruleOps: WriteOp[] = (await repo.merchantRules.list()).filter((r) => r.category === key)
      .map((r) => ({ type: 'set', ref: repo.merchantRules.ref(r.id), data: { category: to, updatedAt: now }, merge: true }));
    await commitOps(ruleOps, BATCH);

    const costOps: WriteOp[] = (await repo.recurringCosts.list()).filter((c) => c.category === key)
      .map((c) => ({ type: 'set', ref: repo.recurringCosts.ref(c.id), data: { category: to, updatedAt: now }, merge: true }));
    await commitOps(costOps, BATCH);

    const budgets = await repo.settings.get('budgets');
    if (budgets?.limits && key in budgets.limits) {
      const limits = { ...budgets.limits };
      const lim = limits[key];
      delete limits[key];
      // The moved limit is added to the target's, so the household's total budget is unchanged.
      if (lim > 0) limits[to] = Math.round(((limits[to] ?? 0) + lim) * 100) / 100;
      await repo.settings.set('budgets', { limits, updatedAt: now });
    }

    await repo.categories.delete(key);
    return { moved };
  });
}
