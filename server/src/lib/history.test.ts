import { describe, expect, it } from 'vitest';
import { buildHistory, mergeSeries, reconstructBalances, balanceEffect } from './history';

const TODAY = '2026-11-10';
const bal = (r: { date: string; balance: number }[]) => Object.fromEntries(r.map((p) => [p.date, p.balance]));

describe('reconstructBalances: walk back from the current balance (Plaid: positive amount = money leaving the account)', () => {
  it('checking (asset): a purchase lowers the balance, so going back in time adds it; a deposit is negative', () => {
    const r = bal(reconstructBalances({ group: 'cash', current: 800 }, [
      { date: '2026-11-09', amount: 50 },   // spent 50 on the 9th
      { date: '2026-11-08', amount: -300 }, // paycheck 300 on the 8th
      { date: '2026-11-10', amount: 20 },   // spent 20 today
    ], '2026-11-07', TODAY));
    expect(r['2026-11-10']).toBe(800);
    expect(r['2026-11-09']).toBe(820);  // before today's 20
    expect(r['2026-11-08']).toBe(870);  // before the 9th's 50
    expect(r['2026-11-07']).toBe(570);  // before the paycheck
  });

  it('credit card (liability, balance = amount owed): a purchase raises what is owed, so going back SUBTRACTS it', () => {
    const r = bal(reconstructBalances({ group: 'credit', current: 500 }, [
      { date: '2026-11-09', amount: 120 },  // purchase
      { date: '2026-11-08', amount: -200 }, // payment to the card
    ], '2026-11-07', TODAY));
    expect(r['2026-11-10']).toBe(500);
    expect(r['2026-11-09']).toBe(500);
    expect(r['2026-11-08']).toBe(380);   // owed before the purchase
    expect(r['2026-11-07']).toBe(580);   // owed before the payment
  });

  it('loan (liability): a payment (negative amount) lowers what is owed, so going back adds it', () => {
    const r = bal(reconstructBalances({ group: 'loans', current: 9000 }, [{ date: '2026-11-05', amount: -250 }], '2026-11-04', TODAY));
    expect(r['2026-11-05']).toBe(9000);
    expect(r['2026-11-04']).toBe(9250);
  });

  it('investment (asset): a contribution (negative amount) raised the balance, so going back subtracts it', () => {
    const r = bal(reconstructBalances({ group: 'investments', current: 10000 }, [{ date: '2026-11-06', amount: -500 }, { date: '2026-11-08', amount: 100 }], '2026-11-05', TODAY));
    expect(r['2026-11-09']).toBe(10000);
    expect(r['2026-11-07']).toBe(10100);
    expect(r['2026-11-05']).toBe(9600);
    expect(balanceEffect('retirement', 100)).toBe(-100);
  });

  it('ignores pending transactions and ones older than the window; counts none twice', () => {
    const r = bal(reconstructBalances({ group: 'cash', current: 100 }, [
      { date: '2026-11-09', amount: 40, pending: true },
      { date: '2026-11-01', amount: 999 }, // before start: part of the balance at the start
    ], '2026-11-05', TODAY));
    expect(Object.values(r).every((v) => v === 100)).toBe(true);
    expect(Object.keys(r)).toHaveLength(6);
  });

  it('an account with no transactions is flat at its current balance', () => {
    expect(reconstructBalances({ group: 'cash', current: 42 }, [], '2026-11-08', TODAY).map((p) => p.balance)).toEqual([42, 42, 42]);
  });
});

describe('buildHistory: daily net worth, assets, liabilities and groups', () => {
  const accounts = [
    { id: 'chk', group: 'cash', current: 1000 },
    { id: 'cc', group: 'credit', current: 400 },
    { id: 'hid', group: 'cash', current: 5000, hidden: true },
  ];
  const txs = [
    { accountId: 'chk', date: '2026-11-09', amount: 100 },
    { accountId: 'cc', date: '2026-11-08', amount: 150 },
    { accountId: 'chk', date: '2026-11-08', amount: -500 },
    { accountId: 'hid', date: '2026-10-01', amount: 7 },        // hidden: ignored entirely, also for the start date
    { accountId: 'chk', date: '2026-11-09', amount: 77, pending: true },
  ];

  it('rolls accounts up, from the earliest posted visible transaction to today', () => {
    const h = buildHistory(accounts, txs, TODAY);
    expect(h.points[0].date).toBe('2026-11-08');
    expect(h.points.at(-1)!.date).toBe(TODAY);
    expect(h.points).toHaveLength(3);
    const by = Object.fromEntries(h.points.map((p) => [p.date, p]));
    expect(by['2026-11-10']).toMatchObject({ netWorth: 600, assets: 1000, liabilities: 400, groups: { cash: 1000, credit: 400 } });
    expect(by['2026-11-09']).toMatchObject({ assets: 1000, liabilities: 400 });          // the 9th's spend is inside the 9th
    expect(by['2026-11-08']).toMatchObject({ assets: 1100, liabilities: 400, netWorth: 700 });
  });

  it('is empty without posted transactions, and caps the window', () => {
    expect(buildHistory(accounts, [{ accountId: 'chk', date: '2026-11-09', amount: 1, pending: true }], TODAY).points).toEqual([]);
    const old = buildHistory([{ id: 'a', group: 'cash', current: 10 }], [{ accountId: 'a', date: '2020-01-01', amount: 1 }, { accountId: 'a', date: '2026-11-01', amount: 1 }], TODAY, 730);
    expect(old.points[0].date).toBe('2026-11-01');
    expect(old.points.length).toBe(10);
  });

  it('flags investment accounts, whose market moves transactions cannot explain', () => {
    expect(buildHistory([{ id: 'i', group: 'investments', current: 1 }], [], TODAY).hasInvestments).toBe(true);
    expect(buildHistory([{ id: 'i', group: 'cash', current: 1 }], [], TODAY).hasInvestments).toBe(false);
  });
});

describe('mergeSeries: a real snapshot always wins; estimates fill before it and in gaps', () => {
  const est = ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06'].map((date, i) => ({ date, netWorth: 100 + i }));
  const real = [{ date: '2026-11-04', netWorth: 999 }, { date: '2026-11-06', netWorth: 888 }];

  it('keeps real values, marks the rest estimated, orders by date', () => {
    const m = mergeSeries(real, est, '2026-11-10', null);
    expect(m.map((p) => p.date)).toEqual(est.map((p) => p.date));
    expect(m.find((p) => p.date === '2026-11-04')).toEqual({ date: '2026-11-04', value: 999 });
    expect(m.find((p) => p.date === '2026-11-06')).toEqual({ date: '2026-11-06', value: 888 });
    expect(m.find((p) => p.date === '2026-11-05')).toEqual({ date: '2026-11-05', value: 104, estimated: true });
    expect(m.filter((p) => p.estimated).map((p) => p.date)).toEqual(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-05']);
  });

  it('respects the range start and leaves today to the live value', () => {
    const m = mergeSeries([{ date: '2026-11-10', netWorth: 5 }], [...est, { date: '2026-11-10', netWorth: 1 }], '2026-11-10', '2026-11-03');
    expect(m[0].date).toBe('2026-11-03');
    expect(m.some((p) => p.date === '2026-11-10')).toBe(false);
  });

  it('with no snapshots the whole history is estimated; with no estimate only snapshots remain', () => {
    expect(mergeSeries([], est, '2026-11-10', null).every((p) => p.estimated)).toBe(true);
    expect(mergeSeries(real, [], '2026-11-10', null)).toEqual(real.map((r) => ({ date: r.date, value: r.netWorth })));
  });
});
