import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  generatePassword, parseBlocklist, validatePassword as validateCore, type PolicyContext, type PolicyResult,
} from './passwordPolicy.core';

export * from './passwordPolicy.core';

/** server/data/common-passwords.txt, resolved from src/lib (tests, tsx) or dist/lib (production image: /app/data). */
const BLOCKLIST_PATH = path.resolve(__dirname, '../../data/common-passwords.txt');

let blocklist: Set<string> | undefined;
export function commonPasswords(): ReadonlySet<string> {
  return (blocklist ??= parseBlocklist(fs.readFileSync(BLOCKLIST_PATH, 'utf8')));
}

/** The one server-side entry point: change password, forced change, temp passwords and the CLI all call this. */
export function checkPasswordPolicy(password: string, ctx: PolicyContext = {}): PolicyResult {
  return validateCore(password, ctx, commonPasswords());
}

/** A compliant 20-character temporary password from the OS CSPRNG. */
export function generateTemporaryPassword(len = 20): string {
  return generatePassword((max) => randomInt(max), len, commonPasswords());
}

/** `{ error, reasons }` body for a 400: the first reason is the headline, all of them are listed. */
export function policyErrorBody(result: PolicyResult) {
  return { error: result.failures[0]?.message ?? 'Choose a stronger password.', reasons: result.failures };
}
