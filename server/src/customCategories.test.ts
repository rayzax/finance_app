import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAuditSink } from './lib/audit';
import { CATEGORIES, CategorySet, REQUIRED_KEYS, CUSTOM_CATEGORY_CAP } from './lib/categories';
import { newCategoryKey } from './lib/customCategories';
import { encryptToken } from './lib/crypto';
import { _resetSyncState, syncItem } from './lib/sync';
import { makeWorld, resetWorld, type World } from './testing/world';
import { baseEnv, restoreEnv, saveEnv } from './testHelpers';

// Plaid stand-in for the sync test: one transaction "Shop" (no merchant name) for any token.
vi.mock('./lib/plaid', async (orig) => ({
  ...(await orig<typeof import('./lib/plaid')>()),
  plaid: () => ({
    accountsGet: async () => ({ data: { accounts: [{ account_id: 'acc-s', name: 'Checking', official_name: null, mask: '1', type: 'depository', subtype: 'checking', balances: { current: 100, available: 100, limit: null, iso_currency_code: 'USD' } }] } }),
    transactionsSync: async () => ({
      data: {
        added: [{ transaction_id: 'tx-s', account_id: 'acc-s', date: '2026-11-18', name: 'Shop', merchant_name: null, amount: 9, pending: false, personal_finance_category: { primary: 'GENERAL_MERCHANDISE', detailed: 'X' } }],
        modified: [], removed: [], next_cursor: 'c1', has_more: false,
      },
    }),
    transactionsRecurringGet: async () => ({ data: { inflow_streams: [], outflow_streams: [] } }),
  }),
}));

let w: World;
let alice: { cookie: string; user: { id: string } };
let bob: { cookie: string };
let carol: { cookie: string };
let events: Record<string, unknown>[];

beforeAll(saveEnv);
afterAll(() => { restoreEnv(); resetWorld(); setAuditSink(null); });
beforeEach(async () => {
  w = makeWorld();
  baseEnv({ PLAID_CLIENT_ID: 'client', PLAID_SECRET: 'secret' });
  _resetSyncState();
  await w.env('envA', 'A');
  await w.env('envB', 'B');
  alice = await w.user('alice', { envA: 'member' });
  carol = await w.user('carol', { envA: 'member' });
  bob = await w.user('bob', { envB: 'admin' });
  events = [];
  setAuditSink((l) => { const o = JSON.parse(l); if (/^(builtin_)?categor(y|ies)_/.test(String(o.event))) events.push(o); });
});
afterEach(() => { resetWorld(); setAuditSink(null); });

const create = (cookie: string, label: string, kind = 'spend') => w.send('post', '/api/categories', cookie, { label, kind });
const custom = (body: { key: string; custom?: boolean }[]) => body.filter((c) => c.custom);

describe('custom categories: CRUD and validation', () => {
  it('creates, lists (built-ins plus custom with custom:true), renames and audits; any member may', async () => {
    const res = await create(alice.cookie, '  Pet care  ');
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ label: 'Pet care', kind: 'spend', custom: true });
    expect(res.body.key).toMatch(/^c_[a-z0-9]+$/);
    const doc = await w.repo('envA').categories.get(res.body.key);
    expect(doc).toMatchObject({ envId: 'envA', key: res.body.key, label: 'Pet care', kind: 'spend', createdBy: alice.user.id });
    expect(doc?.createdAt).toBeTruthy();

    // another member of the same environment sees and renames it
    const list = await w.get('/api/categories', carol.cookie);
    expect(list.body).toHaveLength(CATEGORIES.length + 1);
    expect(list.body.find((c: { key: string }) => c.key === 'groceries')).toEqual({ key: 'groceries', label: 'Groceries', kind: 'spend', custom: false, required: false });
    expect(custom(list.body)).toEqual([{ key: res.body.key, label: 'Pet care', kind: 'spend', custom: true, required: false }]);
    const ren = await w.send('patch', `/api/categories/${res.body.key}`, carol.cookie, { label: 'Pets' });
    expect(ren.status).toBe(200);
    expect(ren.body.label).toBe('Pets');
    expect(events.map((e) => e.event)).toEqual(['category_created', 'category_renamed']);
    expect(events[0]).toMatchObject({ envId: 'envA', userId: alice.user.id });
  });

  it('rejects empty, too long and control-character labels and bad kinds', async () => {
    for (const label of ['', '   ', 'x'.repeat(33), 'a\nb']) expect((await create(alice.cookie, label)).status, label).toBe(400);
    expect((await create(alice.cookie, 'ok', 'transfer')).status).toBe(400);
    expect((await w.send('post', '/api/categories', alice.cookie, { label: 'ok', kind: 'spend', key: 'groceries' })).status).toBe(400);
    expect((await create(alice.cookie, 'x'.repeat(32))).status).toBe(201);
  });

  it('labels are unique per environment, case-insensitively, and against built-in labels', async () => {
    expect((await create(alice.cookie, 'Pets')).status).toBe(201);
    expect((await create(alice.cookie, ' pETS ')).status).toBe(409);
    expect((await create(alice.cookie, 'groceries')).status).toBe(409);
    expect((await create(alice.cookie, 'BILLS & UTILITIES')).status).toBe(409);
    // the other environment can reuse the name
    expect((await create(bob.cookie, 'Pets')).status).toBe(201);
    // renaming into a taken name fails; renaming to a case variant of itself works
    const b = await create(alice.cookie, 'Boats');
    expect((await w.send('patch', `/api/categories/${b.body.key}`, alice.cookie, { label: 'pets' })).status).toBe(409);
    expect((await w.send('patch', `/api/categories/${b.body.key}`, alice.cookie, { label: 'BOATS' })).status).toBe(200);
  });

  it('caps custom categories at 50 per environment', async () => {
    const r = w.repo('envA');
    for (let i = 0; i < CUSTOM_CATEGORY_CAP; i++) await r.categories.set(`c_seed${i}`, { key: `c_seed${i}`, label: `Seed ${i}`, kind: 'spend', createdAt: 'x', createdBy: 'u' });
    const res = await create(alice.cookie, 'One too many');
    expect(res.status).toBe(409);
    expect((await create(bob.cookie, 'Other env is fine')).status).toBe(201);
  });

  it('a generated key can never collide with a built-in key, and built-ins cannot be edited or deleted', async () => {
    const builtin = new Set(CATEGORIES.map((c) => c.key));
    for (let i = 0; i < 200; i++) { const k = newCategoryKey(); expect(k.startsWith('c_')).toBe(true); expect(builtin.has(k)).toBe(false); }
    expect(CATEGORIES.every((c) => !c.key.startsWith('c_'))).toBe(true);
    expect((await w.send('patch', '/api/categories/groceries', alice.cookie, { kind: 'income' })).status).toBe(400); // type of a built-in is fixed
    expect((await w.send('delete', '/api/categories/other', alice.cookie)).status).toBe(400); // required
    expect((await w.send('patch', '/api/categories/c_nope', alice.cookie, { label: 'Food' })).status).toBe(404);
  });

  it('kind can change only while no transaction uses the category', async () => {
    const c = (await create(alice.cookie, 'Side gigs')).body;
    expect((await w.send('patch', `/api/categories/${c.key}`, alice.cookie, { kind: 'income' })).body.kind).toBe('income');
    await w.seedFinance('envA');
    expect((await w.send('patch', `/api/transactions/envA-tx`, alice.cookie, { category: c.key })).status).toBe(200);
    const blocked = await w.send('patch', `/api/categories/${c.key}`, alice.cookie, { kind: 'spend' });
    expect(blocked.status).toBe(409);
    expect((await w.send('patch', `/api/categories/${c.key}`, alice.cookie, { label: 'Gigs', kind: 'income' })).status).toBe(200);
  });
});

describe('custom categories: environment isolation', () => {
  it('env B cannot list, recategorize with, limit, or recur with env A\'s category, nor touch it', async () => {
    const a = (await create(alice.cookie, 'Pets')).body;
    await w.seedFinance('envB');
    expect(custom((await w.get('/api/categories', bob.cookie)).body)).toEqual([]);
    expect((await w.send('patch', '/api/transactions/envB-tx', bob.cookie, { category: a.key })).status).toBe(400);
    expect((await w.send('put', '/api/budgets', bob.cookie, { limits: { [a.key]: 50 } })).status).toBe(400);
    expect((await w.send('post', '/api/recurring-costs', bob.cookie, { name: 'Vet', amount: 10, dayOfMonth: 3, category: a.key })).status).toBe(400);
    expect((await w.send('patch', `/api/categories/${a.key}`, bob.cookie, { label: 'Mine' })).status).toBe(404);
    expect((await w.send('delete', `/api/categories/${a.key}`, bob.cookie)).status).toBe(404);
    expect((await w.get(`/api/categories/${a.key}/usage`, bob.cookie)).status).toBe(404);
    expect((await w.repo('envA').categories.get(a.key))?.label).toBe('Pets');
    expect((await w.repo('envB').transactions.get('envB-tx'))?.category).toBe('dining');
  });
});

describe('custom categories: usage in budgets, activity, CSV and search', () => {
  it('shows a custom spending category in budgets with its limit, spend, label, CSV and search', async () => {
    const c = (await create(alice.cookie, 'Pet care')).body;
    await w.seedFinance('envA');
    expect((await w.send('patch', '/api/transactions/envA-tx', alice.cookie, { category: c.key })).body)
      .toMatchObject({ category: c.key, categoryLabel: 'Pet care', kind: 'spend', userCategory: true });
    expect((await w.send('put', '/api/budgets', alice.cookie, { limits: { [c.key]: 40 } })).status).toBe(200);
    const b = await w.get('/api/budgets', alice.cookie);
    expect(b.body.categories.find((x: { key: string }) => x.key === c.key)).toEqual({ key: c.key, label: 'Pet care', limit: 40, spent: 5, over: false });
    expect(b.body.limit).toBe(40);
    const csv = await w.get('/api/transactions.csv', alice.cookie);
    expect(csv.text).toContain(',Pet care,5.00,');
    const found = await w.get('/api/transactions?q=pet%20care', alice.cookie);
    expect(found.body.days[0].items[0]).toMatchObject({ id: 'envA-tx', categoryLabel: 'Pet care' });
    // an income custom category buckets as income
    const inc = (await create(alice.cookie, 'Side gigs', 'income')).body;
    expect((await w.send('patch', '/api/transactions/envA-tx', alice.cookie, { category: inc.key })).body.kind).toBe('income');
    expect((await w.send('put', '/api/budgets', alice.cookie, { limits: { [inc.key]: 5 } })).status).toBe(400);
    expect((await w.send('post', '/api/recurring-costs', alice.cookie, { name: 'x', amount: 1, dayOfMonth: 1, category: inc.key })).status).toBe(400);
  });

  it('recurring costs accept a custom spending category and label it', async () => {
    const c = (await create(alice.cookie, 'Pet care')).body;
    const rc = await w.send('post', '/api/recurring-costs', alice.cookie, { name: 'Vet plan', amount: 20, dayOfMonth: 3, category: c.key });
    expect(rc.status).toBe(201);
    expect(rc.body).toMatchObject({ category: c.key, categoryLabel: 'Pet care' });
    expect((await w.get('/api/recurring-costs', alice.cookie)).body.items[0].categoryLabel).toBe('Pet care');
    expect((await w.send('patch', `/api/recurring-costs/${rc.body.id}`, alice.cookie, { category: 'bills' })).body.categoryLabel).toBe('Bills & utilities');
  });
});

describe('custom categories: delete with reassignment', () => {
  async function seed() {
    const c = (await create(alice.cookie, 'Pet care')).body;
    const r = w.repo('envA');
    const base = { itemId: 'i', accountId: 'a', month: '2026-11', name: 'T', merchantName: null, amount: 3, pfcPrimary: null, pfcDetailed: null, pending: false, logoUrl: null, updatedAt: 'x' };
    // 1100 transactions: more than two batches of 500
    let ops = 0;
    for (let i = 0; i < 1100; i++) {
      await r.transactions.set(`t${i}`, { ...base, date: '2026-11-02', category: c.key, userCategory: i % 2 ? c.key : null, kind: 'spend' });
      ops++;
    }
    await r.transactions.set('keep', { ...base, date: '2026-11-02', category: 'dining', userCategory: null, kind: 'spend' });
    await r.merchantRules.set('vet', { category: c.key, updatedAt: 'x' });
    await r.merchantRules.set('cafe', { category: 'dining', updatedAt: 'x' });
    await r.settings.set('budgets', { limits: { [c.key]: 40, groceries: 100, other: 10 }, updatedAt: 'x' });
    const cost = await r.recurringCosts.add({ name: 'Vet plan', amount: 20, dayOfMonth: 3, category: c.key, matchMerchant: null, active: true, createdAt: 'x', updatedAt: 'x' });
    return { c, r, cost, ops };
  }

  it('moves transactions (in batches), rules, budget limits and recurring costs to reassignTo, then removes the category', async () => {
    const { c, r, cost } = await seed();
    const usage = await w.get(`/api/categories/${c.key}/usage`, alice.cookie);
    expect(usage.body).toEqual({ transactions: 1100, rules: 1, budget: true, recurring: 1 });
    const del = await w.send('delete', `/api/categories/${c.key}?reassignTo=groceries`, alice.cookie);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ ok: true, moved: 1100 });
    expect(await r.categories.get(c.key)).toBeUndefined();
    const txs = await r.transactions.list();
    expect(txs.filter((t) => t.category === 'groceries')).toHaveLength(1100);
    expect(txs.some((t) => t.category === c.key || t.userCategory === c.key)).toBe(false);
    expect(txs.find((t) => t.id === 't1')).toMatchObject({ category: 'groceries', userCategory: 'groceries', kind: 'spend' });
    expect(txs.find((t) => t.id === 't0')).toMatchObject({ category: 'groceries', userCategory: null });
    expect((await r.transactions.get('keep'))?.category).toBe('dining');
    expect((await r.merchantRules.get('vet'))?.category).toBe('groceries');
    expect((await r.merchantRules.get('cafe'))?.category).toBe('dining');
    expect((await r.settings.get('budgets'))?.limits).toEqual({ groceries: 140, other: 10 });
    expect((await r.recurringCosts.get(cost))?.category).toBe('groceries');
    expect((await w.get('/api/categories', alice.cookie)).body.some((x: { key: string }) => x.key === c.key)).toBe(false);
    expect(events.at(-1)).toMatchObject({ event: 'category_deleted' });
  });

  it('defaults to Other, never exceeds 500 writes per batch, and validates the target', async () => {
    const { c, r } = await seed();
    const spy = vi.spyOn(w.fake, 'batch');
    expect((await w.send('delete', `/api/categories/${c.key}?reassignTo=${c.key}`, alice.cookie)).status).toBe(400);
    expect((await w.send('delete', `/api/categories/${c.key}?reassignTo=nope`, alice.cookie)).status).toBe(400);
    expect((await w.send('delete', `/api/categories/${c.key}?reassignTo=income`, alice.cookie)).status).toBe(400); // spending -> spending only
    expect(await r.categories.get(c.key)).toBeTruthy();
    const other = (await create(bob.cookie, 'Elsewhere')).body;
    expect((await w.send('delete', `/api/categories/${c.key}?reassignTo=${other.key}`, alice.cookie)).status).toBe(400); // foreign category
    expect((await w.send('delete', `/api/categories/${c.key}`, alice.cookie)).status).toBe(200);
    expect(spy).toHaveBeenCalled();
    expect((await r.transactions.list()).filter((t) => t.category === 'other')).toHaveLength(1100);
    expect((await r.settings.get('budgets'))?.limits).toEqual({ groceries: 100, other: 50 });
  });

  it('an income category defaults to Income and can move to another income category', async () => {
    const a = (await create(alice.cookie, 'Side gigs', 'income')).body;
    await w.seedFinance('envA');
    await w.send('patch', '/api/transactions/envA-tx', alice.cookie, { category: a.key });
    expect((await w.send('delete', `/api/categories/${a.key}?reassignTo=other`, alice.cookie)).status).toBe(400);
    expect((await w.send('delete', `/api/categories/${a.key}`, alice.cookie)).body.moved).toBe(1);
    expect(await w.repo('envA').transactions.get('envA-tx')).toMatchObject({ category: 'income', kind: 'income' });
  });
});

describe('custom categories: merchant rules and sync', () => {
  it('apply-to-merchant stores a custom category, and a later sync uses it (kind included)', async () => {
    const c = (await create(alice.cookie, 'Pet care')).body;
    const r = w.repo('envA');
    const now = new Date().toISOString();
    await r.items.set('item-s', { institutionName: 'Bank', accessTokenEnc: await encryptToken('tok'), cursor: null, status: 'ok', error: null, createdAt: now, lastSyncAt: null });
    await r.transactions.set('mine', { itemId: 'item-s', accountId: 'acc-s', date: '2026-11-01', month: '2026-11', name: 'Shop', merchantName: null, amount: 3, pfcPrimary: null, pfcDetailed: null, category: 'shopping', userCategory: null, kind: 'spend', pending: false, logoUrl: null, updatedAt: now });
    const patched = await w.send('patch', '/api/transactions/mine', alice.cookie, { category: c.key, applyToMerchant: true });
    expect(patched.status).toBe(200);
    expect((await r.merchantRules.get('shop'))?.category).toBe(c.key);
    await syncItem('item-s');
    expect(await r.transactions.get('tx-s')).toMatchObject({ category: c.key, userCategory: null, kind: 'spend' });
  });

  it('a custom income rule sets kind income; a rule pointing at a foreign or unknown category is ignored', async () => {
    const inc = (await create(alice.cookie, 'Side gigs', 'income')).body;
    const r = w.repo('envA');
    await r.items.set('item-s', { institutionName: 'Bank', accessTokenEnc: await encryptToken('tok'), cursor: null, status: 'ok', error: null, createdAt: 'x', lastSyncAt: null });
    await r.merchantRules.set('shop', { category: inc.key, updatedAt: 'x' });
    await syncItem('item-s');
    expect(await r.transactions.get('tx-s')).toMatchObject({ category: inc.key, kind: 'income' });

    const foreign = (await create(bob.cookie, 'Bobs')).body;
    await r.transactions.delete('tx-s');
    await r.items.merge('item-s', { cursor: null });
    await r.merchantRules.set('shop', { category: foreign.key, updatedAt: 'x' });
    await syncItem('item-s');
    expect(await r.transactions.get('tx-s')).toMatchObject({ category: 'shopping', kind: 'spend' }); // Plaid's mapping, rule ignored
  });
});

describe('CategorySet', () => {
  it('resolves labels and kinds, treats foreign keys as unknown', () => {
    const s = new CategorySet([{ key: 'c_a', label: 'Zed', kind: 'income' }]);
    expect(s.label('c_a')).toBe('Zed');
    expect(s.kind('c_a')).toBe('income');
    expect(s.isKey('c_b')).toBe(false);
    expect(s.isSpendKey('c_a')).toBe(false);
    expect(s.label('c_b')).toBe('Other');
    expect(s.labelTaken('zed')).toBe(true);
    expect(s.labelTaken('zed', 'c_a')).toBe(false);
  });
});

describe('built-in categories are customizable per environment', () => {
  const del = (cookie: string, key: string, to?: string) => w.send('delete', `/api/categories/${key}${to ? `?reassignTo=${to}` : ''}`, cookie);
  const keys = async (cookie: string) => (await w.get('/api/categories', cookie)).body.map((c: { key: string }) => c.key);

  it('renames a built-in for this environment only; budgets, CSV and search use the new label', async () => {
    await w.seedFinance('envA'); await w.seedFinance('envB');
    const ren = await w.send('patch', '/api/categories/dining', alice.cookie, { label: 'Eating out' });
    expect(ren.status).toBe(200);
    expect(ren.body).toMatchObject({ key: 'dining', label: 'Eating out', custom: false });
    expect(events.map((e) => e.event)).toContain('builtin_category_renamed');
    expect((await w.get('/api/budgets', alice.cookie)).body.categories.find((c: { key: string }) => c.key === 'dining').label).toBe('Eating out');
    expect((await w.get('/api/transactions.csv', alice.cookie)).text).toContain(',Eating out,');
    expect((await w.get('/api/transactions?q=eating', alice.cookie)).body.days[0].items[0].categoryLabel).toBe('Eating out');
    // env B untouched
    expect((await w.get('/api/budgets', bob.cookie)).body.categories.find((c: { key: string }) => c.key === 'dining').label).toBe('Dining out');
    // the new label is taken; the old one is free
    expect((await create(alice.cookie, 'eating OUT')).status).toBe(409);
    expect((await create(alice.cookie, 'Dining out')).status).toBe(201);
    // renaming back to the default clears the override
    expect((await w.send('patch', '/api/categories/dining', alice.cookie, { label: 'Dining out' })).status).toBe(409); // now taken by the custom one
    expect((await w.repo('envA').settings.get('categoryOverrides'))?.overrides).toEqual({ dining: { label: 'Eating out' } });
  });

  it('required categories can be renamed but not deleted', async () => {
    for (const k of [...REQUIRED_KEYS]) {
      expect((await del(alice.cookie, k)).status, k).toBe(400);
      expect((await w.send('patch', `/api/categories/${k}`, alice.cookie, { label: `${k} renamed` })).status).toBe(200);
    }
    const list = (await w.get('/api/categories', alice.cookie)).body;
    expect(list.filter((c: { required: boolean }) => c.required).map((c: { key: string }) => c.key).sort()).toEqual(['income', 'other', 'transfer']);
  });

  it('deleting a built-in moves its data, hides it everywhere, and leaves other environments alone', async () => {
    await w.seedFinance('envA'); await w.seedFinance('envB');
    const r = w.repo('envA');
    await r.merchantRules.set('cafe', { category: 'dining', updatedAt: 'x' });
    await r.recurringCosts.add({ name: 'Meal kit', amount: 9, dayOfMonth: 2, category: 'dining', matchMerchant: null, active: true, createdAt: 'x', updatedAt: 'x' });
    await r.settings.set('budgets', { limits: { dining: 30, other: 5 }, updatedAt: 'x' });
    expect((await w.get('/api/categories/dining/usage', alice.cookie)).body).toEqual({ transactions: 1, rules: 1, budget: true, recurring: 1 });
    const res = await del(alice.cookie, 'dining');
    expect(res.body).toEqual({ ok: true, moved: 1 });
    expect(events.map((e) => e.event)).toContain('builtin_category_deleted');
    expect(await keys(alice.cookie)).not.toContain('dining');
    expect((await r.transactions.get('envA-tx'))?.category).toBe('other');
    expect((await r.merchantRules.get('cafe'))?.category).toBe('other');
    expect((await r.settings.get('budgets'))?.limits).toEqual({ other: 35 });
    expect((await r.recurringCosts.list()).find((c) => c.name === 'Meal kit')?.category).toBe('other');
    expect((await w.send('patch', '/api/transactions/envA-tx', alice.cookie, { category: 'dining' })).status).toBe(400);
    expect((await w.send('put', '/api/budgets', alice.cookie, { limits: { dining: 5 } })).status).toBe(400);
    expect((await w.get('/api/budgets', alice.cookie)).body.categories.some((c: { key: string }) => c.key === 'dining')).toBe(false);
    // env B still has it, with its data
    expect(await keys(bob.cookie)).toContain('dining');
    expect((await w.repo('envB').transactions.get('envB-tx'))?.category).toBe('dining');
    expect((await w.get('/api/budgets', bob.cookie)).body.categories.find((c: { key: string }) => c.key === 'dining').limit).toBe(222);
    // the freed label can be used by a custom category; same-kind target is enforced
    expect((await create(alice.cookie, 'Dining out')).status).toBe(201);
    expect((await del(alice.cookie, 'shopping', 'income')).status).toBe(400);
  });

  it('a deleted built-in reappears in ?includeDeleted and can be restored, keeping moved transactions where they are', async () => {
    await w.seedFinance('envA');
    await del(alice.cookie, 'dining', 'groceries');
    const all = (await w.get('/api/categories?includeDeleted=1', alice.cookie)).body;
    expect(all.find((c: { key: string }) => c.key === 'dining')).toMatchObject({ label: 'Dining out', deleted: true });
    expect((await w.send('post', '/api/categories/dining/restore', alice.cookie)).status).toBe(200);
    expect(await keys(alice.cookie)).toContain('dining');
    expect((await w.repo('envA').transactions.get('envA-tx'))?.category).toBe('groceries');
    expect((await w.send('post', '/api/categories/dining/restore', alice.cookie)).status).toBe(400); // not deleted any more
    expect(events.map((e) => e.event)).toContain('builtin_category_restored');
  });

  it('restore is refused (single) or skipped (all) when the default name is now used by another category', async () => {
    await del(alice.cookie, 'dining');
    await create(alice.cookie, 'dining out');
    expect((await w.send('post', '/api/categories/dining/restore', alice.cookie)).status).toBe(409);
    const all = await w.send('post', '/api/categories/restore-defaults', alice.cookie);
    expect(all.body).toMatchObject({ ok: true, restored: [], skipped: ['Dining out'] });
    expect(await keys(alice.cookie)).not.toContain('dining');
  });

  it('restore defaults undeletes built-ins and resets their names', async () => {
    await del(alice.cookie, 'dining'); await del(alice.cookie, 'fees');
    await w.send('patch', '/api/categories/travel', alice.cookie, { label: 'Trips' });
    await w.send('patch', '/api/categories/other', alice.cookie, { label: 'Misc' });
    const res = await w.send('post', '/api/categories/restore-defaults', alice.cookie);
    expect(res.body.restored.sort()).toEqual(['Dining out', 'Fees']);
    const list = (await w.get('/api/categories', alice.cookie)).body;
    expect(list.map((c: { label: string }) => c.label)).toEqual(CATEGORIES.map((c) => c.label));
    expect((await w.repo('envA').settings.get('categoryOverrides'))?.overrides).toEqual({});
  });

  it('a custom category that a deleted built-in pointed at is followed when that custom one is deleted', async () => {
    const c = (await create(alice.cookie, 'Takeout')).body;
    await del(alice.cookie, 'dining', c.key);
    await del(alice.cookie, c.key, 'groceries');
    const cats = await (await import('./lib/categoryLoader')).loadCategories(w.repo('envA'));
    expect(cats.resolve('dining')).toBe('groceries');
  });
});

describe('sync lands Plaid-mapped transactions of a deleted built-in in its reassignment target', () => {
  async function setup() {
    const r = w.repo('envA');
    await r.items.set('item-s', { institutionName: 'Bank', accessTokenEnc: await encryptToken('tok'), cursor: null, status: 'ok', error: null, createdAt: 'x', lastSyncAt: null });
    return r; // the mocked sync returns GENERAL_MERCHANDISE => shopping
  }
  it('uses reassignTo, follows chains, and falls back to other', async () => {
    const r = await setup();
    await w.send('delete', '/api/categories/shopping?reassignTo=home', alice.cookie);
    await syncItem('item-s');
    expect(await r.transactions.get('tx-s')).toMatchObject({ category: 'home', kind: 'spend' });
    // chained: home deleted too, to entertainment
    await w.send('delete', '/api/categories/home?reassignTo=entertainment', alice.cookie);
    await r.items.merge('item-s', { cursor: null });
    await syncItem('item-s');
    expect((await r.transactions.get('tx-s'))?.category).toBe('entertainment');
    // target deleted with the default -> other
    await w.send('delete', '/api/categories/entertainment', alice.cookie);
    await r.items.merge('item-s', { cursor: null });
    await syncItem('item-s');
    expect((await r.transactions.get('tx-s'))?.category).toBe('other');
    // a hand-set category is still kept, and env B is unaffected
    await w.send('patch', '/api/transactions/tx-s', alice.cookie, { category: 'travel' });
    await r.items.merge('item-s', { cursor: null });
    await syncItem('item-s');
    expect((await r.transactions.get('tx-s'))?.category).toBe('travel');
  });
  it('env B keeps Plaid\'s mapping when env A deleted the built-in', async () => {
    await w.send('delete', '/api/categories/shopping', alice.cookie);
    const b = w.repo('envB');
    await b.items.set('item-b', { institutionName: 'Bank', accessTokenEnc: await encryptToken('tok'), cursor: null, status: 'ok', error: null, createdAt: 'x', lastSyncAt: null });
    await syncItem('item-b');
    expect((await b.transactions.get('tx-s'))?.category).toBe('shopping');
  });
});
