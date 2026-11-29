# Reserve

A private personal finance app for one or more households (iPhone-first PWA) on GCP. Each household is an isolated *environment* with its own Plaid connections and data. Bank data comes from Plaid. React + Vite frontend and an Express API ship as one container on Cloud Run. Everything is Terraform, and deploys are one click from GitHub Actions with no JSON keys.

## Deploy to a fresh GCP project

Prerequisites: `gcloud` (logged in as a project owner), `gh` (optional but recommended), a GCP project with billing enabled, and a GitHub repo containing this code.

### 1. Bootstrap (once)

```bash
gcloud auth login
scripts/bootstrap.sh <PROJECT_ID> <github_owner/repo> [region]    # region defaults to us-central1
# optional custom domain: APP_DOMAIN=reserve.example.com scripts/bootstrap.sh ...
```

This is idempotent. It enables the bootstrap APIs, creates the versioned state bucket `<project>-tfstate`, the `deployer` service account, and a Workload Identity pool and provider restricted to your repo (`assertion.repository == 'owner/repo'`), and sets the repository variables `GCP_PROJECT_ID, GCP_REGION, WIF_PROVIDER, DEPLOYER_SA, TF_STATE_BUCKET` (and `APP_DOMAIN` if given). Without `gh`, it prints them for you to add under Settings > Secrets and variables > Actions > Variables.

### 2. Set GitHub secrets

```bash
scripts/set-secrets.sh <github_owner/repo>
```

It prompts (no echo) for `PLAID_CLIENT_ID`, `PLAID_SECRET` (the **sandbox** secret) and an optional `PLAID_PRODUCTION_SECRET` (press Enter to skip, run it again later to add it), and generates `APP_PASSWORD_HASH` from the password you choose (via `npm run hash-password`). The secrets live in GitHub only until the workflow copies them into Secret Manager.

### 3. Click Deploy

Actions > Deploy > Run workflow (it also runs on every push to `main`). The workflow:

1. Authenticates through Workload Identity Federation.
2. `terraform apply` phase 1: APIs plus the secret containers and the generated session secret. Cloud Run fails to create a revision that references a secret with no versions, so the secret values must exist before the service does.
3. Upserts the secret versions (a new version only if the value differs from `latest`; values are never printed). `plaid-production-secret` is optional: it is only mounted into Cloud Run once Secret Manager holds a version of it (see [Plaid environments](#plaid-environments)).
4. `terraform apply` phase 2: everything else (Firestore `finance` + indexes, KMS, Artifact Registry, service accounts, Cloud Run, Scheduler, domain mapping).
5. Builds and pushes the image, updates the Cloud Run service, smoke-tests `/api/health`, and writes the URL (and DNS records) to the job summary.

`PLAID_ENV` is gone: the Plaid environment is chosen per Reserve environment, not per deployment. The old `PLAID_ENV` repository variable, if you have one, is no longer read and can be deleted.

### 4. Add DNS records (custom domain, optional)

Set the `APP_DOMAIN` repository variable (for example `reserve.example.com`) and re-run Deploy. The domain mapping uses `google_cloud_run_domain_mapping`, which needs the **deployer service account to be a verified owner of the domain** in Google Search Console:

1. Verify the domain (or its parent) in Search Console with your own account (DNS TXT record).
2. In Search Console > Settings > Users and permissions, add `deployer@<PROJECT_ID>.iam.gserviceaccount.com` as an **Owner**.
3. Re-run Deploy. Create the DNS records listed in the job summary (or `terraform -chdir=infra output domain_dns_records`) at your DNS provider. Certificate provisioning can take up to an hour.

Without a domain, use the `*.run.app` URL from the summary.

### 5. Add to the iPhone home screen

Open the URL in Safari, sign in, tap Share, then **Add to Home Screen**. On first use, link a bank from the Wealth tab.

## Local development

Requirements: Node 22, `gcloud` with the Firestore emulator component (`gcloud components install cloud-firestore-emulator beta`), and **Java 21+** (the emulator needs it).

```bash
cp .env.example .env            # fill in Plaid sandbox keys, hash, DEV_ENCRYPTION_KEY (openssl rand -hex 32)
                                # first sign-in: username BOOTSTRAP_ADMIN_USERNAME + that password, then enroll an authenticator
(cd server && npm ci && npm run hash-password)   # paste the output into APP_PASSWORD_HASH
(cd web && npm ci)
scripts/dev.sh
```

`scripts/dev.sh` starts the emulator (:8081), the API (:8080, `tsx watch`) and Vite (:5173, proxying `/api`), and stops them all on Ctrl-C. With `KMS_KEY_NAME` unset, Plaid tokens are encrypted with AES-256-GCM using `DEV_ENCRYPTION_KEY`. In non-production, `POST /api/dev/seed` links a Plaid sandbox item.

## Environments (households)

One deployment can serve several households, e.g. you and your partner in one, your parents in another. Each **environment** has its own bank connections, accounts, transactions, budgets, goals and recurring costs; nobody can see another environment's data (every query and write is scoped by the session's environment inside `server/src/lib/envRepo.ts`).

- **People and roles.** A person can belong to several environments, with a role in each: *admin* (manages that environment's people: add, set role, reset password/two-step, remove, and rename) or *member*. Anyone in more than one environment gets a switcher in Settings > Environment (the choice is remembered at next sign-in).
- **Platform owner** (you, the bootstrap user). Settings > Environments: create an environment (choose Test or Production) and name its first admin (a temporary password is shown once), rename, delete empty ones, and the owner can disable accounts or reset credentials for people who are in several environments. The platform owner has **no** access to a household's finances unless they are a member of it. Environment admins can only remove someone from *their* environment; disabling an account is the platform owner's job.
- **Plaid.** Link a bank inside an environment and the item belongs to it. Webhooks and the scheduled sync find the item and write only into its environment. Each environment also has a Plaid mode, *Test (sandbox)* or *Production* (see [Plaid environments](#plaid-environments)).
- **Upgrading from the single shared household.** The first start of the new version migrates in place (see `docs/CONTRACT.md`, "Environments migration"): a "Home" environment is created, existing people become its members, the bootstrap user becomes platform owner and all existing data is stamped as Home's. It is idempotent. **Take a Firestore export first** (`gcloud firestore export gs://<bucket> --database=finance`), because snapshots, merchant rules and budget settings are re-keyed.
- A signed-in person with no environment sees a clear "No environment yet" screen.

## Password policy

Server-enforced (and mirrored with a live checklist in the app), following NIST SP 800-53 IA-5(1) / SP 800-63B plus a complexity rule: 16 to 128 characters (any Unicode, spaces allowed, never truncated), at least one uppercase, lowercase, digit and symbol, not on a bundled list of common passwords (`server/data/common-passwords.txt`), no username / display name / "reserve" / "finance" / "slotted" inside it, no runs of 4+ identical characters or simple sequences, and not your current password. There is no forced rotation. Generated temporary passwords are 20 characters from a CSPRNG and satisfy the policy. Existing accounts whose password fails the policy are asked to choose a new one at their next sign-in.

## Accounts & MFA

Accounts only control who can sign in; what they see depends on their environment. **TOTP two-step sign-in is required for every account.**

- **First sign-in (bootstrap).** While the `users` collection is empty, signing in as `BOOTSTRAP_ADMIN_USERNAME` (default `drew`) with the password behind `APP_PASSWORD_HASH` creates the environment "Home" and that account as platform owner and admin of it (`BOOTSTRAP_ADMIN_NAME`, default `Drew`), and goes to authenticator setup (after a password change first, if that password does not meet the policy). Scan the QR code, enter the code, and save the ten recovery codes (shown once). Once any user exists, `APP_PASSWORD_HASH` is ignored for login; leave the secret in place, nothing in the infra changes.
- **Adding people.** Settings > People > Add person (environment admins). New usernames get a generated temporary password to pass on out of band; at first sign-in they choose their own password first and only then set up their authenticator, so whoever issued the temporary password cannot enrol a device on that account. An existing username (say, from another household) is just added to this environment and keeps its own credentials.
- **Lost phone.** Sign in with a recovery code (each works once), or an environment admin uses People > Reset two-step sign-in, and the person re-enrolls at next sign-in. Admins can also reset a password. For people in more than one environment only the platform owner (or the CLI below) can reset. Anyone can change their display name under Settings > Your name; Settings > Recovery codes issues a fresh set (needs a current authenticator code).
- **Revoking access.** Resetting or disabling a person (and changing a password) bumps their `sessionVersion`, which signs out every device within 30 seconds at most. Removing someone from an environment ends their access to it within the same window. Rotating `SESSION_SECRET` still signs out everyone.
- **Storage.** `users/{id}` (with `memberships`, `platformOwner`) plus `usernames/{username}` (uniqueness, via a transaction). Passwords are bcrypt cost 12 over a SHA-256 prehash (so the whole password counts). TOTP secrets are encrypted with the same KMS key as the Plaid tokens (`kms:` prefix; AES-GCM with `DEV_ENCRYPTION_KEY` in dev). Recovery codes are stored only as HMAC-SHA256 hashes keyed from `SESSION_SECRET`. Auth events are logged as structured JSON (ids, usernames, IP), never passwords, codes or secrets.

## Break-glass admin CLI (forgotten password, lost MFA)

```bash
gcloud auth application-default login                       # once; your own Google account, no keys
scripts/admin.sh <project-id> list-users                    # username, platformOwner, memberships, mfaEnrolled, disabled
scripts/admin.sh <project-id> list-envs                     # id, name, Plaid mode, people, linked items
scripts/admin.sh <project-id> set-env-mode <env> sandbox    # or production; refused while the environment has linked items
scripts/admin.sh <project-id> reset-password drew --reset-mfa   # prints a temporary password ONCE on stdout
scripts/admin.sh <project-id> migrate                       # the environments migration (also runs at server start)
```
It talks straight to production Firestore as you (needs Firestore access on the project), asks you to type the project id before changing anything (skip with `--yes`), forces a password change at next sign-in, clears lockouts, and with `--reset-mfa` clears the authenticator and recovery codes. If there are no users at all it creates the username as platform owner and admin of "Home". Each run is logged and written to the `adminAudit` collection. See `scripts/admin.sh` for details.

## Plaid environments

Plaid's mode is a property of each Reserve environment, so one deployment can hold a sandbox playground next to real households.

- **Test (sandbox)**: fake banks, login `user_good` / `pass_good`. Shown with a small "Test" badge. The original "Home" environment is Test (the migration marks it so); keep it as your scratch space.
- **Production**: real banks. New environments default to Production. Plaid shut down the *Development* environment in 2024, so there is nothing between the two. Limited Production access is enough for a household or two.
- The platform owner picks the mode when creating an environment (Settings > Environments > New environment) and can change it later **only while that environment has no linked institutions** (Settings > Environments > the environment, or `scripts/admin.sh <project> set-env-mode <env> sandbox|production`). `scripts/admin.sh <project> list-envs` shows every environment's mode.
- Every linked item also records the mode it was linked in; that is authoritative for syncing, removal and its webhooks.
- **Credentials.** One `PLAID_CLIENT_ID`, plus a secret per Plaid environment: `PLAID_SECRET` is the **sandbox** secret (unchanged), `PLAID_PRODUCTION_SECRET` is the optional production one. `PLAID_ENV` no longer exists. Until the production secret is configured, production environments show "Bank linking isn't available yet" (the API answers `503 {"error":"bank_linking_unavailable"}`) and sandbox keeps working.
- **Adding the production secret.** Run `scripts/set-secrets.sh` and paste it (or `gh secret set PLAID_PRODUCTION_SECRET`), then re-run Deploy. Infra: `plaid-production-secret` always exists as a Secret Manager container (created in phase 1 with the others), and the runtime service account can always read it, but Cloud Run only mounts it as `PLAID_PRODUCTION_SECRET` when the workflow finds an enabled version in Secret Manager after the upsert step (`-var plaid_production_secret_enabled=true`). That is more robust than a placeholder version: no sentinel value can leak into the app, a missing secret can never stop a revision from starting, and a value added once keeps being mounted even if the GitHub secret is deleted later.
- **Webhooks.** A Plaid webhook key id belongs to one Plaid environment. The server looks the key up in sandbox and in production (cached per mode), accepts whichever verifies the signature, and then requires that environment to equal the stored item's mode. A webhook signed by sandbox cannot act on a production item, or the reverse. The body is parsed and trusted only after that.

### OAuth banks (Chase, Bank of America, Wells Fargo, Capital One, ...)

In production most large US banks use Plaid's OAuth flow: Link sends the user to the bank (its site or app), and the bank returns them to a registered redirect URI. Reserve handles this at `${PUBLIC_URL}/oauth-return`:

1. Every link token is created with `redirect_uri = ${PUBLIC_URL}/oauth-return` (sandbox too, so you can test with the sandbox institution "Platypus OAuth Bank", `ins_127287`). If Plaid rejects it because it is not registered yet, the server retries without it, so ordinary banks keep working and only OAuth banks wait for the dashboard setting below.
2. The web app saves the link token (sessionStorage, plus a short-lived copy in localStorage) before opening Link.
3. After the bank, `/oauth-return?oauth_state_id=...` re-opens Link with `receivedRedirectUri` and the saved token, then runs the normal exchange and returns to Wealth.

**Plaid dashboard.** Developers > API > Allowed redirect URIs: add exactly `https://<your PUBLIC_URL host>/oauth-return` (your custom domain if `APP_DOMAIN` is set, otherwise the `run.app` URL; Production requires https). Set it for both Sandbox and Production if you want to test OAuth in Test environments. Production OAuth institutions also need the "OAuth institutions" / security questionnaire approval in the dashboard before they become available.

**Limitations.** On an iPhone, when Link hands off to a bank's *app* (or the bank opens its page in Safari), iOS returns through a link that opens in **Safari, not the home-screen app**. Home-screen apps do not share storage with Safari, so the return page cannot find the saved link token and shows "We couldn't resume the bank connection". Nothing is linked and nothing is lost; start again from the home-screen app and choose the bank's web login if it offers one, or finish the link once in Safari (sign in there, then link). Banks that authenticate in the same browser window return into the home-screen app normally. If the app was evicted from memory during the handoff, the localStorage copy of the token lets it resume.

## Security model

- Named accounts with required TOTP MFA (see [Accounts & MFA](#accounts--mfa)) and a NIST-aligned password policy; households are isolated from each other (see [Environments](#environments-households)); HS256 session JWT in an `httpOnly; Secure; SameSite=Strict` cookie (30 days), revocable per user. Login is limited to 5 failed attempts per 15 minutes per IP and 10 per account. State-changing requests also need `X-Requested-With: reserve`.
- `helmet` with a CSP limited to what Plaid Link needs, plus HSTS.
- Plaid webhooks are verified (ES256 JWT, `iat` age, SHA-256 of the raw body). `/api/internal/sync` accepts only an OIDC token from the scheduler service account with the service URL as audience.
- Plaid `access_token`s are encrypted with Cloud KMS (key `plaid-tokens`, 90-day rotation) before they reach Firestore, and are never sent to the browser or logged.
- Cloud Run is publicly invocable (`allUsers`) because the app has its own login. No load balancer, no WAF.
- Least privilege: the runtime SA has `datastore.user`, `secretAccessor` on its five secrets only (the production Plaid secret is optional), and `cloudkms.cryptoKeyEncrypterDecrypter` on the one key. The scheduler SA has `run.invoker` on the service only. There are no service account keys anywhere; CI uses WIF, limited to this repo.
- **Terraform state**: the Plaid and password-hash values are added by the workflow and never touch state. The generated `session-secret` **is** in state (it comes from `random_password`). The state bucket is private (public access prevention, uniform access) and versioned; only the deployer SA (storage.admin on that bucket) and project owners can read it. Treat the bucket accordingly. To rotate the session secret (which signs out all sessions): `terraform -chdir=infra apply -replace=random_password.session` with your usual `-var`s, then redeploy.
- Note the deployer SA is powerful (project IAM admin). It can only be assumed by workflows from your repo, so protect the repo (branch protection on `main`).

## Costs

Only these services are used: Cloud Run (min instances 0, max 2, 1 vCPU / 512Mi), Firestore, Cloud KMS (one key), Secret Manager (five secrets, one optional), Cloud Scheduler (one job; the first three are free per billing account), and Artifact Registry (only the 10 most recent images are kept). For one user this is typically a few cents to a couple of dollars per month, mostly KMS and Secret Manager. Plaid has its own pricing for Production. There is no load balancer.

## Layout

```
web/      React + Vite PWA          server/   Express API (+ src/cli/admin.ts)
infra/    Terraform                 scripts/  bootstrap, set-secrets, dev, admin
Dockerfile  .github/workflows/deploy.yml  .env.example
```

Validate infrastructure locally: `terraform -chdir=infra init -backend=false && terraform -chdir=infra validate && tflint --chdir=infra`.
