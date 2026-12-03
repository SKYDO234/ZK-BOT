'use strict';
/**
 * Node-agnostic file transfer helpers.
 * Large files are transferred in bounded chunks through the request/response
 * protocol instead of a single WebSocket frame.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const CHUNK = 48 * 1024; // base64 payload per request (~36 KB of file data)

function exec(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: opts.timeout || 120000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).trim()));
      resolve(stdout);
    });
  });
}

/** Upload a buffer to a bot workspace on any node using chunked writes. */
async function uploadFile(nodes, nodeId, botId, relPath, buffer, onProgress) {
  const total = buffer.length;
  let offset = 0;
  if (total === 0) {
    await nodes.call(nodeId, 'fs:op', { op: 'write', botId, path: relPath, data: '', encoding: 'base64' });
    return { written: 0 };
  }
  while (offset < total) {
    const slice = buffer.subarray(offset, Math.min(offset + CHUNK, total));
    await nodes.call(nodeId, 'fs:op', {
      op: 'write', botId, path: relPath, encoding: 'base64',
      offset, data: slice.toString('base64'),
    }, { timeout: 120000 });
    offset += slice.length;
    if (onProgress) onProgress(Math.round((offset / total) * 100));
  }
  return { written: total };
}

/** Download a file from a bot workspace (chunked for remote nodes). */
async function downloadFile(nodes, nodeId, botId, relPath, maxBytes = 512 * 1024 * 1024) {
  const first = await nodes.call(nodeId, 'fs:op', { op: 'read', botId, path: relPath, offset: 0, length: CHUNK });
  if (first.text) return Buffer.from(first.data, 'utf8');
  if (first.size > maxBytes) throw new Error(`File is too large to download through the panel (${Math.round(first.size / 1024 / 1024)} MB)`);
  const parts = [Buffer.from(first.data, 'base64')];
  let offset = first.length;
  while (!first.eof && offset < first.size) {
    const chunk = await nodes.call(nodeId, 'fs:op', { op: 'read', botId, path: relPath, offset, length: CHUNK }, { timeout: 120000 });
    parts.push(Buffer.from(chunk.data, 'base64'));
    offset += chunk.length;
    if (chunk.eof) break;
  }
  return Buffer.concat(parts);
}

/** Recursively list all files under a directory on a node. */
async function walk(nodes, nodeId, botId, relDir = '', depth = 0) {
  if (depth > 24) return [];
  const res = await nodes.call(nodeId, 'fs:op', { op: 'list', botId, path: relDir });
  const out = [];
  for (const entry of res.entries || []) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.type === 'dir') out.push(...await walk(nodes, nodeId, botId, rel, depth + 1));
    else out.push({ path: rel, size: entry.size });
  }
  return out;
}

/** Mirror a bot workspace to a local temp directory (for snapshots/backups). */
async function mirrorWorkspace(nodes, nodeId, botId, destDir) {
  const files = await walk(nodes, nodeId, botId);
  for (const f of files) {
    if (f.path === '.zkbot.env' || f.path.startsWith('.zkbot-data/')) continue; // env secrets are never included in snapshots
    const buf = await downloadFile(nodes, nodeId, botId, f.path);
    const target = path.join(destDir, f.path);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, buf);
  }
  return files.length;
}

async function tarDir(srcDir, outFile, exclude = []) {
  await fsp.mkdir(path.dirname(outFile), { recursive: true });
  const args = ['-czf', outFile];
  for (const pattern of exclude) args.push('--exclude', pattern);
  args.push('-C', srcDir, '.');
  await exec('tar', args);
  return (await fsp.stat(outFile)).size;
}
const tarDirExcluding = (srcDir, outFile, exclude) => tarDir(srcDir, outFile, exclude);

async function extractTar(tarFile, destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  await exec('tar', ['-xzf', tarFile, '-C', destDir]);
}

/** Extract a ZIP archive using system unzip, falling back to python3. */
async function extractZip(zipFile, destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  try {
    await exec('unzip', ['-q', '-o', zipFile, '-d', destDir]);
    return;
  } catch (e) {
    try {
      await exec('python3', ['-c', 'import sys,zipfile;zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', zipFile, destDir]);
      return;
    } catch (e2) {
      throw new Error('Unable to extract ZIP archive on the panel host. Install "unzip" and retry.');
    }
  }
}

async function tempDir(prefix = 'zk') {
  return fsp.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));
}

module.exports = { tarDirExcluding, uploadFile, downloadFile, walk, mirrorWorkspace, tarDir, extractTar, extractZip, tempDir, CHUNK };
