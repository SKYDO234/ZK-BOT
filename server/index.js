#!/usr/bin/env node
'use strict';
/** ZK BOT CLOUD — bootstrap: database, services, HTTP + WebSocket servers. */
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const config = require('./config');
const log = require('./logger');
const { openDatabase, one, q, run, ensureLocalNode, getSetting, setSetting } = require('./db');
const { hashPassword } = require('./auth');
const { createMiddleware } = require('./middleware');
const { Gateway } = require('./gateway');
const { NodeService } = require('./nodes');
const { Notifier } = require('./notify');
const { BotService } = require('./bots');
const { RealtimeHub } = require('./realtime');
const { buildApi } = require('./api');

log.init(path.join(config.logsDir, 'panel.log'));

/* ------------------------------------------------------------ database -- */
const db = openDatabase(config.dbPath);
ensureLocalNode(db);

const DEFAULTS = {
  backup_retention: '7',
  console_commands: '1',
  github_autodeploy: '1',
  rate_limit_enabled: '1',
  maintenance_mode: '0',
  maintenance_message: 'The platform is in maintenance mode. Please check back soon.',
  registration_enabled: '0',
  platform_name: 'ZK BOT CLOUD',
  discord_events: '["bot_crash","bot_offline","deploy_failure","node_offline"]',
  console_lines: '500',
};
for (const [k, v] of Object.entries(DEFAULTS)) if (getSetting(db, k) === null) setSetting(db, k, v);

/* --------------------------------------------------------------- admin -- */
function ensureAdmin() {
  const admins = one(db, "SELECT COUNT(*) c FROM users WHERE role='admin'");
  if (admins.c > 0) return null;
  const username = process.env.ADMIN_USERNAME || 'admin';
  const provided = process.env.ADMIN_PASSWORD;
  const password = provided || crypto.randomBytes(9).toString('base64url') + 'A9x';
  run(db, `INSERT INTO users(username,password_hash,role,must_change_password,cpu_limit,ram_limit,disk_limit,max_bots)
    VALUES(?,?, 'admin', 1, 800, 4096, 10240, 50)`, [username, hashPassword(password)]);
  if (!provided) {
    // Printed exactly once; never written to the audit log or to disk.
    console.log('\n' + '='.repeat(64));
    console.log('  ZK BOT CLOUD — administrator account created');
    console.log(`  Username: ${username}`);
    console.log(`  Password: ${password}`);
    console.log('  You must change this password on first login.');
    console.log('='.repeat(64) + '\n');
  }
  return { username, generated: !provided };
}
ensureAdmin();

/* ------------------------------------------------------------- services -- */
const mw = createMiddleware({ db });
const nodes = new NodeService({ db, gateway: null });
let gateway = null;

const notifier = new Notifier(db);
const bots = new BotService({ db, nodes, notifier });

/* ---------------------------------------------------------- http server -- */
const app = require('express')();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const server = http.createServer(app);

gateway = new Gateway({
  db,
  httpServer: server,
  onEvent: (type, data) => {
    // Node-level events
    if (type === 'node:connected' || type === 'node:hello' || type === 'node:heartbeat' || type === 'node:disconnected') {
      hub.broadcastAdmins(type, data);
      if (type === 'node:disconnected') { hub.nodeWentOffline(data.nodeId); notifier.event('node_offline', { title: 'Node disconnected', description: `A remote node lost its daemon connection (${data.reason || 'unknown'}).`, fields: [{ name: 'Node ID', value: String(data.nodeId) }] }); }
      if (type === 'node:connected') { hub.resumeStreamsForNode(data.nodeId); bots.reconcileNode(data.nodeId).catch(() => {}); notifier.event('node_online', { title: 'Node connected', description: 'A remote node daemon connected to the panel.', fields: [{ name: 'Node ID', value: String(data.nodeId) }] }); }
      return;
    }
    if (type === 'deploy:log') { bots.handleDeployLog(data.deploymentId, data.line); return; }
    if (type === 'log') { hub.relayLog(data.botId, data.chunk); return; }
    if (type === 'log:end') { hub.relayLogEnd(data.botId); return; }
  },
});
gateway.onNodeAuthenticated = (nodeId) => nodes.clearToken(nodeId);
nodes.gateway = gateway;

const hub = new RealtimeHub({ db, bots, nodes, gateway });
hub.attach(server);

nodes.onEvent = (type, data) => {
  if (type === 'deploy:log') bots.handleDeployLog(data.deploymentId, data.line);
};
bots.onEvent = (type, data) => {
  hub.broadcastPanel(type, data);
  if (type === 'bot:status' && data.botId) {
    if (['running', 'starting'].includes(data.status)) hub.resumeStreamForBot(data.botId);
    hub.consoleStatus(data.botId, data.status);
  }
  if (type === 'deployment:log' && data.deploymentId) {
    // deployment log lines also carry botId — panel subscribers filter on it
  }
};

app.use(require('express').json({ limit: '4mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  if (req.path.startsWith('/api')) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  }
  next();
});
app.use('/api', mw.csrfGuard);
app.use('/api', buildApi({ db, mw, bots, nodes, notifier, gateway }));

/* --------------------------------------------------------------- static -- */
const webDir = config.publicDir;
app.use(require('express').static(webDir, { index: false, maxAge: '1h', etag: true }));
app.use('/docs', require('express').static(path.join(config.root, 'docs'), { maxAge: '5m' }));
app.get(/^\/(?!api\/|ws\/|daemon).*/, (req, res, next) => {
  if (!fs.existsSync(path.join(webDir, 'index.html'))) return next();
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", "img-src 'self' data: blob:", "style-src 'self' 'unsafe-inline'",
    "script-src 'self'", "connect-src 'self' ws: wss:", "font-src 'self' data:",
    "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; '));
  res.sendFile(path.join(webDir, 'index.html'));
});

app.use((err, req, res, next) => mw.errorHandler(err, req, res, next));

/* ------------------------------------------------------------- startup -- */
async function start() {
  await nodes.init();
  log.info(`Runtime: ${nodes.dockerReady ? `Docker ${nodes.agent.dockerVersion}` : 'local process fallback (Docker not available)'}`);
  await bots.init();
  server.listen(config.port, config.host, () => {
    const shownHost = config.host === '0.0.0.0' ? 'localhost' : config.host;
    log.info(`ZK BOT CLOUD v${config.version} listening on http://${shownHost}:${config.port}`);
    log.info(`Database: ${config.dbPath}`);
    if (config.isCodespace) {
      log.info(`Codespaces detected (${process.env.CODESPACE_NAME || 'unknown'}). Forwarded URL: https://${process.env.CODESPACE_NAME}-${config.port}.${process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || 'app.github.dev'}`);
      log.info(`Make port ${config.port} PUBLIC in the Ports tab so remote daemons can reach the panel.`);
    }
  });
  const displayUrl = config.panelUrl || `http://${config.isCodespace ? `${process.env.CODESPACE_NAME}-${config.port}.${process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || 'app.github.dev'}` : `localhost:${config.port}`}`;
  console.log(`\n  Panel: ${displayUrl}\n`);
}

/* ------------------------------------------------------------ shutdown -- */
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`${signal} received — shutting down (hosted bots keep running)`);
  bots.shutdown();
  nodes.shutdown();
  hub.shutdown();
  gateway.close();
  server.close(() => {
    try { db.close(); } catch (_) {}
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 4000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => log.error(`Unhandled rejection: ${e && e.stack ? e.stack : e}`));
process.on('uncaughtException', (e) => {
  log.error(`Uncaught exception: ${e && e.stack ? e.stack : e}`);
  if (String(e && e.code).startsWith('EADDRINUSE')) process.exit(1);
});

start().catch((e) => {
  log.error(`Fatal startup error: ${e.stack || e.message}`);
  process.exit(1);
});

module.exports = { app, server };
