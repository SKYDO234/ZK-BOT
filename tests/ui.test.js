'use strict';
/**
 * Renders the real SPA against a real panel inside jsdom and walks the primary
 * pages. This catches template/runtime errors that server tests cannot see:
 * a broken view, a missing DOM node, a rejected promise while rendering.
 *
 * Requires the dev dependencies (jsdom, esbuild). Skipped automatically when
 * they are not installed (production installs use --omit=dev).
 */
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

let JSDOM; let VirtualConsole; let esbuild; let WebSocket;
try {
  ({ JSDOM, VirtualConsole } = require('jsdom'));
  esbuild = require('esbuild');
  WebSocket = require('ws');
} catch (_) { /* handled by skip */ }

const ROOT = path.resolve(__dirname, '..');
const PORT = 4110 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'zkui-'));
const ADMIN = { username: 'admin', password: 'UiTestPass123' };

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function env() {
  return {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    DATABASE_PATH: path.join(TMP, 'ui.db'),
    DATA_DIR: path.join(TMP, 'bots'),
    JWT_SECRET: 'ui-test-secret-value',
    ADMIN_USERNAME: ADMIN.username,
    ADMIN_PASSWORD: ADMIN.password,
    RUNTIME_MODE: 'process',
    LOG_LEVEL: 'error',
    NODE_ENV: 'test',
  };
}

let panel = null;
let windowRef = null;
const openSockets = new Set();

async function api(pathname, { token, method = 'GET', body } = {}) {
  const opts = { method, headers: {} };
  if (token) opts.headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const res = await fetch(`${BASE}/api${pathname}`, opts);
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json().catch(() => ({})) : await res.text();
  return { status: res.status, data };
}

async function startPanel() {
  panel = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
  panel.stderr.on('data', () => {});
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok && (await res.json()).status === 'ok') return;
    } catch (_) {}
    await sleep(200);
  }
  throw new Error('panel did not start');
}

async function stopPanel() {
  if (!panel || panel.exitCode !== null) return;
  const child = panel;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} resolve(); }, 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGTERM');
  });
}

function buildBundle() {
  return esbuild.buildSync({
    entryPoints: [path.join(ROOT, 'web/js/app.js')],
    bundle: true,
    format: 'iife',
    write: false,
    target: 'es2020',
  }).outputFiles[0].text;
}

async function waitForText(window, selector, needle, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const el = window.document.querySelector(selector);
    if (el && el.textContent.includes(needle)) return el.textContent;
    await sleep(80);
  }
  return null;
}

const hasDeps = Boolean(JSDOM && esbuild && WebSocket);

test('the SPA renders every primary page without runtime errors', { skip: hasDeps ? false : 'dev dependencies (jsdom, esbuild) are not installed' }, async () => {
  await startPanel();
  const login = await api('/auth/login', { method: 'POST', body: ADMIN });
  assert.strictEqual(login.status, 200, JSON.stringify(login.data));
  const token = login.data.token;
  const changed = await api('/auth/change-password', { token, method: 'POST', body: {
    currentPassword: ADMIN.password, newPassword: 'SuperSecretUi9',
  } });
  assert.strictEqual(changed.status, 200, JSON.stringify(changed.data));
  const created = await api('/bots', { token, method: 'POST', body: {
    name: 'ui-check', runtime: 'nodejs', runtimeVersion: '20', sourceType: 'files',
    startupCommand: 'node index.js', cpu: 20, ram: 128, disk: 128,
  } });
  assert.strictEqual(created.status, 201, JSON.stringify(created.data));
  const botId = created.data.bot.id;

  const html = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8')
    .replace('<script type="module" src="/js/app.js"></script>', '');
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => errors.push(`jsdom: ${e && e.message}`));
  virtualConsole.on('error', (...args) => errors.push(`console.error: ${args.join(' ')}`));
  const dom = new JSDOM(html, { url: `${BASE}/`, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole });
  const win = dom.window;
  win.fetch = (input, init) => fetch(new URL(typeof input === 'string' ? input : input.url, BASE), init);
  win.WebSocket = function StubSocket(url, protocols) {
    const socket = new WebSocket(url, protocols);
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
    return socket;
  };
  windowRef = win;
  win.addEventListener('error', (e) => errors.push(`window: ${e.message || e.error}`));
  win.addEventListener('unhandledrejection', (e) => errors.push(`rejection: ${(e.reason && e.reason.message) || e.reason}`));
  win.localStorage.setItem('zk.token', token);
  win.localStorage.setItem('zk.user', JSON.stringify(login.data.user));

  win.eval(buildBundle());

  const click = (el) => el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));

  assert.ok(await waitForText(win, '.sidebar', 'ZK BOT CLOUD'), 'shell renders');
  assert.ok(await waitForText(win, '#content', 'Welcome back'), 'dashboard renders');
  assert.strictEqual(win.document.getElementById('root').hidden, false);

  click(win.document.querySelector('a[data-nav="bots"]'));
  assert.ok(await waitForText(win, '#content', 'ui-check'), 'bot list shows the bot');
  const row = win.document.querySelector(`[data-open="${botId}"]`);
  assert.ok(row, 'bot row has an open action');
  click(row);

  assert.ok(await waitForText(win, '#content', 'workspace is empty'), 'empty workspace warning is shown');
  assert.ok(await waitForText(win, '#content', 'ui-check'), 'bot overview renders');

  const tabs = ['console', 'files', 'env', 'deployments', 'schedules', 'logs', 'backups', 'settings'];
  for (const tab of tabs) {
    const link = win.document.querySelector(`a[href="/bots/${botId}/${tab}"]`);
    assert.ok(link, `${tab} tab exists`);
    click(link);
    await sleep(450);
    const text = win.document.querySelector('#content').textContent.trim();
    assert.ok(text.length > 20, `${tab} tab rendered content`);
    if (tab === 'console') {
      assert.ok(await waitForText(win, '#console-body', 'No output yet'), 'console shows an explanatory empty state');
      const pill = win.document.querySelector('#console-live');
      assert.ok(pill && /idle|connecting/.test(pill.textContent), `console pill reports idle, saw "${pill && pill.textContent}"`);
    }
  }

  for (const nav of ['admin', 'admin-users', 'admin-bots', 'admin-nodes', 'admin-deployments', 'admin-resources', 'admin-runtimes', 'admin-logs', 'admin-backups', 'admin-keys', 'admin-announcements', 'admin-security', 'admin-settings']) {
    const link = win.document.querySelector(`a[data-nav="${nav}"]`);
    assert.ok(link, `${nav} navigation entry exists`);
    click(link);
    await sleep(350);
    const text = win.document.querySelector('#content').textContent.trim();
    assert.ok(text.length > 20, `${nav} rendered content`);
  }

  // Live console against a real running bot: start from the console tab and
  // make sure status refreshes do not tear the terminal down.
  click(win.document.querySelector('a[data-nav="bots"]'));
  assert.ok(await waitForText(win, '#content', 'ui-check'), 'back on the bot list');
  click(win.document.querySelector(`[data-open="${botId}"]`));
  assert.ok(await waitForText(win, '#content', 'Configuration'), 'bot overview reopened');
  click(win.document.querySelector(`a[href="/bots/${botId}/console"]`));
  assert.ok(await waitForText(win, '#console-body', 'No output yet'), 'console reopened before deploy');
  const write = await api(`/bots/${botId}/files/content`, { token, method: 'PUT', body: {
    path: 'index.js', content: "console.log('ui-bot ready');setInterval(()=>console.log('ui tick'),2000);",
  } });
  assert.strictEqual(write.status, 200, JSON.stringify(write.data));
  const deploy = await api(`/bots/${botId}/deploy`, { token, method: 'POST' });
  assert.strictEqual(deploy.status, 202, JSON.stringify(deploy.data));
  assert.ok(await waitForText(win, '#console-body', 'ui-bot ready', 20000), 'live output reaches the terminal');
  const live = await waitForText(win, '#console-live', 'live', 15000);
  assert.ok(live, 'console reports a live stream');

  assert.deepStrictEqual(errors, [], `no runtime errors while rendering:\n${errors.join('\n')}`);
  await api(`/bots/${botId}/actions/kill`, { token, method: 'POST' }).catch(() => {});
  try { win.close(); } catch (_) {}
});

test.after(async () => {
  for (const socket of openSockets) { try { socket.terminate(); } catch (_) {} }
  openSockets.clear();
  try { windowRef && windowRef.close(); } catch (_) {}
  await stopPanel();
  fs.rmSync(TMP, { recursive: true, force: true });
});
