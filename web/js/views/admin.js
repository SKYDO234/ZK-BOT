/* Administrator views. */
import { api } from '../api.js';
import {
  icon, esc, fmtMB, fmtBytes, fmtDuration, fmtDate, timeAgo, statusBadge, table, empty,
  toast, modal, confirmDialog, copyText, lineChart, skeletonStats,
} from '../ui.js';

const head = (title, sub, actions = '') => `<div class="page-head">
  <div class="grow"><h1>${esc(title)}</h1><p>${sub}</p></div>
  <div class="page-actions">${actions}</div></div>`;

/* ------------------------------------------------------------------ dashboard */
export async function renderDashboard(container, params, ctx) {
  ctx.setTitle('Admin Overview', ['Administration', 'Overview']);
  container.innerHTML = skeletonStats(4);
  const d = await api('/admin/dashboard');
  const c = d.counts;
  const series = [], deploysByDay = {};
  for (const row of d.deploysSeries || []) {
    deploysByDay[row.day] = deploysByDay[row.day] || { success: 0, failed: 0 };
    deploysByDay[row.day][row.status] = (deploysByDay[row.day][row.status] || 0) + row.c;
  }

  container.innerHTML = `
    ${head('Platform overview', `ZK BOT CLOUD v${esc(window.__version || '1.0.0')} · ${d.nodesOnline}/${d.nodesTotal} nodes online · ${d.daemons} daemon connections`)}
    <div class="grid cols-4">
      ${stat('users', 'Accounts', c.users, `${c.activeUsers} active`)}
      ${stat('bot', 'Bots', c.bots, `${c.runningBots} running`)}
      ${stat('server', 'Nodes', `${d.nodesOnline}<small>/${d.nodesTotal}</small>`, `${d.daemons} daemon sockets`)}
      ${stat('rocket', 'Deployments 24h', c.deployments24h, c.failedDeployments24h ? `${c.failedDeployments24h} failed` : 'no failures', c.failedDeployments24h ? 'warn' : '')}
    </div>

    <div class="grid side" style="margin-top:14px">
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>Running bots & average CPU</h2><span class="sub">24h</span></div>
          <div class="card-body">${d.series.length > 1 ? lineChart(d.series.map(s => ({ ...s, cpu: Number(s.cpu) || 0 })), { valueKey: 'cpu', label: 'Average CPU' }) : empty('chart', 'No samples yet', 'Metrics appear once bots start running.')}</div>
        </div>
        <div class="card">
          <div class="card-head"><h2>Deployments</h2><span class="sub">last 7 days</span>
            <div class="right"><a class="btn ghost sm" href="/admin/deployments" data-link>All deployments${icon('chevron')}</a></div></div>
          ${Object.keys(deploysByDay).length ? table({
            columns: [
              { label: 'Day', render: r => `<span class="mono tiny">${esc(r.day)}</span>` },
              { label: 'Successful', align: 'right', render: r => `<span class="badge green">${r.success}</span>` },
              { label: 'Failed', align: 'right', render: r => r.failed ? `<span class="badge red">${r.failed}</span>` : '0' },
              { label: 'Total', align: 'right', render: r => r.success + r.failed },
            ],
            rows: Object.entries(deploysByDay).map(([day, v]) => ({ day, success: v.success || 0, failed: v.failed || 0 })).reverse(),
          }) : empty('rocket', 'No deployments yet', 'Deployments appear here once users deploy bots.')}
        </div>
      </div>
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>Nodes</h2><div class="right"><a class="btn ghost sm" href="/admin/nodes" data-link>Manage</a></div></div>
          <div class="split-list">${d.nodes.map(n => `<div class="split-item">
            <span class="dot ${esc(n.status)}"></span>
            <div class="grow"><div class="small">${esc(n.name)} <span class="badge mono">${esc(n.type)}</span></div>
              <div class="tiny faint">${esc(n.hostname || '—')} · ${n.botCount} bots · ${n.daemonVersion ? 'v' + esc(n.daemonVersion) : 'no daemon'}</div></div>
            ${statusBadge(n.status)}</div>`).join('')}</div>
        </div>
        <div class="card">
          <div class="card-head"><h2>Allocated capacity</h2></div>
          <div class="card-body stack">
            ${allocRow('CPU', d.allocated.cpu, 800, '%')}
            ${allocRow('RAM', d.allocated.ram, 8192, 'MB')}
            ${allocRow('Disk', d.allocated.disk, 20480, 'MB')}
            <div class="tiny faint">Sum of limits across ${c.bots} bots, independent of node capacity.</div>
          </div>
        </div>
        <div class="card">
          <div class="card-head"><h2>Runtime</h2></div>
          <div class="card-body">
            <dl class="kv">
              <dt>Execution</dt><dd>${d.docker.ready ? `<span class="badge green">Docker ${esc(d.docker.version)}</span>` : `<span class="badge amber">process fallback</span>`}</dd>
              <dt>Panel</dt><dd class="tiny">Node ${esc(d.system.node)} · ${esc(d.system.platform)}</dd>
              <dt>Uptime</dt><dd>${esc(fmtDuration(d.system.uptime))}</dd>
              <dt>Memory</dt><dd>${esc(fmtBytes(d.system.memory))} RSS</dd>
              <dt>Maintenance</dt><dd>${d.maintenance ? '<span class="badge amber">enabled</span>' : '<span class="badge green">off</span>'}</dd>
            </dl>
          </div>
        </div>
        <div class="card">
          <div class="card-head"><h2>Recent activity</h2><div class="right"><a class="btn ghost sm" href="/admin/logs" data-link>Audit log</a></div></div>
          <div class="split-list">${(d.audit || []).slice(0, 7).map(a => `<div class="split-item" style="padding:9px 14px">
            <div class="grow"><div class="small mono" style="font-size:11.5px">${esc(a.action)}</div>
              <div class="tiny faint">${esc(a.username || 'system')}${a.target ? ' · ' + esc(a.target) : ''}</div></div>
            <span class="tiny faint">${esc(timeAgo(a.created_at))}</span></div>`).join('') || '<div class="empty" style="padding:20px"><b>No activity</b></div>'}</div>
        </div>
      </div>
    </div>`;

  function stat(ic, label, value, foot, tone = '') {
    return `<div class="card stat"><div class="label">${icon(ic)}${esc(label)}</div><div class="value">${value}</div>
      <div class="foot" style="${tone === 'warn' ? 'color:var(--amber)' : ''}">${esc(foot)}</div></div>`;
  }
  function allocRow(label, used, max, unit) {
    const pct = Math.min(100, (Number(used) / max) * 100);
    return `<div><div class="meter-row"><span>${label}</span><b>${used} ${unit}</b></div><div class="meter"><i class="${pct > 85 ? 'warn' : ''}" style="width:${pct}%"></i></div></div>`;
  }
}

/* ---------------------------------------------------------------------- users */
export async function renderUsers(container, params, ctx) {
  ctx.setTitle('Users', ['Administration', 'Users']);
  let search = '';
  const load = async () => {
    const data = await api(`/admin/users?search=${encodeURIComponent(search)}`);
    const users = data.users || [];
    container.innerHTML = `
      ${head('Users', `${users.length} accounts · role-based access with per-user quotas`, `
        <div class="search">${icon('search')}<input type="search" id="u-search" placeholder="Search users" value="${esc(search)}" style="width:200px"></div>
        <button class="btn primary" id="u-new">${icon('plus')}New user</button>`)}
      <div class="card">
        ${table({
          columns: [
            { label: 'User', render: u => `<div class="name">${esc(u.username)} ${u.role === 'admin' ? '<span class="badge blue">admin</span>' : ''}</div><div class="sub">${esc(u.email || 'no email')}</div>` },
            { label: 'Status', render: u => statusBadge(u.status) },
            { label: 'Bots', render: u => `${u.botCount} / ${u.quotas.maxBots}` },
            { label: 'CPU', render: u => `${u.quotas.cpu}%` },
            { label: 'RAM', render: u => fmtMB(u.quotas.ram) },
            { label: 'Disk', render: u => fmtMB(u.quotas.disk) },
            { label: 'Created', render: u => `<span class="tiny faint">${esc(timeAgo(u.createdAt))}</span>` },
            { label: '', align: 'right', render: u => `<div class="inline" style="justify-content:flex-end">
                <button class="btn sm ghost" data-edit="${u.id}">Edit</button>
                <button class="btn sm ghost" data-reset="${u.id}" title="Reset password">${icon('key')}</button>
                <button class="btn sm ghost" data-toggle="${u.id}" data-status="${u.status}" title="${u.status === 'active' ? 'Suspend' : 'Activate'}">${icon(u.status === 'active' ? 'lock' : 'check')}</button>
                <button class="btn sm ghost" data-del="${u.id}" data-name="${esc(u.username)}" title="Delete">${icon('trash')}</button>
              </div>` },
          ],
          rows: users,
          emptyHtml: empty('users', 'No users found', search ? `Nothing matches "${search}".` : 'Create the first user account.'),
        })}
      </div>`;

    const s = container.querySelector('#u-search');
    s.onchange = () => { search = s.value.trim(); load(); };
    container.querySelector('#u-new').onclick = () => userModal(null, load);
    container.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => userModal(users.find(u => u.id === Number(b.dataset.edit)), load));
    container.querySelectorAll('[data-reset]').forEach(b => b.onclick = async () => {
      const u = users.find(x => x.id === Number(b.dataset.reset));
      if (!(await confirmDialog({ title: `Reset password for ${u.username}?`, message: 'A new password is generated and the user must change it on next sign-in.', confirmLabel: 'Reset password', danger: true }))) return;
      try {
        const res = await api(`/admin/users/${u.id}/reset-password`, { method: 'POST' });
        modal({ title: 'Password reset', body: `<p class="small dim">Share this one-time password securely. It is shown only once.</p><div class="code-block" style="margin-top:10px">${esc(res.password)}</div>`, footer: `<button class="btn primary" id="cp">${icon('copy')}Copy</button>`, onMount(el, close) { el.querySelector('#cp').onclick = () => copyText(res.password, 'Password copied'); } });
      } catch (e) { toast(e.message, 'error'); }
    });
    container.querySelectorAll('[data-toggle]').forEach(b => b.onclick = async () => {
      const status = b.dataset.status === 'active' ? 'suspended' : 'active';
      try { await api(`/admin/users/${b.dataset.toggle}`, { method: 'PATCH', body: { status } }); toast(`User ${status}.`, 'success'); load(); }
      catch (e) { toast(e.message, 'error'); }
    });
    container.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      if (!(await confirmDialog({ title: `Delete ${b.dataset.name}?`, message: 'All bots owned by this user are deleted too. This cannot be undone.', confirmLabel: 'Delete user', danger: true, requireText: b.dataset.name }))) return;
      try { await api(`/admin/users/${b.dataset.del}`, { method: 'DELETE' }); toast('User deleted.', 'success'); load(); }
      catch (e) { toast(e.message, 'error'); }
    });
  };
  await load();
}

function userModal(user, done) {
  const editing = Boolean(user);
  modal({
    title: editing ? `Edit ${user.username}` : 'Create user',
    wide: true,
    body: `<div class="form-row">
        <div class="field"><label>Username</label><input type="text" id="u-name" value="${esc(user?.username || '')}" ${editing ? 'disabled' : ''} placeholder="operator"></div>
        <div class="field"><label>Email</label><input type="email" id="u-email" value="${esc(user?.email || '')}" placeholder="optional"></div>
      </div>
      <div class="form-row">
        <div class="field"><label>Role</label><select id="u-role" ${editing ? '' : ''}><option value="user" ${user?.role === 'user' ? 'selected' : ''}>User</option><option value="admin" ${user?.role === 'admin' ? 'selected' : ''}>Administrator</option></select></div>
        <div class="field"><label>${editing ? 'Status' : 'Initial password'}</label>
          ${editing ? `<select id="u-status"><option value="active" ${user?.status === 'active' ? 'selected' : ''}>Active</option><option value="suspended" ${user?.status === 'suspended' ? 'selected' : ''}>Suspended</option></select>`
            : `<input type="text" id="u-password" placeholder="leave empty to generate">`}
        </div>
      </div>
      <div class="section-title">Quotas</div>
      <div class="form-row">
        <div class="field"><label>CPU (%)</label><input type="number" id="u-cpu" value="${user?.quotas.cpu ?? 200}" min="10" max="800"></div>
        <div class="field"><label>RAM (MB)</label><input type="number" id="u-ram" value="${user?.quotas.ram ?? 1024}" min="128"></div>
      </div>
      <div class="form-row">
        <div class="field"><label>Disk (MB)</label><input type="number" id="u-disk" value="${user?.quotas.disk ?? 2048}" min="256"></div>
        <div class="field"><label>Max bots</label><input type="number" id="u-max" value="${user?.quotas.maxBots ?? 5}" min="1" max="200"></div>
      </div>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="u-save">${editing ? 'Save changes' : 'Create user'}</button>`,
    onMount(el, close) {
      el.querySelector('[data-close]').onclick = close;
      el.querySelector('#u-save').onclick = async () => {
        const body = {
          role: el.querySelector('#u-role').value,
          email: el.querySelector('#u-email').value.trim(),
          cpu: Number(el.querySelector('#u-cpu').value),
          ram: Number(el.querySelector('#u-ram').value),
          disk: Number(el.querySelector('#u-disk').value),
          maxBots: Number(el.querySelector('#u-max').value),
        };
        try {
          if (editing) {
            body.status = el.querySelector('#u-status').value;
            await api(`/admin/users/${user.id}`, { method: 'PATCH', body });
            toast('User updated.', 'success');
          } else {
            body.username = el.querySelector('#u-name').value.trim();
            const pw = el.querySelector('#u-password').value.trim();
            if (pw) body.password = pw;
            const res = await api('/admin/users', { method: 'POST', body });
            if (res.generatedPassword) {
              modal({ title: 'User created', body: `<p class="small dim">Copy the password for <b>${esc(res.user.username)}</b>. It is shown only once.</p><div class="code-block" style="margin-top:10px">${esc(res.generatedPassword)}</div>`, footer: `<button class="btn primary" id="cp">Copy password</button>`, onMount(el2) { el2.querySelector('#cp').onclick = () => copyText(res.generatedPassword, 'Password copied'); } });
            } else toast('User created.', 'success');
          }
          close(); done();
        } catch (e) { toast(e.message, 'error'); }
      };
    },
  });
}

/* ----------------------------------------------------------------------- bots */
export async function renderBots(container, params, ctx) {
  ctx.setTitle('Bots', ['Administration', 'Bots']);
  const load = async () => {
    const data = await api('/admin/bots');
    const bots = data.bots || [];
    container.innerHTML = `
      ${head('All bots', `${bots.length} bots across every account`)}
      <div class="card">
        ${table({
          columns: [
            { label: 'Bot', render: b => `<div class="name">${esc(b.name)}</div><div class="sub">#${b.id} · ${esc(b.owner || 'unknown')}</div>` },
            { label: 'Runtime', render: b => `<span class="badge">${esc(b.runtime === 'python' ? 'Python' : 'Node')} ${esc(b.runtimeVersion)}</span>` },
            { label: 'Node', render: b => esc(b.nodeName || '—') },
            { label: 'Status', render: b => statusBadge(b.status) },
            { label: 'Limits', render: b => `<span class="mono tiny">${b.limits.cpu}% · ${b.limits.ram}MB · ${b.limits.disk}MB</span>` },
            { label: 'Crashes', render: b => b.crashCount || 0 },
            { label: 'Uptime', render: b => b.status === 'running' ? esc(fmtDuration(b.uptime)) : '<span class="faint">—</span>' },
            { label: '', align: 'right', render: b => `<div class="inline" style="justify-content:flex-end">
                ${['running', 'starting'].includes(b.status)
                  ? `<button class="btn sm" data-act="${b.id}:stop">Stop</button><button class="btn sm" data-act="${b.id}:restart">Restart</button>`
                  : `<button class="btn sm primary" data-act="${b.id}:start">Start</button>`}
                <button class="btn sm ghost" data-del="${b.id}" data-name="${esc(b.name)}">${icon('trash')}</button></div>` },
          ],
          rows: bots,
          emptyHtml: empty('bot', 'No bots', 'No bots have been created on this platform yet.'),
        })}
      </div>`;
    container.querySelectorAll('[data-act]').forEach(b => b.onclick = async () => {
      const [id, action] = b.dataset.act.split(':');
      b.disabled = true;
      try { await api(`/admin/bots/${id}/actions/${action}`, { method: 'POST' }); toast(`${action} requested.`, 'success'); load(); }
      catch (e) { toast(e.message, 'error'); b.disabled = false; }
    });
    container.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      if (!(await confirmDialog({ title: `Delete ${b.dataset.name}?`, message: 'The bot and all of its data are removed from the node.', confirmLabel: 'Delete bot', danger: true, requireText: b.dataset.name }))) return;
      try { await api(`/admin/bots/${b.dataset.del}`, { method: 'DELETE' }); toast('Bot deleted.', 'success'); load(); }
      catch (e) { toast(e.message, 'error'); }
    });
  };
  await load();
}

/* ---------------------------------------------------------------------- nodes */
export async function renderNodes(container, params, ctx) {
  ctx.setTitle('Nodes', ['Administration', 'Nodes']);
  const load = async () => {
    const data = await api('/admin/nodes');
    const nodes = data.nodes || [];
    container.innerHTML = `
      ${head('Nodes', 'The local node runs with the panel. Remote daemons connect outward — no inbound ports needed.', `
        <button class="btn" id="n-refresh">${icon('refresh')}Refresh</button>
        <button class="btn primary" id="n-add">${icon('plus')}Add node</button>`)}
      <div class="grid cols-2">
        ${nodes.map(n => nodeCard(n)).join('')}
      </div>
      <div class="card" style="margin-top:14px">
        <div class="card-head"><h2>How remote nodes work</h2></div>
        <div class="card-body">
          <div class="grid cols-3">
            <div><div class="small dim" style="font-weight:500;margin-bottom:4px">1 · Generate a node</div><div class="tiny faint">Add a node and the panel generates a <code>zkn_</code> token, shown only once.</div></div>
            <div><div class="small dim" style="font-weight:500;margin-bottom:4px">2 · Run the install command</div><div class="tiny faint">The script installs the daemon, writes a 0600 config and enables systemd when available.</div></div>
            <div><div class="small dim" style="font-weight:500;margin-bottom:4px">3 · Daemon dials out</div><div class="tiny faint">The daemon opens an authenticated WebSocket to this panel, so NAT and Codespaces work.</div></div>
          </div>
        </div>
      </div>`;

    container.querySelector('#n-refresh').onclick = load;
    container.querySelector('#n-add').onclick = addNodeModal;
    container.querySelectorAll('[data-node-action]').forEach(b => b.onclick = async () => {
      const [id, action] = b.dataset.nodeAction.split(':');
      b.disabled = true;
      try {
        if (action === 'test') {
          const res = await api(`/admin/nodes/${id}/test`, { method: 'POST' });
          modal({ title: 'Node reachable', body: `<p class="small dim">Live host information from the daemon:</p><div class="code-block" style="margin-top:10px">${esc(JSON.stringify(res.hostInfo, null, 2))}</div>`, footer: '<button class="btn" data-close>Close</button>', onMount(el, close) { el.querySelector('[data-close]').onclick = close; } });
        } else if (action === 'reconnect') {
          await api(`/admin/nodes/${id}/reconnect`, { method: 'POST' });
          toast('Connection dropped — the daemon reconnects automatically.', 'success');
        } else if (action === 'toggle') {
          const n = nodes.find(x => x.id === Number(id));
          await api(`/admin/nodes/${id}`, { method: 'PATCH', body: { status: n.status === 'disabled' ? 'offline' : 'disabled' } });
          toast(n.status === 'disabled' ? 'Node enabled.' : 'Node disabled.', 'success'); load();
        } else if (action === 'rotate') {
          if (!(await confirmDialog({ title: 'Rotate node token?', message: 'The old token stops working immediately and the daemon is disconnected. You will receive a new one-time install command.', confirmLabel: 'Rotate token', danger: true }))) return;
          const res = await api(`/admin/nodes/${id}/rotate-token`, { method: 'POST' });
          showInstall(res.install, nodes.find(x => x.id === Number(id)));
          load();
        } else if (action === 'install') {
          try {
            const res = await api(`/admin/nodes/${id}/install`);
            showInstall(res.install, nodes.find(x => x.id === Number(id)));
          } catch (e) {
            if (e.status === 410) {
              toast('The token is only shown once. Rotate it to generate a new command.', 'warn');
            } else toast(e.message, 'error');
          }
        } else if (action === 'delete') {
          const n = nodes.find(x => x.id === Number(id));
          if (!(await confirmDialog({ title: `Remove node "${n.name}"?`, message: 'The daemon is disconnected and the node record deleted. Bots must be moved first.', confirmLabel: 'Remove node', danger: true, requireText: n.name }))) return;
          await api(`/admin/nodes/${id}`, { method: 'DELETE' });
          toast('Node removed.', 'success'); load();
        }
      } catch (e) { toast(e.message, 'error'); }
      b.disabled = false;
    });
  };

  function nodeCard(n) {
    const hi = n.hostInfo || {};
    return `<div class="card">
      <div class="card-head">
        <span class="dot ${esc(n.status)}"></span>
        <h2>${esc(n.name)}</h2>
        <span class="badge mono">${esc(n.type)}</span>
        ${statusBadge(n.status)}
        <div class="right">${n.type === 'remote' ? `<button class="btn sm ghost" data-node-action="${n.id}:install">Install</button>` : ''}
          <button class="btn sm ghost" data-node-action="${n.id}:test">Test</button></div>
      </div>
      <div class="card-body">
        <dl class="kv" style="grid-template-columns:110px minmax(0,1fr)">
          <dt>Hostname</dt><dd>${esc(n.hostname || '—')}</dd>
          <dt>Address</dt><dd class="mono tiny">${esc(n.ip || '—')}${n.port ? ':' + n.port : ''}</dd>
          <dt>Hardware</dt><dd>${n.cpu_cores || '—'} cores · ${fmtMB(n.ram_mb)} RAM · ${fmtMB(n.disk_mb)} disk</dd>
          <dt>Platform</dt><dd>${esc(hi.platform || '—')}</dd>
          <dt>Docker</dt><dd>${n.dockerReady ? `<span class="badge green">ready</span>` : `<span class="badge amber">unavailable</span>`}</dd>
          <dt>Daemon</dt><dd>${n.daemonVersion ? 'v' + esc(n.daemonVersion) : (n.type === 'local' ? 'built-in' : 'not connected')}</dd>
          <dt>Bots</dt><dd>${n.botCount}</dd>
          <dt>Last seen</dt><dd>${n.lastSeen ? esc(timeAgo(n.lastSeen)) : 'never'}</dd>
          <dt>Location</dt><dd>${esc(n.location || '—')}</dd>
        </dl>
        ${n.dockerError && !n.dockerReady ? `<div class="notice warn" style="margin-top:12px">${icon('alert')}<div class="tiny">${esc(n.dockerError)}</div></div>` : ''}
        ${n.type === 'remote' ? `<div class="divider"></div>
          <div class="inline">
            <button class="btn sm" data-node-action="${n.id}:reconnect">Force reconnect</button>
            <button class="btn sm" data-node-action="${n.id}:rotate">Rotate token</button>
            <button class="btn sm" data-node-action="${n.id}:toggle">${n.status === 'disabled' ? 'Enable' : 'Disable'}</button>
            <div class="grow"></div>
            <button class="btn sm ghost" data-node-action="${n.id}:delete">Remove</button>
          </div>` : `<div class="divider"></div><div class="tiny faint">Built-in node — Docker runs on the panel host. Manage runtime images under Runtimes & Images.</div>`}
      </div>
    </div>`;
  }

  function showInstall(install, node) {
    const warnings = (install.warnings || []).map(w => `<div class="notice warn" style="margin-top:8px">${icon('alert')}<div class="tiny">${esc(w)}</div></div>`).join('');
    modal({
      title: `Install daemon · ${node ? node.name : 'node'}`,
      wide: true,
      body: `<p class="small dim">Run this on the new machine. It installs Node.js if needed, writes a locked config, and starts the daemon (systemd when available).</p>
        <div class="code-block" style="margin-top:12px;position:relative">${esc(install.command)}</div>
        <div class="inline" style="margin-top:10px">
          <button class="btn primary sm" id="ic-copy">${icon('copy')}Copy command</button>
          <span class="tiny faint">Link expires in ${Math.round((install.sigExpiresIn || 900) / 60)} minutes · single use</span>
        </div>
        ${warnings}
        <div class="notice info" style="margin-top:12px">${icon('info')}<div class="tiny">No inbound firewall ports, public IP or reverse proxy are required — the daemon connects out to <code>${esc(install.panelUrl)}</code>.</div></div>
        <div class="notice" style="margin-top:8px">${icon('terminal')}<div class="tiny">No systemd (Codespaces, containers)? Use:<br><code>${esc(install.alternateCommand)}</code></div></div>`,
      footer: `<button class="btn" data-close>Close</button>`,
      onMount(el, close) {
        el.querySelector('[data-close]').onclick = close;
        el.querySelector('#ic-copy').onclick = () => copyText(install.command, 'Install command copied');
      },
    });
  }

  function addNodeModal() {
    modal({
      title: 'Add node',
      body: `<p class="small dim">Only a name is required. The panel generates a secure token and a one-time install command.</p>
        <div class="field" style="margin-top:12px"><label>Node name</label><input type="text" id="nn-name" placeholder="hetzner-fsn1" maxlength="60"></div>
        <div class="field"><label>Location <span class="faint">(optional)</span></label><input type="text" id="nn-loc" placeholder="Falkenstein, DE"></div>`,
      footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="nn-create">Generate node</button>`,
      onMount(el, close) {
        el.querySelector('[data-close]').onclick = close;
        el.querySelector('#nn-create').onclick = async () => {
          const name = el.querySelector('#nn-name').value.trim();
          if (!name) return toast('Node name is required.', 'warn');
          try {
            const res = await api('/admin/nodes', { method: 'POST', body: { name, location: el.querySelector('#nn-loc').value.trim() } });
            close();
            toast('Node created. Run the install command on the target machine.', 'success');
            showInstall(res.install, res.node);
            load();
          } catch (e) { toast(e.message, 'error'); }
        };
      },
    });
  }

  await load();
}

/* ---------------------------------------------------------------- deployments */
export async function renderDeployments(container, params, ctx) {
  ctx.setTitle('Deployments', ['Administration', 'Deployments']);
  let status = '';
  const load = async () => {
    const data = await api(`/admin/deployments?limit=150${status ? '&status=' + status : ''}`);
    const deployments = data.deployments || [];
    container.innerHTML = `
      ${head('Deployments', `${deployments.length} recent runs · failures include the real error from the node`, `
        <select id="d-status" style="width:150px"><option value="">All statuses</option>${['success', 'failed', 'running'].map(s => `<option value="${s}" ${status === s ? 'selected' : ''}>${s}</option>`).join('')}</select>
        <button class="btn" id="d-reload">${icon('refresh')}Reload</button>`)}
      <div class="card">
        ${table({
          columns: [
            { label: '#', render: d => `<span class="mono tiny">${d.id}</span>` },
            { label: 'Bot', render: d => `<div class="name">${esc(d.bot_name)}</div><div class="sub">${esc(d.username || '')}</div>` },
            { label: 'Status', render: d => statusBadge(d.status) },
            { label: 'Source', render: d => `<span class="badge">${esc(d.source)}</span>${d.branch ? ` <span class="tiny faint">${esc(d.branch)}</span>` : ''}` },
            { label: 'Commit', render: d => d.commit_sha ? `<span class="mono tiny">${esc(String(d.commit_sha).slice(0, 8))}</span>` : '—' },
            { label: 'Duration', render: d => d.duration_ms ? esc(fmtDuration(d.duration_ms / 1000)) : '—' },
            { label: 'Started', render: d => `<span class="tiny faint">${esc(timeAgo(d.created_at))}</span>` },
            { label: '', align: 'right', render: d => `<button class="btn sm ghost" data-log="${d.id}">Log</button>` },
          ],
          rows: deployments,
          emptyHtml: empty('rocket', 'No deployments', 'Deployments from all users appear here.'),
        })}
      </div>`;
    container.querySelector('#d-status').onchange = (e) => { status = e.target.value; load(); };
    container.querySelector('#d-reload').onclick = load;
    container.querySelectorAll('[data-log]').forEach(b => b.onclick = async () => {
      try {
        const res = await api(`/admin/deployments/${b.dataset.log}`);
        const dep = res.deployment;
        modal({
          title: `Deployment #${dep.id} · ${dep.status}`,
          wide: true,
          body: `<div class="inline" style="margin-bottom:10px"><span class="badge">${esc(dep.source)}</span>${dep.branch ? `<span class="badge mono">${esc(dep.branch)}</span>` : ''}${dep.error ? `<span class="badge red">${esc(dep.error).slice(0, 90)}</span>` : ''}</div>
            <div class="terminal" style="border-radius:8px"><div class="terminal-body" style="max-height:50vh">${(dep.log || '(empty)').split('\n').map(l => `<span class="ln ${/error|failed/i.test(l) ? 'err' : ''}">${esc(l)}</span>`).join('')}</div></div>`,
          footer: '<button class="btn" data-close>Close</button>',
          onMount(el, close) { el.querySelector('[data-close]').onclick = close; },
        });
      } catch (e) { toast(e.message, 'error'); }
    });
  };
  await load();
}

/* ------------------------------------------------------------------ resources */
export async function renderResources(container, params, ctx) {
  ctx.setTitle('Resources', ['Administration', 'Resources']);
  const d = await api('/admin/resources');
  container.innerHTML = `
    ${head('Resources', 'Live host telemetry and platform-wide allocation')}
    <div class="grid cols-4">
      <div class="card stat"><div class="label">${icon('bot')}Bots</div><div class="value">${d.totals.bots}</div><div class="foot">across ${d.nodes.length} nodes</div></div>
      <div class="card stat"><div class="label">${icon('cpu')}CPU allocated</div><div class="value">${d.totals.cpu}<small>%</small></div><div class="foot">sum of limits</div></div>
      <div class="card stat"><div class="label">${icon('memory')}RAM allocated</div><div class="value">${fmtMB(d.totals.ram)}</div><div class="foot">sum of limits</div></div>
      <div class="card stat"><div class="label">${icon('disk')}Disk allocated</div><div class="value">${fmtMB(d.totals.disk)}</div><div class="foot">sum of limits</div></div>
    </div>

    <div class="grid side" style="margin-top:14px">
      <div class="stack">
        ${d.nodes.map(n => `<div class="card">
          <div class="card-head"><span class="dot ${esc(n.status)}"></span><h2>${esc(n.name)}</h2><span class="badge mono">${esc(n.type)}</span>
            <div class="right">${n.live ? `${n.live.cpu_cores} cores · ${fmtMB(n.live.ram_mb)} · load ${esc((n.live.load || []).join(' / '))}` : '<span class="tiny faint">no telemetry</span>'}</div></div>
          <div class="card-body">
            ${n.live ? `<div class="grid cols-3">
              <div>${memBar('Disk free', n.live.disk_free_mb, n.live.disk_mb)}</div>
              <div>${memBar('Uptime', null, null, esc(fmtDuration(n.live.uptime)))}</div>
              <div>${memBar('Hosted bots', n.hostedBots.length, 50, String(n.hostedBots.length))}</div>
            </div>
            <div class="divider"></div>
            <div class="inline tiny faint" style="gap:16px">
              <span>${esc(n.live.platform)}</span><span>Node ${esc(n.live.node_version || '—')}</span>
              <span>Docker ${esc(n.live.docker || 'unavailable')}</span><span>IP ${esc(n.live.ip || '—')}</span>
            </div>` : `<div class="notice warn">${icon('alert')}<div>No live telemetry — the node is offline or its daemon is disconnected.</div></div>`}
            <div class="section-title">Hosted bots</div>
            <div class="inline">${n.hostedBots.length ? n.hostedBots.map(b => `<a class="badge" href="/bots/${b.id}" data-link>${esc(b.name)} ${statusBadge(b.status)}</a>`).join(' ') : '<span class="tiny faint">none</span>'}</div>
          </div>
        </div>`).join('')}
      </div>
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>Allocation by user</h2></div>
          ${table({
            columns: [
              { label: 'User', render: u => esc(u.username) },
              { label: 'Bots', align: 'right', render: u => u.bots },
              { label: 'CPU', align: 'right', render: u => `${u.cpu}%` },
              { label: 'RAM', align: 'right', render: u => fmtMB(u.ram) },
            ],
            rows: d.perUser,
          })}
        </div>
        <div class="card">
          <div class="card-head"><h2>Recent samples</h2></div>
          <div class="split-list">${(d.recent || []).slice(0, 10).map(r => `<div class="split-item" style="padding:8px 14px">
            <div class="grow"><div class="small">${esc(r.name)}</div><div class="tiny faint">${esc(timeAgo(r.created_at))}</div></div>
            <span class="mono tiny">${Number(r.cpu).toFixed(1)}% · ${fmtBytes(r.ram)}</span></div>`).join('') || '<div class="empty" style="padding:18px"><b>No samples</b></div>'}</div>
        </div>
      </div>
    </div>`;

  function memBar(label, used, total, override) {
    const pct = override ? 0 : total ? Math.min(100, (used / total) * 100) : 0;
    return `<div><div class="meter-row"><span>${esc(label)}</span><b>${override || `${used ?? '—'} / ${total ?? '—'}`}</b></div>
      ${override ? '' : `<div class="meter"><i style="width:${pct}%"></i></div>`}</div>`;
  }
}

/* ------------------------------------------------------------------- runtimes */
export async function renderRuntimes(container, params, ctx) {
  ctx.setTitle('Runtimes & Images', ['Administration', 'Runtimes']);
  const load = async () => {
    const d = await api('/admin/runtimes');
    const usageMap = {};
    for (const row of d.usage || []) usageMap[`${row.runtime}:${row.runtime_version}`] = row.c;
    container.innerHTML = `
      ${head('Runtimes & images', d.dockerReady ? `Docker ${esc(d.dockerVersion || '')} on the local node` : 'Docker is not available on the local node', `
        <button class="btn" id="r-refresh">${icon('refresh')}Refresh</button>`)}
      ${!d.dockerReady ? `<div class="notice warn" style="margin-bottom:14px">${icon('alert')}<div><b>Docker unavailable.</b> ${esc(d.imagesError || 'Install Docker to run bots in isolated containers.')} Bots currently use the development process runtime without isolation.</div></div>` : ''}
      <div class="grid cols-3">
        ${d.runtimes.map(rt => `<div class="card">
          <div class="card-head">${icon(rt.key === 'python' ? 'terminal' : 'bot')}<h2>${esc(rt.label)}</h2></div>
          ${rt.versions.map(v => {
            const img = d.images.find(i => i.ref === v.image);
            return `<div class="split-item">
              <div class="grow"><div class="small mono">${esc(v.image)}</div>
                <div class="tiny faint">${img ? `${esc(img.size)} · pulled ${esc(img.created)}` : 'not present locally'} · ${usageMap[`${rt.key}:${v.version}`] || 0} bots</div></div>
              ${img ? '<span class="badge green">ready</span>' : `<button class="btn sm" data-pull="${rt.key}:${v.version}">Pull</button>`}
            </div>`;
          }).join('')}
        </div>`).join('')}
      </div>
      <div class="card" style="margin-top:14px">
        <div class="card-head"><h2>Local images</h2><span class="sub">${(d.images || []).length} present</span></div>
        ${(d.images || []).length ? table({
          columns: [
            { label: 'Image', render: i => `<span class="mono tiny">${esc(i.ref)}</span>` },
            { label: 'Size', render: i => esc(i.size) },
            { label: 'Created', render: i => esc(i.created) },
            { label: 'Role', render: i => i.runtimeImage ? '<span class="badge blue">runtime</span>' : '<span class="badge">other</span>' },
          ],
          rows: d.images,
        }) : empty('layers', 'No images', 'Runtime images are pulled automatically on first deployment, or pull them here.')}
      </div>`;
    container.querySelector('#r-refresh').onclick = load;
    container.querySelectorAll('[data-pull]').forEach(b => b.onclick = async () => {
      const [runtime, version] = b.dataset.pull.split(':');
      b.disabled = true; b.textContent = 'Pulling…';
      try { await api('/admin/images/pull', { method: 'POST', body: { runtime, version } }); toast(`${runtime} ${version} image ready.`, 'success'); load(); }
      catch (e) { toast(e.message, 'error'); b.disabled = false; b.textContent = 'Pull'; }
    });
  };
  await load();
}

/* ----------------------------------------------------------------------- logs */
export async function renderLogs(container, params, ctx) {
  ctx.setTitle('Audit Logs', ['Administration', 'Logs']);
  let search = '';
  const load = async () => {
    const d = await api(`/admin/logs?limit=200&search=${encodeURIComponent(search)}`);
    container.innerHTML = `
      ${head('Audit logs', 'Authentication, bot lifecycle, node and administrative actions', `
        <div class="search">${icon('search')}<input type="search" id="l-search" placeholder="Search actions" value="${esc(search)}" style="width:220px"></div>
        <button class="btn" id="l-refresh">${icon('refresh')}Reload</button>`)}
      <div class="card">
        ${table({
          columns: [
            { label: 'Time', render: l => `<span class="tiny mono">${esc(fmtDate(l.created_at))}</span>` },
            { label: 'Actor', render: l => esc(l.username || 'system') },
            { label: 'Action', render: l => `<span class="badge mono">${esc(l.action)}</span>` },
            { label: 'Target', render: l => `<span class="tiny dim">${esc(l.target || '—')}</span>` },
            { label: 'IP', render: l => `<span class="mono tiny faint">${esc(l.ip || '—')}</span>` },
            { label: 'Detail', render: l => `<span class="tiny faint truncate" style="max-width:260px;display:inline-block">${esc(l.detail || '')}</span>` },
          ],
          rows: d.logs,
          emptyHtml: empty('history', 'No log entries', 'Actions performed in the panel are recorded here.'),
        })}
      </div>`;
    const s = container.querySelector('#l-search');
    s.onchange = () => { search = s.value.trim(); load(); };
    container.querySelector('#l-refresh').onclick = load;
  };
  await load();
}

/* -------------------------------------------------------------------- backups */
export async function renderBackups(container, params, ctx) {
  ctx.setTitle('Backups', ['Administration', 'Backups']);
  const d = await api('/admin/backups');
  container.innerHTML = `
    ${head('Backups', `${d.backups.length} archives · ${fmtBytes(d.totalSize)} on disk · retention ${d.retention} per bot`)}
    <div class="card">
      ${table({
        columns: [
          { label: 'Backup', render: b => `<div class="name">#${b.id} · ${esc(b.bot_name)}</div><div class="sub">owner ${esc(b.username || '—')}</div>` },
          { label: 'Size', render: b => `<span class="mono tiny">${fmtBytes(b.size)}</span>` },
          { label: 'Created', render: b => `<span class="tiny faint">${esc(fmtDate(b.created_at))} (${esc(timeAgo(b.created_at))})</span>` },
          { label: '', align: 'right', render: b => `<a class="btn sm ghost" href="/bots/${b.bot_id}/backups" data-link>Manage</a>` },
        ],
        rows: d.backups,
        emptyHtml: empty('backup', 'No backups', 'Users can create backups from each bot\'s Backups tab.'),
      })}
    </div>`;
}

/* ------------------------------------------------------------------- api keys */
export async function renderApiKeys(container, params, ctx) {
  ctx.setTitle('API Keys', ['Administration', 'API Keys']);
  const load = async () => {
    const d = await api('/admin/api-keys');
    container.innerHTML = `
      ${head('API keys', 'Keys are stored as SHA-256 hashes and shown only once at creation')}
      <div class="card">
        ${table({
          columns: [
            { label: 'Name', render: k => `<div class="name">${esc(k.name)}</div><div class="sub mono">${esc(k.prefix)}…</div>` },
            { label: 'Owner', render: k => esc(k.username || '—') },
            { label: 'Scopes', render: k => (k.scopes || '').split(',').filter(Boolean).map(s => `<span class="badge mono" style="margin:1px">${esc(s)}</span>`).join(' ') },
            { label: 'Last used', render: k => `<span class="tiny faint">${k.last_used ? esc(timeAgo(k.last_used)) : 'never'}</span>` },
            { label: 'State', render: k => k.revoked ? '<span class="badge red">revoked</span>' : '<span class="badge green">active</span>' },
            { label: '', align: 'right', render: k => k.revoked ? '' : `<button class="btn sm danger" data-revoke="${k.id}">Revoke</button>` },
          ],
          rows: d.keys,
          emptyHtml: empty('key', 'No API keys', 'Users create keys from their account page; admins see them here.'),
        })}
      </div>`;
    container.querySelectorAll('[data-revoke]').forEach(b => b.onclick = async () => {
      if (!(await confirmDialog({ title: 'Revoke API key?', message: 'The key stops working immediately.', confirmLabel: 'Revoke', danger: true }))) return;
      try { await api(`/admin/api-keys/${b.dataset.revoke}`, { method: 'DELETE' }); toast('Key revoked.', 'success'); load(); }
      catch (e) { toast(e.message, 'error'); }
    });
  };
  await load();
}

/* -------------------------------------------------------------- announcements */
export async function renderAnnouncements(container, params, ctx) {
  ctx.setTitle('Announcements', ['Administration', 'Announcements']);
  const load = async () => {
    const d = await api('/admin/announcements');
    container.innerHTML = `
      ${head('Announcements', 'Shown on user dashboards and the public config endpoint', `<button class="btn primary" id="a-new">${icon('plus')}New announcement</button>`)}
      <div class="card">
        ${d.announcements.length ? `<div class="split-list">${d.announcements.map(a => `<div class="split-item" style="align-items:flex-start">
          <div class="grow"><div class="small" style="font-weight:500">${esc(a.title)} <span class="tiny faint">· ${esc(timeAgo(a.created_at))}</span></div>
            <div class="small dim" style="margin-top:4px;white-space:pre-wrap">${esc(a.body)}</div></div>
          <button class="btn ghost icon sm" data-del="${a.id}">${icon('trash')}</button></div>`).join('')}</div>`
        : empty('bell', 'No announcements', 'Publish maintenance windows or product updates to your users.')}
      </div>`;
    container.querySelector('#a-new').onclick = () => modal({
      title: 'New announcement',
      body: `<div class="field"><label>Title</label><input type="text" id="an-title" placeholder="Scheduled maintenance"></div>
        <div class="field"><label>Body</label><textarea id="an-body" placeholder="The panel will be upgraded on Saturday 02:00–02:30 UTC."></textarea></div>`,
      footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="an-save">Publish</button>`,
      onMount(el, close) {
        el.querySelector('[data-close]').onclick = close;
        el.querySelector('#an-save').onclick = async () => {
          try { await api('/admin/announcements', { method: 'POST', body: { title: el.querySelector('#an-title').value.trim(), body: el.querySelector('#an-body').value.trim() } }); toast('Announcement published.', 'success'); close(); load(); }
          catch (e) { toast(e.message, 'error'); }
        };
      },
    });
    container.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      if (!(await confirmDialog({ title: 'Delete announcement?', message: 'It disappears from dashboards immediately.', confirmLabel: 'Delete', danger: true }))) return;
      await api(`/admin/announcements/${b.dataset.del}`, { method: 'DELETE' }); toast('Deleted.', 'success'); load();
    });
  };
  await load();
}

/* -------------------------------------------------------------------- security */
export async function renderSecurity(container, params, ctx) {
  ctx.setTitle('Security', ['Administration', 'Security']);
  const [d, sys] = await Promise.all([api('/admin/security'), api('/admin/system')]);
  const sec = d.security;
  container.innerHTML = `
    ${head('Security', 'Authentication, hashing and token handling')}
    <div class="grid cols-4">
      <div class="card stat"><div class="label">${icon('alert')}Failed logins</div><div class="value">${sec.loginFailures24h}</div><div class="foot">last 24 hours</div></div>
      <div class="card stat"><div class="label">${icon('shield')}Admin accounts</div><div class="value">${sec.adminAccounts}</div><div class="foot">${sec.pendingPasswordChanges.length} pending password changes</div></div>
      <div class="card stat"><div class="label">${icon('key')}JWT secret</div><div class="value" style="font-size:18px">${sec.jwtSecretConfigured ? '<span class="badge green">configured</span>' : '<span class="badge red">default</span>'}</div><div class="foot">HS256 signing</div></div>
      <div class="card stat"><div class="label">${icon('link')}Daemon sockets</div><div class="value">${sys.system ? '' : ''}${(sys.nodes || []).filter(n => n.connected).length}</div><div class="foot">authenticated connections</div></div>
    </div>

    <div class="grid side" style="margin-top:14px">
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>Authentication</h2></div>
          <div class="card-body"><dl class="kv">
            <dt>Password hashing</dt><dd>${esc(sec.hashing)}</dd>
            <dt>Session model</dt><dd>${esc(sec.sessionModel)}</dd>
            <dt>Token storage</dt><dd>${esc(sec.tokenStorage)}</dd>
            <dt>Rate limits</dt><dd>${Object.entries(sec.rateLimits).map(([k, v]) => `${esc(k)}: ${esc(v)}`).join(' · ')}</dd>
            <dt>CSRF</dt><dd>JWT in the Authorization header (no cross-site cookies); cross-origin writes rejected by Origin check</dd>
            <dt>Node auth</dt><dd>Token authenticated during the WebSocket upgrade; events scoped to the owning node; tokens rotated with forced reconnect</dd>
          </dl></div>
        </div>
        <div class="card">
          <div class="card-head"><h2>Divergence from defaults</h2></div>
          <div class="card-body">
            ${sec.jwtSecretConfigured ? '' : `<div class="notice danger" style="margin-bottom:10px">${icon('alert')}<div><b>The JWT secret is still the development default.</b> Set <code>JWT_SECRET</code> in <code>.env</code> and restart the panel.</div></div>`}
            ${sec.pendingPasswordChanges.length ? `<div class="notice warn">${icon('alert')}<div><b>Accounts that must change their password:</b> ${sec.pendingPasswordChanges.map(p => esc(p.username)).join(', ')}</div></div>` : `<div class="notice info">${icon('check')}<div>No accounts are pending a password change.</div></div>`}
          </div>
        </div>
      </div>
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>System</h2></div>
          <div class="card-body"><dl class="kv">
            <dt>Panel version</dt><dd>v${esc(d.version || '1.0.0')}</dd>
            <dt>Node</dt><dd class="mono tiny">${esc(sys.system.node)} · ${esc(sys.system.platform)}/${esc(sys.system.arch)}</dd>
            <dt>PID / uptime</dt><dd>${sys.system.pid} · ${esc(fmtDuration(sys.system.uptime))}</dd>
            <dt>Database</dt><dd class="mono tiny" style="overflow-wrap:anywhere">${esc(sys.system.database)}</dd>
            <dt>Runtime</dt><dd>${sys.system.docker ? `Docker ${esc(sys.system.docker)}` : 'process fallback'}</dd>
            <dt>Codespaces</dt><dd>${sys.system.codespaces ? 'detected' : 'no'}</dd>
          </dl></div>
        </div>
        <div class="card"><div class="card-head"><h2>Containers on this host</h2><span class="sub">${(sys.containers || []).length}</span></div>
          <div class="split-list">${(sys.containers || []).slice(0, 8).map(c => `<div class="split-item" style="padding:8px 14px">
            <span class="dot ${c.state === 'running' ? 'online' : 'stopped'}"></span>
            <div class="grow small mono" style="font-size:11.5px">${esc(c.name)}</div><span class="tiny faint">${esc(c.state)}</span></div>`).join('') || '<div class="empty" style="padding:18px"><b>No managed containers</b></div>'}</div>
        </div>
      </div>
    </div>`;
}

/* -------------------------------------------------------------------- settings */
export async function renderSettings(container, params, ctx) {
  ctx.setTitle('Settings', ['Administration', 'Settings']);
  const load = async () => {
    const d = await api('/admin/settings');
    const s = d.settings;
    const ev = (() => { try { return JSON.parse(s.discord_events || '[]'); } catch (_) { return []; } })();
    const EVENTS = [['bot_crash', 'Bot crashed'], ['bot_offline', 'Bot stopped'], ['bot_online', 'Bot started'], ['bot_restart', 'Bot restarted'], ['deploy_failure', 'Deployment failed'], ['deploy_success', 'Deployment succeeded'], ['node_offline', 'Node offline'], ['node_online', 'Node connected'], ['resource_threshold', 'Resource threshold'], ['backup_created', 'Backup created']];
    container.innerHTML = `
      ${head('Settings', 'Global platform configuration')}
      <div class="grid side">
        <div class="stack">
          <div class="card">
            <div class="card-head"><h2>Platform</h2></div>
            <div class="card-body">
              <div class="form-row">
                <div class="field"><label>Platform name</label><input type="text" id="s-name" value="${esc(s.platform_name || 'ZK BOT CLOUD')}"></div>
                <div class="field"><label>Backup retention (per bot)</label><input type="number" id="s-retention" value="${esc(s.backup_retention || 7)}" min="1" max="100"></div>
              </div>
              <div class="stack" style="gap:12px;margin-top:4px">
                ${toggle('s-console', 'Console commands', 'Allow bot owners to run shell commands inside their containers', s.console_commands === '1')}
                ${toggle('s-autodeploy', 'GitHub auto-deploy webhooks', 'Accept signed push webhooks and deploy automatically', s.github_autodeploy === '1')}
                ${toggle('s-ratelimit', 'Rate limiting', 'Throttle login, API and write operations', s.rate_limit_enabled === '1')}
              </div>
              <button class="btn primary" id="s-save" style="margin-top:16px">${icon('check')}Save platform settings</button>
            </div>
          </div>

          <div class="card">
            <div class="card-head"><h2>Maintenance mode</h2><span class="sub">${s.maintenance_mode === '1' ? 'active' : 'inactive'}</span></div>
            <div class="card-body">
              <p class="small dim">When enabled, non-admin API access is blocked with a 503 and a maintenance message. The login page and health endpoint stay available.</p>
              <div class="field" style="margin-top:12px"><label>Message shown to users</label><textarea id="s-maint-msg">${esc(s.maintenance_message || '')}</textarea></div>
              <div class="inline">
                ${s.maintenance_mode === '1'
                  ? `<button class="btn primary" id="s-maint-off">Disable maintenance mode</button>`
                  : `<button class="btn danger" id="s-maint-on">Enable maintenance mode</button>`}
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-head"><h2>Discord notifications</h2><span class="sub">${s.discord_webhook ? 'configured' : 'not configured'}</span></div>
            <div class="card-body">
              <div class="field"><label>Webhook URL</label>
                <div class="inline"><input type="password" id="s-webhook" value="${esc(s.discord_webhook || '')}" placeholder="https://discord.com/api/webhooks/…">
                <button class="btn" id="s-test">Send test</button></div>
                <span class="hint">Stored server-side and never returned in logs. Alerts are posted as embeds.</span>
              </div>
              <div class="section-title">Events</div>
              <div class="grid cols-2" style="gap:8px">
                ${EVENTS.map(([key, label]) => `<label class="check"><input type="checkbox" value="${key}" data-event ${ev.includes(key) ? 'checked' : ''}><span>${esc(label)}</span></label>`).join('')}
              </div>
              <button class="btn primary" id="s-save-discord" style="margin-top:16px">${icon('check')}Save notifications</button>
            </div>
          </div>
        </div>

        <div class="stack">
          <div class="card">
            <div class="card-head"><h2>Runtime</h2></div>
            <div class="card-body"><dl class="kv">
              <dt>Version</dt><dd>v${esc(d.version)}</dd>
              <dt>Docker</dt><dd>${s && d ? '' : ''}<span id="rt-docker">checking…</span></dd>
              <dt>Database</dt><dd class="tiny mono">SQLite (WAL)</dd>
            </dl>
            <div class="divider"></div>
            <p class="tiny faint">Node tokens, API keys and passwords are never stored in plaintext. Node raw tokens exist only in memory between creation and first daemon connection.</p>
            </div>
          </div>
          <div class="card">
            <div class="card-head"><h2>Codespaces</h2></div>
            <div class="card-body tiny faint">
              Install the panel inside a Codespace: run <code>./install.sh</code>, open the forwarded port, and set the port to <b>Public</b> if you want remote nodes to connect.
              Remote daemons dial out, so no inbound firewall rule is needed.
            </div>
          </div>
        </div>
      </div>`;

    function toggle(id, title, desc, checked) {
      return `<div class="spread"><div><div class="small">${esc(title)}</div><div class="tiny faint">${esc(desc)}</div></div>
        <label class="switch"><input type="checkbox" id="${id}" ${checked ? 'checked' : ''}><span></span></label></div>`;
    }

    container.querySelector('#s-save').onclick = async () => {
      try {
        await api('/admin/settings', { method: 'PATCH', body: {
          platform_name: container.querySelector('#s-name').value.trim(),
          backup_retention: Number(container.querySelector('#s-retention').value),
          console_commands: container.querySelector('#s-console').checked ? '1' : '0',
          github_autodeploy: container.querySelector('#s-autodeploy').checked ? '1' : '0',
          rate_limit_enabled: container.querySelector('#s-ratelimit').checked ? '1' : '0',
        } });
        toast('Settings saved.', 'success');
      } catch (e) { toast(e.message, 'error'); }
    };
    container.querySelector('#s-save-discord').onclick = async () => {
      const events = [...container.querySelectorAll('[data-event]:checked')].map(c => c.value);
      try {
        await api('/admin/settings', { method: 'PATCH', body: { discord_webhook: container.querySelector('#s-webhook').value.trim(), discord_events: events } });
        toast('Notification settings saved.', 'success');
      } catch (e) { toast(e.message, 'error'); }
    };
    container.querySelector('#s-test').onclick = async () => {
      try { const r = await api('/admin/notifications/test', { method: 'POST' }); r.ok ? toast('Test message sent to Discord.', 'success') : toast(r.error || 'Discord rejected the test.', 'error'); }
      catch (e) { toast(e.message, 'error'); }
    };
    container.querySelector('#s-maint-on')?.addEventListener('click', async () => {
      if (!(await confirmDialog({ title: 'Enable maintenance mode?', message: 'All non-admin API requests will be blocked until you disable it.', confirmLabel: 'Enable', danger: true }))) return;
      await api('/admin/maintenance', { method: 'POST', body: { enabled: true, message: container.querySelector('#s-maint-msg').value.trim() } });
      toast('Maintenance mode enabled.', 'success'); load();
    });
    container.querySelector('#s-maint-off')?.addEventListener('click', async () => {
      await api('/admin/maintenance', { method: 'POST', body: { enabled: false } });
      toast('Maintenance mode disabled.', 'success'); load();
    });

    try {
      const rt = await api('/admin/system');
      const el = container.querySelector('#rt-docker');
      if (el) el.innerHTML = rt.system.docker ? `<span class="badge green">Docker ${esc(rt.system.docker)}</span>` : `<span class="badge amber">process fallback</span>`;
    } catch (_) {}
  };
  await load();
}
