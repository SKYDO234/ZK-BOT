'use strict';
/**
 * BotService — lifecycle, deployments, supervision, scheduling, backups, stats.
 * All execution goes through NodeService so local and remote nodes behave identically.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const config = require('./config');
const log = require('./logger');
const { one, q, run, getSetting, setSetting } = require('./db');
const files = require('./files');

const RUNTIMES = {
  nodejs: { label: 'Node.js', versions: ['18', '20', '22'], default: '20', entry: 'index.js' },
  python: { label: 'Python', versions: ['3.10', '3.11', '3.12'], default: '3.11', entry: 'main.py' },
};
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9 _-]{1,38}[a-zA-Z0-9]$/;

function parseCron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  const fields = [];
  for (let i = 0; i < 5; i++) {
    const allowed = [];
    for (const token of parts[i].split(',')) {
      let m;
      if (token === '*') { allowed.push(...Array.from({ length: ranges[i][1] - ranges[i][0] + 1 }, (_, k) => ranges[i][0] + k)); continue; }
      if ((m = token.match(/^\*\/(\d+)$/))) {
        const step = Number(m[1]); if (!step) return null;
        for (let v = ranges[i][0]; v <= ranges[i][1]; v += step) allowed.push(v);
        continue;
      }
      if ((m = token.match(/^(\d+)-(\d+)(?:\/(\d+))?$/))) {
        const [, a, b, s] = m; const step = Number(s || 1);
        for (let v = Number(a); v <= Number(b); v += step) allowed.push(v);
        continue;
      }
      if (/^\d+$/.test(token)) { allowed.push(Number(token)); continue; }
      return null;
    }
    const [min, max] = ranges[i];
    if (allowed.some(v => v < min || v > max)) return null;
    fields.push(new Set(allowed));
  }
  return fields;
}
function cronMatches(fields, date) {
  return fields[0].has(date.getMinutes()) && fields[1].has(date.getHours()) &&
    fields[2].has(date.getDate()) && fields[3].has(date.getMonth() + 1) && fields[4].has(date.getDay());
}

class BotService {
  constructor({ db, nodes, notifier }) {
    this.db = db;
    this.nodes = nodes;
    this.notifier = notifier;
    this.onEvent = () => {};
    this.consoleBuffers = new Map();  // botId -> [{t, line}]
    this.restartState = new Map();
    this.crashHistory = new Map();    // botId -> [crash timestamps]
    this.lastLogCapture = new Map();  // botId -> last periodic tail capture
    this.loopTimers = [];
    this.logDir = path.join(config.logsDir, 'bots');
    this.snapshotDir = config.snapshotsDir;
    fs.mkdirSync(this.logDir, { recursive: true });
    fs.mkdirSync(this.snapshotDir, { recursive: true });
    fs.mkdirSync(config.backupsDir, { recursive: true });
  }

  async init() {
    await this.reconcile();
    this.loopTimers.push(setInterval(() => this.supervise().catch(e => log.warn(`supervisor: ${e.message}`)), 4000));
    this.loopTimers.push(setInterval(() => this.sampleStats().catch(e => log.warn(`stats: ${e.message}`)), 15000));
    this.loopTimers.push(setInterval(() => this.runSchedules().catch(e => log.warn(`schedules: ${e.message}`)), 20000));
    this.loopTimers.forEach(t => t.unref());
  }
  shutdown() { this.loopTimers.forEach(t => clearInterval(t)); }

  /* ------------------------------------------------------- queries ---- */
  get(id) { return one(this.db, 'SELECT * FROM bots WHERE id=?', [id]); }
  byUser(userId) { return q(this.db, 'SELECT * FROM bots WHERE user_id=? ORDER BY created_at DESC', [userId]); }
  all() { return q(this.db, 'SELECT * FROM bots ORDER BY created_at DESC'); }

  serialize(bot, { includePrivate = false } = {}) {
    if (!bot) return null;
    const node = bot.node_id ? this.nodes.get(bot.node_id) : null;
    const nodeState = bot.node_id ? this.nodes.getState(bot.node_id) : 'unknown';
    let status = bot.status;
    if (['running', 'starting', 'crashed'].includes(status) && (nodeState === 'offline' || nodeState === 'unknown')) status = 'unknown';
    const uptime = bot.last_started_at && ['running', 'starting'].includes(bot.status)
      ? Math.max(0, Math.floor((Date.now() - new Date(bot.last_started_at.replace(' ', 'T') + 'Z').getTime()) / 1000)) : 0;
    return {
      id: bot.id, userId: bot.user_id, nodeId: bot.node_id,
      node: node ? { id: node.id, name: node.name, type: node.type, status: nodeState } : null,
      name: bot.name, runtime: bot.runtime, runtimeVersion: bot.runtime_version,
      sourceType: bot.source_type, repoUrl: bot.repo_url, branch: bot.branch,
      hasGithubToken: Boolean(bot.github_token),
      startupCommand: bot.startup_command,
      limits: { cpu: bot.cpu_limit, ram: bot.ram_limit, disk: bot.disk_limit },
      autoRestart: Boolean(bot.auto_restart),
      status, rawStatus: bot.status, containerId: bot.container_id,
      uptime, crashCount: bot.crash_count, lastError: includePrivate ? bot.last_error : (bot.last_error ? 'Deployment or runtime error — check the console and deployment logs.' : null),
      lastStartedAt: bot.last_started_at, lastStoppedAt: bot.last_stopped_at,
      createdAt: bot.created_at, updatedAt: bot.updated_at,
      webhookUrl: bot.webhook_secret ? `/api/webhooks/github/${bot.id}?secret=${includePrivate ? bot.webhook_secret : '***'}` : null,
    };
  }

  owner(bot) { return one(this.db, 'SELECT * FROM users WHERE id=?', [bot.user_id]); }

  canAccess(user, bot) { return Boolean(user && bot && (user.role === 'admin' || bot.user_id === user.id)); }

  /* ------------------------------------------------------- creation --- */
  validateLimits(user, { cpu, ram, disk }, ownBotId = null) {
    const quota = { cpu: user.cpu_limit, ram: user.ram_limit, disk: user.disk_limit };
    const used = one(this.db, `SELECT COALESCE(SUM(cpu_limit),0) cpu, COALESCE(SUM(ram_limit),0) ram, COALESCE(SUM(disk_limit),0) disk
      FROM bots WHERE user_id=? AND id != ?`, [user.id, ownBotId || 0]);
    const limits = {
      cpu: Math.max(1, Number(cpu) || 50),
      ram: Math.max(32, Number(ram) || 256),
      disk: Math.max(64, Number(disk) || 512),
    };
    if (limits.cpu > 800) throw Object.assign(new Error('CPU limit cannot exceed 800% (8 cores)'), { status: 400 });
    if (limits.ram > 8192) throw Object.assign(new Error('RAM limit cannot exceed 8192 MB'), { status: 400 });
    if (limits.disk > 20480) throw Object.assign(new Error('Disk limit cannot exceed 20480 MB'), { status: 400 });
    if (Number(used.cpu) + limits.cpu > quota.cpu) throw Object.assign(new Error(`CPU quota exceeded: limit ${quota.cpu}%, currently allocated ${used.cpu}%`), { status: 403 });
    if (Number(used.ram) + limits.ram > quota.ram) throw Object.assign(new Error(`RAM quota exceeded: limit ${quota.ram} MB, currently allocated ${used.ram} MB`), { status: 403 });
    if (Number(used.disk) + limits.disk > quota.disk) throw Object.assign(new Error(`Disk quota exceeded: limit ${quota.disk} MB, currently allocated ${used.disk} MB`), { status: 403 });
    return limits;
  }

  create(user, input) {
    const count = one(this.db, 'SELECT COUNT(*) c FROM bots WHERE user_id=?', [user.id]).c;
    if (count >= user.max_bots) throw Object.assign(new Error(`Bot limit reached (${user.max_bots}). Delete an existing bot or ask an administrator to raise your quota.`), { status: 403 });
    if (!input || !NAME_RE.test(String(input.name || '').trim())) {
      throw Object.assign(new Error('Bot name must be 3-40 characters, letters, numbers, dashes or underscores'), { status: 400 });
    }
    const runtime = input.runtime;
    if (!RUNTIMES[runtime]) throw Object.assign(new Error('Runtime must be nodejs or python'), { status: 400 });
    const version = String(input.runtimeVersion || RUNTIMES[runtime].default);
    if (!RUNTIMES[runtime].versions.includes(version)) {
      throw Object.assign(new Error(`Unsupported ${RUNTIMES[runtime].label} version. Available: ${RUNTIMES[runtime].versions.join(', ')}`), { status: 400 });
    }
    const sourceType = ['zip', 'github', 'files'].includes(input.sourceType) ? input.sourceType : 'files';
    if (sourceType === 'github' && !/^https?:\/\/|^git@/.test(String(input.repoUrl || ''))) {
      throw Object.assign(new Error('A valid GitHub repository URL is required'), { status: 400 });
    }
    if (sourceType === 'github' && input.githubToken && !/^(gh[pousr]_|github_pat_)/.test(input.githubToken)) {
      throw Object.assign(new Error('GitHub token format looks invalid'), { status: 400 });
    }
    const nodeId = Number(input.nodeId) || this.nodes.localNodeId;
    const node = this.nodes.get(nodeId);
    if (!node) throw Object.assign(new Error('Selected node does not exist'), { status: 400 });
    if (node.status === 'disabled') throw Object.assign(new Error('Selected node is disabled'), { status: 400 });
    const limits = this.validateLimits(user, { cpu: input.cpu, ram: input.ram, disk: input.disk });
    const startup = String(input.startupCommand || '').slice(0, 500);
    run(this.db, `INSERT INTO bots(user_id,node_id,name,runtime,runtime_version,source_type,repo_url,branch,github_token,
      startup_command,cpu_limit,ram_limit,disk_limit,auto_restart,status,webhook_secret)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'stopped', ?)`,
    [user.id, nodeId, String(input.name).trim(), runtime, version, sourceType,
      input.repoUrl || null, input.branch || 'main', input.githubToken || null,
      startup, limits.cpu, limits.ram, limits.disk, input.autoRestart === false ? 0 : 1, require('crypto').randomBytes(16).toString('hex')]);
    const bot = one(this.db, 'SELECT * FROM bots WHERE rowid=last_insert_rowid()');
    // SQLite reuses ids after a delete; never expose a previous bot's logs.
    try { fs.rmSync(path.join(this.logDir, `${bot.id}.log`), { force: true }); } catch (_) {}
    this.consoleBuffers.delete(bot.id);
    const env = Array.isArray(input.env) ? input.env : [];
    for (const item of env) {
      if (!item || !item.key) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.key)) throw Object.assign(new Error(`Invalid environment variable name: ${item.key}`), { status: 400 });
      run(this.db, 'INSERT INTO bot_env(bot_id,key,value) VALUES(?,?,?) ON CONFLICT(bot_id,key) DO UPDATE SET value=excluded.value', [bot.id, item.key, String(item.value ?? '')]);
    }
    this.emit('bot:created', { bot: this.serialize(bot) });
    return bot;
  }

  update(bot, patch, user) {
    const fields = []; const params = [];
    if (patch.name !== undefined) {
      if (!NAME_RE.test(String(patch.name).trim())) throw Object.assign(new Error('Invalid bot name'), { status: 400 });
      fields.push('name=?'); params.push(String(patch.name).trim());
    }
    if (patch.startupCommand !== undefined) { fields.push('startup_command=?'); params.push(String(patch.startupCommand).slice(0, 500)); }
    if (patch.autoRestart !== undefined) { fields.push('auto_restart=?'); params.push(patch.autoRestart ? 1 : 0); }
    if (patch.cpu !== undefined || patch.ram !== undefined || patch.disk !== undefined) {
      const limits = this.validateLimits(user, {
        cpu: patch.cpu ?? bot.cpu_limit, ram: patch.ram ?? bot.ram_limit, disk: patch.disk ?? bot.disk_limit,
      }, bot.id);
      fields.push('cpu_limit=?', 'ram_limit=?', 'disk_limit=?'); params.push(limits.cpu, limits.ram, limits.disk);
    }
    if (patch.branch !== undefined) { fields.push('branch=?'); params.push(String(patch.branch).slice(0, 100)); }
    if (patch.githubToken !== undefined) { fields.push('github_token=?'); params.push(patch.githubToken || null); }
    if (patch.repoUrl !== undefined) { fields.push('repo_url=?'); params.push(patch.repoUrl || null); }
    if (patch.nodeId !== undefined && user.role === 'admin') {
      const node = this.nodes.get(Number(patch.nodeId));
      if (!node) throw Object.assign(new Error('Node not found'), { status: 400 });
      fields.push('node_id=?'); params.push(node.id);
    }
    if (!fields.length) return bot;
    fields.push("updated_at=datetime('now')");
    params.push(bot.id);
    run(this.db, `UPDATE bots SET ${fields.join(',')} WHERE id=?`, params);
    return this.get(bot.id);
  }

  /* ---------------------------------------------------- env & files --- */
  env(botId) { return q(this.db, 'SELECT id,key,value FROM bot_env WHERE bot_id=? ORDER BY key', [botId]); }
  envMap(botId) {
    const out = {};
    for (const row of this.env(botId)) out[row.key] = row.value;
    return out;
  }
  setEnv(botId, key, value) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw Object.assign(new Error('Invalid variable name'), { status: 400 });
    run(this.db, 'INSERT INTO bot_env(bot_id,key,value) VALUES(?,?,?) ON CONFLICT(bot_id,key) DO UPDATE SET value=excluded.value', [botId, key, String(value ?? '')]);
  }
  deleteEnv(botId, key) { run(this.db, 'DELETE FROM bot_env WHERE bot_id=? AND key=?', [botId, key]); }

  async pushEnv(bot) {
    // Rewrite the env file on the owning node without restarting.
    await this.nodes.call(bot.node_id, 'fs:op', {
      op: 'write', botId: bot.id, path: '.zkbot.env', encoding: 'base64',
      data: Buffer.from(Object.entries(this.envMap(bot.id)).map(([k, v]) => `${k}=${String(v).replace(/\r?\n/g, '\\n')}`).join('\n') + '\n').toString('base64'),
    }, { timeout: 30000 });
  }

  /* ------------------------------------------------------- lifecycle -- */
  /**
   * Refuse to start a bot whose workspace has no files, and fill in a detected
   * startup command when the user left it on auto. This prevents the
   * "Cannot find module /app/index.js" crash loop entirely.
   */
  async ensureWorkspaceReady(bot) {
    let listing;
    try {
      listing = await this.nodes.call(bot.node_id, 'fs:op', { op: 'list', botId: bot.id, path: '' }, { timeout: 20000 });
    } catch (e) {
      throw Object.assign(new Error(`Could not read the bot workspace on its node: ${e.message}`), { status: 503 });
    }
    const ignored = new Set(['.zkbot.env', '.zkbot.pid', '.zkbot-data', '.DS_Store', '__MACOSX']);
    const entries = (listing && listing.entries ? listing.entries : []).filter(e => !ignored.has(e.name));
    if (!entries.length) {
      throw Object.assign(new Error('The bot workspace is empty. Upload a ZIP archive or deploy from GitHub, then start it.'), { status: 400, code: 'EMPTY_WORKSPACE' });
    }
    if (!bot.startup_command || ['auto', 'auto-detect'].includes(String(bot.startup_command).trim())) {
      const detected = await this.detectStartupViaNode(bot);
      run(this.db, 'UPDATE bots SET startup_command=? WHERE id=?', [detected, bot.id]);
      bot.startup_command = detected;
    }
    return entries;
  }

  async start(bot, { viaRestart = false } = {}) {
    const nodeState = this.nodes.getState(bot.node_id);
    if (nodeState === 'offline' || nodeState === 'disabled') throw Object.assign(new Error('Bot node is offline or disabled'), { status: 503 });
    try {
      await this.ensureWorkspaceReady(bot);
    } catch (e) {
      this.setStatus(bot.id, 'error', { last_error: String(e.message).slice(0, 500) });
      this.appendLog(bot.id, `[zk] start blocked: ${e.message}`);
      throw Object.assign(new Error(e.message), { status: e.status || 400, code: e.code });
    }
    this.setStatus(bot.id, 'starting', { last_error: null });
    try {
      const provision = await this.nodes.call(bot.node_id, 'provision', {
        bot: this.wire(bot), env: this.envMap(bot.id), start: true,
      }, { timeout: 180000 });
      run(this.db, `UPDATE bots SET container_id=?, last_started_at=datetime('now'), updated_at=datetime('now') WHERE id=?`,
        [provision.containerId || null, bot.id]);
      this.restartState.delete(bot.id);
      if (!viaRestart) this.crashHistory.delete(bot.id);
      this.appendLog(bot.id, `[zk] container started (${provision.containerId || 'n/a'})`);
      this.emit('bot:status', { botId: bot.id, status: 'starting' });
      this.notifier.event('bot_online', {
        userId: bot.user_id, title: `${bot.name} is starting`,
        description: viaRestart ? 'The bot was restarted automatically.' : 'The bot container was started.',
        fields: [{ name: 'Bot', value: bot.name }, { name: 'Runtime', value: `${bot.runtime} ${bot.runtime_version}` }],
      });
      return { status: 'starting' };
    } catch (e) {
      this.setStatus(bot.id, 'error', { last_error: String(e.message).slice(0, 500) });
      this.appendLog(bot.id, `[zk] start failed: ${e.message}`);
      throw Object.assign(new Error(String(e.message)), { status: e.status || 500, code: e.code });
    }
  }

  async stop(bot) {
    this.restartState.delete(bot.id);
    this.crashHistory.delete(bot.id);
    await this.captureNodeLogs(bot, { tail: 200 });
    try { await this.nodes.call(bot.node_id, 'stop', { botId: bot.id }, { timeout: 60000 }); }
    catch (e) { log.warn(`stop ${bot.id}: ${e.message}`); }
    run(this.db, `UPDATE bots SET status='stopped', uptime_seconds=0, last_stopped_at=datetime('now'), updated_at=datetime('now') WHERE id=?`, [bot.id]);
    this.appendLog(bot.id, '[zk] container stopped');
    this.emit('bot:status', { botId: bot.id, status: 'stopped' });
    this.notifier.event('bot_offline', { userId: bot.user_id, title: `${bot.name} stopped`, description: 'The bot was stopped from the panel.', fields: [{ name: 'Bot', value: bot.name }] });
    return { status: 'stopped' };
  }

  async restart(bot, { viaSchedule = false } = {}) {
    this.restartState.delete(bot.id);
    this.crashHistory.delete(bot.id);
    await this.captureNodeLogs(bot, { tail: 200 });
    this.setStatus(bot.id, 'starting');
    try {
      await this.nodes.call(bot.node_id, 'restart', { bot: this.wire(bot), botId: bot.id, env: this.envMap(bot.id) }, { timeout: 120000 });
      run(this.db, `UPDATE bots SET last_started_at=datetime('now'), last_error=NULL, updated_at=datetime('now') WHERE id=?`, [bot.id]);
      this.appendLog(bot.id, `[zk] container restarted${viaSchedule ? ' by schedule' : ''}`);
      this.emit('bot:status', { botId: bot.id, status: 'starting' });
      this.notifier.event('bot_restart', { userId: bot.user_id, title: `${bot.name} restarted`, description: viaSchedule ? 'Scheduled restart executed.' : 'Restarted from the panel.', fields: [{ name: 'Bot', value: bot.name }] });
      return { status: 'starting' };
    } catch (e) {
      // Container missing entirely — bring it back up from the workspace.
      try { return await this.start(bot, { viaRestart: true }); }
      catch (e2) {
        this.setStatus(bot.id, 'error', { last_error: e2.message.slice(0, 500) });
        throw Object.assign(new Error(e2.message), { status: e2.status || 500, code: e2.code });
      }
    }
  }

  async kill(bot) {
    this.restartState.delete(bot.id);
    this.crashHistory.delete(bot.id);
    await this.captureNodeLogs(bot, { tail: 200 });
    await this.nodes.call(bot.node_id, 'kill', { botId: bot.id }, { timeout: 60000 }).catch(e => log.warn(`kill ${bot.id}: ${e.message}`));
    run(this.db, `UPDATE bots SET status='stopped', container_id=NULL, uptime_seconds=0, last_stopped_at=datetime('now'), updated_at=datetime('now') WHERE id=?`, [bot.id]);
    this.appendLog(bot.id, '[zk] container killed and removed');
    this.emit('bot:status', { botId: bot.id, status: 'stopped' });
    return { status: 'stopped' };
  }

  setStatus(botId, status, extra = {}) {
    const fields = ['status=?', "updated_at=datetime('now')"];
    const params = [status];
    for (const [k, v] of Object.entries(extra)) { fields.push(`${k}=?`); params.push(v); }
    params.push(botId);
    run(this.db, `UPDATE bots SET ${fields.join(',')} WHERE id=?`, params);
    this.emit('bot:status', { botId, status });
  }

  /** Shape required by the node agent (no secrets beyond runtime config). */
  wire(bot) {
    return {
      id: bot.id, runtime: bot.runtime, runtime_version: bot.runtime_version,
      startup_command: bot.startup_command, cpu_limit: bot.cpu_limit,
      ram_limit: bot.ram_limit, disk_limit: bot.disk_limit, name: bot.name,
    };
  }

  /* ------------------------------------------------------ supervisor -- */
  async supervise() {
    const bots = q(this.db, "SELECT * FROM bots WHERE status IN ('running','starting','crashed','error','unknown') AND node_id IS NOT NULL");
    for (const bot of bots) {
      const state = this.nodes.getState(bot.node_id);
      if (state !== 'online') { continue; }
      let info = null;
      try { info = await this.nodes.call(bot.node_id, 'inspect', { botId: bot.id }, { timeout: 15000 }); } catch (_) { continue; }
      if (info && info.running) {
        const changed = bot.status !== 'running';
        if (changed) {
          run(this.db, `UPDATE bots SET status='running', container_id=?, crash_count=crash_count, updated_at=datetime('now'), last_error=NULL WHERE id=?`,
            [info.id, bot.id]);
          this.emit('bot:status', { botId: bot.id, status: 'running' });
          this.appendLog(bot.id, `[zk] container is running (${info.id})`);
        }
        this.restartState.delete(bot.id);
        // Keep a running bot's output in the persisted log even when nobody has
        // the console open (panel restarts, later debugging, exports).
        if (Date.now() - (this.lastLogCapture.get(bot.id) || 0) > 45000) {
          this.lastLogCapture.set(bot.id, Date.now());
          this.captureNodeLogs(bot, { tail: 200 }).catch(() => {});
        }
        const started = info.startedAt ? new Date(info.startedAt).getTime() : Date.now();
        const up = Math.max(0, Math.floor((Date.now() - started) / 1000));
        run(this.db, 'UPDATE bots SET uptime_seconds=? WHERE id=?', [up, bot.id]);
        continue;
      }
      // Container is not running.
      if (bot.status === 'running' || bot.status === 'starting') {
        await this.captureNodeLogs(bot, { tail: 400 });
        const wasCrash = info && info.exitCode !== 0;
        run(this.db, `UPDATE bots SET status='crashed', crash_count=crash_count+1, uptime_seconds=0,
          last_error=?, updated_at=datetime('now') WHERE id=?`,
        [info ? `Container exited with code ${info.exitCode}${info.oomKilled ? ' (out of memory)' : ''}` : 'Container is missing', bot.id]);
        this.appendLog(bot.id, `[zk] container exited${info ? ` with code ${info.exitCode}` : ''}`);
        this.emit('bot:status', { botId: bot.id, status: 'crashed' });
        this.notifier.event('bot_crash', {
          userId: bot.user_id, title: `${bot.name} crashed`,
          description: info ? `Container exited with code ${info.exitCode}${info.oomKilled ? ' (OOM killed)' : ''}.` : 'Container disappeared from the node.',
          fields: [{ name: 'Bot', value: bot.name }, { name: 'Node', value: String(bot.node_id) }],
        });
        if (info && info.oomKilled) {
          this.notifier.event('resource_threshold', { userId: bot.user_id, title: `${bot.name} hit its memory limit`, description: `The container was OOM-killed at ${bot.ram_limit} MB.` });
        }
        if (BotService.crashShouldRestart(bot)) {
          const now = Date.now();
          const history = (this.crashHistory.get(bot.id) || []).filter(t => now - t < 10 * 60 * 1000);
          history.push(now);
          this.crashHistory.set(bot.id, history);
          if (history.length >= 3) {
            this.setStatus(bot.id, 'error', {
              last_error: `Crash loop detected: the container exited ${history.length} times in ${Math.max(1, Math.round((now - history[0]) / 60000))} minutes. Automatic restart was paused — check the console, fix the startup command or files, then start the bot manually.`,
            });
            this.appendLog(bot.id, '[zk] crash loop detected — automatic restart paused');
            this.notifier.event('bot_crash', {
              userId: bot.user_id, title: `${bot.name} is crash looping`,
              description: 'The container keeps exiting. Automatic restart was paused to protect the node.',
              fields: [{ name: 'Bot', value: bot.name }, { name: 'Exits', value: String(history.length) }],
            });
          } else {
            this.scheduleRestart(bot.id);
          }
        }
      } else if (bot.status === 'unknown') {
        // The node is back but the container is gone: reflect reality instead of
        // leaving the bot stuck in the indeterminate state.
        this.setStatus(bot.id, 'stopped', { last_error: null });
        this.appendLog(bot.id, '[zk] reconciled: bot is not running on the node');
      } else if (bot.status === 'crashed' && bot.auto_restart) {
        this.scheduleRestart(bot.id);
      }
    }
    // Retry due restarts
    for (const [botId, st] of this.restartState.entries()) {
      if (Date.now() < st.nextAt) continue;
      const bot = this.get(botId);
      if (!bot || !bot.auto_restart) { this.restartState.delete(botId); continue; }
      if (this.nodes.getState(bot.node_id) !== 'online') { st.nextAt = Date.now() + 15000; continue; }
      st.attempts++;
      if (st.attempts > 5) {
        this.restartState.delete(botId);
        this.setStatus(botId, 'error', { last_error: 'Automatic restart gave up after 5 attempts. Check the console logs.' });
        this.notifier.event('deploy_failure', { userId: bot.user_id, title: `${bot.name} could not be restarted`, description: 'Automatic restart failed 5 times in a row.' });
        continue;
      }
      try {
        await this.start(bot, { viaRestart: true });
        log.info(`Auto-restarted bot ${botId} (attempt ${st.attempts})`);
        this.appendLog(botId, `[zk] automatic restart attempt ${st.attempts}`);
      } catch (e) {
        log.warn(`Auto-restart ${botId} failed: ${e.message}`);
        st.nextAt = Date.now() + Math.min(60000, 5000 * Math.pow(2, st.attempts));
      }
    }
  }

  static crashShouldRestart(bot) {
    return Boolean(bot.auto_restart);
  }

  scheduleRestart(botId) {
    const bot = this.get(botId);
    if (!bot || !bot.auto_restart) return;
    const st = this.restartState.get(botId) || { attempts: 0, nextAt: 0 };
    if (!this.restartState.has(botId)) {
      st.nextAt = Date.now() + 1500;
      this.restartState.set(botId, st);
      this.appendLog(botId, '[zk] automatic restart scheduled');
    }
  }

  /* ----------------------------------------------------------- stats -- */
  async sampleStats() {
    const bots = q(this.db, "SELECT * FROM bots WHERE status IN ('running','starting') AND node_id IS NOT NULL");
    for (const bot of bots) {
      if (this.nodes.getState(bot.node_id) !== 'online') continue;
      try {
        const s = await this.nodes.call(bot.node_id, 'stats', { botId: bot.id }, { timeout: 20000 });
        if (!s) continue;
        run(this.db, 'INSERT INTO bot_stats(bot_id,cpu,ram,disk,net_rx,net_tx) VALUES(?,?,?,?,?,?)',
          [bot.id, s.cpu || 0, s.ram || 0, (s.disk || 0) * 1024 * 1024, s.net_rx || 0, s.net_tx || 0]);
        this.emit('bot:stats', { botId: bot.id, stats: s });
        if (s.mode === 'process' && bot.ram_limit > 0 && s.ram > bot.ram_limit * 1024 * 1024 * 1.05) {
          await this.stop(bot);
          this.setStatus(bot.id, 'error', { last_error: `Memory limit exceeded (${Math.round(s.ram / 1048576)} MB of ${bot.ram_limit} MB) — bot stopped by the process-runtime monitor.` });
          this.notifier.event('resource_threshold', { userId: bot.user_id, title: `${bot.name} exceeded its memory limit`, description: `Usage ${Math.round(s.ram / 1048576)} MB / limit ${bot.ram_limit} MB. Install Docker for hard cgroup enforcement.` });
          continue;
        }
        if (bot.disk_limit > 0 && s.disk > bot.disk_limit) {
          await this.stop(bot);
          this.setStatus(bot.id, 'error', { last_error: `Disk limit exceeded (${s.disk} MB used of ${bot.disk_limit} MB) — bot stopped.` });
          this.notifier.event('resource_threshold', { userId: bot.user_id, title: `${bot.name} exceeded its disk limit`, description: `Usage ${s.disk} MB / limit ${bot.disk_limit} MB. The bot was stopped to protect the node.` });
        }
      } catch (e) { /* node busy — retry next tick */ }
    }
    // prune old samples (keep 24h at 15s ≈ 5760 rows per bot)
    run(this.db, "DELETE FROM bot_stats WHERE created_at < datetime('now','-2 days')");
  }

  async statsHistory(botId, hours = 1) {
    return q(this.db, `SELECT cpu, ram, disk, net_rx, net_tx, created_at FROM bot_stats
      WHERE bot_id=? AND created_at > datetime('now', ?) ORDER BY created_at ASC`, [botId, `-${Number(hours) || 1} hours`]);
  }

  /* ------------------------------------------------------- schedules - */
  async runSchedules() {
    const now = new Date();
    const minuteKey = now.toISOString().slice(0, 16);
    const rows = q(this.db, 'SELECT s.*, b.status bot_status, b.node_id, b.user_id FROM schedules s JOIN bots b ON b.id=s.bot_id WHERE s.enabled=1');
    for (const row of rows) {
      if (row.last_run && row.last_run.slice(0, 16) === minuteKey) continue;
      const fields = parseCron(row.cron);
      if (!fields || !cronMatches(fields, now)) continue;
      const bot = this.get(row.bot_id);
      if (!bot) continue;
      run(this.db, 'UPDATE schedules SET last_run=? WHERE id=?', [now.toISOString(), row.id]);
      try {
        if (this.nodes.getState(bot.node_id) !== 'online') continue;
        if (row.action === 'restart') await this.restart(bot, { viaSchedule: true });
        else if (row.action === 'start' && bot.status !== 'running') await this.start(bot);
        else if (row.action === 'stop' && ['running', 'starting'].includes(bot.status)) await this.stop(bot);
        else if (row.action === 'backup') await this.createBackup(bot, bot.user_id);
        this.appendLog(bot.id, `[zk] schedule "${row.name}" executed: ${row.action}`);
      } catch (e) { log.warn(`schedule ${row.id} failed: ${e.message}`); }
    }
  }

  /* --------------------------------------------------- deployments ---- */
  appendLog(botId, line) {
    const stamped = `[${new Date().toISOString()}] ${line}`;
    const buf = this.consoleBuffers.get(botId) || [];
    buf.push(stamped);
    if (buf.length > 5000) buf.splice(0, buf.length - 5000);
    this.consoleBuffers.set(botId, buf);
    try { fs.appendFileSync(path.join(this.logDir, `${botId}.log`), stamped + '\n'); } catch (_) {}
  }

  /** Pull the container's tail into the persisted log (deduplicated), so crash
      output survives container re-creation even when no console was open. */
  async captureNodeLogs(bot, { tail = 400 } = {}) {
    if (!bot || !bot.node_id || this.nodes.getState(bot.node_id) !== 'online') return;
    try {
      const res = await this.nodes.call(bot.node_id, 'logs', { botId: bot.id, tail }, { timeout: 15000 });
      const text = String((res && res.logs) || '').replace(/\r/g, '');
      if (!text.trim()) return;
      // The tail overlaps whatever is already buffered. Skip the contiguous
      // overlap (not every repeated line) so periodic captures append only new
      // output while still keeping genuinely repeated log lines.
      const strip = (l) => l.replace(/^\[[^\]]+\]\s?/, '');
      let existing = (this.consoleBuffers.get(bot.id) || []).map(strip)
        .filter(l => l && !l.startsWith('[zk]'));
      if (!existing.length) {
        // A fresh panel process has an empty in-memory buffer; continue from the
        // persisted log so a restart does not append the whole tail again.
        try {
          const persisted = fs.readFileSync(path.join(this.logDir, `${bot.id}.log`), 'utf8');
          existing = persisted.split('\n').slice(-600).map(strip).filter(l => l && !l.startsWith('[zk]'));
        } catch (_) {}
      }
      const incoming = text.split('\n').map(l => l.trimEnd()).filter(Boolean);
      let overlap = 0;
      const max = Math.min(existing.length, incoming.length, 400);
      for (let n = max; n > 0; n--) {
        let match = true;
        for (let i = 0; i < n; i++) {
          if (existing[existing.length - n + i] !== incoming[i]) { match = false; break; }
        }
        if (match) { overlap = n; break; }
      }
      for (const line of incoming.slice(overlap).slice(-tail)) this.appendLog(bot.id, line);
    } catch (_) { /* best effort */ }
  }

  /** Stamp, buffer and persist a raw console chunk. Returns the stamped text. */
  recordOutput(botId, text) {
    const stamp = new Date().toISOString();
    const raw = String(text).replace(/\r/g, '');
    const lines = raw.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (!lines.length) return '';
    const stamped = lines.map(l => `[${stamp}] ${l}`).join('\n');
    const buf = this.consoleBuffers.get(botId) || [];
    for (const l of stamped.split('\n')) buf.push(l);
    if (buf.length > 5000) buf.splice(0, buf.length - 5000);
    this.consoleBuffers.set(botId, buf);
    try { fs.appendFileSync(path.join(this.logDir, `${botId}.log`), stamped + '\n'); } catch (_) {}
    return stamped;
  }

  bufferLogs(botId, n = 400) { return (this.consoleBuffers.get(botId) || []).slice(-n); }
  readLogFile(botId, { tail = 500, search = '' } = {}) {
    const file = path.join(this.logDir, `${botId}.log`);
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const filtered = search ? lines.filter(l => l.toLowerCase().includes(search.toLowerCase())) : lines;
    return filtered.slice(-tail);
  }

  _insertDeployment(bot, { sourceType, branch, commit }) {
    const dep = run(this.db, `INSERT INTO deployments(bot_id,status,source,branch,commit_sha,log) VALUES(?, 'running', ?, ?, ?, '')`,
      [bot.id, sourceType || bot.source_type, branch || bot.branch || 'main', commit || null]);
    const deploymentId = Number(dep.lastInsertRowid);
    this.emit('deployment:started', { botId: bot.id, deploymentId });
    this.setStatus(bot.id, 'deploying');
    return deploymentId;
  }

  /** Queue a deployment. Returns immediately with the deployment id and a promise. */
  deploy(bot, opts = {}) {
    const deploymentId = this._insertDeployment(bot, opts);
    const promise = this.executeDeployment(bot, deploymentId, opts);
    promise.catch(() => {});
    return { deploymentId, promise };
  }

  async deployAndWait(bot, opts = {}) {
    const { deploymentId, promise } = this.deploy(bot, opts);
    await promise;
    return { deploymentId, status: 'success' };
  }

  async executeDeployment(bot, deploymentId, opts = {}) {
    const { userId, sourceType, repoUrl, branch, commit, zipPath, startupCommand, viaWebhook = false } = opts;
    const started = Date.now();
    const logLines = [];
    const append = (line) => {
      logLines.push(line);
      const trimmed = logLines.join('\n').slice(-200000);
      run(this.db, 'UPDATE deployments SET log=? WHERE id=?', [trimmed, deploymentId]);
      this.emit('deployment:log', { botId: bot.id, deploymentId, line });
    };
    this._activeDeployments = this._activeDeployments || new Map();
    this._activeDeployments.set(deploymentId, append);

    try {
      if (this.nodes.getState(bot.node_id) !== 'online') throw new Error('Node is offline — deployment cancelled');
      append(`Deployment #${deploymentId} started for ${bot.name} (${bot.runtime} ${bot.runtime_version})`);
      const type = sourceType || bot.source_type;
      if (type === 'github') {
        const res = await this.nodes.call(bot.node_id, 'deploy', {
          bot: this.wire(bot), repoUrl: repoUrl || bot.repo_url, branch: branch || bot.branch,
          token: bot.github_token, deploymentId, onLog: append,
        }, { timeout: 20 * 60 * 1000 });
        append(`Commit: ${res.commit || 'unknown'} • startup: ${res.detected_startup || res.startup_command}`);
        run(this.db, 'UPDATE bots SET commit_sha=?, startup_command=CASE WHEN startup_command IS NULL OR startup_command=\'\' THEN ? ELSE startup_command END WHERE id=?',
          [res.commit || null, res.startup_command || '', bot.id]);
        if (startupCommand) run(this.db, 'UPDATE bots SET startup_command=? WHERE id=?', [startupCommand, bot.id]);
      } else if (type === 'zip') {
        if (!zipPath) throw new Error('No archive provided');
        const tmp = await files.tempDir('zkzip');
        await files.extractZip(zipPath, tmp);
        // Archives usually contain one project folder (or __MACOSX junk). Upload
        // the project itself so the startup command matches the workspace root.
        let sourceRoot = tmp;
        const top = (await fsp.readdir(tmp, { withFileTypes: true })).filter(e => !['__MACOSX', '.DS_Store'].includes(e.name));
        if (top.length === 1 && top[0].isDirectory()) sourceRoot = path.join(tmp, top[0].name);
        append('Archive extracted, uploading files to node...');
        const entries = (await this.listFilesRecursive(sourceRoot)).filter(rel => !rel.split('/').some(p => ['__MACOSX', '.DS_Store'].includes(p)));
        if (!entries.length) throw new Error('The uploaded archive is empty');
        for (const rel of entries) {
          await files.uploadFile(this.nodes, bot.node_id, bot.id, rel, await fsp.readFile(path.join(sourceRoot, rel)), (pct) => {
            if (pct === 100) append(`uploaded ${rel}`);
          });
        }
        await this.nodes.call(bot.node_id, 'fs:op', { op: 'write', botId: bot.id, path: '.zkbot.env', encoding: 'base64',
          data: Buffer.from(Object.entries(this.envMap(bot.id)).map(([k, v]) => `${k}=${v}`).join('\n') + '\n').toString('base64') });
        const detected = await this.detectStartupViaNode(bot);
        if (!bot.startup_command || startupCommand) run(this.db, 'UPDATE bots SET startup_command=? WHERE id=?', [startupCommand || detected, bot.id]);
        append(`Startup command: ${startupCommand || detected}`);
        await fsp.rm(tmp, { recursive: true, force: true });
        await fsp.rm(zipPath, { force: true });
      } else {
        append('Using existing workspace files.');
      }
      await this.captureNodeLogs(this.get(bot.id), { tail: 200 });
      append('Provisioning container...');
      const fresh = this.get(bot.id);
      const provision = await this.nodes.call(bot.node_id, 'provision', {
        bot: this.wire(fresh), env: this.envMap(bot.id), start: false,
      }, { timeout: 300000 });
      append(`Container image ready: ${provision.image}`);
      const snapshot = await this.snapshot(bot.id, deploymentId).catch(() => null);
      if (snapshot) { run(this.db, 'UPDATE deployments SET snapshot_path=? WHERE id=?', [snapshot, deploymentId]); append('Workspace snapshot saved for rollback.'); }
      append('Starting bot...');
      await this.start(fresh);
      const duration = Date.now() - started;
      run(this.db, `UPDATE deployments SET status='success', finished_at=datetime('now'), duration_ms=?, commit_sha=COALESCE(commit_sha, ?) WHERE id=?`,
        [duration, commit || null, deploymentId]);
      this.emit('deployment:finished', { botId: bot.id, deploymentId, status: 'success' });
      this.notifier.event('deploy_success', {
        userId: bot.user_id || userId, title: `${bot.name} deployed`,
        description: `Deployment #${deploymentId} completed in ${Math.round(duration / 1000)}s${viaWebhook ? ' (triggered by GitHub webhook)' : ''}.`,
        fields: [{ name: 'Bot', value: bot.name }, { name: 'Source', value: type }],
      });
      return { deploymentId, status: 'success' };
    } catch (e) {
      const message = String(e.message || e).slice(0, 1000);
      append(`ERROR: ${message}`);
      run(this.db, `UPDATE deployments SET status='failed', error=?, finished_at=datetime('now'), duration_ms=? WHERE id=?`,
        [message, Date.now() - started, deploymentId]);
      this.setStatus(bot.id, 'error', { last_error: message.slice(0, 500) });
      this.emit('deployment:finished', { botId: bot.id, deploymentId, status: 'failed', error: message });
      this.notifier.event('deploy_failure', {
        userId: bot.user_id || userId, title: `Deployment failed for ${bot.name}`, description: message,
        fields: [{ name: 'Bot', value: bot.name }, { name: 'Deployment', value: `#${deploymentId}` }],
      });
      throw Object.assign(new Error(message), { status: 500, deploymentId });
    } finally {
      this._activeDeployments.delete(deploymentId);
    }
  }

  handleDeployLog(deploymentId, line) {
    const fn = this._activeDeployments && this._activeDeployments.get(Number(deploymentId));
    if (fn) fn(String(line).slice(0, 4000));
  }

  async listFilesRecursive(dir, base = dir) {
    const out = [];
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...await this.listFilesRecursive(full, base));
      else out.push(path.relative(base, full).split(path.sep).join('/'));
    }
    return out;
  }

  async detectStartupViaNode(bot) {
    const { NodeAgent } = require('../daemon/agent');
    const entry = RUNTIMES[bot.runtime].entry;
    const res = await this.nodes.call(bot.node_id, 'fs:op', { op: 'list', botId: bot.id, path: '' }).catch(() => null);
    const names = res ? res.entries.map(e => e.name) : [];
    if (bot.runtime === 'python') {
      for (const f of ['main.py', 'bot.py', 'app.py', 'index.py', 'run.py']) if (names.includes(f)) return `python ${f}`;
      return 'python main.py';
    }
    if (names.includes('package.json')) {
      try {
        const pkg = await files.downloadFile(this.nodes, bot.node_id, bot.id, 'package.json');
        const parsed = JSON.parse(pkg.toString());
        if (parsed.scripts && parsed.scripts.start) return 'npm start';
        if (parsed.main) return `node ${parsed.main}`;
      } catch (_) {}
    }
    for (const f of ['index.js', 'bot.js', 'main.js', 'app.js', 'server.js']) if (names.includes(f)) return `node ${f}`;
    return `node ${entry}`;
  }

  /* ------------------------------------------------------ snapshots --- */
  async snapshot(botId, deploymentId) {
    const bot = this.get(botId);
    const dest = path.join(this.snapshotDir, String(botId));
    const out = path.join(dest, `deploy-${deploymentId}.tar.gz`);
    if (this.nodes.isLocal(bot.node_id)) {
      const workdir = this.nodes.agent.workdir(botId);
      await files.tarDirExcluding(workdir, out, ['.zkbot.env']);
    } else {
      const tmp = await files.tempDir('zksnap');
      await files.mirrorWorkspace(this.nodes, bot.node_id, botId, tmp);
      await files.tarDir(tmp, out);
      await fsp.rm(tmp, { recursive: true, force: true });
    }
    return out;
  }

  async rollback(bot, deploymentId) {
    const dep = one(this.db, 'SELECT * FROM deployments WHERE id=? AND bot_id=?', [deploymentId, bot.id]);
    if (!dep) throw Object.assign(new Error('Deployment not found'), { status: 404 });
    if (!dep.snapshot_path || !fs.existsSync(dep.snapshot_path)) throw Object.assign(new Error('No snapshot is available for this deployment'), { status: 409 });
    const newDep = run(this.db, "INSERT INTO deployments(bot_id,status,source,branch,commit_sha,log) VALUES(?, 'running','rollback',?,?,?)",
      [bot.id, dep.branch, dep.commit_sha, `Rolling back to deployment #${deploymentId}`]);
    const newId = Number(newDep.lastInsertRowid);
    try {
      await this.stop(bot).catch(() => {});
      await this.restoreSnapshot(bot, dep.snapshot_path);
      run(this.db, `UPDATE deployments SET status='success', finished_at=datetime('now'), log=? WHERE id=?`,
        [`Rolled back to snapshot from deployment #${deploymentId}`, newId]);
      await this.start(this.get(bot.id));
      return { deploymentId: newId, status: 'success' };
    } catch (e) {
      run(this.db, `UPDATE deployments SET status='failed', error=?, finished_at=datetime('now') WHERE id=?`, [e.message, newId]);
      throw Object.assign(new Error(e.message), { status: 500 });
    }
  }

  async restoreSnapshot(bot, tarPath) {
    const tmp = await files.tempDir('zkrestore');
    await files.extractTar(tarPath, tmp);
    if (this.nodes.isLocal(bot.node_id)) {
      const workdir = this.nodes.agent.workdir(bot.id);
      for (const entry of await fsp.readdir(workdir)) {
        if (entry === '.zkbot.env') continue;
        await fsp.rm(path.join(workdir, entry), { recursive: true, force: true });
      }
      for (const entry of await fsp.readdir(tmp)) {
        await fsp.cp(path.join(tmp, entry), path.join(workdir, entry), { recursive: true });
      }
    } else {
      const rels = await this.listFilesRecursive(tmp);
      for (const rel of rels) {
        await files.uploadFile(this.nodes, bot.node_id, bot.id, rel, await fsp.readFile(path.join(tmp, rel)));
      }
    }
    await fsp.rm(tmp, { recursive: true, force: true });
  }

  /* -------------------------------------------------------- backups --- */
  async createBackup(bot, userId) {
    const file = path.join(config.backupsDir, `bot-${bot.id}-${Date.now()}.tar.gz`);
    if (this.nodes.isLocal(bot.node_id)) {
      await files.tarDirExcluding(this.nodes.agent.workdir(bot.id), file, ['.zkbot.env']);
    } else {
      const tmp = await files.tempDir('zkbak');
      await files.mirrorWorkspace(this.nodes, bot.node_id, bot.id, tmp);
      await files.tarDir(tmp, file);
      await fsp.rm(tmp, { recursive: true, force: true });
    }
    const size = (await fsp.stat(file)).size;
    const res = run(this.db, 'INSERT INTO backups(bot_id,path,size) VALUES(?,?,?)', [bot.id, file, size]);
    const retention = Number(getSetting(this.db, 'backup_retention', '7')) || 7;
    const old = q(this.db, 'SELECT * FROM backups WHERE bot_id=? ORDER BY created_at DESC, id DESC', [bot.id]);
    for (const row of old.slice(retention)) {
      try { fs.unlinkSync(row.path); } catch (_) {}
      run(this.db, 'DELETE FROM backups WHERE id=?', [row.id]);
    }
    this.notifier.event('backup_created', { userId: bot.user_id || userId, title: `Backup created for ${bot.name}`, description: `${(size / 1024 / 1024).toFixed(2)} MB stored on the panel.` });
    return one(this.db, 'SELECT * FROM backups WHERE id=?', [Number(res.lastInsertRowid)]);
  }

  async restoreBackup(bot, backupId) {
    const b = one(this.db, 'SELECT * FROM backups WHERE id=? AND bot_id=?', [backupId, bot.id]);
    if (!b || !fs.existsSync(b.path)) throw Object.assign(new Error('Backup not found'), { status: 404 });
    await this.stop(bot).catch(() => {});
    await this.restoreSnapshot(bot, b.path);
    await this.start(this.get(bot.id));
    return { ok: true };
  }

  async deleteBackup(bot, backupId) {
    const b = one(this.db, 'SELECT * FROM backups WHERE id=? AND bot_id=?', [backupId, bot.id]);
    if (!b) return false;
    try { fs.unlinkSync(b.path); } catch (_) {}
    run(this.db, 'DELETE FROM backups WHERE id=?', [b.id]);
    return true;
  }

  /* --------------------------------------------------------- delete --- */
  async remove(bot) {
    await this.captureNodeLogs(bot, { tail: 200 });
    await this.nodes.call(bot.node_id, 'kill', { botId: bot.id }, { timeout: 60000 }).catch(() => {});
    const backups = q(this.db, 'SELECT * FROM backups WHERE bot_id=?', [bot.id]);
    for (const b of backups) { try { fs.unlinkSync(b.path); } catch (_) {} }
    const snaps = path.join(this.snapshotDir, String(bot.id));
    await fsp.rm(snaps, { recursive: true, force: true }).catch(() => {});
    run(this.db, 'DELETE FROM bots WHERE id=?', [bot.id]);
    this.consoleBuffers.delete(bot.id);
    this.lastLogCapture.delete(bot.id);
    try { fs.rmSync(path.join(this.logDir, `${bot.id}.log`), { force: true }); } catch (_) {}
    this.emit('bot:deleted', { botId: bot.id });
    return { ok: true };
  }

  /* ------------------------------------------------------ reconcile --- */
  async reconcile() {
    log.info('Reconciling bot state with node runtime...');
    const bots = q(this.db, 'SELECT * FROM bots');
    for (const bot of bots) {
      if (!bot.node_id) continue;
      if (this.nodes.getState(bot.node_id) !== 'online') {
        if (['running', 'starting'].includes(bot.status)) this.setStatus(bot.id, 'unknown');
        continue;
      }
      try {
        const info = await this.nodes.call(bot.node_id, 'inspect', { botId: bot.id }, { timeout: 10000 });
        if (info && info.running) {
          run(this.db, `UPDATE bots SET status='running', container_id=?, last_started_at=COALESCE(last_started_at, datetime('now')) WHERE id=?`, [info.id, bot.id]);
          this.appendLog(bot.id, '[zk] reconciled: container running');
        } else if (['running', 'starting', 'deploying'].includes(bot.status)) {
          run(this.db, `UPDATE bots SET status='crashed', last_error='Container not found after panel restart' WHERE id=?`, [bot.id]);
          this.appendLog(bot.id, '[zk] reconciled: container missing');
          if (bot.auto_restart) this.scheduleRestart(bot.id);
        }
      } catch (e) { log.warn(`reconcile bot ${bot.id}: ${e.message}`); }
    }
  }

  /** Re-check the bots of a node immediately after its daemon reconnects. */
  async reconcileNode(nodeId) {
    if (this.nodes.getState(nodeId) !== 'online') return;
    const bots = q(this.db, 'SELECT * FROM bots WHERE node_id=?', [nodeId]);
    for (const bot of bots) {
      let info = null;
      try { info = await this.nodes.call(nodeId, 'inspect', { botId: bot.id }, { timeout: 10000 }); } catch (_) { continue; }
      if (info && info.running) {
        if (bot.status !== 'running') {
          run(this.db, `UPDATE bots SET status='running', container_id=?, last_started_at=COALESCE(last_started_at, datetime('now')), updated_at=datetime('now') WHERE id=?`, [info.id, bot.id]);
          this.emit('bot:status', { botId: bot.id, status: 'running' });
          this.appendLog(bot.id, '[zk] node reconnected: container is running');
        }
      } else if (['running', 'starting', 'unknown'].includes(bot.status)) {
        this.setStatus(bot.id, 'stopped', { last_error: null });
        this.appendLog(bot.id, '[zk] node reconnected: container is not running');
      }
    }
  }

  emit(type, data) { try { this.onEvent(type, data); } catch (_) {} }
}

module.exports = { BotService, RUNTIMES, parseCron, cronMatches };
