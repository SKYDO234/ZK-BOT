'use strict';
/**
 * Database layer — SQLite via node:sqlite (built-in, zero native deps).
 * Schema is versioned through ordered migrations; seed data is idempotent.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const MIGRATIONS = [
  {
    version: 1,
    sql: `
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','admin')),
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended')),
      must_change_password INTEGER NOT NULL DEFAULT 0,
      cpu_limit INTEGER NOT NULL DEFAULT 100,
      ram_limit INTEGER NOT NULL DEFAULT 512,
      disk_limit INTEGER NOT NULL DEFAULT 1024,
      max_bots INTEGER NOT NULL DEFAULT 5,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS nodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      hostname TEXT, ip TEXT, port INTEGER,
      type TEXT NOT NULL DEFAULT 'remote' CHECK(type IN ('local','remote')),
      token_hash TEXT,
      cpu_cores INTEGER, ram_mb INTEGER, disk_mb INTEGER,
      location TEXT, status TEXT NOT NULL DEFAULT 'offline',
      last_seen TEXT, daemon_version TEXT, host_info TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS bots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      node_id INTEGER REFERENCES nodes(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      runtime TEXT NOT NULL CHECK(runtime IN ('nodejs','python')),
      runtime_version TEXT NOT NULL DEFAULT '20',
      source_type TEXT NOT NULL DEFAULT 'zip' CHECK(source_type IN ('zip','github','files')),
      repo_url TEXT, branch TEXT DEFAULT 'main', github_token TEXT,
      startup_command TEXT NOT NULL DEFAULT '',
      cpu_limit INTEGER NOT NULL DEFAULT 50,
      ram_limit INTEGER NOT NULL DEFAULT 256,
      disk_limit INTEGER NOT NULL DEFAULT 512,
      auto_restart INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'offline',
      container_id TEXT, pid INTEGER,
      uptime_seconds INTEGER NOT NULL DEFAULT 0,
      last_started_at TEXT, last_stopped_at TEXT,
      crash_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS bot_env (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      key TEXT NOT NULL, value TEXT NOT NULL,
      UNIQUE(bot_id, key)
    );
    CREATE TABLE IF NOT EXISTS deployments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      source TEXT NOT NULL DEFAULT 'zip',
      commit_sha TEXT, branch TEXT,
      log TEXT NOT NULL DEFAULT '',
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      cron TEXT NOT NULL,
      action TEXT NOT NULL DEFAULT 'restart' CHECK(action IN ('restart','start','stop')),
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS backups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      path TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL, scopes TEXT NOT NULL DEFAULT 'bots:read,bots:write',
      last_used TEXT, revoked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER, action TEXT NOT NULL, target TEXT,
      ip TEXT, detail TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY, value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL, message TEXT NOT NULL,
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS bot_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      cpu REAL NOT NULL DEFAULT 0, ram REAL NOT NULL DEFAULT 0,
      disk REAL NOT NULL DEFAULT 0, net_rx REAL NOT NULL DEFAULT 0, net_tx REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`
  },
  {
    version: 2,
    sql: `
    ALTER TABLE bots ADD COLUMN webhook_secret TEXT;
    ALTER TABLE bots ADD COLUMN last_error TEXT;
    ALTER TABLE bots ADD COLUMN auto_restart_attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE deployments ADD COLUMN snapshot_path TEXT;
    ALTER TABLE deployments ADD COLUMN duration_ms INTEGER;
    CREATE INDEX IF NOT EXISTS idx_bots_user ON bots(user_id);
    CREATE INDEX IF NOT EXISTS idx_bots_node ON bots(node_id);
    CREATE INDEX IF NOT EXISTS idx_stats_bot_time ON bot_stats(bot_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_deploys_bot ON deployments(bot_id, created_at);`
  },
  {
    version: 3,
    sql: `
    CREATE TABLE IF NOT EXISTS schedules_v3 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      cron TEXT NOT NULL,
      action TEXT NOT NULL DEFAULT 'restart' CHECK(action IN ('restart','start','stop','backup')),
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO schedules_v3(id,bot_id,name,cron,action,enabled,last_run,created_at)
      SELECT id,bot_id,name,cron,action,enabled,last_run,created_at FROM schedules;
    DROP TABLE schedules;
    ALTER TABLE schedules_v3 RENAME TO schedules;`
  }
];

function openDatabase(dbPath) {
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime(\'now\')))');
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map(r => r.version));
  for (const m of MIGRATIONS) {
    if (!applied.has(m.version)) {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations(version) VALUES(?)').run(m.version);
    }
  }
  return db;
}

/** Tiny query helpers over DatabaseSync. */
function q(db, sql, params = []) { return db.prepare(sql).all(...params); }
function one(db, sql, params = []) { return db.prepare(sql).get(...params) || null; }
function run(db, sql, params = []) { return db.prepare(sql).run(...params); }

function getSetting(db, key, fallback = null) {
  const r = one(db, 'SELECT value FROM settings WHERE key=?', [key]);
  return r ? r.value : fallback;
}
function setSetting(db, key, value) {
  run(db, 'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, String(value)]);
}

/** Ensure the built-in "local" node exists (idempotent). */
function ensureLocalNode(db) {
  let node = one(db, "SELECT * FROM nodes WHERE type='local'");
  if (!node) {
    run(db, "INSERT INTO nodes(name,type,status,hostname) VALUES('local','local','online',?)", [require('os').hostname()]);
    node = one(db, "SELECT * FROM nodes WHERE type='local'");
  }
  return node;
}

function audit(db, userId, action, target, ip, detail) {
  try { run(db, 'INSERT INTO audit_log(user_id,action,target,ip,detail) VALUES(?,?,?,?,?)', [userId || null, action, target || null, ip || null, detail || null]); } catch (_) {}
}

module.exports = { openDatabase, q, one, run, getSetting, setSetting, ensureLocalNode, audit, MIGRATIONS };
