'use strict';
/**
 * End-to-end test with the real node daemon process (no mocks).
 * Verifies: authenticated outbound connection, telemetry/heartbeat, remote bot
 * provisioning and start, log relay to the panel console, survival of a panel
 * restart (WS drop must never kill bots), and automatic reconnection.
 */
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3710 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const WS_BASE = `ws://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'zkdaemon-'));
const TOKEN = 'TemporaryNodeSecret123';

let panel = null;
let daemon = null;
let daemonLog = '';
const state = {};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function env() {
  return {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    DATABASE_PATH: path.join(TMP, 'panel.db'),
    DATA_DIR: path.join(TMP, 'panel-bots'),
    JWT_SECRET: 'daemon-test-secret-value',
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: TOKEN,
    RUNTIME_MODE: 'process',
    LOG_LEVEL: process.env.DEBUG_TESTS ? 'info' : 'error',
    NODE_ENV: 'test',
  };
}

async function startPanel() {
  panel = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
  panel.stdout.on('data', (d) => { if (process.env.DEBUG_TESTS) process.stdout.write(`[panel] ${d}`); });
  panel.on('exit', (code, sig) => { if (process.env.DEBUG_TESTS) console.log(`[panel] EXIT code=${code} signal=${sig}`); });
  panel.stderr.on('data', (d) => { if (process.env.DEBUG_TESTS) process.stderr.write(`[panel:err] ${d}`); });
  await waitFor(async () => {
    const res = await fetch(`${BASE}/api/health`).catch(() => null);
    if (!res) return false;
    const body = await res.json().catch(() => ({}));
    return body.status === 'ok';
  }, { timeout: 25000, label: 'panel health' });
}

function stopPanel() {
  return new Promise((resolve) => {
    const child = panel;
    if (!child || child.exitCode !== null) return resolve();
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} resolve(); }, 6000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
  });
}

function startDaemon(token) {
  const child = spawn(process.execPath, [
    'daemon/index.js',
    '--panel', `http://127.0.0.1:${PORT}`,
    '--token', token,
    '--name', 'test-remote-node',
    '--data-dir', path.join(TMP, 'node-bots'),
  ], {
    cwd: ROOT,
    env: { ...process.env, ZK_DAEMON_DIR: path.join(TMP, 'daemon-home'), LOG_LEVEL: 'error' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { daemonLog += d; if (process.env.DEBUG_TESTS) process.stdout.write(`[daemon] ${d}`); });
  child.stderr.on('data', (d) => { daemonLog += d; if (process.env.DEBUG_TESTS) process.stderr.write(`[daemon:err] ${d}`); });
  return child;
}

function stopDaemon() {
  return new Promise((resolve) => {
    const child = daemon;
    if (!child || child.exitCode !== null) return resolve();
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} resolve(); }, 6000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
  });
}

async function api(pathname, { token, method = 'GET', body } = {}) {
  const opts = { method, headers: {} };
  if (token) opts.headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const res = await fetch(`${BASE}/api${pathname}`, opts);
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json().catch(() => ({})) : await res.text();
  return { status: res.status, data };
}

async function waitFor(fn, { timeout = 25000, interval = 300, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${last instanceof Error ? `: ${last.message}` : ''}${daemonLog ? `\n${daemonLog.slice(-1200)}` : ''}`);
}

async function nodeRecord(token) {
  const res = await api('/admin/nodes', { token });
  assert.strictEqual(res.status, 200, JSON.stringify(res.data));
  return res.data.nodes.find(n => n.id === state.nodeId);
}

/* ------------------------------------------------------------------ setup */
test.before(async () => {
  await startPanel();
  const login = await api('/auth/login', { method: 'POST', body: { username: 'admin', password: TOKEN } });
  assert.strictEqual(login.status, 200, JSON.stringify(login.data));
  state.adminToken = login.data.token;
  const changed = await api('/auth/change-password', { token: state.adminToken, method: 'POST', body: {
    currentPassword: TOKEN, newPassword: 'SuperSecretNode123',
  } });
  assert.strictEqual(changed.status, 200, JSON.stringify(changed.data));

  const created = await api('/admin/nodes', { token: state.adminToken, method: 'POST', body: { name: 'test-remote-node' } });
  assert.strictEqual(created.status, 201, JSON.stringify(created.data));
  state.nodeId = created.data.node.id;
  assert.strictEqual(created.data.node.type, 'remote');

  const rotated = await api(`/admin/nodes/${state.nodeId}/rotate-token`, { token: state.adminToken, method: 'POST' });
  assert.strictEqual(rotated.status, 200);
  state.nodeToken = rotated.data.token;
  assert.match(state.nodeToken, /^zkn_[a-f0-9]{64}$/);

  daemon = startDaemon(state.nodeToken);
  await waitFor(async () => (await nodeRecord(state.adminToken)).status === 'online', { timeout: 25000, label: 'daemon online' });
});

test.after(async () => {
  try {
    if (state.botId && state.userToken) await api(`/bots/${state.botId}/actions/kill`, { token: state.userToken, method: 'POST' });
  } catch (_) {}
  await stopDaemon();
  await stopPanel();
  // The process agent intentionally leaves bots running when the daemon dies; clean them up here.
  let entries = [];
  try { entries = fs.readdirSync(path.join(TMP, 'node-bots'), { withFileTypes: true }); } catch (_) {}
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pidFile = path.join(TMP, 'node-bots', entry.name, '.zkbot.pid');
    try {
      const { pid } = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      if (pid) { process.kill(-pid, 'SIGKILL'); }
    } catch (_) {}
  }
  if (!process.env.DEBUG_TESTS) fs.rmSync(TMP, { recursive: true, force: true });
  else console.log(`[daemon-test] kept ${TMP}`);
});

/* ------------------------------------------------------------------- tests */
test('daemon reports real host telemetry and stays online', async () => {
  const node = await nodeRecord(state.adminToken);
  assert.ok(node.cpu_cores > 0, 'cpu cores from host');
  assert.ok(node.ram_mb > 0, 'ram from host');
  assert.strictEqual(node.daemonVersion, '1.0.0', JSON.stringify(node));
  assert.ok(node.lastSeen, 'lastSeen persisted');
  assert.ok(node.hostInfo && node.hostInfo.platform, 'host info stored');
  assert.ok(!('token' in node) && !('token_hash' in node), 'raw token must never be returned');

  const seen = node.lastSeen;
  await sleep(6000);
  const later = await nodeRecord(state.adminToken);
  assert.notStrictEqual(later.lastSeen, seen, 'heartbeats must update lastSeen');
  assert.strictEqual(later.status, 'online');
});

test('remote node hosts a bot and relays its console to the panel', async () => {
  state.userToken = state.adminToken;
  const created = await api('/bots', { token: state.adminToken, method: 'POST', body: {
    name: 'remote-worker', runtime: 'nodejs', sourceType: 'files', nodeId: state.nodeId,
    startupCommand: 'node index.js', cpu: 0.5, ram: 256, disk: 200,
  } });
  assert.strictEqual(created.status, 201, JSON.stringify(created.data));
  state.botId = created.data.bot.id;
  assert.strictEqual(created.data.bot.nodeId, state.nodeId);

  const code = "let n=0;setInterval(()=>console.log('remote tick',++n),1000);console.log('remote bot booted');";
  const written = await api(`/bots/${state.botId}/files/content`, { token: state.adminToken, method: 'PUT', body: { path: 'index.js', content: code } });
  assert.strictEqual(written.status, 200, JSON.stringify(written.data));

  const messages = [];
  const ws = new WebSocket(`${WS_BASE}/ws/console?botId=${state.botId}&token=${encodeURIComponent(state.adminToken)}`);
  ws.on('message', (raw) => { try { messages.push(JSON.parse(raw.toString())); } catch (_) {} });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });

  const deployed = await api(`/bots/${state.botId}/deploy`, { token: state.adminToken, method: 'POST', body: { startupCommand: 'node index.js' } });
  assert.strictEqual(deployed.status, 202, JSON.stringify(deployed.data));

  const output = () => messages.map(m => m.chunk || m.lines || m.line || '').join('\n');
  await waitFor(() => output().includes('remote bot booted'), { timeout: 40000, label: 'console relay of remote output' });
  await waitFor(() => output().includes('remote tick'), { timeout: 15000, label: 'streaming ticks' });

  const bot = await waitFor(async () => {
    const res = await api(`/bots/${state.botId}`, { token: state.adminToken });
    return res.data.bot.status === 'running' ? res : null;
  }, { timeout: 20000, label: 'bot reaches running' });

  const logs = await api(`/bots/${state.botId}/logs?tail=200`, { token: state.adminToken });
  assert.strictEqual(logs.status, 200);
  assert.match([...(logs.data.persisted || []), logs.data.live || ''].join('\n'), /remote tick/, 'persistent logs available from panel');
  ws.close();
});

test('a panel restart does not kill hosted bots and the daemon reconnects', async () => {
  await waitFor(async () => (await api(`/bots/${state.botId}`, { token: state.adminToken })).data.bot.status === 'running',
    { timeout: 20000, label: 'bot running before restart' });

  await stopPanel();
  await sleep(3000);
  const pidFile = path.join(TMP, 'node-bots', String(state.botId), '.zkbot.pid');
  assert.ok(fs.existsSync(pidFile), 'bot pid file exists on the node');
  const pid = JSON.parse(fs.readFileSync(pidFile, 'utf8')).pid;
  assert.doesNotThrow(() => process.kill(pid, 0), 'bot process survives the panel/WS drop');

  await startPanel();
  await waitFor(async () => (await nodeRecord(state.adminToken)).status === 'online', { timeout: 40000, label: 'daemon reconnect after panel restart' });

  const after = await api(`/bots/${state.botId}`, { token: state.adminToken });
  assert.strictEqual(after.data.bot.status, 'running', `reconciled bot is still running after reconnect: ${JSON.stringify({ node: after.data.node, botNodeId: after.data.bot.nodeId, nodeState: after.data.bot.node, status: after.data.bot.rawStatus })}`);
  const fresh = await api(`/bots/${state.botId}/logs?tail=100`, { token: state.adminToken });
  assert.match([...(fresh.data.persisted || []), fresh.data.live || ''].join('\n'), /remote tick/, 'logs continue after reconnect');
});
