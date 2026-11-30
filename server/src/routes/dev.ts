import { Router } from 'express';
import { Products } from 'plaid';
import { envPlaidMode, type EnvironmentStore } from '../lib/environments';
import { logPlaidError, plaid } from '../lib/plaid';
import { writeSnapshot } from '../lib/sync';
import { refreshHistorySafe } from '../lib/history';
import { createItemFromPublicToken } from './plaid';

/** Non-production only: links a Plaid sandbox item and syncs it. */
export function devRouter(envStore: EnvironmentStore): Router {
  const r = Router();
  r.post('/seed', async (req, res) => {
    const repo = req.repo!;
    try {
      if (envPlaidMode(await envStore.get(repo.envId)) !== 'sandbox') { res.status(400).json({ error: 'Only a Test (sandbox) environment can be seeded' }); return; }
      const pt = await plaid('sandbox').sandboxPublicTokenCreate({ institution_id: 'ins_109508', initial_products: [Products.Transactions] });
      const itemId = await createItemFromPublicToken(repo, pt.data.public_token, { institution_id: 'ins_109508', name: 'First Platypus Bank' }, 'sandbox');
      await writeSnapshot(repo);
      await refreshHistorySafe(repo);
      res.json({ ok: true, itemId });
    } catch (e) {
      logPlaidError('dev seed', e);
      res.status(502).json({ error: 'Seed failed' });
    }
  });
  return r;
}
