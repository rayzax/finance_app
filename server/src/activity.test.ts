import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TransactionDoc } from './lib/db';
import { makeWorld, resetWorld, type World } from './testing/world';
import { restoreEnv, saveEnv } from './testHelpers';
import { todayStr } from './lib/dates';
import { addDays } from './lib/dates';
import {
  EMPTY_FILTERS, activityTitle, apiParams, effectiveMonth, filterGroupCount, filtersToParams, parseFilters, periodLabel,
} from '../../web/src/txFilters';

const NOW = new Date().toISOString();
type Seed = Partial<TransactionDoc> & { id: string; date: string; name: string; amount: number };
const doc = (s: Seed): TransactionDoc => ({
  itemId: 'i', accountId: 'envA-acct', month: s.date.slice(0, 7), merchantName: null, pfcPrimary: null, pfcDetailed: null,
  category: 'dining', userCategory: null, kind: 'spend', pending: false, logoUrl: null, updatedAt: NOW, envId: 'envA', ...s,
}) as TransactionDoc;

describe('Activity filters, totals, CSV and facets', () => {
  let w: World;
  let alice: { cookie: string };
  let bob: { cookie: string };
  beforeAll(saveEnv);
  afterAll(() => { restoreEnv(); resetWorld(); });
  afterEach(() => resetWorld());
  beforeEach(async () => {
    w = makeWorld();
    await w.env('envA', 'A'); await w.env('envB', 'B');
    await w.seedFinance('envA'); await w.seedFinance('envB');
    alice = await w.user('alice', { envA: 'member' });
    bob = await w.user('bob', { envB: 'member' });
    const a = w.repo('envA');
    const now = new Date().toISOString();
    await a.transactions.delete('envA-tx');
    await a.accounts.set('card', { itemId: 'i', institutionName: 'Bank envA', name: 'Visa', officialName: null, mask: '4242', type: 'credit', subtype: 'credit card', group: 'credit', current: 300, available: null, limit: 5000, currency: 'USD', hidden: false, updatedAt: now });
    await a.accounts.set('ghost', { itemId: 'i', institutionName: 'Bank envA', name: 'Hidden', officialName: null, mask: '9999', type: 'depository', subtype: 'checking', group: 'cash', current: 1, available: null, limit: null, currency: 'USD', hidden: true, updatedAt: now });
    const seed: Seed[] = [
      { id: 't1', date: '2026-10-31', name: 'STARBUCKS #12', merchantName: 'Starbucks', amount: 6.5, category: 'dining', paymentChannel: 'in store', originalDescription: 'STARBUCKS 12' },
      { id: 't2', date: '2026-11-01', name: 'Starbucks', merchantName: 'Starbucks', amount: 4.25, category: 'dining', paymentChannel: 'in store', userCategory: 'dining' },
      { id: 't3', date: '2026-11-01', name: 'AMAZON MKTPLACE', merchantName: 'Amazon', amount: 80, category: 'shopping', paymentChannel: 'online', accountId: 'card' },
      { id: 't4', date: '2026-11-15', name: 'ACME PAYROLL', merchantName: null, amount: -2000, category: 'income', kind: 'income' },
      { id: 't5', date: '2026-11-20', name: 'Transfer to savings', amount: 500, category: 'transfer', kind: 'transfer', paymentChannel: 'other' },
      { id: 't6', date: '2026-11-30', name: 'Corner store', amount: 12, category: 'other', pending: true, accountId: 'card' },
      { id: 't7', date: '2026-11-30', name: 'Hidden acct spend', amount: 999, accountId: 'ghost' },
      { id: 't8', date: '2026-12-01', name: 'Refund', merchantName: 'Amazon', amount: -30, category: 'shopping', accountId: 'card' },
    ];
    for (const s of seed) { const { id, ...rest } = s; await a.transactions.set(id, doc({ id, ...rest })); }
    await a.merchantRules.set('amazon', { category: 'shopping', updatedAt: now });
    // an unrelated one in the other environment, same merchant name
    await w.repo('envB').transactions.set('b1', doc({ id: 'b1', envId: 'envB', accountId: 'envB-acct', date: '2026-11-01', name: 'Starbucks', merchantName: 'Starbucks', amount: 1 }));
  });

  const list = async (qs = '', who = alice) => (await w.get(`/api/transactions?${qs}`, who.cookie));
  const ids = (res: { body: { days: { items: { id: string }[] }[] } }) => res.body.days.flatMap((d) => d.items.map((i) => i.id));

  it('no filter: everything on visible accounts, newest first, with whole-set totals on the first page', async () => {
    const res = await list();
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual(['t8', 't6', 't5', 't4', 't3', 't2', 't1']);
    // spent = 6.5 + 4.25 + 80 + 12 - 30 (refund), earned = 2000, transfers are counted but not summed
    expect(res.body.totals).toEqual({ count: 7, spent: 72.75, earned: 2000 });
  });

  it('totals of a filtered all-time query are non-zero and net refunds against Spent (as Budgets does); income is Earned', async () => {
    // Amazon: 80 purchase and a -30 refund (kind spend, like Budgets' per-category net). Not zero, not 80.
    const amazon = await list('merchant=amazon&kind=spend&min=20');
    expect(amazon.body.totals).toEqual({ count: 2, spent: 50, earned: 0 });
    const pay = await list('kind=income&min=100&merchant=acme-payroll');
    expect(pay.body.totals).toEqual({ count: 1, spent: 0, earned: 2000 });
    // all time with several filters at once
    const mix = await list('category=shopping,income&account=card,envA-acct&status=posted');
    expect(mix.body.totals).toEqual({ count: 3, spent: 50, earned: 2000 });
    // refunds beyond the spending in scope never show a negative Spent
    expect((await list('month=2026-12')).body.totals).toEqual({ count: 1, spent: 0, earned: 0 });
    // the list shows the refund as +30 and the same query's totals agree with Budgets for the month
    const b = (await w.get('/api/budgets?month=2026-11', alice.cookie)).body.categories.find((c: { key: string }) => c.key === 'shopping');
    expect((await list('month=2026-11&category=shopping')).body.totals.spent).toBe(b.spent);
  });

  it('month, and the month totals match the month', async () => {
    const res = await list('month=2026-11');
    expect(ids(res)).toEqual(['t6', 't5', 't4', 't3', 't2']);
    expect(res.body.totals).toEqual({ count: 5, spent: 96.25, earned: 2000 });
  });

  it('date bounds are inclusive on both ends; one bound alone works', async () => {
    expect(ids(await list('from=2026-11-01&to=2026-11-15'))).toEqual(['t4', 't3', 't2']);
    expect(ids(await list('from=2026-11-15&to=2026-11-15'))).toEqual(['t4']);
    expect(ids(await list('from=2026-11-30'))).toEqual(['t8', 't6']);
    expect(ids(await list('to=2026-10-31'))).toEqual(['t1']);
    expect(ids(await list('from=2026-11-16&to=2026-11-15'))).toEqual([]);
  });

  it('merchant (normalized name, falling back to the name), repeated and comma separated', async () => {
    expect(ids(await list('merchant=starbucks'))).toEqual(['t2', 't1']);
    expect(ids(await list('merchant=starbucks&merchant=amazon'))).toEqual(['t8', 't3', 't2', 't1']);
    expect(ids(await list('merchant=amazon,acme-payroll'))).toEqual(['t8', 't4', 't3']);
  });

  it('category, account, type and combinations', async () => {
    expect(ids(await list('category=shopping'))).toEqual(['t8', 't3']);
    expect(ids(await list('category=shopping,income'))).toEqual(['t8', 't4', 't3']);
    expect(ids(await list('account=card'))).toEqual(['t8', 't6', 't3']);
    expect(ids(await list('kind=income'))).toEqual(['t4']);
    expect(ids(await list('kind=spend,transfer'))).toEqual(['t8', 't6', 't5', 't3', 't2', 't1']);
    expect(ids(await list('account=card&category=shopping&month=2026-11'))).toEqual(['t3']);
    expect(ids(await list('kind=spend&month=2026-11&merchant=starbucks'))).toEqual(['t2']);
  });

  it('amount is the absolute value, min and max inclusive', async () => {
    expect(ids(await list('min=80'))).toEqual(['t5', 't4', 't3']);
    expect(ids(await list('max=12'))).toEqual(['t6', 't2', 't1']); // 12 is inclusive, |-30| is out
    expect(ids(await list('min=30&max=80'))).toEqual(['t8', 't3']);
  });

  it('status, payment channel, bank description, uncategorized', async () => {
    expect(ids(await list('status=pending'))).toEqual(['t6']);
    expect(ids(await list('status=posted'))).toEqual(['t8', 't5', 't4', 't3', 't2', 't1']);
    expect(ids(await list('status=pending,posted'))).toHaveLength(7);
    expect(ids(await list('channel=online'))).toEqual(['t3']);
    expect(ids(await list('channel=in_store'))).toEqual(['t2', 't1']);
    expect(ids(await list('channel=other'))).toEqual(['t8', 't6', 't5', 't4']); // missing channel counts as other
    expect(ids(await list('desc=1'))).toEqual(['t1']);
    expect(ids(await list('uncategorized=1'))).toEqual(['t6']);
  });

  it('categorized by: auto, merchant rule, set by you', async () => {
    expect(ids(await list('by=user'))).toEqual(['t2']);
    expect(ids(await list('by=rule'))).toEqual(['t8', 't3']);
    expect(ids(await list('by=auto'))).toEqual(['t6', 't5', 't4', 't1']);
    expect(ids(await list('by=rule,user'))).toEqual(['t8', 't3', 't2']);
  });

  it('free text still works and combines', async () => {
    expect(ids(await list('q=starbucks'))).toEqual(['t2', 't1']);
    expect(ids(await list('q=shopping&month=2026-11'))).toEqual(['t3']);
    expect(ids(await list('q=nothing-like-this'))).toEqual([]);
  });

  it('pagination keeps its cursor contract under a filter; totals come only with the first page', async () => {
    const p1 = await list('limit=2&kind=spend');
    expect(ids(p1)).toEqual(['t8', 't6']);
    expect(p1.body.nextCursor).toBe(`2026-11-30|t6`);
    expect(p1.body.totals.count).toBe(5);
    const p2 = await list(`limit=2&kind=spend&before=${encodeURIComponent(p1.body.nextCursor)}`);
    expect(ids(p2)).toEqual(['t3', 't2']);
    expect(p2.body.totals).toBeNull();
    const p3 = await list(`limit=2&kind=spend&before=${encodeURIComponent(p2.body.nextCursor)}`);
    expect(ids(p3)).toEqual(['t1']);
    expect(p3.body.nextCursor).toBeNull();
    // in-memory filters paginate the same way
    const q1 = await list('limit=1&merchant=starbucks');
    expect(ids(q1)).toEqual(['t2']);
    expect(ids(await list(`limit=1&merchant=starbucks&before=${encodeURIComponent(q1.body.nextCursor)}`))).toEqual(['t1']);
  });

  it('rejects malformed filters', async () => {
    for (const qs of ['month=2026-13', 'from=2026-02-30', 'to=yesterday', 'min=-5', 'min=abc', 'kind=bogus', 'status=maybe', 'channel=fax', 'by=robot', 'desc=2']) {
      expect((await list(qs)).status, qs).toBe(400);
    }
  });

  it('CSV exports exactly the filtered set (and everything when there is no filter)', async () => {
    const all = (await w.get('/api/transactions.csv', alice.cookie)).text.trim().split('\n');
    expect(all).toHaveLength(1 + 7);
    const csv = await w.get('/api/transactions.csv?month=2026-11&category=shopping,income&min=100', alice.cookie);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-disposition']).toContain('reserve-2026-11.csv');
    const lines = csv.text.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('ACME PAYROLL');
    const range = (await w.get('/api/transactions.csv?from=2026-11-01&to=2026-11-01&merchant=amazon', alice.cookie)).text;
    expect(range).toContain('AMAZON MKTPLACE');
    expect(range).not.toContain('Starbucks');
    expect((await w.get('/api/transactions.csv?month=oops', alice.cookie)).status).toBe(400);
  });

  it('facets list this environment\'s merchants and visible accounts only', async () => {
    const a = (await w.get('/api/transactions/facets', alice.cookie)).body;
    expect(a.merchants).toEqual([
      { key: 'amazon', label: 'Amazon', count: 2 }, { key: 'starbucks', label: 'Starbucks', count: 2 },
      { key: 'acme-payroll', label: 'ACME PAYROLL', count: 1 }, { key: 'corner-store', label: 'Corner store', count: 1 },
      { key: 'transfer-to-savings', label: 'Transfer to savings', count: 1 },
    ]);
    expect(a.accounts.map((x: { id: string }) => x.id).sort()).toEqual(['card', 'envA-acct']);
    expect(a.accounts.find((x: { id: string }) => x.id === 'card')).toMatchObject({ name: 'Visa', mask: '4242' });
    const b = (await w.get('/api/transactions/facets', bob.cookie)).body;
    expect(b.merchants).toEqual([{ key: 'starbucks', label: 'Starbucks', count: 1 }, { key: 'coffee-envb', label: 'Coffee envB', count: 1 }].sort((x, y) => y.count - x.count || x.label.localeCompare(y.label)));
    expect(JSON.stringify(b)).not.toMatch(/Visa|ACME|Amazon|envA/);
    expect(JSON.stringify(a)).not.toMatch(/envB/);
    // filters never leak across environments either
    expect(ids(await list('merchant=starbucks', bob))).toEqual(['b1']);
    expect(ids(await list('account=card', bob))).toEqual([]);
  });

  it('recategorizing is reflected by an active category filter on the next fetch', async () => {
    expect(ids(await list('category=shopping'))).toEqual(['t8', 't3']);
    expect((await w.send('patch', '/api/transactions/t3', alice.cookie, { category: 'dining' })).status).toBe(200);
    expect(ids(await list('category=shopping'))).toEqual(['t8']);
    expect(ids(await list('by=user&category=dining'))).toEqual(['t3', 't2']);
  });
});

describe('net-worth summary: reconstructed history', () => {
  let w: World;
  let alice: { cookie: string };
  beforeAll(saveEnv);
  afterAll(() => { restoreEnv(); resetWorld(); });
  afterEach(() => resetWorld());
  beforeEach(async () => {
    w = makeWorld();
    await w.env('envA', 'A');
    alice = await w.user('alice', { envA: 'member' });
  });

  it('a freshly linked environment (one snapshot) gets a fluctuating, estimated history; the live value ends it', async () => {
    const r = w.repo('envA');
    const today = todayStr();
    const now = new Date().toISOString();
    await r.accounts.set('chk', { itemId: 'i', institutionName: 'B', name: 'Chk', officialName: null, mask: '1', type: 'depository', subtype: 'checking', group: 'cash', current: 1000, available: 1000, limit: null, currency: 'USD', hidden: false, updatedAt: now });
    await r.accounts.set('cc', { itemId: 'i', institutionName: 'B', name: 'Card', officialName: null, mask: '2', type: 'credit', subtype: 'credit card', group: 'credit', current: 200, available: null, limit: 1000, currency: 'USD', hidden: false, updatedAt: now });
    for (const [id, off, amount, acct] of [['a', -3, 100, 'chk'], ['b', -10, -500, 'chk'], ['c', -20, 50, 'cc'], ['d', -40, 25, 'chk']] as const) {
      const date = addDays(today, off);
      await r.transactions.set(id, doc({ id, envId: 'envA', accountId: acct, date, name: id, amount }));
    }
    await r.snapshots.set(today, { date: today, netWorth: 800, assets: 1000, liabilities: 200, groups: {}, balances: {} });
    const res = await w.get('/api/summary?range=ALL', alice.cookie);
    expect(res.status).toBe(200);
    const s = res.body.series as { date: string; value: number; estimated?: boolean }[];
    expect(s.length).toBeGreaterThan(30);
    expect(s[0].date).toBe(addDays(today, -40));
    expect(s.slice(0, -1).every((p) => p.estimated)).toBe(true);
    expect(s.at(-1)).toEqual({ date: today, value: 800 });
    expect(new Set(s.map((p) => p.value)).size).toBeGreaterThan(3); // not flat
    expect(res.body.estimate).toEqual({ until: today, hasInvestments: false });
    // 3 days ago spend of 100: net worth the day before was higher
    const before = s.find((p) => p.date === addDays(today, -4))!.value;
    const after = s.find((p) => p.date === addDays(today, -3))!.value;
    expect(before - after).toBe(100);
    // 1M range only returns the last month
    const m = (await w.get('/api/summary?range=1M', alice.cookie)).body.series;
    expect(m.length).toBeLessThan(s.length);
  });

  it('a real snapshot replaces the estimate for its date; no transactions means no estimate', async () => {
    const r = w.repo('envA');
    const today = todayStr();
    const now = new Date().toISOString();
    await r.accounts.set('chk', { itemId: 'i', institutionName: 'B', name: 'Chk', officialName: null, mask: '1', type: 'depository', subtype: 'checking', group: 'cash', current: 1000, available: 1000, limit: null, currency: 'USD', hidden: false, updatedAt: now });
    const none = (await w.get('/api/summary?range=ALL', alice.cookie)).body;
    expect(none.estimate).toBeNull();
    expect(none.series).toEqual([{ date: today, value: 1000 }]);

    await r.transactions.set('x', doc({ id: 'x', envId: 'envA', accountId: 'chk', date: addDays(today, -5), name: 'x', amount: 10 }));
    await r.snapshots.set(addDays(today, -2), { date: addDays(today, -2), netWorth: 12345, assets: 12345, liabilities: 0, groups: {}, balances: {} });
    // history is rebuilt at sync time; a stale doc is replaced by a rebuild
    const { refreshHistory } = await import('./lib/history');
    await refreshHistory(r);
    const s = (await w.get('/api/summary?range=ALL', alice.cookie)).body.series as { date: string; value: number; estimated?: boolean }[];
    expect(s.find((p) => p.date === addDays(today, -2))).toEqual({ date: addDays(today, -2), value: 12345 });
    expect(s.find((p) => p.date === addDays(today, -3))!.estimated).toBe(true);
    // stored once, reused on the next read
    expect((await r.settings.get('history'))?.history?.points.length).toBe(6);
  });

  it('hidden accounts are left out of the estimate', async () => {
    const r = w.repo('envA');
    const today = todayStr();
    const now = new Date().toISOString();
    const base = { itemId: 'i', institutionName: 'B', officialName: null, mask: '1', type: 'depository', subtype: 'checking', group: 'cash', available: null, limit: null, currency: 'USD', updatedAt: now };
    await r.accounts.set('v', { ...base, name: 'V', current: 100, hidden: false });
    await r.accounts.set('h', { ...base, name: 'H', current: 9000, hidden: true });
    await r.transactions.set('v1', doc({ id: 'v1', envId: 'envA', accountId: 'v', date: addDays(today, -4), name: 'v', amount: 10 }));
    await r.transactions.set('h1', doc({ id: 'h1', envId: 'envA', accountId: 'h', date: addDays(today, -9), name: 'h', amount: 10 }));
    const s = (await w.get('/api/summary?range=ALL', alice.cookie)).body.series as { date: string; value: number }[];
    expect(s[0].date).toBe(addDays(today, -4));
    expect(s.every((p) => p.value < 200)).toBe(true);
  });
});

describe('web filter state and period labels (web/src/txFilters.ts)', () => {
  const TODAY = '2026-11-29';
  const CUR = '2026-11';
  const f = (qs: string) => parseFilters(new URLSearchParams(qs));
  const title = (qs: string) => activityTitle(f(qs), CUR, TODAY);
  const label = (qs: string) => periodLabel(f(qs), CUR, TODAY);

  it('titles and card labels follow the period', () => {
    expect(title('')).toBe('Nov Activity');
    expect(title('month=2026-11')).toBe('Nov Activity');
    expect(title('month=2026-10')).toBe('Oct Activity');
    expect(title('month=2025-10')).toBe('Oct 2025 Activity');
    expect(title('month=all')).toBe('All Activity');
    expect(label('month=all')).toBe('All');
    expect(label('')).toBe('Nov');
  });

  it('custom ranges: compact, with one-sided and year-aware forms', () => {
    expect(title('from=2026-10-03&to=2026-11-12')).toBe('Oct 3 – Nov 12 Activity');
    expect(title('from=2026-10-03')).toBe('Since Oct 3 Activity');
    expect(label('to=2026-11-12')).toBe('Until Nov 12');
    expect(label('from=2025-10-03&to=2026-11-12')).toBe('Oct 3, 2025 – Nov 12');
    // exactly one calendar month reads as that month
    expect(label('from=2026-10-01&to=2026-10-31')).toBe('Oct');
    expect(label('from=2025-02-01&to=2025-02-28')).toBe('Feb 2025');
    expect(label('from=2024-02-01&to=2024-02-29')).toBe('Feb 2024');
    expect(label('from=2026-10-02&to=2026-10-31')).toBe('Oct 2 – Oct 31');
    // a range wins over a month in the URL
    expect(label('month=2026-10&from=2026-11-01')).toBe('Since Nov 1');
  });

  it('the URL and the API params round-trip; the default month is explicit for the API only', () => {
    const qs = 'month=2026-10&merchant=a&merchant=b&category=dining&account=x&kind=spend&kind=income&by=user&status=pending&channel=in_store&min=5&max=9.50&desc=1&uncategorized=1&q=hi';
    const parsed = f(qs);
    expect(parsed).toMatchObject({ month: '2026-10', merchant: ['a', 'b'], kind: ['spend', 'income'], min: '5', max: '9.50', desc: true, uncategorized: true, q: 'hi' });
    expect(parseFilters(filtersToParams(parsed))).toEqual(parsed);
    expect(filtersToParams(f('')).toString()).toBe('');
    expect(apiParams(f(''), CUR).toString()).toBe('month=2026-11');
    expect(apiParams(f('month=all'), CUR).toString()).toBe('');
    expect(apiParams(f('from=2026-10-03'), CUR).toString()).toBe('from=2026-10-03');
    expect(effectiveMonth(f('from=2026-10-03'), CUR)).toBeNull();
    expect(parseFilters(new URLSearchParams('kind=bogus&min=-1&from=nope&month=2026-99'))).toEqual({ ...EMPTY_FILTERS });
  });

  it('counts active filter groups (a lone type is shown by the type chips, not counted)', () => {
    expect(filterGroupCount(f(''))).toBe(0);
    expect(filterGroupCount(f('kind=spend'))).toBe(0);
    expect(filterGroupCount(f('kind=spend&kind=income&merchant=a&merchant=b&min=1&from=2026-10-01'))).toBe(4);
  });
});
