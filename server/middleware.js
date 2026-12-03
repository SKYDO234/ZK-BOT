'use strict';
/** HTTP middleware: JWT/API-key auth, RBAC, rate limiting, validation, audit. */
const crypto = require('crypto');
const { one, getSetting, audit } = require('./db');
const { verifyJwt, hashToken } = require('./auth');
const log = require('./logger');

function createMiddleware({ db }) {
  /* ------------------------------------------------------- rate limit - */
  const buckets = new Map();
  function rateLimit({ windowMs = 60000, max = 120, keyFn, message } = {}) {
    return (req, res, next) => {
      if (getSetting(db, 'rate_limit_enabled', '1') !== '1') return next();
      const key = keyFn ? keyFn(req) : `${req.ip}:${req.method}:${req.baseUrl}${req.route ? req.route.path : req.path}`;
      const now = Date.now();
      let b = buckets.get(key);
      if (!b || b.reset < now) { b = { count: 0, reset: now + windowMs }; buckets.set(key, b); }
      b.count++;
      res.setHeader('X-RateLimit-Limit', max);
      res.setHeader('X-RateLimit-Remaining', Math.max(0, max - b.count));
      if (b.count > max) {
        res.setHeader('Retry-After', Math.ceil((b.reset - now) / 1000));
        return res.status(429).json({ error: message || 'Too many requests — slow down and try again shortly.' });
      }
      next();
    };
  }
  setInterval(() => {
    const now = Date.now();
    for (const [k, b] of buckets.entries()) if (b.reset < now) buckets.delete(k);
  }, 60000).unref();

  /* ------------------------------------------------------------ auth -- */
  function authenticate(req) {
    const header = req.headers.authorization || '';
    if (header.startsWith('Bearer ')) {
      const payload = verifyJwt(header.slice(7), require('./config').jwtSecret);
      if (!payload) return { error: 'Invalid or expired session' };
      const user = one(db, 'SELECT * FROM users WHERE id=?', [payload.sub]);
      if (!user) return { error: 'Account no longer exists' };
      if (user.status === 'suspended') return { error: 'Account suspended', code: 403 };
      return { user, method: 'jwt' };
    }
    const apiKey = req.headers['x-api-key'] || (req.query.api_key && String(req.query.api_key));
    if (apiKey) {
      const row = one(db, 'SELECT * FROM api_keys WHERE key_hash=? AND revoked=0', [hashToken(apiKey)]);
      if (!row) return { error: 'Invalid API key' };
      const user = one(db, 'SELECT * FROM users WHERE id=?', [row.user_id]);
      if (!user || user.status === 'suspended') return { error: 'API key owner is inactive', code: 403 };
      try { db.prepare("UPDATE api_keys SET last_used=datetime('now') WHERE id=?").run(row.id); } catch (_) {}
      return { user, method: 'api_key', scopes: String(row.scopes || '').split(',').map(s => s.trim()).filter(Boolean), apiKeyId: row.id };
    }
    return { error: 'Authentication required', code: 401 };
  }

  function requireAuth(req, res, next) {
    const result = authenticate(req);
    if (result.error) return res.status(result.code || 401).json({ error: result.error });
    req.user = result.user;
    req.authMethod = result.method;
    req.scopes = result.scopes;
    req.apiKeyId = result.apiKeyId;
    next();
  }

  function requireAdmin(req, res, next) {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Administrator access required' });
    if (req.authMethod === 'api_key' && !(req.scopes || []).includes('admin')) {
      return res.status(403).json({ error: 'This API key does not have the "admin" scope' });
    }
    next();
  }

  /** Blocks API access until an installer/reset password has been changed. */
  function passwordGuard(req, res, next) {
    if (req.user && req.user.must_change_password) {
      return res.status(403).json({ error: 'You must change your password before continuing.', code: 'MUST_CHANGE_PASSWORD' });
    }
    next();
  }

  function requireScope(scope) {
    return (req, res, next) => {
      if (req.authMethod !== 'api_key') return next();
      const scopes = req.scopes || [];
      if (scopes.includes('*') || scopes.includes(scope)) return next();
      return res.status(403).json({ error: `API key is missing the "${scope}" scope` });
    };
  }

  /** Reject cross-site state-changing requests from browsers. */
  function csrfGuard(req, res, next) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.headers.origin;
    if (origin) {
      try {
        const host = req.headers.host;
        if (new URL(origin).host !== host) return res.status(403).json({ error: 'Cross-origin request blocked' });
      } catch (_) { return res.status(403).json({ error: 'Invalid origin' }); }
    }
    next();
  }

  function maintenanceGuard(req, res, next) {
    if (getSetting(db, 'maintenance_mode', '0') !== '1') return next();
    if (req.user && req.user.role === 'admin') return next();
    if (req.path.startsWith('/auth') || req.path.startsWith('/public') || req.path.startsWith('/health')) return next();
    return res.status(503).json({ error: getSetting(db, 'maintenance_message', 'The platform is in maintenance mode. Please try again shortly.'), maintenance: true });
  }

  function record(req, action, target, detail) {
    audit(db, req.user ? req.user.id : null, action, target, req.ip, typeof detail === 'string' ? detail : JSON.stringify(detail || {}));
  }

  /* ---------------------------------------------------------- errors -- */
  function notFound(req, res) { res.status(404).json({ error: 'Endpoint not found' }); }

  function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
    const status = err.status || err.statusCode || 500;
    if (status >= 500) log.error(`${req.method} ${req.originalUrl} — ${err.stack || err.message}`);
    const body = { error: status >= 500 && !err.expose ? 'Internal server error' : err.message };
    if (err.code) body.code = err.code;
    if (err.deploymentId) body.deploymentId = err.deploymentId;
    res.status(status).json(body);
  }

  function asyncHandler(fn) {
    return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  }

  /* ------------------------------------------------------ validation -- */
  function str(value, { min = 0, max = 255, required = false, name = 'value' } = {}) {
    if (value === undefined || value === null || value === '') {
      if (required) throw Object.assign(new Error(`${name} is required`), { status: 400 });
      return '';
    }
    const s = String(value).trim();
    if (s.length < min) throw Object.assign(new Error(`${name} must be at least ${min} characters`), { status: 400 });
    if (s.length > max) throw Object.assign(new Error(`${name} must be at most ${max} characters`), { status: 400 });
    return s;
  }
  function int(value, { min = 0, max = Number.MAX_SAFE_INTEGER, fallback = 0 } = {}) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  return {
    rateLimit, requireAuth, requireAdmin, requireScope, csrfGuard, maintenanceGuard, passwordGuard,
    record, notFound, errorHandler, asyncHandler, str, int, authenticate,
    loginLimiter: rateLimit({ windowMs: 15 * 60 * 1000, max: 12, keyFn: (req) => `login:${req.ip}`, message: 'Too many login attempts. Try again in 15 minutes.' }),
    apiLimiter: rateLimit({ windowMs: 60 * 1000, max: 300, keyFn: (req) => `api:${(req.user && req.user.id) || req.ip}`, message: 'Rate limit exceeded.' }),
    writeLimiter: rateLimit({ windowMs: 60 * 1000, max: 60, keyFn: (req) => `write:${(req.user && req.user.id) || req.ip}`, message: 'Too many write operations — wait a moment.' }),
  };
}

module.exports = { createMiddleware };
