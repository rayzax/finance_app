import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkPasswordPolicy, commonPasswords, generateTemporaryPassword, policyErrorBody } from './passwordPolicy';
import { generatePassword, isCommonPassword, MAX_LENGTH, MIN_LENGTH, sequenceCoverage, validatePassword } from './passwordPolicy.core';

const ctx = { username: 'alice', displayName: 'Alice Smith' };
const codes = (pw: string, c = ctx) => checkPasswordPolicy(pw, c).failures.map((f) => f.code);
const GOOD = 'Maple-Lantern-Quartz-42-Bridge!';

describe('password policy: length (NIST 800-63B: 16 to 128, Unicode, never truncated)', () => {
  it('accepts a good password and exposes the checklist', () => {
    const r = checkPasswordPolicy(GOOD, ctx);
    expect(r.ok).toBe(true);
    expect(r.checks).toEqual({ length: true, upper: true, lower: true, digit: true, symbol: true, notCommon: true });
  });

  it('boundaries: 15 fails, 16 passes, 128 passes, 129 fails', () => {
    const fill = (n: number) => 'Aa1!' + 'qZwXeCrVtB'.repeat(20).slice(0, n - 4);
    expect(codes(fill(15))).toContain('too_short');
    expect(codes(fill(16))).toEqual([]);
    expect(codes(fill(128))).toEqual([]);
    expect(codes(fill(129))).toContain('too_long');
    expect(fill(128)).toHaveLength(128);
  });

  it('counts Unicode code points, not UTF-16 units or bytes (an emoji is one character)', () => {
    const base = 'Ab1!' + 'xKpQ'.repeat(2); // 12
    expect(codes(base + '😀😃😄')).toContain('too_short'); // 15 characters, although 18 UTF-16 units
    expect(codes(base + '😀😃😄😁')).toEqual([]); // 16
    expect(codes('Ab1!' + 'éàüö'.repeat(3))).toEqual([]); // 16 characters, 28 bytes
  });

  it('allows spaces and every printable ASCII symbol; does not trim or truncate', () => {
    expect(codes('Correct Staple 9 Orbit Wagon')).toContain('no_symbol'); // spaces are allowed but are not symbols
    expect(codes('My dog & I go to Lake-9 often')).toEqual([]);
    for (const sym of '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~') expect(codes(`Zq7${sym}mWxK2pLvN8rT`), sym).toEqual([]);
    const long = 'Ab1!' + 'kQxW'.repeat(30);
    expect(codes(long)).toEqual([]); // 124 chars, far past bcrypt's 72 bytes: hashing covers all of it (see auth.test)
  });

  it('normalises with NFKC before checking (full-width and compatibility forms)', () => {
    const fullwidth = 'Ａｂ１！' + 'ｋＱｘＷ'.repeat(3); // NFKC -> "Ab1!kQxWkQxWkQxW" (16)
    expect(codes(fullwidth)).toEqual([]);
    expect(codes('ＡＡＡａ１！')).toContain('too_short');
    // a decomposed "é" (e + combining accent) counts as one character after normalisation
    expect(codes('Ab1!' + ['e\u0301', 'a\u0300', 'u\u0308', 'o\u0308'].join('').repeat(3))).toEqual([]);
  });
});

describe('password policy: complexity', () => {
  it.each([
    ['maple-lantern-quartz-42-bridge!', 'no_upper'],
    ['MAPLE-LANTERN-QUARTZ-42-BRIDGE!', 'no_lower'],
    ['Maple-Lantern-Quartz-Bridge-Oak!', 'no_digit'],
    ['MapleLanternQuartz42BridgeOak99', 'no_symbol'],
  ])('%s fails with %s', (pw, code) => {
    expect(codes(pw)).toContain(code);
  });

  it('uses Unicode classes (Greek capitals, non-ASCII digits and symbols count)', () => {
    expect(codes('Ωmega-lantern-quartz-٤٢-bridge')).toEqual([]); // Ω upper, Arabic-Indic digits, '-' symbol
    expect(codes('maple-lantern-€-quartz-42-bridge')).toContain('no_upper');
  });

  it('every failure carries a readable message and the API body lists them', () => {
    const r = checkPasswordPolicy('short', ctx);
    expect(r.failures.map((f) => f.code)).toEqual(['too_short', 'no_upper', 'no_digit', 'no_symbol', 'common']); // "short" is also on the list
    for (const f of r.failures) expect(f.message).toMatch(/^[A-Z].*\.$/);
    expect(policyErrorBody(r)).toEqual({ error: 'Use at least 16 characters.', reasons: r.failures });
  });
});

describe('password policy: blocklist and context words', () => {
  it('ships a few thousand common passwords as a plain text file', () => {
    const list = commonPasswords();
    expect(list.size).toBeGreaterThanOrEqual(3000);
    for (const w of ['password', '123456', 'qwerty', 'letmein', 'iloveyou']) expect(list.has(w)).toBe(true);
    const file = fs.readFileSync(path.resolve(__dirname, '../../data/common-passwords.txt'), 'utf8');
    expect(file.split('\n').length).toBeGreaterThan(3000);
  });

  it('rejects common passwords however they are dressed up (case, leet, digits/symbols at the ends, repetition)', () => {
    for (const pw of ['Password123!Password', 'P@ssw0rdP@ssw0rd!', 'PASSWORDPASSWORD1!', 'iloveyou-iloveyou-1A!', 'Correct-Horse-Battery-9Staple!', '!!Qwertyuiop1234567890!!A']) {
      expect(codes(pw), pw).toContain('common');
      expect(checkPasswordPolicy(pw).checks.notCommon, pw).toBe(false);
    }
  });

  it('does not reject a strong passphrase just because it contains a short common word', () => {
    expect(codes('Moon-Dragon-Violin-77-Harbor!')).toEqual([]); // "dragon" is listed but is under 8 characters and a small part
    expect(isCommonPassword('x', new Set(['password']))).toBe(false);
  });

  it('rejects context words anywhere, case-insensitively: username, display name, reserve, finance, slotted', () => {
    expect(codes('Zq7!ALICE-mWxK2pLvN8rT')).toContain('context');
    expect(codes('Zq7!mWxK2-smith-pLvN8rT')).toContain('context');
    expect(codes('Zq7!mWxK2pLvN8rT-Reserve')).toContain('context');
    expect(codes('FINANCE-Zq7!mWxK2pLvN8rT')).toContain('context');
    expect(codes('Zq7!mWxK2-SlOtTeD-pLvN8rT')).toContain('context');
    expect(codes('Zq7!mWxK2pLvN8rT-fin-ance')).toContain('context'); // separators do not hide it
  });

  it('short usernames are ignored but a 3+ character one is matched', () => {
    expect(codes('Zq7!mWxK2-bob-pLvN8rT', { username: 'bob' })).toContain('context');
    expect(codes('Zq7!mWxK2-bo-pLvN8rTzz', { username: 'bo' })).toEqual([]);
  });
});

describe('password policy: repeats and sequences', () => {
  it('rejects 4+ identical characters in a row', () => {
    expect(codes('Zq7!mWxK2pppp-LvN8rT')).toContain('repeated');
    expect(codes('Zq7!mWxK2ppp-LvN8rTx')).toEqual([]); // three is fine
    expect(codes('Zq7!mWxK2!!!!-LvN8rT')).toContain('repeated');
  });

  it('rejects sequences that make up most of the password, but not a short one inside a strong password', () => {
    expect(codes('Abcdefghijklmnop1!')).toContain('sequence');
    expect(codes('Zyxwvutsrqpon9!ABC')).toContain('sequence');
    expect(codes('Ab1!2345678901234567')).toContain('sequence');
    expect(codes('Zq7!mWxK2-abcd-pLvN8rT')).toEqual([]); // 4 of 22 characters
    expect(sequenceCoverage('abcd1234')).toBe(8);
    expect(sequenceCoverage('ab12')).toBe(0);
  });
});

describe('password policy: current password and rotation', () => {
  it('rejects reuse of the current password (after normalisation)', () => {
    expect(codes(GOOD, { ...ctx, currentPassword: GOOD })).toContain('same_as_current');
    expect(codes(GOOD, { ...ctx, currentPassword: 'something else entirely' })).toEqual([]);
  });
  it('has no periodic-rotation rule: nothing in the module refers to age or expiry', () => {
    const src = fs.readFileSync(path.resolve(__dirname, 'passwordPolicy.core.ts'), 'utf8').toLowerCase();
    expect(src).not.toMatch(/expire|rotate_|maxage|passwordage/);
  });
});

describe('generated temporary passwords', () => {
  it('are 20 characters, always satisfy the policy, and have all four classes', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const pw = generateTemporaryPassword();
      expect(pw).toHaveLength(20);
      expect(validatePassword(pw, { username: 'alice', displayName: 'Alice Smith' }, commonPasswords()).ok, pw).toBe(true);
      expect(pw).toMatch(/[A-Z]/); expect(pw).toMatch(/[a-z]/); expect(pw).toMatch(/[0-9]/); expect(pw).toMatch(/[^A-Za-z0-9]/);
      seen.add(pw);
    }
    expect(seen.size).toBe(300);
  });

  it('are shuffled (the guaranteed characters do not sit in fixed positions) and use the injected RNG for every draw', () => {
    const firstClass = new Set<string>();
    let draws = 0;
    const rng = (max: number) => { draws++; return Math.floor(Math.random() * max); };
    for (let i = 0; i < 100; i++) firstClass.add(/[A-Z]/.test(generatePassword(rng)[0]) ? 'u' : /[a-z]/.test('x') ? 'o' : '');
    expect(firstClass.size).toBe(2);
    expect(draws).toBeGreaterThan(100 * 20);
    expect(MIN_LENGTH).toBe(16);
    expect(MAX_LENGTH).toBe(128);
  });
});

describe('the browser copy stays identical to the server copy', () => {
  const read = (p: string) => fs.readFileSync(path.resolve(__dirname, p), 'utf8');
  it('passwordPolicy.core.ts and the common-password list match byte for byte', () => {
    expect(read('../../../web/src/passwordPolicy.core.ts')).toBe(read('./passwordPolicy.core.ts'));
    expect(read('../../../web/src/data/common-passwords.txt')).toBe(read('../../data/common-passwords.txt'));
  });
});
