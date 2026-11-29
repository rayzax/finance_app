import { randomBytes } from 'node:crypto';
import { FieldPath } from '@google-cloud/firestore';

/**
 * A small in-memory stand-in for the parts of Firestore the app uses (collections, queries with where/orderBy/limit/
 * startAfter, doc get/set/update/delete, batches, getAll, transactions). Test-only: lets the real routes, repository
 * and migration run under Vitest without the emulator. Mirrors the behaviours that matter here: queries skip docs that
 * lack a filtered or ordered field, `set({merge})` merges maps, and a batch over 500 operations is an error.
 */
type Data = Record<string, unknown>;
type Op = '==' | '!=' | '>' | '>=' | '<' | '<=' | 'in';
interface Filter { field: string; op: Op; value: unknown }
interface Order { field: string; dir: 'asc' | 'desc' }

const clone = <T>(v: T): T => structuredClone(v);
const strip = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, strip(x)]));
  return v;
};
const getPath = (d: Data, path: string): unknown => path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Data)[k] : undefined), d);
const isPlain = (v: unknown): v is Data => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
function deepMerge(a: Data, b: Data): Data {
  const out: Data = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = isPlain(v) && isPlain(out[k]) ? deepMerge(out[k] as Data, v) : v;
  return out;
}
const cmp = (a: unknown, b: unknown): number => (a === b ? 0 : (a as never) < (b as never) ? -1 : 1);
const fieldName = (f: string | FieldPath) => (f instanceof FieldPath ? '__name__' : f);

class Store {
  colls = new Map<string, Map<string, Data>>();
  coll(name: string) {
    let c = this.colls.get(name);
    if (!c) this.colls.set(name, (c = new Map()));
    return c;
  }
}

class DocSnap {
  constructor(readonly ref: DocRef, private readonly raw: Data | undefined) {}
  get id() { return this.ref.id; }
  get exists() { return this.raw !== undefined; }
  data() { return this.raw ? clone(this.raw) : undefined; }
}

class QuerySnap {
  constructor(readonly docs: DocSnap[]) {}
  get empty() { return this.docs.length === 0; }
  get size() { return this.docs.length; }
  forEach(fn: (d: DocSnap) => void) { this.docs.forEach(fn); }
}

class DocRef {
  constructor(private readonly store: Store, readonly parentName: string, readonly id: string) {}
  get path() { return `${this.parentName}/${this.id}`; }
  get raw(): Data | undefined { return this.store.coll(this.parentName).get(this.id); }
  async get() { const r = this.raw; return new DocSnap(this, r ? clone(r) : undefined); }
  async set(data: Data, opts?: { merge?: boolean }) { this.write(data, opts); }
  async update(patch: Data) { this.apply('update', patch); }
  async delete() { this.store.coll(this.parentName).delete(this.id); }
  apply(kind: 'set' | 'update' | 'merge', data: Data) {
    const c = this.store.coll(this.parentName);
    const cur = c.get(this.id);
    const d = strip(clone(data)) as Data;
    if (kind === 'update') {
      if (!cur) throw new Error(`NOT_FOUND: ${this.path}`);
      c.set(this.id, { ...cur, ...d });
    } else if (kind === 'merge') c.set(this.id, deepMerge(cur ?? {}, d));
    else c.set(this.id, d);
  }
  write(data: Data, opts?: { merge?: boolean }) { this.apply(opts?.merge ? 'merge' : 'set', data); }
}

class Query {
  constructor(
    protected readonly store: Store, protected readonly name: string,
    private readonly filters: Filter[] = [], private readonly orders: Order[] = [], private readonly lim?: number,
    private readonly after?: unknown[],
  ) {}
  protected next(over: Partial<{ filters: Filter[]; orders: Order[]; lim: number; after: unknown[] }>): Query {
    return new Query(this.store, this.name, over.filters ?? this.filters, over.orders ?? this.orders, over.lim ?? this.lim, over.after ?? this.after);
  }
  where(field: string | FieldPath, op: Op, value: unknown) { return this.next({ filters: [...this.filters, { field: fieldName(field), op, value }] }); }
  orderBy(field: string | FieldPath, dir: 'asc' | 'desc' = 'asc') { return this.next({ orders: [...this.orders, { field: fieldName(field), dir }] }); }
  limit(n: number) { return this.next({ lim: n }); }
  startAfter(...vals: unknown[]) { return this.next({ after: vals }); }

  private matches(id: string, d: Data): boolean {
    return this.filters.every(({ field, op, value }) => {
      const v = field === '__name__' ? id : getPath(d, field);
      if (v === undefined) return false;
      switch (op) {
        case '==': return v === value;
        case '!=': return v !== value;
        case '>': return cmp(v, value) > 0;
        case '>=': return cmp(v, value) >= 0;
        case '<': return cmp(v, value) < 0;
        case '<=': return cmp(v, value) <= 0;
        case 'in': return (value as unknown[]).includes(v);
      }
    });
  }
  async get(): Promise<QuerySnap> {
    const orders = [...this.orders];
    const lastDir = orders.length ? orders[orders.length - 1].dir : 'asc';
    if (!orders.some((o) => o.field === '__name__')) orders.push({ field: '__name__', dir: lastDir });
    const val = (id: string, d: Data, f: string) => (f === '__name__' ? id : getPath(d, f));
    let rows = [...this.store.coll(this.name).entries()].filter(([id, d]) => this.matches(id, d));
    rows = rows.filter(([id, d]) => orders.every((o) => val(id, d, o.field) !== undefined)); // ordering excludes docs without the field
    const order = (a: [string, Data], b: [string, Data]) => {
      for (const o of orders) {
        const c = cmp(val(a[0], a[1], o.field), val(b[0], b[1], o.field));
        if (c) return o.dir === 'asc' ? c : -c;
      }
      return 0;
    };
    rows.sort(order);
    if (this.after) {
      const cv = this.after;
      rows = rows.filter((row) => {
        for (let i = 0; i < cv.length; i++) {
          const o = orders[i];
          const c = cmp(val(row[0], row[1], o.field), cv[i]);
          if (c) return o.dir === 'asc' ? c > 0 : c < 0;
        }
        return false;
      });
    }
    if (this.lim !== undefined) rows = rows.slice(0, this.lim);
    return new QuerySnap(rows.map(([id, d]) => new DocSnap(new DocRef(this.store, this.name, id), clone(d))));
  }
}

class CollRef extends Query {
  constructor(store: Store, name: string) { super(store, name); }
  doc(id?: string) { return new DocRef(this.store, this.name, id ?? randomBytes(10).toString('hex')); }
  async add(data: Data) { const r = this.doc(); await r.set(data); return r; }
}

class Batch {
  private ops: (() => void)[] = [];
  set(ref: DocRef, data: Data, opts?: { merge?: boolean }) { this.ops.push(() => ref.write(data, opts)); return this; }
  update(ref: DocRef, patch: Data) { this.ops.push(() => ref.apply('update', patch)); return this; }
  delete(ref: DocRef) { this.ops.push(() => void ref.delete()); return this; }
  async commit() {
    if (this.ops.length > 500) throw new Error('INVALID_ARGUMENT: maximum 500 writes allowed per request');
    this.ops.forEach((o) => o());
  }
}

class Tx {
  private writes: (() => void)[] = [];
  async get(x: DocRef | Query) { return x instanceof DocRef ? x.get() : x.get(); }
  set(ref: DocRef, data: Data, opts?: { merge?: boolean }) { this.writes.push(() => ref.write(data, opts)); return this; }
  update(ref: DocRef, patch: Data) { this.writes.push(() => ref.apply('update', patch)); return this; }
  delete(ref: DocRef) { this.writes.push(() => void ref.delete()); return this; }
  flush() { this.writes.forEach((w) => w()); }
}

export class FakeFirestore {
  private readonly store = new Store();
  collection(name: string) { return new CollRef(this.store, name); }
  batch() { return new Batch(); }
  async getAll(...refs: DocRef[]) { return Promise.all(refs.map((r) => r.get())); }
  async runTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const tx = new Tx();
    const out = await fn(tx);
    tx.flush();
    return out;
  }
  /** Test inspection: all docs of a collection as {id: data}. */
  dump(name: string): Record<string, Data> {
    return Object.fromEntries([...this.store.coll(name).entries()].map(([k, v]) => [k, clone(v)]));
  }
  /** Test seeding: write a doc exactly as given (including legacy docs without envId). */
  seed(name: string, id: string, data: Data) { this.store.coll(name).set(id, clone(data)); }
}
