#!/usr/bin/env bash
# Break-glass admin CLI against the real (production) Firestore, using YOUR Google account.
#
#   scripts/admin.sh <project-id> reset-password <username> [--reset-mfa]
#   scripts/admin.sh <project-id> migrate
#   scripts/admin.sh <project-id> list-users [--json]
#
# One-time setup on the machine you run this from (needs Node 22 and a Google account with Firestore access
# on the project, e.g. roles/datastore.user or project Owner):
#
#   gcloud auth application-default login
#
# That gives the CLI Application Default Credentials; no service-account keys are involved. The server code
# talks to Firestore database "finance" (override with FIRESTORE_DATABASE) in <project-id>. Anything but
# list-users asks you to type the project id first (skip with --yes).
#
# reset-password prints the temporary password ONCE on stdout (everything else goes to stderr), so you can
# capture it:   PW=$(scripts/admin.sh my-project reset-password drew --reset-mfa)
# The person must choose a new password at next sign-in. Use --reset-mfa if they also lost their authenticator
# and recovery codes. Every run is written to the Firestore collection "adminAudit".
#
# Against the local emulator instead:  FIRESTORE_EMULATOR_HOST=localhost:8081 scripts/admin.sh reserve-dev list-users
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ $# -lt 2 || "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//' >&2
  exit 2
fi

PROJECT="$1"; shift
if [[ "$PROJECT" == --* ]]; then
  echo "ERROR: the first argument must be the project id (got '$PROJECT')." >&2
  exit 2
fi

command -v node >/dev/null 2>&1 || { echo "ERROR: Node 22+ is required." >&2; exit 1; }
if [[ -z "${FIRESTORE_EMULATOR_HOST:-}" ]]; then
  command -v gcloud >/dev/null 2>&1 || { echo "ERROR: gcloud is required (gcloud auth application-default login)." >&2; exit 1; }
  if ! gcloud auth application-default print-access-token >/dev/null 2>&1; then
    echo "ERROR: no usable Application Default Credentials. Run: gcloud auth application-default login" >&2
    exit 1
  fi
fi

cd "$ROOT/server"
[[ -d node_modules ]] || { echo "Installing server dependencies (npm ci)..." >&2; npm ci --silent >&2; }

export GOOGLE_CLOUD_PROJECT="$PROJECT"
exec npm run --silent admin -- "$@" --project "$PROJECT"
