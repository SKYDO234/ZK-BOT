'use strict';
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');

function loadEnvFile() {
  for (const file of ['.env', '.env.local']) {
    const p = path.join(ROOT, file);
    if (!fs.existsSync(p)) continue;
    for (const raw of fs.readFileSync(p, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf('=');
      if (idx < 0) continue;
      const key = line.slice(0, idx).trim();
      let val = line.slice(idx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      if (process.env[key] === undefined) process.env[key] = val;
    }
  }
}
loadEnvFile();

const fromEnv = (name, fallback) => {
  const value = process.env[name];
  return value ? path.resolve(ROOT, value) : fallback;
};
// Everything mutable lives under one data root. Tests and alternate installs can
// point DATA_DIR/DATABASE_PATH at a temp directory without writing into ./data.
const defaultDataRoot = process.env.DATA_DIR
  ? path.dirname(fromEnv('DATA_DIR'))
  : process.env.DATABASE_PATH
    ? path.dirname(fromEnv('DATABASE_PATH'))
    : path.join(ROOT, 'data');
const dataRoot = fromEnv('DATA_ROOT', defaultDataRoot);
const config = {
  root: ROOT,
  dataRoot,
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  jwtSecret: process.env.JWT_SECRET || 'dev-insecure-secret-change-me',
  dbPath: fromEnv('DATABASE_PATH', path.join(dataRoot, 'zkbot.db')),
  dataDir: fromEnv('DATA_DIR', path.join(dataRoot, 'bots')),
  runtimeMode: process.env.RUNTIME_MODE || 'auto',
  panelUrl: (process.env.PANEL_URL || '').replace(/\/$/, ''),
  isCodespace: Boolean(process.env.CODESPACES) || Boolean(process.env.CODESPACE_NAME),
  publicDir: path.join(ROOT, 'web'),
  version: require('../package.json').version,
};
config.logsDir = fromEnv('LOGS_DIR', path.join(dataRoot, 'logs'));
config.backupsDir = fromEnv('BACKUPS_DIR', path.join(dataRoot, 'backups'));
config.snapshotsDir = path.join(dataRoot, 'snapshots');
config.uploadsDir = path.join(dataRoot, 'uploads');
config.cacheDir = path.join(dataRoot, 'cache');
config.containerPrefix = 'zkbot';

module.exports = config;
