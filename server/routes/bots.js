'use strict';
/** User panel API: bots, lifecycle, files, env, deployments, schedules, backups. */
const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const config = require('../config');
const { one, q, run, getSetting } = require('../db');
const files = require('../files');
const { RUNTIMES, parseCron } = require('../bots');

module.exports = function botRoutes({ db, mw, bots, nodes, notifier }) {
  const r = express.Router();
  const { requireAuth, asyncHandler, str, int, record, writeLimiter } = mw;
  const uploadDir = path.join(config.root, 'data', 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  r.use(requireAuth);
  r.use(mw.passwordGuard);
  r.use(mw.maintenanceGuard);

  /* -------------------------------------------------------- helpers --- */
  function loadBot(req, res, next) {
    const bot = bots.get(Number(req.params.id || req.params.botId));
    if (!bot || !bots.canAccess(req.user, bot)) return res.status(404).json({ error: 'Bot not found' });
    req.bot = bot;
    next();
  }
  const limitCheck = (scope) => mw.requireScope(scope);

  function loadSchedule(req, res, next) {
    const s = one(db, 'SELECT * FROM schedules WHERE id=?', [req.params.id]);
    if (!s) return res.status(404).json({ error: 'Schedule not found' });
    const bot = bots.get(s.bot_id);
    if (!bot || !bots.canAccess(req.user, bot)) return res.status(404).json({ error: 'Schedule not found' });
    req.schedule = s; req.bot = bot;
    next();
  }

  /* ------------------------------------------------------ dashboard --- */
  r.get('/dashboard', asyncHandler(async (req, res) => {
    const own = q(db, 'SELECT * FROM bots WHERE user_id=?', [req.user.id]);
    const serialized = own.map(b => bots.serialize(b));
    const running = serialized.filter(b => b.status === 'running').length;
    const deployments = q(db, `SELECT d.*, b.name bot_name FROM deployments d JOIN bots b ON b.id=d.bot_id
      WHERE b.user_id=? ORDER BY d.id DESC LIMIT 8`, [req.user.id]);
    const usage = one(db, `SELECT COALESCE(SUM(cpu_limit),0) cpu, COALESCE(SUM(ram_limit),0) ram, COALESCE(SUM(disk_limit),0) disk
      FROM bots WHERE user_id=?`, [req.user.id]);
    const recentStats = q(db, `SELECT s.* FROM bot_stats s JOIN bots b ON b.id=s.bot_id WHERE b.user_id=?
      AND s.created_at > datetime('now','-6 hours') AND s.id % 8 = 0 ORDER BY s.created_at ASC LIMIT 800`, [req.user.id]);
    res.json({
      totals: { bots: own.length, running, stopped: serialized.filter(b => b.status === 'stopped').length, crashed: serialized.filter(b => ['crashed', 'error'].includes(b.status)).length },
      quotas: { cpu: req.user.cpu_limit, ram: req.user.ram_limit, disk: req.user.disk_limit, maxBots: req.user.max_bots },
      usage: { cpu: usage.cpu, ram: usage.ram, disk: usage.disk },
      bots: serialized,
      deployments: deployments.map(d => ({ id: d.id, botId: d.bot_id, botName: d.bot_name, status: d.status, source: d.source, branch: d.branch, createdAt: d.created_at, error: d.error })),
      notifications: q(db, 'SELECT id,type,message,is_read,created_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 10', [req.user.id]),
      history: recentStats.map(s => ({ t: s.created_at, cpu: s.cpu, ram: s.ram, botId: s.bot_id })),
      announcements: q(db, 'SELECT id,title,body,created_at FROM announcements ORDER BY id DESC LIMIT 3'),
      nodes: nodes.list().filter(n => n.status !== 'disabled'),
      runtimes: RUNTIMES,
    });
  }));

  /* ------------------------------------------------------------ bots -- */
  r.get('/bots', asyncHandler(async (req, res) => {
    const rows = req.user.role === 'admin' && req.query.all === '1' ? bots.all() : bots.byUser(req.user.id);
    res.json({ bots: rows.map(b => bots.serialize(b)) });
  }));

  r.post('/bots', writeLimiter, asyncHandler(async (req, res) => {
    const body = req.body || {};
    const bot = bots.create(req.user, body);
    record(req, 'bot.created', `bot:${bot.id}`, { name: bot.name, runtime: bot.runtime, node: bot.node_id });
    res.status(201).json({ bot: bots.serialize(bot, { includePrivate: true }), runtimes: RUNTIMES });
  }));

  r.get('/bots/:id', loadBot, asyncHandler(async (req, res) => {
    const bot = req.bot;
    const latest = one(db, 'SELECT * FROM deployments WHERE bot_id=? ORDER BY id DESC LIMIT 1', [bot.id]);
    let stats = null;
    if (['running', 'starting'].includes(bot.status) && nodes.getState(bot.node_id) === 'online') {
      try { stats = await nodes.call(bot.node_id, 'stats', { botId: bot.id }, { timeout: 15000 }); } catch (_) {}
    }
    let workspace = null;
    if (nodes.getState(bot.node_id) === 'online') {
      try {
        const listing = await nodes.call(bot.node_id, 'fs:op', { op: 'list', botId: bot.id, path: '' }, { timeout: 15000 });
        const ignored = new Set(['.zkbot.env', '.zkbot.pid', '.zkbot.data', '.zkbot-data', '.DS_Store', '__MACOSX']);
        const files = (listing.entries || []).filter(e => !ignored.has(e.name));
        workspace = { fileCount: files.length, empty: files.length === 0, hasEnvFile: (listing.entries || []).some(e => e.name === '.zkbot.env') };
      } catch (_) {}
    }
    res.json({
      workspace,
      bot: bots.serialize(bot, { includePrivate: true }),
      stats,
      latestDeployment: latest ? { id: latest.id, status: latest.status, createdAt: latest.created_at, error: latest.error, commit: latest.commit_sha } : null,
      node: nodes.getState(bot.node_id),
      uptime: bots.serialize(bot).uptime,
    });
  }));

  r.patch('/bots/:id', loadBot, writeLimiter, asyncHandler(async (req, res) => {
    const updated = bots.update(req.bot, req.body || {}, req.user);
    record(req, 'bot.updated', `bot:${req.bot.id}`, req.body);
    res.json({ bot: bots.serialize(updated, { includePrivate: true }) });
  }));

  r.delete('/bots/:id', loadBot, asyncHandler(async (req, res) => {
    await bots.remove(req.bot);
    record(req, 'bot.deleted', `bot:${req.bot.id}`, { name: req.bot.name });
    res.json({ ok: true });
  }));

  r.post('/bots/:id/actions/:action', loadBot, writeLimiter, asyncHandler(async (req, res) => {
    const action = req.params.action;
    const bot = req.bot;
    if (!['start', 'stop', 'restart', 'kill'].includes(action)) return res.status(400).json({ error: 'Unknown action' });
    if (action !== 'stop' && action !== 'kill' && req.authMethod === 'api_key') {
      const scope = action === 'start' ? 'bots:write' : 'bots:write';
      if (!(req.scopes || []).includes(scope) && !(req.scopes || []).includes('*')) return res.status(403).json({ error: `API key is missing the "${scope}" scope` });
    }
    let result;
    if (action === 'start') result = await bots.start(bot);
    else if (action === 'stop') result = await bots.stop(bot);
    else if (action === 'restart') result = await bots.restart(bot);
    else result = await bots.kill(bot);
    record(req, `bot.${action}`, `bot:${bot.id}`, { name: bot.name });
    res.json({ ok: true, ...result, bot: bots.serialize(bots.get(bot.id)) });
  }));

  /* ----------------------------------------------------- deployments -- */
  r.post('/bots/:id/deploy', loadBot, limitCheck('deploy'), asyncHandler(async (req, res) => {
    const bot = req.bot;
    const repoInput = req.body && req.body.repoUrl ? String(req.body.repoUrl) : null;
    if (bot.source_type === 'github' && !repoInput && !bot.repo_url) {
      return res.status(400).json({ error: 'No repository configured. Connect GitHub first or upload a ZIP archive.' });
    }
    const opts = {
      sourceType: repoInput || bot.repo_url ? 'github' : 'files',
      repoUrl: req.body && req.body.repoUrl ? str(req.body.repoUrl, { required: true, max: 500, name: 'Repository URL' }) : undefined,
      branch: req.body && req.body.branch ? str(req.body.branch, { max: 120, name: 'Branch' }) : undefined,
      commit: req.body && req.body.commit ? str(req.body.commit, { max: 64, name: 'Commit' }) : undefined,
      startupCommand: req.body && req.body.startupCommand ? str(req.body.startupCommand, { max: 500, name: 'Startup command' }) : undefined,
    };
    if (opts.repoUrl) {
      run(db, 'UPDATE bots SET source_type=?, repo_url=? WHERE id=?', ['github', opts.repoUrl, bot.id]);
      bot.repo_url = opts.repoUrl; bot.source_type = 'github';
    }
    const { deploymentId, promise } = bots.deploy(bot, opts);
    promise.catch(() => {});
    record(req, 'bot.deploy', `bot:${bot.id}`, { deploymentId, source: opts.sourceType });
    res.status(202).json({ deploymentId, status: 'running' });
  }));

  /* ZIP upload: raw streamed body, capped; deployment queues immediately after write. */
  r.post('/bots/:id/deploy/archive', loadBot, limitCheck('deploy'),
    express.raw({ type: () => true, limit: '512mb' }),
    asyncHandler(async (req, res) => {
      const bot = req.bot;
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: 'Empty upload — send the ZIP archive as the request body' });
      const tmp = path.join(uploadDir, `bot-${bot.id}-${Date.now()}.zip`);
      await fsp.writeFile(tmp, req.body);
      run(db, "UPDATE bots SET source_type='zip' WHERE id=?", [bot.id]);
      bot.source_type = 'zip';
      const startupCommand = req.query.startupCommand ? String(req.query.startupCommand).slice(0, 500) : undefined;
      const { deploymentId, promise } = bots.deploy(bot, { sourceType: 'zip', zipPath: tmp, startupCommand });
      promise.catch(() => {});
      record(req, 'bot.deploy', `bot:${bot.id}`, { deploymentId, source: 'zip', bytes: req.body.length });
      res.status(202).json({ deploymentId, status: 'running', bytes: req.body.length });
    }));

  r.get('/bots/:id/deployments', loadBot, asyncHandler(async (req, res) => {
    const limit = Math.min(100, Math.max(1, int(req.query.limit, { fallback: 25 })));
    const rows = q(db, 'SELECT id,status,source,branch,commit_sha,error,created_at,finished_at,duration_ms FROM deployments WHERE bot_id=? ORDER BY id DESC LIMIT ?', [req.bot.id, limit]);
    res.json({ deployments: rows });
  }));

  r.get('/bots/:id/deployments/:depId', loadBot, asyncHandler(async (req, res) => {
    const dep = one(db, 'SELECT * FROM deployments WHERE id=? AND bot_id=?', [req.params.depId, req.bot.id]);
    if (!dep) return res.status(404).json({ error: 'Deployment not found' });
    res.json({ deployment: dep });
  }));

  r.post('/bots/:id/deployments/:depId/rollback', loadBot, limitCheck('deploy'), asyncHandler(async (req, res) => {
    const result = await bots.rollback(req.bot, Number(req.params.depId));
    record(req, 'bot.rollback', `bot:${req.bot.id}`, { deploymentId: req.params.depId });
    res.json({ ok: true, ...result });
  }));

  /* ---------------------------------------------------------- github -- */
  r.get('/bots/:id/github', loadBot, asyncHandler(async (req, res) => {
    const b = req.bot;
    res.json({
      repoUrl: b.repo_url, branch: b.branch, hasToken: Boolean(b.github_token),
      sourceType: b.source_type,
      webhook: b.webhook_secret ? {
        url: `${req.protocol}://${req.headers.host}/api/webhooks/github/${b.id}?secret=${b.webhook_secret}`,
        events: ['push'],
        contentType: 'application/json',
        secretConfigured: true,
      } : null,
      autoDeploy: getSetting(db, 'github_autodeploy', '1') === '1',
    });
  }));

  r.put('/bots/:id/github', loadBot, limitCheck('deploy'), asyncHandler(async (req, res) => {
    const b = req.bot;
    const repoUrl = str(req.body.repoUrl, { required: true, max: 500, name: 'Repository URL' });
    if (!/^https:\/\/(github\.com|www\.github\.com)\//.test(repoUrl) && !/^git@github\.com:/.test(repoUrl)) {
      return res.status(400).json({ error: 'Only GitHub repository URLs are supported (https://github.com/owner/repo)' });
    }
    const branch = str(req.body.branch || 'main', { max: 120, name: 'Branch' });
    const token = req.body.token ? String(req.body.token) : null;
    if (token && !/^(gh[pousr]_|github_pat_)/.test(token)) return res.status(400).json({ error: 'GitHub token format looks invalid' });
    run(db, 'UPDATE bots SET repo_url=?, branch=?, github_token=COALESCE(?, github_token), source_type=? WHERE id=?',
      [repoUrl, branch, token, 'github', b.id]);
    record(req, 'bot.github_updated', `bot:${b.id}`, { repoUrl, branch, tokenUpdated: Boolean(token) });
    res.json({ ok: true, bot: bots.serialize(bots.get(b.id), { includePrivate: true }) });
  }));

  r.post('/bots/:id/github/rotate-webhook', loadBot, asyncHandler(async (req, res) => {
    const secret = require('crypto').randomBytes(24).toString('hex');
    run(db, 'UPDATE bots SET webhook_secret=? WHERE id=?', [secret, req.bot.id]);
    record(req, 'bot.webhook_rotated', `bot:${req.bot.id}`);
    res.json({ webhook: { url: `${req.protocol}://${req.headers.host}/api/webhooks/github/${req.bot.id}?secret=${secret}` } });
  }));

  /* --------------------------------------------------------- console -- */
  r.get('/bots/:id/logs', loadBot, asyncHandler(async (req, res) => {
    const tail = Math.min(5000, Math.max(10, int(req.query.tail, { fallback: 500 })));
    const search = String(req.query.search || '').slice(0, 200);
    let live = null;
    if (nodes.getState(req.bot.node_id) === 'online') {
      try { live = (await nodes.call(req.bot.node_id, 'logs', { botId: req.bot.id, tail }, { timeout: 20000 })).logs; } catch (_) {}
    }
    res.json({
      live,
      persisted: bots.readLogFile(req.bot.id, { tail, search }),
      nodeOnline: nodes.getState(req.bot.node_id) === 'online',
    });
  }));

  r.delete('/bots/:id/logs', loadBot, asyncHandler(async (req, res) => {
    const file = path.join(config.logsDir, 'bots', `${req.bot.id}.log`);
    try { await fsp.writeFile(file, ''); } catch (_) {}
    bots.consoleBuffers.delete(req.bot.id);
    record(req, 'bot.logs_cleared', `bot:${req.bot.id}`);
    res.json({ ok: true });
  }));

  r.post('/bots/:id/console/command', loadBot, writeLimiter, asyncHandler(async (req, res) => {
    if (getSetting(db, 'console_commands', '1') !== '1') return res.status(403).json({ error: 'Console commands are disabled by the administrator' });
    if (nodes.getState(req.bot.node_id) !== 'online') return res.status(503).json({ error: 'Node is offline' });
    const command = str(req.body.command, { required: true, max: 500, name: 'Command' });
    const result = await nodes.call(req.bot.node_id, 'command', { botId: req.bot.id, command }, { timeout: 35000 });
    record(req, 'bot.console_command', `bot:${req.bot.id}`, { command });
    bots.appendLog(req.bot.id, `$ ${command}\n${result.stdout || ''}${result.stderr || ''}`);
    res.json(result);
  }));

  /* ----------------------------------------------------------- stats -- */
  r.get('/bots/:id/stats', loadBot, asyncHandler(async (req, res) => {
    const hours = Math.min(48, Math.max(1, int(req.query.hours, { fallback: 1 })));
    const history = await bots.statsHistory(req.bot.id, hours);
    let current = null;
    if (nodes.getState(req.bot.node_id) === 'online' && ['running', 'starting'].includes(req.bot.status)) {
      try { current = await nodes.call(req.bot.node_id, 'stats', { botId: req.bot.id }, { timeout: 15000 }); } catch (_) {}
    }
    res.json({
      current,
      limits: { cpu: req.bot.cpu_limit, ram: req.bot.ram_limit, disk: req.bot.disk_limit },
      history: history.map(h => ({ t: h.created_at, cpu: h.cpu, ram: h.ram, disk: h.disk, netRx: h.net_rx, netTx: h.net_tx })),
      uptime: bots.serialize(req.bot).uptime,
    });
  }));

  /* ------------------------------------------------------------- env -- */
  r.get('/bots/:id/env', loadBot, asyncHandler(async (req, res) => {
    res.json({ variables: bots.env(req.bot.id).map(v => ({ id: v.id, key: v.key, value: v.value })) });
  }));

  r.put('/bots/:id/env', loadBot, limitCheck('env'), asyncHandler(async (req, res) => {
    const variables = Array.isArray(req.body.variables) ? req.body.variables : [];
    if (variables.length > 100) return res.status(400).json({ error: 'Maximum of 100 variables per bot' });
    for (const v of variables) {
      if (!v || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(v.key || ''))) return res.status(400).json({ error: `Invalid variable name: ${v && v.key}` });
      if (String(v.value ?? '').length > 4000) return res.status(400).json({ error: `Value for ${v.key} is too long` });
    }
    run(db, 'DELETE FROM bot_env WHERE bot_id=?', [req.bot.id]);
    for (const v of variables) bots.setEnv(req.bot.id, v.key, v.value);
    try { await bots.pushEnv(req.bot); } catch (e) { /* node offline — apply at next deploy */ }
    record(req, 'bot.env_updated', `bot:${req.bot.id}`, { count: variables.length });
    res.json({ ok: true, variables: bots.env(req.bot.id).map(v => ({ id: v.id, key: v.key, value: v.value })), restartRequired: true });
  }));

  r.post('/bots/:id/env', loadBot, limitCheck('env'), asyncHandler(async (req, res) => {
    const key = str(req.body.key, { required: true, max: 100, name: 'Variable name' });
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return res.status(400).json({ error: 'Variable names may only contain letters, numbers and underscores' });
    bots.setEnv(req.bot.id, key, req.body.value ?? '');
    try { await bots.pushEnv(req.bot); } catch (_) {}
    record(req, 'bot.env_set', `bot:${req.bot.id}`, { key });
    res.json({ ok: true, variables: bots.env(req.bot.id).map(v => ({ id: v.id, key: v.key, value: v.value })) });
  }));

  r.delete('/bots/:id/env/:key', loadBot, limitCheck('env'), asyncHandler(async (req, res) => {
    bots.deleteEnv(req.bot.id, req.params.key);
    try { await bots.pushEnv(req.bot); } catch (_) {}
    record(req, 'bot.env_deleted', `bot:${req.bot.id}`, { key: req.params.key });
    res.json({ ok: true });
  }));

  /* ----------------------------------------------------------- files -- */
  function botIdOf(req) { return req.bot.id; }
  async function fsCall(req, payload) {
    if (nodes.getState(req.bot.node_id) !== 'online') throw Object.assign(new Error('Bot node is offline — file operations are unavailable'), { status: 503 });
    return nodes.call(req.bot.node_id, 'fs:op', { botId: botIdOf(req), ...payload }, { timeout: 60000 });
  }

  r.get('/bots/:id/files', loadBot, limitCheck('files'), asyncHandler(async (req, res) => {
    const dir = String(req.query.path || '');
    const result = await fsCall(req, { op: 'list', path: dir });
    res.json({ path: dir, entries: result.entries });
  }));

  r.get('/bots/:id/files/content', loadBot, limitCheck('files'), asyncHandler(async (req, res) => {
    const p = str(req.query.path, { required: true, max: 500, name: 'Path' });
    const result = await fsCall(req, { op: 'read', path: p });
    if (result.size > 2 * 1024 * 1024) return res.status(413).json({ error: 'File is larger than 2 MB — download it instead of opening it in the editor' });
    res.json({ path: p, size: result.size, content: result.data });
  }));

  r.put('/bots/:id/files/content', loadBot, limitCheck('files'), writeLimiter, asyncHandler(async (req, res) => {
    const p = str(req.body.path, { required: true, max: 500, name: 'Path' });
    if (typeof req.body.content !== 'string') return res.status(400).json({ error: 'content must be a string' });
    if (Buffer.byteLength(req.body.content) > 2 * 1024 * 1024) return res.status(413).json({ error: 'Editor limit is 2 MB — upload larger files' });
    await fsCall(req, { op: 'write', path: p, data: req.body.content });
    record(req, 'bot.file_saved', `bot:${req.bot.id}`, { path: p });
    res.json({ ok: true });
  }));

  r.post('/bots/:id/files', loadBot, limitCheck('files'), writeLimiter, asyncHandler(async (req, res) => {
    const op = req.body.op;
    if (!['mkdir', 'rename', 'delete'].includes(op)) return res.status(400).json({ error: 'op must be one of mkdir, rename, delete' });
    const p = str(req.body.path, { required: true, max: 500, name: 'Path' });
    if (op === 'rename') {
      const to = str(req.body.to, { required: true, max: 500, name: 'New path' });
      await fsCall(req, { op: 'rename', path: p, to });
    } else {
      await fsCall(req, { op, path: p });
    }
    record(req, `bot.file_${op}`, `bot:${req.bot.id}`, { path: p, to: req.body.to });
    res.json({ ok: true });
  }));

  /* Chunked upload: offset/final allow arbitrarily large files with bounded frames. */
  r.post('/bots/:id/files/upload', loadBot, limitCheck('files'),
    express.raw({ type: () => true, limit: '16mb' }),
    asyncHandler(async (req, res) => {
      const relPath = str(req.query.path, { required: true, max: 500, name: 'Path' });
      if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Empty chunk' });
      if (relPath.includes('..')) return res.status(400).json({ error: 'Invalid path' });
      const offset = int(req.query.offset, { fallback: 0 });
      const final = req.query.final !== '0';
      const uploadKey = String(req.query.uploadId || `bot${req.bot.id}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
      const partFile = path.join(uploadDir, `upload-${req.bot.id}-${uploadKey}.part`);
      if (offset === 0) await fsp.writeFile(partFile, req.body);
      else await fsp.appendFile(partFile, req.body);
      const size = (await fsp.stat(partFile)).size;
      if (!final) return res.json({ ok: true, received: size, complete: false });
      // Stream the assembled file to the node in bounded chunks.
      if (nodes.getState(req.bot.node_id) !== 'online') { await fsp.rm(partFile, { force: true }); return res.status(503).json({ error: 'Node offline — upload discarded' }); }
      const handle = await fsp.open(partFile, 'r');
      const CHUNK = files.CHUNK;
      let pos = 0;
      try {
        while (pos < size) {
          const len = Math.min(CHUNK, size - pos);
          const buf = Buffer.alloc(len);
          await handle.read(buf, 0, len, pos);
          await nodes.call(req.bot.node_id, 'fs:op', {
            op: 'write', botId: req.bot.id, path: relPath, encoding: 'base64',
            offset: pos, data: buf.toString('base64'),
          }, { timeout: 120000 });
          pos += len;
        }
        if (size === 0) await fsCall(req, { op: 'write', path: relPath, encoding: 'base64', data: '', offset: 0 });
      } finally {
        await handle.close();
        await fsp.rm(partFile, { force: true });
      }
      record(req, 'bot.file_uploaded', `bot:${req.bot.id}`, { path: relPath, bytes: size });
      res.json({ ok: true, size, complete: true });
    }));

  r.get('/bots/:id/files/download', loadBot, limitCheck('files'), asyncHandler(async (req, res) => {
    const p = str(req.query.path, { required: true, max: 500, name: 'Path' });
    if (nodes.getState(req.bot.node_id) !== 'online') return res.status(503).json({ error: 'Node offline' });
    const first = await nodes.call(req.bot.node_id, 'fs:op', { op: 'read', botId: req.bot.id, path: p, offset: 0, length: 64 * 1024 }, { timeout: 60000 });
    const name = path.basename(p).replace(/["\\\r\n]/g, '_') || 'file';
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Content-Type', 'application/octet-stream');
    if (first.size) res.setHeader('Content-Length', String(first.size));
    if (first.text) { res.send(Buffer.from(first.data, 'utf8')); return; }
    let offset = 0;
    let eof = false;
    while (!eof) {
      const chunk = offset === 0 ? first : await nodes.call(req.bot.node_id, 'fs:op', { op: 'read', botId: req.bot.id, path: p, offset, length: 64 * 1024 }, { timeout: 60000 });
      const buf = Buffer.from(chunk.data, 'base64');
      if (!res.write(buf)) await new Promise(resolve => res.once('drain', resolve));
      offset += buf.length;
      eof = chunk.eof || buf.length === 0;
    }
    res.end();
  }));

  r.post('/bots/:id/files/extract', loadBot, limitCheck('files'), writeLimiter, asyncHandler(async (req, res) => {
    const p = str(req.body.path, { required: true, max: 500, name: 'Archive path' });
    if (!/\.zip$/i.test(p)) return res.status(400).json({ error: 'Only .zip archives can be extracted from the file manager' });
    const first = await fsCall(req, { op: 'read', path: p, offset: 0, length: files.CHUNK });
    const maxBytes = 50 * 1024 * 1024;
    if (first.size > maxBytes) return res.status(413).json({ error: 'Archive is larger than 50 MB — deploy it via ZIP upload instead' });
    const buf = await require('../files').downloadFile(nodes, req.bot.node_id, req.bot.id, p);
    const tmpZip = path.join(uploadDir, `extract-${req.bot.id}-${Date.now()}.zip`);
    const tmpDir = await files.tempDir('zkex');
    await fsp.writeFile(tmpZip, buf);
    await files.extractZip(tmpZip, tmpDir);
    const rels = await bots.listFilesRecursive(tmpDir);
    const baseDir = path.dirname(p) === '.' ? '' : path.dirname(p);
    for (const rel of rels) {
      await files.uploadFile(nodes, req.bot.node_id, req.bot.id, baseDir ? `${baseDir}/${rel}` : rel, await fsp.readFile(path.join(tmpDir, rel)));
    }
    await fsp.rm(tmpZip, { force: true });
    await fsp.rm(tmpDir, { recursive: true, force: true });
    record(req, 'bot.file_extracted', `bot:${req.bot.id}`, { path: p, files: rels.length });
    res.json({ ok: true, files: rels.length });
  }));

  /* ------------------------------------------------------- schedules -- */
  r.get('/bots/:id/schedules', loadBot, asyncHandler(async (req, res) => {
    const preview = parseCron('*/5 * * * *');
    res.json({ schedules: q(db, 'SELECT * FROM schedules WHERE bot_id=? ORDER BY id DESC', [req.bot.id]), cronSyntaxValid: Boolean(preview) });
  }));

  r.post('/bots/:id/schedules', loadBot, writeLimiter, asyncHandler(async (req, res) => {
    const name = str(req.body.name, { required: true, max: 80, name: 'Schedule name' });
    const cron = str(req.body.cron, { required: true, max: 100, name: 'Cron expression' });
    if (!parseCron(cron)) return res.status(400).json({ error: 'Invalid cron expression. Use 5 fields: minute hour day-of-month month day-of-week' });
    const action = ['restart', 'start', 'stop', 'backup'].includes(req.body.action) ? req.body.action : 'restart';
    run(db, 'INSERT INTO schedules(bot_id,name,cron,action,enabled) VALUES(?,?,?,?,?)', [req.bot.id, name, cron, action, req.body.enabled === false ? 0 : 1]);
    record(req, 'schedule.created', `bot:${req.bot.id}`, { name, cron, action });
    res.status(201).json({ schedules: q(db, 'SELECT * FROM schedules WHERE bot_id=? ORDER BY id DESC', [req.bot.id]) });
  }));

  r.patch('/schedules/:id', loadSchedule, writeLimiter, asyncHandler(async (req, res) => {
    const s = req.schedule;
    const fields = []; const params = [];
    if (req.body.enabled !== undefined) { fields.push('enabled=?'); params.push(req.body.enabled ? 1 : 0); }
    if (req.body.cron !== undefined) {
      if (!parseCron(req.body.cron)) return res.status(400).json({ error: 'Invalid cron expression' });
      fields.push('cron=?'); params.push(req.body.cron);
    }
    if (req.body.name !== undefined) { fields.push('name=?'); params.push(str(req.body.name, { max: 80, name: 'Name' })); }
    if (req.body.action !== undefined && ['restart', 'start', 'stop', 'backup'].includes(req.body.action)) { fields.push('action=?'); params.push(req.body.action); }
    if (fields.length) { params.push(s.id); run(db, `UPDATE schedules SET ${fields.join(',')} WHERE id=?`, params); }
    record(req, 'schedule.updated', `schedule:${s.id}`, req.body);
    res.json({ schedules: q(db, 'SELECT * FROM schedules WHERE bot_id=? ORDER BY id DESC', [req.bot.id]) });
  }));

  r.post('/schedules/:id/run', loadSchedule, asyncHandler(async (req, res) => {
    const s = req.schedule;
    if (s.action === 'restart') await bots.restart(req.bot, { viaSchedule: true });
    else if (s.action === 'start') await bots.start(req.bot);
    else if (s.action === 'backup') await bots.createBackup(req.bot, req.user.id);
    else await bots.stop(req.bot);
    run(db, 'UPDATE schedules SET last_run=datetime(\'now\') WHERE id=?', [s.id]);
    res.json({ ok: true });
  }));

  r.delete('/schedules/:id', loadSchedule, asyncHandler(async (req, res) => {
    const s = req.schedule;
    run(db, 'DELETE FROM schedules WHERE id=?', [s.id]);
    record(req, 'schedule.deleted', `schedule:${s.id}`);
    res.json({ ok: true });
  }));

  /* --------------------------------------------------------- backups -- */
  r.get('/bots/:id/backups', loadBot, asyncHandler(async (req, res) => {
    const rows = q(db, 'SELECT id,bot_id,size,created_at FROM backups WHERE bot_id=? ORDER BY id DESC', [req.bot.id]);
    res.json({ backups: rows, retention: Number(getSetting(db, 'backup_retention', '7')) || 7 });
  }));

  r.post('/bots/:id/backups', loadBot, limitCheck('backups'), writeLimiter, asyncHandler(async (req, res) => {
    const b = await bots.createBackup(req.bot, req.user.id);
    record(req, 'backup.created', `bot:${req.bot.id}`, { backupId: b.id, size: b.size });
    res.status(201).json({ backup: { id: b.id, size: b.size, created_at: b.created_at } });
  }));

  r.post('/bots/:id/backups/:backupId/restore', loadBot, limitCheck('backups'), asyncHandler(async (req, res) => {
    await bots.restoreBackup(req.bot, Number(req.params.backupId));
    record(req, 'backup.restored', `bot:${req.bot.id}`, { backupId: req.params.backupId });
    res.json({ ok: true });
  }));

  r.get('/bots/:id/backups/:backupId/download', loadBot, limitCheck('backups'), asyncHandler(async (req, res) => {
    const b = one(db, 'SELECT * FROM backups WHERE id=? AND bot_id=?', [req.params.backupId, req.bot.id]);
    if (!b || !fs.existsSync(b.path)) return res.status(404).json({ error: 'Backup not found' });
    res.download(b.path, `backup-bot-${req.bot.id}-${b.id}.tar.gz`);
  }));

  r.delete('/bots/:id/backups/:backupId', loadBot, limitCheck('backups'), asyncHandler(async (req, res) => {
    await bots.deleteBackup(req.bot, Number(req.params.backupId));
    record(req, 'backup.deleted', `bot:${req.bot.id}`, { backupId: req.params.backupId });
    res.json({ ok: true });
  }));

  /* --------------------------------------------------- notifications -- */
  r.get('/notifications', asyncHandler(async (req, res) => {
    res.json({
      notifications: q(db, 'SELECT id,type,message,is_read,created_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 100', [req.user.id]),
      unread: (one(db, 'SELECT COUNT(*) c FROM notifications WHERE user_id=? AND is_read=0', [req.user.id]) || {}).c || 0,
    });
  }));

  r.post('/notifications/read', asyncHandler(async (req, res) => {
    if (req.body && Array.isArray(req.body.ids) && req.body.ids.length) {
      for (const id of req.body.ids.slice(0, 200)) run(db, 'UPDATE notifications SET is_read=1 WHERE id=? AND user_id=?', [Number(id) || 0, req.user.id]);
    } else {
      run(db, 'UPDATE notifications SET is_read=1 WHERE user_id=?', [req.user.id]);
    }
    res.json({ ok: true });
  }));

  r.delete('/notifications/:id', asyncHandler(async (req, res) => {
    run(db, 'DELETE FROM notifications WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
    res.json({ ok: true });
  }));

  /* -------------------------------------------------- nodes (user) ---- */
  r.get('/nodes', asyncHandler(async (req, res) => {
    const list = nodes.list().filter(n => n.status !== 'disabled');
    res.json({
      nodes: list.map(n => ({
        id: n.id, name: n.name, type: n.type, status: n.status, location: n.location,
        cpu_cores: n.cpu_cores, ram_mb: n.ram_mb, disk_mb: n.disk_mb,
        dockerReady: n.dockerReady, botCount: req.user.role === 'admin' ? n.botCount : undefined,
      })),
    });
  }));

  r.get('/runtimes', asyncHandler(async (req, res) => {
    res.json({ runtimes: RUNTIMES });
  }));

  return r;
};
