import { randomBytes } from 'node:crypto';
import { db, rawCol } from './db';

/** `environments/{envId}`: one per household. Members live on the user docs (`memberships`). */
export interface EnvironmentDoc {
  name: string;
  createdAt: string;
  createdBy: string | null;
  /** Set on the "Home" environment created from pre-environment data; the migration reads and writes it. */
  migration?: { completedAt: string | null; counts?: Record<string, number> };
}
export type StoredEnvironment = EnvironmentDoc & { id: string };

/** The fixed id of the first environment (migrated data, or the fresh-install bootstrap), so concurrent starts cannot create two. */
export const HOME_ENV_ID = 'home';
export const HOME_ENV_NAME = 'Home';
export const ENV_NAME_MAX = 60;

export interface EnvironmentStore {
  list(): Promise<StoredEnvironment[]>;
  get(id: string): Promise<StoredEnvironment | undefined>;
  /** With a fixed `id` this is create-if-absent and returns the existing document when there is one. */
  create(name: string, createdBy: string | null, now: Date, id?: string): Promise<StoredEnvironment>;
  update(id: string, patch: Partial<EnvironmentDoc>): Promise<StoredEnvironment | undefined>;
  remove(id: string): Promise<boolean>;
}

const sorted = (l: StoredEnvironment[]) => l.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name));

export class FirestoreEnvironmentStore implements EnvironmentStore {
  async list() {
    const snap = await rawCol.environments().get();
    return sorted(snap.docs.map((d) => ({ id: d.id, ...(d.data() as EnvironmentDoc) })));
  }
  async get(id: string) {
    const d = await rawCol.environments().doc(id).get();
    return d.exists ? { id: d.id, ...(d.data() as EnvironmentDoc) } : undefined;
  }
  async create(name: string, createdBy: string | null, now: Date, id = randomBytes(12).toString('hex')) {
    const doc: EnvironmentDoc = { name, createdAt: now.toISOString(), createdBy };
    const ref = rawCol.environments().doc(id);
    const out = await db().runTransaction(async (tx) => {
      const cur = await tx.get(ref);
      if (cur.exists) return { id, ...(cur.data() as EnvironmentDoc) };
      tx.set(ref, doc);
      return { id, ...doc };
    });
    return out;
  }
  async update(id: string, patch: Partial<EnvironmentDoc>) {
    const ref = rawCol.environments().doc(id);
    if (!(await ref.get()).exists) return undefined;
    await ref.set(patch, { merge: true });
    return this.get(id);
  }
  async remove(id: string) {
    const ref = rawCol.environments().doc(id);
    if (!(await ref.get()).exists) return false;
    await ref.delete();
    return true;
  }
}

export class MemoryEnvironmentStore implements EnvironmentStore {
  envs = new Map<string, EnvironmentDoc>();
  async list() { return sorted([...this.envs.entries()].map(([id, e]) => ({ id, ...structuredClone(e) }))); }
  async get(id: string) { const e = this.envs.get(id); return e ? { id, ...structuredClone(e) } : undefined; }
  async create(name: string, createdBy: string | null, now: Date, id = randomBytes(12).toString('hex')) {
    const cur = this.envs.get(id);
    if (cur) return { id, ...structuredClone(cur) };
    const doc: EnvironmentDoc = { name, createdAt: now.toISOString(), createdBy };
    this.envs.set(id, doc);
    return { id, ...structuredClone(doc) };
  }
  async update(id: string, patch: Partial<EnvironmentDoc>) {
    const cur = this.envs.get(id);
    if (!cur) return undefined;
    this.envs.set(id, { ...cur, ...patch });
    return this.get(id);
  }
  async remove(id: string) { return this.envs.delete(id); }
}
