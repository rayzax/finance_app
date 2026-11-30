# Integration contract (server ⇄ web ⇄ infra)

The source of truth is `CLAUDE_CODE_PROMPT.md` plus `ui/`. This file pins down the details it leaves open, so the parts built in parallel fit together.

## Packages / build
- No root workspace. `server/` and `web/` are independent npm packages, each with a `package-lock.json`.
- `web`: `npm run build` → `web/dist/`. Vite dev on :5173 proxies `/api` → `http://localhost:8080`.
- `server`: `npm run build` (tsc) → `server/dist/index.js`, started with `node dist/index.js`. `npm run dev` = `tsx watch src/index.ts`. `npm test` = vitest run. `npm run hash-password` prints a bcrypt hash (reads the password from stdin, no echo).
- The server serves the SPA from `process.env.STATIC_DIR` (default `path.resolve(__dirname, '../../web/dist')`), with index.html fallback for non-`/api` GETs. The Dockerfile copies `web/dist` to `/app/public` and sets `STATIC_DIR=/app/public`.
- Listen on `process.env.PORT || 8080`.

## Environment variables (server)
`NODE_ENV, PORT, BOOTSTRAP_ADMIN_USERNAME (default "drew"), BOOTSTRAP_ADMIN_NAME (default "Drew"), PLAID_CLIENT_ID, PLAID_SECRET (sandbox secret), PLAID_PRODUCTION_SECRET (optional), SESSION_SECRET, APP_PASSWORD_HASH, GOOGLE_CLOUD_PROJECT, FIRESTORE_DATABASE (default "finance"), FIRESTORE_EMULATOR_HOST (dev), KMS_KEY_NAME (full resource name of the key; unset → dev crypto), DEV_ENCRYPTION_KEY (64 hex chars = 32 bytes), APP_TIMEZONE (default America/Denver), PUBLIC_URL (public base URL, e.g. https://reserve.example.com or the run.app URL), RUN_SERVICE_URL (the run.app URL), SCHEDULER_SA_EMAIL, STATIC_DIR`

Cloud Run secret env mapping: `PLAID_CLIENT_ID←plaid-client-id`, `PLAID_SECRET←plaid-secret`, `PLAID_PRODUCTION_SECRET←plaid-production-secret` (mounted only when the secret has a version), `APP_PASSWORD_HASH←app-password-hash`, `SESSION_SECRET←session-secret`.

OIDC on `/api/internal/sync`: the audience must be either `RUN_SERVICE_URL` or `PUBLIC_URL`, and the email must be `SCHEDULER_SA_EMAIL` with `email_verified`. Cloud Scheduler targets `${RUN_SERVICE_URL}/api/internal/sync` with audience `RUN_SERVICE_URL`.

## API conventions
- JSON everywhere. Errors are `{ "error": string }` with an appropriate status. A 401 means the user isn't logged in. A 403 `{error:"password_change_required"}` on any non-auth route means the account must change its password first (the web routes to the change-password screen). `/api/*` responses are `Cache-Control: no-store`.
- State-changing requests (POST/PUT/PATCH/DELETE) to session-protected routes, and to every `/api/auth/*` route, must carry `X-Requested-With: reserve`, or they get a 403.
- Money is a JS number in dollars. Dates are `YYYY-MM-DD` strings. Timestamps are ISO strings.
- `GET /api/health` (public) → `{ ok: true }`

## Response shapes (in addition to the prompt §5)
```ts
type Group = 'cash'|'investments'|'retirement'|'credit'|'loans'|'other';
type ItemStatus = 'ok'|'login_required'|'error';

see "Accounts and MFA" below for /api/auth/* and /api/users
POST /api/sync → {ok:true, skipped?:true, lastSyncAt:string|null}
POST /api/items/:id/sync → {ok:true, status:ItemStatus, lastSyncAt:string|null} | 404   // not debounced; web calls it after Plaid Link update-mode (reconnect) success
GET  /api/categories (session) → [{key, label}]   // built-ins (incl. income/transfer/other), then the environment's custom ones as {key, label, kind:'spend'|'income', custom:true}; see "Custom categories"

GET /api/summary → { netWorth, assets, liabilities, delta, deltaLabel /* "past month" | "past 3 months" | "past year" | "all time" */,
  series:[{date, value}], groups:[{group:Group, label, total /* positive number; liabilities are flagged by group */, count, subtitle}],
  lastSyncAt: string|null, hasAccounts: boolean }

GET /api/accounts → {
  groups: [{ group:Group, label, total, accounts: Account[] }],   // only non-empty groups, order cash,investments,retirement,credit,loans,other
  items:  [{ id, institutionName, status:ItemStatus, error:string|null, lastSyncAt, newAccountsAvailable:boolean }] }
Account = { id, itemId, institutionName, name, officialName, mask, type, subtype, group:Group,
            current, available, limit, currency, hidden }

GET /api/transactions?kind=spend|income|transfer&q=&before=<cursor>&limit=50 → {
  days:[{ date, label /* Today | Yesterday | Tue, Nov 17 */, items: Tx[] }],
  nextCursor: string|null, monthSpent, monthEarned, month /* YYYY-MM, current month in APP_TIMEZONE */ }
Tx = { id, date, name, merchantName, amount /* Plaid sign: + = out */, category, categoryLabel,
       kind, pending, logoUrl, accountId, accountName, userCategory:boolean }

GET  /api/transactions/:id → TxDetail | 404 (other environment's id too)   // see "Transaction details"
PATCH /api/transactions/:id {category, applyToMerchant?} → Tx
GET  /api/budgets?month=YYYY-MM → per prompt (top-level `spent` sums only categories that have a limit, so `limit`/`spent`/`left` are comparable; `pct` is an integer 0–100, can exceed 100; web derives its own ratio from spent/limit); categories cover every spend category that has a limit or any spending
PUT  /api/budgets {limits} → {ok:true}
GET  /api/cashflow → per prompt (upcoming[].direction = 'in'|'out', amount positive)
POST /api/plaid/link-token {itemId?} → {link_token}
POST /api/plaid/exchange {public_token, institution:{institution_id, name}} → {ok:true, itemId}
DELETE /api/items/:id → {ok:true}
PATCH /api/accounts/:id {hidden} → Account
POST /api/dev/seed (non-production only, session required) → {ok:true, itemId}
```

## Accounts and MFA

Finance data belongs to an **environment** (a household), see "Environments" below; inside one, everyone sees the same data. A user has a role (`admin`|`member`) per environment they belong to, and `/api/users` is for admins of the active environment. TOTP is required for every account. Firestore: `users/{userId}` and `usernames/{username}` → `{userId}` (uniqueness, written in one transaction). User fields: username, displayName, initials, passwordHash (bcrypt 12; new hashes are `bcrypt-sha256$` + bcrypt of base64(SHA-256(NFKC password)) so nothing past 72 bytes is truncated; older plain-bcrypt hashes still verify), memberships (`{envId: 'admin'|'member'}`), platformOwner, lastEnvId, (legacy `role`, read only by the migration), totpSecretEnc (`kms:`/`dev:` ciphertext), totpPendingEnc (enrollment in progress), totpEnabled, totpLastStep, recoveryCodes (HMAC-SHA256 hex under a key derived from SESSION_SECRET with label `recovery-codes`, single-use; rotating SESSION_SECRET therefore invalidates unused recovery codes), mustChangePassword, sessionVersion, disabled, failedLogins, failedWindowStart, lockedUntil, createdAt, createdBy, lastLoginAt.

Cookies (all `httpOnly; SameSite=Strict; Path=/`, `Secure` in production):
- `reserve_pending`: 5 min, HS256 JWT `{sub, sv, stage:'mfa'|'enroll'|'change_password', typ:'pending', aud:'reserve:pending', jti}`. Only `/api/auth/mfa*` and `/api/auth/password` read it.
- `reserve_session`: 30 days, `{sub:userId, sv, typ:'session', aud:'reserve:session', jti}`. The two token kinds use different keys derived from `SESSION_SECRET` (HMAC with a purpose label), so neither verifies as the other.
- `requireSession` loads the user (in-memory cache, 30 s, dropped on writes made through this instance) and rejects with 401 when the user is missing or disabled, `sv` differs from `sessionVersion`, or `totpEnabled` is false. It sets `req.user = {id, username, displayName, initials, platformOwner, envId, role}` (`envId`/`role` = the session's active environment, or null/null) and `req.envId`. The session token carries `env` (a preference): the active environment is that one if the user is still a member, else `lastEnvId`, else their only (or first) membership, else none.

```ts
type AuthUser = { id; username; displayName; initials; platformOwner: boolean; envId: string|null; role: 'admin'|'member'|null };
type EnvSummary = { id; name; role: 'admin'|'member' };
type PublicUser = { id; username; displayName; role /* in the active env */; totpEnabled: boolean; disabled: boolean; lastLoginAt: string|null; createdAt: string; otherEnvironments: number };

POST /api/auth/login {username, password} → 200 {next:'mfa'|'enroll'|'change_password'} + reserve_pending
     // 'change_password' when mustChangePassword and no TOTP yet: the temporary password must be replaced BEFORE enrolling
     | 401 {error:"Invalid username or password"} (unknown user, wrong password, disabled and locked accounts are indistinguishable) | 429
POST /api/auth/mfa {code} (pending stage 'mfa'; code = 6-digit TOTP, +/-1 step, or a recovery code xxxx-xxxx)
     → 200 {ok:true, mustChangePassword, recoveryCodesRemaining} + reserve_session, pending cleared
     | 401 {error:"Invalid code"} | 401 {error:"Session expired. Sign in again."} | 429
POST /api/auth/mfa/setup {code?} (pending 'enroll'; or a full session, which must send the current TOTP `code`)
     → {otpauthUrl, secret, qrSvg}   // label "Reserve:<username>", issuer "Reserve", SHA1/6/30; qrSvg is an inline SVG string
POST /api/auth/mfa/enable {code} → 200 {ok:true, recoveryCodes:string[10] /* shown once */, mustChangePassword}
     // from 'enroll' it also sets reserve_session and clears pending | 401 {error:"Invalid code"} | 409 if setup was not called
GET  /api/auth/me → 200 {authenticated:true, user:AuthUser, mustChangePassword} | 401
PATCH /api/auth/me {displayName /* 1-60, trimmed */} → same shape as GET (session; initials recomputed: first letters of the first and last words, or the first two letters of a single word)
POST /api/auth/password {currentPassword, newPassword /* password policy, see below */} → {ok:true}   // full session: bumps sessionVersion, re-issues this session
     // with a pending 'change_password' token (needs the temporary password): → {ok:true, next:'enroll'} + a fresh pending 'enroll' cookie, no session
POST /api/auth/recovery-codes {code /* current TOTP */} → {recoveryCodes:string[10]}    // replaces the old set; blocked while mustChangePassword
POST /api/auth/logout → {ok:true}   // clears both cookies
```
- Brute-force limits: the per-IP login limiter (5 failed attempts / 15 min) stays. Per account, 10 failed password or MFA attempts within 15 minutes set `lockedUntil` (+15 min; a locked login answers with the same generic 401). MFA, enable, re-enroll and recovery-code regeneration also allow 5 failures per 5 minutes per pending/session token or IP (429). A completed MFA login (not a password-only success) resets the counters.
- TOTP replay: the accepted time step is written to `totpLastStep` in a transaction; a code at a step <= the stored one is rejected. A recovery code is removed in a transaction, so only one request can spend it.
- A temporary password (new user or admin reset) never lets anyone enroll a factor: a user with `mustChangePassword` and no TOTP gets stage `change_password`; `enroll` tokens are refused while `mustChangePassword` is set. So an admin who knows the temporary password cannot pre-enroll an authenticator. The bootstrap admin (own password) goes straight to `enroll`. A user who already has TOTP (admin password reset) answers MFA first and then meets the in-session `password_change_required` gate.
- Enrollment: `setup` stores the new secret encrypted as pending only. An `enroll` token can never replace an enabled factor.

### Users (admin of the ACTIVE environment: 401 without a session, 403 for a member, 403 `no_environment` without one)
```ts
GET    /api/users → {users: PublicUser[]}                       // members of the active environment only
POST   /api/users {username /* 3-32 of [a-z0-9._-], lowercased */, displayName /* 1-60 */, role, temporaryPassword? /* policy-compliant; required for a new account */}
         → 201 PublicUser & {existing: boolean} | 409 (already in this environment) | 400 {error, reasons}
         // new username: creates the account (mustChangePassword, no TOTP). Existing username (e.g. from another household): only the membership is added; their password, MFA and name are untouched and temporaryPassword is ignored.
PATCH  /api/users/:id {displayName?, role?} → PublicUser | 404 | 403     // role is per environment; displayName only for people in a single environment
POST   /api/users/:id/reset-password {temporaryPassword} → {ok:true}     // mustChangePassword, bumps sessionVersion, clears lockout
POST   /api/users/:id/reset-mfa → {ok:true}                              // clears TOTP + recovery codes, bumps sessionVersion
DELETE /api/users/:id → {ok:true} | 404                                  // removes the membership only; the account and other memberships stay
```
Every target must belong to the active environment, else 404. **Reset password / MFA is refused with 403 for anyone who belongs to more than one environment** (they have one set of credentials shared by households; only the platform owner may reset them, below). Env admins cannot disable accounts.
Guards (400 `{error}`; checked inside the write transaction): an admin cannot remove or demote themselves, and the last active admin of the environment cannot be removed or demoted. Responses are an allow-list: never `passwordHash`, `totpSecretEnc`, `totpPendingEnc` or `recoveryCodes`.

## Environments (multi-household tenancy)

Collections: `environments/{envId}` `{name, createdAt, createdBy, migration?}`. Membership lives on the user (`memberships`). Every finance collection (items, accounts, transactions, merchantRules, snapshots, recurring, settings, recurringCosts, goals, categories) carries `envId`.
- **Isolation is structural**: route and sync code only reaches finance data through `EnvRepo` (`server/src/lib/envRepo.ts`): every query is `where envId == <session env>`, every write stamps `envId` and refuses to overwrite another environment's document, every by-id read verifies `envId` (404 otherwise). Collections keyed by something not globally unique use ids `<envId>__<key>`: `snapshots/<env>__<date>`, `merchantRules/<env>__<merchant>`, `settings/<env>__budgets`. A test forbids routes from importing the raw collections.
- Plaid: link tokens use `client_user_id = env-<envId>`; an exchange stamps the item with the session's env. Webhooks and the scheduled sync have no session: they find the stored item, take its `envId`, and every write inherits it. `POST /api/sync` syncs only the active environment (debounced per environment); `/api/internal/sync` syncs all.
- Data routes answer `403 {error:"no_environment"}` when the session has no active environment (zero memberships). The platform owner is **not** a member of other households and gets no access to their data.
```ts
GET  /api/environments → {current: string|null, environments: EnvSummary[]}        // my environments + role
POST /api/environments/switch {envId} → {ok, current, environments} + new reserve_session | 403 (not a member)   // remembered as lastEnvId
PATCH /api/environments/:id {name} → {id, name} | 404          // admin of that environment (404 for everyone else, including the platform owner)
GET  /api/auth/me → also {environment: EnvSummary|null, environments: EnvSummary[]}
```
### Platform owner (`platformOwner` users only, 403 otherwise)
```ts
GET    /api/platform/environments → {environments: [{id, name, createdAt, memberCount, admins: [{id, displayName, username}]}]}
POST   /api/platform/environments {name, admin: {username, displayName, temporaryPassword? }} → 201 {environment, admin, existing}   // validated before anything is created
POST   /api/platform/environments/:id/admins {username, displayName, temporaryPassword?} → 201 | 409 if the environment already has an admin
PATCH  /api/platform/environments/:id {name} → {id, name} | 404
DELETE /api/platform/environments/:id → {ok:true} | 409 unless it has no members and no linked institutions
GET    /api/platform/users → {users: [{id, username, displayName, disabled, platformOwner, totpEnabled, environmentCount}]}
PATCH  /api/platform/users/:id {disabled} → global enable/disable (not yourself); disabling bumps sessionVersion
POST   /api/platform/users/:id/reset-password {temporaryPassword} | POST .../reset-mfa     // any account; the only route for people in several environments
```

## Password policy (NIST SP 800-53 Rev 5 IA-5(1) -> SP 800-63B)
`server/src/lib/passwordPolicy.core.ts` (byte-identical copy in `web/src/`, enforced by a test): 16-128 characters (Unicode code points after NFKC; never truncated), at least one uppercase, lowercase, digit and symbol, not on the bundled list `server/data/common-passwords.txt` (a few thousand entries, matched case-insensitively and with leet/edge-stripping, or when a listed word of 8+ characters makes up 60% of it), no context words (username, display-name words, `reserve`, `finance`, `slotted`; substring, case-insensitive), no run of 4+ identical characters, no sequences (abcd, 4321) covering most of it, not the current password. No periodic rotation. Failures answer `400 {error: <first message>, reasons: [{code, message}]}`.
Applies to: `POST /api/auth/password` (including the forced first-sign-in change), admin-supplied temporary passwords (users, platform routes, CLI) and generated ones (20 characters from a CSPRNG, every class guaranteed). **Existing accounts:** at login, after a correct password, if the plaintext fails the policy `mustChangePassword` is set (audit `password_policy_upgrade_required`), so they pick a compliant one before reaching data.

### Bootstrap
While `users` is empty, `POST /api/auth/login` with `username == BOOTSTRAP_ADMIN_USERNAME` and a password that matches `APP_PASSWORD_HASH` creates the environment "Home" (fixed id `home`) and that user as platform owner + admin of it (`BOOTSTRAP_ADMIN_NAME`, password re-hashed at cost 12) and answers `{next:'enroll'}` (or `change_password` when that password fails the policy). Once any user exists `APP_PASSWORD_HASH` is ignored.

### Audit log
One JSON line per event on stdout (`severity`, `message:"auth:<event>"`, `event`, `userId`, `username`, `ip`, `reason`/`changes`): login success/failure/lock, bootstrap, MFA success/failure/rate-limit/recovery-code use, enrollment, password change, recovery-code regeneration, user created/updated/password-reset/mfa-reset/disabled/enabled, environment created/renamed/deleted/switched/migrated, membership added/removed/role-changed (with `envId`, `envName`), password-policy upgrade required, logout. Never passwords, codes, secrets or tokens; unknown usernames are not logged.

## Recurring costs and savings goals

Both are session-protected, the state-changing calls need `X-Requested-With: reserve`, and bodies are zod-validated (`400 {error:"Invalid request"}`). Collections: `recurringCosts/{id}`, `goals/{id}`. Daily `snapshots/{date}` now also carry `balances: {accountId: current}` (all accounts, hidden included); goals use them for the savings rate.

### Recurring costs
```ts
type RecurringStatus = 'paid'|'due_soon'|'upcoming'|'overdue';
Cost = { id, name, amount /* >0 */, dayOfMonth /* 1-31, clamped to the month's length */, category /* a spend category key */,
         categoryLabel, matchMerchant: string|null /* stored normalized, e.g. "netflix" */, active: boolean }

GET /api/recurring-costs?month=YYYY-MM (default: current month in APP_TIMEZONE) → {
  month, totalMonthly /* active costs */, paidCount, paidAmount, upcomingCount /* active and unpaid, overdue included */, upcomingAmount,
  items: (Cost & { dueDate, status: RecurringStatus, paidTxId: string|null, paidDate: string|null })[],   // sorted by dueDate
  detected: [{ streamId, description, averageAmount, frequency, predictedNextDate: string|null, lastDate: string|null }] }  // Plaid outflow streams not already tracked
POST   /api/recurring-costs {name, amount, dayOfMonth, category?='bills', matchMerchant?: string|null, active?=true} → 201 Cost
PATCH  /api/recurring-costs/:id  (any subset of the POST fields) → Cost | 404
DELETE /api/recurring-costs/:id → {ok:true} | 404
```
- Paid: a transaction in that month (money out, any account) whose normalized merchant name or raw name equals, or contains on whole hyphen-delimited words, the normalized `matchMerchant` (else the normalized `name`), with amount within +/-15% of the cost. The closest amount wins.
- Status: paid, else overdue when the due date is before today, else due_soon when within 5 days (including today), else upcoming. All dates are in APP_TIMEZONE. Inactive costs are listed but excluded from the totals and the forecast.
- A detected stream is hidden once its normalized description matches a tracked cost.
- `GET /api/cashflow` merges active costs into the forecast as MONTHLY outflows (next occurrence on/after today; the current month is skipped once the cost is paid). A Plaid outflow stream with the same normalized merchant is dropped (the manual cost wins).

### Goals
```ts
type Pace = 'ahead'|'on_track'|'behind'|'done'|'no_date';
Goal = { id, name, targetAmount, targetDate: string|null, source:'accounts'|'manual', accountIds: string[],
         current, pct /* 0-100, capped, 1 decimal */, remaining, monthlyNeeded: number|null, expectedPct: number|null, pace: Pace,
         projectedDate: string|null, countOnlyNew: boolean, manualAmount: number, createdAt: string }

GET /api/goals → { goals: Goal[] /* not archived, oldest first */,
                   summary: { totalSaved /* each goal capped at its target */, totalTarget, onTrack /* ahead + on_track + done */, behind } }
POST   /api/goals {name, targetAmount, targetDate?: YYYY-MM-DD|null, source, accountIds? (required, non-empty, must exist, for 'accounts'),
                   countOnlyNew?: boolean, manualAmount?: number>=0 (manual)} → 201 Goal
PATCH  /api/goals/:id  (any subset of the POST fields, plus archived: boolean) → Goal | 404
DELETE /api/goals/:id → {ok:true} | 404
POST   /api/goals/:id/contribute {amount /* non-zero; negative = withdrawal */, date?: YYYY-MM-DD} → Goal
         | 400 if the goal is not manual or the withdrawal exceeds the saved amount | 404
```
- `current`: accounts goals = sum of the linked accounts' current balances (hidden accounts allowed) minus `startingBalance`, which is captured when "count only new savings" is on (at creation, when it is switched on, or when the linked accounts change). Manual goals = `manualAmount` + the sum of contributions.
- `expectedPct` is linear from createdAt (APP_TIMEZONE date) to targetDate. Ahead if pct >= expectedPct + 5, behind if pct < expectedPct - 5, otherwise on_track; done when current >= target; no_date without a target date. `monthlyNeeded` = remaining / months left (days / 30.4375, rounded up, at least 1); null when done or undated.
- `projectedDate` comes from the 90-day savings rate: accounts goals use the snapshots' per-account balances plus the live balance (needs >= 7 days of history); manual goals use the contributions in the window averaged over 30-90 days. null when the rate is <= 0 or unknown, and when done. The math lives in `server/src/lib/goals.ts`.


## Environments migration and the admin CLI

`runMigration` (`server/src/lib/migrate.ts`) runs at server startup (before listening; exits on failure so the previous revision keeps serving) and via the CLI. Idempotent. With no environments and existing users/data it creates "Home" (id `home`), converts each user's global role into a membership of Home (`lastEnvId` too), marks `BOOTSTRAP_ADMIN_USERNAME` (else the oldest admin) as `platformOwner`, stamps `envId: "home"` on every finance doc lacking one (batches <= 500 writes; snapshots, merchantRules and settings are moved to `home__<id>`), then records `migration.completedAt` on the Home environment; afterwards startup costs one document read. Fresh installs do nothing (bootstrap login creates Home). Legacy `users.role` is left in place and unused.

`server/src/cli/admin.ts` (`npm run admin -- ...`, wrapper `scripts/admin.sh <project-id> <command>`) uses the operator's Application Default Credentials (`gcloud auth application-default login`): `reset-password <username> [--reset-mfa]` (prints a compliant temporary password once on stdout; creates the platform owner when there are no users at all), `migrate`, `list-users`. Every run writes an audit line (stderr) and a durable `adminAudit/{id}` document.


## Plaid mode per environment

- `environments/{id}.plaidMode: 'sandbox' | 'production'`. New environments: `production` (the platform owner may choose `sandbox` at creation via `POST /api/platform/environments {plaidMode}`). The startup migration (`migratePlaidModes`, also run by `admin migrate`) gives every environment without one `sandbox` (written only while missing, in a transaction) and stamps every item without `plaidMode` with its environment's mode. Idempotent. The fresh-install "Home" is created as `sandbox`.
- `items/{id}.plaidMode` is set at exchange time and is authoritative for sync, refresh, removal, update-mode link tokens, the scheduler and webhooks. A missing value means sandbox.
- `PATCH /api/platform/environments/:id {name?, plaidMode?}` (platform owner): changing the mode answers `409` while the environment has any item. CLI: `list-envs`, `set-env-mode <env> <mode>` (same rule).
- `GET /api/platform/environments` rows add `plaidMode`, `hasItems`; the response adds `productionAvailable`. `/api/auth/me` and `/api/environments` entries (`environment`, `environments[]`) add `plaidMode` and `plaidAvailable` (credentials for that mode are configured).
- `POST /api/plaid/link-token` and `/exchange` answer `503 {error:"bank_linking_unavailable"}` when the mode has no credentials. Link tokens carry `redirect_uri = ${PUBLIC_URL}/oauth-return` (retried without it when Plaid answers `INVALID_FIELD` because the URI is not registered in the dashboard).
- Webhooks: the verifier returns the Plaid environment whose key verified the JWT; the route rejects (401) when it differs from the stored item's mode.
- Web: `/oauth-return` (inside the authenticated shell) resumes Link with `receivedRedirectUri` from the link token saved in sessionStorage/localStorage.


## Custom categories (per environment)

- Collection `categories/{key}` (env-scoped through `EnvRepo.categories`, doc id = key): `{envId, key, label, kind:'spend'|'income', createdAt, createdBy /* user id */}`. Keys are `c_<random>` (built-in keys never start with `c_`, so they cannot collide). Labels: trimmed, 1-32 chars, no control characters, unique per environment case-insensitively and against built-in labels. At most 50 per environment. Any member of the environment (not just admins) can create, rename and delete. Audit events `category_created`, `category_renamed`, `category_deleted` (fields: userId, username, ip, envId, changes).
- Resolver: `CategorySet` (`server/src/lib/categories.ts`), built by `loadCategories(repo)` once per request (`categoriesFor(req)` in `routes/util.ts`) and used for every label, kind, and key validation (recategorize, merchant rules, budget limits, recurring costs, budgets, CSV, search) and by sync (`buildTransactionDoc` takes `cats`). The global `isCategoryKey` / `categoryLabel` / `kindOf` / `SPEND_CATEGORIES` remain only as built-in helpers. A key that is not a built-in or of this environment is invalid (`400 {error:"Invalid request"}`); keys of other environments are indistinguishable from unknown. Plaid's automatic mapping (`mapCategory`) stays built-in; a merchant rule whose category is not valid in the environment is ignored during sync.
- Budget limits and recurring costs accept spending categories only (built-in or custom spend); income/transfer keys are 400.
```ts
GET    /api/categories → [{key,label} /* built-in */ | {key,label,kind,custom:true}]
POST   /api/categories {label, kind:'spend'|'income'} → 201 {key,label,kind,custom:true} | 400 | 409 {error,code:'duplicate'|'cap'}
PATCH  /api/categories/:key {label?, kind?} → {key,label,kind,custom:true}   // 404 unknown/other env, 400 built-in, 409 duplicate; 409 code 'kind_in_use' when the kind changes while any transaction uses it (spend -> income also while a budget limit or recurring cost uses it)
DELETE /api/categories/:key?reassignTo=<key> → {ok:true, moved:<transactions moved>}
GET    /api/categories/:key/usage → {transactions, rules, budget:boolean, recurring}   // what a delete would move
```
- Delete moves every transaction (`category`, `kind`, and `userCategory` when it was the key), merchant rule, budget limit and recurring cost using the category to `reassignTo`, in batches of <= 500 writes, then removes the category (so a failed delete can be repeated). The default target is `other` (`income` for an income category). The target must exist in the environment, differ from the key, and have the same kind (spending moves to spending, income to income): 400 otherwise. A moved budget limit is added to the target's existing limit.
- Creates, renames and deletes in one environment are serialized per server process so concurrent requests cannot both pass the duplicate and cap checks; across Cloud Run instances this is best effort.
- Queries added: `transactions where envId == X and category == Y` (equality only, served by the automatic single-field indexes; no composite index needed).


## Transaction details

- Sync stores these optional fields on `transactions/{id}` when Plaid sends them (allow-list in `transactionDetails`, `server/src/lib/sync.ts`): `originalDescription, authorizedDate, authorizedDatetime, datetime, paymentChannel, location{address,city,region,postalCode,country,storeNumber}, website, merchantEntityId, pfcConfidence, counterparties[{name,type,website,logoUrl,confidenceLevel}] (max 5), checkNumber, transactionCode, pendingTransactionId, isoCurrencyCode`. Never stored: `payment_meta` (reference, payee, PPD id, ...), latitude/longitude, account owner. Website values are kept only when they are http(s) URLs. Existing documents get the fields the next time Plaid reports them as added or modified.
- Backfill: `admin backfill-tx-details [--env <id|name>]` (CLI, needs the Plaid keys in its environment) clears each item's sync cursor and syncs, so Plaid re-sends the whole history (as far back as the item allows, up to 730 days) through the normal upsert: hand-set categories (`userCategory`) are kept, merchant rules still apply. It is idempotent and safe to repeat; a failed run leaves the cursor empty, which only means the next scheduled sync is a full one. It writes an `adminAudit` record. Without running it, only new or updated transactions carry the details.
- `GET /api/transactions/:id` → the `Tx` fields plus `accountMask, categorizedBy:'plaid'|'rule'|'user', plaidCategory:{primary,detailed,path /* "Transportation › Gas" */,confidence /* "High confidence" */}|null, originalDescription, authorizedDate, authorizedDatetime, datetime, paymentChannel, location, website, merchantEntityId, counterparties[], checkNumber, transactionCode, pendingTransactionId, isoCurrencyCode` (absent values are `null`, counterparties `[]`). `categorizedBy` is `user` when `userCategory` is set, `rule` when a merchant rule for the merchant currently holds the same category, else `plaid`. Labels come from `server/src/lib/pfcLabels.ts` (documented Plaid taxonomy, falling back to the title-cased code).
- Web: the transaction sheet shows these under "Details" (hidden when empty). Website links open with `rel="noopener noreferrer"`; counterparty logos render only from `plaid-merchant-logos.plaid.com`, which the CSP `img-src` already allows, so no CSP change is needed.


## Built-in categories are customizable per environment

- Overrides live in the env-scoped settings document `categoryOverrides` (`settings/<env>__categoryOverrides`): `{overrides: {<builtinKey>: {label?: string, deleted?: true, reassignTo?: <key>}}}`. `CategorySet` applies them: a deleted built-in is absent from every list, picker, budget, export and from key validation (`isKey` false); a renamed one carries its new label everywhere. A stray document still in a deleted built-in keeps its original kind.
- `other`, `income` and `transfer` are **required** (`required: true`): they can be renamed, never deleted (`400 code:'required'`). Everything else, built-in or custom, can be renamed and deleted. The kind of a built-in never changes (`400`).
- `GET /api/categories` now returns `{key,label,kind,custom,required}` for every entry (built-ins used to be `{key,label}` only). `?includeDeleted=1` appends the environment's deleted built-ins with their default label and `deleted:true`.
- `PATCH /api/categories/:key {label}` works for built-ins (renaming back to the default label clears the override). `DELETE /api/categories/:key?reassignTo=` works for built-ins with the same flow and rules as custom ones (same-kind target, default `other`, batches <= 500, moves transactions, rules, limits and recurring costs); it then records `{deleted:true, reassignTo}`. Deleting a custom category that a deleted built-in pointed at rewrites those `reassignTo` values to its own target.
- Plaid auto-mapping: `buildTransactionDoc` applies `CategorySet.resolve(mapCategory(...))`: a mapped key that is deleted for the environment follows its recorded `reassignTo`, through chains (guarded against loops), finally `other`. This holds for sync and for `admin backfill-tx-details` (same code path). Hand-set categories and valid merchant rules still win.
- Recurring costs: the default category (when omitted) is `resolve('bills')`.
- `POST /api/categories/:key/restore` undeletes one built-in (409 `duplicate` if its default label is now used by a visible category; 400 if it is not deleted). `POST /api/categories/restore-defaults` undeletes all and resets all built-in labels, returns `{ok, restored:[labels], skipped:[labels]}` (a built-in whose default name is taken by a custom category stays as it is and is listed in `skipped`). Transactions moved at deletion time stay where they are.
- Labels are unique case-insensitively across visible built-ins and custom categories; a deleted built-in's label is free to reuse.
- Audit events: `builtin_category_renamed`, `builtin_category_deleted`, `builtin_category_restored`, `builtin_categories_restored`.
- Web: one unified list (spending A to Z with Other last, then income, then transfer), every row opens rename/delete (required rows: rename only, labelled "Required"), a collapsed "Show deleted (n)" list with per-row Restore, and "Restore default categories" with a confirmation that explains moved transactions stay.


## Net-worth history (estimated) and Activity filters

- `GET /api/summary` -> `series: {date, value, estimated?: true}[]` and `estimate: {until, hasInvestments} | null`. A real daily snapshot always wins for its date; days before the first snapshot and any gaps are filled from a reconstruction (`estimated: true`). `until` = the first real point; `hasInvestments` = a visible investment/retirement account exists (market movement is not in transactions, so those balances are only as good as contributions/withdrawals explain). Today's point is the live total.
- Reconstruction (`server/src/lib/history.ts`): per account, balance(D) = current minus the effect of posted transactions dated after D. Effect on the account's own balance: asset (cash, investments, retirement) `-amount`; liability (credit, loans; balance = amount owed) `+amount` (Plaid: positive amount = money leaving the account). Pending is ignored, hidden accounts are excluded, history starts at the earliest posted transaction (at most 730 days). It is persisted as one document per environment, `settings/<env>__history` (`{history: {points, hasInvestments, builtAt}}`), rebuilt at the end of every sync that changes transactions, on `syncAll`, and when an account is hidden/shown or a connection is removed; a missing document is built on first read. A summary read costs one extra document read; the real snapshots (and the goals' savings-rate maths) are untouched.
- `GET /api/transactions` and `GET /api/transactions.csv` accept the same filters (zod, `400 {error:"Invalid request"}` when malformed; every one combines with AND, repeated or comma-separated values inside one filter combine with OR): `q`, `month=YYYY-MM`, `from`/`to` (YYYY-MM-DD, inclusive), `merchant` (normalized merchant name falling back to name, as `normalizeMerchant`, the facet `key`), `category` (keys), `account` (ids), `kind=spend|income|transfer`, `by=auto|rule|user` (auto = Plaid, rule = a merchant rule currently holds the category, user = hand-set), `status=pending|posted`, `channel=online|in_store|other` (missing = other), `min`/`max` (absolute amount, inclusive), `desc=1` (has bank description), `uncategorized=1` (category resolves to Other). No `month`/`from`/`to` means all time (the CSV used to default to the current month). Hidden accounts are always excluded.
- List response: `{days, nextCursor, totals}`; `totals = {count, spent, earned}` over the whole filtered set, present on the first page only (`null` when `before` is sent). `monthSpent`/`monthEarned`/`month` are gone. The `before=<date>|<id>` cursor contract is unchanged.
- `GET /api/transactions/facets` -> `{merchants: [{key,label,count}] (by count), accounts: [{id,name,mask,institutionName}]}` for this environment's visible accounts.
- Query plan: Firestore serves `month` (envId+month+date), else a single `kind` (envId+kind+date), plus a `date` range on either, all newest first through existing indexes; everything else is applied in memory while paging (an environment holds a few thousand transactions). No new composite index.
- Web: filters live in the URL (same param names, plus `month=all` for All time); the title and the Spent/Earned labels follow the period (`web/src/txFilters.ts`: "Nov Activity", "Oct 2025 Activity", "All Activity", "Oct 3 – Nov 12 Activity", "Since Oct 3", "Until Nov 12"). A date range replaces the month.
