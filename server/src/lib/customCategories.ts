import { randomBytes } from 'node:crypto';
import { CATEGORIES, CUSTOM_CATEGORY_CAP, REQUIRED_KEYS, labelKey, type BuiltinOverrides, type CustomKind } from './categories';
import type { CategoryDoc } from './db';
import type { EnvRepo } from './envRepo';
import { OVERRIDES_DOC, loadCategories } from './categoryLoader';
import { commitOps, type WriteOp } from './sync';

const BATCH = 500;

export const newCategoryKey = (): string => `c_${randomBytes(9).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '')}`;

export type CategoryError = 'duplicate' | 'cap' | 'kind_in_use' | 'not_found' | 'builtin' | 'bad_target' | 'required';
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

const defaultLabel = (key: string) => CATEGORIES.find((c) => c.key === key)?.label;

async function saveOverrides(repo: EnvRepo, overrides: BuiltinOverrides): Promise<void> {
  await repo.settings.set(OVERRIDES_DOC, { overrides, updatedAt: new Date().toISOString() });
}

export async function updateCategory(repo: EnvRepo, key: string, patch: { label?: string; kind?: CustomKind }): Promise<{ key: string; label: string; kind: CustomKind | 'transfer'; custom: boolean; required: boolean }> {
  return withEnvLock(repo.envId, async () => {
    const cats = await loadCategories(repo);
    const cur = cats.get(key);
    if (!cur) throw new CategoryRuleError('not_found', 'Category not found');
    if (patch.label !== undefined && cats.labelTaken(patch.label, key)) throw new CategoryRuleError('duplicate', 'A category with that name already exists');
    if (!cur.custom) {
      // Built-in: only the name can change (for this environment).
      if (patch.kind !== undefined && patch.kind !== cur.kind) throw new CategoryRuleError('builtin', 'The type of a built-in category cannot change');
      if (patch.label !== undefined) {
        const overrides: BuiltinOverrides = { ...cats.overrides, [key]: { ...cats.overrides[key] } };
        if (patch.label === defaultLabel(key)) delete overrides[key].label; else overrides[key].label = patch.label;
        if (!Object.keys(overrides[key]).length) delete overrides[key];
        await saveOverrides(repo, overrides);
      }
      return { key, label: patch.label ?? cur.label, kind: cur.kind as CustomKind | 'transfer', custom: false, required: cur.required };
    }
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
    const d = (await repo.categories.get(key))!;
    return { key, label: d.label, kind: d.kind, custom: true, required: false };
  });
}

/**
 * Bring a deleted built-in back (default name, same key). Transactions that were moved when it was deleted stay where they
 * are. Fails with 409 when its default name is now used by another visible category.
 */
export async function restoreBuiltin(repo: EnvRepo, key: string): Promise<{ key: string; label: string }> {
  return withEnvLock(repo.envId, async () => {
    const cats = await loadCategories(repo);
    const def = CATEGORIES.find((c) => c.key === key);
    if (!def) throw new CategoryRuleError('not_found', 'Category not found');
    if (!cats.overrides[key]?.deleted) throw new CategoryRuleError('bad_target', 'That category is not deleted');
    if (cats.labelTaken(def.label)) throw new CategoryRuleError('duplicate', `Another category is already named ${def.label}. Rename it first.`);
    const overrides = { ...cats.overrides };
    delete overrides[key];
    await saveOverrides(repo, overrides);
    return { key, label: def.label };
  });
}

/** Undelete every built-in and reset every built-in name. Returns what came back and what could not (default name taken). */
export async function restoreDefaults(repo: EnvRepo): Promise<{ restored: string[]; skipped: string[] }> {
  return withEnvLock(repo.envId, async () => {
    const cats = await loadCategories(repo);
    const custom = cats.customList.map((c) => labelKey(c.label));
    const restored: string[] = [];
    const skipped: string[] = [];
    const overrides: BuiltinOverrides = {};
    for (const c of CATEGORIES) {
      const o = cats.overrides[c.key];
      if (!o) continue;
      if (o.deleted && custom.includes(labelKey(c.label))) { overrides[c.key] = o; skipped.push(c.label); continue; }
      if (o.deleted) restored.push(c.label);
    }
    // A custom name can also collide with a reset built-in name; the custom category wins and that built-in keeps its current name.
    for (const c of CATEGORIES) {
      const o = cats.overrides[c.key];
      if (o?.label && !o.deleted && custom.includes(labelKey(c.label))) overrides[c.key] = { label: o.label };
    }
    await saveOverrides(repo, overrides);
    return { restored, skipped };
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
    if (!cur) throw new CategoryRuleError('not_found', 'Category not found');
    if (REQUIRED_KEYS.has(key)) throw new CategoryRuleError('required', `${cur.label} is required and can only be renamed`);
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

    if (cur.custom) {
      await repo.categories.delete(key);
      // A deleted built-in that pointed at this category now follows it to its new home.
      const ov = cats.overrides;
      if (Object.values(ov).some((o) => o.reassignTo === key)) {
        await saveOverrides(repo, Object.fromEntries(Object.entries(ov).map(([k, o]) => [k, o.reassignTo === key ? { ...o, reassignTo: to } : o])));
      }
    } else {
      // Built-in: hide it for this environment and remember where Plaid's automatic mapping should land instead.
      await saveOverrides(repo, { ...cats.overrides, [key]: { deleted: true, reassignTo: to } });
    }
    return { moved };
  });
}
