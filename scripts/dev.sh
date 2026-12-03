#!/usr/bin/env bash
# Development server: isolated data directory, seeded admin, file watching.
#   ./scripts/dev.sh [port]
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PORT="${1:-3000}"
DEV_DIR="${ZK_DEV_DIR:-$ROOT/.devdata}"
export PORT
export DATABASE_PATH="$DEV_DIR/zkbot.db"
export DATA_DIR="$DEV_DIR/bots"
export JWT_SECRET="${JWT_SECRET:-dev-secret-not-for-production}"
export RUNTIME_MODE="${RUNTIME_MODE:-auto}"
export ADMIN_USERNAME="${ADMIN_USERNAME:-admin}"
export ADMIN_PASSWORD="${ADMIN_PASSWORD:-DevPassword123}"

mkdir -p "$DEV_DIR"
echo "→ dev data: $DEV_DIR"
echo "→ admin:    $ADMIN_USERNAME / $ADMIN_PASSWORD"
node scripts/seed.js
exec node --watch server/index.js
