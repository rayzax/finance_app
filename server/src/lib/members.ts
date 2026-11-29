import { hashPassword } from './auth';
import { checkPasswordPolicy, policyErrorBody } from './passwordPolicy';
import { newUserDoc, UsernameTakenError, type Role, type StoredUser, type UserStore } from './users';

export type MemberResult =
  | { ok: true; user: StoredUser; created: boolean }
  | { ok: false; status: number; body: { error: string; reasons?: unknown } };

/**
 * Give `username` a membership in `envId`, creating the account first when it does not exist.
 * - New account: needs a policy-compliant temporary password; `mustChangePassword` is set, TOTP is not enrolled.
 * - Existing account: only the membership is added. Its password, MFA and name are untouched, and a supplied
 *   password is ignored (an admin of one household must not be able to change credentials that other households rely on).
 * - Already a member: 409.
 */
export async function addMemberToEnv(
  deps: { store: UserStore; now: () => number; bcryptCost?: number },
  input: { envId: string; username: string; displayName: string; role: Role; temporaryPassword?: string; createdBy: string | null },
): Promise<MemberResult> {
  const { store } = deps;
  const existing = await store.getByUsername(input.username);
  if (existing) {
    const out = await store.mutate(existing.id, (u) => {
      if (u.memberships[input.envId]) return { abort: 'already_member' };
      return { patch: { memberships: { ...u.memberships, [input.envId]: input.role } } };
    });
    if (!out.ok) {
      return out.reason === 'already_member'
        ? { ok: false, status: 409, body: { error: 'That person is already in this environment' } }
        : { ok: false, status: 409, body: { error: 'Conflict, try again' } };
    }
    return { ok: true, user: out.user!, created: false };
  }
  if (!input.temporaryPassword) return { ok: false, status: 400, body: { error: 'A temporary password is required for a new account' } };
  const verdict = checkPasswordPolicy(input.temporaryPassword, { username: input.username, displayName: input.displayName });
  if (!verdict.ok) return { ok: false, status: 400, body: policyErrorBody(verdict) };
  try {
    const user = await store.create(newUserDoc({
      username: input.username, displayName: input.displayName, memberships: { [input.envId]: input.role },
      passwordHash: await hashPassword(input.temporaryPassword, deps.bcryptCost),
      mustChangePassword: true, createdBy: input.createdBy, now: new Date(deps.now()),
    }));
    return { ok: true, user, created: true };
  } catch (e) {
    if (e instanceof UsernameTakenError) return { ok: false, status: 409, body: { error: 'Conflict, try again' } };
    throw e;
  }
}
