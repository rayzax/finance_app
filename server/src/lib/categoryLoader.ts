import { CategorySet } from './categories';
import type { EnvRepo } from './envRepo';

/** Load the environment's category set (built-ins + its custom categories). Callers load it once per request. */
export async function loadCategories(repo: EnvRepo): Promise<CategorySet> {
  const docs = await repo.categories.list();
  return new CategorySet(docs.map((d) => ({ key: d.key ?? d.id, label: d.label, kind: d.kind })));
}
