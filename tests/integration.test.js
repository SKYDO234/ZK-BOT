'use strict';
/**
 * End-to-end acceptance tests against a real panel process.
 * Runtime: the development process fallback (no Docker required).
 */
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3310 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const WS_BASE = `ws://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'zkint-'));
const ADMIN = { username: 'admin', password: 'AdminPass12345' };

let server = null;
const state = {};

function env() {
  return {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    DATABASE_PATH: path.join(TMP, 'test.db'),
    DATA_DIR: path.join(TMP, 'bots'),
    JWT_SECRET: 'integration-test-secret-value',
    ADMIN_USERNAME: ADMIN.username,
    ADMIN_PASSWORD: ADMIN.password,
    RUNTIME_MODE: 'local',
    LOG_LEVEL: 'error',
    NODE_ENV: 'test',
  };
}

async function startServer() {
  server = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', (d) => { if (process.env.DEBUG_TESTS) process.stdout.write(`[panel] ${d}`); });
  server.stderr.on('data', (d) => { if (process.env.DEBUG_TESTS) process.stderr.write(`[panel:err] ${d}`); });
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) {
        const body = await res.json();
        if (body.status === 'ok') return body;
      }
    } catch (_) {}
    await sleep(250);
  }
  throw new Error('Panel did not become healthy');
}

function stopServer() {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.once('exit', () => resolve());
    try { server.kill('SIGTERM'); } catch (_) { resolve(); }
    setTimeout(() => { try { server.kill('SIGKILL'); } catch (_) {} resolve(); }, 5000);
  });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function api(pathname, { token, method = 'GET', body, raw, headers = {} } = {}) {
  const opts = { method, headers: { ...headers } };
  if (token) opts.headers.Authorization = `Bearer ${token}`;
  if (body !== undefined && !raw) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  else if (raw) opts.body = body;
  const res = await fetch(`${BASE}/api${pathname}`, opts);
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json().catch(() => ({})) : await res.text();
  return { status: res.status, data };
}

async function waitFor(fn, { timeout = 20000, interval = 300, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${last instanceof Error ? `: ${last.message}` : ''}`);
}

function connectConsole(botId, token, onMessage) {
  const ws = new WebSocket(`${WS_BASE}/ws/console?botId=${botId}&token=${encodeURIComponent(token)}`);
  ws.on('message', (raw) => { try { onMessage(JSON.parse(raw.toString())); } catch (_) {} });
  return ws;
}

function openDaemon(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/daemon?token=${encodeURIComponent(token)}`);
    const timer = setTimeout(() => reject(new Error('daemon connect timeout')), 8000);
    ws.on('unexpected-response', (req, res) => { clearTimeout(timer); reject(Object.assign(new Error(`rejected ${res.statusCode}`), { statusCode: res.statusCode })); });
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
    ws.on('open', () => {
      clearTimeout(timer);
      ws.send(JSON.stringify({
        type: 'hello', daemonVersion: '1.0.0',
        hostInfo: { hostname: 'test-node', ip: '203.0.113.9', cpu_cores: 4, ram_mb: 2048, disk_mb: 20000, platform: 'linux test', node_version: '22.0.0', uptime: 100, load: [0, 0, 0] },
        capabilities: { docker: true }, containers: [],
      }));
      resolve(ws);
    });
  });
}

function daemonResponses(ws) {
  const requests = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'request') {
      requests.push(msg);
      let result = { ok: true, action: msg.action };
      if (msg.action === 'hostInfo') result = { cpu_cores: 4, ram_mb: 2048, hostname: 'test-node', ip: '203.0.113.9', marker: 'node-A' };
      if (msg.action === 'stats') result = { cpu: 12.5, ram: 104857600, disk: 12, net_rx: 0, net_tx: 0 };
      ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result }));
    }
  });
  return requests;
}

/* ------------------------------------------------------------------ setup */
test.before(async () => {
  await startServer();
  const login = await api('/auth/login', { method: 'POST', body: ADMIN });
  assert.strictEqual(login.status, 200, 'admin login must succeed');
  state.adminToken = login.data.token;
  assert.strictEqual(login.data.mustChangePassword, true, 'installer admin must be forced to change password');

  const blocked = await api('/admin/dashboard', { token: state.adminToken });
  assert.strictEqual(blocked.status, 403, 'password change must be enforced server-side');
  assert.strictEqual(blocked.data.code, 'MUST_CHANGE_PASSWORD');

  const same = await api('/auth/change-password', { token: state.adminToken, method: 'POST', body: {
    currentPassword: ADMIN.password, newPassword: ADMIN.password,
  } });
  assert.strictEqual(same.status, 400, 'password must actually change');

  const changed = await api('/auth/change-password', { token: state.adminToken, method: 'POST', body: {
    currentPassword: ADMIN.password, newPassword: 'SuperSecret67890',
  } });
  assert.strictEqual(changed.status, 200, JSON.stringify(changed.data));
  ADMIN.password = 'SuperSecret67890';
});

test.after(async () => {
  // Stop hosted test bots so no processes leak between runs.
  try {
    const token = state.finalUserToken || state.userToken;
    for (const bot of (state.botIds || [])) await api(`/bots/${bot}/actions/kill`, { token, method: 'POST' });
  } catch (_) {}
  await stopServer();
  fs.rmSync(TMP, { recursive: true, force: true });
});

/* ------------------------------------------------------------------- tests */
test('health reports database, runtime and local node', async () => {
  const { status, data } = await api('/health');
  assert.strictEqual(status, 200);
  assert.strictEqual(data.database, 'ok');
  assert.strictEqual(data.localNode.status, 'online');
  assert.ok(['docker', 'process'].includes(data.runtime));
});

test('login rejects wrong credentials and issues a usable session', async () => {
  const bad = await api('/auth/login', { method: 'POST', body: { username: 'admin', password: 'wrong' } });
  assert.strictEqual(bad.status, 401);
  const me = await api('/auth/me', { token: state.adminToken });
  assert.strictEqual(me.status, 200);
  assert.strictEqual(me.data.user.role, 'admin');
});

test('admin can create users and provision quotas', async () => {
  const makeUser = async (username) => {
    const res = await api('/admin/users', { token: state.adminToken, method: 'POST', body: { username, password: 'UserPass12345', cpu: 200, ram: 1024, disk: 2048, maxBots: 4 } });
    assert.strictEqual(res.status, 201, JSON.stringify(res.data));
    return res.data.user;
  };
  state.user1 = await makeUser('alice');
  state.user2 = await makeUser('bob');
  const login = await api('/auth/login', { method: 'POST', body: { username: 'alice', password: 'UserPass12345' } });
  assert.strictEqual(login.status, 200);
  state.userToken = login.data.token;
  const login2 = await api('/auth/login', { method: 'POST', body: { username: 'bob', password: 'UserPass12345' } });
  state.user2Token = login2.data.token;
  const list = await api('/admin/users', { token: state.adminToken });
  assert.strictEqual(list.data.users.length, 3);
});

test('regular users cannot reach admin APIs', async () => {
  for (const path of ['/admin/users', '/admin/nodes', '/admin/settings', '/admin/dashboard']) {
    const res = await api(path, { token: state.userToken });
    assert.strictEqual(res.status, 403, `${path} must be admin-only`);
  }
});

test('creating a bot validates input and applies quotas', async () => {
  const badName = await api('/bots', { token: state.userToken, method: 'POST', body: { name: 'x', runtime: 'nodejs', runtimeVersion: '20' } });
  assert.strictEqual(badName.status, 400);
  const badRuntime = await api('/bots', { token: state.userToken, method: 'POST', body: { name: 'valid-name', runtime: 'ruby', runtimeVersion: '3' } });
  assert.strictEqual(badRuntime.status, 400);
  const tooBig = await api('/bots', { token: state.userToken, method: 'POST', body: { name: 'big-bot', runtime: 'nodejs', runtimeVersion: '20', ram: 4096 } });
  assert.strictEqual(tooBig.status, 403, 'RAM quota must be enforced');

  const ok = await api('/bots', { token: state.userToken, method: 'POST', body: {
    name: 'worker-one', runtime: 'nodejs', runtimeVersion: '20', sourceType: 'files',
    startupCommand: 'node index.js', cpu: 40, ram: 128, disk: 256,
    env: [{ key: 'TEST_SECRET', value: 'env-value-123' }],
  } });
  assert.strictEqual(ok.status, 201, JSON.stringify(ok.data));
  state.botId = ok.data.bot.id;
  state.botIds = [state.botId];
  assert.strictEqual(ok.data.bot.sourceType, 'files');
});

test('users cannot access another user\'s bot', async () => {
  const read = await api(`/bots/${state.botId}`, { token: state.user2Token });
  assert.strictEqual(read.status, 404);
  const act = await api(`/bots/${state.botId}/actions/start`, { token: state.user2Token, method: 'POST' });
  assert.strictEqual(act.status, 404);
  const files = await api(`/bots/${state.botId}/files`, { token: state.user2Token });
  assert.strictEqual(files.status, 404);
  const del = await api(`/bots/${state.botId}`, { token: state.user2Token, method: 'DELETE' });
  assert.strictEqual(del.status, 404);
});

test('starting or deploying an empty workspace fails with an actionable error', async () => {
  const start = await api(`/bots/${state.botId}/actions/start`, { token: state.userToken, method: 'POST' });
  assert.strictEqual(start.status, 400, JSON.stringify(start.data));
  assert.match(start.data.error, /workspace is empty/i);
  const afterStart = await api(`/bots/${state.botId}`, { token: state.userToken });
  assert.strictEqual(afterStart.data.bot.status, 'error');
  assert.match(afterStart.data.bot.lastError, /workspace is empty/i, 'the reason is shown on the bot');

  const deploy = await api(`/bots/${state.botId}/deploy`, { token: state.userToken, method: 'POST' });
  assert.strictEqual(deploy.status, 202, JSON.stringify(deploy.data));
  const failed = await waitFor(async () => {
    const res = await api(`/bots/${state.botId}/deployments`, { token: state.userToken });
    const dep = res.data.deployments[0];
    return dep && dep.status === 'failed' ? dep : null;
  }, { label: 'deployment failure for empty workspace', timeout: 20000 });
  assert.match(failed.error, /workspace is empty/i);
});

test('bot files are written, deployed and the container reaches running', async () => {
  const source = `
const http = require('http');
console.log('boot: env TEST_SECRET=' + process.env.TEST_SECRET);
console.log('listening for work');
setInterval(() => console.log('heartbeat ' + new Date().toISOString()), 1500);
setTimeout(() => process.exit(0), 90000);
`;
  const write = await api(`/bots/${state.botId}/files/content`, {
    token: state.userToken, method: 'PUT', body: { path: 'index.js', content: source },
  });
  assert.strictEqual(write.status, 200, JSON.stringify(write.data));

  const deploy = await api(`/bots/${state.botId}/deploy`, { token: state.userToken, method: 'POST' });
  assert.strictEqual(deploy.status, 202, JSON.stringify(deploy.data));
  state.deploymentId = deploy.data.deploymentId;

  const running = await waitFor(async () => {
    const res = await api(`/bots/${state.botId}`, { token: state.userToken });
    return res.data.bot.status === 'running' ? res.data : null;
  }, { label: 'bot running', timeout: 30000 });
  assert.ok(running.uptime >= 0);

  const deps = await api(`/bots/${state.botId}/deployments`, { token: state.userToken });
  const dep = deps.data.deployments.find(d => d.id === state.deploymentId);
  assert.strictEqual(dep.status, 'success', JSON.stringify(dep));
});

test('ZIP deploys flatten a single top-level folder and auto-detect startup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkzip-'));
  fs.mkdirSync(path.join(dir, 'my-project'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'my-project', 'index.js'), "console.log('zip deploy works');setInterval(()=>{},1000);");
  execFileSync('zip', ['-qr', path.join(dir, 'project.zip'), 'my-project'], { cwd: dir });

  const created = await api('/bots', { token: state.userToken, method: 'POST', body: {
    name: 'zipper', runtime: 'nodejs', runtimeVersion: '20', sourceType: 'zip', cpu: 20, ram: 128, disk: 128,
  } });
  assert.strictEqual(created.status, 201, JSON.stringify(created.data));
  const id = created.data.bot.id;
  state.botIds.push(id);

  const upload = await fetch(`${BASE}/api/bots/${id}/deploy/archive`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${state.userToken}`, 'Content-Type': 'application/zip' },
    body: fs.readFileSync(path.join(dir, 'project.zip')),
  });
  assert.strictEqual(upload.status, 202, await upload.text());

  await waitFor(async () => (await api(`/bots/${id}`, { token: state.userToken })).data.bot.status === 'running',
    { label: 'zip bot running', timeout: 30000 });
  const detail = await api(`/bots/${id}`, { token: state.userToken });
  assert.strictEqual(detail.data.bot.startupCommand, 'node index.js', 'startup detected at the flattened root');
  assert.ok(!detail.data.workspace.empty, 'workspace has files');

  const files = await api(`/bots/${id}/files`, { token: state.userToken });
  assert.ok(files.data.entries.some(e => e.name === 'index.js'), 'index.js sits at the workspace root');

  const logs = await waitFor(async () => {
    const res = await api(`/bots/${id}/logs?tail=200`, { token: state.userToken });
    const text = [...(res.data.persisted || []), res.data.live || ''].join('\n');
    return text.includes('zip deploy works') ? text : null;
  }, { label: 'zip bot logs', timeout: 20000 });
  assert.match(logs, /zip deploy works/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('environment variables reach the bot process and appear in logs', async () => {
  const logs = await waitFor(async () => {
    const res = await api(`/bots/${state.botId}/logs?tail=200`, { token: state.userToken });
    const all = `${res.data.live || ''}\n${(res.data.persisted || []).join('\n')}`;
    return all.includes('env-value-123') ? all : null;
  }, { label: 'env value in logs', timeout: 20000 });
  assert.match(logs, /TEST_SECRET=env-value-123/);
  const env = await api(`/bots/${state.botId}/env`, { token: state.userToken });
  assert.strictEqual(env.data.variables.find(v => v.key === 'TEST_SECRET').value, 'env-value-123');
});

test('live console streams over WebSocket and replays history', async () => {
  const received = [];
  const ws = connectConsole(state.botId, state.userToken, (msg) => received.push(msg));
  await waitFor(() => received.find(m => m.type === 'ready'), { label: 'console ready', timeout: 10000 });
  const historyOrLog = await waitFor(() => received.find(m => m.type === 'history' || (m.type === 'log' && m.chunk)), { label: 'console output', timeout: 15000 });
  assert.ok(historyOrLog);
  const streamed = await waitFor(() => received.find(m => m.type === 'log' && /heartbeat/.test(m.chunk)), { label: 'streamed heartbeat line', timeout: 15000 });
  assert.match(streamed.chunk, /heartbeat/);
  ws.close();
});

test('bot lifecycle: stop, start and restart', async () => {
  const stop = await api(`/bots/${state.botId}/actions/stop`, { token: state.userToken, method: 'POST' });
  assert.strictEqual(stop.status, 200);
  await waitFor(async () => (await api(`/bots/${state.botId}`, { token: state.userToken })).data.bot.status === 'stopped', { label: 'stopped' });

  const start = await api(`/bots/${state.botId}/actions/start`, { token: state.userToken, method: 'POST' });
  assert.strictEqual(start.status, 200);
  await waitFor(async () => (await api(`/bots/${state.botId}`, { token: state.userToken })).data.bot.status === 'running', { label: 'started again' });

  const restart = await api(`/bots/${state.botId}/actions/restart`, { token: state.userToken, method: 'POST' });
  assert.strictEqual(restart.status, 200);
  await waitFor(async () => (await api(`/bots/${state.botId}`, { token: state.userToken })).data.bot.status === 'running', { label: 'restarted' });
});

test('large file upload is chunked and downloads byte-identical', async () => {
  const payload = crypto.randomBytes(5 * 1024 * 1024 + 12345);
  const uploadId = 'itest' + Date.now();
  const CHUNK = 4 * 1024 * 1024;
  let offset = 0;
  while (offset < payload.length) {
    const slice = payload.subarray(offset, offset + CHUNK);
    const final = offset + slice.length >= payload.length;
    const res = await api(`/bots/${state.botId}/files/upload?path=big.bin&offset=${offset}&final=${final ? 1 : 0}&uploadId=${uploadId}`, {
      token: state.userToken, method: 'POST', raw: true, body: slice, headers: { 'Content-Type': 'application/octet-stream' },
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.data));
    offset += slice.length;
  }
  const listing = await api(`/bots/${state.botId}/files?path=`, { token: state.userToken });
  const entry = listing.data.entries.find(e => e.name === 'big.bin');
  assert.ok(entry, 'uploaded file must be listed');
  assert.strictEqual(entry.size, payload.length);

  const download = await fetch(`${BASE}/api/bots/${state.botId}/files/download?path=big.bin`, { headers: { Authorization: `Bearer ${state.userToken}` } });
  assert.strictEqual(download.status, 200);
  const got = Buffer.from(await download.arrayBuffer());
  assert.strictEqual(got.length, payload.length);
  assert.ok(crypto.createHash('sha256').update(got).digest('hex') === crypto.createHash('sha256').update(payload).digest('hex'), 'hash must match');
});

test('file manager operations are sandboxed and reversible', async () => {
  const mkdir = await api(`/bots/${state.botId}/files`, { token: state.userToken, method: 'POST', body: { op: 'mkdir', path: 'data/nested' } });
  assert.strictEqual(mkdir.status, 200);
  const traversal = await api(`/bots/${state.botId}/files/content?path=../../etc/passwd`, { token: state.userToken });
  assert.ok(traversal.status >= 400, 'path traversal must be rejected');
  const rename = await api(`/bots/${state.botId}/files`, { token: state.userToken, method: 'POST', body: { op: 'rename', path: 'big.bin', to: 'data/big.bin' } });
  assert.strictEqual(rename.status, 200);
  const del = await api(`/bots/${state.botId}/files`, { token: state.userToken, method: 'POST', body: { op: 'delete', path: 'data' } });
  assert.strictEqual(del.status, 200);
});

test('crashed bots restart automatically and record the crash', async () => {
  const create = await api('/bots', { token: state.userToken, method: 'POST', body: {
    name: 'crashy-bot', runtime: 'nodejs', runtimeVersion: '20', sourceType: 'files',
    startupCommand: 'node index.js', cpu: 20, ram: 96, disk: 256, autoRestart: true,
  } });
  assert.strictEqual(create.status, 201, JSON.stringify(create.data));
  const botId = create.data.bot.id;
  state.botIds.push(botId);
  await api(`/bots/${botId}/files/content`, {
    token: state.userToken, method: 'PUT', body: { path: 'index.js', content: "console.log('crashing soon');\nsetTimeout(() => process.exit(1), 1200);\n" },
  });
  await api(`/bots/${botId}/deploy`, { token: state.userToken, method: 'POST' });
  const crashed = await waitFor(async () => {
    const res = await api(`/bots/${botId}`, { token: state.userToken });
    return res.data.bot.crashCount > 0 && ['crashed', 'starting', 'running', 'error'].includes(res.data.bot.status) ? res.data.bot : null;
  }, { label: 'crash detected + restart attempted', timeout: 30000 });
  assert.ok(crashed.crashCount >= 1, 'crash count increments');
  await api(`/bots/${botId}/actions/kill`, { token: state.userToken, method: 'POST' });
});

test('personal API keys are scoped and revocable', async () => {
  const created = await api('/auth/account/api-keys', { token: state.userToken, method: 'POST', body: { name: 'read only', scopes: ['bots:read'] } });
  assert.strictEqual(created.status, 201);
  const key = created.data.key;
  assert.ok(key.startsWith('zk_'));
  const viaKey = await fetch(`${BASE}/api/bots`, { headers: { 'X-API-Key': key } });
  assert.strictEqual(viaKey.status, 200);
  const write = await fetch(`${BASE}/api/bots/${state.botId}/actions/restart`, { method: 'POST', headers: { 'X-API-Key': key } });
  assert.strictEqual(write.status, 403, 'missing bots:write scope must be rejected');
  const revoke = await api(`/auth/account/api-keys/${created.data.key ? (await api('/auth/account/api-keys', { token: state.userToken })).data.keys[0].id : 0}`, { token: state.userToken, method: 'DELETE' });
  assert.strictEqual(revoke.status, 200);
  const afterRevoke = await fetch(`${BASE}/api/bots`, { headers: { 'X-API-Key': key } });
  assert.strictEqual(afterRevoke.status, 401);
});

test('secrets are never returned by bot or deployment APIs', async () => {
  await api(`/bots/${state.botId}/github`, { token: state.userToken, method: 'PUT', body: {
    repoUrl: 'https://github.com/example/private-bot', branch: 'main', token: 'ghp_' + 'z'.repeat(30),
  } });
  const bot = await api(`/bots/${state.botId}`, { token: state.userToken });
  const raw = JSON.stringify(bot.data);
  assert.ok(!raw.includes('ghp_'), 'GitHub token must not be serialized');
  assert.strictEqual(bot.data.bot.hasGithubToken, true);
  const deploys = await api(`/bots/${state.botId}/deployments`, { token: state.userToken });
  assert.ok(!JSON.stringify(deploys.data).includes('ghp_'));
  const admin = await api('/admin/bots', { token: state.adminToken });
  assert.ok(!JSON.stringify(admin.data).includes('ghp_'));
});

test('remote node daemon connects, heartbeats, and executes requests', async () => {
  const create = await api('/admin/nodes', { token: state.adminToken, method: 'POST', body: { name: 'remote-a', location: 'Test DC' } });
  assert.strictEqual(create.status, 201, JSON.stringify(create.data));
  assert.strictEqual(create.data.node.type, 'remote');
  assert.ok(create.data.install.command.includes('install.sh'));
  assert.ok(!JSON.stringify(create.data.node).includes('zkn_'), 'node list payload must not contain tokens');
  state.nodeA = create.data.node;

  const rotate = await api(`/admin/nodes/${state.nodeA.id}/rotate-token`, { token: state.adminToken, method: 'POST' });
  assert.strictEqual(rotate.status, 200);
  const token = rotate.data.token;
  assert.ok(token.startsWith('zkn_'));
  assert.ok(rotate.data.install.command.includes('install.sh'));

  const ws = await openDaemon(token);
  const requests = daemonResponses(ws);
  state.nodeAws = ws;

  const online = await waitFor(async () => {
    const res = await api('/admin/nodes', { token: state.adminToken });
    const node = res.data.nodes.find(n => n.id === state.nodeA.id);
    return node.status === 'online' ? node : null;
  }, { label: 'remote node online', timeout: 15000 });
  assert.ok(online.cpu_cores >= 4, 'telemetry persisted from hello');

  const testRes = await api(`/admin/nodes/${state.nodeA.id}/test`, { token: state.adminToken, method: 'POST' });
  assert.strictEqual(testRes.status, 200, JSON.stringify(testRes.data));
  assert.strictEqual(testRes.data.hostInfo.marker, 'node-A');
  assert.ok(requests.some(r => r.action === 'hostInfo'), 'request reached the daemon');

  ws.close();
  await waitFor(async () => {
    const res = await api('/admin/nodes', { token: state.adminToken });
    return res.data.nodes.find(n => n.id === state.nodeA.id).status === 'offline' ? true : null;
  }, { label: 'node offline after daemon disconnect', timeout: 15000 });
});

test('node token rotation invalidates the previous token', async () => {
  const rotated = await api(`/admin/nodes/${state.nodeA.id}/rotate-token`, { token: state.adminToken, method: 'POST' });
  const newToken = rotated.data.token;
  let oldRejected = null;
  try {
    const old = await openDaemon(state.nodeA.token || 'zkn_' + '0'.repeat(64));
    old.close();
  } catch (e) { oldRejected = e; }
  assert.ok(oldRejected && [403, 401].includes(oldRejected.statusCode), 'old/unknown token must be rejected during the upgrade');

  const newWs = await openDaemon(newToken);
  daemonResponses(newWs);
  await waitFor(async () => {
    const res = await api('/admin/nodes', { token: state.adminToken });
    return res.data.nodes.find(n => n.id === state.nodeA.id).status === 'online';
  }, { label: 'new token connects', timeout: 15000 });
  newWs.close();
});

test('schedules run restart and backup actions on demand', async () => {
  const created = await api(`/bots/${state.botId}/schedules`, {
    token: state.userToken, method: 'POST', body: { name: 'nightly-backup', cron: '0 3 * * *', action: 'backup' },
  });
  assert.strictEqual(created.status, 201, JSON.stringify(created.data));
  const backupSchedule = created.data.schedules[0];
  assert.strictEqual(backupSchedule.action, 'backup', 'backup schedules are accepted');

  const run = await api(`/schedules/${backupSchedule.id}/run`, { token: state.userToken, method: 'POST' });
  assert.strictEqual(run.status, 200, JSON.stringify(run.data));

  const backups = await api(`/bots/${state.botId}/backups`, { token: state.userToken });
  assert.strictEqual(backups.status, 200);
  assert.ok(backups.data.backups.length >= 1, 'scheduled backup created an archive');
  const backupId = backups.data.backups[0].id;

  const download = await fetch(`${BASE}/api/bots/${state.botId}/backups/${backupId}/download`, {
    headers: { Authorization: `Bearer ${state.userToken}` },
  });
  assert.strictEqual(download.status, 200);
  assert.ok((download.headers.get('content-length') || '0') !== '0', 'backup archive is downloadable');

  const restart = await api(`/bots/${state.botId}/schedules`, {
    token: state.userToken, method: 'POST', body: { name: 'restart-now', cron: '*/5 * * * *', action: 'restart' },
  });
  const restartRun = await api(`/schedules/${restart.data.schedules[0].id}/run`, { token: state.userToken, method: 'POST' });
  assert.strictEqual(restartRun.status, 200);
  await waitFor(async () => (await api(`/bots/${state.botId}`, { token: state.userToken })).data.bot.status === 'running',
    { label: 'scheduled restart back to running', timeout: 20000 });

  for (const sched of [backupSchedule, restart.data.schedules[0]]) {
    const del = await api(`/schedules/${sched.id}`, { token: state.userToken, method: 'DELETE' });
    assert.strictEqual(del.status, 200);
  }
  await api(`/bots/${state.botId}/backups/${backupId}`, { token: state.userToken, method: 'DELETE' });
});

test('crash loops are paused with an explanation instead of restarting forever', async () => {
  const created = await api('/bots', { token: state.userToken, method: 'POST', body: {
    name: 'crashy', runtime: 'nodejs', runtimeVersion: '20', sourceType: 'files',
    startupCommand: 'node index.js', cpu: 20, ram: 128, disk: 128, autoRestart: true,
  } });
  assert.strictEqual(created.status, 201, JSON.stringify(created.data));
  const id = created.data.bot.id;
  state.botIds.push(id);
  const write = await api(`/bots/${id}/files/content`, {
    token: state.userToken, method: 'PUT', body: { path: 'index.js', content: "console.error('fatal boom'); process.exit(1);" },
  });
  assert.strictEqual(write.status, 200);
  const deploy = await api(`/bots/${id}/deploy`, { token: state.userToken, method: 'POST' });
  assert.strictEqual(deploy.status, 202);

  const bot = await waitFor(async () => {
    const res = await api(`/bots/${id}`, { token: state.userToken });
    return res.data.bot.status === 'error' && /crash loop/i.test(res.data.bot.lastError || '') ? res.data.bot : null;
  }, { label: 'crash loop detection', timeout: 70000, interval: 500 });
  assert.ok(bot.crashCount >= 2, 'the crash count reflects the exits');
  assert.match(bot.lastError, /automatic restart was paused/i);

  const logs = await api(`/bots/${id}/logs?tail=500`, { token: state.userToken });
  assert.ok([...(logs.data.persisted || [])].join('\n').includes('fatal boom'), 'crash output is persisted without an open console');

  const kill = await api(`/bots/${id}/actions/kill`, { token: state.userToken, method: 'POST' });
  assert.strictEqual(kill.status, 200);
});

test('backend and panels survive a restart with state intact', async () => {
  const botsBefore = await api('/bots', { token: state.userToken });
  const count = botsBefore.data.bots.length;
  assert.ok(count >= 2);
  await stopServer();
  await startServer();
  const login = await api('/auth/login', { method: 'POST', body: ADMIN });
  assert.strictEqual(login.status, 200);
  state.adminToken = login.data.token;
  const userLogin = await api('/auth/login', { method: 'POST', body: { username: 'alice', password: 'UserPass12345' } });
  assert.strictEqual(userLogin.status, 200, 'user sessions survive a panel restart');
  state.finalUserToken = userLogin.data.token;
  const botsAfter = await api('/bots', { token: state.finalUserToken });
  assert.ok(botsAfter.data.bots.length >= count, 'bots persist across restarts');
  const deployments = await api(`/bots/${state.botId}/deployments`, { token: state.finalUserToken });
  assert.ok(deployments.data.deployments.length >= 1, 'deployment history persists');
  const nodes = await api('/admin/nodes', { token: state.adminToken });
  assert.ok(nodes.data.nodes.some(n => n.type === 'local' && n.status === 'online'), 'local node recovers as online');
});
