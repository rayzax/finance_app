import { CategorySet } from './categories';
import type { EnvRepo } from './envRepo';

/** Settings document holding this environment's changes to the built-in categories. */
export const OVERRIDES_DOC = 'categoryOverrides';

/** Load the environment's category set (built-ins with its overrides + its custom categories). Callers load it once per request. */
export async function loadCategories(repo: EnvRepo): Promise<CategorySet> {
  const [docs, ov] = await Promise.all([repo.categories.list(), repo.settings.get(OVERRIDES_DOC)]);
  return new CategorySet(docs.map((d) => ({ key: d.key ?? d.id, label: d.label, kind: d.kind })), ov?.overrides ?? {});
}
