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

const config = {
  root: ROOT,
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  jwtSecret: process.env.JWT_SECRET || 'dev-insecure-secret-change-me',
  dbPath: path.resolve(ROOT, process.env.DATABASE_PATH || './data/zkbot.db'),
  dataDir: path.resolve(ROOT, process.env.DATA_DIR || './data/bots'),
  runtimeMode: process.env.RUNTIME_MODE || 'auto',
  panelUrl: (process.env.PANEL_URL || '').replace(/\/$/, ''),
  isCodespace: Boolean(process.env.CODESPACES) || Boolean(process.env.CODESPACE_NAME),
  publicDir: path.join(ROOT, 'web'),
  version: require('../package.json').version,
};
config.logsDir = path.join(ROOT, 'data', 'logs');
config.backupsDir = path.join(ROOT, 'data', 'backups');
config.containerPrefix = 'zkbot';

module.exports = config;
