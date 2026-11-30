import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Transaction as PlaidTx } from 'plaid';
import { buildTransactionDoc } from './lib/sync';
import { confidenceLabel, pfcDetailedLabel, pfcPath, pfcPrimaryLabel } from './lib/pfcLabels';
import { makeWorld, resetWorld, type World } from './testing/world';
import { restoreEnv, saveEnv } from './testHelpers';

const plaidTx = (over: Record<string, unknown> = {}) => ({
  transaction_id: 't1', account_id: 'a1', date: '2026-11-20', name: 'COSTCO GAS', merchant_name: 'Costco', amount: 41.2, pending: false,
  iso_currency_code: 'USD', original_description: 'COSTCO GAS #1234 SEATTLE WA', authorized_date: '2026-11-19',
  authorized_datetime: '2026-11-19T10:00:00Z', datetime: '2026-11-20T08:00:00Z', payment_channel: 'in store',
  location: { address: '1 Main St', city: 'Seattle', region: 'WA', postal_code: '98101', country: 'US', store_number: '1234', lat: 47.6, lon: -122.3 },
  website: 'costco.com', merchant_entity_id: 'ent_1', check_number: null, transaction_code: null, pending_transaction_id: 'p1',
  payment_meta: { reference_number: 'r', payee: 'x', ppd_id: 'secret', payment_processor: 'p' },
  account_owner: 'Someone', logo_url: null,
  counterparties: [{ name: 'Costco', type: 'merchant', website: 'costco.com', logo_url: 'https://plaid-merchant-logos.plaid.com/c.png', confidence_level: 'VERY_HIGH', entity_id: 'e' }],
  personal_finance_category: { primary: 'TRANSPORTATION', detailed: 'TRANSPORTATION_GAS', confidence_level: 'HIGH' },
  ...over,
}) as unknown as PlaidTx;

describe('buildTransactionDoc stores Plaid details', () => {
  it('keeps the allow-listed fields and drops payment_meta, coordinates and account_owner', () => {
    const d = buildTransactionDoc(plaidTx(), { envId: 'e', itemId: 'i' });
    expect(d).toMatchObject({
      originalDescription: 'COSTCO GAS #1234 SEATTLE WA', authorizedDate: '2026-11-19', authorizedDatetime: '2026-11-19T10:00:00Z',
      datetime: '2026-11-20T08:00:00Z', paymentChannel: 'in store', website: 'costco.com', merchantEntityId: 'ent_1',
      pfcConfidence: 'HIGH', pendingTransactionId: 'p1', isoCurrencyCode: 'USD',
      location: { address: '1 Main St', city: 'Seattle', region: 'WA', postalCode: '98101', country: 'US', storeNumber: '1234' },
      counterparties: [{ name: 'Costco', type: 'merchant', website: 'costco.com', logoUrl: 'https://plaid-merchant-logos.plaid.com/c.png', confidenceLevel: 'VERY_HIGH' }],
    });
    const json = JSON.stringify(d);
    for (const bad of ['payment_meta', 'ppd_id', 'secret', 'lat', 'lon', '47.6', 'account_owner', 'Someone', 'entity_id']) expect(json, bad).not.toContain(bad);
    expect(d).not.toHaveProperty('checkNumber'); // null in, absent out
  });

  it('omits missing fields and refuses non-http website links', () => {
    const d = buildTransactionDoc(plaidTx({ original_description: null, location: {}, counterparties: [], website: 'javascript:alert(1)', payment_channel: undefined }), { envId: 'e', itemId: 'i' });
    for (const k of ['originalDescription', 'location', 'counterparties', 'website', 'paymentChannel']) expect(d, k).not.toHaveProperty(k);
  });
});

describe('PFC labels', () => {
  it('maps documented codes and falls back to title case', () => {
    expect(pfcDetailedLabel('TRANSPORTATION_GAS', 'TRANSPORTATION')).toBe('Gas');
    expect(pfcDetailedLabel('GENERAL_MERCHANDISE_SUPERSTORES', 'GENERAL_MERCHANDISE')).toBe('Superstores');
    expect(pfcDetailedLabel('FOOD_AND_DRINK_GROCERIES')).toBe('Groceries');
    expect(pfcDetailedLabel('TRAVEL_SOMETHING_NEW', 'TRAVEL')).toBe('Something new');
    expect(pfcDetailedLabel('WEIRD_CODE')).toBe('Weird code');
    expect(pfcDetailedLabel(null)).toBeNull();
    expect(pfcPrimaryLabel('FOOD_AND_DRINK')).toBe('Food & drink');
    expect(pfcPath('TRANSPORTATION', 'TRANSPORTATION_GAS')).toBe('Transportation › Gas');
    expect(pfcPath('OTHER', null)).toBe('Other');
    expect(confidenceLabel('HIGH')).toBe('High confidence');
    expect(confidenceLabel('UNKNOWN')).toBeNull();
  });
});

describe('GET /api/transactions/:id', () => {
  let w: World;
  let alice: { cookie: string };
  let bob: { cookie: string };
  beforeAll(saveEnv);
  afterAll(() => { restoreEnv(); resetWorld(); });
  beforeEach(async () => {
    w = makeWorld();
    await w.env('envA', 'A'); await w.env('envB', 'B');
    await w.seedFinance('envA'); await w.seedFinance('envB');
    alice = await w.user('alice', { envA: 'member' });
    bob = await w.user('bob', { envB: 'member' });
  });
  afterEach(() => resetWorld());

  it('returns details, account mask and how it was categorized; other environments get 404', async () => {
    const a = w.repo('envA');
    await a.transactions.merge('envA-tx', { ...(buildTransactionDoc(plaidTx(), { envId: 'envA', itemId: 'i' }) as object), accountId: 'envA-acct', category: 'transport', kind: 'spend' } as never);
    const res = await w.get('/api/transactions/envA-tx', alice.cookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: 'envA-tx', accountName: 'Checking envA', accountMask: '0001', categorizedBy: 'plaid',
      originalDescription: 'COSTCO GAS #1234 SEATTLE WA', paymentChannel: 'in store', website: 'costco.com',
      plaidCategory: { primary: 'Transportation', detailed: 'Gas', path: 'Transportation › Gas', confidence: 'High confidence' },
      location: { city: 'Seattle', storeNumber: '1234' }, counterparties: [{ name: 'Costco' }],
    });
    expect(JSON.stringify(res.body)).not.toMatch(/ppd_id|payment_meta|"lat"/);

    await a.merchantRules.set('costco', { category: 'transport', updatedAt: 'x' });
    expect((await w.get('/api/transactions/envA-tx', alice.cookie)).body.categorizedBy).toBe('rule');
    await w.send('patch', '/api/transactions/envA-tx', alice.cookie, { category: 'shopping' });
    expect((await w.get('/api/transactions/envA-tx', alice.cookie)).body.categorizedBy).toBe('user');

    expect((await w.get('/api/transactions/envA-tx', bob.cookie)).status).toBe(404);
    expect((await w.get('/api/transactions/envB-tx', alice.cookie)).status).toBe(404);
    expect((await w.get('/api/transactions/envB-tx', bob.cookie)).status).toBe(200);
  });

  it('a transaction without details still answers with nulls', async () => {
    const res = await w.get('/api/transactions/envA-tx', alice.cookie);
    expect(res.body).toMatchObject({ originalDescription: null, location: null, counterparties: [], plaidCategory: null, categorizedBy: 'plaid' });
  });
});
