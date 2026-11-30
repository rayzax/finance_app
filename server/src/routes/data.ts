import { Router, type Request } from 'express';
import { z } from 'zod';
import { deleteQuery, AccountDoc, TransactionDoc } from '../lib/db';
import { GROUP_LABELS, GROUP_ORDER, normalizeMerchant, Group, type CategorySet } from '../lib/categories';
import { addDays, dayLabel, daysLeftInMonth, isMonth, monthOf, rangeLabel, rangeStart, todayStr, Range } from '../lib/dates';
import { confidenceLabel, pfcDetailedLabel, pfcPath, pfcPrimaryLabel } from '../lib/pfcLabels';
import { buildForecast, Stream } from '../lib/forecast';
import { computeTotals, writeSnapshot } from '../lib/sync';
import { loadHistory, mergeSeries, refreshHistorySafe } from '../lib/history';
import { addToTotals, emptyTotals, hasMemoryFilters, merchantKey, needsRules, parseTxFilter, scanTransactions, type MatchCtx, type TxFilter } from '../lib/txFilters';
import { logPlaidError, modeOrSandbox, plaid, plaidErrorCode } from '../lib/plaid';
import { decryptToken } from '../lib/crypto';
import type { EnvRepo } from '../lib/envRepo';
import { categoriesFor, loadAccounts, parseBody, round2 } from './util';
import { loadCostsForMonth } from './recurringCosts';
import { latestSyncAt } from './sync';

export function dataRouter(): Router {
  const r = Router();

  // ---- summary ----
  r.get('/summary', async (req, res) => {
    const repo = req.repo!;
    const q = String(req.query.range ?? '1M').toUpperCase();
    const range: Range = (['1M', '3M', '1Y', 'ALL'] as const).includes(q as Range) ? (q as Range) : '1M';
    const today = todayStr();
    const start = rangeStart(range, today);
    const [accounts, snaps, lastSyncAt, history] = await Promise.all([
      loadAccounts(repo),
      (start ? repo.snapshots.query().where('date', '>=', start) : repo.snapshots.query()).orderBy('date').get(),
      latestSyncAt(repo),
      loadHistory(repo), // one document, rebuilt at sync time (see lib/history.ts)
    ]);
    const totals = computeTotals(accounts);
    // Real snapshots win; transaction-based estimates fill the days before the first snapshot and any gaps.
    const series = mergeSeries(snaps.docs.map((d) => ({ date: String(d.data().date), netWorth: Number(d.data().netWorth) })), history.points, today, start);
    series.push({ date: today, value: totals.netWorth }); // live value for today
    const firstReal = series.find((p) => !p.estimated)?.date ?? today;
    const estimate = series.some((p) => p.estimated)
      ? { until: firstReal, hasInvestments: history.hasInvestments && accounts.some((a) => !a.hidden && (a.group === 'investments' || a.group === 'retirement')) }
      : null;
    const delta = series.length > 1 ? round2(series[series.length - 1].value - series[0].value) : 0;

    const visible = accounts.filter((a) => !a.hidden);
    const groups = GROUP_ORDER.map((g) => {
      const list = visible.filter((a) => a.group === g);
      const insts = [...new Set(list.map((a) => a.institutionName))];
      return {
        group: g, label: GROUP_LABELS[g], total: totals.groups[g], count: list.length,
        subtitle: insts.length && insts.length <= 2 ? insts.join(', ') : `${list.length} account${list.length === 1 ? '' : 's'}`,
      };
    }).filter((g) => g.count > 0);

    res.json({
      netWorth: totals.netWorth, assets: totals.assets, liabilities: totals.liabilities,
      delta, deltaLabel: rangeLabel(range), series, estimate, groups, lastSyncAt, hasAccounts: accounts.length > 0,
    });
  });

  // ---- accounts ----
  const accountOut = (a: AccountDoc & { id: string }) => ({
    id: a.id, itemId: a.itemId, institutionName: a.institutionName, name: a.name, officialName: a.officialName,
    mask: a.mask, type: a.type, subtype: a.subtype, group: a.group as Group, current: a.current,
    available: a.available, limit: a.limit, currency: a.currency, hidden: !!a.hidden,
  });

  r.get('/accounts', async (req, res) => {
    const repo = req.repo!;
    const [accounts, itemDocs] = await Promise.all([loadAccounts(repo), repo.items.list()]);
    const groups = GROUP_ORDER.map((g) => {
      const list = accounts
        .filter((a) => a.group === g)
        .sort((a, b) => a.institutionName.localeCompare(b.institutionName) || a.name.localeCompare(b.name));
      return {
        group: g, label: GROUP_LABELS[g],
        total: round2(list.filter((a) => !a.hidden).reduce((s, a) => s + a.current, 0)),
        accounts: list.map(accountOut),
      };
    }).filter((g) => g.accounts.length > 0);
    const items = itemDocs.map((i) => {
      // accessTokenEnc deliberately not returned
      return {
        id: i.id, institutionName: i.institutionName, status: i.status, error: i.error ?? null,
        lastSyncAt: i.lastSyncAt ?? null, newAccountsAvailable: !!i.newAccountsAvailable,
      };
    });
    res.json({ groups, items });
  });

  r.patch('/accounts/:id', async (req, res) => {
    const body = parseBody(z.object({ hidden: z.boolean() }).strict(), req, res);
    if (!body) return;
    const repo = req.repo!;
    const id = String(req.params.id);
    if (!(await repo.accounts.merge(id, { hidden: body.hidden, updatedAt: new Date().toISOString() }))) {
      res.status(404).json({ error: 'Account not found' });
      return;
    }
    await writeSnapshot(repo);
    await refreshHistorySafe(repo);
    res.json(accountOut((await repo.accounts.get(id))!));
  });

  // ---- transactions ----
  type TxDoc = TransactionDoc & { id: string };
  const txOut = (t: TxDoc, names: Map<string, string>, cats: CategorySet) => ({
    id: t.id, date: t.date, name: t.name, merchantName: t.merchantName, amount: t.amount, category: t.category,
    categoryLabel: cats.label(t.category), kind: t.kind, pending: t.pending, logoUrl: t.logoUrl,
    accountId: t.accountId, accountName: names.get(t.accountId) ?? '', userCategory: !!t.userCategory,
  });

  /** Shared by the list, the CSV and the facets: the parsed filter plus what the predicate needs. */
  const filterCtx = async (req: Request, f: TxFilter): Promise<{ ctx: MatchCtx; names: Map<string, string> }> => {
    const repo = req.repo!;
    const [accounts, cats, rules] = await Promise.all([
      loadAccounts(repo), categoriesFor(req),
      needsRules(f) ? repo.merchantRules.list() : Promise.resolve([]),
    ]);
    return {
      ctx: {
        cats, hiddenAccounts: new Set(accounts.filter((a) => a.hidden).map((a) => a.id)),
        rules: new Map(rules.filter((d) => cats.isKey(d.category)).map((d) => [d.id, String(d.category)])),
      },
      names: new Map(accounts.map((a) => [a.id, a.name])),
    };
  };

  r.get('/transactions', async (req, res) => {
    const parsed = parseTxFilter(req.query);
    if (!parsed.ok) { res.status(400).json({ error: 'Invalid request' }); return; }
    const f = parsed.filter;
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '50'), 10) || 50, 1), 200);
    const before = typeof req.query.before === 'string' && /^\d{4}-\d{2}-\d{2}\|[^/]+$/.test(req.query.before) ? req.query.before : undefined;
    const cursor = before ? (before.split('|') as [string, string]) : undefined;
    const today = todayStr();

    const repo = req.repo!;
    const { ctx, names } = await filterCtx(req, f);
    const { cats } = ctx;

    // The first page scans the whole filtered set once for its totals; later pages stop as soon as they are full.
    const picked: TxDoc[] = [];
    let more = false;
    const totals = cursor ? null : emptyTotals();
    const pageSize = totals ? 500 : hasMemoryFilters(f) ? 500 : limit + 21;
    for await (const t of scanTransactions(repo.transactions.query(), f, ctx, { cursor, pageSize })) {
      if (totals) addToTotals(totals, t);
      if (picked.length < limit) picked.push(t);
      else if (!more) { more = true; if (!totals) break; }
    }

    const days: { date: string; label: string; items: ReturnType<typeof txOut>[] }[] = [];
    for (const t of picked) {
      let day = days[days.length - 1];
      if (!day || day.date !== t.date) { day = { date: t.date, label: dayLabel(t.date, today), items: [] }; days.push(day); }
      day.items.push(txOut(t, names, cats));
    }
    const lastPicked = picked[picked.length - 1];
    const nextCursor = more && lastPicked ? `${lastPicked.date}|${lastPicked.id}` : null;
    // `totals` (first page only): over the whole filtered set, not just this page.
    res.json({ days, nextCursor, totals: totals && { count: totals.count, spent: Math.max(0, round2(totals.spent)), earned: round2(totals.earned) } });
  });

  /** Options for the filter sheet: this environment's merchants (with counts) and visible accounts. */
  r.get('/transactions/facets', async (req, res) => {
    const repo = req.repo!;
    const accounts = (await loadAccounts(repo)).filter((a) => !a.hidden);
    const visible = new Set(accounts.map((a) => a.id));
    const snap = await repo.transactions.query().get();
    const m = new Map<string, { key: string; label: string; count: number }>();
    for (const d of snap.docs) {
      const t = d.data() as TransactionDoc;
      if (!visible.has(t.accountId)) continue;
      const key = merchantKey(t);
      if (!key) continue;
      const cur = m.get(key);
      if (cur) cur.count++; else m.set(key, { key, label: t.merchantName || t.name, count: 1 });
    }
    res.json({
      merchants: [...m.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
      accounts: accounts
        .sort((a, b) => a.institutionName.localeCompare(b.institutionName) || a.name.localeCompare(b.name))
        .map((a) => ({ id: a.id, name: a.name, mask: a.mask, institutionName: a.institutionName })),
    });
  });

  /** One transaction with everything Plaid told us. Env-scoped by id (another environment's id answers 404). */
  r.get('/transactions/:id', async (req, res) => {
    const repo = req.repo!;
    const t = await repo.transactions.get(String(req.params.id));
    if (!t) { res.status(404).json({ error: 'Transaction not found' }); return; }
    const [account, cats] = await Promise.all([repo.accounts.get(t.accountId), categoriesFor(req)]);
    const rule = t.userCategory ? undefined : await repo.merchantRules.get(normalizeMerchant(t.merchantName || t.name));
    const categorizedBy = t.userCategory ? 'user' : rule && rule.category === t.category ? 'rule' : 'plaid';
    const names = new Map(account ? [[account.id, account.name]] : []);
    res.json({
      ...txOut(t, names, cats),
      accountMask: account?.mask ?? null,
      categorizedBy,
      plaidCategory: t.pfcPrimary ? {
        primary: pfcPrimaryLabel(t.pfcPrimary), detailed: pfcDetailedLabel(t.pfcDetailed, t.pfcPrimary), path: pfcPath(t.pfcPrimary, t.pfcDetailed),
        confidence: confidenceLabel(t.pfcConfidence),
      } : null,
      originalDescription: t.originalDescription ?? null,
      authorizedDate: t.authorizedDate ?? null,
      authorizedDatetime: t.authorizedDatetime ?? null,
      datetime: t.datetime ?? null,
      paymentChannel: t.paymentChannel ?? null,
      location: t.location ?? null,
      website: t.website ?? null,
      merchantEntityId: t.merchantEntityId ?? null,
      counterparties: t.counterparties ?? [],
      checkNumber: t.checkNumber ?? null,
      transactionCode: t.transactionCode ?? null,
      pendingTransactionId: t.pendingTransactionId ?? null,
      isoCurrencyCode: t.isoCurrencyCode ?? null,
    });
  });

  r.patch('/transactions/:id', async (req, res) => {
    const body = parseBody(z.object({ category: z.string().max(64), applyToMerchant: z.boolean().optional() }).strict(), req, res);
    if (!body) return;
    const repo = req.repo!;
    const cats = await categoriesFor(req);
    if (!cats.isKey(body.category)) { res.status(400).json({ error: 'Invalid request' }); return; }
    const txId = String(req.params.id);
    const t = await repo.transactions.get(txId);
    if (!t) { res.status(404).json({ error: 'Transaction not found' }); return; }
    await repo.transactions.merge(txId, { category: body.category, userCategory: body.category, kind: cats.kind(body.category), updatedAt: new Date().toISOString() });
    if (body.applyToMerchant) {
      const id = normalizeMerchant(t.merchantName || t.name);
      if (id) await repo.merchantRules.set(id, { category: body.category, updatedAt: new Date().toISOString() });
    }
    const accounts = await loadAccounts(repo);
    const names = new Map(accounts.map((a) => [a.id, a.name]));
    res.json(txOut((await repo.transactions.get(txId))!, names, cats));
  });

  r.get('/transactions.csv', async (req, res) => {
    const parsed = parseTxFilter(req.query);
    if (!parsed.ok) { res.status(400).json({ error: 'Invalid request' }); return; }
    const f = parsed.filter;
    const repo = req.repo!;
    const { ctx, names } = await filterCtx(req, f);
    // Neutralise spreadsheet formula injection in text cells.
    const cell = (v: unknown) => {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = ['Date,Name,Merchant,Category,Amount,Account,Pending'];
    // The same filters as the list: the export is the filtered set (no month and no dates: everything).
    for await (const t of scanTransactions(repo.transactions.query(), f, ctx, { pageSize: 500 })) {
      lines.push([t.date, cell(t.name), cell(t.merchantName), cell(ctx.cats.label(t.category)), t.amount.toFixed(2), cell(names.get(t.accountId)), t.pending ? 'yes' : 'no'].join(','));
    }
    const label = f.month ?? (f.from || f.to ? `${f.from ?? 'start'}_${f.to ?? 'now'}` : 'all');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="reserve-${label}.csv"`);
    res.send(lines.join('\n') + '\n');
  });

  // ---- budgets ----
  const loadLimits = async (repo: EnvRepo): Promise<Record<string, number>> => (await repo.settings.get('budgets'))?.limits ?? {};

  r.get('/budgets', async (req, res) => {
    const today = todayStr();
    const month = req.query.month ? String(req.query.month) : monthOf(today);
    if (!isMonth(month)) { res.status(400).json({ error: 'Invalid month' }); return; }
    const repo = req.repo!;
    const [limits, snap, accounts, cats] = await Promise.all([
      loadLimits(repo), repo.transactions.query().where('month', '==', month).where('kind', '==', 'spend').get(), loadAccounts(repo), categoriesFor(req),
    ]);
    const hidden = new Set(accounts.filter((a) => a.hidden).map((a) => a.id));
    const spentBy: Record<string, number> = {};
    for (const d of snap.docs) {
      const t = d.data() as TransactionDoc;
      if (hidden.has(t.accountId)) continue;
      spentBy[t.category] = (spentBy[t.category] ?? 0) + t.amount;
    }
    const categories = cats.spend
      .map((c) => {
        const limit = limits[c.key] ?? 0;
        const spent = Math.max(0, round2(spentBy[c.key] ?? 0));
        return { key: c.key, label: c.label, limit, spent, over: limit > 0 && spent > limit };
      })
      .filter((c) => c.limit > 0 || c.spent > 0)
      .sort((a, b) => b.spent - a.spent);
    const limit = round2(categories.reduce((s, c) => s + c.limit, 0));
    // Overall spent only counts categories that have a limit, so it is comparable with `limit`.
    const spent = round2(categories.filter((c) => c.limit > 0).reduce((s, c) => s + c.spent, 0));
    res.json({
      limit, spent, left: round2(limit - spent), pct: limit > 0 ? Math.round((spent / limit) * 100) : 0,
      daysLeft: daysLeftInMonth(month, today), categories,
    });
  });

  r.put('/budgets', async (req, res) => {
    const schema = z.object({ limits: z.record(z.string(), z.number().finite().min(0).max(1e9)) }).strict();
    const body = parseBody(schema, req, res);
    if (!body) return;
    const cats = await categoriesFor(req);
    if (!Object.keys(body.limits).every((k) => cats.isSpendKey(k))) { res.status(400).json({ error: 'Invalid request' }); return; }
    await req.repo!.settings.set('budgets', { limits: body.limits, updatedAt: new Date().toISOString() });
    res.json({ ok: true });
  });

  // ---- cashflow ----
  r.get('/cashflow', async (req, res) => {
    const repo = req.repo!;
    const asOf = todayStr();
    const [accounts, recSnap, snaps, costs] = await Promise.all([
      loadAccounts(repo), repo.recurring.query().get(), repo.snapshots.query().where('date', '>=', addDays(asOf, -35)).orderBy('date').get(),
      categoriesFor(req).then((c) => loadCostsForMonth(repo, monthOf(asOf), asOf, c)),
    ]);
    const manualCosts = costs.items.filter((c) => c.active).map((c) => ({
      name: c.name, amount: c.amount, dayOfMonth: c.dayOfMonth, matchMerchant: c.matchMerchant, paidThisMonth: c.status === 'paid',
    }));
    const cashNow = accounts.filter((a) => a.group === 'cash' && !a.hidden).reduce((s, a) => s + a.current, 0);
    const hiddenIds = new Set(accounts.filter((a) => a.hidden).map((a) => a.id));
    const streams: Stream[] = [];
    for (const d of recSnap.docs) {
      const data = d.data() as { inflow?: Stream[]; outflow?: Stream[] };
      for (const s of [...(data.inflow ?? []), ...(data.outflow ?? [])]) {
        if (!hiddenIds.has((s as any).accountId)) streams.push(s);
      }
    }
    const cashHistory = snaps.docs.map((d) => ({ date: String(d.data().date), cash: Number(d.data().groups?.cash ?? 0) }));
    res.json(buildForecast({ cashNow, streams, manualCosts, asOf, cashHistory }));
  });

  // ---- items ----
  r.delete('/items/:id', async (req, res) => {
    const repo = req.repo!;
    const id = String(req.params.id);
    const item = await repo.items.get(id);
    if (!item) { res.status(404).json({ error: 'Item not found' }); return; }
    try {
      await plaid(modeOrSandbox(item)).itemRemove({ access_token: await decryptToken(item.accessTokenEnc) });
    } catch (e) {
      if (plaidErrorCode(e) !== 'ITEM_NOT_FOUND') {
        logPlaidError(`remove item ${id}`, e);
        res.status(502).json({ error: 'Could not remove item at Plaid' });
        return;
      }
    }
    await deleteQuery(repo.accounts.query().where('itemId', '==', id));
    await deleteQuery(repo.transactions.query().where('itemId', '==', id));
    await repo.recurring.delete(id);
    await repo.items.delete(id);
    await writeSnapshot(repo);
    await refreshHistorySafe(repo);
    res.json({ ok: true });
  });

  return r;
}
