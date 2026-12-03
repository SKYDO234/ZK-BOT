'use strict';
/** Authentication & account routes. */
const express = require('express');
const { one, q, run } = require('../db');
const { hashPassword, verifyPassword, signJwt, hashToken, generateToken } = require('../auth');
const config = require('../config');

module.exports = function authRoutes({ db, mw }) {
  const r = express.Router();
  const { requireAuth, asyncHandler, str, record, loginLimiter } = mw;

  r.post('/login', loginLimiter, asyncHandler(async (req, res) => {
    const username = str(req.body.username, { required: true, max: 64, name: 'Username' });
    const password = String(req.body.password || '');
    if (!password) return res.status(400).json({ error: 'Password is required' });
    const user = one(db, 'SELECT * FROM users WHERE username=? COLLATE NOCASE', [username]);
    if (!user || !verifyPassword(password, user.password_hash)) {
      record({ ...req, user: { id: user ? user.id : null } }, 'auth.login_failed', username, { ip: req.ip });
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    if (user.status === 'suspended') return res.status(403).json({ error: 'This account has been suspended. Contact an administrator.' });
    const token = signJwt({ sub: user.id, role: user.role, username: user.username }, config.jwtSecret, 7 * 24 * 3600);
    run(db, "UPDATE users SET updated_at=datetime('now') WHERE id=?", [user.id]);
    record({ ...req, user }, 'auth.login', user.username, { method: 'password' });
    res.json({
      token,
      user: publicUser(user),
      mustChangePassword: Boolean(user.must_change_password),
    });
  }));

  r.get('/me', requireAuth, asyncHandler(async (req, res) => {
    res.json({ user: publicUser(req.user), mustChangePassword: Boolean(req.user.must_change_password) });
  }));

  r.post('/logout', requireAuth, asyncHandler(async (req, res) => {
    record(req, 'auth.logout', req.user.username);
    res.json({ ok: true });
  }));

  r.post('/change-password', requireAuth, asyncHandler(async (req, res) => {
    const current = String(req.body.currentPassword || '');
    const next = String(req.body.newPassword || '');
    if (!verifyPassword(current, req.user.password_hash)) return res.status(400).json({ error: 'Current password is incorrect' });
    if (next === current) return res.status(400).json({ error: 'The new password must be different from the current one' });
    const problem = passwordProblem(next);
    if (problem) return res.status(400).json({ error: problem });
    run(db, 'UPDATE users SET password_hash=?, must_change_password=0, updated_at=datetime(\'now\') WHERE id=?', [hashPassword(next), req.user.id]);
    record(req, 'account.password_changed', req.user.username);
    res.json({ ok: true });
  }));

  r.patch('/account', requireAuth, asyncHandler(async (req, res) => {
    const email = req.body.email !== undefined ? str(req.body.email, { max: 190, name: 'Email' }) : undefined;
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Invalid email address' });
    if (email !== undefined) run(db, 'UPDATE users SET email=? WHERE id=?', [email || null, req.user.id]);
    record(req, 'account.updated', req.user.username);
    res.json({ ok: true, user: publicUser(one(db, 'SELECT * FROM users WHERE id=?', [req.user.id])) });
  }));

  /* Personal API keys (also manageable by admins in the admin panel). */
  r.get('/account/api-keys', requireAuth, asyncHandler(async (req, res) => {
    res.json({ keys: q(db, 'SELECT id,name,prefix,scopes,last_used,revoked,created_at FROM api_keys WHERE user_id=? ORDER BY created_at DESC', [req.user.id]) });
  }));

  r.post('/account/api-keys', requireAuth, asyncHandler(async (req, res) => {
    if (q(db, 'SELECT id FROM api_keys WHERE user_id=? AND revoked=0', [req.user.id]).length >= 10) {
      return res.status(400).json({ error: 'Maximum of 10 active API keys reached' });
    }
    const name = str(req.body.name, { required: true, max: 60, name: 'Key name' });
    const allowed = ['bots:read', 'bots:write', 'bots:delete', 'files', 'env', 'deploy', 'logs', 'backups', 'nodes:read'];
    let scopes = Array.isArray(req.body.scopes) ? req.body.scopes.filter(s => allowed.includes(s)) : ['bots:read'];
    if (!scopes.length) scopes = ['bots:read'];
    if (req.user.role === 'admin' && req.body.admin === true) scopes.push('admin');
    const token = generateToken('zk_');
    run(db, 'INSERT INTO api_keys(user_id,name,key_hash,prefix,scopes) VALUES(?,?,?,?,?)',
      [req.user.id, name, hashToken(token), token.slice(0, 10), scopes.join(',')]);
    record(req, 'apikey.created', name, { scopes });
    res.status(201).json({ key: token, name, scopes, prefix: token.slice(0, 10), warning: 'Copy this key now — it will never be shown again.' });
  }));

  r.delete('/account/api-keys/:id', requireAuth, asyncHandler(async (req, res) => {
    const row = one(db, 'SELECT * FROM api_keys WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
    if (!row) return res.status(404).json({ error: 'API key not found' });
    run(db, 'UPDATE api_keys SET revoked=1 WHERE id=?', [row.id]);
    record(req, 'apikey.revoked', row.name);
    res.json({ ok: true });
  }));

  return r;
};

function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < 10) return 'Password must be at least 10 characters long';
  if (pw.length > 200) return 'Password is too long';
  if (!/[a-zA-Z]/.test(pw) || !/[0-9]/.test(pw)) return 'Password must contain letters and numbers';
  if (/^(password|123456|qwerty|admin|letmein)/i.test(pw)) return 'Password is too common — choose something unique';
  return null;
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id, username: user.username, email: user.email, role: user.role, status: user.status,
    mustChangePassword: Boolean(user.must_change_password),
    quotas: { cpu: user.cpu_limit, ram: user.ram_limit, disk: user.disk_limit, maxBots: user.max_bots },
    createdAt: user.created_at,
  };
}

module.exports.publicUser = publicUser;
module.exports.passwordProblem = passwordProblem;
