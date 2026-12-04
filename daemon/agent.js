'use strict';
/**
 * ZK Node Agent — shared execution engine used by both the built-in local node
 * (inside the panel process) and standalone remote daemons.
 * Zero npm dependencies: Docker CLI + Node core only.
 *
 * Never kills hosted bots when the control connection drops: lifecycle is
 * driven exclusively by explicit requests from the panel.
 */
const { execFile } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const dns = require('dns');
const http = require('http');
const https = require('https');

const IMAGES = {
  nodejs: { '18': 'node:18-alpine', '20': 'node:20-alpine', '22': 'node:22-alpine' },
  python: { '3.10': 'python:3.10-slim', '3.11': 'python:3.11-slim', '3.12': 'python:3.12-slim' },
};
const DEFAULT_IMAGE = { nodejs: 'node:20-alpine', python: 'python:3.11-slim' };

function imageFor(runtime, version) {
  return (IMAGES[runtime] && IMAGES[runtime][version]) || DEFAULT_IMAGE[runtime] || DEFAULT_IMAGE.nodejs;
}

function exec(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, {
      timeout: opts.timeout || 60000,
      maxBuffer: opts.maxBuffer || 32 * 1024 * 1024,
      cwd: opts.cwd,
      env: opts.env,
    }, (err, stdout, stderr) => {
      if (err && !opts.ignoreError) {
        const e = new Error((stderr || err.message || '').trim() || `command failed: ${cmd}`);
        e.code = err.code; e.stdout = stdout; e.stderr = stderr;
        return reject(e);
      }
      resolve({ stdout: stdout || '', stderr: stderr || '', code: err ? (err.code || 1) : 0 });
    });
  });
}

const SECRET_PATTERNS = [
  /(gh[pousr]_[A-Za-z0-9]{20,})/g,
  /(github_pat_[A-Za-z0-9_]{20,})/g,
  /(zkn_[a-f0-9]{32,})/g,
  /(zk_[a-f0-9]{32,})/g,
  /(x-access-token:)[^@\s]+/g,
  /(Bearer\s+)[A-Za-z0-9._\-]{12,}/g,
  /((?:token|password|secret|authorization)[=:]\s*)[^\s"']+/gi,
];
function redact(text) {
  let out = String(text || '');
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, p1) => {
      if (!p1) return '***';
      if (/^(x-access-token:|Bearer\s+)$/i.test(p1)) return p1 + '***';
      if (/[:=]\s*$/.test(p1)) return p1 + '***';
      return '***';
    });
  }
  return out;
}

function safeJoin(root, rel, { allowRoot = true } = {}) {
  const raw = String(rel || '');
  if (/^([/\\]|[a-zA-Z]:)/.test(raw)) {
    const err = new Error('Absolute paths are not allowed'); err.code = 'EPATH'; throw err;
  }
  const target = path.resolve(root, '.' + path.sep + raw);
  const base = path.resolve(root);
  if (target !== base && !target.startsWith(base + path.sep)) {
    const err = new Error('Path escapes the bot workspace'); err.code = 'EPATH'; throw err;
  }
  if (!allowRoot && target === base) { const err = new Error('Operation not allowed on workspace root'); err.code = 'EPATH'; throw err; }
  return target;
}

class NodeAgent {
  constructor(options = {}) {
    this.dataDir = path.resolve(options.dataDir || path.join(os.homedir(), '.zkbot-daemon', 'bots'));
    this.version = options.version || '1.0.0';
    this.log = options.log || (() => {});
    this.dockerAvailable = false;
    this.dockerVersion = null;
    this.containers = new Map(); // botId -> {startedAt, workdir}
    fs.mkdirSync(this.dataDir, { recursive: true });
  }

  /* ---------------------------------------------------------- host ----- */
  async detectDocker() {
    try {
      const { stdout } = await exec('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 8000 });
      this.dockerVersion = stdout.trim();
      this.dockerAvailable = true;
    } catch (e) {
      this.dockerAvailable = false;
      this.dockerError = e.message;
    }
    return this.dockerAvailable;
  }

  async publicIp() {
    const services = [
      { url: 'https://api.ipify.org?format=json', json: true, key: 'ip' },
      { url: 'https://ifconfig.me/ip', plain: true },
    ];
    for (const s of services) {
      try {
        const body = await httpGet(s.url, 4000);
        const ip = s.plain ? body.trim() : (JSON.parse(body).ip || '').trim();
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || ip.includes(':')) return ip;
      } catch (_) {}
    }
    return this.localIp();
  }
  localIp() {
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces)) {
      for (const i of list || []) if (i.family === 'IPv4' && !i.internal) return i.address;
    }
    return '127.0.0.1';
  }
  async diskInfo() {
    try {
      const { stdout } = await exec('df', ['-Pk', this.dataDir]);
      const line = stdout.trim().split('\n').pop().split(/\s+/);
      return { total_mb: Math.round(Number(line[1]) / 1024), free_mb: Math.round(Number(line[3]) / 1024) };
    } catch (_) { return { total_mb: 0, free_mb: 0 }; }
  }
  async hostInfo() {
    const disk = await this.diskInfo();
    return {
      hostname: os.hostname(),
      ip: await this.publicIp(),
      platform: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      cpu_cores: os.cpus().length,
      cpu_model: (os.cpus()[0] || {}).model || 'unknown',
      ram_mb: Math.round(os.totalmem() / 1024 / 1024),
      disk_mb: disk.total_mb,
      disk_free_mb: disk.free_mb,
      uptime: Math.round(os.uptime()),
      load: os.loadavg().map(n => Math.round(n * 100) / 100),
      node_version: process.version,
      docker: this.dockerAvailable ? this.dockerVersion : null,
      dataDir: this.dataDir,
    };
  }

  /* ------------------------------------------------------ containers --- */
  name(botId) { return `zkbot-${botId}`; }
  workdir(botId) { return path.join(this.dataDir, String(botId)); }
  async ensureWorkdir(botId) { await fsp.mkdir(this.workdir(botId), { recursive: true }); return this.workdir(botId); }

  writeEnvFile(botId, env) {
    const file = path.join(this.workdir(botId), '.zkbot.env');
    const lines = Object.entries(env || {}).map(([k, v]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Invalid environment variable name: ${k}`);
      return `${k}=${String(v).replace(/\r?\n/g, '\\n')}`;
    });
    fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
    return file;
  }

  /**
   * A workspace must contain real files and a startup command that points at an
   * existing entrypoint. Starting an empty/mismatched workspace produces the
   * classic "Cannot find module /app/index.js" crash loop, so refuse it up front
   * with an actionable message.
   */
  validateWorkspace(bot) {
    const workdir = this.workdir(bot.id);
    let entries = [];
    try { entries = fs.readdirSync(workdir, { withFileTypes: true }); } catch (_) { entries = []; }
    const ignored = new Set(['.zkbot.env', '.zkbot.pid', '.zkbot-data', '.DS_Store', '__MACOSX']);
    const files = entries.filter(e => !ignored.has(e.name));
    if (!files.length) {
      const err = new Error('The bot workspace is empty. Upload a ZIP archive or deploy from GitHub before starting it.');
      err.code = 'EMPTY_WORKSPACE';
      throw err;
    }
    let startup = String(bot.startup_command || '').trim();
    if (!startup || startup === 'auto' || startup === 'auto-detect') {
      startup = this.detectStartup(workdir, bot.runtime).command;
    }
    const parts = startup.split(/\s+/).filter(Boolean);
    const bin = path.basename(parts[0] || '');
    const target = parts[1] && !parts[1].startsWith('-') ? parts[1] : null;
    if (['node', 'nodejs'].includes(bin) && target) {
      if (!fs.existsSync(path.join(workdir, target))) {
        const err = new Error(`The startup command "${startup}" points to "${target}", but that file is not in the workspace. Upload your bot files, fix the startup command, or redeploy.`);
        err.code = 'STARTUP_MISSING';
        throw err;
      }
    }
    if (['python', 'python3'].includes(bin) && target) {
      if (!fs.existsSync(path.join(workdir, target))) {
        const err = new Error(`The startup command "${startup}" points to "${target}", but that file is not in the workspace. Upload your bot files, fix the startup command, or redeploy.`);
        err.code = 'STARTUP_MISSING';
        throw err;
      }
    }
    if (bin === 'npm' && !fs.existsSync(path.join(workdir, 'package.json'))) {
      const err = new Error('The startup command uses npm, but the workspace has no package.json. Upload the full project or set a different startup command.');
      err.code = 'STARTUP_MISSING';
      throw err;
    }
    return { startup, fileCount: files.length };
  }

  async imageExists(image) {
    const { code } = await exec('docker', ['image', 'inspect', image], { ignoreError: true, timeout: 20000 });
    return code === 0;
  }

  /**
   * Provision the container definition: pulls image, prepares volumes/env.
   * Does not start unless `start` is true.
   */
  async provision({ bot, env, start = false }) {
    if (!this.dockerAvailable && !(await this.detectDocker())) {
      throw new Error(`Docker is not available on this node${this.dockerError ? `: ${this.dockerError}` : ''}`);
    }
    await this.ensureWorkdir(bot.id);
    this.writeEnvFile(bot.id, env || {});
    const ready = this.validateWorkspace(bot);
    if (!bot.startup_command || ['auto', 'auto-detect'].includes(String(bot.startup_command).trim())) {
      bot.startup_command = ready.startup;
    }
    const image = imageFor(bot.runtime, bot.runtime_version);
    if (!(await this.imageExists(image))) {
      this.log(`Pulling image ${image} for bot ${bot.id}`);
      const r = await exec('docker', ['pull', image], { timeout: 10 * 60 * 1000, ignoreError: true, maxBuffer: 8 * 1024 * 1024 });
      if (r.code !== 0) throw new Error(`Failed to pull image ${image}: ${(r.stderr || r.stdout).slice(0, 500)}`);
    }
    if (start) return this.createAndStart({ bot, image });
    await this.remove(bot.id);
    return { provisioned: true, image, workdir: this.workdir(bot.id) };
  }

  async createAndStart({ bot, image }) {
    const ready = this.validateWorkspace(bot);
    await this.remove(bot.id);
    const workdir = this.workdir(bot.id);
    const startup = String(bot.startup_command || '').trim() || ready.startup;
    const mem = Math.max(64, Number(bot.ram_limit) || 256);
    const cpus = Math.min(4, Math.max(0.1, (Number(bot.cpu_limit) || 50) / 100));
    const args = [
      'run', '-d', '--name', this.name(bot.id),
      '--label', `zk.bot=${bot.id}`, '--label', 'zk.managed=1',
      '--cpus', String(cpus), '--memory', `${mem}m`, '--memory-swap', `${mem}m`,
      '--pids-limit', '256', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
      '--restart', 'no', '-w', '/app',
      '-v', `${workdir}:/app`,
      '--log-driver', 'json-file', '--log-opt', 'max-size=10m', '--log-opt', 'max-file=3',
      '-e', 'HOME=/app', '-e', 'NODE_ENV=production', '-e', 'PYTHONUNBUFFERED=1', '-e', `ZK_BOT_ID=${bot.id}`,
      '--env-file', path.join(workdir, '.zkbot.env'),
    ];
    // Storage quota (best effort; requires overlay2 + xfs pquota on host)
    if (Number(bot.disk_limit) > 0) args.push('--storage-opt', `size=${Math.max(64, Number(bot.disk_limit))}m`);
    args.push(image, 'sh', '-c', startup);
    try {
      await exec('docker', args, { timeout: 180000 });
    } catch (e) {
      // Retry without storage quota if the driver does not support it.
      const msg = String(e.message || '');
      if (/storage-opt|quota/i.test(msg)) {
        const idx = args.indexOf('--storage-opt');
        args.splice(idx, 2);
        await exec('docker', args, { timeout: 180000 });
      } else {
        throw new Error(`Container start failed: ${redact(msg).slice(0, 800)}`);
      }
    }
    const { stdout } = await exec('docker', ['inspect', '-f', '{{.Id}}', this.name(bot.id)]);
    this.containers.set(Number(bot.id), { startedAt: Date.now(), workdir });
    return { containerId: stdout.trim().slice(0, 12), image, started_at: new Date().toISOString() };
  }

  async start({ bot }) {
    if (!this.dockerAvailable && !(await this.detectDocker())) throw new Error('Docker is not available on this node');
    const info = await this.inspect(bot.id);
    if (info && info.running) return { alreadyRunning: true, ...info };
    // Recreate rather than `docker start`: startup command, env file and limits
    // may have changed (or been wrong) since the previous container was made.
    await this.ensureWorkdir(bot.id);
    return this.createAndStart({ bot, image: imageFor(bot.runtime, bot.runtime_version) });
  }

  async stop({ botId, timeout = 10 }) {
    await exec('docker', ['stop', '-t', String(timeout), this.name(botId)], { timeout: (timeout + 20) * 1000, ignoreError: true });
    this.containers.delete(Number(botId));
    return { stopped: true };
  }
  async restart({ bot }) {
    // Recreate instead of `docker restart` so env files and resource limits are re-applied.
    await this.ensureWorkdir(bot.id);
    return this.createAndStart({ bot, image: imageFor(bot.runtime, bot.runtime_version) });
  }
  async kill({ botId }) {
    await this.remove(botId);
    return { killed: true };
  }
  async remove(botId) {
    await exec('docker', ['rm', '-f', this.name(botId)], { timeout: 30000, ignoreError: true });
    this.containers.delete(Number(botId));
  }

  async inspect(botId) {
    const { code, stdout } = await exec('docker', ['inspect', this.name(botId)], { ignoreError: true, timeout: 15000 });
    if (code !== 0) return null;
    try {
      const [c] = JSON.parse(stdout);
      const st = c.State || {};
      return {
        id: String(c.Id || '').slice(0, 12),
        running: Boolean(st.Running),
        status: st.Status || 'unknown',
        exitCode: st.ExitCode,
        oomKilled: Boolean(st.OOMKilled),
        startedAt: st.StartedAt,
        finishedAt: st.FinishedAt,
        image: c.Config ? c.Config.Image : null,
      };
    } catch (_) { return null; }
  }

  async listManaged() {
    const { stdout } = await exec('docker', ['ps', '-a', '--filter', 'label=zk.managed=1', '--format', '{{.Names}}|{{.State}}|{{.ID}}'], { ignoreError: true });
    return stdout.trim().split('\n').filter(Boolean).map(l => {
      const [name, state, id] = l.split('|');
      return { name, state, id, botId: Number(String(name).replace('zkbot-', '')) };
    });
  }

  async stats({ botId }) {
    const name = this.name(botId);
    const { code, stdout } = await exec('docker', ['stats', '--no-stream', '--format', '{{json .}}', name], { timeout: 20000, ignoreError: true });
    let stats = null;
    if (code === 0 && stdout.trim()) {
      try {
        const s = JSON.parse(stdout.trim().split('\n').pop());
        const parseBytes = (v) => {
          const m = String(v || '0').match(/([\d.]+)\s*([KMGT]?i?B)?/i);
          if (!m) return 0;
          const unit = (m[2] || 'B').toUpperCase().replace('I', '');
          return parseFloat(m[1]) * ({ B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }[unit] || 1);
        };
        stats = {
          cpu: Math.round((parseFloat(String(s.CPUPerc || '0').replace('%', '')) || 0) * 10) / 10,
          ram: parseBytes((s.MemUsage || '0 / 0').split('/')[0]),
          ram_limit: parseBytes((s.MemUsage || '0 / 0').split('/')[1]),
          net_rx: parseBytes((s.NetIO || '0 / 0').split('/')[0]),
          net_tx: parseBytes((s.NetIO || '0 / 0').split('/')[1]),
          pids: parseInt(s.PIDs || '0', 10) || 0,
        };
      } catch (_) {}
    }
    try {
      const du = await exec('du', ['-sm', this.workdir(botId)]);
      stats = stats || {};
      stats.disk = parseInt(du.stdout.trim(), 10) || 0;
    } catch (_) {}
    return stats;
  }

  async logs({ botId, tail = 300 }) {
    const info = await this.inspect(botId);
    if (!info) return { logs: '', missing: true };
    const { stdout, stderr } = await exec('docker', ['logs', '--tail', String(tail), this.name(botId)], { timeout: 30000, ignoreError: true, maxBuffer: 8 * 1024 * 1024 });
    return { logs: `${stdout}${stderr}`, missing: false };
  }

  /**
   * Live log stream that follows the bot across container re-creations.
   * It waits for a container to exist instead of dumping docker CLI errors such
   * as "No such container" into the user's console, and it re-attaches after an
   * automatic restart so the terminal keeps working.
   */
  streamLogs({ botId, tail = 200, onChunk, onEnd }) {
    const { spawn } = require('child_process');
    let stopped = false;
    let child = null;
    let timer = null;
    const seen = new Set();
    let waitedForContainer = false;
    const emit = (b) => { if (!stopped) { try { onChunk(b.toString()); } catch (_) {} } };
    const finish = (reason) => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      try { child && child.kill('SIGTERM'); } catch (_) {}
      try { onEnd && onEnd(reason); } catch (_) {}
    };
    const tick = async () => {
      if (stopped) return;
      const info = await this.inspect(botId).catch(() => null);
      // Wait until the panel creates the container.
      if (!info) { waitedForContainer = true; timer = setTimeout(tick, 1000); return; }
      // Follow this container once; after it exits, wait for the replacement.
      if (seen.has(info.id) && !info.running) { timer = setTimeout(tick, 1200); return; }
      // A container created while we were waiting (or a replacement after a
      // restart) is new output: replay its start. An already-running container
      // is followed from the current position because history was replayed.
      const followTail = waitedForContainer || seen.size > 0 ? Math.max(tail, 200) : tail;
      seen.add(info.id);
      const proc = spawn('docker', ['logs', '-f', '--tail', String(followTail), this.name(botId)], { stdio: ['ignore', 'pipe', 'pipe'] });
      child = proc;
      const filter = (b) => {
        const text = b.toString();
        if (/No such container|Error response from daemon/i.test(text)) return;
        emit(text);
      };
      proc.stdout.on('data', filter);
      proc.stderr.on('data', filter);
      proc.on('error', () => {});
      proc.on('close', () => {
        if (stopped) return;
        timer = setTimeout(tick, 1200);
      });
    };
    tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
      try { child && child.kill('SIGTERM'); } catch (_) {}
      try { onEnd && onEnd('stream closed'); } catch (_) {}
    };
  }

  async command({ botId, command }) {
    const info = await this.inspect(botId);
    if (!info) throw new Error('This bot has no container yet. Start it first, then run console commands.');
    if (!info.running) throw new Error('The bot container is not running. Start it before running console commands.');
    const { stdout, stderr, code } = await exec('docker', ['exec', this.name(botId), 'sh', '-c', String(command)], { timeout: 30000, ignoreError: true });
    return { stdout: redact(stdout), stderr: redact(stderr), code };
  }

  /* ---------------------------------------------------------- files ---- */
  async fsOp(op) {
    const root = this.workdir(op.botId);
    await fsp.mkdir(root, { recursive: true });
    const { op: action } = op;
    switch (action) {
      case 'list': {
        const dir = safeJoin(root, op.path || '');
        const entries = await fsp.readdir(dir, { withFileTypes: true });
        const out = [];
        for (const e of entries) {
          const full = path.join(dir, e.name);
          let size = 0, mtime = null;
          try { const st = await fsp.stat(full); size = st.size; mtime = st.mtime.toISOString(); } catch (_) {}
          out.push({ name: e.name, type: e.isDirectory() ? 'dir' : 'file', size, mtime });
        }
        return { path: op.path || '', entries: out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1)) };
      }
      case 'read': {
        const file = safeJoin(root, op.path);
        const st = await fsp.stat(file);
        if (st.isDirectory()) throw new Error('Path is a directory');
        if (st.size > 2 * 1024 * 1024) {
          const offset = Math.max(0, Number(op.offset) || 0);
          const length = Math.min(Number(op.length) || 64 * 1024, 64 * 1024);
          const fh = await fsp.open(file, 'r');
          const buf = Buffer.alloc(Math.min(length, Math.max(0, st.size - offset)));
          await fh.read(buf, 0, buf.length, offset);
          await fh.close();
          return { size: st.size, offset, length: buf.length, data: buf.toString('base64'), encoding: 'base64', eof: offset + buf.length >= st.size };
        }
        return { size: st.size, data: await fsp.readFile(file, 'utf8'), encoding: 'utf8', text: true };
      }
      case 'write': {
        const file = safeJoin(root, op.path);
        await fsp.mkdir(path.dirname(file), { recursive: true });
        if (op.encoding === 'base64') {
          const buf = Buffer.from(String(op.data || ''), 'base64');
          const offset = Number(op.offset) || 0;
          if (offset > 0) {
            const fh = await fsp.open(file, fs.constants.O_WRONLY | fs.constants.O_CREAT);
            await fh.write(buf, 0, buf.length, offset);
            await fh.close();
          } else {
            await fsp.writeFile(file, buf);
          }
          return { written: buf.length, offset };
        }
        if (op.offset > 0) await fsp.appendFile(file, String(op.data || ''));
        else await fsp.writeFile(file, String(op.data || ''));
        return { written: String(op.data || '').length };
      }
      case 'mkdir': { await fsp.mkdir(safeJoin(root, op.path), { recursive: true }); return { ok: true }; }
      case 'rename': { await fsp.rename(safeJoin(root, op.path), safeJoin(root, op.to)); return { ok: true }; }
      case 'delete': {
        const target = safeJoin(root, op.path, { allowRoot: false });
        await fsp.rm(target, { recursive: true, force: true });
        return { ok: true };
      }
      case 'usage': {
        const { stdout } = await exec('du', ['-sm', root], { ignoreError: true });
        return { mb: parseInt(stdout.trim(), 10) || 0 };
      }
      default: throw new Error(`Unknown fs op: ${action}`);
    }
  }

  /* ------------------------------------------------------ deployment -- */
  async deploy({ bot, repoUrl, branch, token, onLog }) {
    const log = (m) => { try { onLog && onLog(redact(m)); } catch (_) {} };
    const workdir = await this.ensureWorkdir(bot.id);
    if (!repoUrl || !/^https?:\/\/|^git@/.test(repoUrl)) throw new Error('Invalid GitHub repository URL');
    const tmp = path.join(this.dataDir, `.clone-${bot.id}-${Date.now()}`);
    const authUrl = token
      ? repoUrl.replace(/^https:\/\//, `https://x-access-token:${encodeURIComponent(token)}@`)
      : repoUrl;
    try {
      log(`Cloning ${repoUrl.replace(/\/\/[^@]+@/, '//')} (branch: ${branch || 'main'})`);
      const cloneArgs = ['clone', '--depth', '1', '--single-branch'];
      if (branch) cloneArgs.push('--branch', branch);
      cloneArgs.push(authUrl, tmp);
      const r = await exec('git', cloneArgs, { timeout: 5 * 60 * 1000, ignoreError: true, maxBuffer: 8 * 1024 * 1024 });
      log(r.stdout + r.stderr);
      if (r.code !== 0) throw new Error(`git clone failed: ${redact((r.stderr || r.stdout).split('\n').slice(-4).join(' '))}`);
      const sha = (await exec('git', ['-C', tmp, 'rev-parse', 'HEAD'], { ignoreError: true })).stdout.trim();
      // Copy repo into workspace preserving runtime data directory (.zkbot-data) and env file.
      const preserved = ['.zkbot.env'];
      for (const entry of await fsp.readdir(tmp)) {
        if (preserved.includes(entry)) continue;
        const target = path.join(workdir, entry);
        await fsp.rm(target, { recursive: true, force: true });
        await fsp.cp(path.join(tmp, entry), target, { recursive: true });
      }
      await fsp.rm(tmp, { recursive: true, force: true });
      log(`Checked out ${sha.slice(0, 10)}`);
      const detected = this.detectStartup(workdir, bot.runtime);
      const startup = (bot.startup_command && bot.startup_command.trim()) || detected.command;
      if (!bot.startup_command || bot.startup_command.trim() === '' || bot.startup_command === 'auto') log(`Detected startup command: ${startup}`);
      const image = imageFor(bot.runtime, bot.runtime_version);
      const install = bot.runtime === 'python'
        ? (fs.existsSync(path.join(workdir, 'requirements.txt')) ? 'pip install --no-cache-dir -r requirements.txt' : null)
        : (fs.existsSync(path.join(workdir, 'package.json')) ? 'npm install --omit=dev --no-audit --no-fund' : null);
      if (install) {
        log(`Installing dependencies: ${install}`);
        const ir = await exec('docker', ['run', '--rm', '--network', 'bridge',
          '--memory', `${Math.max(256, Number(bot.ram_limit) || 256)}m`, '--cpus', '1', '--pids-limit', '512',
          '-v', `${workdir}:/app`, '-w', '/app', '-e', 'HOME=/app',
          image, 'sh', '-c', install], { timeout: 15 * 60 * 1000, ignoreError: true, maxBuffer: 16 * 1024 * 1024 });
        const out = redact((ir.stdout + ir.stderr).trim());
        log(out.slice(-4000));
        if (ir.code !== 0) throw new Error(`Dependency installation failed (exit ${ir.code})`);
      } else {
        log('No dependency manifest found — skipping install.');
      }
      log('Deployment prepared successfully.');
      return { ok: true, commit: sha, startup_command: startup, detected_startup: detected.command };
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  detectStartup(workdir, runtime) {
    try {
      if (runtime === 'nodejs') {
        const pkgPath = path.join(workdir, 'package.json');
        if (fs.existsSync(pkgPath)) {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
          if (pkg.scripts && pkg.scripts.start) return { command: 'npm start', source: 'package.json scripts.start' };
          if (pkg.main) return { command: `node ${pkg.main}`, source: 'package.json main' };
        }
        for (const f of ['index.js', 'bot.js', 'main.js', 'app.js', 'server.js']) {
          if (fs.existsSync(path.join(workdir, f))) return { command: `node ${f}`, source: f };
        }
        return { command: 'node index.js', source: 'default' };
      }
      for (const f of ['main.py', 'bot.py', 'app.py', 'index.py', 'run.py']) {
        if (fs.existsSync(path.join(workdir, f))) return { command: `python ${f}`, source: f };
      }
      return { command: 'python main.py', source: 'default' };
    } catch (_) { return { command: runtime === 'python' ? 'python main.py' : 'node index.js', source: 'fallback' }; }
  }

  async images() {
    const { stdout } = await exec('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}|{{.Size}}|{{.CreatedSince}}'], { ignoreError: true });
    const used = new Set(Object.values(IMAGES).flatMap(v => Object.values(v)));
    return stdout.trim().split('\n').filter(Boolean).map(line => {
      const [ref, size, created] = line.split('|');
      return { ref, size, created, runtimeImage: used.has(ref) };
    });
  }

  async hostMetrics() { return this.hostInfo(); }
}

/**
 * Development fallback when Docker is unavailable (e.g. restricted sandboxes).
 * Same interface as NodeAgent, but isolation is best-effort only: do not use
 * this mode for untrusted workloads. The panel surfaces this clearly.
 */
class ProcessAgent extends NodeAgent {
  constructor(options = {}) {
    super(options);
    this.mode = 'process';
    this.procs = new Map();
    this.adoptRunning();
  }
  pidFile(botId) { return path.join(this.workdir(botId), '.zkbot.pid'); }
  botLogFile(botId) { return path.join(this.dataDir, '.state', `${botId}.log`); }
  /** Re-adopt bots that survived a daemon restart (detached process groups). */
  adoptRunning() {
    let entries = [];
    try { entries = fs.readdirSync(this.dataDir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const botId = Number(entry.name);
      if (!Number.isInteger(botId)) continue;
      const file = this.pidFile(botId);
      try {
        const { pid, startedAt } = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!pid) continue;
        process.kill(pid, 0);
        const cwd = fs.readlinkSync(`/proc/${pid}/cwd`).replace(/\s*\(deleted\)$/, '');
        if (path.resolve(cwd) !== path.resolve(this.workdir(botId))) { fs.rmSync(file, { force: true }); continue; }
        this.procs.set(botId, { child: { pid }, logs: [], listeners: new Set(), exited: null, startedAt: startedAt || Date.now(), adopted: true, logFile: this.botLogFile(botId) });
      } catch (_) { try { fs.rmSync(file, { force: true }); } catch (__) {} }
    }
  }
  async detectDocker() {
    this.dockerAvailable = false;
    this.dockerVersion = null;
    this.dockerError = this.dockerError || 'Docker is not installed on this node';
    return false;
  }
  async provision({ bot, env, start = false }) {
    await this.ensureWorkdir(bot.id);
    this.writeEnvFile(bot.id, env || {});
    const ready = this.validateWorkspace(bot);
    if (!bot.startup_command || ['auto', 'auto-detect'].includes(String(bot.startup_command).trim())) {
      bot.startup_command = ready.startup;
    }
    await this.stop({ botId: bot.id });
    if (start) return this.createAndStart({ bot });
    return { provisioned: true, image: 'host-process (no Docker)', workdir: this.workdir(bot.id) };
  }
  envFor(botId) {
    const env = { ...process.env, HOME: this.workdir(botId), NODE_ENV: 'production', PYTHONUNBUFFERED: '1', ZK_BOT_ID: String(botId) };
    const file = path.join(this.workdir(botId), '.zkbot.env');
    if (fs.existsSync(file)) {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
        if (m) env[m[1]] = m[2];
      }
    }
    return env;
  }
  spawnBot(bot) {
    const workdir = this.workdir(bot.id);
    fs.mkdirSync(workdir, { recursive: true });
    const ready = this.validateWorkspace(bot);
    const startup = String(bot.startup_command || '').trim() || ready.startup;
    // Hard memory limits are only possible in the Docker runtime. In fallback mode the
    // panel monitors usage and stops bots that exceed their limit (see sampleStats).
    const wrapped = `exec ${startup}`;
    const child = require('child_process').spawn('sh', ['-c', wrapped], {
      cwd: workdir, env: this.envFor(bot.id), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const logFile = this.botLogFile(bot.id);
    try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); } catch (_) {}
    let logFd = null;
    try { logFd = fs.openSync(logFile, 'a'); } catch (_) {}
    const rec = { child, logs: [], listeners: new Set(), exited: null, startedAt: Date.now(), logFile, logFd };
    const push = (buf) => {
      const text = buf.toString();
      rec.logs.push(text);
      if (rec.logs.length > 800) rec.logs.shift();
      if (logFd !== null) { try { fs.writeSync(logFd, text); } catch (_) {} }
      for (const fn of rec.listeners) { try { fn(text); } catch (_) {} }
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('exit', (code, signal) => {
      rec.exited = { code, signal };
      if (logFd !== null) { try { fs.closeSync(logFd); } catch (_) {} rec.logFd = null; }
      try { fs.rmSync(this.pidFile(bot.id), { force: true }); } catch (_) {}
      for (const fn of rec.listeners) { try { fn(`[process exited code=${code} signal=${signal}]\n`); } catch (_) {} }
    });
    this.procs.set(Number(bot.id), rec);
    try { fs.writeFileSync(this.pidFile(bot.id), JSON.stringify({ pid: child.pid, startedAt: rec.startedAt }), { mode: 0o600 }); } catch (_) {}
    return rec;
  }
  async createAndStart({ bot }) { this.spawnBot(bot); return { containerId: `proc-${bot.id}`, image: 'host-process' }; }
  async start({ bot }) {
    const rec = this.procs.get(Number(bot.id));
    if (rec && !rec.exited) return { alreadyRunning: true };
    await this.ensureWorkdir(bot.id);
    this.spawnBot(bot);
    return { started: true };
  }
  async stop({ botId }) {
    const rec = this.procs.get(Number(botId));
    if (rec && !rec.exited) {
      try { process.kill(-rec.child.pid, 'SIGTERM'); } catch (_) { try { rec.child.kill('SIGTERM'); } catch (_) {} }
      await new Promise(r => setTimeout(r, 600));
      if (!rec.exited) { try { process.kill(-rec.child.pid, 'SIGKILL'); } catch (_) {} }
    }
    this.procs.delete(Number(botId));
    try { fs.rmSync(this.pidFile(botId), { force: true }); } catch (_) {}
    return { stopped: true };
  }
  async restart({ bot }) { await this.stop({ botId: bot.id }); this.spawnBot(bot); return { restarted: true }; }
  async kill({ botId }) { await this.stop({ botId }); return { killed: true }; }
  async remove(botId) { await this.stop({ botId }); }
  async inspect(botId) {
    const rec = this.procs.get(Number(botId));
    if (!rec) return null;
    return { id: `proc-${botId}`, running: !rec.exited, status: rec.exited ? 'exited' : 'running',
      exitCode: rec.exited ? rec.exited.code : null, oomKilled: false,
      startedAt: new Date(rec.startedAt).toISOString(), finishedAt: rec.exited ? new Date().toISOString() : null, image: 'host-process' };
  }
  async listManaged() {
    return [...this.procs.entries()].map(([botId, rec]) => ({ name: `zkbot-${botId}`, state: rec.exited ? 'exited' : 'running', id: `proc-${botId}`, botId }));
  }
  async stats({ botId }) {
    const rec = this.procs.get(Number(botId));
    if (!rec || rec.exited) return null;
    let cpu = 0, ram = 0;
    try {
      const { stdout } = await exec('ps', ['-o', 'rss=,%cpu=', '-p', String(rec.child.pid)]);
      const [rss, c] = stdout.trim().split(/\s+/).map(Number);
      ram = (rss || 0) * 1024; cpu = c || 0;
    } catch (_) {}
    let disk = 0;
    try { disk = parseInt((await exec('du', ['-sm', this.workdir(botId)], { ignoreError: true })).stdout, 10) || 0; } catch (_) {}
    return { cpu, ram, ram_limit: (Number(rec.botRam) || 0) * 1024 * 1024, net_rx: 0, net_tx: 0, pids: 1, disk, mode: 'process' };
  }
  async logs({ botId, tail = 300 }) {
    const rec = this.procs.get(Number(botId));
    if (!rec) return { logs: '' };
    const file = rec.logFile || this.botLogFile(botId);
    try {
      const st = fs.statSync(file);
      const start = Math.max(0, st.size - 256 * 1024);
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      return { logs: buf.toString('utf8').split('\n').slice(-Math.max(1, tail)).join('\n') };
    } catch (_) {
      return { logs: rec.logs.slice(-tail).join('') };
    }
  }
  streamLogs({ botId, tail = 200, onChunk, onEnd }) {
    // Follow the bot across process restarts; wait quietly while it is stopped
    // instead of ending the stream with an internal message.
    let stopped = false;
    let followPos = 0;
    let followTimer = null;
    let rec = null;
    let listener = null;
    let timer = null;
    const streamStartedAt = Date.now();
    const attach = () => {
      if (stopped) return;
      const current = this.procs.get(Number(botId));
      if (!current) { timer = setTimeout(attach, 1000); return; }
      if (rec === current) { timer = setTimeout(attach, 1000); return; }
      if (rec && listener) rec.listeners.delete(listener);
      rec = current;
      listener = (t) => { if (!stopped) { try { onChunk(t); } catch (_) {} } };
      rec.listeners.add(listener);
      if (rec.adopted) {
        // The process outlived a panel restart: follow its output file instead
        // of the (now closed) stdio pipes.
        const file = rec.logFile || this.botLogFile(botId);
        let size = 0;
        try { size = fs.statSync(file).size; } catch (_) {}
        // The panel already delivered persisted history; only follow new bytes.
        followPos = size;
        if (followTimer) clearInterval(followTimer);
        followTimer = setInterval(() => {
          if (stopped) return;
          try {
            const now = fs.statSync(file).size;
            if (now <= followPos) return;
            const fd = fs.openSync(file, 'r');
            const buf = Buffer.alloc(now - followPos);
            fs.readSync(fd, buf, 0, buf.length, followPos);
            fs.closeSync(fd);
            followPos = now;
            try { onChunk(buf.toString()); } catch (_) {}
          } catch (_) {}
        }, 700);
      } else if (tail > 0 || rec.startedAt >= streamStartedAt - 500) {
        // Output from a process that started after this stream (deploy/restart)
        // is new and must be replayed; an already-running process is followed
        // from now because the panel replayed its history.
        const initial = rec.logs.slice(-Math.max(tail, 200)).join('');
        if (initial) { try { onChunk(initial); } catch (_) {} }
      }
      timer = setTimeout(attach, 1000);
    };
    attach();
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearInterval(followTimer);
      if (rec && listener) rec.listeners.delete(listener);
      try { onEnd && onEnd('stream closed'); } catch (_) {}
    };
  }
  async command() {
    throw new Error('Console commands require the Docker runtime (this node is using the development process fallback)');
  }
  async images() { return []; }
  async deploy({ bot, repoUrl, branch, token, onLog }) {
    const log = (m) => { try { onLog && onLog(redact(m)); } catch (_) {} };
    const workdir = await this.ensureWorkdir(bot.id);
    const tmp = path.join(this.dataDir, `.clone-${bot.id}-${Date.now()}`);
    const authUrl = token ? repoUrl.replace(/^https:\/\//, `https://x-access-token:${encodeURIComponent(token)}@`) : repoUrl;
    try {
      log(`Cloning ${repoUrl.replace(/\/\/[^@]+@/, '//')} (branch: ${branch || 'main'}) — process fallback mode`);
      const args = ['clone', '--depth', '1', '--single-branch'];
      if (branch) args.push('--branch', branch);
      args.push(authUrl, tmp);
      const r = await exec('git', args, { timeout: 5 * 60 * 1000, ignoreError: true });
      log(r.stdout + r.stderr);
      if (r.code !== 0) throw new Error(`git clone failed: ${redact((r.stderr || r.stdout).split('\n').slice(-3).join(' '))}`);
      const sha = (await exec('git', ['-C', tmp, 'rev-parse', 'HEAD'], { ignoreError: true })).stdout.trim();
      for (const entry of await fsp.readdir(tmp)) {
        if (entry === '.git' || entry === '.zkbot.env') continue;
        const target = path.join(workdir, entry);
        await fsp.rm(target, { recursive: true, force: true });
        await fsp.cp(path.join(tmp, entry), target, { recursive: true });
      }
      const detected = this.detectStartup(workdir, bot.runtime);
      let install = null;
      if (bot.runtime === 'python' && fs.existsSync(path.join(workdir, 'requirements.txt'))) install = 'python3 -m pip install --user --no-cache-dir -r requirements.txt';
      if (bot.runtime === 'nodejs' && fs.existsSync(path.join(workdir, 'package.json'))) install = 'npm install --omit=dev --no-audit --no-fund';
      if (install) {
        log(`Installing dependencies: ${install}`);
        const ir = await exec('sh', ['-c', install], { cwd: workdir, timeout: 10 * 60 * 1000, ignoreError: true, maxBuffer: 16 * 1024 * 1024 });
        log(redact((ir.stdout + ir.stderr).slice(-3000)));
        if (ir.code !== 0) throw new Error('Dependency installation failed');
      }
      log('Deployment prepared successfully.');
      return { ok: true, commit: sha, startup_command: detected.command, detected_startup: detected.source };
    } finally { await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {}); }
  }
}

function httpGet(url, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { timeout }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 65536) req.destroy(); });
      res.on('end', () => resolve(data));
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

module.exports = { NodeAgent, ProcessAgent, imageFor, IMAGES, redact, safeJoin, exec };
