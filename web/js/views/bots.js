/* Bot list and the create-bot wizard. */
import { api, state } from '../api.js';
import { icon, esc, fmtMB, fmtDuration, statusBadge, table, empty, toast, modal, timeAgo, skeletonTable } from '../ui.js';

export async function renderList(container, params, ctx) {
  ctx.setTitle('My Bots', ['Workspace', 'Bots']);
  container.innerHTML = skeletonTable(6);
  const [{ bots }, { nodes }, { runtimes }] = await Promise.all([
    api('/bots'), api('/nodes'), api('/runtimes'),
  ]);
  let query = '';

  const draw = () => {
    const filtered = bots.filter(b => !query || b.name.toLowerCase().includes(query) || (b.node?.name || '').toLowerCase().includes(query));
    const running = bots.filter(b => b.status === 'running').length;
    container.innerHTML = `
      <div class="page-head">
        <div class="grow"><h1>My Bots</h1><p>${bots.length} bot${bots.length === 1 ? '' : 's'} · ${running} running · ${nodes.length} node${nodes.length === 1 ? '' : 's'} available</p></div>
        <div class="page-actions">
          <div class="search">${icon('search')}<input type="search" id="bot-search" placeholder="Search bots" value="${esc(query)}" style="width:200px"></div>
          <a class="btn primary" href="/bots/new" data-link>${icon('plus')}New Bot</a>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h2>All bots</h2><span class="sub">${filtered.length} shown</span>
          <div class="right"><span class="badge mono">${runtimes.nodejs.versions.join(' / ')} Node</span><span class="badge mono">${runtimes.python.versions.join(' / ')} Python</span></div>
        </div>
        ${table({
          columns: [
            { label: 'Name', render: b => `<div class="name">${esc(b.name)}</div><div class="sub">#${b.id} · created ${esc(timeAgo(b.createdAt))}</div>` },
            { label: 'Runtime', render: b => `<span class="badge">${esc(b.runtime === 'python' ? 'Python' : 'Node.js')} ${esc(b.runtimeVersion)}</span>` },
            { label: 'Node', render: b => `<div class="small">${esc(b.node?.name || '—')}</div><div class="sub">${esc(b.node?.type || '')}</div>` },
            { label: 'Status', render: b => statusBadge(b.status) },
            { label: 'Uptime', render: b => b.status === 'running' ? esc(fmtDuration(b.uptime)) : '<span class="faint">—</span>' },
            { label: 'CPU / RAM', render: b => `<span class="mono tiny">${b.limits.cpu}% · ${fmtMB(b.limits.ram)}</span>` },
            { label: '', align: 'right', render: b => `<div class="inline" style="justify-content:flex-end">
                <button class="btn sm" data-open="${b.id}">Open</button>
                <button class="btn sm ghost" data-console="${b.id}" title="Console">${icon('terminal')}</button>
              </div>` },
          ],
          rows: filtered,
          emptyHtml: query ? empty('search', 'No matching bots', `Nothing matches "${query}".`) : empty('bot', 'No bots yet', 'Create a Node.js or Python bot from a GitHub repo or a ZIP archive.', `<a class="btn primary" href="/bots/new" data-link>${icon('plus')}Create a bot</a>`),
        })}
      </div>`;
    const search = container.querySelector('#bot-search');
    search.oninput = () => { query = search.value.trim().toLowerCase(); const pos = search.selectionStart; draw(); const next = container.querySelector('#bot-search'); next.focus(); next.setSelectionRange(pos, pos); };
    container.querySelectorAll('[data-open]').forEach(b => b.onclick = (e) => { e.stopPropagation(); ctx.navigate(`/bots/${b.dataset.open}`); });
    container.querySelectorAll('[data-console]').forEach(b => b.onclick = (e) => { e.stopPropagation(); ctx.navigate(`/bots/${b.dataset.console}/console`); });
    container.querySelectorAll('tbody tr').forEach(tr => tr.ondblclick = () => ctx.navigate(`/bots/${tr.dataset.i !== undefined ? filtered[Number(tr.dataset.i)].id : ''}`));
  };
  draw();
}

/* ------------------------------------------------------------------ wizard */
export async function renderCreate(container, params, ctx) {
  ctx.setTitle('Create Bot', ['Workspace', 'Bots', 'Create']);
  const [{ nodes }, { runtimes }] = await Promise.all([api('/nodes'), api('/runtimes')]);
  const online = nodes.filter(n => n.status !== 'disabled');
  const draft = {
    step: 1,
    runtime: 'nodejs',
    runtimeVersion: runtimes.nodejs.default,
    name: '',
    sourceType: 'github',
    repoUrl: '',
    branch: 'main',
    githubToken: '',
    startupCommand: '',
    cpu: 50,
    ram: 256,
    disk: 512,
    nodeId: online.find(n => n.type === 'local')?.id || online[0]?.id || null,
    autoRestart: true,
    env: [{ key: 'NODE_ENV', value: 'production' }],
  };

  const draw = () => {
    container.innerHTML = `
      <div class="page-head">
        <div class="grow"><h1>Create a bot</h1><p>Pick a runtime, point us at your code, set limits. Files are prepared on the node when you deploy.</p></div>
        <div class="page-actions"><a class="btn" href="/bots" data-link>Cancel</a></div>
      </div>
      <div class="wizard-steps">
        ${step(1, 'Runtime', draft.step)}
        ${step(2, 'Source', draft.step)}
        ${step(3, 'Resources', draft.step)}
        ${step(4, 'Review', draft.step)}
      </div>
      <div class="grid side">
        <div class="card"><div class="card-body" id="wizard-body">${bodyFor(draft.step)}</div>
          <div class="card-foot">
            <button class="btn" id="wiz-back" ${draft.step === 1 ? 'disabled' : ''}>Back</button>
            <div class="grow"></div>
            ${draft.step < 4 ? `<button class="btn primary" id="wiz-next">Continue${icon('chevron')}</button>` : `<button class="btn primary" id="wiz-create">${icon('rocket')}Create bot</button>`}
          </div>
        </div>
        <div class="card">
          <div class="card-head"><h2>Summary</h2></div>
          <div class="card-body">
            <dl class="kv">
              <dt>Runtime</dt><dd>${esc(draft.runtime === 'python' ? 'Python' : 'Node.js')} ${esc(draft.runtimeVersion)}</dd>
              <dt>Name</dt><dd>${esc(draft.name || '—')}</dd>
              <dt>Source</dt><dd>${esc(draft.sourceType === 'github' ? (draft.repoUrl ? 'GitHub' : 'GitHub (no repo yet)') : 'ZIP upload')}</dd>
              <dt>Startup</dt><dd><code>${esc(draft.startupCommand || 'auto-detect')}</code></dd>
              <dt>CPU</dt><dd>${draft.cpu}%</dd>
              <dt>RAM</dt><dd>${fmtMB(draft.ram)}</dd>
              <dt>Disk</dt><dd>${fmtMB(draft.disk)}</dd>
              <dt>Node</dt><dd>${esc(online.find(n => n.id === Number(draft.nodeId))?.name || 'none selected')}</dd>
            </dl>
            <div class="divider"></div>
            <div class="tiny faint">Container isolation: ${draft.runtime === 'python' ? 'python:3.12-slim' : 'node:20-alpine'} with dropped capabilities, PID limit, memory ceiling and a persistent data volume.</div>
          </div>
        </div>
      </div>`;

    container.querySelector('#wiz-back').onclick = () => { if (draft.step > 1) { draft.step--; draw(); } };
    const next = container.querySelector('#wiz-next');
    if (next) next.onclick = () => { if (!validateStep(draft.step)) return; draft.step++; draw(); };
    const create = container.querySelector('#wiz-create');
    if (create) create.onclick = submit;
    bindStep();
  };

  function step(n, label, current) {
    return `<div class="wizard-step ${current === n ? 'active' : current > n ? 'done' : ''}"><b>${current > n ? '✓' : n}</b>${label}</div>`;
  }

  function bodyFor(stepNo) {
    if (stepNo === 1) {
      const versions = runtimes[draft.runtime].versions;
      return `
        <div class="field"><label>Bot name</label>
          <input type="text" id="bot-name" value="${esc(draft.name)}" placeholder="support-bot" maxlength="40" autocomplete="off">
          <span class="hint">3–40 characters. Letters, numbers, dashes and spaces.</span>
        </div>
        <div class="field"><label>Runtime</label>
          <div class="option-grid">
            ${option('nodejs', 'bot', 'Node.js', 'Long-running JS processes, discord.js, telegraf', draft.runtime === 'nodejs')}
            ${option('python', 'terminal', 'Python', 'discord.py, python-telegram-bot, asyncio', draft.runtime === 'python')}
          </div>
        </div>
        <div class="field"><label>Runtime version</label>
          <div class="inline">${versions.map(v => `<button class="btn ${draft.runtimeVersion === v ? 'primary' : ''}" data-version="${v}">${v}</button>`).join('')}</div>
          <span class="hint">Runs in ${esc(draft.runtime === 'python' ? 'python:' : 'node:')}${esc(draft.runtimeVersion)}-${draft.runtime === 'python' ? 'slim' : 'alpine'} inside its own container.</span>
        </div>`;
    }
    if (stepNo === 2) {
      return `
        <div class="field"><label>Source</label>
          <div class="option-grid">
            ${option('github', 'github', 'GitHub repository', 'Clone a branch, install dependencies, detect the start command', draft.sourceType === 'github')}
            ${option('zip', 'upload', 'ZIP upload', 'Upload an archive after creating the bot (chunked, no size limit)', draft.sourceType === 'zip')}
          </div>
        </div>
        ${draft.sourceType === 'github' ? `
          <div class="field"><label>Repository URL</label>
            <input type="text" id="repo-url" value="${esc(draft.repoUrl)}" placeholder="https://github.com/owner/repository">
          </div>
          <div class="form-row">
            <div class="field"><label>Branch</label><input type="text" id="branch" value="${esc(draft.branch)}" placeholder="main"></div>
            <div class="field"><label>Access token <span class="faint">(private repos, optional)</span></label>
              <input type="password" id="gh-token" value="${esc(draft.githubToken)}" placeholder="ghp_…" autocomplete="off">
            </div>
          </div>` : `<div class="notice info">${icon('info')}<div>You will upload a ZIP on the bot's <b>Deployments</b> page. The archive is extracted and streamed to the node in chunks.</div></div>`}
        <div class="field" style="margin-top:14px"><label>Startup command <span class="faint">(optional)</span></label>
          <input type="text" id="startup" value="${esc(draft.startupCommand)}" placeholder="${draft.runtime === 'python' ? 'python main.py' : 'node index.js'}">
          <span class="hint">Leave empty to auto-detect from package.json scripts.start or common entry files.</span>
        </div>`;
    }
    if (stepNo === 3) {
      return `
        <div class="field"><label>CPU limit <span class="faint">— ${draft.cpu}% of one core</span></label>
          <div class="range-row"><input type="range" id="cpu" min="10" max="400" step="10" value="${draft.cpu}"><span class="val">${draft.cpu}%</span></div>
        </div>
        <div class="field"><label>Memory limit <span class="faint">(MB)</span></label>
          <div class="range-row"><input type="range" id="ram" min="64" max="4096" step="64" value="${draft.ram}"><span class="val">${fmtMB(draft.ram)}</span></div>
        </div>
        <div class="field"><label>Disk limit <span class="faint">(MB)</span></label>
          <div class="range-row"><input type="range" id="disk" min="128" max="10240" step="128" value="${draft.disk}"><span class="val">${fmtMB(draft.disk)}</span></div>
        </div>
        <div class="field"><label>Node</label>
          <select id="node-select">${online.map(n => `<option value="${n.id}" ${Number(draft.nodeId) === n.id ? 'selected' : ''}>${esc(n.name)} — ${esc(n.type)} · ${esc(n.status)}${n.dockerReady ? '' : ' · no docker'}</option>`).join('')}</select>
          <span class="hint">The bot's files and container live on the selected node.</span>
        </div>
        <label class="check"><input type="checkbox" id="auto-restart" ${draft.autoRestart ? 'checked' : ''}><span><b style="color:var(--text-dim)">Automatic restart</b><br><span class="tiny faint">Restart the container when it exits unexpectedly (up to 5 consecutive attempts).</span></span></label>
        <div class="section-title">Environment variables</div>
        <div id="env-rows" class="stack"></div>
        <button class="btn sm" id="env-add" type="button" style="margin-top:8px">${icon('plus')}Add variable</button>`;
    }
    return `
      <p class="small muted" style="margin-bottom:14px">Everything looks good. Creating the bot provisions a workspace on the node; you can deploy immediately after.</p>
      <div class="card" style="background:var(--bg-elev)"><div class="card-body">
        <dl class="kv">
          <dt>Name</dt><dd>${esc(draft.name)}</dd>
          <dt>Runtime</dt><dd>${esc(draft.runtime)} ${esc(draft.runtimeVersion)}</dd>
          <dt>Source</dt><dd>${esc(draft.sourceType === 'github' ? draft.repoUrl || 'GitHub' : 'ZIP upload (after create)')}</dd>
          <dt>Startup</dt><dd><code>${esc(draft.startupCommand || 'auto')}</code></dd>
          <dt>Limits</dt><dd>${draft.cpu}% CPU · ${fmtMB(draft.ram)} RAM · ${fmtMB(draft.disk)} disk</dd>
          <dt>Node</dt><dd>${esc(online.find(n => n.id === Number(draft.nodeId))?.name || '—')}</dd>
          <dt>Env vars</dt><dd>${draft.env.filter(e => e.key).length} configured</dd>
        </dl>
      </div></div>
      <div class="notice info" style="margin-top:12px">${icon('info')}<div>The container starts with dropped capabilities, <code>no-new-privileges</code>, a PID limit and your memory ceiling. Bot data persists in its workspace across restarts.</div></div>`;
  }

  function option(key, ic, title, desc, selected) {
    return `<div class="option ${selected ? 'selected' : ''}" data-option="${key}">
      <div class="ico">${icon(ic)}</div><div><b>${esc(title)}</b><span>${esc(desc)}</span></div></div>`;
  }

  function bindStep() {
    const body = container.querySelector('#wizard-body');
    body.querySelectorAll('[data-option]').forEach(el => el.onclick = () => {
      const val = el.dataset.option;
      if (['nodejs', 'python'].includes(val)) {
        if (draft.runtime !== val) { draft.runtime = val; draft.runtimeVersion = runtimes[val].default; }
      } else draft.sourceType = val;
      draw();
    });
    body.querySelectorAll('[data-version]').forEach(el => el.onclick = () => { draft.runtimeVersion = el.dataset.version; draw(); });
    const name = body.querySelector('#bot-name');
    if (name) name.oninput = () => { draft.name = name.value; const dd = container.querySelectorAll('.kv dd'); if (dd[1]) dd[1].textContent = draft.name || '—'; };
    const repo = body.querySelector('#repo-url');
    if (repo) repo.oninput = () => { draft.repoUrl = repo.value.trim(); };
    const branch = body.querySelector('#branch');
    if (branch) branch.oninput = () => { draft.branch = branch.value.trim() || 'main'; };
    const token = body.querySelector('#gh-token');
    if (token) token.oninput = () => { draft.githubToken = token.value.trim(); };
    const startup = body.querySelector('#startup');
    if (startup) startup.oninput = () => { draft.startupCommand = startup.value.trim(); };
    const cpu = body.querySelector('#cpu');
    if (cpu) {
      const sync = () => {
        draft.cpu = Number(cpu.value);
        body.querySelector('#cpu').parentElement.querySelector('.val').textContent = `${draft.cpu}%`;
      };
      cpu.oninput = sync;
    }
    const ram = body.querySelector('#ram');
    if (ram) ram.oninput = () => { draft.ram = Number(ram.value); ram.parentElement.querySelector('.val').textContent = fmtMB(draft.ram); };
    const disk = body.querySelector('#disk');
    if (disk) disk.oninput = () => { draft.disk = Number(disk.value); disk.parentElement.querySelector('.val').textContent = fmtMB(draft.disk); };
    const nodeSel = body.querySelector('#node-select');
    if (nodeSel) nodeSel.onchange = () => { draft.nodeId = Number(nodeSel.value); };
    const auto = body.querySelector('#auto-restart');
    if (auto) auto.onchange = () => { draft.autoRestart = auto.checked; };
    const envHost = body.querySelector('#env-rows');
    if (envHost) {
      const renderEnv = () => {
        envHost.innerHTML = draft.env.map((row, i) => `<div class="inline" data-env="${i}" style="align-items:flex-start">
          <input type="text" value="${esc(row.key)}" placeholder="KEY" style="width:38%;font-family:var(--mono);font-size:12px" data-env-key>
          <input type="text" value="${esc(row.value)}" placeholder="value" style="flex:1;font-family:var(--mono);font-size:12px" data-env-val>
          <button class="btn ghost icon sm" data-env-del title="Remove">${icon('x')}</button>
        </div>`).join('') || '<div class="tiny faint">No variables yet.</div>';
        envHost.querySelectorAll('[data-env]').forEach(rowEl => {
          const i = Number(rowEl.dataset.env);
          rowEl.querySelector('[data-env-key]').oninput = (e) => { draft.env[i].key = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'); };
          rowEl.querySelector('[data-env-val]').oninput = (e) => { draft.env[i].value = e.target.value; };
          rowEl.querySelector('[data-env-del]').onclick = () => { draft.env.splice(i, 1); renderEnv(); };
        });
      };
      renderEnv();
      body.querySelector('#env-add').onclick = () => { draft.env.push({ key: '', value: '' }); renderEnv(); };
    }
  }

  function validateStep(stepNo) {
    if (stepNo === 1) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9 _-]{1,38}[a-zA-Z0-9]$/.test(draft.name.trim())) { toast('Choose a bot name of 3–40 characters.', 'warn'); return false; }
      return true;
    }
    if (stepNo === 2 && draft.sourceType === 'github') {
      if (draft.repoUrl && !/^https:\/\/github\.com\/[^/]+\/[^/]+/.test(draft.repoUrl) && !/^git@github\.com:/.test(draft.repoUrl)) {
        toast('Enter a GitHub repository URL like https://github.com/owner/repo', 'warn'); return false;
      }
    }
    if (stepNo === 3 && !draft.nodeId) { toast('Select a node for this bot.', 'warn'); return false; }
    return true;
  }

  async function submit() {
    const btn = container.querySelector('#wiz-create');
    btn.disabled = true; btn.textContent = 'Creating…';
    try {
      const payload = {
        name: draft.name.trim(), runtime: draft.runtime, runtimeVersion: draft.runtimeVersion,
        sourceType: draft.sourceType, repoUrl: draft.sourceType === 'github' ? draft.repoUrl : undefined,
        branch: draft.branch, githubToken: draft.githubToken || undefined,
        startupCommand: draft.startupCommand, cpu: draft.cpu, ram: draft.ram, disk: draft.disk,
        nodeId: draft.nodeId, autoRestart: draft.autoRestart,
        env: draft.env.filter(e => e.key).map(e => ({ key: e.key, value: e.value })),
      };
      const res = await api('/bots', { method: 'POST', body: payload });
      toast(`Bot "${res.bot.name}" created.`, 'success');
      ctx.navigate(`/bots/${res.bot.id}`);
      if (draft.sourceType === 'github' && draft.repoUrl) {
        try {
          await api(`/bots/${res.bot.id}/deploy`, { method: 'POST' });
          toast('Deployment started — watch it from the Deployments tab.', 'info');
        } catch (e) { toast(`Deploy could not start: ${e.message}`, 'warn'); }
      }
    } catch (e) {
      toast(e.message, 'error');
      btn.disabled = false; btn.innerHTML = `${icon('rocket')}Create bot`;
    }
  }

  draw();
}
