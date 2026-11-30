export type Kind = 'spend' | 'income' | 'transfer';
export type Group = 'cash' | 'investments' | 'retirement' | 'credit' | 'loans' | 'other';

export interface CategoryDef { key: string; label: string; kind: Kind }

export const CATEGORIES: CategoryDef[] = [
  { key: 'groceries', label: 'Groceries', kind: 'spend' },
  { key: 'dining', label: 'Dining out', kind: 'spend' },
  { key: 'transport', label: 'Transport', kind: 'spend' },
  { key: 'shopping', label: 'Shopping', kind: 'spend' },
  { key: 'bills', label: 'Bills & utilities', kind: 'spend' },
  { key: 'home', label: 'Home', kind: 'spend' },
  { key: 'health', label: 'Health', kind: 'spend' },
  { key: 'personal', label: 'Personal care', kind: 'spend' },
  { key: 'entertainment', label: 'Entertainment', kind: 'spend' },
  { key: 'travel', label: 'Travel', kind: 'spend' },
  { key: 'services', label: 'Services', kind: 'spend' },
  { key: 'giving', label: 'Gifts & giving', kind: 'spend' },
  { key: 'fees', label: 'Fees', kind: 'spend' },
  { key: 'loans', label: 'Loan payments', kind: 'spend' },
  { key: 'other', label: 'Other', kind: 'spend' },
  { key: 'income', label: 'Income', kind: 'income' },
  { key: 'transfer', label: 'Transfer', kind: 'transfer' },
];

const BY_KEY = new Map(CATEGORIES.map((c) => [c.key, c]));
/**
 * Built-in-only helpers. Route and sync code must NOT use these for anything a user can set: use the environment's
 * `CategorySet` (below, loaded by `loadCategories`) so custom categories are recognised.
 */
export const isCategoryKey = (k: string): boolean => BY_KEY.has(k);
export const categoryLabel = (k: string): string => BY_KEY.get(k)?.label ?? 'Other';
export const SPEND_CATEGORIES = CATEGORIES.filter((c) => c.kind === 'spend');

export const CUSTOM_LABEL_MAX = 32;
export const CUSTOM_CATEGORY_CAP = 50;
export type CustomKind = 'spend' | 'income';
export interface CustomCategoryDef { key: string; label: string; kind: CustomKind }
export type CategoryEntry = CategoryDef & { custom: boolean; required: boolean };

/** Per-environment changes to a built-in category: a new label, or deleted (its data moved to `reassignTo`). */
export interface BuiltinOverride { label?: string; deleted?: true; reassignTo?: string }
export type BuiltinOverrides = Record<string, BuiltinOverride>;

/** The app depends on these (spending fallback, income totals, transfer exclusion): they can be renamed, never deleted. */
export const REQUIRED_KEYS: ReadonlySet<string> = new Set(['other', 'income', 'transfer']);

/** Case-insensitive, trimmed form used to compare labels. */
export const labelKey = (label: string): string => label.trim().toLowerCase();

/**
 * The categories one environment can use: the built-ins (minus the ones it deleted, with its renames) plus its own custom
 * ones. Resolves keys to labels and kinds and answers "is this key valid here?" (a key of another environment, or a
 * deleted built-in, is simply unknown).
 */
export class CategorySet {
  readonly all: CategoryEntry[];
  /** Built-ins this environment deleted, with their default labels. */
  readonly deleted: CategoryEntry[];
  private readonly byKey = new Map<string, CategoryEntry>();
  constructor(custom: CustomCategoryDef[] = [], readonly overrides: BuiltinOverrides = {}) {
    const sorted = [...custom].sort((a, b) => a.label.localeCompare(b.label));
    const builtin = CATEGORIES.map((c) => ({ ...c, label: overrides[c.key]?.label ?? c.label, custom: false, required: REQUIRED_KEYS.has(c.key) }));
    this.all = [
      ...builtin.filter((c) => !overrides[c.key]?.deleted),
      ...sorted.map((c) => ({ key: c.key, label: c.label, kind: c.kind as Kind, custom: true, required: false })),
    ];
    this.deleted = CATEGORIES.filter((c) => overrides[c.key]?.deleted && !REQUIRED_KEYS.has(c.key)).map((c) => ({ ...c, custom: false, required: false }));
    for (const c of this.all) this.byKey.set(c.key, c);
  }
  get customList(): CategoryEntry[] { return this.all.filter((c) => c.custom); }
  get spend(): CategoryEntry[] { return this.all.filter((c) => c.kind === 'spend'); }
  isKey(k: unknown): k is string { return typeof k === 'string' && this.byKey.has(k); }
  isSpendKey(k: unknown): k is string { return typeof k === 'string' && this.byKey.get(k)?.kind === 'spend'; }
  get(k: string): CategoryEntry | undefined { return this.byKey.get(k); }
  label(k: string): string { return this.byKey.get(k)?.label ?? 'Other'; }
  /** A deleted built-in still has its original kind, so a stray document keeps bucketing correctly. */
  kind(k: string): Kind { return this.byKey.get(k)?.kind ?? BY_KEY.get(k)?.kind ?? 'spend'; }
  /** A category key that is valid here: `k` itself, else (a deleted built-in) its recorded target, following chains, finally `other`. */
  resolve(k: string): string {
    let cur = k;
    for (let i = 0; i < 25 && !this.isKey(cur); i++) {
      const next = this.overrides[cur]?.reassignTo;
      if (!next) break;
      cur = next;
    }
    return this.isKey(cur) ? cur : 'other';
  }
  /** A label already taken (by a visible built-in or custom category), ignoring `exceptKey`. */
  labelTaken(label: string, exceptKey?: string): boolean {
    const l = labelKey(label);
    return this.all.some((c) => c.key !== exceptKey && labelKey(c.label) === l);
  }
}

/** A set with only the built-ins (tests, and callers that have no environment). */
export const BUILTIN_SET = new CategorySet();

const PRIMARY_MAP: Record<string, string> = {
  TRANSPORTATION: 'transport',
  GENERAL_MERCHANDISE: 'shopping',
  RENT_AND_UTILITIES: 'bills',
  HOME_IMPROVEMENT: 'home',
  MEDICAL: 'health',
  PERSONAL_CARE: 'personal',
  ENTERTAINMENT: 'entertainment',
  TRAVEL: 'travel',
  GENERAL_SERVICES: 'services',
  GOVERNMENT_AND_NON_PROFIT: 'giving',
  BANK_FEES: 'fees',
  LOAN_PAYMENTS: 'loans',
  INCOME: 'income',
  TRANSFER_IN: 'transfer',
  TRANSFER_OUT: 'transfer',
};

/** Plaid personal finance category -> our category key. */
export function mapCategory(primary?: string | null, detailed?: string | null): string {
  const p = (primary ?? '').toUpperCase();
  const d = (detailed ?? '').toUpperCase();
  if (p === 'FOOD_AND_DRINK') return d === 'FOOD_AND_DRINK_GROCERIES' ? 'groceries' : 'dining';
  if (p === 'LOAN_PAYMENTS' && d === 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT') return 'transfer';
  return PRIMARY_MAP[p] ?? 'other';
}

export function kindOf(category: string): Kind {
  return BY_KEY.get(category)?.kind ?? 'spend';
}

const RETIREMENT_SUBTYPES = new Set([
  '401k', '401a', '403b', '457b', 'ira', 'roth', 'roth 401k', 'sep ira', 'simple ira',
  'pension', 'retirement', 'keogh', 'thrift savings plan',
]);

export function accountGroup(type?: string | null, subtype?: string | null): Group {
  switch ((type ?? '').toLowerCase()) {
    case 'depository': return 'cash';
    case 'credit': return 'credit';
    case 'loan': return 'loans';
    case 'investment':
      return RETIREMENT_SUBTYPES.has((subtype ?? '').toLowerCase()) ? 'retirement' : 'investments';
    default: return 'other';
  }
}

export const LIABILITY_GROUPS: ReadonlySet<Group> = new Set<Group>(['credit', 'loans']);
export const GROUP_ORDER: Group[] = ['cash', 'investments', 'retirement', 'credit', 'loans', 'other'];
export const GROUP_LABELS: Record<Group, string> = {
  cash: 'Cash', investments: 'Investments', retirement: 'Retirement',
  credit: 'Credit cards', loans: 'Loans', other: 'Other',
};

/** Stable Firestore-safe document id for a merchant rule. */
export function normalizeMerchant(name?: string | null): string {
  return (name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100);
}
