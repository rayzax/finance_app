import { generatePassword, parseBlocklist, validatePassword, type PolicyContext, type PolicyResult } from './passwordPolicy.core';

export * from './passwordPolicy.core';

/**
 * Browser side of the password policy: the exact same rules as the server (passwordPolicy.core.ts is a byte-identical
 * copy), for live feedback only. The server is authoritative and re-checks everything. The common-password list is a
 * separate lazy chunk, loaded the first time a password field needs it.
 */
let blocklist: Promise<ReadonlySet<string>> | undefined;
export function loadBlocklist(): Promise<ReadonlySet<string>> {
  return (blocklist ??= import('./data/common-passwords.txt?raw').then((m) => parseBlocklist(m.default)));
}

export const checkPolicy = (pw: string, ctx: PolicyContext, list: ReadonlySet<string> | null): PolicyResult => validatePassword(pw, ctx, list);

/** Uniform integer in [0, max) from crypto.getRandomValues, with rejection sampling (no modulo bias). */
function randomInt(max: number): number {
  const limit = 0x100000000 - (0x100000000 % max);
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % max;
  }
}

/** A compliant 20-character temporary password (every character class guaranteed). */
export function generateTempPassword(length = 20, list: ReadonlySet<string> | null = null): string {
  return generatePassword(randomInt, length, list);
}
