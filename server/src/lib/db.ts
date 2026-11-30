import { Firestore } from '@google-cloud/firestore';
import { getConfig } from './config';
import type { PlaidMode } from './plaid';

let fs: Firestore | undefined;
export function db(): Firestore {
  if (!fs) {
    const cfg = getConfig();
    fs = new Firestore({
      databaseId: process.env.FIRESTORE_DATABASE || 'finance',
      ...(cfg.projectId ? { projectId: cfg.projectId } : {}),
      ignoreUndefinedProperties: true,
    });
  }
  return fs;
}

/** Tests inject an in-memory Firestore here (see testing/fakeFirestore.ts). Pass null to go back to the real one. */
export function setFirestoreForTests(f: unknown): void {
  fs = (f ?? undefined) as Firestore | undefined;
}

/** Every collection that holds one household's data. Each document carries an `envId`. */
export const FINANCE_COLLECTIONS = [
  'items', 'accounts', 'transactions', 'merchantRules', 'snapshots', 'recurring', 'settings', 'recurringCosts', 'goals', 'categories',
] as const;
export type FinanceCollection = (typeof FINANCE_COLLECTIONS)[number];

/**
 * Raw, UNSCOPED collection handles. Finance data must be reached through `EnvRepo` (lib/envRepo.ts), which adds the
 * environment filter structurally; routes never import this (a test enforces it). It is for the repository itself,
 * the migration, and the Plaid webhook / scheduled sync, which have no session and resolve the env from the item.
 */
export const rawCol = {
  items: () => db().collection('items'),
  accounts: () => db().collection('accounts'),
  transactions: () => db().collection('transactions'),
  merchantRules: () => db().collection('merchantRules'),
  snapshots: () => db().collection('snapshots'),
  recurring: () => db().collection('recurring'),
  settings: () => db().collection('settings'),
  recurringCosts: () => db().collection('recurringCosts'),
  goals: () => db().collection('goals'),
  categories: () => db().collection('categories'),
  users: () => db().collection('users'),
  usernames: () => db().collection('usernames'),
  environments: () => db().collection('environments'),
  adminAudit: () => db().collection('adminAudit'),
};

export type ItemStatus = 'ok' | 'login_required' | 'error';

export interface ItemDoc {
  /** The environment (household) that owns this document. */
  envId: string;
  institutionId?: string;
  institutionName: string;
  /** Which Plaid environment holds this item. Set at exchange time; authoritative for sync, removal and webhooks. Missing = sandbox (legacy). */
  plaidMode?: PlaidMode;
  accessTokenEnc: string;
  cursor?: string | null;
  status: ItemStatus;
  error: string | null;
  newAccountsAvailable?: boolean;
  createdAt: string;
  lastSyncAt: string | null;
}

export interface AccountDoc {
  /** The environment (household) that owns this document. */
  envId: string;
  itemId: string;
  institutionName: string;
  name: string;
  officialName: string | null;
  mask: string | null;
  type: string;
  subtype: string | null;
  group: string;
  current: number;
  available: number | null;
  limit: number | null;
  currency: string;
  hidden: boolean;
  updatedAt: string;
}

export interface TransactionDoc {
  /** The environment (household) that owns this document. */
  envId: string;
  itemId: string;
  accountId: string;
  date: string;
  month: string;
  name: string;
  merchantName: string | null;
  amount: number;
  pfcPrimary: string | null;
  pfcDetailed: string | null;
  category: string;
  userCategory: string | null;
  kind: 'spend' | 'income' | 'transfer';
  pending: boolean;
  logoUrl: string | null;
  updatedAt: string;
  // Details from Plaid, stored when present (a sync update fills them in on older documents). Deliberately NOT stored:
  // payment_meta (account / routing data), latitude / longitude.
  originalDescription?: string;
  authorizedDate?: string;
  authorizedDatetime?: string;
  datetime?: string;
  paymentChannel?: string;
  location?: TransactionLocation;
  website?: string;
  merchantEntityId?: string;
  pfcConfidence?: string;
  counterparties?: TransactionCounterparty[];
  checkNumber?: string;
  transactionCode?: string;
  pendingTransactionId?: string;
  isoCurrencyCode?: string;
}

export interface TransactionLocation { address?: string; city?: string; region?: string; postalCode?: string; country?: string; storeNumber?: string }
export interface TransactionCounterparty { name: string; type?: string; website?: string; logoUrl?: string; confidenceLevel?: string }

export interface RecurringCostDoc {
  /** The environment (household) that owns this document. */
  envId: string;
  name: string;
  amount: number;
  dayOfMonth: number;
  category: string;
  matchMerchant: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CategoryDoc {
  /** The environment (household) that owns this document. */
  envId: string;
  /** `c_<random>`: can never equal a built-in key. Also the document id. */
  key: string;
  label: string;
  kind: 'spend' | 'income';
  createdAt: string;
  createdBy: string;
}

export interface GoalDoc {
  /** The environment (household) that owns this document. */
  envId: string;
  name: string;
  targetAmount: number;
  targetDate: string | null;
  source: 'accounts' | 'manual';
  accountIds: string[];
  /** Sum of the linked accounts' balances when "count only new savings" was chosen; null otherwise. */
  startingBalance: number | null;
  manualAmount: number;
  contributions: { date: string; amount: number }[];
  createdAt: string;
  archived: boolean;
}

/** Delete every doc matching a query in batches of <=400. */
export async function deleteQuery(q: FirebaseFirestore.Query): Promise<number> {
  let total = 0;
  for (;;) {
    const snap = await q.limit(400).get();
    if (snap.empty) return total;
    const batch = db().batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    total += snap.size;
  }
}
