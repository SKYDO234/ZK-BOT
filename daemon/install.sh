#!/usr/bin/env bash
# ============================================================================
#  ZK BOT CLOUD — standalone node daemon installer
#
#  Use this when the panel's one-time command is not convenient (for example
#  when provisioning with configuration management). The panel-generated
#  command already performs all of this automatically.
#
#  Usage:
#    sudo ./install.sh --panel https://panel.example.com --token zkn_... [--name vps-1]
#    sudo ./install.sh --panel ... --token ... --no-systemd
#
#  The daemon connects OUT to the panel. No inbound port, public IP or reverse
#  proxy is required, so it works behind NAT and inside Codespaces.
# ============================================================================
set -Eeuo pipefail

PANEL=""
TOKEN=""
NODE_NAME="$(hostname)"
INSTALL_DIR="/opt/zkbot-node"
USE_SYSTEMD=1
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

c_reset=$'\033[0m'; c_dim=$'\033[2m'; c_ok=$'\033[32m'; c_warn=$'\033[33m'; c_err=$'\033[31m'
log()  { echo -e "${c_dim}[zknode]${c_reset} $*"; }
ok()   { echo -e "${c_ok}✔${c_reset} $*"; }
warn() { echo -e "${c_warn}!${c_reset} $*"; }
die()  { echo -e "${c_err}✖ $*${c_reset}" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --panel) PANEL="${2:-}"; shift 2 ;;
    --panel=*) PANEL="${1#*=}"; shift ;;
    --token) TOKEN="${2:-}"; shift 2 ;;
    --token=*) TOKEN="${1#*=}"; shift ;;
    --name) NODE_NAME="${2:-}"; shift 2 ;;
    --dir) INSTALL_DIR="${2:-}"; shift 2 ;;
    --no-systemd) USE_SYSTEMD=0; shift ;;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown option: $1" ;;
  esac
done

[ -n "$PANEL" ] || die "--panel is required (e.g. https://panel.example.com)"
[ -n "$TOKEN" ] || die "--token is required (zkn_… from the panel)"

[ "$(id -u)" -eq 0 ] || die "Run as root (sudo ./install.sh …) or install to a user directory with --dir"

command -v node >/dev/null 2>&1 || die "Node.js 22+ is required: https://nodejs.org"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || die "Node.js 22+ required (found $(node -v))"

log "Installing to $INSTALL_DIR"
mkdir -p "$INSTALL_DIR" "$INSTALL_DIR/logs" "$INSTALL_DIR/bots"
if ! cp "$SRC_DIR/index.js" "$SRC_DIR/agent.js" "$SRC_DIR/package.json" "$INSTALL_DIR/" 2>/dev/null; then
  die "Could not copy the daemon sources. Run this script from inside the daemon/ directory, or use the one-time installer command from Admin → Nodes."
fi
ok "Daemon sources installed"

if command -v npm >/dev/null 2>&1; then
  if (cd "$INSTALL_DIR" && npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1); then
    ok "WebSocket client dependency installed"
  else
    warn "npm install failed — the daemon will fall back to Node's built-in WebSocket client"
  fi
else
  warn "npm not found — the daemon will fall back to Node's built-in WebSocket client"
fi

umask 077
cat > "$INSTALL_DIR/config.json" <<JSON
{
  "panelUrl": "$PANEL",
  "token": "$TOKEN",
  "name": "$NODE_NAME",
  "dataDir": "$INSTALL_DIR/bots"
}
JSON
chmod 600 "$INSTALL_DIR/config.json"
ok "Configuration written (mode 600)"

if command -v docker >/dev/null 2>&1; then
  docker info >/dev/null 2>&1 && ok "Docker available" || warn "Docker installed but not accessible to root — check the daemon: systemctl status docker"
else
  warn "Docker is not installed. Bots cannot run on this node until Docker is available."
fi

if [ "$USE_SYSTEMD" -eq 1 ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  cat > /etc/systemd/system/zkbot-node.service <<UNIT
[Unit]
Description=ZK BOT CLOUD node daemon
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$INSTALL_DIR
ExecStart=$(command -v node) $INSTALL_DIR/index.js
Restart=always
RestartSec=5
Environment=ZK_DAEMON_DIR=$INSTALL_DIR
StandardOutput=append:$INSTALL_DIR/logs/service.log
StandardError=append:$INSTALL_DIR/logs/service.log

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now zkbot-node.service >/dev/null 2>&1 || true
  sleep 2
  if systemctl is-active --quiet zkbot-node.service; then
    ok "systemd service active — daemon and containers survive reboots"
    echo "  Logs: journalctl -u zkbot-node -f   ($INSTALL_DIR/logs/service.log)"
    exit 0
  fi
  warn "systemd service failed to start; falling back to a background process"
else
  warn "systemd is not available here — starting a detached process instead"
fi

cd "$INSTALL_DIR"
ZK_DAEMON_DIR="$INSTALL_DIR" nohup node index.js >> "$INSTALL_DIR/logs/daemon.out" 2>&1 &
echo $! > "$INSTALL_DIR/daemon.pid"
sleep 2
if kill -0 "$(cat "$INSTALL_DIR/daemon.pid")" 2>/dev/null; then
  ok "Daemon running (pid $(cat "$INSTALL_DIR/daemon.pid")) — foreground/container-compatible fallback"
  warn "Without systemd this processes does NOT restart automatically after a reboot."
  echo "  Logs: tail -f $INSTALL_DIR/logs/daemon.out"
  echo "  Stop: kill \$(cat $INSTALL_DIR/daemon.pid)"
else
  die "Daemon failed to start — inspect $INSTALL_DIR/logs/daemon.out"
fi
