export type Group = 'cash' | 'investments' | 'retirement' | 'credit' | 'loans' | 'other';
export type ItemStatus = 'ok' | 'login_required' | 'error';
export type Range = '1M' | '3M' | '1Y' | 'ALL';

export interface Summary {
  netWorth: number;
  assets: number;
  liabilities: number;
  delta: number;
  deltaLabel: string;
  /** `estimated`: reconstructed from transactions (no real snapshot that day). */
  series: { date: string; value: number; estimated?: true }[];
  /** Present when the series has estimated days: where the real history starts, and whether investment market moves are missing. */
  estimate: { until: string; hasInvestments: boolean } | null;
  groups: { group: Group; label: string; total: number; count: number; subtitle: string }[];
  lastSyncAt: string | null;
  hasAccounts: boolean;
}

export interface Account {
  id: string;
  itemId: string;
  institutionName: string;
  name: string;
  officialName: string | null;
  mask: string | null;
  type: string;
  subtype: string | null;
  group: Group;
  current: number | null;
  available: number | null;
  limit: number | null;
  currency: string;
  hidden: boolean;
}
export interface AccountItem {
  id: string;
  institutionName: string;
  status: ItemStatus;
  error: string | null;
  lastSyncAt: string | null;
  newAccountsAvailable: boolean;
}
export interface AccountsResponse {
  groups: { group: Group; label: string; total: number; accounts: Account[] }[];
  items: AccountItem[];
}

export interface Tx {
  id: string;
  date: string;
  name: string;
  merchantName: string | null;
  amount: number;
  category: string;
  categoryLabel: string;
  kind: 'spend' | 'income' | 'transfer';
  pending: boolean;
  logoUrl: string | null;
  accountId: string;
  accountName: string;
  userCategory: boolean;
}
export interface TxDetail extends Tx {
  accountMask: string | null;
  categorizedBy: 'plaid' | 'rule' | 'user';
  plaidCategory: { primary: string | null; detailed: string | null; path: string | null; confidence: string | null } | null;
  originalDescription: string | null;
  authorizedDate: string | null;
  paymentChannel: string | null;
  location: { address?: string; city?: string; region?: string; postalCode?: string; country?: string; storeNumber?: string } | null;
  website: string | null;
  counterparties: { name: string; type?: string; website?: string; logoUrl?: string; confidenceLevel?: string }[];
  checkNumber: string | null;
  transactionCode: string | null;
}
export interface TxPage {
  days: { date: string; label: string; items: Tx[] }[];
  nextCursor: string | null;
  /** First page only: over the whole filtered set. */
  totals: { count: number; spent: number; earned: number } | null;
}
export interface TxFacets {
  merchants: { key: string; label: string; count: number }[];
  accounts: { id: string; name: string; mask: string | null; institutionName: string }[];
}

export interface BudgetCategory {
  key: string;
  label: string;
  limit: number | null;
  spent: number;
  over: boolean;
}
export interface Budgets {
  limit: number;
  spent: number;
  left: number;
  pct: number;
  daysLeft: number;
  categories: BudgetCategory[];
}

export interface Cashflow {
  asOf: string;
  horizonDate: string;
  cashNow: number;
  projected: number;
  bills: number;
  paydays: number;
  upcoming: { date: string; description: string; amount: number; direction: 'in' | 'out' }[];
  weekly: { weekStart: string; value: number; projected: boolean }[];
}

export interface Category {
  key: string;
  label: string;
  /** Present on custom categories only. Built-ins: income and transfer by key, everything else spending. */
  kind?: 'spend' | 'income' | 'transfer';
  custom?: boolean;
  /** other, income and transfer: can be renamed, never deleted. */
  required?: boolean;
  /** Only in the includeDeleted listing: a built-in this household deleted (label is the default). */
  deleted?: boolean;
}

export const catKind = (c: Pick<Category, 'key' | 'kind'>): 'spend' | 'income' | 'transfer' =>
  c.kind ?? (c.key === 'income' ? 'income' : c.key === 'transfer' ? 'transfer' : 'spend');
export const isSpendCat = (c: Pick<Category, 'key' | 'kind'>) => catKind(c) === 'spend';

export interface CategoryUsage { transactions: number; rules: number; budget: boolean; recurring: number }

export type RecurringStatus = 'paid' | 'due_soon' | 'upcoming' | 'overdue';
export interface RecurringItem {
  id: string;
  name: string;
  amount: number;
  dayOfMonth: number;
  category: string;
  categoryLabel: string;
  matchMerchant: string | null;
  active: boolean;
  dueDate: string;
  status: RecurringStatus;
  paidTxId: string | null;
  paidDate: string | null;
}
export interface DetectedStream {
  streamId: string;
  description: string;
  averageAmount: number;
  frequency: string;
  predictedNextDate: string | null;
  lastDate: string | null;
}
export interface RecurringCosts {
  month: string;
  totalMonthly: number;
  paidCount: number;
  paidAmount: number;
  upcomingCount: number;
  upcomingAmount: number;
  items: RecurringItem[];
  detected: DetectedStream[];
}

export type GoalPace = 'ahead' | 'on_track' | 'behind' | 'done' | 'no_date';
export interface Goal {
  id: string;
  name: string;
  targetAmount: number;
  targetDate: string | null;
  source: 'accounts' | 'manual';
  accountIds: string[];
  current: number;
  pct: number;
  remaining: number;
  monthlyNeeded: number | null;
  expectedPct: number | null;
  pace: GoalPace;
  projectedDate: string | null;
  countOnlyNew: boolean;
  manualAmount: number;
  createdAt: string;
}
export interface GoalsResponse {
  goals: Goal[];
  summary: { totalSaved: number; totalTarget: number; onTrack: number; behind: number };
}

export type Role = 'admin' | 'member';
export interface AuthUser {
  id: string; username: string; displayName: string; initials: string;
  platformOwner: boolean;
  /** Active environment (null: none, so no data) and the user's role in it. */
  envId: string | null;
  role: Role | null;
}
export type PlaidMode = 'sandbox' | 'production';
/** `plaidAvailable`: the server has Plaid credentials for this environment's mode (production needs its own secret). */
export interface EnvSummary { id: string; name: string; role: Role; plaidMode: PlaidMode; plaidAvailable: boolean }
export interface Me {
  authenticated: true; user: AuthUser; mustChangePassword: boolean;
  environment: EnvSummary | null; environments: EnvSummary[];
}
export interface Person {
  id: string; username: string; displayName: string; role: Role;
  totpEnabled: boolean; disabled: boolean; lastLoginAt: string | null; createdAt: string;
  /** How many OTHER environments this person belongs to (password/MFA reset is then platform-owner only). */
  otherEnvironments: number;
}
export interface PlatformEnv {
  id: string; name: string; createdAt: string; memberCount: number;
  plaidMode: PlaidMode; hasItems: boolean;
  admins: { id: string; displayName: string; username: string }[];
}
