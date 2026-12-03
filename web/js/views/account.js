/* Account settings, personal API keys and notifications. */
import { api, state, setSession } from '../api.js';
import { icon, esc, fmtMB, fmtDate, timeAgo, toast, modal, confirmDialog, copyText, empty, table } from '../ui.js';
import { promptPasswordChange } from '../app.js';

export async function renderAccount(container, params, ctx) {
  ctx.setTitle('Account', ['Workspace', 'Account']);
  const [{ user }, { keys }] = await Promise.all([api('/auth/me'), api('/account/api-keys')]);
  state.user = user;

  container.innerHTML = `
    <div class="page-head"><div class="grow"><h1>Account</h1><p>Profile, password and API access for <b>${esc(user.username)}</b>.</p></div>
      <div class="page-actions"><span class="badge ${user.role === 'admin' ? 'blue' : ''}">${esc(user.role)}</span></div></div>
    <div class="grid side">
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>Profile</h2></div>
          <div class="card-body">
            <div class="form-row">
              <div class="field"><label>Username</label><input type="text" value="${esc(user.username)}" disabled></div>
              <div class="field"><label>Email</label><input type="email" id="ac-email" value="${esc(user.email || '')}" placeholder="you@example.com"></div>
            </div>
            <button class="btn primary" id="ac-save">Save profile</button>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Password</h2><span class="sub">scrypt hashed</span></div>
          <div class="card-body">
            <p class="small dim">Passwords are stored as scrypt hashes and never leave the server in plain text.</p>
            <button class="btn" id="ac-password" style="margin-top:12px">${icon('lock')}Change password</button>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>API keys</h2><span class="sub">${keys.length} active</span>
            <div class="right"><button class="btn sm primary" id="key-new">${icon('plus')}New key</button></div></div>
          ${keys.length ? table({
            columns: [
              { label: 'Name', render: k => `<div class="name">${esc(k.name)}</div><div class="sub mono">${esc(k.prefix)}…</div>` },
              { label: 'Scopes', render: k => (k.scopes || '').split(',').map(s => `<span class="badge mono" style="margin:1px">${esc(s)}</span>`).join(' ') },
              { label: 'Last used', render: k => `<span class="tiny faint">${k.last_used ? esc(timeAgo(k.last_used)) : 'never'}</span>` },
              { label: 'Created', render: k => `<span class="tiny faint">${esc(fmtDate(k.created_at))}</span>` },
              { label: '', align: 'right', render: k => `<button class="btn sm danger" data-revoke="${k.id}">Revoke</button>` },
            ],
            rows: keys,
          }) : empty('key', 'No API keys', 'Create a key to manage bots and deployments programmatically.', `<button class="btn" id="key-empty">${icon('plus')}Create an API key</button>`)}
          <div class="card-foot"><a href="/docs/API.md" target="_blank" rel="noreferrer">API documentation ${icon('external')}</a></div>
        </div>
      </div>

      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>Quotas</h2></div>
          <div class="card-body">
            <dl class="kv">
              <dt>CPU</dt><dd>${user.quotas.cpu}%</dd>
              <dt>Memory</dt><dd>${fmtMB(user.quotas.ram)}</dd>
              <dt>Disk</dt><dd>${fmtMB(user.quotas.disk)}</dd>
              <dt>Max bots</dt><dd>${user.quotas.maxBots}</dd>
            </dl>
            <p class="tiny faint" style="margin-top:10px">Quotas are shared across all bots you own. Contact an administrator to raise them.</p>
          </div>
        </div>
        <div class="card">
          <div class="card-head"><h2>Session</h2></div>
          <div class="card-body">
            <dl class="kv">
              <dt>Member since</dt><dd>${esc(fmtDate(user.createdAt))}</dd>
              <dt>Status</dt><dd>${esc(user.status)}</dd>
              <dt>Role</dt><dd>${esc(user.role)}</dd>
            </dl>
            <div class="divider"></div>
            <button class="btn danger" id="ac-logout">${icon('logout')}Sign out</button>
          </div>
        </div>
      </div>
    </div>`;

  container.querySelector('#ac-save').onclick = async () => {
    try {
      const res = await api('/auth/account', { method: 'PATCH', body: { email: container.querySelector('#ac-email').value.trim() } });
      state.user = res.user; setSession(state.token, res.user);
      toast('Profile updated.', 'success');
    } catch (e) { toast(e.message, 'error'); }
  };
  container.querySelector('#ac-password').onclick = () => promptPasswordChange(false);
  container.querySelector('#ac-logout').onclick = async () => {
    if (!(await confirmDialog({ title: 'Sign out?', message: 'Your session ends on this device.', confirmLabel: 'Sign out' }))) return;
    setSession(null, null);
    location.href = '/login';
  };

  const newKey = () => {
    modal({
      title: 'Create API key',
      body: `<div class="field"><label>Key name</label><input type="text" id="k-name" placeholder="CI deploy key"></div>
        <div class="field"><label>Scopes</label>
          <div class="stack" style="gap:7px">${[['bots:read', 'Read bots and status'], ['bots:write', 'Start/stop/restart and edit'], ['bots:delete', 'Delete bots'], ['files', 'Read and write files'], ['env', 'Manage environment variables'], ['deploy', 'Trigger deployments'], ['logs', 'Read logs'], ['backups', 'Create and restore backups']].map(([s, d]) => `<label class="check"><input type="checkbox" value="${s}" ${s === 'bots:read' ? 'checked' : ''}><span>${esc(d)} <code class="faint">${s}</code></span></label>`).join('')}</div>
        </div>`,
      footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="k-create">Create key</button>`,
      onMount(el, close) {
        el.querySelector('[data-close]').onclick = close;
        el.querySelector('#k-create').onclick = async () => {
          const scopes = [...el.querySelectorAll('input[type=checkbox]:checked')].map(c => c.value);
          try {
            const res = await api('/account/api-keys', { method: 'POST', body: { name: el.querySelector('#k-name').value.trim() || 'API key', scopes } });
            close();
            modal({
              title: 'API key created',
              body: `<p class="small dim">Copy this key now. It is stored hashed and cannot be shown again.</p>
                <div class="code-block" style="margin-top:12px">${esc(res.key)}</div>`,
              footer: `<button class="btn primary" id="k-copy">${icon('copy')}Copy key</button>`,
              onMount(el2, close2) { el2.querySelector('#k-copy').onclick = () => copyText(res.key, 'API key copied'); close2(); },
            });
            location.reload();
          } catch (e) { toast(e.message, 'error'); }
        };
      },
    });
  };
  container.querySelector('#key-new').onclick = newKey;
  container.querySelector('#key-empty')?.addEventListener('click', newKey);
  container.querySelectorAll('[data-revoke]').forEach(b => b.onclick = async () => {
    if (!(await confirmDialog({ title: 'Revoke API key?', message: 'Requests using this key will immediately fail.', confirmLabel: 'Revoke', danger: true }))) return;
    try { await api(`/account/api-keys/${b.dataset.revoke}`, { method: 'DELETE' }); toast('Key revoked.', 'success'); b.closest('tr').remove(); }
    catch (e) { toast(e.message, 'error'); }
  });
}

export async function renderNotifications(container, params, ctx) {
  ctx.setTitle('Notifications', ['Workspace', 'Notifications']);
  const load = async () => {
    const data = await api('/notifications');
    const list = data.notifications || [];
    container.innerHTML = `
      <div class="page-head">
        <div class="grow"><h1>Notifications</h1><p>${data.unread} unread · deployment, crash and node events.</p></div>
        <div class="page-actions"><button class="btn" id="nt-read" ${data.unread ? '' : 'disabled'}>${icon('check')}Mark all read</button></div>
      </div>
      <div class="card">
        ${list.length ? `<div class="split-list">${list.map(n => `
          <div class="split-item" style="align-items:flex-start">
            <span class="dot ${n.is_read ? 'stopped' : 'starting'}" style="margin-top:6px"></span>
            <div class="grow">
              <div class="inline"><span class="badge mono">${esc(n.type)}</span>
                ${!n.is_read ? '<span class="badge blue">new</span>' : ''}
                <span class="tiny faint">${esc(timeAgo(n.created_at))}</span></div>
              <div class="small dim" style="margin-top:4px">${esc(n.message)}</div>
            </div>
            <button class="btn ghost icon sm" data-dismiss="${n.id}" title="Delete">${icon('x')}</button>
          </div>`).join('')}</div>`
        : empty('bell', 'No notifications', 'You will see deployment results, crashes and node events here.')}
      </div>`;
    container.querySelector('#nt-read')?.addEventListener('click', async () => {
      await api('/notifications/read', { method: 'POST', body: {} });
      toast('All notifications marked as read.', 'success');
      load();
    });
    container.querySelectorAll('[data-dismiss]').forEach(b => b.onclick = async () => {
      await api(`/notifications/${b.dataset.dismiss}`, { method: 'DELETE' });
      load();
    });
  };
  await load();
}
