#!/usr/bin/env bash
# Production start with a real health check. Intended for systemd ExecStart or
# a supervisor; install.sh writes the unit for you.
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ -f .env ]; then set -a; . ./.env; set +a; fi
PORT="${PORT:-3000}"

if [ ! -f "${DATABASE_PATH:-./data/zkbot.db}" ]; then
  echo "→ database missing, running bootstrap"
  node scripts/seed.js
fi

echo "→ starting ZK BOT CLOUD on :$PORT"
exec node server/index.js
