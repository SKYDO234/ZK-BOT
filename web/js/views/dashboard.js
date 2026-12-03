/* User dashboard. */
import { api, on, state } from '../api.js';
import { icon, esc, fmtMB, fmtDuration, timeAgo, statusBadge, table, empty, lineChart, skeletonStats, toast } from '../ui.js';

export async function render(container, params, ctx) {
  ctx.setTitle('Dashboard', ['Workspace', 'Dashboard']);
  container.innerHTML = `${skeletonStats(4)}
    <div class="grid side" style="margin-top:14px">
      <div class="card"><div class="card-body">${'<div class="skeleton skel-line"></div>'.repeat(6)}</div></div>
      <div class="card"><div class="card-body">${'<div class="skeleton skel-line"></div>'.repeat(4)}</div></div>
    </div>`;
  let data;
  try { data = await api('/dashboard'); }
  catch (e) { container.innerHTML = errorCard(e.message); return; }

  const draw = () => {
    const t = data.totals;
    const q = data.quotas;
    const usage = data.usage;
    const runningBots = data.bots.filter(b => b.status === 'running');
    const cpuHistory = bucketHistory(data.history, 40);

    container.innerHTML = `
      <div class="page-head">
        <div class="grow">
          <h1>Welcome back, ${esc(state.user?.username || 'operator')}</h1>
          <p>${t.bots === 0 ? 'Create your first bot to get started — it takes about a minute.' : `${t.running} of ${t.bots} bots running right now.`}</p>
        </div>
        <div class="page-actions">
          <button class="btn" id="refresh-dash">${icon('refresh')}Refresh</button>
          <a class="btn primary" href="/bots/new" data-link>${icon('plus')}New Bot</a>
        </div>
      </div>

      <div class="grid cols-4">
        ${statCard('bot', 'Total bots', t.bots, `${t.stopped} stopped`)}
        ${statCard('play', 'Running', t.running, t.crashed ? `${t.crashed} need attention` : 'all healthy', t.crashed ? 'warn' : '')}
        ${statCard('cpu', 'CPU allocated', `${usage.cpu}<small>%</small>`, `of ${q.cpu}% quota`)}
        ${statCard('memory', 'RAM allocated', `${fmtMB(usage.ram)}`, `of ${fmtMB(q.ram)} quota`)}
      </div>

      <div class="grid side" style="margin-top:14px">
        <div class="stack">
          <div class="card">
            <div class="card-head"><h2>Your bots</h2><span class="sub">${t.bots} total</span>
              <div class="right"><a class="btn sm ghost" href="/bots" data-link>View all${icon('chevron')}</a></div>
            </div>
            ${data.bots.length ? table({
              columns: [
                { label: 'Bot', render: (b) => `<div class="name">${esc(b.name)}</div><div class="sub">${esc(b.runtime === 'python' ? 'Python' : 'Node.js')} ${esc(b.runtimeVersion)} · ${esc(b.node?.name || '—')}</div>` },
                { label: 'Status', render: (b) => statusBadge(b.status) },
                { label: 'Uptime', render: (b) => b.status === 'running' ? esc(fmtDuration(b.uptime)) : '<span class="faint">—</span>' },
                { label: 'Limits', render: (b) => `<span class="tiny faint mono">${b.limits.cpu}% · ${b.limits.ram}MB</span>` },
                { label: '', align: 'right', render: (b) => `<button class="btn sm" data-open="${b.id}">Open</button>` },
              ],
              rows: data.bots,
            }) : empty('bot', 'No bots yet', 'Create a Node.js or Python bot and deploy it in an isolated container.', `<a class="btn primary" href="/bots/new" data-link>${icon('plus')}Create your first bot</a>`)}
          </div>

          <div class="card">
            <div class="card-head"><h2>Resource usage</h2><span class="sub">last 6 hours</span>
              <div class="right legend"><span><i></i>Avg CPU %</span><span><i style="background:var(--green)"></i>Avg RAM MB</span></div>
            </div>
            <div class="card-body">
              ${cpuHistory.length > 1
                ? lineChart(cpuHistory, { valueKey: 'cpu', label: 'CPU usage' })
                : empty('chart', 'Not enough data yet', 'Usage samples are collected every 15 seconds while bots run.')}
            </div>
          </div>
        </div>

        <div class="stack">
          <div class="card">
            <div class="card-head"><h2>Quotas</h2></div>
            <div class="card-body stack">
              ${quotaRow('CPU', usage.cpu, q.cpu, '%')}
              ${quotaRow('Memory', usage.ram, q.ram, 'MB')}
              ${quotaRow('Disk', usage.disk, q.disk, 'MB')}
              <div class="meter-row" style="margin-top:2px"><span>Bots</span><b>${t.bots} / ${q.maxBots}</b></div>
            </div>
          </div>

          <div class="card">
            <div class="card-head"><h2>Nodes</h2><div class="right"><a class="btn ghost sm" href="/bots/new" data-link>Deploy</a></div></div>
            <div class="split-list">
              ${data.nodes.length ? data.nodes.map(n => `<div class="split-item">
                <span class="dot ${esc(n.status)}"></span>
                <div class="grow"><div class="small">${esc(n.name)} <span class="badge mono" style="margin-left:4px">${esc(n.type)}</span></div>
                <div class="tiny faint">${esc(n.location || n.hostInfo?.platform || 'unknown location')} · ${n.cpu_cores || '—'} cores · ${fmtMB(n.ram_mb)}</div></div>
                ${statusBadge(n.status)}
              </div>`).join('') : empty('server', 'No nodes', 'Ask an administrator to add a node.')}
            </div>
          </div>

          <div class="card">
            <div class="card-head"><h2>Recent deployments</h2><div class="right"><a class="btn ghost sm" href="/bots" data-link>Bots</a></div></div>
            ${data.deployments.length ? `<div class="split-list">${data.deployments.slice(0, 5).map(d => `<div class="split-item" data-bot="${d.botId}">
              <div class="grow"><div class="small">${esc(d.botName)} <span class="faint">#${d.id}</span></div>
                <div class="tiny faint">${esc(d.source)}${d.branch ? ' · ' + esc(d.branch) : ''} · ${esc(timeAgo(d.createdAt))}</div></div>
              ${statusBadge(d.status)}
            </div>`).join('')}</div>` : empty('rocket', 'No deployments', 'Deploy a bot to see its history here.')}
          </div>

          ${data.announcements?.length ? `<div class="card">
            <div class="card-head"><h2>Announcements</h2></div>
            <div class="split-list">${data.announcements.map(a => `<div class="split-item" style="display:block">
              <div class="small" style="font-weight:500">${esc(a.title)}</div>
              <div class="tiny faint" style="margin-top:2px">${esc(a.body || '')}</div>
              <div class="tiny faint" style="margin-top:4px">${esc(timeAgo(a.created_at))}</div>
            </div>`).join('')}</div>
          </div>` : ''}
        </div>
      </div>`;

    container.querySelectorAll('[data-open]').forEach(btn => btn.onclick = (e) => {
      e.stopPropagation();
      ctx.navigate(`/bots/${btn.dataset.open}`);
    });
    container.querySelectorAll('[data-bot]').forEach(el => el.onclick = () => ctx.navigate(`/bots/${el.dataset.bot}`));
    const refresh = container.querySelector('#refresh-dash');
    if (refresh) refresh.onclick = () => load();
  };

  const load = async () => { try { data = await api('/dashboard'); draw(); } catch (e) { toast(e.message, 'error'); } };
  draw();

  const offs = [
    on('bot:status', () => load()),
    on('deployment:finished', () => load()),
  ];
  return () => offs.forEach(off => off());
}

function statCard(ic, label, value, foot, tone = '') {
  return `<div class="card stat"><div class="label">${icon(ic)}${esc(label)}</div>
    <div class="value">${value}</div><div class="foot" style="${tone === 'warn' ? 'color:var(--amber)' : ''}">${esc(foot)}</div></div>`;
}

function quotaRow(label, used, total, unit) {
  const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0;
  const cls = pct > 90 ? 'crit' : pct > 75 ? 'warn' : '';
  return `<div>
    <div class="meter-row"><span>${esc(label)}</span><b>${used} / ${total} ${unit}</b></div>
    <div class="meter"><i class="${cls}" style="width:${pct}%"></i></div>
  </div>`;
}

function bucketHistory(rows, buckets) {
  if (!rows || rows.length < 2) return [];
  const out = [];
  const size = Math.ceil(rows.length / buckets);
  for (let i = 0; i < rows.length; i += size) {
    const slice = rows.slice(i, i + size);
    out.push({
      t: slice[0].t,
      cpu: Math.round(slice.reduce((a, r) => a + (r.cpu || 0), 0) / slice.length * 10) / 10,
      ram: Math.round(slice.reduce((a, r) => a + (r.ram || 0), 0) / slice.length / 1048576),
    });
  }
  return out;
}

function errorCard(message) {
  return `<div class="card"><div class="card-body"><div class="notice danger">${icon('alert')}<div><b>Dashboard unavailable</b><div class="small">${esc(message)}</div></div></div></div></div>`;
}
