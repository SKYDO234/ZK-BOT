#!/usr/bin/env bash
# Curl-based smoke test against a running panel.
#   ./scripts/smoke.sh http://localhost:3000 admin 'password'
set -Eeuo pipefail
BASE="${1:-http://localhost:3000}"
USER="${2:-admin}"
PASS="${3:-}"

[ -n "$PASS" ] || { echo "usage: $0 <base-url> <username> <password>"; exit 1; }

say() { printf '\033[2m[smoke]\033[0m %s\n' "$*"; }
fail() { printf '\033[31m✖ %s\033[0m\n' "$*"; exit 1; }

say "health"
curl -fsS "$BASE/api/health" || fail "health endpoint unreachable"

say "login"
TOKEN=$(curl -fsS -X POST "$BASE/api/auth/login" -H 'content-type: application/json' \
  -d "{\"username\":\"$USER\",\"password\":\"$PASS\"}" | node -pe 'JSON.parse(require("fs").readFileSync(0)).token') || fail "login failed"

auth=(-H "authorization: Bearer $TOKEN")
say "dashboard";  curl -fsS "${auth[@]}" "$BASE/api/dashboard" >/dev/null || fail "dashboard"
say "bots";       curl -fsS "${auth[@]}" "$BASE/api/bots" >/dev/null || fail "bots"
say "nodes";      curl -fsS "${auth[@]}" "$BASE/api/nodes" >/dev/null || fail "nodes"
say "runtimes";   curl -fsS "${auth[@]}" "$BASE/api/runtimes" >/dev/null || fail "runtimes"

if [ "$(curl -fsS "${auth[@]}" "$BASE/api/auth/me" | node -pe 'JSON.parse(require("fs").readFileSync(0)).user.role')" = "admin" ]; then
  say "admin dashboard"; curl -fsS "${auth[@]}" "$BASE/api/admin/dashboard" >/dev/null || fail "admin dashboard"
  say "admin nodes";     curl -fsS "${auth[@]}" "$BASE/api/admin/nodes" >/dev/null || fail "admin nodes"
  say "admin settings";  curl -fsS "${auth[@]}" "$BASE/api/admin/settings" >/dev/null || fail "admin settings"
fi

printf '\033[32m✔ smoke test passed\033[0m\n'
