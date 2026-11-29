import { createHash, timingSafeEqual } from 'node:crypto';
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from 'jose';
import { PLAID_MODES, type PlaidMode } from './plaid';

/** A key id belongs to ONE Plaid environment, so the lookup is made against a specific mode. */
export type KeyFetcher = (kid: string, mode: PlaidMode) => Promise<JWK & { expired_at?: number | null }>;

export class WebhookVerifyError extends Error {}

export interface VerifierOptions {
  getKey: KeyFetcher;
  /** Plaid environments to try, in order. Default: sandbox then production. */
  modes?: readonly PlaidMode[];
  /** Epoch seconds; injectable for tests. */
  now?: () => number;
  maxAgeSeconds?: number;
}

/** Wrap a fetcher with a (mode, kid)-keyed cache (bounded, so junk kids can't grow it forever). Failed lookups are not cached. */
export function cachedKeyFetcher(fetcher: KeyFetcher, maxEntries = 16): KeyFetcher {
  const cache = new Map<string, Awaited<ReturnType<KeyFetcher>>>();
  return async (kid, mode) => {
    const id = `${mode}:${kid}`;
    const hit = cache.get(id);
    if (hit) return hit;
    const key = await fetcher(kid, mode);
    if (cache.size >= maxEntries) cache.delete(cache.keys().next().value as string);
    cache.set(id, key);
    return key;
  };
}

export function safeEqualHex(a: string, b: string): boolean {
  if (!/^[0-9a-fA-F]+$/.test(a) || !/^[0-9a-fA-F]+$/.test(b)) return false;
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Returns a function that resolves with the Plaid environment that signed the webhook, or throws WebhookVerifyError.
 *
 * The JWT `kid` is only meaningful inside one Plaid environment, and the body (hence the item, hence the Reserve
 * environment) is untrusted until the signature checks out. So: look the key up in each configured mode, accept the first
 * one whose key verifies the signature, and return that mode. The caller must then require that mode to equal the stored
 * item's `plaidMode`; a sandbox-signed webhook can therefore never act on a production item (or vice versa).
 */
export function createWebhookVerifier(opts: VerifierOptions) {
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const maxAge = opts.maxAgeSeconds ?? 300;
  const modes = opts.modes ?? PLAID_MODES;
  // Which mode a kid verified under last time: tried first, saves a pointless lookup in the other environment.
  const seen = new Map<string, PlaidMode>();

  return async function verify(rawBody: Buffer, jwt: string | undefined): Promise<PlaidMode> {
    if (!jwt || !Buffer.isBuffer(rawBody)) throw new WebhookVerifyError('missing token or body');

    let header;
    try {
      header = decodeProtectedHeader(jwt);
    } catch {
      throw new WebhookVerifyError('malformed token');
    }
    if (header.alg !== 'ES256' || !header.kid) throw new WebhookVerifyError('bad alg or kid');
    const kid = header.kid;

    const hint = seen.get(kid);
    const order = hint ? [hint, ...modes.filter((m) => m !== hint)] : [...modes];

    let verified: { mode: PlaidMode; payload: Awaited<ReturnType<typeof jwtVerify>>['payload'] } | undefined;
    let failure = 'key lookup failed';
    for (const mode of order) {
      let jwk;
      try {
        jwk = await opts.getKey(kid, mode);
      } catch {
        continue; // unknown kid in this environment, or this mode is not configured
      }
      if (jwk.expired_at != null) { failure = 'key expired'; continue; }
      try {
        const key = await importJWK(jwk, 'ES256');
        // Pin the algorithm; exp/nbf are not used by Plaid so only iat is checked below.
        const { payload } = await jwtVerify(jwt, key, { algorithms: ['ES256'] });
        verified = { mode, payload };
        break;
      } catch {
        failure = 'bad signature';
      }
    }
    if (!verified) throw new WebhookVerifyError(failure);
    const { payload, mode } = verified;

    const iat = payload.iat;
    if (typeof iat !== 'number') throw new WebhookVerifyError('missing iat');
    const t = now();
    if (t - iat > maxAge) throw new WebhookVerifyError('token too old');
    if (iat - t > 60) throw new WebhookVerifyError('token from the future');

    const claimed = (payload as any).request_body_sha256;
    if (typeof claimed !== 'string') throw new WebhookVerifyError('missing body hash');
    const actual = createHash('sha256').update(rawBody).digest('hex');
    if (!safeEqualHex(actual, claimed)) throw new WebhookVerifyError('body hash mismatch');

    if (seen.size >= 64) seen.delete(seen.keys().next().value as string);
    seen.set(kid, mode);
    return mode;
  };
}
