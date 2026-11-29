/**
 * Password policy, pure part. NIST SP 800-53 Rev 5 IA-5(1) (which points at SP 800-63B), plus the owner's
 * complexity requirement.
 *
 * THIS FILE IS BYTE-IDENTICAL IN server/src/lib/ and web/src/ (a server test enforces it). It has no imports, so
 * the browser gives live feedback with exactly the rules the server enforces. The server is authoritative.
 *
 * Rules: 16 to 128 characters (Unicode code points, after NFKC; never truncated), at least one uppercase letter,
 * lowercase letter, digit and symbol, not on the common-password list, no context words (username, display
 * name, app name), no run of 4+ identical characters, no sequences (abcd, 4321) that make up most of it, and
 * not the same as the current password. There is deliberately no periodic rotation rule (800-63B).
 */
export const MIN_LENGTH = 16;
export const MAX_LENGTH = 128;
/** Words that identify the app; rejected (case-insensitively) anywhere inside a password. */
export const CONTEXT_WORDS = ['reserve', 'finance', 'slotted'];

export type PolicyCode =
  | 'too_short' | 'too_long' | 'no_upper' | 'no_lower' | 'no_digit' | 'no_symbol'
  | 'common' | 'context' | 'repeated' | 'sequence' | 'same_as_current';

export interface PolicyFailure { code: PolicyCode; message: string }
export interface PolicyContext { username?: string; displayName?: string; currentPassword?: string }
export interface PolicyChecks { length: boolean; upper: boolean; lower: boolean; digit: boolean; symbol: boolean; notCommon: boolean }
export interface PolicyResult { ok: boolean; failures: PolicyFailure[]; checks: PolicyChecks }

export const MESSAGES: Record<PolicyCode, string> = {
  too_short: `Use at least ${MIN_LENGTH} characters.`,
  too_long: `Use at most ${MAX_LENGTH} characters.`,
  no_upper: 'Add an uppercase letter.',
  no_lower: 'Add a lowercase letter.',
  no_digit: 'Add a digit.',
  no_symbol: 'Add a symbol such as ! ? # or -.',
  common: 'That password is too common or easy to guess. Choose something less predictable.',
  context: 'Do not include your username, your name or the app name.',
  repeated: 'Avoid repeating the same character 4 or more times in a row.',
  sequence: 'Avoid sequences such as abcd or 1234.',
  same_as_current: 'Choose a password different from your current one.',
};

export const normalizePassword = (pw: string): string => pw.normalize('NFKC');
const length = (s: string): number => Array.from(s).length;

const LEET: Record<string, string> = { '@': 'a', '4': 'a', '3': 'e', '1': 'i', '!': 'i', '0': 'o', '5': 's', '$': 's', '7': 't' };
const lettersOnly = (s: string): string => s.replace(/[^\p{L}]/gu, '');

/** Parse the bundled newline-separated list into a lookup set (lowercase, blank lines dropped). */
export function parseBlocklist(text: string): Set<string> {
  return new Set(text.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter(Boolean));
}

/**
 * Is the password (effectively) a known common one? Exact match on several normalised forms (lowercase; letters and
 * digits only; leet-speak undone; edges stripped), or a listed word of 8+ characters that makes up at least 60%
 * of it (so "passwordpassword" and "Password123!Password" fail).
 */
export function isCommonPassword(norm: string, blocklist: ReadonlySet<string>): boolean {
  const lower = norm.toLowerCase();
  const alnum = lower.replace(/[^\p{L}\p{N}]/gu, '');
  const leet = lettersOnly(Array.from(lower).map((c) => LEET[c] ?? c).join(''));
  const letters = lettersOnly(lower);
  const edges = lower.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
  const forms = [lower, alnum, leet, letters, edges];
  if (forms.some((f) => f && blocklist.has(f))) return true;
  for (const f of [alnum, leet, letters]) {
    if (f.length < 8) continue;
    for (const w of blocklist) {
      if (w.length < 8 || !f.includes(w)) continue;
      if ((f.split(w).length - 1) * w.length >= 0.6 * f.length) return true;
    }
  }
  return false;
}

function contextWords(ctx: PolicyContext): string[] {
  const words = [...CONTEXT_WORDS];
  const u = ctx.username?.trim().toLowerCase();
  if (u && u.length >= 3) words.push(u);
  const name = ctx.displayName?.normalize('NFKC').toLowerCase().trim();
  if (name) {
    for (const w of name.split(/\s+/)) if (length(w) >= 3) words.push(w);
    const squashed = name.replace(/\s+/g, '');
    if (length(squashed) >= 3) words.push(squashed);
  }
  return words;
}

const hasContextWord = (norm: string, ctx: PolicyContext): boolean => {
  const lower = norm.toLowerCase();
  const alnum = lower.replace(/[^\p{L}\p{N}]/gu, '');
  return contextWords(ctx).some((w) => lower.includes(w) || alnum.includes(w.replace(/[^\p{L}\p{N}]/gu, '')));
};

/** Total length of ascending/descending runs of 4+ consecutive characters (abcd, 1234, dcba, 9876). */
export function sequenceCoverage(norm: string): number {
  const cps = Array.from(norm.toLowerCase()).map((c) => c.codePointAt(0)!);
  let total = 0;
  let i = 0;
  while (i < cps.length - 1) {
    const step = cps[i + 1] - cps[i];
    if (step !== 1 && step !== -1) { i++; continue; }
    let j = i + 1;
    while (j < cps.length - 1 && cps[j + 1] - cps[j] === step) j++;
    const run = j - i + 1;
    if (run >= 4) total += run;
    i = j;
  }
  return total;
}

/**
 * Validate a password. `blocklist` null skips the common-password check (nothing else changes). The result lists
 * every failed rule, so the UI can show a checklist and the API can return specific reasons.
 */
export function validatePassword(raw: string, ctx: PolicyContext = {}, blocklist: ReadonlySet<string> | null = null): PolicyResult {
  const norm = normalizePassword(raw);
  const len = length(norm);
  const checks: PolicyChecks = {
    length: len >= MIN_LENGTH && len <= MAX_LENGTH,
    upper: /\p{Lu}/u.test(norm),
    lower: /\p{Ll}/u.test(norm),
    digit: /\p{Nd}/u.test(norm),
    symbol: /[^\p{L}\p{N}\s]/u.test(norm),
    notCommon: !(blocklist && isCommonPassword(norm, blocklist)),
  };
  const failures: PolicyFailure[] = [];
  const fail = (code: PolicyCode) => failures.push({ code, message: MESSAGES[code] });
  if (len < MIN_LENGTH) fail('too_short');
  if (len > MAX_LENGTH) fail('too_long');
  if (!checks.upper) fail('no_upper');
  if (!checks.lower) fail('no_lower');
  if (!checks.digit) fail('no_digit');
  if (!checks.symbol) fail('no_symbol');
  if (!checks.notCommon) fail('common');
  if (hasContextWord(norm, ctx)) fail('context');
  if (/(.)\1{3,}/su.test(norm)) fail('repeated');
  if (sequenceCoverage(norm) * 2 > len) fail('sequence');
  if (ctx.currentPassword !== undefined && normalizePassword(ctx.currentPassword) === norm) fail('same_as_current');
  return { ok: failures.length === 0, failures, checks };
}

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const SYMBOLS = '!@#$%^&*-_=+?';

/**
 * Generate a policy-compliant password from a CSPRNG: every class is guaranteed, the rest is uniform over all
 * classes, then shuffled. `randomInt(max)` must return a uniform integer in [0, max); both callers pass a
 * crypto-backed one. Retries (in the vanishing case) until the pure rules pass.
 */
export function generatePassword(randomInt: (max: number) => number, len = 20, blocklist: ReadonlySet<string> | null = null): string {
  const all = UPPER + LOWER + DIGITS + SYMBOLS;
  const pick = (set: string) => set[randomInt(set.length)];
  for (;;) {
    const chars = [pick(UPPER), pick(LOWER), pick(DIGITS), pick(SYMBOLS)];
    while (chars.length < len) chars.push(pick(all));
    for (let i = chars.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    const pw = chars.join('');
    if (validatePassword(pw, {}, blocklist).ok) return pw;
  }
}
