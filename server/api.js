'use strict';
/** API composition: public, auth, user and admin routers + signed installer endpoints. */
const express = require('express');
const path = require('path');
const fs = require('fs');
const { one } = require('./db');
const config = require('./config');
const { nodeInstallScript } = require('./install-script');
const publicRoutes = require('./routes/public');
const authRoutes = require('./routes/auth');
const botRoutes = require('./routes/bots');
const adminRoutes = require('./routes/admin');

function buildApi({ db, mw, bots, nodes, notifier, gateway }) {
  const api = express.Router();
  const ctx = { db, mw, bots, nodes, notifier, gateway };

  api.use(publicRoutes(ctx));

  /* Signed, short-lived daemon install endpoints (no panel session required). */
  api.get('/nodes/:id/install.sh', (req, res) => {
    const nodeId = Number(req.params.id);
    const node = nodes.get(nodeId);
    if (!node) return res.status(404).type('text/plain').send('echo "Unknown node" ; exit 1');
    if (!nodes.verifyInstallSig(nodeId, req.query.sig)) {
      return res.status(403).type('text/plain').send('echo "Install signature expired or invalid — regenerate the command in the panel." ; exit 1');
    }
    const token = nodes.takeToken(nodeId);
    if (!token) {
      return res.status(410).type('text/plain').send('echo "Node token is no longer available. Rotate the token in the panel to get a new install command." ; exit 1');
    }
    const noSystemd = req.query.systemd === '0' || req.query['no-systemd'] !== undefined;
    res.type('text/plain').send(nodeInstallScript({
      panelUrl: config.panelUrl || `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.headers.host}`,
      nodeId, nodeName: node.name, token, sig: req.query.sig, forceNoSystemd: noSystemd,
    }));
  });

  api.get('/nodes/:id/bundle.tar.gz', (req, res) => {
    const nodeId = Number(req.params.id);
    const node = nodes.get(nodeId);
    if (!node) return res.status(404).json({ error: 'Unknown node' });
    if (!nodes.verifyInstallSig(nodeId, req.query.sig)) return res.status(403).json({ error: 'Signature expired or invalid' });
    let file;
    try { file = nodes.daemonBundle(); } catch (e) { return res.status(500).json({ error: `Could not build daemon bundle: ${e.message}` }); }
    if (!fs.existsSync(file)) return res.status(500).json({ error: 'Daemon bundle unavailable' });
    res.download(file, 'zkbot-daemon.tar.gz');
  });

  api.use('/auth', authRoutes(ctx));

  // Everything below requires authentication.
  api.use(mw.rateLimit({ windowMs: 60000, max: 300, keyFn: (req) => `api:${req.ip}`, message: 'Too many requests from this address.' }));
  api.use(botRoutes(ctx));
  api.use('/admin', adminRoutes(ctx));

  api.use(mw.notFound);
  return api;
}

module.exports = { buildApi };
