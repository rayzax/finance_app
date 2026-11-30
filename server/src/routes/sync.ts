import { Router } from 'express';
import type { EnvRepo } from '../lib/envRepo';
import { refreshHistorySafe } from '../lib/history';
import { claimManualSync, syncAll, syncItem, writeSnapshot } from '../lib/sync';

export async function latestSyncAt(repo: EnvRepo): Promise<string | null> {
  let best: string | null = null;
  for (const i of await repo.items.list()) {
    const t = i.lastSyncAt;
    if (t && (!best || t > best)) best = t;
  }
  return best;
}

export function syncRouter(): Router {
  const r = Router();
  r.post('/sync', async (req, res) => {
    const repo = req.repo!;
    if (!claimManualSync(repo.envId)) {
      res.json({ ok: true, skipped: true, lastSyncAt: await latestSyncAt(repo) });
      return;
    }
    await syncAll(repo.envId); // this environment's items only
    res.json({ ok: true, lastSyncAt: await latestSyncAt(repo) });
  });

  // Per-item sync, never debounced: used after a Plaid Link update-mode (reconnect) success.
  r.post('/items/:id/sync', async (req, res) => {
    const repo = req.repo!;
    const id = String(req.params.id);
    if (!(await repo.items.get(id))) { res.status(404).json({ error: 'Item not found' }); return; }
    const result = await syncItem(id);
    await writeSnapshot(repo);
    await refreshHistorySafe(repo);
    const item = (await repo.items.get(id))!;
    res.json({ ok: true, status: result.status, lastSyncAt: item.lastSyncAt ?? null });
  });
  return r;
}
