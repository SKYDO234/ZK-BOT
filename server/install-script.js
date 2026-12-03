'use strict';
/**
 * Generates the bash installer served to remote nodes.
 * The node token is embedded in the script (served through a short-lived
 * signature), never printed in the panel URL or stored in the database.
 */
function nodeInstallScript({ panelUrl, nodeId, nodeName, token, sig, forceNoSystemd = false }) {
  const base = String(panelUrl).replace(/\/$/, '');
  return `#!/usr/bin/env bash
# ZK BOT CLOUD node installer — generated for node "${nodeName.replace(/["\\$`]/g, '')}" (#${nodeId})
set -euo pipefail

PANEL_URL="${base}"
NODE_ID="${nodeId}"
NODE_NAME='${nodeName.replace(/'/g, `'\\''`)}'
NODE_TOKEN="${token}"
SIG="${sig}"
USE_SYSTEMD=$([ "${forceNoSystemd ? 'yes' : 'no'}" = "yes" ] && echo 0 || echo 1)

c_reset=$'\\033[0m'; c_ok=$'\\033[32m'; c_warn=$'\\033[33m'; c_err=$'\\033[31m'; c_dim=$'\\033[2m'
say()  { echo -e "\\${c_dim}[zknode]\\${c_reset} $*"; }
ok()   { echo -e "\\${c_ok}✔\\${c_reset} $*"; }
warn() { echo -e "\\${c_warn}!\\${c_reset} $*"; }
die()  { echo -e "\\${c_err}✖ $*\\${c_reset}" >&2; exit 1; }

if [ "$(id -u)" -eq 0 ]; then
  SUDO=""
  BASE_DIR="/opt/zkbot-node"
elif command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
  BASE_DIR="/opt/zkbot-node"
else
  SUDO=""
  BASE_DIR="$HOME/.zkbot-node"
  warn "Not running as root and sudo is unavailable — installing to $BASE_DIR"
fi

say "Node: $(hostname) · $(uname -srm)"
for bin in curl tar; do command -v "$bin" >/dev/null 2>&1 || die "Missing required command: $bin"; done

# ---- Node.js 20+ -----------------------------------------------------------------
need_node=1
if command -v node >/dev/null 2>&1; then
  major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
  if [ "$major" -ge 22 ]; then need_node=0; ok "Node.js $(node -v) detected"; fi
fi
if [ "$need_node" -eq 1 ]; then
  say "Installing Node.js 22..."
  if command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO bash - >/dev/null 2>&1 || die "Could not add the NodeSource repository"
    $SUDO apt-get install -y nodejs >/dev/null || die "Could not install Node.js"
  elif command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_22.x | $SUDO bash - >/dev/null 2>&1
    $SUDO dnf install -y nodejs >/dev/null || die "Could not install Node.js"
  else
    die "Please install Node.js 22 or newer manually, then re-run this command"
  fi
  ok "Installed $(node -v)"
fi

# ---- Docker check -----------------------------------------------------------------
if command -v docker >/dev/null 2>&1; then
  if docker info >/dev/null 2>&1; then
    ok "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null) available"
  elif $SUDO docker info >/dev/null 2>&1; then
    ok "Docker available (via sudo)"
  else
    warn "Docker is installed but not accessible. Bots will fail to start until this is fixed."
    warn "Fix with: sudo usermod -aG docker \\$USER  (then log out and back in)"
  fi
else
  warn "Docker is NOT installed. Install it to host bots on this node: https://docs.docker.com/engine/install/"
fi

# ---- Download daemon ---------------------------------------------------------------
say "Downloading daemon bundle..."
$SUDO mkdir -p "$BASE_DIR" "$BASE_DIR/logs" "$BASE_DIR/bots"
tmp=$(mktemp)
curl -fsSL "$PANEL_URL/api/nodes/$NODE_ID/bundle.tar.gz?sig=$SIG" -o "$tmp" || die "Could not download the daemon bundle from $PANEL_URL (check the panel URL and signature)"
$SUDO tar -xzf "$tmp" -C "$BASE_DIR" || die "Could not extract the daemon bundle"
rm -f "$tmp"
ok "Daemon files installed in $BASE_DIR"

# ---- Configuration -----------------------------------------------------------------
$SUDO bash -c "umask 077; cat > $BASE_DIR/config.json <<'JSON'
{
  "panelUrl": "$PANEL_URL",
  "token": "$NODE_TOKEN",
  "name": "$NODE_NAME",
  "dataDir": "$BASE_DIR/bots"
}
JSON"
$SUDO chmod 600 "$BASE_DIR/config.json"
ok "Configuration written (mode 600)"

# ---- Service ------------------------------------------------------------------------
if [ "$USE_SYSTEMD" -eq 1 ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] && [ "$(id -u)" -eq 0 ]; then
  say "Installing systemd service zkbot-node.service..."
  cat > /etc/systemd/system/zkbot-node.service <<UNIT
[Unit]
Description=ZK BOT CLOUD node daemon
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$BASE_DIR
ExecStart=$(command -v node) $BASE_DIR/index.js
Restart=always
RestartSec=5
Environment=ZK_DAEMON_DIR=$BASE_DIR
StandardOutput=append:$BASE_DIR/logs/service.log
StandardError=append:$BASE_DIR/logs/service.log

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now zkbot-node.service >/dev/null 2>&1 || true
  sleep 2
  if systemctl is-active --quiet zkbot-node.service; then
    ok "systemd service active — bots and the daemon will start on boot"
    echo
    echo "  Status:  sudo systemctl status zkbot-node"
    echo "  Logs:    sudo journalctl -u zkbot-node -f   (also $BASE_DIR/logs/service.log)"
  else
    warn "systemd service did not start — falling back to a background process"
    $SUDO bash -c "cd $BASE_DIR && ZK_DAEMON_DIR=$BASE_DIR nohup node index.js > logs/daemon.out 2>&1 & echo \\$! > daemon.pid"
    warn "No automatic startup on reboot. Replace systemd with a supervisor or re-run after fixing systemd."
  fi
else
  say "systemd is not available in this environment — starting the daemon as a background process."
  $SUDO bash -c "cd $BASE_DIR && ZK_DAEMON_DIR=$BASE_DIR nohup node index.js > logs/daemon.out 2>&1 & echo \\$! > daemon.pid"
  sleep 2
  pid=$( $SUDO cat "$BASE_DIR/daemon.pid" 2>/dev/null || true )
  if [ -n "$pid" ] && $SUDO kill -0 "$pid" 2>/dev/null; then
    ok "Daemon running (pid $pid) — foreground/container-compatible fallback"
    warn "This environment has no systemd: the daemon will NOT restart automatically after a reboot."
    echo
    echo "  Logs:  tail -f $BASE_DIR/logs/daemon.out"
    echo "  Stop:  kill $pid"
  else
    die "Daemon failed to start. Inspect $BASE_DIR/logs/daemon.out"
  fi
fi

echo
say "The daemon connects OUT to $PANEL_URL — no inbound ports or public IP required."
say "Open the panel → Admin → Nodes. \\"$NODE_NAME\\" should turn online within ~15 seconds."
`;
}

module.exports = { nodeInstallScript };
