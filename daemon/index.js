#!/usr/bin/env node
'use strict';
/**
 * ZK BOT CLOUD — node daemon.
 * Connects OUT to the panel over an authenticated WebSocket, so it works behind
 * NAT / home networks / Codespaces without inbound ports or a public IP.
 *
 * Usage:
 *   node index.js --panel https://panel.example.com --token zkn_xxx --name "my-vps"
 *   ZK_PANEL_URL=... ZK_NODE_TOKEN=... node index.js
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const dns = require('dns');
const tls = require('tls');
const { NodeAgent, ProcessAgent } = require('./agent');

const VERSION = '1.0.0';
const DEFAULT_DIR = process.env.ZK_DAEMON_DIR || path.join(os.homedir(), '.zkbot-daemon');
const CONFIG_PATH = path.join(DEFAULT_DIR, 'config.json');

/* ------------------------------------------------------------ args ---- */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const [k, inline] = a.slice(2).split('=');
    out[k] = inline !== undefined ? inline : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
  }
  return out;
}
const args = parseArgs(process.argv.slice(2));

function loadConfig() {
  let fileCfg = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const st = fs.statSync(CONFIG_PATH);
      if ((st.mode & 0o077) !== 0) {
        fs.chmodSync(CONFIG_PATH, 0o600);
        log('Fixed insecure permissions on config.json (set to 0600)');
      }
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (e) { log(`Could not read config: ${e.message}`, 'error'); }
  }
  const panelUrl = args.panel || process.env.ZK_PANEL_URL || fileCfg.panelUrl;
  const token = args.token || process.env.ZK_NODE_TOKEN || fileCfg.token;
  const dataDir = args['data-dir'] || process.env.ZK_DATA_DIR || fileCfg.dataDir || path.join(DEFAULT_DIR, 'bots');
  const name = args.name || process.env.ZK_NODE_NAME || fileCfg.name || os.hostname();
  return { panelUrl, token, dataDir, name };
}

/* ------------------------------------------------------------ logs ---- */
const logDir = path.join(DEFAULT_DIR, 'logs');
fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, 'daemon.log');
function log(msg, level = 'info') {
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(logFile, line + '\n');
    const st = fs.statSync(logFile);
    if (st.size > 5 * 1024 * 1024) {
      fs.renameSync(logFile, logFile + '.1');
    }
  } catch (_) {}
}

/* ------------------------------------------------------------ main ---- */
async function main() {
  const cfg = loadConfig();
  if (!cfg.panelUrl || !cfg.token) {
    console.error('Missing configuration.\n\n  node index.js --panel https://panel.example.com --token zkn_... [--name my-node]\n\nAlternatively set ZK_PANEL_URL and ZK_NODE_TOKEN, or write ~/.zkbot-daemon/config.json');
    process.exit(1);
  }
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.mkdirSync(DEFAULT_DIR, { recursive: true, mode: 0o700 });
  // persist resolved config with locked permissions
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ panelUrl: cfg.panelUrl, token: cfg.token, dataDir: cfg.dataDir, name: cfg.name }, null, 2), { mode: 0o600 });

  let agent = new NodeAgent({ dataDir: cfg.dataDir, version: VERSION, log: (m) => log(m) });
  let dockerOk = await agent.detectDocker();
  if (!dockerOk && process.env.ZK_ALLOW_PROCESS_FALLBACK !== '0') {
    log('Falling back to the development process runtime (no container isolation).');
    agent = new ProcessAgent({ dataDir: cfg.dataDir, version: VERSION, log: (m) => log(m) });
    await agent.detectDocker();
  }
  log(`ZK Node Daemon v${VERSION} on ${os.hostname()} (${os.platform()} ${os.arch()}, node ${process.version})`);
  log(dockerOk ? `Docker detected: ${agent.dockerVersion}` : `Docker NOT available — bots cannot be hosted on this node until Docker is installed (${agent.dockerError || ''})`, dockerOk ? 'info' : 'warn');
  log(`Data directory: ${cfg.dataDir}`);

  let wsUrl;
  try {
    const u = new URL(cfg.panelUrl);
    const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl = `${wsProto}//${u.host}/daemon?token=${encodeURIComponent(cfg.token)}`;
  } catch (e) {
    log(`Invalid panel URL: ${cfg.panelUrl}`, 'error');
    process.exit(1);
  }
  const host = new URL(wsUrl).hostname;

  let ClientImpl = null;
  function requireClient() {
    if (ClientImpl) return ClientImpl;
    try { ClientImpl = require('ws'); } catch (_) { ClientImpl = globalThis.WebSocket; }
    if (!ClientImpl) {
      console.error('No WebSocket client available. Install dependencies with: cd daemon && npm install');
      process.exit(1);
    }
    return ClientImpl;
  }

  let attempt = 0;
  let socket = null;
  let shuttingDown = false;

  const backoff = () => Math.min(60000, 1000 * Math.pow(2, Math.min(attempt, 6))) + Math.floor(Math.random() * 500);

  function connect() {
    if (shuttingDown) return;
    log(`Connecting to ${cfg.panelUrl} ...`);
    // Prefer the `ws` client: Node's built-in WebSocket can keep a dead pooled
    // connection after a panel restart and then fail every reconnect attempt.
    const WS = requireClient();
    try {
      socket = new WS(wsUrl, { headers: { 'user-agent': `zkbot-daemon/${VERSION}` } });
    } catch (e) {
      log(`Could not create socket: ${e.message}`, 'error');
      return scheduleReconnect();
    }
    let pingTimer = null;
    let failed = false;
    socket.addEventListener ? socket.addEventListener('open', onOpen) : socket.on('open', onOpen);
    const onMessage = (ev) => handleMessage(ev.data !== undefined ? ev.data : ev);
    socket.addEventListener ? socket.addEventListener('message', onMessage) : socket.on('message', onMessage);
    const onClose = (ev) => {
      clearInterval(pingTimer);
      if (failed) return;
      failed = true;
      const reason = ev && ev.code ? `code=${ev.code} ${ev.reason || ''}` : '';
      log(`Disconnected from panel ${reason}`.trim(), 'warn');
      diagnose(cfg.panelUrl, host);
      scheduleReconnect();
    };
    socket.addEventListener ? socket.addEventListener('close', onClose) : socket.on('close', onClose);
    const onError = (ev) => {
      if (failed) return;
      failed = true;
      const detail = ev && ev.error ? ` [${ev.error.code || ev.error.name}: ${ev.error.message}]` : '';
      log(`Socket error: ${(ev && ev.message) || 'unknown'}${detail}`, 'error');
      // Some WebSocket implementations never emit "close" after a failed handshake.
      clearInterval(pingTimer);
      scheduleReconnect();
    };
    socket.addEventListener ? socket.addEventListener('error', onError) : socket.on('error', onError);

    async function onOpen() {
      attempt = 0;
      log('Connected. Authenticating...');
      send({
        type: 'hello',
        token: cfg.token,
        daemonVersion: VERSION,
        name: cfg.name,
        hostInfo: await agent.hostInfo(),
        capabilities: { docker: dockerOk, fs: true, deploy: true },
        containers: await agent.listManaged(),
      });
      pingTimer = setInterval(() => send({ type: 'ping', t: Date.now() }), 25000);
      heartbeat();
    }
  }

  function send(obj) {
    try {
      if (!socket) return;
      if (socket.readyState !== 1) return;
      socket.send(JSON.stringify(obj));
    } catch (e) { log(`send failed: ${e.message}`, 'warn'); }
  }

  let heartbeatTimer = null;
  async function heartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    const tick = async () => {
      try {
        const hostInfo = await agent.hostInfo();
        const containers = await agent.listManaged();
        send({ type: 'heartbeat', daemonVersion: VERSION, capabilities: { docker: dockerOk, fs: true, deploy: true }, hostInfo, containers, t: Date.now() });
      } catch (e) { log(`heartbeat error: ${e.message}`, 'warn'); }
    };
    await tick();
    heartbeatTimer = setInterval(tick, 5000);
  }

  async function handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
    if (msg.type === 'welcome') { log(`Authenticated as node "${msg.node && msg.node.name}" (id ${msg.node && msg.node.id})`); return; }
    if (msg.type === 'auth_error') { log(`Authentication rejected: ${msg.error}. Rotate the node token in the panel and reinstall.`, 'error'); shuttingDown = true; process.exit(2); }
    if (msg.type === 'pong') return;
    if (msg.type === 'revoked') { log('Node token revoked by panel. Exiting.', 'error'); process.exit(3); }
    if (msg.type === 'request') return handleRequest(msg);
    if (msg.type === 'log:stop') { return; }
  }

  const streamStops = new Map();
  async function handleRequest({ id, action, payload }) {
    if (!id) return;
    try {
      let result;
      switch (action) {
        case 'inspect': result = await agent.inspect(payload.botId); break;
        case 'start': result = await agent.start(payload); break;
        case 'stop': result = await agent.stop(payload); break;
        case 'restart': result = await agent.restart(payload); break;
        case 'kill': result = await agent.kill(payload); break;
        case 'provision': result = await agent.provision(payload); break;
        case 'command': result = await agent.command(payload); break;
        case 'stats': result = await agent.stats(payload); break;
        case 'logs': result = await agent.logs(payload); break;
        case 'fs:op': result = await agent.fsOp(payload); break;
        case 'deploy': result = await agent.deploy({ ...payload, onLog: (line) => send({ type: 'event', event: 'deploy:log', data: { deploymentId: payload.deploymentId, line } }) }); break;
        case 'stream:start': {
          const key = `${payload.botId}`;
          if (streamStops.has(key)) { streamStops.get(key)(); streamStops.delete(key); }
          const stop = agent.streamLogs({
            botId: payload.botId, tail: payload.tail || 200,
            onChunk: (chunk) => send({ type: 'event', event: 'log', data: { botId: payload.botId, chunk } }),
            onEnd: () => send({ type: 'event', event: 'log:end', data: { botId: payload.botId } }),
          });
          streamStops.set(key, stop);
          result = { streaming: true };
          break;
        }
        case 'stream:stop': { const s = streamStops.get(String(payload.botId)); if (s) { s(); streamStops.delete(String(payload.botId)); } result = { ok: true }; break; }
        case 'hostInfo': result = await agent.hostInfo(); break;
        case 'images': result = { images: await agent.images() }; break;
        case 'listManaged': result = { containers: await agent.listManaged() }; break;
        default: throw new Error(`Unknown action: ${action}`);
      }
      send({ type: 'response', id, ok: true, result });
    } catch (e) {
      send({ type: 'response', id, ok: false, error: String(e.message || e).slice(0, 1000) });
    }
  }

  let reconnectPending = false;
  function scheduleReconnect() {
    if (shuttingDown || reconnectPending) return;
    reconnectPending = true;
    attempt++;
    const delay = backoff();
    log(`Reconnecting in ${Math.round(delay / 1000)}s (attempt ${attempt})`);
    setTimeout(() => { reconnectPending = false; connect(); }, delay);
  }

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  async function shutdown() {
    shuttingDown = true;
    log('Daemon shutting down (hosted bots are left running).');
    try { socket && socket.close(); } catch (_) {}
    setTimeout(() => process.exit(0), 500);
  }

  connect();
}

/* ------------------------------------------------------ diagnostics --- */
function diagnose(panelUrl, host) {
  log('--- connection diagnostics ---');
  const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy;
  if (proxy) log(`Proxy detected: ${proxy} (daemon uses Node's default proxy behavior)`);
  dns.lookup(host, { all: false }, (err, addr) => {
    if (err) log(`DNS: cannot resolve "${host}" — ${err.code || err.message}. Check the panel URL or /etc/resolv.conf.`, 'error');
    else log(`DNS: ${host} -> ${addr}`);
  });
  if (panelUrl.startsWith('https:')) {
    const req = tls.connect({ host, port: 443, servername: host, timeout: 5000 }, () => {
      log('TLS: handshake OK');
      req.end();
    });
    req.on('error', (e) => log(`TLS: handshake failed — ${e.code || e.message}. If using a self-signed certificate, terminate TLS with a valid cert or use http behind a trusted tunnel.`, 'error'));
    req.on('timeout', () => { log('TLS: connection timed out', 'error'); req.destroy(); });
  } else log('TLS: not used (http). For public deployments use https — daemon tokens travel in the handshake.');
  log('--- end diagnostics ---');
}

main().catch((e) => { log(`Fatal: ${e.stack || e.message}`, 'error'); process.exit(1); });
