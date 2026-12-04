/* Bot detail: overview + console, files, variables, deployments, GitHub,
   schedules, logs, backups and settings. */
import { api, on, consoleSocket, uploadFileChunked, downloadFile, state } from '../api.js';
import {
  icon, esc, fmtMB, fmtBytes, fmtDuration, timeAgo, fmtDate, fmtTime, statusBadge,
  table, empty, lineChart, toast, modal, confirmDialog, copyText, parseDbDate,
} from '../ui.js';

const TABS = [
  ['overview', 'Overview', 'dashboard'],
  ['console', 'Console', 'terminal'],
  ['files', 'Files', 'folder'],
  ['env', 'Variables', 'key'],
  ['deployments', 'Deployments', 'rocket'],
  ['github', 'GitHub', 'github'],
  ['schedules', 'Schedules', 'clock'],
  ['logs', 'Logs', 'file'],
  ['backups', 'Backups', 'backup'],
  ['settings', 'Settings', 'settings'],
];

export async function render(container, params, ctx) {
  const botId = Number(params.id);
  const tab = TABS.some(t => t[0] === params.tab) ? params.tab : 'overview';
  let detail;
  try { detail = await api(`/bots/${botId}`); }
  catch (e) {
    container.innerHTML = `<div class="card"><div class="empty"><div class="icon">${icon('alert')}</div><b>${esc(e.status === 404 ? 'Bot not found' : 'Could not load bot')}</b><p>${esc(e.message)}</p><a class="btn" href="/bots" data-link>Back to bots</a></div></div>`;
    return;
  }
  let bot = detail.bot;
  ctx.setTitle(bot.name, ['Bots', bot.name]);

  const shell = document.createElement('div');
  container.innerHTML = '';
  container.appendChild(shell);
  let tabCleanup = null;

  const header = (b, d) => `
    <div class="page-head">
      <div class="grow">
        <div class="inline" style="gap:10px">
          <a class="btn ghost icon sm" href="/bots" data-link title="Back">${icon('chevron')}</a>
          <h1 style="margin:0">${esc(b.name)}</h1>
          ${statusBadge(b.status)}
          <span class="badge">${esc(b.runtime === 'python' ? 'Python' : 'Node.js')} ${esc(b.runtimeVersion)}</span>
          <span class="badge mono">#${b.id}</span>
        </div>
        <p class="bot-meta" style="margin-top:6px">
          ${b.node ? `on <b style="color:var(--text-dim);font-weight:500">${esc(b.node.name)}</b> · ` : ''}
          <span class="${b.status === 'crashed' || b.status === 'error' ? 'text-danger' : ''}">${esc(botStatusText(b, d))}</span>
          · ${b.limits.cpu}% CPU · ${fmtMB(b.limits.ram)} RAM
        </p>
      </div>
      <div class="page-actions" id="bot-actions">
        ${actionButtons(b, d.node, Boolean(b.node))}
        <div class="pos-rel">
          <button class="btn icon" id="more-btn" aria-label="More actions">${icon('chevronDown')}</button>
        </div>
      </div>
    </div>`;

  const actionButtons = (b, nodeState, hasNode) => {
    const offline = !hasNode || nodeState === 'offline' || nodeState === 'disabled';
    const running = ['running', 'starting'].includes(b.status);
    const starting = b.status === 'starting';
    return `${running
      ? `<button class="btn" data-act="stop" ${offline ? 'disabled' : ''}>${icon('stop')}Stop</button>
         <button class="btn" data-act="restart" ${offline || starting ? 'disabled' : ''}>${icon('refresh')}Restart</button>`
      : `<button class="btn primary" data-act="start" ${offline ? 'disabled' : ''}>${icon('play')}Start</button>`}
      <button class="btn" data-act="redeploy" ${offline ? 'disabled' : ''} title="Deploy the current files or repository again">${icon('rocket')}Redeploy</button>`;
  };

  const tabsBar = (b) => `<div class="tabs" style="margin-bottom:16px">
      ${TABS.map(([key, label, ic]) => `<a class="tab ${tab === key ? 'active' : ''}" href="/bots/${b.id}${key === 'overview' ? '' : '/' + key}" data-link>${icon(ic)}${label}</a>`).join('')}
    </div>`;

  const botStatusText = (b, d) => {
    if (b.status === 'running') return `running · up ${fmtDuration(d.uptime || b.uptime)}`;
    if (b.status === 'starting') return 'starting';
    if (b.status === 'crashed') return 'crashed — automatic restart is scheduled';
    if (b.status === 'error') return 'needs attention';
    if (b.status === 'unknown') return 'node unreachable';
    return 'stopped';
  };

  const errorHint = (message) => {
    const m = String(message || '');
    if (/Cannot find module|MODULE_NOT_FOUND|workspace is empty|startup command.*not in the workspace/i.test(m)) {
      return 'Upload your project files (or connect the right repository), then set the startup command to the file that exists.';
    }
    if (/ENOENT|no such file|not found/i.test(m)) return 'A file the bot needs is missing from the workspace.';
    if (/out of memory|OOM|memory limit/i.test(m)) return 'Increase the memory limit and redeploy.';
    if (/permission denied/i.test(m)) return 'Check the file permissions in the workspace.';
    return 'Check the console output for the exact error, fix it, then redeploy.';
  };

  const alertBanner = (b) => {
    if (!b.lastError || !['error', 'crashed'].includes(b.status)) return '';
    return `<div class="notice danger bot-alert">${icon('alert')}
      <div class="grow">
        <b>${b.status === 'crashed' ? 'The bot container crashed' : 'This bot could not start'}</b>
        <div class="bot-alert-msg">${esc(b.lastError)}</div>
        <div class="tiny faint" style="margin-top:4px">${esc(errorHint(b.lastError))}</div>
        <div class="bot-alert-actions">
          <a class="btn sm" href="/bots/${b.id}/console" data-link>${icon('terminal')}Console</a>
          <a class="btn sm" href="/bots/${b.id}/files" data-link>${icon('folder')}Files</a>
          <a class="btn sm" href="/bots/${b.id}/deployments" data-link>${icon('rocket')}Deployments</a>
        </div>
      </div>
    </div>`;
  };

  const workspaceBanner = (b, d) => {
    if (!d.workspace || !d.workspace.empty) return '';
    return `<div class="notice warn bot-alert">${icon('folder')}
      <div class="grow">
        <b>The workspace is empty</b>
        <div class="bot-alert-msg" style="font-family:inherit;color:var(--text-dim)">Upload your bot files or deploy the repository before starting it — otherwise the container exits with “Cannot find module”.</div>
        <div class="bot-alert-actions">
          <a class="btn sm" href="/bots/${b.id}/deployments" data-link>${icon('rocket')}Upload / deploy</a>
          <a class="btn sm" href="/bots/${b.id}/files" data-link>${icon('folder')}Files</a>
        </div>
      </div>
    </div>`;
  };

  const renderHead = () => {
    const head = shell.querySelector('#bot-head');
    if (!head) return;
    head.innerHTML = `${header(bot, detail)}${workspaceBanner(bot, detail)}${alertBanner(bot)}${tabsBar(bot)}`;
    bindHeader();
  };

  const drawShell = () => {
    shell.innerHTML = `<div id="bot-head"></div><div id="tab-content"></div>`;
    renderHead();
  };

  const bindHeader = () => {
    shell.querySelectorAll('[data-act]').forEach(btn => {
      btn.onclick = async () => {
        const act = btn.dataset.act;
        const label = act === 'redeploy' ? 'redeploy' : act;
        if (act === 'stop' && !(await confirmDialog({ title: `Stop ${bot.name}?`, message: 'The container receives SIGTERM, then SIGKILL after the grace period. Automatic restart will not run for manual stops.', confirmLabel: 'Stop bot' }))) return;
        if (act === 'restart' && !(await confirmDialog({ title: `Restart ${bot.name}?`, message: 'The container restarts in place. Existing files and environment variables are preserved.', confirmLabel: 'Restart bot' }))) return;
        btn.disabled = true;
        try {
          if (act === 'redeploy') {
            const res = await api(`/bots/${bot.id}/deploy`, { method: 'POST' });
            toast(`Deployment #${res.deploymentId} started.`, 'success');
            ctx.navigate(`/bots/${bot.id}/deployments`);
            return;
          }
          await api(`/bots/${bot.id}/actions/${act}`, { method: 'POST' });
          toast(`${label[0].toUpperCase() + label.slice(1)} requested.`, 'success');
          await refresh({ headOnly: preserveTab() });
        } catch (e) {
          toast(e.message, 'error');
          btn.disabled = false;
          await refresh({ headOnly: true });
        }
      };
    });
    const more = shell.querySelector('#more-btn');
    more.onclick = (e) => {
      e.stopPropagation();
      const existing = shell.querySelector('.menu');
      if (existing) return existing.remove();
      const host = more.parentElement;
      const menu = document.createElement('div');
      menu.className = 'menu';
      menu.innerHTML = `
        <div class="menu-item" data-m="kill">${icon('x')}Kill container</div>
        <div class="menu-item" data-m="console">${icon('terminal')}Open console</div>
        <div class="menu-sep"></div>
        <div class="menu-item" data-m="delete" style="color:#ffa8a8">${icon('trash')}Delete bot</div>`;
      host.appendChild(menu);
      menu.querySelector('[data-m="console"]').onclick = () => { menu.remove(); ctx.navigate(`/bots/${bot.id}/console`); };
      menu.querySelector('[data-m="kill"]').onclick = async () => {
        menu.remove();
        if (!(await confirmDialog({ title: 'Kill container?', message: 'The container is removed immediately with SIGKILL. Files stay intact.', confirmLabel: 'Kill container', danger: true }))) return;
        try { await api(`/bots/${bot.id}/actions/kill`, { method: 'POST' }); toast('Container killed.', 'success'); await refresh({ headOnly: true }); }
        catch (err) { toast(err.message, 'error'); }
      };
      menu.querySelector('[data-m="delete"]').onclick = async () => {
        menu.remove();
        const ok = await confirmDialog({
          title: `Delete ${bot.name}?`,
          message: 'The container, workspace, deployments and backups are permanently removed. This cannot be undone.',
          confirmLabel: 'Delete bot', danger: true, requireText: bot.name,
        });
        if (!ok) return;
        try { await api(`/bots/${bot.id}`, { method: 'DELETE' }); toast('Bot deleted.', 'success'); ctx.navigate('/bots'); }
        catch (err) { toast(err.message, 'error'); }
      };
      setTimeout(() => document.addEventListener('click', function close() { menu.remove(); document.removeEventListener('click', close); }), 0);
    };
  };

  async function loadTab() {
    if (tabCleanup) { try { tabCleanup(); } catch (_) {} tabCleanup = null; }
    const host = shell.querySelector('#tab-content');
    host.innerHTML = `<div class="card"><div class="card-body"><div class="skeleton skel-line" style="width:30%"></div><div class="skeleton skel-line"></div><div class="skeleton skel-line" style="width:70%"></div></div></div>`;
    const view = {
      overview: overviewTab, console: consoleTab, files: filesTab, env: envTab, deployments: deploymentTab,
      github: githubTab, schedules: scheduleTab, logs: logsTab, backups: backupTab, settings: settingsTab,
    }[tab];
    try {
      tabCleanup = await view(host, bot, ctx, refresh);
    } catch (e) {
      host.innerHTML = `<div class="card"><div class="card-body"><div class="notice danger">${icon('alert')}<div><b>Could not load this tab</b><div class="small">${esc(e.message)}</div></div></div></div></div>`;
    }
  }

  async function refresh({ headOnly = false } = {}) {
    try {
      detail = await api(`/bots/${botId}`);
      bot = detail.bot;
      ctx.setTitle(bot.name, ['Bots', bot.name]);
    } catch (_) { return; }
    // Always re-render header + banners. Only rebuild the tab when asked, so
    // live status events never tear down the console socket or file editor.
    renderHead();
    if (!headOnly) await loadTab();
  }

  const preserveTab = () => ['console', 'files', 'env'].includes(tab);

  drawShell();
  await loadTab();

  const offs = [
    on('bot:status', (d) => { if (Number(d.botId) === botId) refresh({ headOnly: preserveTab() }); }),
    on('deployment:finished', (d) => { if (Number(d.botId) === botId && tab !== 'console') refresh(); }),
  ];
  return () => { if (tabCleanup) try { tabCleanup(); } catch (_) {} ; offs.forEach(o => o()); };
}

/* ------------------------------------------------------------------ overview */
async function overviewTab(host, bot, ctx, refresh) {
  const stats = await api(`/bots/${bot.id}/stats?hours=1`);
  const d = await api(`/bots/${bot.id}`);
  const b = d.bot;
  const cur = stats.current;
  const history = (stats.history || []).map(h => ({ ...h, cpu: Number(h.cpu) || 0, ram: Math.round((Number(h.ram) || 0) / 1048576) }));
  const ramPct = cur ? Math.min(100, (cur.ram / (b.limits.ram * 1024 * 1024)) * 100) : 0;
  const cpuPct = cur ? Math.min(100, cur.cpu) : 0;

  host.innerHTML = `
    <div class="grid cols-4">
      <div class="card stat"><div class="label">${icon('cpu')}CPU</div><div class="value">${cur ? cur.cpu.toFixed(1) : '—'}<small>%</small></div>
        <div class="foot"><div class="meter" style="margin-top:6px"><i style="width:${cpuPct}%"></i></div></div></div>
      <div class="card stat"><div class="label">${icon('memory')}Memory</div><div class="value">${cur ? fmtBytes(cur.ram) : '—'}</div>
        <div class="foot"><div class="meter" style="margin-top:6px"><i class="${ramPct > 85 ? 'crit' : ''}" style="width:${ramPct}%"></i></div>${fmtMB(b.limits.ram)} limit</div></div>
      <div class="card stat"><div class="label">${icon('disk')}Disk</div><div class="value">${cur && cur.disk !== undefined ? cur.disk : '—'}<small>MB</small></div>
        <div class="foot">of ${b.limits.disk} MB allowed</div></div>
      <div class="card stat"><div class="label">${icon('clock')}Uptime</div><div class="value" style="font-size:22px">${b.status === 'running' ? esc(fmtDuration(b.uptime)) : '—'}</div>
        <div class="foot">${b.lastStartedAt ? 'started ' + esc(timeAgo(b.lastStartedAt)) : 'not started yet'}</div></div>
    </div>

    ${b.status === 'unknown' ? `<div class="notice warn" style="margin-top:14px">${icon('alert')}<div><b>Node unreachable.</b> The bot's node is offline, so live status is unavailable. It will reconcile automatically when the node reconnects.</div></div>` : ''}

    <div class="grid side" style="margin-top:14px">
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>Resource usage</h2><span class="sub">last hour, 15s samples</span>
            <div class="right legend"><span><i></i>CPU %</span><span><i style="background:var(--green)"></i>RAM MB</span></div></div>
          <div class="card-body">
            ${history.length > 1 ? lineChart(history, { valueKey: 'cpu', label: 'CPU usage' }) : empty('chart', 'Waiting for samples', 'Usage is sampled every 15 seconds while the bot runs.')}
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Latest deployment</h2><div class="right"><a class="btn sm ghost" href="/bots/${b.id}/deployments" data-link>History${icon('chevron')}</a></div></div>
          ${d.latestDeployment ? `<div class="card-body">
            <div class="spread"><div><div class="small">Deployment <b>#${d.latestDeployment.id}</b> · ${esc(d.latestDeployment.source || '')}</div>
              <div class="tiny faint" style="margin-top:3px">${esc(timeAgo(d.latestDeployment.createdAt))}${d.latestDeployment.commit ? ' · ' + esc(String(d.latestDeployment.commit).slice(0, 10)) : ''}</div></div>
              ${statusBadge(d.latestDeployment.status)}</div>
            ${d.latestDeployment.error ? `<div class="notice danger" style="margin-top:10px">${icon('alert')}<div class="tiny">${esc(d.latestDeployment.error)}</div></div>` : ''}
          </div>` : empty('rocket', 'No deployments yet', 'Deploy from GitHub or upload a ZIP archive.', `<a class="btn sm" href="/bots/${b.id}/deployments" data-link>Go to deployments</a>`)}
        </div>
      </div>

      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>Configuration</h2></div>
          <div class="card-body">
            <dl class="kv">
              <dt>Runtime</dt><dd>${esc(b.runtime === 'python' ? 'Python' : 'Node.js')} ${esc(b.runtimeVersion)}</dd>
              <dt>Node</dt><dd>${esc(b.node?.name || '—')} ${b.node ? statusBadge(b.node.status) : ''}</dd>
              <dt>Source</dt><dd>${esc(b.sourceType === 'github' ? 'GitHub' : 'ZIP archive')}</dd>
              <dt>Startup</dt><dd><code>${esc(b.startupCommand || 'auto-detect')}</code></dd>
              <dt>Auto restart</dt><dd>${b.autoRestart ? 'Enabled' : 'Disabled'}</dd>
              <dt>Workspace</dt><dd>${d.workspace ? (d.workspace.empty ? '<span class="text-danger">empty</span>' : `${d.workspace.fileCount} item${d.workspace.fileCount === 1 ? '' : 's'} in root`) : '—'}</dd>
              <dt>Container</dt><dd class="mono tiny">${esc(b.containerId || 'not created')}</dd>
              <dt>Crashes</dt><dd>${b.crashCount}</dd>
              <dt>Created</dt><dd>${esc(fmtDate(b.createdAt))}</dd>
            </dl>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Limits</h2></div>
          <div class="card-body stack">
            ${meterBlock('CPU', `${cpuPct}%`, cpuPct)}
            ${meterBlock('Memory', cur ? `${fmtBytes(cur.ram)} / ${fmtMB(b.limits.ram)}` : `— / ${fmtMB(b.limits.ram)}`, ramPct)}
            ${meterBlock('Disk', cur && cur.disk !== undefined ? `${cur.disk} MB / ${b.limits.disk} MB` : `— / ${b.limits.disk} MB`, cur && cur.disk !== undefined ? Math.min(100, (cur.disk / b.limits.disk) * 100) : 0)}
            <div class="tiny faint">Enforced by cgroups in the Docker runtime. The process fallback monitors usage and stops bots that exceed limits.</div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Quick actions</h2></div>
          <div class="card-body stack">
            <button class="btn" data-quick="/bots/${b.id}/console">${icon('terminal')}Live console</button>
            <button class="btn" data-quick="/bots/${b.id}/files">${icon('folder')}Browse files</button>
            <button class="btn" data-quick="/bots/${b.id}/env">${icon('key')}Environment variables</button>
            <button class="btn" data-quick="/bots/${b.id}/backups">${icon('backup')}Create a backup</button>
          </div>
        </div>
      </div>
    </div>`;

  host.querySelectorAll('[data-quick]').forEach(btn => btn.onclick = () => ctx.navigate(btn.dataset.quick));

  const timer = setInterval(async () => {
    if (!document.body.contains(host) || document.hidden) return;
    try {
      const fresh = await api(`/bots/${b.id}/stats?hours=1`);
      const c = fresh.current;
      if (!c) return;
      const cpuVal = host.querySelector('.grid.cols-4 .card .value');
      if (cpuVal) cpuVal.innerHTML = `${c.cpu.toFixed(1)}<small>%</small>`;
    } catch (_) {}
  }, 8000);
  return () => clearInterval(timer);
}

function meterBlock(label, text, pct) {
  const cls = pct > 90 ? 'crit' : pct > 75 ? 'warn' : '';
  return `<div><div class="meter-row"><span>${esc(label)}</span><b>${esc(text)}</b></div><div class="meter"><i class="${cls}" style="width:${Math.min(100, pct)}%"></i></div></div>`;
}

/* ------------------------------------------------------------------ console */
async function consoleTab(host, bot, ctx, refresh) {
  host.innerHTML = `
    <div class="console-grid">
      <div class="terminal">
        <div class="terminal-bar">
          <span class="dots"><i></i><i></i><i></i></span>
          <span class="mono">${esc(bot.name)}</span>
          <span class="faint desk-only">·</span>
          <span class="mono tiny faint desk-only" id="console-state">connecting…</span>
          <span class="live" id="console-live"><i class="dot starting"></i><span>connecting</span></span>
        </div>
        <div class="filter-bar">
          <div class="search">${icon('search')}<input type="search" id="console-filter" placeholder="Filter lines"></div>
          <label class="check" style="font-size:11.5px"><input type="checkbox" id="console-scroll" checked>Auto-scroll</label>
          <div class="grow"></div>
          <button class="btn ghost sm" id="console-clear" title="Clear terminal view">${icon('trash')}Clear</button>
          <button class="btn ghost sm" id="console-download" title="Download logs">${icon('download')}</button>
        </div>
        <div class="terminal-body" id="console-body" tabindex="0" aria-label="Bot console output"></div>
        <div class="terminal-input">
          <span>$</span>
          <input type="text" id="console-cmd" placeholder="Run a command in the container (docker exec)…" autocomplete="off">
          <button class="btn sm primary" id="console-send">Run</button>
        </div>
      </div>
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>Session</h2></div>
          <div class="card-body">
            <dl class="kv">
              <dt>Status</dt><dd>${statusBadge(bot.status)}</dd>
              <dt>Node</dt><dd>${esc(bot.node?.name || '—')} <span class="tiny faint">${esc(bot.node?.status || '')}</span></dd>
              <dt>Runtime</dt><dd>${esc(bot.runtime)} ${esc(bot.runtimeVersion)}</dd>
              <dt>Container</dt><dd class="mono tiny">${esc(bot.containerId || '—')}</dd>
            </dl>
            <div class="divider"></div>
            <div class="tiny faint">Output is streamed over WebSocket and persisted to disk. Reconnecting replays the buffered tail.</div>
          </div>
        </div>
        <div class="card">
          <div class="card-head"><h2>Controls</h2></div>
          <div class="card-body stack">
            <button class="btn" id="c-start" ${['running','starting'].includes(bot.status) ? 'disabled' : ''}>${icon('play')}Start</button>
            <button class="btn" id="c-restart">${icon('refresh')}Restart</button>
            <button class="btn danger" id="c-stop" ${['stopped'].includes(bot.status) ? 'disabled' : ''}>${icon('stop')}Stop</button>
          </div>
        </div>
        <div class="card"><div class="card-head"><h2>Tips</h2></div><div class="card-body tiny faint">
          Commands run inside the container, not on the host. Use the file manager for persistent changes; anything written outside the bot workspace is lost on recreate.
        </div></div>
      </div>
    </div>`;

  const body = host.querySelector('#console-body');
  const liveEl = host.querySelector('#console-live');
  const stateEl = host.querySelector('#console-state');
  const filterInput = host.querySelector('#console-filter');
  const scrollToggle = host.querySelector('#console-scroll');
  const cmdInput = host.querySelector('#console-cmd');
  const lines = [];
  const MAX = 4000;
  let filter = '';
  let connected = false;

  const setLive = (on, text, kind = on ? 'online' : 'idle') => {
    connected = on;
    liveEl.innerHTML = `<i class="dot ${kind === 'live' ? 'online' : kind === 'error' ? 'offline' : 'starting'}"></i><span>${esc(text)}</span>`;
    stateEl.textContent = `${bot.runtime} ${bot.runtimeVersion} · ${bot.node ? bot.node.name : 'node'}`;
  };

  const escLine = (line) => {
    let cls = '';
    if (/\b(error|traceback|exception|fatal|failed|refused)\b/i.test(line)) cls = 'err';
    else if (/\b(started|ready|listening|online|success)\b/i.test(line)) cls = 'ok';
    else if (/^\[zk\]/.test(line) || /\] \[zk\]/.test(line)) cls = 'zk';
    let text = esc(line);
    if (filter) {
      const idx = line.toLowerCase().indexOf(filter.toLowerCase());
      if (idx >= 0) {
        const start = esc(line.slice(0, idx));
        const match = esc(line.slice(idx, idx + filter.length));
        const end = esc(line.slice(idx + filter.length));
        text = `${start}<mark>${match}</mark>${end}`;
      }
    }
    const tsMatch = line.match(/^\[(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\]\s?/);
    if (tsMatch) {
      const rest = text.replace(/^\[[^\]]+\]\s?/, '');
      return `<span class="ln ${cls}"><span class="ts">${esc(tsMatch[1].slice(11, 19))}</span>${rest}</span>`;
    }
    return `<span class="ln ${cls}">${text}</span>`;
  };

  const emptyConsole = () => `<div class="terminal-empty">
      ${icon('terminal')}
      <b>No output yet</b>
      <p>Deploy your bot files and start it. Output from the container appears here within a second.</p>
      <div class="actions">
        <a class="btn sm" href="/bots/${bot.id}/deployments" data-link>${icon('rocket')}Deployments</a>
        <a class="btn sm" href="/bots/${bot.id}/files" data-link>${icon('folder')}Files</a>
      </div>
    </div>`;

  const renderLines = () => {
    const visible = filter ? lines.filter(l => l.toLowerCase().includes(filter.toLowerCase())) : lines;
    body.innerHTML = visible.length ? visible.slice(-MAX).map(escLine).join('') : (filter ? '<span class="faint">No lines match the filter.</span>' : emptyConsole());
    if (scrollToggle.checked) body.scrollTop = body.scrollHeight;
  };

  const push = (text) => {
    for (const raw of String(text).replace(/\r/g, '').split('\n')) {
      if (raw.length === 0 && lines[lines.length - 1] === '') continue;
      lines.push(raw);
    }
    while (lines.length > MAX) lines.shift();
    renderLines();
  };

  filterInput.oninput = () => { filter = filterInput.value.trim(); renderLines(); };
  host.querySelector('#console-clear').onclick = () => { lines.length = 0; renderLines(); toast('Terminal view cleared. Persisted logs are unaffected.', 'info'); };
  host.querySelector('#console-download').onclick = async () => {
    try {
      const data = await api(`/bots/${bot.id}/logs?tail=5000`);
      const all = [data.live || '', ...(data.persisted || [])].join('\n');
      const blob = new Blob([all], { type: 'text/plain' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${bot.name}-console.log`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    } catch (e) { toast(e.message, 'error'); }
  };

  const sendCommand = async () => {
    const command = cmdInput.value.trim();
    if (!command) return;
    cmdInput.value = '';
    push(`[${new Date().toISOString()}] $ ${command}`);
    socket.send({ type: 'command', command });
  };
  host.querySelector('#console-send').onclick = sendCommand;
  cmdInput.onkeydown = (e) => { if (e.key === 'Enter') sendCommand(); };
  cmdInput.onfocus = () => { scrollToggle.checked = false; };

  const socket = consoleSocket(bot.id, {
    onOpen: () => setLive(true, 'live', 'live'),
    onClose: () => setLive(false, 'reconnecting…'),
    onMessage: (msg) => {
      if (msg.type === 'ready') {
        if (msg.nodeState !== 'online') setLive(false, 'node offline', 'error');
        else if (['running', 'starting'].includes(msg.bot.status)) setLive(true, 'live', 'live');
        else setLive(false, msg.bot.status === 'crashed' ? 'crashed' : 'idle');
        renderLines();
      } else if (msg.type === 'history') {
        if (msg.lines && msg.lines.length) { lines.length = 0; msg.lines.forEach(l => lines.push(l)); renderLines(); }
      } else if (msg.type === 'log') {
        push(msg.chunk);
      } else if (msg.type === 'status') {
        if (msg.connected) setLive(true, 'live', 'live');
        else if (msg.idle || /ended|paused|not running/i.test(msg.reason || '')) {
          const text = msg.reason && !/ended|paused/i.test(msg.reason) ? msg.reason : 'idle';
          setLive(false, text);
        }
        else setLive(false, msg.reason || 'disconnected', 'error');
        if (msg.botStatus) refresh();
      } else if (msg.type === 'command:result') {
        if (msg.ok) {
          push(msg.stdout || '');
          if (msg.stderr) push(msg.stderr);
        } else {
          push(`[zk] command failed: ${msg.error}`);
          toast(msg.error, 'error');
        }
      } else if (msg.type === 'error') {
        setLive(false, msg.error, 'error');
      }
    },
  });

  renderLines();
  host.querySelector('#c-start').onclick = () => runAction('start');
  host.querySelector('#c-restart').onclick = () => runAction('restart');
  host.querySelector('#c-stop').onclick = () => runAction('stop');
  async function runAction(action) {
    try { await api(`/bots/${bot.id}/actions/${action}`, { method: 'POST' }); toast(`${action} requested.`, 'success'); refresh({ headOnly: true }); }
    catch (e) { toast(e.message, 'error'); refresh({ headOnly: true }); }
  }

  return () => socket.close();
}

/* -------------------------------------------------------------------- files */
async function filesTab(host, bot, ctx) {
  let currentPath = '';
  let entries = [];
  let loading = true;

  const load = async () => {
    loading = true; draw();
    try {
      const data = await api(`/bots/${bot.id}/files?path=${encodeURIComponent(currentPath)}`);
      entries = data.entries || [];
    } catch (e) {
      entries = [];
      toast(e.message, 'error');
    }
    loading = false; draw();
  };

  const draw = () => {
    const parts = currentPath.split('/').filter(Boolean);
    host.innerHTML = `
      <div class="card">
        <div class="card-head">
          <div class="crumbs-path grow">
            <a href="#" data-path="">${esc(bot.name)}</a>
            ${parts.map((p, i) => `<span class="faint">/</span><a href="#" data-path="${esc(parts.slice(0, i + 1).join('/'))}">${esc(p)}</a>`).join('')}
          </div>
          <div class="right">
            <button class="btn sm" id="file-new">${icon('plus')}New file</button>
            <button class="btn sm" id="file-folder">${icon('folder')}New folder</button>
            <button class="btn sm" id="file-upload">${icon('upload')}Upload</button>
            <input type="file" id="file-input" multiple hidden>
          </div>
        </div>
        ${loading ? `<div class="card-body">${'<div class="skeleton skel-line"></div>'.repeat(5)}</div>`
        : entries.length === 0 ? empty('folder', 'Empty directory', 'Upload files or create a new one. Files persist across restarts and redeploys.')
        : `<div>${entries.map(e => `
          <div class="file-row" data-entry="${esc(e.name)}" data-type="${e.type}">
            <span class="fi">${icon(e.type === 'dir' ? 'folder' : 'file')}</span>
            <div class="name"><span>${esc(e.name)}</span>${e.name === '.zkbot.env' ? '<span class="badge amber" title="Managed by the panel">env</span>' : ''}</div>
            <div class="size tiny faint">${e.type === 'dir' ? '—' : fmtBytes(e.size)}</div>
            <div class="when tiny faint">${esc(e.mtime ? timeAgo(e.mtime) : '—')}</div>
            <div class="acts">
              ${e.type === 'file' ? `<button class="btn ghost icon sm" data-dl title="Download">${icon('download')}</button>
                <button class="btn ghost icon sm" data-edit title="Edit">${icon('edit')}</button>
                ${/\.zip$/i.test(e.name) ? `<button class="btn ghost icon sm" data-extract title="Extract">${icon('box')}</button>` : ''}` : ''}
              <button class="btn ghost icon sm" data-rename title="Rename">${icon('edit')}</button>
              <button class="btn ghost icon sm" data-del title="Delete">${icon('trash')}</button>
            </div>
          </div>`).join('')}</div>`}
        <div class="card-foot">
          <span>${entries.length} item${entries.length === 1 ? '' : 's'}</span>
          <div class="grow"></div>
          <span class="tiny">Changes are written directly to the bot workspace on ${esc(bot.node?.name || 'the node')}.</span>
        </div>
      </div>`;

    host.querySelectorAll('[data-path]').forEach(a => a.onclick = (e) => { e.preventDefault(); currentPath = a.dataset.path; load(); });

    const input = host.querySelector('#file-input');
    host.querySelector('#file-upload').onclick = () => input.click();
    input.onchange = async () => {
      const fileList = [...input.files];
      if (!fileList.length) return;
      toast(`Uploading ${fileList.length} file(s)…`, 'info');
      try {
        for (const file of fileList) {
          const target = currentPath ? `${currentPath}/${file.name}` : file.name;
          await uploadFileChunked(bot.id, target, file);
        }
        toast('Upload complete.', 'success');
        load();
      } catch (e) { toast(e.message, 'error'); }
    };

    host.querySelector('#file-new').onclick = () => newFileDialog();
    host.querySelector('#file-folder').onclick = () => newFolderDialog();

    host.querySelectorAll('[data-entry]').forEach(row => {
      const name = row.dataset.entry;
      const type = row.dataset.type;
      const full = currentPath ? `${currentPath}/${name}` : name;
      row.querySelector('.name').onclick = () => { if (type === 'dir') { currentPath = full; load(); } else openEditor(full); };
      row.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => openEditor(full));
      row.querySelectorAll('[data-dl]').forEach(b => b.onclick = async () => {
        try {
          const blob = await downloadFile(bot.id, full);
          const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 3000);
        } catch (e) { toast(e.message, 'error'); }
      });
      row.querySelectorAll('[data-extract]').forEach(b => b.onclick = async () => {
        if (!(await confirmDialog({ title: 'Extract archive?', message: `Extract ${name} into the current directory, overwriting files with the same names.`, confirmLabel: 'Extract' }))) return;
        try { await api(`/bots/${bot.id}/files/extract`, { method: 'POST', body: { path: full } }); toast('Archive extracted.', 'success'); load(); }
        catch (e) { toast(e.message, 'error'); }
      });
      row.querySelectorAll('[data-rename]').forEach(b => b.onclick = () => renameDialog(full, name));
      row.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
        if (!(await confirmDialog({ title: 'Delete entry?', message: `${full} will be permanently deleted${type === 'dir' ? ' (including its contents)' : ''}.`, confirmLabel: 'Delete', danger: true }))) return;
        try { await api(`/bots/${bot.id}/files`, { method: 'POST', body: { op: 'delete', path: full } }); toast('Deleted.', 'success'); load(); }
        catch (e) { toast(e.message, 'error'); }
      });
    });
  };

  const openEditor = async (path) => {
    try {
      const data = await api(`/bots/${bot.id}/files/content?path=${encodeURIComponent(path)}`);
      const ref = modal({
        title: path.split('/').pop(),
        wide: true,
        body: `<div class="inline tiny faint" style="margin-bottom:8px"><span class="mono">${esc(path)}</span><span class="grow"></span><span>${fmtBytes(data.size)}</span></div>
          <textarea class="editor" id="editor" spellcheck="false">${esc(data.content)}</textarea>`,
        footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="save-file">Save file</button>`,
        onMount(el, close) {
          el.querySelector('[data-close]').onclick = close;
          const ta = el.querySelector('#editor');
          ta.addEventListener('keydown', (ev) => {
            if (ev.key === 'Tab') {
              ev.preventDefault();
              const start = ta.selectionStart;
              ta.value = ta.value.slice(0, start) + '  ' + ta.value.slice(ta.selectionEnd);
              ta.selectionStart = ta.selectionEnd = start + 2;
            }
            if ((ev.metaKey || ev.ctrlKey) && ev.key === 's') { ev.preventDefault(); el.querySelector('#save-file').click(); }
          });
          el.querySelector('#save-file').onclick = async () => {
            const btn = el.querySelector('#save-file');
            btn.disabled = true;
            try {
              await api(`/bots/${bot.id}/files/content`, { method: 'PUT', body: { path, content: ta.value } });
              toast('File saved.', 'success');
              close(); load();
            } catch (e) { toast(e.message, 'error'); btn.disabled = false; }
          };
        },
      });
      return ref;
    } catch (e) { toast(e.message, 'error'); }
  };

  const newFileDialog = () => {
    modal({
      title: 'New file',
      body: `<div class="field"><label>File name</label><input type="text" id="nf-name" placeholder="config.json"></div>
        <div class="field"><label>Initial content</label><textarea id="nf-body" placeholder="{ }" spellcheck="false" style="font-family:var(--mono);font-size:12px;min-height:160px"></textarea></div>`,
      footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="nf-create">Create</button>`,
      onMount(el, close) {
        el.querySelector('[data-close]').onclick = close;
        el.querySelector('#nf-create').onclick = async () => {
          const name = el.querySelector('#nf-name').value.trim();
          if (!name) return toast('Enter a file name.', 'warn');
          const full = currentPath ? `${currentPath}/${name}` : name;
          try {
            await api(`/bots/${bot.id}/files/content`, { method: 'PUT', body: { path: full, content: el.querySelector('#nf-body').value } });
            toast('File created.', 'success'); close(); load();
          } catch (e) { toast(e.message, 'error'); }
        };
      },
    });
  };
  const newFolderDialog = () => {
    modal({
      title: 'New folder',
      body: `<div class="field"><label>Folder name</label><input type="text" id="nd-name" placeholder="assets"></div>`,
      footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="nd-create">Create folder</button>`,
      onMount(el, close) {
        el.querySelector('[data-close]').onclick = close;
        el.querySelector('#nd-create').onclick = async () => {
          const name = el.querySelector('#nd-name').value.trim();
          if (!name) return toast('Enter a folder name.', 'warn');
          const full = currentPath ? `${currentPath}/${name}` : name;
          try { await api(`/bots/${bot.id}/files`, { method: 'POST', body: { op: 'mkdir', path: full } }); toast('Folder created.', 'success'); close(); load(); }
          catch (e) { toast(e.message, 'error'); }
        };
      },
    });
  };
  const renameDialog = (full, name) => {
    modal({
      title: 'Rename / move',
      body: `<div class="field"><label>New path</label><input type="text" id="rn-name" value="${esc(full)}"></div>
        <p class="tiny faint">Provide a full path relative to the bot workspace.</p>`,
      footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="rn-go">Rename</button>`,
      onMount(el, close) {
        el.querySelector('[data-close]').onclick = close;
        el.querySelector('#rn-go').onclick = async () => {
          const to = el.querySelector('#rn-name').value.trim();
          if (!to || to === full) { close(); return; }
          try { await api(`/bots/${bot.id}/files`, { method: 'POST', body: { op: 'rename', path: full, to } }); toast('Renamed.', 'success'); close(); load(); }
          catch (e) { toast(e.message, 'error'); }
        };
      },
    });
  };

  await load();
  return () => {};
}

/* ---------------------------------------------------------------- variables */
async function envTab(host, bot, ctx) {
  const data = await api(`/bots/${bot.id}/env`);
  let vars = data.variables || [];
  let dirty = false;

  const draw = () => {
    host.innerHTML = `
      <div class="grid side">
        <div class="card">
          <div class="card-head"><h2>Environment variables</h2><span class="sub">${vars.length} defined</span>
            <div class="right">
              <button class="btn sm" id="env-add">${icon('plus')}Add</button>
              <button class="btn primary sm" id="env-save">Save changes</button>
            </div>
          </div>
          <div class="card-body" style="padding:0">
            ${vars.length === 0 ? empty('key', 'No variables', 'Add API tokens, database URLs and other configuration your bot reads from process.env.') : `
            <table class="tbl"><thead><tr><th>Key</th><th>Value</th><th></th></tr></thead><tbody>
              ${vars.map((v, i) => `<tr data-row="${i}">
                <td style="width:220px"><input type="text" value="${esc(v.key)}" data-k style="font-family:var(--mono);font-size:12px;height:30px"></td>
                <td><div class="inline" style="gap:6px">
                  <input type="${v.reveal ? 'text' : 'password'}" value="${esc(v.value)}" data-v style="font-family:var(--mono);font-size:12px;height:30px">
                  <button class="btn ghost icon sm" data-reveal title="Show / hide">${icon('eye')}</button>
                </div></td>
                <td class="actions"><button class="btn ghost icon sm" data-remove title="Delete">${icon('trash')}</button></td>
              </tr>`).join('')}
            </tbody></table>`}
          </div>
          <div class="card-foot">
            ${dirty ? `<span class="badge amber">Unsaved changes</span>` : `<span>Applied to the container environment file.</span>`}
            <div class="grow"></div><span class="tiny">Restart the bot to load new values.</span>
          </div>
        </div>
        <div class="stack">
          <div class="card">
            <div class="card-head"><h2>Restart required</h2></div>
            <div class="card-body">
              <p class="small dim">Environment variables are written to <code>.zkbot.env</code> in the bot workspace. The container reads them at start, so restart after changing them.</p>
              <div class="stack" style="margin-top:12px"><button class="btn" id="env-restart">${icon('refresh')}Restart bot</button></div>
            </div>
          </div>
          <div class="card"><div class="card-head"><h2>Security</h2></div><div class="card-body tiny faint">
            Values are stored in the panel database and only shown to you and administrators. They are never included in backups or deployment snapshots.
            Avoid pasting secrets into shared screens; use <b>reveal</b> only when needed.
          </div></div>
        </div>
      </div>`;

    host.querySelectorAll('[data-row]').forEach(row => {
      const i = Number(row.dataset.row);
      row.querySelector('[data-k]').oninput = (e) => { vars[i].key = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'); dirty = true; };
      row.querySelector('[data-v]').oninput = (e) => { vars[i].value = e.target.value; dirty = true; };
      row.querySelector('[data-reveal]').onclick = () => { vars[i].reveal = !vars[i].reveal; draw(); };
      row.querySelector('[data-remove]').onclick = async () => {
        if (!(await confirmDialog({ title: 'Delete variable?', message: `Remove ${vars[i].key} from this bot.`, confirmLabel: 'Delete', danger: true }))) return;
        try { await api(`/bots/${bot.id}/env/${encodeURIComponent(vars[i].key)}`, { method: 'DELETE' }); toast('Variable removed.', 'success'); await reload(); }
        catch (e) { toast(e.message, 'error'); }
      };
    });

    host.querySelector('#env-add').onclick = () => { vars.push({ key: '', value: '', reveal: true }); dirty = true; draw(); };
    host.querySelector('#env-restart').onclick = async () => {
      try { await api(`/bots/${bot.id}/actions/restart`, { method: 'POST' }); toast('Restart requested.', 'success'); }
      catch (e) { toast(e.message, 'error'); }
    };
    host.querySelector('#env-save').onclick = async () => {
      const payload = vars.filter(v => v.key.trim()).map(v => ({ key: v.key.trim(), value: v.value }));
      const dupes = new Set();
      for (const v of payload) { if (dupes.has(v.key)) return toast(`Duplicate key: ${v.key}`, 'error'); dupes.add(v.key); }
      try {
        await api(`/bots/${bot.id}/env`, { method: 'PUT', body: { variables: payload } });
        toast('Variables saved. Restart the bot to apply them.', 'success');
        await reload();
      } catch (e) { toast(e.message, 'error'); }
    };
  };

  const reload = async () => {
    const fresh = await api(`/bots/${bot.id}/env`);
    vars = (fresh.variables || []).map(v => ({ ...v, reveal: false }));
    dirty = false;
    draw();
  };

  vars = vars.map(v => ({ ...v, reveal: false }));
  draw();
  return () => {};
}

/* -------------------------------------------------------------- deployments */
async function deploymentTab(host, bot, ctx) {
  const [data, gh] = await Promise.all([api(`/bots/${bot.id}/deployments?limit=40`), api(`/bots/${bot.id}/github`)]);
  const deploys = data.deployments || [];

  host.innerHTML = `
    <div class="grid side">
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>Deployment history</h2><span class="sub">${deploys.length} runs</span>
            <div class="right">
              ${gh.repoUrl
                ? `<button class="btn sm primary" id="deploy-now">${icon('rocket')}Deploy ${esc(gh.branch || 'main')}</button>`
                : `<button class="btn sm primary" id="deploy-files">${icon('rocket')}Deploy current files</button>`}
              <button class="btn sm" id="deploy-zip">${icon('upload')}Upload ZIP</button>
              <input type="file" id="zip-input" accept=".zip" hidden>
            </div>
          </div>
          ${deploys.length ? table({
            columns: [
              { label: '#', render: d => `<span class="mono tiny">${d.id}</span>` },
              { label: 'Status', render: d => statusBadge(d.status) },
              { label: 'Source', render: d => `<span class="badge">${esc(d.source)}</span>${d.branch ? ` <span class="tiny faint">${esc(d.branch)}</span>` : ''}` },
              { label: 'Commit', render: d => d.commit_sha ? `<span class="mono tiny">${esc(String(d.commit_sha).slice(0, 8))}</span>` : '<span class="faint">—</span>' },
              { label: 'Duration', render: d => `<span class="tiny">${d.duration_ms ? fmtDuration(d.duration_ms / 1000) : '—'}</span>` },
              { label: 'Started', render: d => `<span class="tiny faint">${esc(timeAgo(d.created_at))}</span>` },
              { label: '', align: 'right', render: d => `<div class="inline" style="justify-content:flex-end">
                  <button class="btn sm ghost" data-log="${d.id}">Log</button>
                  ${d.status === 'success' && d.id !== deploys[0].id ? `<button class="btn sm ghost" data-rollback="${d.id}">Rollback</button>` : ''}
                </div>` },
            ],
            rows: deploys,
          }) : empty('rocket', 'No deployments yet', gh.repoUrl ? 'Run your first deployment from this page.' : 'Upload a ZIP archive or connect a GitHub repository.', `<button class="btn primary" id="empty-deploy">${icon('upload')}Upload ZIP</button>`)}
        </div>

        <div class="card">
          <div class="card-head"><h2>Deployment log</h2><span class="sub" id="log-sub">select a deployment</span></div>
          <div class="terminal" style="border:0;border-radius:0 0 10px 10px">
            <div class="terminal-body" id="deploy-log" style="max-height:340px;min-height:180px"><span class="faint">Choose “Log” on a deployment to inspect its output.</span></div>
          </div>
        </div>
      </div>

      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>Deploy source</h2></div>
          <div class="card-body">
            <dl class="kv">
              <dt>Type</dt><dd>${esc(gh.repoUrl ? 'GitHub' : 'ZIP archive')}</dd>
              <dt>Repository</dt><dd>${gh.repoUrl ? `<a href="${esc(gh.repoUrl)}" target="_blank" rel="noreferrer">${esc(gh.repoUrl.replace('https://github.com/', ''))}</a>` : '—'}</dd>
              <dt>Branch</dt><dd>${esc(gh.branch || 'main')}</dd>
              <dt>Token</dt><dd>${gh.hasToken ? '<span class="badge green">configured</span>' : '<span class="badge">public repo</span>'}</dd>
            </dl>
            <div class="divider"></div>
            <p class="tiny faint">Each deployment clones the branch, installs dependencies in the runtime image, snapshots the workspace for rollback and restarts the container.</p>
          </div>
        </div>
        <div class="card"><div class="card-head"><h2>Rollback</h2></div><div class="card-body tiny faint">
          Successful deployments store a workspace snapshot. Rolling back restores those files and restarts the container. Environment variables are never rolled back.
        </div></div>
      </div>
    </div>`;

  const logEl = host.querySelector('#deploy-log');
  const showLog = async (id) => {
    host.querySelector('#log-sub').textContent = `deployment #${id}`;
    logEl.innerHTML = '<span class="faint">Loading…</span>';
    try {
      const d = await api(`/bots/${bot.id}/deployments/${id}`);
      const lines = String(d.deployment.log || '').split('\n');
      logEl.innerHTML = lines.map(l => `<span class="ln ${/error|failed/i.test(l) ? 'err' : ''}">${esc(l)}</span>`).join('');
      logEl.scrollTop = logEl.scrollHeight;
    } catch (e) { logEl.innerHTML = `<span class="err">${esc(e.message)}</span>`; }
  };
  if (deploys.length) showLog(deploys[0].id);

  host.querySelectorAll('[data-log]').forEach(b => b.onclick = () => showLog(b.dataset.log));
  host.querySelectorAll('[data-rollback]').forEach(b => b.onclick = async () => {
    if (!(await confirmDialog({ title: 'Roll back deployment?', message: 'The workspace is restored from that deployment snapshot and the bot restarts.', confirmLabel: 'Roll back' }))) return;
    try { const res = await api(`/bots/${bot.id}/deployments/${b.dataset.rollback}/rollback`, { method: 'POST' }); toast(`Rollback deployment #${res.deploymentId} started.`, 'success'); ctx.navigate(`/bots/${bot.id}/deployments`); location.reload(); }
    catch (e) { toast(e.message, 'error'); }
  });

  const zipInput = host.querySelector('#zip-input');
  const pickZip = () => zipInput.click();
  host.querySelector('#deploy-zip').onclick = pickZip;
  host.querySelector('#empty-deploy')?.addEventListener('click', pickZip);
  zipInput.onchange = async () => {
    const file = zipInput.files[0];
    if (!file) return;
    if (!/\.zip$/i.test(file.name)) return toast('Upload a .zip archive.', 'warn');
    toast(`Uploading ${file.name} (${fmtBytes(file.size)})…`, 'info');
    try {
      await api(`/bots/${bot.id}/deploy/archive`, { method: 'POST', raw: true, body: file, headers: { 'Content-Type': 'application/zip' } });
      toast('Deployment queued — logs stream below.', 'success');
      setTimeout(() => location.reload(), 1200);
    } catch (e) { toast(e.message, 'error'); }
  };

  host.querySelector('#deploy-files')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget; btn.disabled = true;
    try {
      const res = await api(`/bots/${bot.id}/deploy`, { method: 'POST' });
      toast(`Deployment #${res.deploymentId} started.`, 'success');
      setTimeout(() => ctx.navigate(`/bots/${bot.id}/deployments`), 600);
    } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
  });

  host.querySelector('#deploy-now')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget; btn.disabled = true;
    try {
      const res = await api(`/bots/${bot.id}/deploy`, { method: 'POST' });
      toast(`Deployment #${res.deploymentId} started.`, 'success');
      showLog(res.deploymentId);
      const off = on('deployment:log', (d) => {
        if (Number(d.deploymentId) !== Number(res.deploymentId)) return;
        logEl.insertAdjacentHTML('beforeend', `<span class="ln ${/error|failed/i.test(d.line) ? 'err' : ''}">${esc(d.line)}</span>`);
        logEl.scrollTop = logEl.scrollHeight;
      });
      on('deployment:finished', (d) => { if (Number(d.deploymentId) === Number(res.deploymentId)) { off(); setTimeout(() => location.reload(), 600); } });
    } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
  });

  return () => {};
}

/* -------------------------------------------------------------------- github */
async function githubTab(host, bot, ctx) {
  const gh = await api(`/bots/${bot.id}/github`);
  host.innerHTML = `
    <div class="grid side">
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>GitHub connection</h2><span class="sub">${gh.repoUrl ? 'connected' : 'not connected'}</span></div>
          <div class="card-body">
            <div class="field"><label>Repository URL</label>
              <input type="text" id="gh-repo" value="${esc(gh.repoUrl || '')}" placeholder="https://github.com/owner/repository"></div>
            <div class="form-row">
              <div class="field"><label>Branch</label><input type="text" id="gh-branch" value="${esc(gh.branch || 'main')}"></div>
              <div class="field"><label>Access token</label><input type="password" id="gh-token" placeholder="${gh.hasToken ? '•••••••• (stored)' : 'ghp_… (optional)'}" autocomplete="off"></div>
            </div>
            <div class="inline">
              <button class="btn primary" id="gh-save">${icon('check')}Save connection</button>
              <button class="btn" id="gh-deploy" ${gh.repoUrl ? '' : 'disabled'}>${icon('rocket')}Deploy now</button>
            </div>
            <div class="notice info" style="margin-top:14px">${icon('info')}<div>Tokens are stored server-side and never returned by the API. Use a fine-grained token with read-only contents access.</div></div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Auto-deploy webhook</h2><span class="sub">push events</span>
            <div class="right"><button class="btn sm ghost" id="wh-rotate">${icon('refresh')}Rotate secret</button></div></div>
          <div class="card-body">
            ${gh.webhook ? `
              <div class="field"><label>Payload URL</label>
                <div class="inline"><input type="text" id="wh-url" value="${esc(gh.webhook.url)}" readonly style="font-family:var(--mono);font-size:11.5px">
                <button class="btn icon" id="wh-copy" title="Copy">${icon('copy')}</button></div>
                <span class="hint">Content type: application/json · Events: push</span>
              </div>
              <p class="tiny faint">Add this URL in GitHub → Settings → Webhooks. Pushes to <code>${esc(gh.branch || 'main')}</code> trigger a deployment automatically${gh.autoDeploy ? '' : ' (currently disabled globally by an administrator)'}.</p>
            ` : `<div class="notice warn">${icon('alert')}<div>Connect a repository first to generate a webhook.</div></div>`}
          </div>
        </div>
      </div>

      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>Deployment pipeline</h2></div>
          <div class="card-body">
            <div class="split-list" style="border:0">
              ${['Clone repository (shallow)', `Install dependencies in ${bot.runtime === 'python' ? 'python:' + bot.runtimeVersion + '-slim' : 'node:' + bot.runtimeVersion + '-alpine'}`, 'Detect or apply the startup command', 'Snapshot workspace for rollback', 'Provision and start the container'].map((s, i, arr) => `
                <div style="display:flex;gap:10px;padding:7px 0">
                  <span class="badge mono" style="height:18px">${i + 1}</span>
                  <span class="small dim">${esc(s)}</span>
                </div>`).join('')}
            </div>
          </div>
        </div>
        <div class="card"><div class="card-head"><h2>Startup command</h2></div>
          <div class="card-body"><code class="code-block">${esc(bot.startupCommand || 'auto-detect')}</code>
          <p class="tiny faint" style="margin-top:8px">Change it in the bot settings.</p></div>
        </div>
      </div>
    </div>`;

  host.querySelector('#gh-save').onclick = async () => {
    const repoUrl = host.querySelector('#gh-repo').value.trim();
    const branch = host.querySelector('#gh-branch').value.trim() || 'main';
    const token = host.querySelector('#gh-token').value.trim();
    if (!repoUrl) return toast('Enter a GitHub repository URL.', 'warn');
    try {
      await api(`/bots/${bot.id}/github`, { method: 'PUT', body: { repoUrl, branch, token: token || undefined } });
      toast('GitHub connection saved.', 'success');
      location.reload();
    } catch (e) { toast(e.message, 'error'); }
  };
  host.querySelector('#gh-deploy').onclick = async () => {
    try { const res = await api(`/bots/${bot.id}/deploy`, { method: 'POST' }); toast(`Deployment #${res.deploymentId} started.`, 'success'); ctx.navigate(`/bots/${bot.id}/deployments`); }
    catch (e) { toast(e.message, 'error'); }
  };
  host.querySelector('#wh-copy')?.addEventListener('click', () => copyText(host.querySelector('#wh-url').value, 'Webhook URL copied'));
  host.querySelector('#wh-rotate')?.addEventListener('click', async () => {
    if (!(await confirmDialog({ title: 'Rotate webhook secret?', message: 'The existing webhook URL stops working immediately. Update it in GitHub.', confirmLabel: 'Rotate', danger: true }))) return;
    try { await api(`/bots/${bot.id}/github/rotate-webhook`, { method: 'POST' }); toast('Webhook rotated.', 'success'); location.reload(); }
    catch (e) { toast(e.message, 'error'); }
  });
  return () => {};
}

/* ------------------------------------------------------------------ schedules */
async function scheduleTab(host, bot, ctx) {
  let data = await api(`/bots/${bot.id}/schedules`);

  const draw = () => {
    const list = data.schedules || [];
    host.innerHTML = `
      <div class="grid side">
        <div class="card">
          <div class="card-head"><h2>Scheduled actions</h2><span class="sub">${list.length} configured</span>
            <div class="right"><button class="btn sm primary" id="sched-add">${icon('plus')}New schedule</button></div></div>
          ${list.length ? table({
            columns: [
              { label: 'Name', render: s => `<div class="name">${esc(s.name)}</div><div class="sub mono">${esc(s.cron)}</div>` },
              { label: 'Action', render: s => `<span class="badge">${esc(s.action)}</span>` },
              { label: 'Enabled', render: s => `<label class="switch"><input type="checkbox" data-toggle="${s.id}" ${s.enabled ? 'checked' : ''}><span></span></label>` },
              { label: 'Last run', render: s => `<span class="tiny faint">${s.last_run ? esc(timeAgo(s.last_run)) : 'never'}</span>` },
              { label: 'Next run', render: s => `<span class="tiny faint">${esc(nextRun(s.cron))}</span>` },
              { label: '', align: 'right', render: s => `<div class="inline" style="justify-content:flex-end">
                  <button class="btn sm ghost" data-run="${s.id}">Run now</button>
                  <button class="btn sm ghost" data-del="${s.id}" title="Delete">${icon('trash')}</button></div>` },
            ],
            rows: list,
          }) : empty('clock', 'No schedules', 'Restart your bot nightly, or stop it on a weekday schedule.', `<button class="btn" id="sched-empty-add">${icon('plus')}Add a schedule</button>`)}
        </div>
        <div class="stack">
          <div class="card"><div class="card-head"><h2>Cron format</h2></div><div class="card-body">
            <code class="code-block">minute hour day month weekday

*/30  *   *   *   *    every 30 min
0     4   *   *   *    daily at 04:00
0     3   *   *   0    Sundays at 03:00
0     2   *   *   *    nightly backup at 02:00</code>
            <p class="tiny faint" style="margin-top:8px">Times use the panel server's timezone. Missed runs while the panel is offline are skipped.</p>
          </div></div>
          <div class="card"><div class="card-head"><h2>Note</h2></div><div class="card-body tiny faint">
            Scheduled restarts use the same graceful stop/start path as manual restarts, so data in the workspace is preserved.
          </div></div>
        </div>
      </div>`;

    const open = () => addDialog();
    host.querySelector('#sched-add').onclick = open;
    host.querySelector('#sched-empty-add')?.addEventListener('click', open);
    host.querySelectorAll('[data-toggle]').forEach(el => el.onchange = async () => {
      try { data = await api(`/schedules/${el.dataset.toggle}`, { method: 'PATCH', body: { enabled: el.checked } }); toast('Schedule updated.', 'success'); draw(); }
      catch (e) { toast(e.message, 'error'); }
    });
    host.querySelectorAll('[data-run]').forEach(el => el.onclick = async () => {
      try { await api(`/schedules/${el.dataset.run}/run`, { method: 'POST' }); toast('Schedule executed.', 'success'); data = await api(`/bots/${bot.id}/schedules`); draw(); }
      catch (e) { toast(e.message, 'error'); }
    });
    host.querySelectorAll('[data-del]').forEach(el => el.onclick = async () => {
      if (!(await confirmDialog({ title: 'Delete schedule?', message: 'The schedule stops running immediately.', confirmLabel: 'Delete', danger: true }))) return;
      try { await api(`/schedules/${el.dataset.del}`, { method: 'DELETE' }); data = await api(`/bots/${bot.id}/schedules`); toast('Schedule deleted.', 'success'); draw(); }
      catch (e) { toast(e.message, 'error'); }
    });
  };

  const addDialog = () => {
    modal({
      title: 'New schedule',
      body: `<div class="field"><label>Name</label><input type="text" id="s-name" placeholder="Nightly restart"></div>
        <div class="field"><label>Cron expression</label><input type="text" id="s-cron" value="0 4 * * *" class="mono"></div>
        <div class="inline" style="margin-bottom:12px">${[['0 4 * * *', 'Daily 04:00'], ['*/30 * * * *', 'Every 30 min'], ['0 3 * * 0', 'Weekly'], ['0 */6 * * *', 'Every 6h']].map(([c, l]) => `<button class="btn sm" data-preset="${c}">${l}</button>`).join('')}</div>
        <div class="field"><label>Action</label><select id="s-action"><option value="restart">Restart</option><option value="start">Start</option><option value="stop">Stop</option><option value="backup">Create backup</option></select>
          <span class="hint">Backups run on the panel and are subject to the retention setting.</span></div>`,
      footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="s-create">Create schedule</button>`,
      onMount(el, close) {
        el.querySelector('[data-close]').onclick = close;
        el.querySelectorAll('[data-preset]').forEach(b => b.onclick = () => { el.querySelector('#s-cron').value = b.dataset.preset; });
        el.querySelector('#s-create').onclick = async () => {
          try {
            data = await api(`/bots/${bot.id}/schedules`, { method: 'POST', body: {
              name: el.querySelector('#s-name').value.trim() || 'Scheduled action',
              cron: el.querySelector('#s-cron').value.trim(),
              action: el.querySelector('#s-action').value,
            } });
            toast('Schedule created.', 'success'); close(); draw();
          } catch (e) { toast(e.message, 'error'); }
        };
      },
    });
  };

  draw();
  return () => {};
}

function nextRun(cron) {
  try {
    const parts = cron.trim().split(/\s+/);
    if (parts.length !== 5) return '—';
    const now = new Date();
    for (let i = 1; i < 60 * 24 * 8; i++) {
      const d = new Date(now.getTime() + i * 60000);
      d.setSeconds(0, 0);
      const match = (field, value) => {
        if (field === '*') return true;
        for (const tok of field.split(',')) {
          if (tok.startsWith('*/')) { if (value % Number(tok.slice(2)) === 0) return true; }
          else if (tok.includes('-')) { const [a, b] = tok.split('-').map(Number); if (value >= a && value <= b) return true; }
          else if (Number(tok) === value) return true;
        }
        return false;
      };
      if (match(parts[0], d.getMinutes()) && match(parts[1], d.getHours()) && match(parts[2], d.getDate()) && match(parts[3], d.getMonth() + 1) && match(parts[4], d.getDay())) {
        return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      }
    }
    return '—';
  } catch (_) { return '—'; }
}

/* --------------------------------------------------------------------- logs */
async function logsTab(host, bot, ctx) {
  let search = '';
  let tail = 500;
  const load = async () => {
    host.innerHTML = `<div class="card"><div class="card-body">${'<div class="skeleton skel-line"></div>'.repeat(6)}</div></div>`;
    let data;
    try { data = await api(`/bots/${bot.id}/logs?tail=${tail}&search=${encodeURIComponent(search)}`); }
    catch (e) { host.innerHTML = `<div class="card"><div class="card-body"><div class="notice danger">${icon('alert')}<div>${esc(e.message)}</div></div></div></div>`; return; }
    const liveLines = (data.live || '').split('\n').filter(Boolean);
    const persisted = data.persisted || [];
    host.innerHTML = `
      <div class="card">
        <div class="card-head"><h2>Persistent logs</h2>
          <div class="right">
            <select id="log-tail" style="height:30px;width:130px">
              ${[200, 500, 1000, 2000, 5000].map(n => `<option value="${n}" ${tail === n ? 'selected' : ''}>Last ${n} lines</option>`).join('')}
            </select>
            <div class="search">${icon('search')}<input type="search" id="log-search" placeholder="Search logs" value="${esc(search)}" style="width:180px;height:30px"></div>
            <button class="btn sm" id="log-refresh">${icon('refresh')}Reload</button>
            <button class="btn sm ghost" id="log-download">${icon('download')}</button>
            <button class="btn sm danger" id="log-clear">${icon('trash')}Clear</button>
          </div>
        </div>
        <div class="terminal" style="border:0;border-radius:0">
          <div class="terminal-body" id="log-body" style="max-height:56vh;min-height:320px">${
            persisted.length ? persisted.map(l => {
              const m = String(l).match(/^\[([^\]]+)\]\s?(.*)$/);
              const cls = /error|traceback|exception|failed/i.test(l) ? 'err' : '';
              return `<span class="ln ${cls}">${m ? `<span class="ts">${esc(m[1].slice(11, 19))}</span>${esc(m[2])}` : esc(l)}</span>`;
            }).join('') : '<span class="faint">No persisted output yet. Logs are captured while the bot runs.</span>'
          }</div>
        </div>
        <div class="card-foot">
          <span>${persisted.length} persisted lines${liveLines.length ? ` · ${liveLines.length} live from container` : ''}</span>
          <div class="grow"></div>
          <span class="badge ${data.nodeOnline ? 'green' : 'red'}">${data.nodeOnline ? 'node online' : 'node offline'}</span>
        </div>
      </div>`;
    host.querySelector('#log-tail').onchange = (e) => { tail = Number(e.target.value); load(); };
    host.querySelector('#log-search').onchange = (e) => { search = e.target.value.trim(); load(); };
    host.querySelector('#log-refresh').onclick = load;
    host.querySelector('#log-download').onclick = () => {
      const blob = new Blob([persisted.join('\n')], { type: 'text/plain' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${bot.name}-logs.txt`; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    };
    host.querySelector('#log-clear').onclick = async () => {
      if (!(await confirmDialog({ title: 'Clear logs?', message: 'Persisted panel logs for this bot are deleted. Container logs remain available until the container is recreated.', confirmLabel: 'Clear logs', danger: true }))) return;
      try { await api(`/bots/${bot.id}/logs`, { method: 'DELETE' }); toast('Logs cleared.', 'success'); load(); }
      catch (e) { toast(e.message, 'error'); }
    };
  };
  await load();
  return () => {};
}

/* ------------------------------------------------------------------ backups */
async function backupTab(host, bot, ctx) {
  let data = await api(`/bots/${bot.id}/backups`);
  const draw = () => {
    const list = data.backups || [];
    host.innerHTML = `
      <div class="grid side">
        <div class="card">
          <div class="card-head"><h2>Backups</h2><span class="sub">${list.length} stored · keep last ${data.retention}</span>
            <div class="right"><button class="btn sm primary" id="bk-create">${icon('backup')}Create backup</button></div></div>
          ${list.length ? table({
            columns: [
              { label: 'Backup', render: b => `<div class="name">#${b.id}</div><div class="sub">${esc(fmtDate(b.created_at))}</div>` },
              { label: 'Size', render: b => `<span class="mono tiny">${fmtBytes(b.size)}</span>` },
              { label: 'Age', render: b => `<span class="tiny faint">${esc(timeAgo(b.created_at))}</span>` },
              { label: '', align: 'right', render: b => `<div class="inline" style="justify-content:flex-end">
                  <button class="btn sm ghost" data-dl="${b.id}">${icon('download')}</button>
                  <button class="btn sm" data-restore="${b.id}">Restore</button>
                  <button class="btn sm ghost" data-del="${b.id}">${icon('trash')}</button></div>` },
            ],
            rows: list,
          }) : empty('backup', 'No backups yet', 'Backups capture the bot workspace as a compressed archive. Environment variables are excluded for safety.', `<button class="btn" id="bk-empty">${icon('backup')}Create the first backup</button>`)}
        </div>
        <div class="stack">
          <div class="card"><div class="card-head"><h2>What is included</h2></div><div class="card-body">
            <ul class="small dim" style="margin:0;padding-left:16px;line-height:1.9">
              <li>Bot workspace files and the persistent data volume</li>
              <li>Not included: <code>.zkbot.env</code> (secrets stay in the database)</li>
              <li>Restoring stops the bot, replaces files and starts it again</li>
            </ul>
          </div></div>
          <div class="card"><div class="card-head"><h2>Retention</h2></div><div class="card-body tiny faint">
            The newest ${data.retention} backups are kept per bot. Older archives are deleted automatically when a new backup is created.
          </div></div>
        </div>
      </div>`;

    const create = async (btn) => {
      btn.disabled = true;
      try { await api(`/bots/${bot.id}/backups`, { method: 'POST' }); toast('Backup created.', 'success'); data = await api(`/bots/${bot.id}/backups`); draw(); }
      catch (e) { toast(e.message, 'error'); btn.disabled = false; }
    };
    host.querySelector('#bk-create').onclick = (e) => create(e.currentTarget);
    host.querySelector('#bk-empty')?.addEventListener('click', (e) => create(e.currentTarget));
    host.querySelectorAll('[data-restore]').forEach(b => b.onclick = async () => {
      if (!(await confirmDialog({ title: 'Restore backup?', message: 'Current workspace files are replaced with the backup contents and the bot restarts. This cannot be undone.', confirmLabel: 'Restore backup', danger: true }))) return;
      try { await api(`/bots/${bot.id}/backups/${b.dataset.restore}/restore`, { method: 'POST' }); toast('Backup restored — the bot is restarting.', 'success'); }
      catch (e) { toast(e.message, 'error'); }
    });
    host.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      if (!(await confirmDialog({ title: 'Delete backup?', message: 'The archive is removed from disk permanently.', confirmLabel: 'Delete', danger: true }))) return;
      try { await api(`/bots/${bot.id}/backups/${b.dataset.del}`, { method: 'DELETE' }); data = await api(`/bots/${bot.id}/backups`); draw(); }
      catch (e) { toast(e.message, 'error'); }
    });
    host.querySelectorAll('[data-dl]').forEach(b => b.onclick = async () => {
      try {
        const res = await fetch(`/api/bots/${bot.id}/backups/${b.dataset.dl}/download`, { headers: { Authorization: `Bearer ${state.token}` } });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Download failed');
        const blob = await res.blob();
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `backup-bot-${bot.id}-${b.dataset.dl}.tar.gz`; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      } catch (e) { toast(e.message, 'error'); }
    });
  };
  draw();
  return () => {};
}

/* ----------------------------------------------------------------- settings */
async function settingsTab(host, bot, ctx) {
  const [{ nodes }] = await Promise.all([api('/nodes')]);
  const isAdmin = state.user?.role === 'admin';
  host.innerHTML = `
    <div class="grid side">
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>General</h2></div>
          <div class="card-body">
            <div class="form-row">
              <div class="field"><label>Bot name</label><input type="text" id="st-name" value="${esc(bot.name)}" maxlength="40"></div>
              <div class="field"><label>Startup command</label><input type="text" id="st-start" value="${esc(bot.startupCommand || '')}" placeholder="auto-detect"></div>
            </div>
            <div class="form-row">
              <div class="field"><label>CPU limit (%)</label><input type="number" id="st-cpu" value="${bot.limits.cpu}" min="10" max="800" step="10"></div>
              <div class="field"><label>Memory limit (MB)</label><input type="number" id="st-ram" value="${bot.limits.ram}" min="64" max="8192" step="64"></div>
            </div>
            <div class="form-row">
              <div class="field"><label>Disk limit (MB)</label><input type="number" id="st-disk" value="${bot.limits.disk}" min="128" max="20480" step="128"></div>
              ${isAdmin ? `<div class="field"><label>Node</label>
                <select id="st-node">${nodes.filter(n => n.status !== 'disabled').map(n => `<option value="${n.id}" ${n.id === bot.nodeId ? 'selected' : ''}>${esc(n.name)} (${esc(n.type)})</option>`).join('')}</select>
                <span class="hint">Moving a bot does not copy its files.</span></div>` : `<div class="field"><label>Node</label><input type="text" value="${esc(bot.node?.name || '—')}" disabled></div>`}
            </div>
            <label class="check"><input type="checkbox" id="st-auto" ${bot.autoRestart ? 'checked' : ''}><span><b style="color:var(--text-dim)">Automatic restart</b><br><span class="tiny faint">Restart after crashes and unexpected exits.</span></span></label>
            <div class="inline" style="margin-top:16px">
              <button class="btn primary" id="st-save">${icon('check')}Save changes</button>
              <button class="btn" id="st-restart">${icon('refresh')}Restart to apply</button>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Danger zone</h2></div>
          <div class="card-body">
            <div class="spread">
              <div><div class="small">Kill container</div><div class="tiny faint">Force-remove the container. Files remain in the workspace.</div></div>
              <button class="btn danger" id="st-kill">${icon('x')}Kill container</button>
            </div>
            <div class="divider"></div>
            <div class="spread">
              <div><div class="small">Delete bot</div><div class="tiny faint">Removes the container, files, deployments, schedules and backups.</div></div>
              <button class="btn danger" id="st-delete">${icon('trash')}Delete bot</button>
            </div>
          </div>
        </div>
      </div>

      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>Identity</h2></div>
          <div class="card-body">
            <dl class="kv">
              <dt>Bot ID</dt><dd class="mono">#${bot.id}</dd>
              <dt>Owner</dt><dd>${esc(state.user?.username || '')}${isAdmin ? ` <span class="badge">user #${bot.userId}</span>` : ''}</dd>
              <dt>Created</dt><dd>${esc(fmtDate(bot.createdAt))}</dd>
              <dt>Runtime</dt><dd>${esc(bot.runtime)} ${esc(bot.runtimeVersion)} <span class="faint tiny">(immutable)</span></dd>
            </dl>
            <div class="notice info" style="margin-top:12px">${icon('info')}<div>Runtime changes require creating a new bot. Limits and the startup command can be changed here.</div></div>
          </div>
        </div>
      </div>
    </div>`;

  host.querySelector('#st-save').onclick = async () => {
    const body = {
      name: host.querySelector('#st-name').value.trim(),
      startupCommand: host.querySelector('#st-start').value.trim(),
      cpu: Number(host.querySelector('#st-cpu').value),
      ram: Number(host.querySelector('#st-ram').value),
      disk: Number(host.querySelector('#st-disk').value),
      autoRestart: host.querySelector('#st-auto').checked,
    };
    if (isAdmin && host.querySelector('#st-node')) body.nodeId = Number(host.querySelector('#st-node').value);
    try { await api(`/bots/${bot.id}`, { method: 'PATCH', body }); toast('Settings saved. Restart to apply container changes.', 'success'); }
    catch (e) { toast(e.message, 'error'); }
  };
  host.querySelector('#st-restart').onclick = async () => {
    try { await api(`/bots/${bot.id}/actions/restart`, { method: 'POST' }); toast('Restart requested.', 'success'); }
    catch (e) { toast(e.message, 'error'); }
  };
  host.querySelector('#st-kill').onclick = async () => {
    if (!(await confirmDialog({ title: 'Kill container?', message: 'The container is removed immediately.', confirmLabel: 'Kill', danger: true }))) return;
    try { await api(`/bots/${bot.id}/actions/kill`, { method: 'POST' }); toast('Killed.', 'success'); }
    catch (e) { toast(e.message, 'error'); }
  };
  host.querySelector('#st-delete').onclick = async () => {
    const ok = await confirmDialog({ title: `Delete ${bot.name}?`, message: 'This permanently removes the bot and all its data.', confirmLabel: 'Delete bot', danger: true, requireText: bot.name });
    if (!ok) return;
    try { await api(`/bots/${bot.id}`, { method: 'DELETE' }); toast('Bot deleted.', 'success'); ctx.navigate('/bots'); }
    catch (e) { toast(e.message, 'error'); }
  };
  return () => {};
}
