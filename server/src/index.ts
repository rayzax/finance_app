import { createApp } from './app';
import { assertStartupConfig, getConfig } from './lib/config';
import { FirestoreEnvironmentStore } from './lib/environments';
import { runMigration } from './lib/migrate';

const cfg = getConfig();
assertStartupConfig(cfg);
if (!cfg.isProduction && !cfg.appPasswordHash) console.warn('[warn] APP_PASSWORD_HASH is not set; the first admin cannot be bootstrapped until you set it');

async function main() {
  // Convert a single-household database to environments before taking traffic. Idempotent; once it has completed
  // this costs one document read. If it fails we exit so the previous revision keeps serving.
  const res = await runMigration({ envStore: new FirestoreEnvironmentStore(), now: Date.now, bootstrapUsername: cfg.bootstrapAdminUsername });
  if (res.status !== 'already_done') console.log(`[migrate] environments: ${res.status} ${JSON.stringify(res.counts)}`);
  createApp().listen(cfg.port, () => {
    console.log(`Reserve server listening on :${cfg.port} (${cfg.nodeEnv}, plaid=${cfg.plaidEnv})`);
  });
}

main().catch((e) => {
  console.error('[fatal] startup failed', e instanceof Error ? e.message : e);
  process.exit(1);
});
