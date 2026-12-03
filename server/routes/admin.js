'use strict';
/** Administrator API. Every route is admin-only and audited. */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const { one, q, run, getSetting, setSetting } = require('../db');
const { hashPassword } = require('../auth');
const { publicUser, passwordProblem } = require('./auth');
const { RUNTIMES } = require('../bots');
const { imageFor } = require('../runtime');

module.exports = function adminRoutes({ db, mw, bots, nodes, notifier, gateway }) {
  const r = express.Router();
  const { requireAuth, requireAdmin, asyncHandler, str, int, record, writeLimiter } = mw;
  r.use(requireAuth, mw.passwordGuard, requireAdmin);

  function panelUrlFor(req) {
    if (config.panelUrl) return config.panelUrl;
    const proto = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    return `${String(proto).split(',')[0]}://${String(host).split(',')[0]}`;
  }

  /* ------------------------------------------------------ dashboard --- */
  r.get('/dashboard', asyncHandler(async (req, res) => {
    const counts = {
      users: one(db, 'SELECT COUNT(*) c FROM users').c,
      activeUsers: one(db, "SELECT COUNT(*) c FROM users WHERE status='active'").c,
      bots: one(db, 'SELECT COUNT(*) c FROM bots').c,
      runningBots: one(db, "SELECT COUNT(*) c FROM bots WHERE status='running'").c,
      nodes: one(db, 'SELECT COUNT(*) c FROM nodes').c,
      deployments24h: one(db, "SELECT COUNT(*) c FROM deployments WHERE created_at > datetime('now','-1 day')").c,
      failedDeployments24h: one(db, "SELECT COUNT(*) c FROM deployments WHERE status='failed' AND created_at > datetime('now','-1 day')").c,
      backups: one(db, 'SELECT COUNT(*) c FROM backups').c,
      apiKeys: one(db, 'SELECT COUNT(*) c FROM api_keys WHERE revoked=0').c,
    };
    const nodesList = nodes.list();
    const online = nodesList.filter(n => n.status === 'online').length;
    const totals = one(db, `SELECT COALESCE(SUM(cpu_limit),0) cpu, COALESCE(SUM(ram_limit),0) ram, COALESCE(SUM(disk_limit),0) disk,
      COUNT(*) bots FROM bots`);
    const series = q(db, `SELECT strftime('%Y-%m-%d %H:00', created_at) bucket, COUNT(*) bots,
      ROUND(AVG(cpu),1) cpu, ROUND(AVG(ram)/1048576,1) ram
      FROM bot_stats WHERE created_at > datetime('now','-24 hours') GROUP BY bucket ORDER BY bucket ASC LIMIT 48`);
    const deploysSeries = q(db, `SELECT strftime('%Y-%m-%d', created_at) day, status, COUNT(*) c FROM deployments
      WHERE created_at > datetime('now','-7 days') GROUP BY day, status ORDER BY day ASC`);
    const topUsers = q(db, `SELECT u.id, u.username, COUNT(b.id) bots FROM users u LEFT JOIN bots b ON b.user_id=u.id
      GROUP BY u.id ORDER BY bots DESC LIMIT 6`);
    res.json({
      counts, nodesOnline: online, nodesTotal: nodesList.length,
      allocated: totals, series, deploysSeries, topUsers,
      nodes: nodesList,
      audit: q(db, `SELECT a.id, a.action, a.target, a.ip, a.created_at, u.username FROM audit_log a
        LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 12`),
      maintenance: getSetting(db, 'maintenance_mode', '0') === '1',
      runtimes: RUNTIMES,
      docker: nodes.dockerReady ? { ready: true, version: nodes.agent.dockerVersion } : { ready: false, error: nodes.dockerError },
      daemons: gateway.connectionCount(),
      system: { uptime: Math.round(process.uptime()), memory: process.memoryUsage().rss, node: process.version, platform: process.platform },
    });
  }));

  /* ---------------------------------------------------------- users --- */
  r.get('/users', asyncHandler(async (req, res) => {
    const search = String(req.query.search || '').trim();
    const rows = search
      ? q(db, `SELECT * FROM users WHERE username LIKE ? OR email LIKE ? ORDER BY id DESC`, [`%${search}%`, `%${search}%`])
      : q(db, 'SELECT * FROM users ORDER BY id DESC');
    const botCounts = {};
    for (const row of q(db, 'SELECT user_id, COUNT(*) c FROM bots GROUP BY user_id')) botCounts[row.user_id] = row.c;
    res.json({ users: rows.map(u => ({ ...publicUser(u), botCount: botCounts[u.id] || 0, lastActive: u.updated_at })) });
  }));

  r.post('/users', writeLimiter, asyncHandler(async (req, res) => {
    const username = str(req.body.username, { min: 3, max: 40, required: true, name: 'Username' });
    if (!/^[a-zA-Z0-9_.-]+$/.test(username)) return res.status(400).json({ error: 'Username may only contain letters, numbers, dots, dashes and underscores' });
    if (one(db, 'SELECT id FROM users WHERE username=? COLLATE NOCASE', [username])) return res.status(409).json({ error: 'Username already exists' });
    const supplied = req.body.password ? String(req.body.password) : null;
    const password = supplied || crypto.randomBytes(12).toString('base64url') + 'a1';
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ error: problem });
    const role = req.body.role === 'admin' ? 'admin' : 'user';
    run(db, `INSERT INTO users(username,email,password_hash,role,must_change_password,cpu_limit,ram_limit,disk_limit,max_bots)
      VALUES(?,?,?,?,?,?,?,?,?)`,
    [username, req.body.email || null, hashPassword(password), role, supplied ? 0 : 1,
      int(req.body.cpu, { fallback: 200 }), int(req.body.ram, { fallback: 1024 }),
      int(req.body.disk, { fallback: 2048 }), int(req.body.maxBots, { fallback: 5 })]);
    const user = one(db, 'SELECT * FROM users WHERE username=?', [username]);
    record(req, 'admin.user_created', `user:${user.id}`, { username, role });
    res.status(201).json({ user: publicUser(user), generatedPassword: supplied ? null : password, warning: supplied ? null : 'Copy this password now — it will not be shown again.' });
  }));

  r.patch('/users/:id', asyncHandler(async (req, res) => {
    const user = one(db, 'SELECT * FROM users WHERE id=?', [req.params.id]);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const fields = []; const params = [];
    for (const [bodyKey, column, cast] of [['email', 'email', String], ['status', 'status', String], ['role', 'role', String],
      ['cpu', 'cpu_limit', Number], ['ram', 'ram_limit', Number], ['disk', 'disk_limit', Number], ['maxBots', 'max_bots', Number]]) {
      if (req.body[bodyKey] !== undefined) { fields.push(`${column}=?`); params.push(cast(req.body[bodyKey])); }
    }
    if (req.body.status && !['active', 'suspended'].includes(req.body.status)) return res.status(400).json({ error: 'Invalid status' });
    if (req.body.role && !['user', 'admin'].includes(req.body.role)) return res.status(400).json({ error: 'Invalid role' });
    if (user.id === req.user.id && req.body.role === 'user') return res.status(400).json({ error: 'You cannot demote your own account' });
    if (!fields.length) return res.json({ user: publicUser(user) });
    params.push(user.id);
    run(db, `UPDATE users SET ${fields.join(',')}, updated_at=datetime('now') WHERE id=?`, params);
    record(req, 'admin.user_updated', `user:${user.id}`, req.body);
    res.json({ user: publicUser(one(db, 'SELECT * FROM users WHERE id=?', [user.id])) });
  }));

  r.post('/users/:id/reset-password', asyncHandler(async (req, res) => {
    const user = one(db, 'SELECT * FROM users WHERE id=?', [req.params.id]);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const password = req.body.password ? String(req.body.password) : crypto.randomBytes(12).toString('base64url') + 'a1';
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ error: problem });
    run(db, "UPDATE users SET password_hash=?, must_change_password=1, updated_at=datetime('now') WHERE id=?", [hashPassword(password), user.id]);
    record(req, 'admin.password_reset', `user:${user.id}`, { username: user.username });
    res.json({ ok: true, password: req.body.password ? null : password, generated: !req.body.password });
  }));

  r.delete('/users/:id', asyncHandler(async (req, res) => {
    const user = one(db, 'SELECT * FROM users WHERE id=?', [req.params.id]);
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own account' });
    if (user.role === 'admin' && one(db, "SELECT COUNT(*) c FROM users WHERE role='admin'").c <= 1) {
      return res.status(400).json({ error: 'The last administrator account cannot be deleted' });
    }
    for (const bot of q(db, 'SELECT * FROM bots WHERE user_id=?', [user.id])) await bots.remove(bot);
    run(db, 'DELETE FROM users WHERE id=?', [user.id]);
    record(req, 'admin.user_deleted', `user:${user.id}`, { username: user.username });
    res.json({ ok: true });
  }));

  /* ----------------------------------------------------------- bots --- */
  r.get('/bots', asyncHandler(async (req, res) => {
    const rows = q(db, `SELECT b.*, u.username, n.name node_name FROM bots b
      LEFT JOIN users u ON u.id=b.user_id LEFT JOIN nodes n ON n.id=b.node_id ORDER BY b.id DESC`);
    res.json({ bots: rows.map(b => ({ ...bots.serialize(b), owner: b.username, nodeName: b.node_name })) });
  }));

  r.post('/bots/:id/actions/:action', asyncHandler(async (req, res) => {
    const bot = bots.get(Number(req.params.id));
    if (!bot) return res.status(404).json({ error: 'Bot not found' });
    const action = req.params.action;
    if (action === 'start') await bots.start(bot);
    else if (action === 'stop') await bots.stop(bot);
    else if (action === 'restart') await bots.restart(bot);
    else if (action === 'kill') await bots.kill(bot);
    else return res.status(400).json({ error: 'Unknown action' });
    record(req, `admin.bot_${action}`, `bot:${bot.id}`, { name: bot.name, owner: bot.user_id });
    res.json({ ok: true, bot: bots.serialize(bots.get(bot.id)) });
  }));

  r.delete('/bots/:id', asyncHandler(async (req, res) => {
    const bot = bots.get(Number(req.params.id));
    if (!bot) return res.status(404).json({ error: 'Bot not found' });
    await bots.remove(bot);
    record(req, 'admin.bot_deleted', `bot:${bot.id}`, { name: bot.name, owner: bot.user_id });
    res.json({ ok: true });
  }));

  /* ---------------------------------------------------------- nodes --- */
  r.get('/nodes', asyncHandler(async (req, res) => {
    res.json({ nodes: nodes.list(), localNodeId: nodes.localNodeId, daemons: gateway.connectionCount() });
  }));

  r.post('/nodes', asyncHandler(async (req, res) => {
    const name = str(req.body.name, { required: true, max: 60, name: 'Node name' });
    const { node } = nodes.createRemote({ name, location: req.body.location || null });
    const install = nodes.installInfo(node, panelUrlFor(req));
    record(req, 'admin.node_created', `node:${node.id}`, { name });
    res.status(201).json({ node, install });
  }));

  r.patch('/nodes/:id', asyncHandler(async (req, res) => {
    const node = nodes.update(Number(req.params.id), req.body || {});
    record(req, 'admin.node_updated', `node:${node.id}`, req.body);
    res.json({ node });
  }));

  r.delete('/nodes/:id', asyncHandler(async (req, res) => {
    nodes.remove(Number(req.params.id));
    record(req, 'admin.node_deleted', `node:${req.params.id}`);
    res.json({ ok: true });
  }));

  r.post('/nodes/:id/rotate-token', asyncHandler(async (req, res) => {
    const nodeId = Number(req.params.id);
    const node = nodes.get(nodeId);
    if (!node) return res.status(404).json({ error: 'Node not found' });
    const { token } = nodes.rotateToken(nodeId);
    const install = nodes.installInfo(nodes.serialize(node), panelUrlFor(req));
    record(req, 'admin.node_token_rotated', `node:${nodeId}`, { name: node.name });
    res.json({ token, install, warning: 'The previous token is invalid immediately. Copy the new install command now — it is shown only once.' });
  }));

  r.get('/nodes/:id/install', asyncHandler(async (req, res) => {
    const nodeId = Number(req.params.id);
    const node = nodes.get(nodeId);
    if (!node) return res.status(404).json({ error: 'Node not found' });
    if (node.type === 'local') return res.status(400).json({ error: 'The local node is installed with the panel' });
    if (!nodes.takeToken(nodeId)) {
      return res.status(410).json({
        error: 'The node token is only shown once at creation or rotation. Rotate the token to generate a fresh install command.',
        canRotate: true,
      });
    }
    res.json({ install: nodes.installInfo(nodes.serialize(node), panelUrlFor(req)) });
  }));

  r.post('/nodes/:id/reconnect', asyncHandler(async (req, res) => {
    const nodeId = Number(req.params.id);
    const node = nodes.get(nodeId);
    if (!node) return res.status(404).json({ error: 'Node not found' });
    gateway.disconnect(nodeId, 'Reconnect requested by administrator', true);
    record(req, 'admin.node_reconnect', `node:${nodeId}`);
    res.json({ ok: true, message: 'Connection dropped. The daemon reconnects automatically with exponential backoff.' });
  }));

  r.post('/nodes/:id/test', asyncHandler(async (req, res) => {
    const nodeId = Number(req.params.id);
    try {
      const info = await nodes.call(nodeId, 'hostInfo', {}, { timeout: 15000 });
      res.json({ ok: true, hostInfo: info });
    } catch (e) { res.status(502).json({ error: e.message }); }
  }));

  r.get('/nodes/:id/bots', asyncHandler(async (req, res) => {
    const rows = q(db, 'SELECT * FROM bots WHERE node_id=?', [Number(req.params.id)]);
    res.json({ bots: rows.map(b => bots.serialize(b)) });
  }));

  /* ---------------------------------------------------- deployments -- */
  r.get('/deployments', asyncHandler(async (req, res) => {
    const limit = Math.min(200, Math.max(1, int(req.query.limit, { fallback: 100 })));
    const status = String(req.query.status || '');
    const rows = status
      ? q(db, `SELECT d.id,d.bot_id,b.name bot_name,u.username,d.status,d.source,d.branch,d.commit_sha,d.error,d.created_at,d.finished_at,d.duration_ms
          FROM deployments d JOIN bots b ON b.id=d.bot_id LEFT JOIN users u ON u.id=b.user_id WHERE d.status=? ORDER BY d.id DESC LIMIT ?`, [status, limit])
      : q(db, `SELECT d.id,d.bot_id,b.name bot_name,u.username,d.status,d.source,d.branch,d.commit_sha,d.error,d.created_at,d.finished_at,d.duration_ms
          FROM deployments d JOIN bots b ON b.id=d.bot_id LEFT JOIN users u ON u.id=b.user_id ORDER BY d.id DESC LIMIT ?`, [limit]);
    res.json({ deployments: rows });
  }));

  r.get('/deployments/:id', asyncHandler(async (req, res) => {
    const dep = one(db, 'SELECT * FROM deployments WHERE id=?', [req.params.id]);
    if (!dep) return res.status(404).json({ error: 'Deployment not found' });
    res.json({ deployment: dep });
  }));

  /* ------------------------------------------------------ resources --- */
  r.get('/resources', asyncHandler(async (req, res) => {
    const nodeList = nodes.list();
    const details = [];
    for (const n of nodeList) {
      const hosted = q(db, 'SELECT id,name,status FROM bots WHERE node_id=?', [n.id]);
      let live = null;
      if (nodes.getState(n.id) === 'online') {
        try { live = await nodes.call(n.id, 'hostInfo', {}, { timeout: 10000 }); } catch (_) {}
      }
      details.push({ ...n, hostedBots: hosted, live });
    }
    const totals = one(db, `SELECT COUNT(*) bots, COALESCE(SUM(cpu_limit),0) cpu, COALESCE(SUM(ram_limit),0) ram, COALESCE(SUM(disk_limit),0) disk FROM bots`);
    const perUser = q(db, `SELECT u.username, COUNT(b.id) bots, COALESCE(SUM(b.cpu_limit),0) cpu, COALESCE(SUM(b.ram_limit),0) ram, COALESCE(SUM(b.disk_limit),0) disk
      FROM users u LEFT JOIN bots b ON b.user_id=u.id GROUP BY u.id ORDER BY disk DESC`);
    const recent = q(db, `SELECT s.bot_id, b.name, s.cpu, s.ram, s.disk, s.created_at FROM bot_stats s JOIN bots b ON b.id=s.bot_id
      WHERE s.created_at > datetime('now','-10 minutes') ORDER BY s.id DESC LIMIT 60`);
    res.json({ nodes: details, totals, perUser, recent });
  }));

  /* ----------------------------------------------- runtimes & images -- */
  r.get('/runtimes', asyncHandler(async (req, res) => {
    const runtimes = Object.entries(RUNTIMES).map(([key, rt]) => ({
      key, label: rt.label,
      versions: rt.versions.map(v => ({ version: v, image: imageFor(key, v) })),
    }));
    let images = [];
    let imagesError = null;
    if (nodes.dockerReady) {
      try {
        const res2 = await nodes.call(nodes.localNodeId, 'images', {}, { timeout: 20000 });
        images = res2.images || [];
      } catch (e) { imagesError = e.message; }
    } else { imagesError = nodes.dockerError; }
    const usage = q(db, `SELECT runtime, runtime_version, COUNT(*) c FROM bots GROUP BY runtime, runtime_version`);
    res.json({ runtimes, images, imagesError, usage, dockerReady: nodes.dockerReady, dockerVersion: nodes.agent.dockerVersion });
  }));

  r.post('/images/pull', asyncHandler(async (req, res) => {
    const runtime = String(req.body.runtime || '');
    const version = String(req.body.version || '');
    if (!RUNTIMES[runtime] || !RUNTIMES[runtime].versions.includes(version)) return res.status(400).json({ error: 'Unknown runtime version' });
    const image = imageFor(runtime, version);
    if (!nodes.dockerReady) return res.status(503).json({ error: 'Docker is not available on the local node' });
    try {
      const output = await new Promise((resolve, reject) => {
        require('child_process').execFile('docker', ['pull', image], { timeout: 600000, maxBuffer: 8 * 1024 * 1024 }, (err, out, errOut) => {
          if (err) return reject(new Error(String(errOut || err.message).slice(-500)));
          resolve(out);
        });
      });
      record(req, 'admin.image_pulled', image);
      res.json({ ok: true, image, output: String(output).slice(-1000) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  }));

  /* ----------------------------------------------------------- logs --- */
  r.get('/logs', asyncHandler(async (req, res) => {
    const limit = Math.min(500, Math.max(1, int(req.query.limit, { fallback: 150 })));
    const search = String(req.query.search || '').slice(0, 100);
    const rows = search
      ? q(db, `SELECT a.*, u.username FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
          WHERE a.action LIKE ? OR a.target LIKE ? OR u.username LIKE ? ORDER BY a.id DESC LIMIT ?`, [`%${search}%`, `%${search}%`, `%${search}%`, limit])
      : q(db, `SELECT a.*, u.username FROM audit_log a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT ?`, [limit]);
    res.json({ logs: rows });
  }));

  r.get('/backups', asyncHandler(async (req, res) => {
    const rows = q(db, `SELECT b.id, b.bot_id, b.size, b.created_at, bots.name bot_name, u.username
      FROM backups b JOIN bots ON bots.id=b.bot_id LEFT JOIN users u ON u.id=bots.user_id ORDER BY b.id DESC LIMIT 200`);
    const total = one(db, 'SELECT COALESCE(SUM(size),0) s FROM backups').s;
    res.json({ backups: rows, totalSize: total, retention: Number(getSetting(db, 'backup_retention', '7')) });
  }));

  r.get('/api-keys', asyncHandler(async (req, res) => {
    res.json({ keys: q(db, `SELECT k.id,k.name,k.prefix,k.scopes,k.last_used,k.revoked,k.created_at,u.username
      FROM api_keys k LEFT JOIN users u ON u.id=k.user_id ORDER BY k.id DESC`) });
  }));

  r.delete('/api-keys/:id', asyncHandler(async (req, res) => {
    run(db, 'UPDATE api_keys SET revoked=1 WHERE id=?', [req.params.id]);
    record(req, 'admin.apikey_revoked', `apikey:${req.params.id}`);
    res.json({ ok: true });
  }));

  /* -------------------------------------------------- announcements --- */
  r.get('/announcements', asyncHandler(async (req, res) => {
    res.json({ announcements: q(db, 'SELECT * FROM announcements ORDER BY id DESC') });
  }));

  r.post('/announcements', asyncHandler(async (req, res) => {
    const title = str(req.body.title, { required: true, max: 140, name: 'Title' });
    const body = str(req.body.body, { max: 4000, name: 'Body' });
    run(db, 'INSERT INTO announcements(title,body) VALUES(?,?)', [title, body]);
    record(req, 'admin.announcement_created', title);
    res.status(201).json({ announcements: q(db, 'SELECT * FROM announcements ORDER BY id DESC') });
  }));

  r.delete('/announcements/:id', asyncHandler(async (req, res) => {
    run(db, 'DELETE FROM announcements WHERE id=?', [req.params.id]);
    record(req, 'admin.announcement_deleted', `announcement:${req.params.id}`);
    res.json({ ok: true });
  }));

  /* ------------------------------------------------------- settings --- */
  const SETTING_KEYS = [
    'registration_enabled', 'console_commands', 'github_autodeploy', 'backup_retention',
    'rate_limit_enabled', 'maintenance_mode', 'maintenance_message', 'discord_webhook',
    'discord_events', 'platform_name', 'max_bots_per_user', 'session_days', 'allow_signups',
    'default_cpu', 'default_ram', 'default_disk', 'node_offline_alert',
  ];

  r.get('/settings', asyncHandler(async (req, res) => {
    const settings = {};
    for (const key of SETTING_KEYS) settings[key] = getSetting(db, key, null);
    res.json({ settings, security: securitySnapshot(db), version: config.version });
  }));

  r.patch('/settings', asyncHandler(async (req, res) => {
    const body = req.body || {};
    for (const [key, value] of Object.entries(body)) {
      if (!SETTING_KEYS.includes(key)) continue;
      if (key === 'discord_webhook' && value && !/^https:\/\/discord(app)?\.com\/api\/webhooks\//.test(String(value))) {
        return res.status(400).json({ error: 'Discord webhook must be a https://discord.com/api/webhooks/... URL' });
      }
      if (key === 'discord_events' && value !== null && !Array.isArray(value)) return res.status(400).json({ error: 'discord_events must be an array' });
      if (key === 'backup_retention') {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 1 || n > 100) return res.status(400).json({ error: 'Backup retention must be between 1 and 100' });
      }
      setSetting(db, key, typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? ''));
    }
    record(req, 'admin.settings_updated', 'settings', Object.keys(body));
    const settings = {};
    for (const key of SETTING_KEYS) settings[key] = getSetting(db, key, null);
    res.json({ ok: true, settings });
  }));

  r.post('/maintenance', asyncHandler(async (req, res) => {
    const enabled = Boolean(req.body.enabled);
    setSetting(db, 'maintenance_mode', enabled ? '1' : '0');
    if (req.body.message) setSetting(db, 'maintenance_message', String(req.body.message).slice(0, 500));
    record(req, 'admin.maintenance_toggled', 'settings', { enabled });
    res.json({ ok: true, maintenance: enabled });
  }));

  r.get('/security', asyncHandler(async (req, res) => {
    res.json({ security: securitySnapshot(db), settings: {
      rate_limit_enabled: getSetting(db, 'rate_limit_enabled', '1'),
      maintenance_mode: getSetting(db, 'maintenance_mode', '0'),
      session_days: getSetting(db, 'session_days', '7'),
    } });
  }));

  r.post('/notifications/test', asyncHandler(async (req, res) => {
    const result = await notifier.test();
    record(req, 'admin.discord_test', 'notifications', result);
    res.json(result);
  }));

  r.get('/system', asyncHandler(async (req, res) => {
    let managed = [];
    try { managed = await nodes.call(nodes.localNodeId, 'listManaged', {}, { timeout: 20000 }); } catch (_) {}
    res.json({
      system: {
        node: process.version, platform: process.platform, arch: process.arch,
        uptime: Math.round(process.uptime()), rss: process.memoryUsage().rss, pid: process.pid,
        database: config.dbPath, dataDir: config.dataDir, runtimeMode: config.runtimeMode,
        codespaces: config.isCodespace, panelUrl: config.panelUrl || null,
        docker: nodes.dockerReady ? nodes.agent.dockerVersion : null, dockerError: nodes.dockerError,
      },
      containers: (managed && managed.containers) || [],
      nodes: nodes.list(),
    });
  }));

  return r;
};

function securitySnapshot(db) {
  const loginFailures = q(db, `SELECT COUNT(*) c FROM audit_log WHERE action='auth.login_failed' AND created_at > datetime('now','-1 day')`)[0].c;
  const admins = q(db, `SELECT COUNT(*) c FROM users WHERE role='admin'`)[0].c;
  const weak = q(db, `SELECT id,username,created_at FROM users WHERE must_change_password=1 LIMIT 10`);
  return {
    loginFailures24h: loginFailures,
    adminAccounts: admins,
    pendingPasswordChanges: weak,
    jwtSecretConfigured: Boolean(config.jwtSecret && config.jwtSecret !== 'dev-insecure-secret-change-me'),
    hashing: 'scrypt (N=16384, r=8, p=1, 64-byte digest)',
    sessionModel: 'Stateless HS256 JWT, 7-day expiry, Authorization header (no cross-site cookies)',
    rateLimits: { login: '12 attempts / 15 min / IP', api: '300 requests / min / identity', writes: '60 writes / min / identity' },
    tokenStorage: 'Node tokens and API keys stored as SHA-256 hashes only',
  };
}
