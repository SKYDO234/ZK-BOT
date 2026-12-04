'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { hashPassword, verifyPassword, signJwt, verifyJwt, generateToken, hashToken } = require('../server/auth');
const { parseCron, cronMatches, BotService, RUNTIMES } = require('../server/bots');
const { safeJoin, redact, imageFor, NodeAgent, ProcessAgent } = require('../daemon/agent');
const { passwordProblem } = require('../server/routes/auth');
const { openDatabase, ensureLocalNode, one, setSetting, getSetting } = require('../server/db');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('password hashing is salted and verifiable', () => {
  const a = hashPassword('CorrectHorse9');
  const b = hashPassword('CorrectHorse9');
  assert.notStrictEqual(a, b, 'hashes must use unique salts');
  assert.ok(verifyPassword('CorrectHorse9', a));
  assert.ok(!verifyPassword('wrong', a));
  assert.ok(!verifyPassword('CorrectHorse9', 'garbage'));
});

test('password policy rejects weak values', () => {
  assert.match(passwordProblem('short'), /at least 10/);
  assert.match(passwordProblem('onlylettershere'), /letters and numbers/);
  assert.match(passwordProblem('password12345'), /too common/);
  assert.strictEqual(passwordProblem('StrongPass123'), null);
});

test('JWT signing, verification and expiry', () => {
  const secret = 'test-secret';
  const token = signJwt({ sub: 7, role: 'user' }, secret, 60);
  const payload = verifyJwt(token, secret);
  assert.strictEqual(payload.sub, 7);
  assert.strictEqual(verifyJwt(token, 'other-secret'), null);
  const [h, b, s] = token.split('.');
  assert.strictEqual(verifyJwt(`${h}.${b}.${s.slice(0, -2)}AA`, secret), null, 'tampered signature rejected');
  const expired = signJwt({ sub: 1 }, secret, -10);
  assert.strictEqual(verifyJwt(expired, secret), null, 'expired token rejected');
});

test('tokens are prefixed, unique and hashed deterministically', () => {
  const nodeToken = generateToken('zkn_');
  assert.ok(nodeToken.startsWith('zkn_'));
  assert.strictEqual(nodeToken.length, 4 + 64);
  assert.notStrictEqual(nodeToken, generateToken('zkn_'));
  assert.strictEqual(hashToken(nodeToken), hashToken(nodeToken));
  assert.strictEqual(hashToken(nodeToken).length, 64);
});

test('cron parsing accepts valid expressions and rejects invalid ones', () => {
  assert.ok(parseCron('*/5 * * * *'));
  assert.ok(parseCron('0 4 * * *'));
  assert.ok(parseCron('0,30 1-5 * * 0'));
  assert.strictEqual(parseCron('* * *'), null);
  assert.strictEqual(parseCron('61 * * * *'), null);
  assert.strictEqual(parseCron('nope * * * *'), null);
  const fields = parseCron('0 4 * * *');
  assert.ok(cronMatches(fields, new Date('2026-01-01T04:00:00')));
  assert.ok(!cronMatches(fields, new Date('2026-01-01T05:00:00')));
});

test('workspace path resolution blocks traversal', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zkpath-'));
  assert.strictEqual(safeJoin(root, 'index.js'), path.join(root, 'index.js'));
  assert.strictEqual(safeJoin(root, 'nested/dir/file.txt'), path.join(root, 'nested/dir/file.txt'));
  assert.throws(() => safeJoin(root, '../escape.txt'), /escapes/);
  assert.throws(() => safeJoin(root, '/etc/passwd'), /Absolute paths/);
  assert.throws(() => safeJoin(root, 'a/../../escape.txt'), /escapes/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('secrets are redacted from logs and deployment output', () => {
  const gh = 'ghp_' + 'a'.repeat(30);
  const node = 'zkn_' + 'b'.repeat(64);
  const text = `token=${gh} and ${node} Authorization: Bearer abcdefghijkl`;
  const out = redact(text);
  assert.ok(!out.includes(gh));
  assert.ok(!out.includes(node));
  assert.ok(!out.includes('abcdefghijkl'));
});

test('runtime images map to published tags', () => {
  assert.strictEqual(imageFor('nodejs', '20'), 'node:20-alpine');
  assert.strictEqual(imageFor('python', '3.11'), 'python:3.11-slim');
  assert.strictEqual(imageFor('nodejs', 'unknown'), 'node:20-alpine');
  assert.deepStrictEqual(RUNTIMES.nodejs.versions, ['18', '20', '22']);
});

test('database migrations and local node are idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkdb-'));
  const dbPath = path.join(dir, 'test.db');
  const db = openDatabase(dbPath);
  const node = ensureLocalNode(db);
  assert.ok(node.id);
  assert.strictEqual(ensureLocalNode(db).id, node.id, 'local node is not duplicated');
  const again = openDatabase(dbPath);
  assert.strictEqual(again.prepare("SELECT COUNT(*) c FROM nodes WHERE type='local'").get().c, 1);
  setSetting(db, 'k', 'v');
  assert.strictEqual(getSetting(db, 'k'), 'v');
  assert.ok(one(db, "SELECT name FROM sqlite_master WHERE type='table' AND name='bots'"));
  db.close(); again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('crash policy respects auto-restart setting', () => {
  assert.strictEqual(BotService.crashShouldRestart({ auto_restart: 1 }), true);
  assert.strictEqual(BotService.crashShouldRestart({ auto_restart: 0 }), false);
  assert.strictEqual(BotService.crashShouldRestart({ auto_restart: true }), true);
});


test('workspace validation blocks empty and mismatched startups', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkws-'));
  const agent = new NodeAgent({ dataDir: dir, log: () => {} });
  const bot = { id: 7, runtime: 'nodejs', startup_command: '' };
  fs.mkdirSync(agent.workdir(7), { recursive: true });

  assert.throws(() => agent.validateWorkspace(bot), /workspace is empty/i);

  fs.writeFileSync(path.join(agent.workdir(7), 'index.js'), 'console.log(1);');
  assert.strictEqual(agent.validateWorkspace(bot).startup, 'node index.js');

  assert.throws(
    () => agent.validateWorkspace({ ...bot, startup_command: 'node missing.js' }),
    /points to "missing.js"/i
  );

  assert.throws(
    () => agent.validateWorkspace({ ...bot, startup_command: 'npm start' }),
    /no package.json/i
  );

  fs.rmSync(dir, { recursive: true, force: true });
});

test('process fallback keeps bot output across a panel restart', { skip: process.platform !== 'linux' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkproc-'));
  const bot = { id: 11, runtime: 'nodejs', startup_command: 'node index.js' };
  fs.mkdirSync(path.join(dir, String(bot.id)), { recursive: true });
  fs.writeFileSync(path.join(dir, String(bot.id), 'index.js'),
    "console.log('adopt me');setInterval(()=>console.log('adopted tick'),150);");
  const agent = new ProcessAgent({ dataDir: dir, log: () => {} });
  agent.spawnBot(bot);
  await new Promise(r => setTimeout(r, 600));
  assert.match((await agent.logs({ botId: bot.id, tail: 50 })).logs, /adopt me/);

  const restarted = new ProcessAgent({ dataDir: dir, log: () => {} });
  const info = await restarted.inspect(bot.id);
  assert.ok(info && info.running, 'running process is re-adopted after a panel restart');
  assert.match((await restarted.logs({ botId: bot.id, tail: 50 })).logs, /adopt me/);

  const chunks = [];
  const stop = restarted.streamLogs({ botId: bot.id, onChunk: t => chunks.push(t) });
  await new Promise(r => setTimeout(r, 700));
  stop();
  assert.match(chunks.join(''), /adopted tick/, 'live stream follows the adopted process log file');
  await restarted.kill({ botId: bot.id });
  fs.rmSync(dir, { recursive: true, force: true });
});
