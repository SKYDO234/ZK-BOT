#!/usr/bin/env node
'use strict';
/**
 * Idempotent bootstrap: migrations, local node, default settings, admin account.
 * Safe to run repeatedly (install.sh runs it before starting the panel).
 *
 *   ADMIN_USERNAME=admin ADMIN_PASSWORD='...' node scripts/seed.js
 */
const crypto = require('crypto');
const { openDatabase, one, run, ensureLocalNode, setSetting, getSetting } = require('../server/db');
const { hashPassword } = require('../server/auth');
const config = require('../server/config');

const db = openDatabase(config.dbPath);

ensureLocalNode(db);

const DEFAULTS = {
  backup_retention: '7', console_commands: '1', github_autodeploy: '1', rate_limit_enabled: '1',
  maintenance_mode: '0', maintenance_message: 'The platform is in maintenance mode. Please check back soon.',
  registration_enabled: '0', platform_name: 'ZK BOT CLOUD',
  discord_events: '["bot_crash","bot_offline","deploy_failure","node_offline"]', console_lines: '500',
};
for (const [key, value] of Object.entries(DEFAULTS)) {
  if (getSetting(db, key) === null) setSetting(db, key, value);
}

const admins = one(db, "SELECT COUNT(*) c FROM users WHERE role='admin'").c;
if (admins === 0) {
  const username = process.env.ADMIN_USERNAME || 'admin';
  const supplied = process.env.ADMIN_PASSWORD;
  const password = supplied || (crypto.randomBytes(9).toString('base64url') + 'A9x');
  run(db, `INSERT INTO users(username,password_hash,role,must_change_password,cpu_limit,ram_limit,disk_limit,max_bots)
    VALUES(?,?, 'admin', 1, 800, 4096, 10240, 50)`, [username, hashPassword(password)]);
  console.log('Created administrator account.');
  console.log(`  username: ${username}`);
  if (!supplied) {
    console.log(`  password: ${password}`);
    console.log('  (generated — store it now, it is not recoverable; change it on first login)');
  } else {
    console.log('  password: configured via ADMIN_PASSWORD (change on first login)');
  }
} else {
  console.log(`Administrator account already exists (${admins} admin). Nothing to do.`);
}

// The local node must always exist and be available.
const local = ensureLocalNode(db);
run(db, "UPDATE nodes SET status='online', last_seen=datetime('now') WHERE id=? AND status!='disabled'", [local.id]);

console.log(`Database ready: ${config.dbPath}`);
console.log(`Local node: #${local.id} (${local.name})`);
