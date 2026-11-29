import { Router, raw, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { CountryCode, Products } from 'plaid';
import { z } from 'zod';
import type { ItemDoc } from '../lib/db';
import { EnvRepo, findItemAnyEnv } from '../lib/envRepo';
import { decryptToken, encryptToken } from '../lib/crypto';
import { getConfig } from '../lib/config';
import { envPlaidMode, type EnvironmentStore } from '../lib/environments';
import { modeOrSandbox, plaid, plaidConfigured, PlaidNotConfiguredError, plaidErrorCode, logPlaidError, redactPlaidError, type PlaidMode } from '../lib/plaid';
import { syncItem } from '../lib/sync';
import { cachedKeyFetcher, createWebhookVerifier, WebhookVerifyError, type KeyFetcher } from '../lib/webhookVerify';
import { parseBody } from './util';

const linkTokenSchema = z.object({ itemId: z.string().min(1).max(200).optional() }).strict();
const exchangeSchema = z.object({
  public_token: z.string().min(1).max(500),
  institution: z.object({ institution_id: z.string().max(100).optional().nullable(), name: z.string().max(200) }),
});

const plaidKeyFetcher: KeyFetcher = async (kid, mode) => {
  // Throws (so the verifier skips this mode) for an unknown kid or when the mode has no credentials.
  const res = await plaid(mode).webhookVerificationKeyGet({ key_id: kid });
  return res.data.key as any;
};

/** Creates an item from a Plaid public_token: exchange, encrypt, store, initial sync. */
export async function createItemFromPublicToken(repo: EnvRepo, publicToken: string, institution: { institution_id?: string | null; name: string }, mode: PlaidMode): Promise<string> {
  const ex = await plaid(mode).itemPublicTokenExchange({ public_token: publicToken });
  const itemId = ex.data.item_id;
  const doc: Omit<ItemDoc, 'envId'> = {
    institutionId: institution.institution_id ?? undefined,
    institutionName: institution.name,
    plaidMode: mode, // authoritative for this item from now on (sync, removal, webhooks)
    accessTokenEnc: await encryptToken(ex.data.access_token),
    cursor: null,
    status: 'ok',
    error: null,
    newAccountsAvailable: false,
    createdAt: new Date().toISOString(),
    lastSyncAt: null,
  };
  await repo.items.set(itemId, doc); // stamps the session's environment; refuses an item id another environment already owns
  await syncItem(itemId); // never throws; records status on the item
  return itemId;
}

/**
 * Plaid answers 400 INVALID_FIELD ("OAuth redirect URI must be configured in the developer dashboard") when the
 * redirect_uri is not in the dashboard's allowed list. Only that case falls back to a token without redirect_uri.
 */
function isRedirectUriRejection(e: unknown): boolean {
  const data = (e as any)?.response?.data;
  const code = plaidErrorCode(e);
  return (code === 'INVALID_FIELD' || code === 'INVALID_FIELDS') && /redirect/i.test(String(data?.error_message ?? ''));
}

/** Protected plaid routes (session + CSRF header applied by the caller). */
export function plaidRouter(envStore: EnvironmentStore): Router {
  const r = Router();
  const activeMode = async (envId: string) => envPlaidMode(await envStore.get(envId));
  const unavailable = (res: Response) => res.status(503).json({ error: 'bank_linking_unavailable' });

  r.post('/link-token', async (req, res) => {
    const body = parseBody(linkTokenSchema, req, res);
    if (!body) return;
    const cfg = getConfig();
    const base = {
      user: { client_user_id: `env-${req.repo!.envId}` },
      client_name: 'Reserve',
      language: 'en',
      country_codes: [CountryCode.Us],
      ...(cfg.publicUrl ? { webhook: `${cfg.publicUrl}/api/plaid/webhook` } : {}),
    };
    // OAuth banks send the user back here (the web app's /oauth-return re-opens Link). Must also be allowed in the Plaid dashboard.
    const redirect = cfg.publicUrl ? { redirect_uri: `${cfg.publicUrl}/oauth-return` } : {};
    try {
      let mode: PlaidMode;
      let extra: Record<string, unknown>;
      let after: (() => Promise<unknown>) | undefined;
      if (body.itemId) {
        const item = await req.repo!.items.get(body.itemId);
        if (!item) { res.status(404).json({ error: 'Item not found' }); return; }
        mode = modeOrSandbox(item); // an item is only ever reachable through the Plaid environment that holds it
        if (!plaidConfigured(mode)) return void unavailable(res);
        extra = {
          access_token: await decryptToken(item.accessTokenEnc),
          ...(item.newAccountsAvailable ? { update: { account_selection_enabled: true } } : {}),
        };
        // The user is acting on the "new accounts" prompt; clear the flag.
        if (item.newAccountsAvailable) after = () => req.repo!.items.merge(body.itemId!, { newAccountsAvailable: false });
      } else {
        mode = await activeMode(req.repo!.envId);
        if (!plaidConfigured(mode)) return void unavailable(res);
        extra = { products: [Products.Transactions], transactions: { days_requested: 730 } };
      }
      let r2;
      try {
        r2 = await plaid(mode).linkTokenCreate({ ...base, ...redirect, ...extra });
      } catch (e) {
        // A redirect_uri that is not (yet) registered in the Plaid dashboard must not break linking of ordinary banks.
        if (!cfg.publicUrl || !isRedirectUriRejection(e)) throw e;
        console.warn(`[plaid] link-token rejected with redirect_uri ${redirect.redirect_uri}; retrying without it (OAuth banks will not work until it is registered in the Plaid dashboard)`);
        r2 = await plaid(mode).linkTokenCreate({ ...base, ...extra });
      }
      if (after) await after();
      res.json({ link_token: r2.data.link_token });
    } catch (e) {
      if (e instanceof PlaidNotConfiguredError) return void unavailable(res);
      logPlaidError('link-token', e);
      res.status(502).json({ error: 'Could not create link token' });
    }
  });

  r.post('/exchange', async (req, res) => {
    const body = parseBody(exchangeSchema, req, res);
    if (!body) return;
    try {
      const mode = await activeMode(req.repo!.envId);
      if (!plaidConfigured(mode)) return void unavailable(res);
      const itemId = await createItemFromPublicToken(req.repo!, body.public_token, body.institution, mode);
      res.json({ ok: true, itemId });
    } catch (e) {
      if (e instanceof PlaidNotConfiguredError) return void unavailable(res);
      logPlaidError('exchange', e);
      res.status(502).json({ error: 'Could not link account' });
    }
  });
  return r;
}

export interface WebhookDeps { getKey?: KeyFetcher; now?: () => number; sync?: (itemId: string) => Promise<unknown> }

/**
 * Public webhook route. Must be mounted BEFORE express.json(): it needs the raw body
 * so the SHA-256 in the signed JWT can be compared against the exact bytes received.
 */
export function webhookRouter(deps: WebhookDeps = {}): Router {
  const r = Router();
  const verify = createWebhookVerifier({ getKey: cachedKeyFetcher(deps.getKey ?? plaidKeyFetcher), now: deps.now });
  const doSync = deps.sync ?? syncItem;
  const limiter = rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests' } });

  r.post('/webhook', limiter, raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    let verifiedMode: PlaidMode;
    try {
      verifiedMode = await verify(req.body as Buffer, req.get('Plaid-Verification'));
    } catch (e) {
      if (!(e instanceof WebhookVerifyError)) console.error('[webhook] verify error', redactPlaidError(e));
      res.status(401).json({ error: 'Invalid webhook' });
      return;
    }

    let payload: any;
    try { payload = JSON.parse((req.body as Buffer).toString('utf8')); } catch { res.status(400).json({ error: 'Invalid JSON' }); return; }
    const itemId = typeof payload?.item_id === 'string' ? payload.item_id : undefined;
    if (!itemId) { res.json({ ok: true }); return; }

    try {
      // Only now (signature, age and body hash all verified) is the body trusted. The item must live in the very Plaid
      // environment that signed this webhook: its stored plaidMode is authoritative, so a sandbox-signed webhook can
      // never drive a production item, nor the reverse.
      const found = await findItemAnyEnv(itemId);
      if (!found) { res.json({ ok: true }); return; }
      if (modeOrSandbox(found.item) !== verifiedMode) {
        console.error(`[webhook] rejected: signed by Plaid ${verifiedMode} but the item belongs to ${modeOrSandbox(found.item)}`);
        res.status(401).json({ error: 'Invalid webhook' });
        return;
      }
      const work = handleWebhook(payload, found.envId, itemId, doSync);
      // Respond within Plaid's window, but give short work a chance to finish first
      // (Cloud Run may throttle CPU after the response is sent).
      await Promise.race([work, new Promise((r2) => setTimeout(r2, 8000))]);
      work.catch(() => undefined);
    } catch (e) {
      console.error('[webhook] handler error', redactPlaidError(e));
    }
    res.json({ ok: true });
  });
  return r;
}

async function handleWebhook(p: any, envId: string, itemId: string, doSync: (id: string) => Promise<unknown>): Promise<void> {
  // No session here: the environment is whatever the stored item says.
  const items = new EnvRepo(envId).items;
  const type = p.webhook_type;
  const code = p.webhook_code;
  if (type === 'TRANSACTIONS' && code === 'SYNC_UPDATES_AVAILABLE') {
    await doSync(itemId);
  } else if (type === 'ITEM') {
    if (code === 'ERROR' || code === 'PENDING_EXPIRATION' || code === 'PENDING_DISCONNECT') {
      await items.merge(itemId, { status: 'login_required', error: 'Login required' });
    } else if (code === 'NEW_ACCOUNTS_AVAILABLE') {
      await items.merge(itemId, { newAccountsAvailable: true });
    } else if (code === 'LOGIN_REPAIRED') {
      await items.merge(itemId, { status: 'ok', error: null });
      await doSync(itemId);
    }
  }
}
