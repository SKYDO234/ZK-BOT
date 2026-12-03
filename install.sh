#!/usr/bin/env bash
# ============================================================================
#  ZK BOT CLOUD — installer
#  Installs dependencies, initializes the database, configures the local node,
#  creates the administrator account, starts the panel and verifies health.
#
#  Usage:
#    ./install.sh                 interactive (prompts for admin credentials once)
#    ./install.sh --yes           non-interactive, generates a random password
#    ADMIN_USERNAME=admin ADMIN_PASSWORD='...' ./install.sh --yes
#    ./install.sh --port 8080 --no-docker
#    ./install.sh --foreground    keep the panel in the foreground (no systemd/pm2)
# ============================================================================
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

PORT="${PORT:-3000}"
HOST="${HOST:-0.0.0.0}"
ASSUME_YES=0
FOREGROUND=0
SKIP_DOCKER=0
SKIP_START=0
INSTALL_DIR="$ROOT"
LOG_DIR="$ROOT/data/logs"
INSTALL_LOG="$LOG_DIR/install.log"
SERVICE_NAME="zkbot-cloud"

c_reset=$'\033[0m'; c_dim=$'\033[2m'; c_ok=$'\033[32m'; c_warn=$'\033[33m'; c_err=$'\033[31m'; c_bold=$'\033[1m'

mkdir -p "$LOG_DIR"
touch "$INSTALL_LOG"

log()  { echo -e "${c_dim}[$(date +%H:%M:%S)]${c_reset} $*" | tee -a "$INSTALL_LOG"; }
ok()   { echo -e "${c_ok}✔${c_reset} $*" | tee -a "$INSTALL_LOG"; }
warn() { echo -e "${c_warn}!${c_reset} $*" | tee -a "$INSTALL_LOG"; }
die()  { echo -e "${c_err}✖ $*${c_reset}" | tee -a "$INSTALL_LOG"; echo -e "\n${c_dim}Full log: $INSTALL_LOG${c_reset}"; exit 1; }

trap 'die "Installation aborted on line $LINENO. See $INSTALL_LOG"' ERR

banner() {
  echo
  echo -e "${c_bold}  ZK BOT CLOUD${c_reset} ${c_dim}— installer${c_reset}"
  echo -e "${c_dim}  ------------------------------------------------------------${c_reset}"
}

usage() {
  sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
}

while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) ASSUME_YES=1 ;;
    --foreground) FOREGROUND=1 ;;
    --no-docker) SKIP_DOCKER=1 ;;
    --skip-start) SKIP_START=1 ;;
    --help|-h) usage ;;
    --port=*) PORT="${1#*=}" ;;
    --port) shift; PORT="${1:-3000}" ;;
    -p) shift; PORT="${1:-3000}" ;;
    *) warn "Ignoring unknown option: $1" ;;
  esac
  shift
done
PORT="${PORT:-3000}"

banner

# ---------------------------------------------------------------- environment
OS="$(uname -s)"; ARCH="$(uname -m)"
DISTRO="unknown"
if [ -f /etc/os-release ]; then
  # shellcheck disable=SC1091
  DISTRO="$(. /etc/os-release && echo "${PRETTY_NAME:-$ID}")"
fi
log "Host: $OS $ARCH · $DISTRO"
IS_CODESPACE=0
if [ -n "${CODESPACES:-}" ] || [ -n "${CODESPACE_NAME:-}" ]; then IS_CODESPACE=1; log "GitHub Codespaces detected"; fi
IS_CONTAINER=0
if [ -f /.dockerenv ] || grep -qa 'docker\|containerd\|kubepods' /proc/1/cgroup 2>/dev/null; then IS_CONTAINER=1; fi

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi
fi

have() { command -v "$1" >/dev/null 2>&1; }

# ------------------------------------------------------------------ Node.js
need_pkg_install() {
  local pkgs="$*"
  if have apt-get; then $SUDO apt-get update -qq >/dev/null 2>&1 || true; $SUDO apt-get install -y -qq $pkgs >/dev/null 2>&1
  elif have dnf; then $SUDO dnf install -y -q $pkgs >/dev/null 2>&1
  elif have yum; then $SUDO yum install -y -q $pkgs >/dev/null 2>&1
  elif have apk; then $SUDO apk add --no-cache $pkgs >/dev/null 2>&1
  elif have pacman; then $SUDO pacman -Sy --noconfirm $pkgs >/dev/null 2>&1
  else return 1; fi
}

node_ok=0
if have node; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "$NODE_MAJOR" -ge 22 ]; then node_ok=1; ok "Node.js $(node -v) present"; else warn "Node.js $(node -v) is too old (need 22+)"; fi
fi
if [ "$node_ok" -eq 0 ]; then
  log "Installing Node.js 22..."
  if have apt-get; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO bash - >/dev/null 2>&1 || die "Could not configure the NodeSource repository"
    $SUDO apt-get install -y nodejs >/dev/null 2>&1 || die "Could not install Node.js"
  elif have dnf || have yum; then
    curl -fsSL https://rpm.nodesource.com/setup_22.x | $SUDO bash - >/dev/null 2>&1 || die "Could not configure NodeSource"
    need_pkg_install nodejs || die "Could not install Node.js"
  elif have apk; then
    need_pkg_install nodejs npm || die "Could not install Node.js"
  else
    die "Install Node.js 22 or newer manually, then re-run ./install.sh"
  fi
  node -v >/dev/null 2>&1 || die "Node.js installation failed"
  ok "Installed $(node -v)"
fi
NODE_BIN="$(command -v node)"
NPM_BIN="$(command -v npm || true)"
[ -n "$NPM_BIN" ] || die "npm is required but was not found"

# --------------------------------------------------------------- basic tools
for tool in tar curl; do
  if ! have "$tool"; then
    log "Installing missing tool: $tool"
    need_pkg_install "$tool" || die "Missing required command: $tool"
  fi
done
if ! have unzip; then
  log "Installing unzip (needed for ZIP deployments)"
  need_pkg_install unzip || warn "unzip unavailable — ZIP deployment will fall back to python3 zipfile if present"
fi
if ! have git; then
  log "Installing git (needed for GitHub deployments)"
  need_pkg_install git || warn "git unavailable — GitHub deployments will not work until git is installed"
fi

# -------------------------------------------------------------------- Docker
DOCKER_READY=0
docker_ok() {
  if have docker; then
    if docker info >/dev/null 2>&1; then return 0; fi
    if [ -n "$SUDO" ] && $SUDO docker info >/dev/null 2>&1; then return 0; fi
    if [ -n "$SUDO" ] && $SUDO systemctl start docker >/dev/null 2>&1; then docker info >/dev/null 2>&1 && return 0; fi
  fi
  return 1
}
if [ "$SKIP_DOCKER" -eq 1 ]; then
  warn "Docker check skipped (--no-docker). Bots will use the unisolated process fallback."
else
  if docker_ok; then
    DOCKER_READY=1; ok "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null) available"
  else
    warn "Docker not available — attempting installation"
    if have apt-get; then
      $SUDO apt-get install -y docker.io >/dev/null 2>&1 || true
      $SUDO systemctl enable --now docker >/dev/null 2>&1 || true
    elif have dnf || have yum; then
      need_pkg_install docker || need_pkg_install moby-engine || true
      $SUDO systemctl enable --now docker >/dev/null 2>&1 || true
    elif have apk; then
      need_pkg_install docker docker-cli || true
      $SUDO service docker start >/dev/null 2>&1 || true
    fi
    if docker_ok; then
      DOCKER_READY=1; ok "Docker installed and running"
    else
      warn "Docker could not be started. Bots will use the process fallback (no container isolation)."
      warn "Install Docker manually: https://docs.docker.com/engine/install/"
      if [ -n "$SUDO" ] && have docker; then warn "If Docker is installed, add your user to the docker group: sudo usermod -aG docker \$USER"; fi
    fi
  fi
fi

# ------------------------------------------------------------- configuration
if [ ! -f .env ]; then
  log "Generating .env with a random JWT secret"
  JWT_SECRET="$(openssl rand -hex 32 2>/dev/null || node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
  cat > .env <<EOF
PORT=$PORT
HOST=$HOST
JWT_SECRET=$JWT_SECRET
DATABASE_PATH=./data/zkbot.db
DATA_DIR=./data/bots
RUNTIME_MODE=auto
PANEL_URL=
EOF
  chmod 600 .env
  ok "Created .env (mode 600)"
else
  ok ".env already exists — keeping existing configuration"
fi
# shellcheck disable=SC1091
set -a; . ./.env; set +a
[ -n "${JWT_SECRET:-}" ] || die "JWT_SECRET is missing from .env"
PORT="${PORT:-3000}"
if grep -q '^JWT_SECRET=dev-' .env 2>/dev/null; then
  warn "JWT_SECRET still looks like a development value — replace it before exposing the panel"
fi

mkdir -p data data/logs data/bots data/backups data/uploads data/snapshots data/cache
chmod 700 data || true

# --------------------------------------------------------------- dependencies
log "Installing npm dependencies..."
if [ -f package-lock.json ]; then
  npm ci --omit=dev --no-audit --no-fund >>"$INSTALL_LOG" 2>&1 || npm install --omit=dev --no-audit --no-fund >>"$INSTALL_LOG" 2>&1 || die "npm install failed"
else
  npm install --omit=dev --no-audit --no-fund >>"$INSTALL_LOG" 2>&1 || die "npm install failed"
fi
ok "Dependencies installed"

# ---------------------------------------------------------------- credentials
ADMIN_USERNAME="${ADMIN_USERNAME:-admin}"
GENERATED_PASSWORD=""
if [ -z "${ADMIN_PASSWORD:-}" ]; then
  if [ "$ASSUME_YES" -eq 1 ]; then
    ADMIN_PASSWORD="$(node -e 'console.log(require("crypto").randomBytes(9).toString("base64url")+"aA1")')"
    GENERATED_PASSWORD=1
  else
    echo
    echo -e "  ${c_bold}Administrator account${c_reset}"
    read -r -p "  Username [admin]: " input_user
    ADMIN_USERNAME="${input_user:-admin}"
    while true; do
      read -r -s -p "  Password (min 10 chars, letters+numbers; leave blank to generate): " input_pass; echo
      if [ -z "$input_pass" ]; then
        ADMIN_PASSWORD="$(node -e 'console.log(require("crypto").randomBytes(9).toString("base64url")+"aA1")')"
        GENERATED_PASSWORD=1
        break
      fi
      if [ "${#input_pass}" -lt 10 ]; then warn "Password must be at least 10 characters."; continue; fi
      read -r -s -p "  Confirm password: " input_pass2; echo
      if [ "$input_pass" != "$input_pass2" ]; then warn "Passwords do not match."; continue; fi
      ADMIN_PASSWORD="$input_pass"; break
    done
  fi
fi

# Append admin config for repeatable re-runs (idempotent seed only creates once)
# Only the username is persisted. Generated passwords are printed once and never written to disk.
if ! grep -q '^ADMIN_USERNAME=' .env; then echo "ADMIN_USERNAME=$ADMIN_USERNAME" >> .env; fi

# ----------------------------------------------------------------- database
log "Initializing database and local node..."
ADMIN_USERNAME="$ADMIN_USERNAME" ADMIN_PASSWORD="$ADMIN_PASSWORD" node scripts/seed.js >>"$INSTALL_LOG" 2>&1 || die "Database initialization failed — see $INSTALL_LOG"
ok "Database migrated, local node registered, settings seeded"

# ---------------------------------------------------------------- port check
if have ss && ss -ltn 2>/dev/null | grep -q ":$PORT "; then
  die "Port $PORT is already in use. Re-run with --port <other-port> or stop the conflicting service."
fi

# ------------------------------------------------------------- service start
SERVICE_MODE="foreground"
if [ "$SKIP_START" -eq 1 ]; then
  SERVICE_MODE="skipped"
else
  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] && [ "$(id -u)" -eq 0 ]; then
    log "Installing systemd unit $SERVICE_NAME.service"
    cat > "/etc/systemd/system/$SERVICE_NAME.service" <<UNIT
[Unit]
Description=ZK BOT CLOUD panel
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$ROOT
EnvironmentFile=$ROOT/.env
ExecStart=$NODE_BIN $ROOT/server/index.js
Restart=always
RestartSec=3
KillSignal=SIGTERM
TimeoutStopSec=20
StandardOutput=append:$LOG_DIR/panel.log
StandardError=append:$LOG_DIR/panel.err

[Install]
WantedBy=multi-user.target
UNIT
    systemctl daemon-reload
    systemctl enable "$SERVICE_NAME.service" >/dev/null 2>&1 || true
    if systemctl restart "$SERVICE_NAME.service" && sleep 2 && systemctl is-active --quiet "$SERVICE_NAME.service"; then
      SERVICE_MODE="systemd"
      ok "systemd service active (starts on boot)"
    else
      warn "systemd unit failed to start — falling back to a detached process"
      SERVICE_MODE="foreground"
    fi
  fi

  if [ "$SERVICE_MODE" != "systemd" ] && [ "$FOREGROUND" -eq 0 ]; then
    log "Starting the panel as a background process (no systemd available)"
    if [ -f data/panel.pid ] && kill -0 "$(cat data/panel.pid)" 2>/dev/null; then
      kill "$(cat data/panel.pid)" 2>/dev/null || true
      sleep 1
    fi
    nohup "$NODE_BIN" "$ROOT/server/index.js" >>"$LOG_DIR/panel.out" 2>&1 &
    echo $! > data/panel.pid
    SERVICE_MODE="process"
  fi
fi

# ---------------------------------------------------------------- health check
health_ok=0
if [ "$SERVICE_MODE" != "skipped" ]; then
  log "Waiting for the panel to become healthy..."
  for i in $(seq 1 40); do
    if curl -fsS "http://127.0.0.1:$PORT/api/health" >/tmp/zk_health.json 2>/dev/null; then
      if node -e 'const h=require("/tmp/zk_health.json"); process.exit(h.status==="ok"?0:1)' 2>/dev/null; then health_ok=1; break; fi
    fi
    sleep 1
  done
  if [ "$health_ok" -ne 1 ]; then
    echo
    warn "Health check failed. Recent log output:"
    tail -n 25 "$LOG_DIR/panel.log" 2>/dev/null || tail -n 25 "$LOG_DIR/panel.out" 2>/dev/null || true
    die "The panel did not pass its health checks — installation is NOT complete."
  fi
  ok "Health checks passed"
  HEALTH_JSON="$(cat /tmp/zk_health.json)"
  log "Health: $HEALTH_JSON"
fi

# ------------------------------------------------------------- final summary
ACCESS_HOST="$HOST"
[ "$ACCESS_HOST" = "0.0.0.0" ] && ACCESS_HOST="localhost"
ACCESS_URL="http://$ACCESS_HOST:$PORT"
CODESPACE_URL=""
if [ "$IS_CODESPACE" -eq 1 ]; then
  DOMAIN="${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev}"
  CODESPACE_URL="https://${CODESPACE_NAME}-${PORT}.${DOMAIN}"
  ACCESS_URL="$CODESPACE_URL"
fi

echo
if [ "$SERVICE_MODE" = "skipped" ]; then
  echo -e "${c_ok}${c_bold}  ZK BOT CLOUD is installed. Services were not started (--skip-start).${c_reset}"
  echo -e "  ${c_dim}Start it with: ./scripts/prod.sh${c_reset}"
else
  echo -e "${c_ok}${c_bold}  ZK BOT CLOUD is installed and healthy.${c_reset}"
fi
echo
echo -e "  ${c_bold}Access URL${c_reset}      $ACCESS_URL"
echo -e "  ${c_bold}Username${c_reset}        $ADMIN_USERNAME"
if [ -n "$GENERATED_PASSWORD" ]; then
  echo -e "  ${c_bold}Password${c_reset}        ${c_warn}$ADMIN_PASSWORD${c_reset}  ${c_dim}(generated — change on first login)${c_reset}"
else
  echo -e "  ${c_bold}Password${c_reset}        the password you entered"
fi
echo -e "  ${c_bold}Service${c_reset}         $SERVICE_MODE"
echo -e "  ${c_bold}Database${c_reset}        $ROOT/data/zkbot.db"
if [ "$DOCKER_READY" -eq 1 ]; then NODE_RUNTIME="Docker (isolated containers)"; else NODE_RUNTIME="process fallback (no isolation)"; fi
echo -e "  ${c_bold}Local node${c_reset}      registered automatically — $NODE_RUNTIME"
echo -e "  ${c_bold}Logs${c_reset}            $LOG_DIR/{panel.log,install.log}"
echo
if [ "$DOCKER_READY" -eq 0 ]; then
  echo -e "  ${c_warn}Docker is not available.${c_reset} Bots run as host processes without container isolation."
  echo -e "  ${c_dim}Install Docker and restart the panel to enable isolated containers.${c_reset}"
  echo
fi
if [ "$IS_CODESPACE" -eq 1 ]; then
  echo -e "  ${c_warn}Codespaces:${c_reset} open the Ports tab → port $PORT → right-click → Port Visibility → ${c_bold}Public${c_reset}"
  echo -e "  ${c_dim}Remote nodes connect out to this URL; private ports reject daemon handshakes.${c_reset}"
  echo
fi
if [ "$SERVICE_MODE" = "process" ]; then
  echo -e "  ${c_warn}No systemd:${c_reset} the panel runs as a background process (pid $(cat data/panel.pid 2>/dev/null || echo '?')) and will NOT restart after a reboot."
  echo -e "  ${c_dim}Restart: kill \$(cat data/panel.pid) && ./install.sh --yes${c_reset}"
  echo
fi
echo -e "  ${c_dim}Remote nodes: Admin → Nodes → Add node (generates a one-time install command).${c_reset}"
echo
