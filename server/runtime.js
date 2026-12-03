'use strict';
/**
 * Execution runtime abstraction.
 *  - DockerRuntime: isolated containers (production, preferred)
 *  - ProcessRuntime: plain child processes (dev fallback when Docker is absent)
 * Both expose the same async API used by the local node service.
 */
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const config = require('./config');
const log = require('./logger');

const IMAGES = {
  nodejs: { '18': 'node:18-alpine', '20': 'node:20-alpine', '22': 'node:22-alpine' },
  python: { '3.10': 'python:3.10-slim', '3.11': 'python:3.11-slim', '3.12': 'python:3.12-slim' },
};

function imageFor(runtime, version) {
  const set = IMAGES[runtime] || IMAGES.nodejs;
  return set[version] || Object.values(set)[0];
}

function exec(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: opts.timeout || 60000, maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err && !opts.ignoreError) return reject(Object.assign(new Error(stderr || err.message), { code: err.code, stdout, stderr }));
      resolve({ stdout: stdout || '', stderr: stderr || '', code: err ? err.code : 0 });
    });
  });
}

class DockerRuntime {
  constructor() { this.kind = 'docker'; this.version = null; this.available = false; }

  async detect() {
    try {
      const { stdout } = await exec('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 8000 });
      this.version = stdout.trim();
      await exec('docker', ['info'], { timeout: 8000 });
      this.available = true;
    } catch (e) { this.available = false; this.error = e.message; }
    return this.available;
  }

  containerName(botId) { return `${config.containerPrefix}-${botId}`; }

  async imageExists(image) {
    const { code } = await exec('docker', ['image', 'inspect', image], { ignoreError: true });
    return code === 0;
  }
  async pullImage(image, onLog = () => {}) {
    onLog(`Pulling runtime image ${image}...`);
    const r = await exec('docker', ['pull', image], { timeout: 10 * 60 * 1000, ignoreError: true });
    onLog(r.stdout.trim() || r.stderr.trim());
    return r.code === 0;
  }

  async ensureContainer(bot, { workdir, startup, onLog = () => {} }) {
    const name = this.containerName(bot.id);
    await this.removeContainer(bot.id);
    const image = imageFor(bot.runtime, bot.runtime_version);
    if (!(await this.imageExists(image))) {
      const ok = await this.pullImage(image, onLog);
      if (!ok) throw new Error(`Unable to pull runtime image ${image}. Run: docker pull ${image}`);
    }
    const envFile = path.join(workdir, '.zkbot.env');
    const args = [
      'run', '-d', '--name', name,
      '--label', `zk.bot=${bot.id}`, '--label', 'zk.managed=1',
      '--cpus', String((bot.cpu_limit || 50) / 100),
      '--memory', `${bot.ram_limit || 256}m`,
      '--memory-swap', `${bot.ram_limit || 256}m`,
      '--pids-limit', '256',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--restart', 'no',
      '-w', '/app',
      '-v', `${workdir}:/app`,
      '--log-driver', 'json-file', '--log-opt', 'max-size=10m', '--log-opt', 'max-file=3',
      '-e', 'HOME=/app', '-e', 'NODE_ENV=production', '-e', 'PYTHONUNBUFFERED=1',
    ];
    if (fs.existsSync(envFile)) args.push('--env-file', envFile);
    const [shell, shellArgs] = bot.runtime === 'python'
      ? ['sh', ['-c', startup]] : ['sh', ['-c', startup]];
    args.push(image, shell, ...shellArgs);
    try {
      await exec('docker', args, { timeout: 120000 });
    } catch (e) {
      throw new Error(`Container start failed: ${(e.stderr || e.message).trim()}`);
    }
    const id = (await exec('docker', ['inspect', '-f', '{{.Id}}', name])).stdout.trim();
    return { containerId: id.slice(0, 12), name };
  }

  async startContainer(botId) {
    await exec('docker', ['start', this.containerName(botId)], { ignoreError: true });
  }
  async stopContainer(botId, timeout = 10) {
    await exec('docker', ['stop', '-t', String(timeout), this.containerName(botId)], { timeout: (timeout + 15) * 1000, ignoreError: true });
  }
  async restartContainer(botId) {
    await exec('docker', ['restart', '-t', '10', this.containerName(botId)], { timeout: 40000, ignoreError: true });
  }
  async killContainer(botId) {
    await exec('docker', ['rm', '-f', this.containerName(botId)], { ignoreError: true });
  }
  async removeContainer(botId) {
    await exec('docker', ['rm', '-f', this.containerName(botId)], { timeout: 30000, ignoreError: true });
  }
  async inspect(botId) {
    const { code, stdout } = await exec('docker', ['inspect', this.containerName(botId)], { ignoreError: true });
    if (code !== 0) return null;
    try {
      const [c] = JSON.parse(stdout);
      return {
        id: c.Id ? c.Id.slice(0, 12) : null,
        running: Boolean(c.State && c.State.Running),
        status: c.State ? c.State.Status : 'unknown',
        exitCode: c.State ? c.State.ExitCode : null,
        startedAt: c.State ? c.State.StartedAt : null,
        finishedAt: c.State ? c.State.FinishedAt : null,
        oomKilled: c.State ? c.State.OOMKilled : false,
      };
    } catch (_) { return null; }
  }
  async stats(botId) {
    const name = this.containerName(botId);
    const { code, stdout } = await exec('docker', ['stats', '--no-stream', '--format', '{{json .}}', name], { timeout: 15000, ignoreError: true });
    if (code !== 0 || !stdout.trim()) return null;
    try {
      const s = JSON.parse(stdout.trim().split('\n').pop());
      const parse = (v) => {
        const m = String(v || '0').match(/([\d.]+)\s*([KMG]?i?B)?/i);
        if (!m) return 0;
        const n = parseFloat(m[1]);
        const unit = (m[2] || 'B').toUpperCase();
        const mult = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3 }[unit] || 1;
        return n * mult;
      };
      return {
        cpu: parseFloat(String(s.CPUPerc || '0').replace('%', '')) || 0,
        ram: parse(s.MemUsage ? s.MemUsage.split('/')[0] : 0),
        ramLimit: parse(s.MemUsage ? s.MemUsage.split('/')[1] : 0),
        netRx: parse(s.NetIO ? s.NetIO.split('/')[0] : 0),
        netTx: parse(s.NetIO ? s.NetIO.split('/')[1] : 0),
        pids: parseInt(s.PIDs || '0', 10) || 0,
      };
    } catch (_) { return null; }
  }
  async logs(botId, tail = 300) {
    const { stdout } = await exec('docker', ['logs', '--tail', String(tail), this.containerName(botId)], { timeout: 20000, ignoreError: true });
    return stdout;
  }
  /** Stream logs: returns an unsubscribe function. */
  streamLogs(botId, { tail = 200, onData, onEnd }) {
    const child = spawn('docker', ['logs', '-f', '--tail', String(tail), this.containerName(botId)], { stdio: ['ignore', 'pipe', 'pipe'] });
    const push = (buf) => onData(buf.toString());
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('close', () => { try { onEnd && onEnd(); } catch (_) {} });
    child.on('error', () => { try { onEnd && onEnd(); } catch (_) {} });
    return () => { try { child.kill('SIGTERM'); } catch (_) {} };
  }
  async execCommand(botId, command) {
    const { stdout, stderr, code } = await exec('docker', ['exec', this.containerName(botId), 'sh', '-c', command], { timeout: 30000, ignoreError: true });
    return { stdout, stderr, code };
  }
  async listManaged() {
    const { stdout } = await exec('docker', ['ps', '-a', '--filter', 'label=zk.managed=1', '--format', '{{.Names}}|{{.State}}|{{.ID}}'], { ignoreError: true });
    return stdout.trim().split('\n').filter(Boolean).map(l => {
      const [name, state, id] = l.split('|');
      return { name, state, id, botId: Number(name.replace(`${config.containerPrefix}-`, '')) };
    });
  }
  async diskUsage(workdir) {
    try { return parseInt((await exec('du', ['-sm', workdir])).stdout.trim(), 10) || 0; } catch (_) { return 0; }
  }
}

class ProcessRuntime {
  constructor() { this.kind = 'process'; this.available = true; this.procs = new Map(); }
  async detect() { return true; }
  containerName(botId) { return `zkbot-proc-${botId}`; }
  async ensureContainer(bot, { workdir, startup, onLog = () => {} }) {
    await this.removeContainer(bot.id);
    const env = { ...process.env, HOME: workdir, NODE_ENV: 'production', PYTHONUNBUFFERED: '1' };
    const envFile = path.join(workdir, '.zkbot.env');
    if (fs.existsSync(envFile)) {
      for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
        const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
        if (m) env[m[1]] = m[2];
      }
    }
    const child = spawn('sh', ['-c', startup], { cwd: workdir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const rec = { child, logs: [], listeners: new Set(), exit: null };
    const emit = (chunk) => {
      const text = chunk.toString();
      rec.logs.push(text);
      if (rec.logs.length > 500) rec.logs.shift();
      rec.listeners.forEach(fn => { try { fn(text); } catch (_) {} });
    };
    child.stdout.on('data', emit);
    child.stderr.on('data', emit);
    child.on('exit', (code, signal) => {
      rec.exit = { code, signal };
      rec.listeners.forEach(fn => { try { fn(`\n[process exited code=${code} signal=${signal}]\n`); } catch (_) {} });
    });
    this.procs.set(bot.id, rec);
    return { containerId: `proc-${bot.id}`, name: this.containerName(bot.id) };
  }
  async startContainer(botId) { /* ensureContainer starts immediately */ }
  async restartContainer(botId) { const rec = this.procs.get(botId); if (rec) { await this.removeContainer(botId); } }
  async stopContainer(botId) {
    const rec = this.procs.get(botId);
    if (rec && !rec.exit) { try { process.kill(-rec.child.pid, 'SIGTERM'); } catch (_) { rec.child.kill('SIGTERM'); } }
  }
  async killContainer(botId) {
    const rec = this.procs.get(botId);
    if (rec && !rec.exit) { try { process.kill(-rec.child.pid, 'SIGKILL'); } catch (_) { rec.child.kill('SIGKILL'); } }
    this.procs.delete(botId);
  }
  async removeContainer(botId) { await this.killContainer(botId); }
  async inspect(botId) {
    const rec = this.procs.get(botId);
    if (!rec) return null;
    return { id: `proc-${botId}`, running: !rec.exit, status: rec.exit ? 'exited' : 'running', exitCode: rec.exit ? rec.exit.code : null, oomKilled: false };
  }
  async stats(botId) {
    const rec = this.procs.get(botId);
    if (!rec || rec.exit) return null;
    try {
      const pid = rec.child.pid;
      const { stdout } = await exec('ps', ['-o', 'rss=,%cpu=', '-p', String(pid)]);
      const [rss, cpu] = stdout.trim().split(/\s+/).map(Number);
      return { cpu: cpu || 0, ram: (rss || 0) * 1024, netRx: 0, netTx: 0, pids: 1 };
    } catch (_) { return null; }
  }
  async logs(botId, tail = 300) {
    const rec = this.procs.get(botId);
    return rec ? rec.logs.slice(-tail).join('') : '';
  }
  streamLogs(botId, { tail = 200, onData, onEnd }) {
    const rec = this.procs.get(botId);
    if (!rec) { setTimeout(() => onEnd && onEnd(), 0); return () => {}; }
    const initial = rec.logs.slice(-tail).join('');
    if (initial) onData(initial);
    const fn = (t) => onData(t);
    rec.listeners.add(fn);
    const timer = setInterval(() => { if (rec.exit) { rec.listeners.delete(fn); onEnd && onEnd(); clearInterval(timer); } }, 2000);
    return () => { rec.listeners.delete(fn); clearInterval(timer); };
  }
  async execCommand(botId, command) {
    try {
      const { stdout } = await exec('sh', ['-c', command], { cwd: config.dataDir });
      return { stdout, stderr: '', code: 0 };
    } catch (e) { return { stdout: '', stderr: e.message, code: 1 }; }
  }
  async listManaged() { return [...this.procs.keys()].map(botId => ({ botId, name: this.containerName(botId), state: this.procs.get(botId).exit ? 'exited' : 'running' })); }
  async diskUsage(workdir) {
    try { return parseInt((await exec('du', ['-sm', workdir])).stdout.trim(), 10) || 0; } catch (_) { return 0; }
  }
}

let runtime = null;
async function getRuntime() {
  if (runtime) return runtime;
  const mode = config.runtimeMode;
  if (mode === 'local' || mode === 'process') { runtime = new ProcessRuntime(); return runtime; }
  const docker = new DockerRuntime();
  if (await docker.detect()) { runtime = docker; return runtime; }
  if (mode === 'docker') throw new Error('RUNTIME_MODE=docker but Docker is not available');
  log.warn('Docker unavailable — falling back to local process runtime (development mode). Resources are not hard-limited.');
  runtime = new ProcessRuntime();
  return runtime;
}
function resetRuntime() { runtime = null; }

module.exports = { getRuntime, resetRuntime, imageFor, IMAGES, DockerRuntime, ProcessRuntime };
