'use strict';
/**
 * WebSocket endpoints:
 *   /ws          — panel event stream (status, deployments, notifications)
 *   /ws/console  — live container console per bot (stdout/stderr)
 * Both authenticate with the JWT before the socket is accepted.
 */
const { WebSocketServer } = require('ws');
const log = require('./logger');
const { one, getSetting } = require('./db');
const { verifyJwt } = require('./auth');
const config = require('./config');

function authFromRequest(req) {
  try {
    const u = new URL(req.url, 'http://localhost');
    const token = u.searchParams.get('token');
    if (!token) return { error: 'missing token' };
    const payload = verifyJwt(token, config.jwtSecret);
    if (!payload) return { error: 'invalid token' };
    const user = one(req.db, 'SELECT * FROM users WHERE id=?', [payload.sub]);
    if (!user || user.status === 'suspended') return { error: 'inactive account' };
    return { user, url: u };
  } catch (e) { return { error: 'bad request' }; }
}

class RealtimeHub {
  constructor({ db, bots, nodes, gateway }) {
    this.db = db;
    this.bots = bots;
    this.nodes = nodes;
    this.gateway = gateway;
    this.panelClients = new Set();
    this.sessions = new Map();   // botId -> Set<ws>
    this.streamers = new Map();  // botId -> {stop, nodeId}
    this.heartbeat = setInterval(() => {
      for (const ws of this.allSockets()) { try { ws.ping(); } catch (_) {} }
    }, 30000);
    this.heartbeat.unref();
  }

  attach(httpServer) {
    this.panelWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    this.consoleWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
    httpServer.on('upgrade', (req, socket, head) => {
      let pathname = '/';
      try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (_) {}
      if (pathname === '/ws') {
        this.authUpgrade(req, socket, head, this.panelWss, (ws, user) => this.onPanelSocket(ws, user));
      } else if (pathname === '/ws/console') {
        this.authUpgrade(req, socket, head, this.consoleWss, (ws, user, url) => this.onConsoleSocket(ws, user, url));
      }
      // /daemon is handled by the Gateway's own upgrade listener.
    });
    return this;
  }

  authUpgrade(req, socket, head, wss, handler) {
    req.db = this.db;
    const auth = authFromRequest(req);
    if (auth.error) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.isAlive = true;
      ws.on('pong', () => { ws.isAlive = true; });
      try { handler(ws, auth.user, auth.url); } catch (e) { log.warn(`ws handler: ${e.message}`); try { ws.close(); } catch (_) {} }
    });
  }

  allSockets() { return [...this.panelClients, ...[...this.sessions.values()].flatMap(s => [...s])]; }

  /* ------------------------------------------------------ panel feed -- */
  onPanelSocket(ws, user) {
    ws.user = user;
    this.panelClients.add(ws);
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong', t: Date.now() }));
      } catch (_) {}
    });
    ws.on('close', () => this.panelClients.delete(ws));
    ws.on('error', () => this.panelClients.delete(ws));
    try { ws.send(JSON.stringify({ type: 'hello', user: { id: user.id, role: user.role }, serverTime: Date.now() })); } catch (_) {}
  }

  /** Broadcast a panel event, filtered by bot ownership. */
  broadcastPanel(type, data = {}) {
    const botId = data.botId || (data.bot && data.bot.id) || null;
    let ownerId = null;
    if (botId) {
      const bot = one(this.db, 'SELECT user_id FROM bots WHERE id=?', [botId]);
      ownerId = bot ? bot.user_id : null;
    }
    const payload = JSON.stringify({ type, data, at: Date.now() });
    for (const ws of this.panelClients) {
      if (!ws.user) continue;
      if (ws.user.role !== 'admin' && botId && ownerId && ownerId !== ws.user.id) continue;
      try { ws.send(payload); } catch (_) {}
    }
  }

  broadcastAdmins(type, data = {}) {
    const payload = JSON.stringify({ type, data, at: Date.now() });
    for (const ws of this.panelClients) {
      if (ws.user && ws.user.role === 'admin') { try { ws.send(payload); } catch (_) {} }
    }
  }

  /* --------------------------------------------------------- console -- */
  async onConsoleSocket(ws, user, url) {
    const botId = Number(url.searchParams.get('botId'));
    const bot = one(this.db, 'SELECT * FROM bots WHERE id=?', [botId]);
    if (!bot || (user.role !== 'admin' && bot.user_id !== user.id)) {
      try { ws.send(JSON.stringify({ type: 'error', error: 'Bot not found' })); } catch (_) {}
      return ws.close(4404, 'not found');
    }
    ws.user = user;
    ws.botId = botId;
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    const set = this.sessions.get(botId) || new Set();
    set.add(ws);
    this.sessions.set(botId, set);

    const nodeState = this.nodes.getState(bot.node_id);
    sendSafe(ws, {
      type: 'ready',
      bot: { id: bot.id, name: bot.name, status: bot.status, runtime: bot.runtime, runtimeVersion: bot.runtime_version },
      nodeState,
      serverTime: Date.now(),
    });
    // Resync: pull the container tail into the persisted log first, then replay
    // it once. The stream itself starts at the current position (tail 0), so the
    // terminal never shows the same startup lines twice.
    if (nodeState === 'online') {
      await this.bots.captureNodeLogs(bot, { tail: 200 }).catch(() => {});
      sendSafe(ws, { type: 'history', lines: this.bots.bufferLogs(botId, 300) });
      this.startStream(botId, bot.node_id, { tail: 0 });
    } else {
      sendSafe(ws, { type: 'history', lines: this.bots.bufferLogs(botId, 300) });
      sendSafe(ws, { type: 'status', connected: false, reason: 'Node offline — console will reconnect automatically when the node returns.' });
    }

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
      if (msg.type === 'ping') return sendSafe(ws, { type: 'pong', t: Date.now() });
      if (msg.type === 'resync') {
        const fresh = one(this.db, 'SELECT * FROM bots WHERE id=?', [botId]);
        sendSafe(ws, { type: 'history', lines: this.bots.bufferLogs(botId, Number(msg.tail) || 300) });
        if (fresh) {
          const state = this.nodes.getState(fresh.node_id);
          sendSafe(ws, { type: 'status', connected: state === 'online', botStatus: fresh.status, nodeState: state });
          if (state === 'online') this.startStream(botId, fresh.node_id, { tail: 0 });
        }
        return;
      }
      if (msg.type === 'command') {
        if (getSetting(this.db, 'console_commands', '1') !== '1') return sendSafe(ws, { type: 'command:result', ok: false, error: 'Console commands are disabled by the administrator' });
        const fresh = one(this.db, 'SELECT * FROM bots WHERE id=?', [botId]);
        if (!fresh || (user.role !== 'admin' && fresh.user_id !== user.id)) return;
        if (this.nodes.getState(fresh.node_id) !== 'online') return sendSafe(ws, { type: 'command:result', ok: false, error: 'Node offline' });
        const command = String(msg.command || '').slice(0, 500);
        if (!command) return;
        try {
          const result = await this.nodes.call(fresh.node_id, 'command', { botId, command }, { timeout: 30000 });
          this.bots.recordOutput(botId, `$ ${command}\n${result.stdout || ''}${result.stderr || ''}`);
          sendSafe(ws, { type: 'command:result', ok: true, command, ...result });
        } catch (e) {
          sendSafe(ws, { type: 'command:result', ok: false, command, error: e.message });
        }
      }
    });

    const cleanup = () => {
      const active = this.sessions.get(botId);
      if (active) { active.delete(ws); if (active.size === 0) this.sessions.delete(botId); }
      if (!this.sessions.has(botId)) this.stopStream(botId);
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  startStream(botId, nodeId, { tail = 0 } = {}) {
    const existing = this.streamers.get(botId);
    if (existing && existing.nodeId === nodeId) return;
    if (existing) this.stopStream(botId);
    const bot = one(this.db, 'SELECT * FROM bots WHERE id=?', [botId]);
    if (!bot) return;
    const session = this.nodes.streamLogs(nodeId, botId, {
      tail,
      onChunk: (chunk) => {
        const stamped = this.bots.recordOutput(botId, chunk);
        this.sendToConsole(botId, { type: 'log', chunk: stamped });
      },
      onEnd: (reason) => {
        const current = this.streamers.get(botId);
        if (current && current.stop === sessionStop) this.streamers.delete(botId);
        const live = this.sessions.get(botId);
        if (live && live.size) {
          const state = this.nodes.getState(nodeId);
          const offline = state !== 'online';
          this.sendToConsole(botId, {
            type: 'status', connected: false, idle: !offline,
            reason: reason || (offline ? 'Node offline' : 'stream paused'),
          });
        }
      },
    });
    const sessionStop = session.stop;
    this.streamers.set(botId, { nodeId, stop: sessionStop });
  }

  stopStream(botId) {
    const s = this.streamers.get(botId);
    if (!s) return;
    try { s.stop(); } catch (_) {}
    this.streamers.delete(botId);
  }

  /** Forward daemon log chunks (remote nodes) to browser terminals. */
  relayLog(botId, chunk) {
    const stamped = this.bots.recordOutput(Number(botId), chunk);
    this.sendToConsole(Number(botId), { type: 'log', chunk: stamped });
  }
  relayLogEnd(botId) {
    const id = Number(botId);
    this.streamers.delete(id);
    this.sendToConsole(id, { type: 'status', connected: false, idle: true, reason: 'stream paused' });
  }

  /** Push a lifecycle status into an open terminal (idle / live / crashed). */
  consoleStatus(botId, status) {
    const id = Number(botId);
    if (status === 'running') return this.sendToConsole(id, { type: 'status', connected: true, reason: 'live' });
    const idleReasons = { stopped: 'stopped', error: 'needs attention', crashed: 'crashed', starting: 'starting', unknown: 'node unreachable' };
    this.sendToConsole(id, {
      type: 'status', connected: false, idle: status !== 'unknown',
      reason: idleReasons[status] || status,
    });
  }

  sendToConsole(botId, payload) {
    const set = this.sessions.get(botId);
    if (!set) return;
    const text = JSON.stringify(payload);
    for (const ws of set) { try { ws.send(text); } catch (_) {} }
  }

  /** A bot started: attach the console stream if someone is watching. */
  resumeStreamForBot(botId) {
    const set = this.sessions.get(Number(botId));
    if (!set || !set.size) return;
    const bot = one(this.db, 'SELECT * FROM bots WHERE id=?', [Number(botId)]);
    if (!bot) return;
    if (this.nodes.getState(bot.node_id) !== 'online') return;
    const current = this.streamers.get(Number(botId));
    // The daemon stream now survives container re-creation, so an existing
    // streamer for the same node is reused instead of being torn down on every
    // status transition (which used to spam "No such container" errors).
    if (current && Number(current.nodeId) === Number(bot.node_id)) return;
    this.stopStream(Number(botId));
    this.startStream(Number(botId), bot.node_id);
  }

  /** Node came back online: resume any console stream waiting for it. */
  resumeStreamsForNode(nodeId) {
    for (const [botId, set] of this.sessions.entries()) {
      if (!set.size) continue;
      const bot = one(this.db, 'SELECT * FROM bots WHERE id=?', [botId]);
      if (bot && Number(bot.node_id) === Number(nodeId) && this.nodes.getState(nodeId) === 'online') {
        this.startStream(botId, nodeId);
        this.sendToConsole(botId, { type: 'status', connected: true });
      }
    }
  }

  nodeWentOffline(nodeId) {
    for (const [botId, set] of this.sessions.entries()) {
      const bot = one(this.db, 'SELECT * FROM bots WHERE id=?', [botId]);
      if (bot && Number(bot.node_id) === Number(nodeId)) {
        this.stopStream(botId);
        this.sendToConsole(botId, { type: 'status', connected: false, reason: 'Node went offline' });
      }
    }
  }

  shutdown() { clearInterval(this.heartbeat); }
}

function sendSafe(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch (_) {} }

module.exports = { RealtimeHub };
