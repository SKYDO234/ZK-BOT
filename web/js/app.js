/* Application shell, router, authentication and global wiring. */
import { api, state, loadSession, setSession, logout, connectRealtime, on, emitLocal } from './api.js';
import { icon, toast, esc, modal, statusBadge } from './ui.js';
import * as dashboard from './views/dashboard.js';
import * as bots from './views/bots.js';
import * as bot from './views/bot.js';
import * as account from './views/account.js';
import * as admin from './views/admin.js';

const root = document.getElementById('root');

const NAV_USER = [
  { key: 'dashboard', label: 'Dashboard', href: '/', icon: 'dashboard' },
  { key: 'bots', label: 'My Bots', href: '/bots', icon: 'bot' },
  { key: 'notifications', label: 'Notifications', href: '/notifications', icon: 'bell' },
  { key: 'account', label: 'Account', href: '/account', icon: 'user' },
];
const NAV_ADMIN = [
  { key: 'admin', label: 'Overview', href: '/admin', icon: 'dashboard' },
  { key: 'admin-users', label: 'Users', href: '/admin/users', icon: 'users' },
  { key: 'admin-bots', label: 'Bots', href: '/admin/bots', icon: 'bot' },
  { key: 'admin-nodes', label: 'Nodes', href: '/admin/nodes', icon: 'server' },
  { key: 'admin-deployments', label: 'Deployments', href: '/admin/deployments', icon: 'rocket' },
  { key: 'admin-resources', label: 'Resources', href: '/admin/resources', icon: 'cpu' },
  { key: 'admin-runtimes', label: 'Runtimes & Images', href: '/admin/runtimes', icon: 'layers' },
  { key: 'admin-logs', label: 'Audit Logs', href: '/admin/logs', icon: 'history' },
  { key: 'admin-backups', label: 'Backups', href: '/admin/backups', icon: 'backup' },
  { key: 'admin-keys', label: 'API Keys', href: '/admin/api-keys', icon: 'key' },
  { key: 'admin-announcements', label: 'Announcements', href: '/admin/announcements', icon: 'bell' },
  { key: 'admin-security', label: 'Security', href: '/admin/security', icon: 'shield' },
  { key: 'admin-settings', label: 'Settings', href: '/admin/settings', icon: 'settings' },
];

const ROUTES = [
  { pattern: '/', view: dashboard.render, nav: 'dashboard', title: 'Dashboard' },
  { pattern: '/bots', view: bots.renderList, nav: 'bots', title: 'My Bots' },
  { pattern: '/bots/new', view: bots.renderCreate, nav: 'bots', title: 'Create Bot', crumbs: ['Bots', 'Create'] },
  { pattern: '/bots/:id', view: bot.render, nav: 'bots', title: 'Bot' },
  { pattern: '/bots/:id/:tab', view: bot.render, nav: 'bots', title: 'Bot' },
  { pattern: '/account', view: account.renderAccount, nav: 'account', title: 'Account' },
  { pattern: '/notifications', view: account.renderNotifications, nav: 'notifications', title: 'Notifications' },
  { pattern: '/admin', view: admin.renderDashboard, nav: 'admin', title: 'Admin Overview', admin: true },
  { pattern: '/admin/users', view: admin.renderUsers, nav: 'admin-users', title: 'Users', admin: true },
  { pattern: '/admin/bots', view: admin.renderBots, nav: 'admin-bots', title: 'Bots', admin: true },
  { pattern: '/admin/nodes', view: admin.renderNodes, nav: 'admin-nodes', title: 'Nodes', admin: true },
  { pattern: '/admin/deployments', view: admin.renderDeployments, nav: 'admin-deployments', title: 'Deployments', admin: true },
  { pattern: '/admin/resources', view: admin.renderResources, nav: 'admin-resources', title: 'Resources', admin: true },
  { pattern: '/admin/runtimes', view: admin.renderRuntimes, nav: 'admin-runtimes', title: 'Runtimes & Images', admin: true },
  { pattern: '/admin/logs', view: admin.renderLogs, nav: 'admin-logs', title: 'Audit Logs', admin: true },
  { pattern: '/admin/backups', view: admin.renderBackups, nav: 'admin-backups', title: 'Backups', admin: true },
  { pattern: '/admin/api-keys', view: admin.renderApiKeys, nav: 'admin-keys', title: 'API Keys', admin: true },
  { pattern: '/admin/announcements', view: admin.renderAnnouncements, nav: 'admin-announcements', title: 'Announcements', admin: true },
  { pattern: '/admin/security', view: admin.renderSecurity, nav: 'admin-security', title: 'Security', admin: true },
  { pattern: '/admin/settings', view: admin.renderSettings, nav: 'admin-settings', title: 'Settings', admin: true },
];

let unreadCount = 0;
let currentCleanup = null;

/* ------------------------------------------------------------------ shell */
function shellHtml() {
  const u = state.user;
  const adminNav = u && u.role === 'admin'
    ? `<div class="nav-section">Administration</div>${NAV_ADMIN.map(n => navItem(n)).join('')}`
    : '';
  return `<div class="shell">
    <aside class="sidebar" id="sidebar">
      <div class="brand">
        <div class="brand-mark">ZK</div>
        <div class="brand-text"><strong>ZK BOT CLOUD</strong><span>Bot hosting</span></div>
      </div>
      <nav class="nav">
        <div class="nav-section">Workspace</div>
        ${NAV_USER.map(n => navItem(n)).join('')}
        <div class="nav-section">Build</div>
        <a class="nav-item" href="/bots/new" data-link>${icon('plus')}<span>New bot</span></a>
        ${adminNav}
      </nav>
      <div class="nav-foot pos-rel" id="user-menu-host">
        <div class="avatar">${esc((u?.username || '?').slice(0, 2))}</div>
        <div class="who"><b>${esc(u?.username || '')}</b><span>${esc(u?.role || '')}</span></div>
        <button class="btn ghost icon sm" id="user-menu-btn" aria-label="Account menu">${icon('chevronDown')}</button>
      </div>
    </aside>
    <div class="main">
      <header class="topbar">
        <button class="btn ghost icon sm mobile-only" id="menu-toggle" aria-label="Open navigation">${icon('menu')}</button>
        <div class="crumbs" id="crumbs"></div>
        <div class="topbar-right">
          <span class="badge" id="socket-pill" title="Live connection"><i class="dot"></i><span>connecting</span></span>
          <a class="btn ghost icon" href="/notifications" data-link aria-label="Notifications" id="bell">${icon('bell')}</a>
          <a class="btn primary sm" href="/bots/new" data-link>${icon('plus')}New Bot</a>
        </div>
      </header>
      <main class="content" id="content"></main>
    </div>
  </div>`;
}

function navItem(n) {
  return `<a class="nav-item" href="${n.href}" data-link data-nav="${n.key}">${icon(n.icon)}<span>${esc(n.label)}</span><span class="count" data-count="${n.key}" hidden></span></a>`;
}

function mountShell() {
  root.innerHTML = shellHtml();
  root.hidden = false;
  document.getElementById('boot').remove();
  document.getElementById('menu-toggle').onclick = () => document.getElementById('sidebar').classList.toggle('open');
  document.getElementById('user-menu-btn').onclick = (e) => {
    e.stopPropagation();
    const host = document.getElementById('user-menu-host');
    const existing = host.querySelector('.menu');
    if (existing) return existing.remove();
    const menu = document.createElement('div');
    menu.className = 'menu';
    menu.innerHTML = `
      <div class="menu-item" data-go="/account">${icon('user')}Account settings</div>
      <div class="menu-item" data-go="/notifications">${icon('bell')}Notifications</div>
      <div class="menu-sep"></div>
      <div class="menu-item" id="logout-item">${icon('logout')}Sign out</div>`;
    host.appendChild(menu);
    menu.addEventListener('click', (ev) => {
      const go = ev.target.closest('[data-go]');
      if (go) { navigate(go.dataset.go); menu.remove(); }
    });
    document.getElementById('logout-item').onclick = () => logout();
    setTimeout(() => document.addEventListener('click', function close() { menu.remove(); document.removeEventListener('click', close); }), 0);
  };
  window.addEventListener('hashchange', () => renderRoute());
  document.addEventListener('click', (e) => {
    const link = e.target.closest('a[data-link]');
    if (!link) return;
    if (link.getAttribute('target') === '_blank' || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    document.getElementById('sidebar').classList.remove('open');
    navigate(link.getAttribute('href'));
  });
  initRealtime();
  refreshNotifications();
  setInterval(refreshNotifications, 45000);
}

function initRealtime() {
  connectRealtime();
  const pill = document.getElementById('socket-pill');
  const render = (connected) => {
    if (!pill) return;
    pill.innerHTML = `<i class="dot ${connected ? 'online' : 'offline'}"></i><span>${connected ? 'live' : 'reconnecting'}</span>`;
    pill.title = connected ? 'Live updates connected' : 'Live updates reconnecting…';
  };
  on('socket:status', ({ connected }) => render(connected));
  render(state.socketReady);
  on('notification', () => refreshNotifications());
  on('must-change-password', () => promptPasswordChange(true));
  on('bot:status', () => refreshNotifications());
}

async function refreshNotifications() {
  try {
    const data = await api('/notifications');
    unreadCount = data.unread || 0;
    const bell = document.getElementById('bell');
    if (bell) {
      bell.style.position = 'relative';
      bell.innerHTML = icon('bell') + (unreadCount ? `<span class="badge red" style="position:absolute;top:-4px;right:-5px;height:15px;padding:0 4px;font-size:9.5px">${unreadCount > 9 ? '9+' : unreadCount}</span>` : '');
    }
    const count = document.querySelector('[data-count="notifications"]');
    if (count) { count.hidden = !unreadCount; count.textContent = unreadCount; }
  } catch (_) {}
}

/* ----------------------------------------------------------------- router */
export function navigate(path, { replace = false } = {}) {
  if (replace) history.replaceState({}, '', path);
  else history.pushState({}, '', path);
  renderRoute();
}
window.zkNavigate = navigate;

function matchRoute(pathname) {
  const parts = pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  for (const route of ROUTES) {
    const rparts = route.pattern.split('/').filter(Boolean);
    if (rparts.length !== parts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < rparts.length; i++) {
      if (rparts[i].startsWith(':')) params[rparts[i].slice(1)] = decodeURIComponent(parts[i]);
      else if (rparts[i] !== parts[i]) { ok = false; break; }
    }
    if (ok) return { route, params };
  }
  return null;
}

async function renderRoute() {
  const pathname = location.pathname;
  if (!state.token) { renderLogin(); return; }
  if (pathname === '/login') { navigate('/', { replace: true }); return; }
  const match = matchRoute(pathname);
  if (!match) { renderNotFound(); return; }
  const { route, params } = match;
  if (route.admin && state.user?.role !== 'admin') {
    document.getElementById('content').innerHTML = `<div class="card">${notPermitted()}</div>`;
    return;
  }
  const content = document.getElementById('content');
  document.querySelectorAll('.nav-item').forEach(el => el.classList.toggle('active', el.dataset.nav === route.nav));
  if (currentCleanup) { try { currentCleanup(); } catch (_) {} currentCleanup = null; }
  content.innerHTML = `<div class="skeleton skel-line" style="width:30%;height:18px"></div><div class="skeleton skel-line" style="width:55%"></div>`;
  try {
    const cleanup = await route.view(content, params, { navigate, route, setTitle });
    currentCleanup = typeof cleanup === 'function' ? cleanup : null;
  } catch (e) {
    content.innerHTML = `<div class="card"><div class="card-body">
      <div class="notice danger">${icon('alert')}<div><b>Could not load this page</b><div class="small">${esc(e.message)}</div></div></div>
      <div style="margin-top:12px"><button class="btn" onclick="location.reload()">Reload</button></div></div></div>`;
  }
}

function setTitle(title, crumbs = []) {
  document.title = `${title} · ZK BOT CLOUD`;
  const host = document.getElementById('crumbs');
  if (!host) return;
  const items = ['ZK BOT CLOUD', ...crumbs];
  host.innerHTML = items.map((c, i) => i === items.length - 1
    ? `<b>${esc(c)}</b>`
    : `<span>${esc(c)}</span><span class="sep">${icon('chevron')}</span>`).join('');
}

function notPermitted() {
  return `<div class="empty"><div class="icon">${icon('lock')}</div><b>Administrator access required</b><p>This area is limited to administrator accounts.</p><a class="btn" href="/" data-link>Back to dashboard</a></div>`;
}

function renderNotFound() {
  document.getElementById('content').innerHTML = `<div class="card"><div class="empty"><div class="icon">${icon('search')}</div><b>Page not found</b><p>The page you requested does not exist.</p><a class="btn" href="/" data-link>Back to dashboard</a></div></div>`;
  setTitle('Not found');
}

/* ------------------------------------------------------------------ login */
function renderLogin(message = '') {
  document.getElementById('boot')?.remove();
  const params = new URLSearchParams(location.search);
  const expired = params.get('expired');
  root.hidden = false;
  root.innerHTML = `<div class="auth">
    <div class="auth-side">
      <div class="brand"><div class="brand-mark">ZK</div><div class="brand-text"><strong>ZK BOT CLOUD</strong><span>Bot hosting platform</span></div></div>
      <div class="auth-copy">
        <h1>Run your bots on infrastructure you control.</h1>
        <p>Isolated containers for Node.js and Python, a live console that actually streams, and remote nodes that connect out — no inbound ports required.</p>
        <div class="auth-points">
          <div class="auth-point">${icon('check')}<div><b style="color:var(--text-dim)">Container isolation</b> — CPU, memory and PID limits per bot.</div></div>
          <div class="auth-point">${icon('check')}<div><b style="color:var(--text-dim)">Real-time console</b> — stdout/stderr streamed over WebSockets.</div></div>
          <div class="auth-point">${icon('check')}<div><b style="color:var(--text-dim)">Multi-node</b> — daemons dial out, so NAT and Codespaces work.</div></div>
        </div>
      </div>
      <div class="auth-foot">ZK BOT CLOUD v1.0 · self-hosted</div>
    </div>
    <div class="auth-main">
      <div class="auth-card">
        <h2>Sign in</h2>
        <p class="sub">Use the credentials created by the installer.</p>
        ${expired ? `<div class="notice warn auth-error">${icon('alert')}<div>Your session expired. Sign in again to continue.</div></div>` : ''}
        ${message ? `<div class="notice danger auth-error">${icon('alert')}<div>${esc(message)}</div></div>` : ''}
        <form id="login-form" autocomplete="on">
          <div class="field"><label for="username">Username</label><input type="text" id="username" name="username" autocomplete="username" required autofocus></div>
          <div class="field"><label for="password">Password</label><input type="password" id="password" name="password" autocomplete="current-password" required></div>
          <button class="btn primary" type="submit" id="login-btn" style="width:100%;height:36px">Sign in</button>
        </form>
        <p class="tiny faint" style="margin-top:16px">Default credentials are only created once by <code>install.sh</code>. Change the password on first sign-in.</p>
      </div>
    </div>
  </div>`;
  setTitle?.('Sign in');
  const form = document.getElementById('login-form');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = document.getElementById('login-btn');
    btn.disabled = true; btn.textContent = 'Signing in…';
    try {
      const data = await api('/auth/login', { method: 'POST', body: {
        username: form.username.value.trim(), password: form.password.value,
      } });
      setSession(data.token, data.user);
      await bootAfterLogin(data.mustChangePassword);
    } catch (err) {
      btn.disabled = false; btn.textContent = 'Sign in';
      const host = form.parentElement.querySelector('.auth-error');
      if (host) host.remove();
      form.insertAdjacentHTML('beforebegin', `<div class="notice danger auth-error">${icon('alert')}<div>${esc(err.message)}</div></div>`);
    }
  };
}

async function bootAfterLogin(mustChangePassword) {
  try { state.config = await api('/public/config'); } catch (_) {}
  root.innerHTML = '';
  window.__version = state.config?.version || '1.0.0';
  mountShell();
  await renderRoute();
  if (mustChangePassword) promptPasswordChange(true);
}

/* ------------------------------------------------- first-login password change */
export function promptPasswordChange(force = false) {
  modal({
    title: 'Set a new password',
    dismissable: !force,
    body: `<p class="dim small">${force ? 'Your account is using an installer-generated or reset password. Set a new password before continuing.' : 'Choose a new password for your account.'}</p>
      <div class="field" style="margin-top:14px"><label>Current password</label><input type="password" id="cur-pw" autocomplete="current-password"></div>
      <div class="field"><label>New password</label><input type="password" id="new-pw" autocomplete="new-password"><span class="hint">At least 10 characters, letters and numbers.</span></div>
      <div class="field"><label>Confirm new password</label><input type="password" id="new-pw2" autocomplete="new-password"></div>`,
    footer: `${force ? '' : '<button class="btn" data-close>Cancel</button>'}<button class="btn primary" id="pw-save">Update password</button>`,
    onMount(el, close) {
      el.querySelector('[data-close]')?.addEventListener('click', close);
      el.querySelector('#pw-save').onclick = async () => {
        const current = el.querySelector('#cur-pw').value;
        const next = el.querySelector('#new-pw').value;
        const next2 = el.querySelector('#new-pw2').value;
        if (next !== next2) return toast('The new passwords do not match.', 'error');
        if (next.length < 10) return toast('Use at least 10 characters.', 'error');
        const btn = el.querySelector('#pw-save');
        btn.disabled = true;
        try {
          await api('/auth/change-password', { method: 'POST', body: { currentPassword: current, newPassword: next } });
          toast('Password updated.', 'success');
          const me = await api('/auth/me');
          setSession(state.token, me.user);
          close();
        } catch (e) { toast(e.message, 'error'); btn.disabled = false; }
      };
    },
  });
}

/* ------------------------------------------------------------------- boot */
(async function boot() {
  const hasToken = loadSession();
  if (!hasToken) { renderLogin(); return; }
  try {
    const me = await api('/auth/me');
    state.user = me.user;
    setSession(state.token, me.user);
    state.config = await api('/public/config').catch(() => null);
    mountShell();
    await renderRoute();
    if (me.mustChangePassword) promptPasswordChange(true);
  } catch (e) {
    setSession(null, null);
    renderLogin(e.status === 0 ? 'The panel server is not reachable.' : '');
  }
})();

export { statusBadge, emitLocal };
