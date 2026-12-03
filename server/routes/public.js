'use strict';
/** Public routes: health, branding/config, GitHub webhook receiver. */
const express = require('express');
const crypto = require('crypto');
const { one, q, getSetting } = require('../db');
const config = require('../config');

module.exports = function publicRoutes({ db, mw, bots, nodes, gateway }) {
  const r = express.Router();
  const { asyncHandler } = mw;

  r.get('/health', asyncHandler(async (req, res) => {
    let dbOk = false;
    try { one(db, 'SELECT 1 as ok'); dbOk = true; } catch (_) {}
    const localNode = one(db, "SELECT status FROM nodes WHERE type='local'");
    const runtime = nodes.dockerReady ? 'docker' : 'process';
    const healthy = dbOk && Boolean(localNode);
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      version: config.version,
      database: dbOk ? 'ok' : 'error',
      runtime,
      docker: nodes.dockerReady ? { ready: true, version: nodes.agent.dockerVersion } : { ready: false, error: nodes.dockerError },
      localNode: localNode ? { status: localNode.status } : null,
      daemons: gateway.connectionCount(),
      codespaces: config.isCodespace,
      time: new Date().toISOString(),
    });
  }));

  r.get('/public/config', asyncHandler(async (req, res) => {
    res.json({
      appName: 'ZK BOT CLOUD',
      version: config.version,
      maintenance: getSetting(db, 'maintenance_mode', '0') === '1',
      maintenanceMessage: getSetting(db, 'maintenance_message', 'The platform is under maintenance.'),
      registrationEnabled: getSetting(db, 'registration_enabled', '0') === '1',
      announcements: q(db, 'SELECT id,title,body,created_at FROM announcements ORDER BY created_at DESC LIMIT 5'),
      codespaces: config.isCodespace,
      codespaceName: process.env.CODESPACE_NAME || null,
      dockerReady: nodes.dockerReady,
    });
  }));

  /* GitHub auto-deploy webhook — authenticated per bot with its webhook secret. */
  const raw = express.raw({ type: () => true, limit: '2mb' });
  r.post('/webhooks/github/:botId', raw, asyncHandler(async (req, res) => {
    const bot = one(db, 'SELECT * FROM bots WHERE id=?', [req.params.botId]);
    if (!bot || !bot.webhook_secret) return res.status(404).json({ error: 'Unknown webhook' });
    const secret = bot.webhook_secret;
    const signature = req.headers['x-hub-signature-256'];
    let valid = false;
    if (signature) {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
      const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
      valid = crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
    } else if (req.query.secret) {
      valid = crypto.timingSafeEqual(Buffer.from(String(req.query.secret)), Buffer.from(secret));
    }
    if (!valid) return res.status(401).json({ error: 'Invalid webhook signature' });
    if (getSetting(db, 'github_autodeploy', '1') !== '1') return res.json({ ok: true, skipped: 'auto-deploy disabled' });
    const event = req.headers['x-github-event'] || 'push';
    if (event !== 'push') return res.json({ ok: true, skipped: `event ${event} ignored` });
    let payload = {};
    try { payload = Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString() || '{}') : req.body || {}; } catch (_) {}
    const ref = String(payload.ref || '');
    const branch = ref.startsWith('refs/heads/') ? ref.slice(11) : null;
    const deployBranch = bot.branch || 'main';
    if (branch && deployBranch && branch !== deployBranch && !bot.auto_deploy_all_branches) {
      return res.json({ ok: true, skipped: `push to ${branch} ignored (deploy branch: ${deployBranch})` });
    }
    const fresh = bots.get(bot.id);
    if (!fresh) return res.status(404).json({ error: 'Bot removed' });
    res.status(202).json({ ok: true, message: 'Deployment queued' });
    const { promise } = bots.deploy(fresh, { sourceType: 'github', branch: branch || deployBranch, viaWebhook: true });
    promise.catch(e => { try { bots.appendLog(bot.id, `[zk] webhook deployment failed: ${e.message}`); } catch (_) {} });
  }));

  return r;
};
