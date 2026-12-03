'use strict';
/**
 * NodeService — unified abstraction over the built-in local node and remote daemons.
 * The rest of the panel never knows (or cares) which kind of node runs a bot.
 */
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const config = require('./config');
const log = require('./logger');
const { one, q, run } = require('./db');
const { generateToken, hashToken } = require('./auth');
const { NodeAgent, ProcessAgent } = require('../daemon/agent');

class NodeService {
  constructor({ db, gateway }) {
    this.db = db;
    this.gateway = gateway;
    this.onEvent = () => {};
    this.agent = new NodeAgent({ dataDir: config.dataDir, version: config.version, log: (m) => log.info(`[local-node] ${m}`) });
    this.dockerReady = false;
    this.dockerError = null;
    this.localNodeId = null;
    this.telemetryTimer = null;
    // Raw node tokens are kept in memory only, briefly, so the one-time install
    // script can embed them. They are never written to the database or logs.
    this.pendingTokens = new Map();
  }

  rememberToken(nodeId, token) {
    this.pendingTokens.set(Number(nodeId), { token, expires: Date.now() + 45 * 60 * 1000 });
  }
  takeToken(nodeId) {
    const entry = this.pendingTokens.get(Number(nodeId));
    if (!entry || entry.expires < Date.now()) return null;
    return entry.token;
  }
  clearToken(nodeId) { this.pendingTokens.delete(Number(nodeId)); }

  async init() {
    const local = one(this.db, "SELECT * FROM nodes WHERE type='local'");
    if (!local) throw new Error('Local node record missing — database was not initialized correctly');
    this.localNodeId = local.id;
    this.dockerReady = await this.agent.detectDocker();
    if (!this.dockerReady) {
      this.dockerError = this.agent.dockerError || 'Docker is not installed or the daemon is not running';
      if (config.runtimeMode === 'docker') throw new Error(`RUNTIME_MODE=docker but Docker is unavailable: ${this.dockerError}`);
      log.warn(`Local node: Docker unavailable (${this.dockerError}). Using the development process fallback — bots run as host processes without container isolation.`);
      this.agent = new ProcessAgent({ dataDir: config.dataDir, version: config.version, log: (m) => log.info(`[local-node] ${m}`) });
      this.processMode = true;
    } else {
      log.info(`Local node: Docker ${this.agent.dockerVersion} ready`);
    }
    await this.refreshLocalTelemetry();
    this.telemetryTimer = setInterval(() => this.refreshLocalTelemetry().catch(() => {}), 10000);
    this.telemetryTimer.unref();
  }

  async refreshLocalTelemetry() {
    if (!this.localNodeId) return;
    const hi = await this.agent.hostInfo();
    run(this.db, `UPDATE nodes SET hostname=?, ip=?, cpu_cores=?, ram_mb=?, disk_mb=?, daemon_version=?,
      host_info=?, last_seen=datetime('now'),
      status=CASE WHEN status='disabled' THEN status ELSE 'online' END WHERE id=?`,
    [hi.hostname, hi.ip, hi.cpu_cores, hi.ram_mb, hi.disk_mb, config.version,
      JSON.stringify({ ...hi, docker_ready: this.dockerReady, docker_error: this.dockerError, runtime: this.dockerReady ? 'docker' : 'process' }), this.localNodeId]);
  }

  isLocal(nodeId) { return Number(nodeId) === Number(this.localNodeId); }

  get(nodeId) { return one(this.db, 'SELECT * FROM nodes WHERE id=?', [nodeId]); }

  getState(nodeId) {
    const node = this.get(nodeId);
    if (!node) return 'unknown';
    if (node.status === 'disabled') return 'disabled';
    if (this.isLocal(nodeId)) return 'online';
    return this.gateway.isOnline(nodeId) ? 'online' : 'offline';
  }

  /** Public node representation — never includes the token or hash. */
  serialize(node, { includeSensitive = false } = {}) {
    let hostInfo = {};
    try { hostInfo = node.host_info ? JSON.parse(node.host_info) : {}; } catch (_) {}
    let lastSeen = node.last_seen;
    if (this.isLocal(node.id)) lastSeen = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const state = this.getState(node.id);
    return {
      id: node.id, name: node.name, hostname: node.hostname, ip: node.ip, port: node.port,
      type: node.type, cpu_cores: node.cpu_cores, ram_mb: node.ram_mb, disk_mb: node.disk_mb,
      location: node.location, status: state, lastSeen, daemonVersion: node.daemon_version,
      hostInfo: includeSensitive ? hostInfo : {
        platform: hostInfo.platform, arch: hostInfo.arch, docker: hostInfo.docker,
        disk_free_mb: hostInfo.disk_free_mb, load: hostInfo.load, uptime: hostInfo.uptime,
        node_version: hostInfo.node_version, cpu_model: hostInfo.cpu_model,
        docker_ready: hostInfo.docker_ready, runtime: hostInfo.runtime,
      },
      connected: this.isLocal(node.id) ? true : this.gateway.isOnline(node.id),
      dockerReady: this.isLocal(node.id) ? this.dockerReady : Boolean(hostInfo.docker),
      dockerError: this.isLocal(node.id) ? this.dockerError : (hostInfo.docker ? null : 'Docker not detected on this node'),
      botCount: (one(this.db, 'SELECT COUNT(*) c FROM bots WHERE node_id=?', [node.id]) || {}).c,
      createdAt: node.created_at,
    };
  }

  list() { return q(this.db, 'SELECT * FROM nodes ORDER BY type DESC, created_at ASC').map(n => this.serialize(n)); }

  async call(nodeId, action, payload = {}, opts = {}) {
    const node = this.get(nodeId);
    if (!node) throw Object.assign(new Error('Node not found'), { status: 404 });
    if (node.status === 'disabled') throw Object.assign(new Error('Node is disabled by an administrator'), { status: 409 });
    if (this.isLocal(nodeId)) return this.callLocal(action, payload, opts);
    if (!this.gateway.isOnline(nodeId)) throw Object.assign(new Error(`Node "${node.name}" is offline`), { status: 503, code: 'NODE_OFFLINE' });
    return this.gateway.request(nodeId, action, payload, opts.timeout || 45000);
  }

  async callLocal(action, payload, opts = {}) {
    const onEvent = this.onEvent;
    const a = this.agent;
    switch (action) {
      case 'inspect': return a.inspect(payload.botId);
      case 'start': return a.start(payload);
      case 'stop': return a.stop(payload);
      case 'restart': return a.restart(payload);
      case 'kill': return a.kill(payload);
      case 'provision': return a.provision(payload);
      case 'logs': return a.logs(payload);
      case 'command': return a.command(payload);
      case 'stats': return a.stats(payload);
      case 'logs': return a.logs(payload);
      case 'fs:op': return a.fsOp(payload);
      case 'deploy': return a.deploy({ ...payload, onLog: (line) => onEvent('deploy:log', { deploymentId: payload.deploymentId, line, nodeId: this.localNodeId }) });
      case 'hostInfo': return a.hostInfo();
      case 'images': return { images: await a.images() };
      case 'listManaged': return { containers: await a.listManaged() };
      case 'stream:start': throw new Error('Use streamLogs for local nodes');
      default: throw new Error(`Unknown local action: ${action}`);
    }
  }

  /** Stream logs from either node type. Returns { stop } and reports chunk events. */
  streamLogs(nodeId, botId, { tail = 200, onChunk, onEnd }) {
    if (this.isLocal(nodeId)) {
      const stop = this.agent.streamLogs({ botId, tail, onChunk, onEnd });
      return { stop };
    }
    const node = this.get(nodeId);
    if (!node || !this.gateway.isOnline(nodeId)) { onEnd && onEnd('offline'); return { stop: () => {} }; }
    this.call(nodeId, 'stream:start', { botId, tail }).catch((e) => onEnd && onEnd(e.message));
    return {
      stop: () => { this.call(nodeId, 'stream:stop', { botId }).catch(() => {}); },
    };
  }

  /* -------------------------------------------------- node management - */
  createRemote({ name, location, port }) {
    if (!name || !String(name).trim()) throw Object.assign(new Error('Node name is required'), { status: 400 });
    if (one(this.db, 'SELECT id FROM nodes WHERE name=?', [name])) throw Object.assign(new Error('A node with this name already exists'), { status: 409 });
    const token = generateToken('zkn_');
    run(this.db, `INSERT INTO nodes(name,type,status,token_hash,location,port,hostname) VALUES(?,?, 'offline',?,?,?,?)`,
      [String(name).trim(), 'remote', hashToken(token), location || null, port || null, String(name).trim()]);
    const node = one(this.db, 'SELECT * FROM nodes WHERE name=?', [name]);
    this.rememberToken(node.id, token);
    return { node: this.serialize(node), token };
  }

  rotateToken(nodeId) {
    const node = this.get(nodeId);
    if (!node) throw Object.assign(new Error('Node not found'), { status: 404 });
    if (node.type === 'local') throw Object.assign(new Error('The local node does not use a daemon token'), { status: 400 });
    const token = generateToken('zkn_');
    run(this.db, 'UPDATE nodes SET token_hash=?, status=? WHERE id=?', [hashToken(token), 'offline', nodeId]);
    this.rememberToken(nodeId, token);
    this.gateway.disconnect(nodeId, 'Token rotated — reconnect with the new token', true);
    return { token };
  }

  update(nodeId, patch) {
    const node = this.get(nodeId);
    if (!node) throw Object.assign(new Error('Node not found'), { status: 404 });
    const fields = [];
    const params = [];
    for (const key of ['name', 'location', 'status']) {
      if (patch[key] !== undefined) {
        if (key === 'status' && !['online', 'offline', 'disabled'].includes(patch[key])) throw Object.assign(new Error('Invalid node status'), { status: 400 });
        fields.push(`${key}=?`); params.push(patch[key]);
      }
    }
    if (!fields.length) return this.serialize(node);
    params.push(nodeId);
    run(this.db, `UPDATE nodes SET ${fields.join(',')} WHERE id=?`, params);
    if (patch.status === 'disabled' && !this.isLocal(nodeId)) this.gateway.disconnect(nodeId, 'Node disabled by administrator');
    return this.serialize(this.get(nodeId));
  }

  remove(nodeId) {
    const node = this.get(nodeId);
    if (!node) throw Object.assign(new Error('Node not found'), { status: 404 });
    if (node.type === 'local') throw Object.assign(new Error('The local node cannot be deleted'), { status: 400 });
    const bots = q(this.db, 'SELECT id,name FROM bots WHERE node_id=?', [nodeId]);
    if (bots.length) throw Object.assign(new Error(`Node still hosts ${bots.length} bot(s). Move or delete them first.`), { status: 409 });
    this.gateway.disconnect(nodeId, 'Node removed from panel', true);
    run(this.db, 'DELETE FROM nodes WHERE id=?', [nodeId]);
    return { ok: true };
  }

  /** Facts needed to build a safe, copy-pasteable daemon install command. */
  installInfo(node, panelUrl) {
    const warnings = [];
    let url = panelUrl;
    try {
      const u = new URL(url);
      const host = u.hostname;
      if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
        warnings.push('The panel URL points to localhost — remote machines cannot reach it. Replace it with your server\'s public URL or tunnel.');
      } else if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host)) {
        warnings.push(`The panel URL uses a private IP (${host}). Remote nodes outside this network will not be able to connect.`);
      } else if (u.protocol === 'http:' && !/^(localhost|127\.0\.0\.1)$/.test(host)) {
        warnings.push('The panel is served over plain HTTP on a public host. Daemon tokens are sent during the handshake — use HTTPS (or a tunnel) for production.');
      }
      if (host.endsWith('.app.github.dev')) {
        warnings.push(`GitHub Codespaces URL detected. Open the Ports tab, find port ${u.port || 3000}, right-click → Port Visibility → Public. Private ports reject external daemon connections.`);
      }
    } catch (_) { warnings.push('Panel URL is invalid.'); }
    const sig = this.signInstall(node.id, 900);
    const base = url.replace(/\/$/, '');
    const command = `curl -fsSL "${base}/api/nodes/${node.id}/install.sh?sig=${sig}" | sudo bash`;
    return {
      panelUrl: base,
      command,
      alternateCommand: `curl -fsSL "${base}/api/nodes/${node.id}/install.sh?sig=${sig}" | bash -s -- --no-systemd`,
      warnings,
      sigExpiresIn: 900,
    };
  }

  signInstall(nodeId, ttlSec = 900) {
    const exp = Math.floor(Date.now() / 1000) + ttlSec;
    const payload = `node:${nodeId}:${exp}`;
    const mac = crypto.createHmac('sha256', config.jwtSecret).update(payload).digest('hex');
    return `${exp}.${mac}`;
  }
  verifyInstallSig(nodeId, sig) {
    try {
      const [exp, mac] = String(sig || '').split('.');
      if (!exp || !mac || Number(exp) < Math.floor(Date.now() / 1000)) return false;
      const expected = crypto.createHmac('sha256', config.jwtSecret).update(`node:${nodeId}:${exp}`).digest('hex');
      return crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected));
    } catch (_) { return false; }
  }

  /** Cached tarball of the daemon sources, served to installing nodes. */
  daemonBundle() {
    const dir = path.join(config.root, 'data', 'cache');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'zknode-daemon.tar.gz');
    const src = path.join(config.root, 'daemon');
    let stale = !fs.existsSync(file);
    if (!stale) {
      const stamp = fs.statSync(file).mtimeMs;
      for (const f of fs.readdirSync(src)) {
        if (fs.statSync(path.join(src, f)).mtimeMs > stamp) { stale = true; break; }
      }
    }
    if (stale) {
      const { execFileSync } = require('child_process');
      execFileSync('tar', ['-czf', file, '-C', path.join(config.root, 'daemon'), '.'], { stdio: 'ignore' });
    }
    return file;
  }

  shutdown() { if (this.telemetryTimer) clearInterval(this.telemetryTimer); }
}

module.exports = { NodeService };
