'use strict';
/**
 * Daemon gateway — authenticated WebSocket endpoint at `/daemon`.
 * - authentication happens during the HTTP upgrade, before the socket is accepted
 * - one active socket per node (stale sockets are evicted)
 * - telemetry + connection state persisted to the nodes table
 * - explicit request/response protocol with correlation IDs and timeouts
 * - every inbound event is scoped to the node that owns the socket
 */
const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const log = require('./logger');
const { one, run } = require('./db');
const { hashToken, safeEqual } = require('./auth');

const HEARTBEAT_WATCHDOG_MS = 25000;

class Gateway {
  constructor({ db, httpServer, onEvent }) {
    this.db = db;
    this.onEvent = onEvent || (() => {});
    this.sockets = new Map();   // nodeId -> ws
    this.pending = new Map();   // requestId -> {resolve,reject,timer,nodeId}
    this.states = new Map();    // nodeId -> 'online'|'offline'
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
    httpServer.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
    this.watchdog = setInterval(() => this.checkDead(), 10000);
    this.watchdog.unref();
  }

  close() {
    clearInterval(this.watchdog);
    for (const ws of this.sockets.values()) { try { ws.close(); } catch (_) {} }
  }

  authenticate(req) {
    let token = null;
    try {
      const u = new URL(req.url, 'http://localhost');
      if (u.pathname !== '/daemon') return { error: 'not_found' };
      token = u.searchParams.get('token');
    } catch (_) { return { error: 'bad_request' }; }
    const auth = req.headers.authorization;
    if (!token && auth && auth.startsWith('Bearer ')) token = auth.slice(7);
    if (!token || !token.startsWith('zkn_')) return { error: 'missing_token' };
    const hash = hashToken(token);
    const node = one(this.db, 'SELECT * FROM nodes WHERE token_hash=?', [hash]);
    if (!node) return { error: 'invalid_token' };
    return { node };
  }

  handleUpgrade(req, socket, head) {
    let pathname = '/';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (_) {}
    if (pathname !== '/daemon') return; // other upgrade endpoints (panel/console WS) handle themselves
    const result = this.authenticate(req);
    if (result.error) {
      const status = result.error === 'missing_token' ? '401 Unauthorized' : result.error === 'invalid_token' ? '403 Forbidden' : '404 Not Found';
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
      log.warn(`Daemon connection rejected (${result.error}) from ${req.socket.remoteAddress}`);
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, result.node, req));
  }

  onConnection(ws, node, req) {
    const nodeId = node.id;
    // Evict any previous socket for this node (ghost/stale connection).
    const prev = this.sockets.get(nodeId);
    if (prev && prev !== ws) {
      try { prev.send(JSON.stringify({ type: 'revoked', reason: 'replaced_by_new_connection' })); } catch (_) {}
      try { prev.close(4000, 'replaced'); } catch (_) {}
    }
    this.sockets.set(nodeId, ws);
    this.states.set(nodeId, 'online');
    let alive = true;
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; alive = true; });

    const markSeen = () => {
      try { run(this.db, "UPDATE nodes SET status='online', last_seen=datetime('now') WHERE id=?", [nodeId]); } catch (_) {}
    };
    markSeen();
    try { ws.send(JSON.stringify({ type: 'welcome', node: { id: node.id, name: node.name }, serverTime: Date.now() })); } catch (_) {}
    log.info(`Daemon connected: node "${node.name}" (${nodeId}) from ${req.socket.remoteAddress}`);
    if (this.onNodeAuthenticated) { try { this.onNodeAuthenticated(nodeId); } catch (_) {} }
    this.onEvent('node:connected', { nodeId });

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
      this.onDaemonMessage(nodeId, msg, ws);
    });

    let closed = false;
    const cleanup = (reason) => {
      if (closed) return; closed = true;
      if (this.sockets.get(nodeId) === ws) {
        this.sockets.delete(nodeId);
        this.states.set(nodeId, 'offline');
        try { run(this.db, "UPDATE nodes SET status='offline' WHERE id=?", [nodeId]); } catch (_) {}
        this.rejectPendingFor(nodeId, 'Node disconnected');
        log.warn(`Daemon disconnected: node "${node.name}" (${nodeId}) — ${reason}`);
        this.onEvent('node:disconnected', { nodeId, reason });
      }
    };
    ws.on('close', (code, reason) => cleanup(`code ${code} ${reason || ''}`.trim()));
    ws.on('error', (e) => { log.warn(`Daemon socket error node ${nodeId}: ${e.message}`); cleanup('socket error'); });
  }

  onDaemonMessage(nodeId, msg, ws) {
    switch (msg.type) {
      case 'hello': {
        const hi = msg.hostInfo || {};
        try {
          run(this.db, `UPDATE nodes SET status='online', last_seen=datetime('now'), hostname=?, ip=?, cpu_cores=?,
            ram_mb=?, disk_mb=?, daemon_version=?, host_info=? WHERE id=?`,
          [hi.hostname || null, hi.ip || null, hi.cpu_cores || null, hi.ram_mb || null, hi.disk_mb || null,
            msg.daemonVersion || null, JSON.stringify({ ...hi, docker: Boolean(msg.capabilities && msg.capabilities.docker), capabilities: msg.capabilities, containers: msg.containers }), nodeId]);
        } catch (e) { log.warn(`Failed to persist hello: ${e.message}`); }
        this.onEvent('node:hello', { nodeId, hostInfo: hi, containers: msg.containers || [] });
        break;
      }
      case 'heartbeat': {
        const hi = msg.hostInfo || {};
        try {
          const existing = this.db.prepare('SELECT host_info FROM nodes WHERE id=?').get(nodeId);
          let prev = {};
          try { prev = existing && existing.host_info ? JSON.parse(existing.host_info) : {}; } catch (_) {}
          const docker = msg.capabilities && msg.capabilities.docker !== undefined ? Boolean(msg.capabilities.docker) : Boolean(prev.docker);
          run(this.db, `UPDATE nodes SET status='online', last_seen=datetime('now'), hostname=?, ip=?, cpu_cores=?,
            ram_mb=?, disk_mb=?, daemon_version=COALESCE(?, daemon_version), host_info=? WHERE id=?`,
          [hi.hostname || null, hi.ip || null, hi.cpu_cores || null, hi.ram_mb || null, hi.disk_mb || null,
            msg.daemonVersion || null, JSON.stringify({ ...prev, ...hi, docker, containers: msg.containers }), nodeId]);
        } catch (_) {}
        this.onEvent('node:heartbeat', { nodeId, hostInfo: hi, containers: msg.containers || [] });
        break;
      }
      case 'response': {
        const p = this.pending.get(msg.id);
        if (!p) return;
        if (p.nodeId !== nodeId) return; // never accept cross-node responses
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error || 'Daemon request failed'));
        break;
      }
      case 'event': {
        // Scope every event to the owning node; ignore client-supplied nodeId.
        this.onEvent(msg.event, { ...(msg.data || {}), nodeId });
        break;
      }
      case 'ping': { try { ws.send(JSON.stringify({ type: 'pong', t: msg.t })); } catch (_) {} break; }
      default: break;
    }
  }

  /** Send a request to a node and await its correlated response. */
  request(nodeId, action, payload = {}, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      const ws = this.sockets.get(nodeId);
      if (!ws || ws.readyState !== 1) return reject(Object.assign(new Error('Node is offline'), { code: 'NODE_OFFLINE' }));
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`Node did not respond to "${action}" within ${Math.round(timeoutMs / 1000)}s`), { code: 'TIMEOUT' }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, nodeId });
      try {
        ws.send(JSON.stringify({ type: 'request', id, action, payload }));
      } catch (e) {
        clearTimeout(timer); this.pending.delete(id); reject(e);
      }
    });
  }

  rejectPendingFor(nodeId, reason) {
    for (const [id, p] of this.pending.entries()) {
      if (p.nodeId !== nodeId) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(Object.assign(new Error(reason), { code: 'NODE_DISCONNECTED' }));
    }
  }

  isOnline(nodeId) {
    const ws = this.sockets.get(nodeId);
    return Boolean(ws && ws.readyState === 1);
  }
  connectionCount() { return this.sockets.size; }
  onlineNodeIds() { return [...this.sockets.keys()]; }

  checkDead() {
    for (const [nodeId, ws] of this.sockets.entries()) {
      const lastSeen = one(this.db, 'SELECT last_seen, status FROM nodes WHERE id=?', [nodeId]);
      if (lastSeen && lastSeen.last_seen) {
        const age = Date.now() - new Date(lastSeen.last_seen.replace(' ', 'T') + 'Z').getTime();
        if (age > HEARTBEAT_WATCHDOG_MS) {
          log.warn(`Node ${nodeId} missed heartbeats (${Math.round(age / 1000)}s) — dropping socket`);
          try { ws.close(4001, 'heartbeat timeout'); } catch (_) {}
          this.sockets.delete(nodeId);
          this.states.set(nodeId, 'offline');
          try { run(this.db, "UPDATE nodes SET status='offline' WHERE id=?", [nodeId]); } catch (_) {}
          this.rejectPendingFor(nodeId, 'Node heartbeat timeout');
          this.onEvent('node:disconnected', { nodeId, reason: 'heartbeat timeout' });
          continue;
        }
      }
      try { ws.ping(); } catch (_) {}
    }
  }

  /** Force-disconnect a node (token rotation / admin action). */
  disconnect(nodeId, reason = 'Disconnected by administrator', notify = true) {
    const ws = this.sockets.get(nodeId);
    if (ws) {
      try { if (notify) ws.send(JSON.stringify({ type: 'revoked', reason })); } catch (_) {}
      try { ws.close(4002, reason); } catch (_) {}
    }
    this.sockets.delete(nodeId);
    this.states.set(nodeId, 'offline');
    try { run(this.db, "UPDATE nodes SET status='offline' WHERE id=?", [nodeId]); } catch (_) {}
    this.rejectPendingFor(nodeId, reason);
  }
}

module.exports = { Gateway };
