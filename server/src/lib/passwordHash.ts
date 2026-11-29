import { createHash } from 'node:crypto';
import bcrypt from 'bcryptjs';

/**
 * bcrypt only looks at the first 72 bytes of its input, but the password policy allows 128 characters and says never
 * to truncate. So new hashes are bcrypt(base64(SHA-256(NFKC(password)))): a fixed 44-character input that depends on
 * the whole password. The prefix tells verification which scheme a stored hash uses; hashes without it (everything
 * written before this change, and APP_PASSWORD_HASH) are plain bcrypt of the raw password and keep working.
 */
export const V2_PREFIX = 'bcrypt-sha256$';

const prehash = (password: string) => createHash('sha256').update(password.normalize('NFKC'), 'utf8').digest('base64');

export async function hashPasswordV2(password: string, cost: number): Promise<string> {
  return V2_PREFIX + (await bcrypt.hash(prehash(password), cost));
}

export async function verifyPasswordV2(password: string, stored: string): Promise<boolean> {
  return bcrypt.compare(prehash(password), stored.slice(V2_PREFIX.length));
}
