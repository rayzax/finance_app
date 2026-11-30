import { db, rawCol, type AccountDoc, type CategoryDoc, type FinanceCollection, type GoalDoc, type ItemDoc, type RecurringCostDoc, type TransactionDoc } from './db';

/**
 * Environment-scoped repository. This is the ONLY way route and sync code reaches finance data:
 *
 *   - every query starts from `where('envId', '==', envId)`;
 *   - every write stamps `envId`, and refuses to overwrite a document that belongs to another environment;
 *   - every lookup by id verifies the document's `envId` and answers "missing" otherwise (routes turn that into 404);
 *   - collections keyed by something that is not globally unique (daily snapshots by date, merchant rules by merchant,
 *     settings by name) use document ids `<envId>__<key>`, so two households can never collide.
 *
 * Environment ids are lowercase hex (or the fixed id `home`), so `__` never appears inside one.
 */
export const ID_SEP = '__';

export class EnvMismatchError extends Error {
  constructor(collection: string, id: string) {
    super(`env_mismatch:${collection}/${id}`);
  }
}

type Doc<T> = T & { id: string };
export interface SnapshotDoc { envId: string; date: string; netWorth: number; assets: number; liabilities: number; groups: Record<string, number>; balances: Record<string, number> }
export interface SettingDoc { envId: string; limits?: Record<string, number>; overrides?: Record<string, { label?: string; deleted?: true; reassignTo?: string }>; updatedAt?: string; history?: import('./history').HistoryDoc }
export interface MerchantRuleDoc { envId: string; category: string; updatedAt: string }
export interface RecurringStreamsDoc { envId: string; inflow: unknown[]; outflow: unknown[]; updatedAt: string }

export class ScopedCollection<T extends { envId: string }> {
  constructor(readonly name: FinanceCollection, readonly envId: string, private readonly prefixed = false) {}

  private raw() { return db().collection(this.name); }
  docId(key: string): string { return this.prefixed ? `${this.envId}${ID_SEP}${key}` : key; }
  keyOf(id: string): string { return this.prefixed ? id.slice(this.envId.length + ID_SEP.length) : id; }
  /** The base query: already filtered to this environment. Add where/orderBy/limit as needed. */
  query(): FirebaseFirestore.Query { return this.raw().where('envId', '==', this.envId); }
  /** Reference for a (logical) key. Use `get` / `set` / `merge` / `delete` for single docs; this is for batches. */
  ref(key: string): FirebaseFirestore.DocumentReference { return this.raw().doc(this.docId(key)); }
  stamp<D extends object>(data: D): D & { envId: string } { return { ...data, envId: this.envId }; }

  private own(snap: FirebaseFirestore.DocumentSnapshot): Doc<T> | undefined {
    if (!snap.exists) return undefined;
    const data = snap.data() as T;
    return data.envId === this.envId ? { ...data, id: this.keyOf(snap.id) } : undefined;
  }

  async get(key: string): Promise<Doc<T> | undefined> { return this.own(await this.ref(key).get()); }
  async list(): Promise<Doc<T>[]> {
    return (await this.query().get()).docs.map((d) => ({ ...(d.data() as T), id: this.keyOf(d.id) }));
  }
  /** Own docs by key, plus the keys that exist but belong to another environment (never touched by callers). */
  async getMany(keys: string[]): Promise<{ own: Map<string, T>; foreign: Set<string> }> {
    const own = new Map<string, T>();
    const foreign = new Set<string>();
    if (!keys.length) return { own, foreign };
    const snaps = await db().getAll(...keys.map((k) => this.ref(k)));
    snaps.forEach((s, i) => {
      if (!s.exists) return;
      const d = s.data() as T;
      if (d.envId === this.envId) own.set(keys[i], d); else foreign.add(keys[i]);
    });
    return { own, foreign };
  }

  /** Create or replace a document of this environment. Throws EnvMismatchError if the key belongs to another one. */
  async set(key: string, data: Omit<T, 'envId'>): Promise<void> {
    const ref = this.ref(key);
    const snap = await ref.get();
    if (snap.exists && (snap.data() as T).envId !== this.envId) throw new EnvMismatchError(this.name, key);
    await ref.set({ ...data, envId: this.envId });
  }
  async add(data: Omit<T, 'envId'>): Promise<string> {
    const ref = this.raw().doc();
    await ref.set({ ...data, envId: this.envId });
    return ref.id;
  }
  /** Merge fields into an existing document of this environment. False when it does not exist here. */
  async merge(key: string, patch: Partial<Omit<T, 'envId'>>): Promise<boolean> {
    const ref = this.ref(key);
    const snap = await ref.get();
    if (!this.own(snap)) return false;
    await ref.set(patch, { merge: true });
    return true;
  }
  async delete(key: string): Promise<boolean> {
    const ref = this.ref(key);
    if (!this.own(await ref.get())) return false;
    await ref.delete();
    return true;
  }
}

export class EnvRepo {
  readonly items: ScopedCollection<ItemDoc>;
  readonly accounts: ScopedCollection<AccountDoc>;
  readonly transactions: ScopedCollection<TransactionDoc>;
  readonly merchantRules: ScopedCollection<MerchantRuleDoc>;
  readonly snapshots: ScopedCollection<SnapshotDoc>;
  readonly recurring: ScopedCollection<RecurringStreamsDoc>;
  readonly settings: ScopedCollection<SettingDoc>;
  readonly recurringCosts: ScopedCollection<RecurringCostDoc>;
  readonly goals: ScopedCollection<GoalDoc>;
  readonly categories: ScopedCollection<CategoryDoc>;

  constructor(readonly envId: string) {
    if (!envId || typeof envId !== 'string' || envId.includes(ID_SEP)) throw new Error('EnvRepo needs a valid environment id');
    this.items = new ScopedCollection('items', envId);
    this.accounts = new ScopedCollection('accounts', envId);
    this.transactions = new ScopedCollection('transactions', envId);
    this.merchantRules = new ScopedCollection('merchantRules', envId, true);
    this.snapshots = new ScopedCollection('snapshots', envId, true);
    this.recurring = new ScopedCollection('recurring', envId);
    this.settings = new ScopedCollection('settings', envId, true);
    this.recurringCosts = new ScopedCollection('recurringCosts', envId);
    this.goals = new ScopedCollection('goals', envId);
    this.categories = new ScopedCollection('categories', envId);
  }
}

// ---- system-level item access (webhooks and the scheduler have no session) -----------------------------------------
/**
 * Resolve an item by its Plaid item id, with the environment it belongs to. Everything downstream (sync writes,
 * snapshots) then goes through `new EnvRepo(envId)`, so it inherits the item's environment. Items without an
 * `envId` (not yet migrated) are ignored rather than guessed.
 */
export async function findItemAnyEnv(itemId: string): Promise<{ envId: string; item: ItemDoc } | undefined> {
  const snap = await rawCol.items().doc(itemId).get();
  if (!snap.exists) return undefined;
  const item = snap.data() as ItemDoc;
  return typeof item.envId === 'string' && item.envId ? { envId: item.envId, item } : undefined;
}

/** Every item across all environments, for the scheduled sync. */
export async function listAllItems(): Promise<{ id: string; envId: string }[]> {
  const snap = await rawCol.items().get();
  return snap.docs
    .map((d) => ({ id: d.id, envId: (d.data() as ItemDoc).envId }))
    .filter((x): x is { id: string; envId: string } => typeof x.envId === 'string' && !!x.envId);
}

export async function countEnvItems(envId: string): Promise<number> {
  return (await rawCol.items().where('envId', '==', envId).get()).size;
}
