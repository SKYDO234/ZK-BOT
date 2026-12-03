'use strict';
/** Discord webhook notifications + per-user in-app notifications. */
const log = require('./logger');
const { getSetting } = require('./db');
const { run } = require('./db');

const EVENTS = {
  bot_online: 'Bot online',
  bot_offline: 'Bot offline',
  bot_crash: 'Bot crashed',
  bot_restart: 'Bot restarted',
  deploy_failure: 'Deployment failed',
  deploy_success: 'Deployment succeeded',
  node_offline: 'Node offline',
  node_online: 'Node online',
  resource_threshold: 'Resource threshold reached',
  backup_created: 'Backup created',
};

class Notifier {
  constructor(db) { this.db = db; }

  enabledEvents() {
    try { return JSON.parse(getSetting(this.db, 'discord_events', '["bot_crash","bot_offline","deploy_failure","node_offline"]')); }
    catch (_) { return []; }
  }

  inApp(userId, type, message) {
    if (!userId) return;
    try { run(this.db, 'INSERT INTO notifications(user_id,type,message) VALUES(?,?,?)', [userId, type, message]); } catch (_) {}
  }

  async discord(event, title, description, fields = []) {
    const webhook = getSetting(this.db, 'discord_webhook', '');
    if (!webhook || !/^https:\/\/discord(app)?\.com\/api\/webhooks\//.test(webhook)) return { sent: false, reason: 'not_configured' };
    if (!this.enabledEvents().includes(event)) return { sent: false, reason: 'event_disabled' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'ZK BOT CLOUD',
          embeds: [{
            title,
            description,
            color: event.includes('crash') || event.includes('offline') || event.includes('failure') ? 0xef4444 : 0x22c55e,
            fields: fields.slice(0, 8).map(f => ({ name: String(f.name).slice(0, 256), value: String(f.value).slice(0, 1024), inline: true })),
            footer: { text: 'ZK BOT CLOUD' },
            timestamp: new Date().toISOString(),
          }],
        }),
        signal: controller.signal,
      });
      if (!res.ok) log.warn(`Discord webhook responded ${res.status}`);
      return { sent: res.ok };
    } catch (e) {
      log.warn(`Discord webhook failed: ${e.message}`);
      return { sent: false, reason: e.message };
    } finally { clearTimeout(timer); }
  }

  async event(event, { userId, title, description, fields }) {
    this.inApp(userId, event, description || title);
    return this.discord(event, title || EVENTS[event] || event, description || '', fields || []);
  }

  async test() {
    const webhook = getSetting(this.db, 'discord_webhook', '');
    if (!webhook) return { ok: false, error: 'No webhook configured' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'ZK BOT CLOUD', content: 'Webhook test from ZK BOT CLOUD — notifications are working.' }),
        signal: controller.signal,
      });
      return { ok: res.ok, status: res.status };
    } catch (e) { return { ok: false, error: e.message }; }
    finally { clearTimeout(timer); }
  }
}

module.exports = { Notifier, EVENTS };
