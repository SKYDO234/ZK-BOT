/* UI primitives: icons, formatting, toasts, modals, tables, charts. */

const ICONS = {
  dashboard: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  bot: '<rect x="4" y="8" width="16" height="12" rx="2.5"/><path d="M12 8V4M9 4h6"/><circle cx="9" cy="13" r="1"/><circle cx="15" cy="13" r="1"/><path d="M9 17h6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3M14 9l2 2"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  backup: '<path d="M21 12a9 9 0 1 1-3-6.7M21 3v6h-6"/><path d="M12 8v4l3 2"/>',
  bell: '<path d="M18 8a6 6 0 1 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.5 3-5.5 6.5-5.5s6.5 2 6.5 5.5"/><path d="M17 5.5a3.5 3.5 0 0 1 0 7M21.5 20c0-3-1.6-4.6-4-5.2"/>',
  shield: '<path d="M12 3 5 6v6c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6z"/><path d="m9 12 2 2 4-4"/>',
  server: '<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h.01M7 17.5h.01"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1"/>',
  trash: '<path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 7l1 13h10l1-13"/>',
  play: '<path d="M7 4.5v15l13-7.5z"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4M21 4v5h-5"/>',
  download: '<path d="M12 3v12M7 11l5 5 5-5M4 21h16"/>',
  upload: '<path d="M12 21V9M7 13l5-5 5 5M4 3h16"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/>',
  external: '<path d="M14 4h6v6M20 4 10 14M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  check: '<path d="m4 12.5 5 5L20 6.5"/>',
  alert: '<path d="M12 3 2 20h20z"/><path d="M12 9v5M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/>',
  github: '<path d="M9 19c-4 1.5-4-2.5-6-3m12 6v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12 12 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V22"/>',
  rocket: '<path d="M5 15s-2 1-2 5c4 0 5-2 5-2"/><path d="M9 15 5.5 11.5C9 4 15 3 20 4c1 5 0 11-7.5 14.5z"/><circle cx="15" cy="9" r="1.6"/>',
  cpu: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4"/>',
  memory: '<rect x="3" y="7" width="18" height="10" rx="2"/><path d="M7 7v10M12 7v10M17 7v10"/>',
  disk: '<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>',
  network: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 3 2.5 15 0 18M12 3c-2.5 3-2.5 15 0 18"/>',
  logout: '<path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4"/><path d="M10 17l-5-5 5-5M5 12h11"/>',
  edit: '<path d="M4 20h4l11-11a2.5 2.5 0 0 0-3.5-3.5L4 16z"/><path d="m14 6 4 4"/>',
  eye: '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="2.5"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  store: '<path d="M4 9h16v11H4z"/><path d="M4 9 6 4h12l2 5M9 20v-6h6v6"/>',
  bolt: '<path d="M13 2 4 14h6l-1 8 9-12h-6z"/>',
  lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7M3 3v6h6"/><path d="M12 8v4l3 2"/>',
  link: '<path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1"/>',
  database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/>',
  box: '<path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="m3 8 9 5 9-5M12 21v-8"/>',
};

export function icon(name, cls = '') {
  const path = ICONS[name] || ICONS.info;
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function fmtBytes(bytes, decimals = 1) {
  if (bytes === null || bytes === undefined || Number.isNaN(Number(bytes))) return '—';
  const n = Number(bytes);
  if (n === 0) return '0 B';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 ? 0 : decimals)} ${units[i]}`;
}
export function fmtMB(mb) { return mb === undefined || mb === null ? '—' : fmtBytes(Number(mb) * 1024 * 1024); }
export function fmtDate(value) {
  if (!value) return '—';
  const d = parseDbDate(value);
  if (!d) return '—';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
export function fmtTime(value) {
  const d = parseDbDate(value);
  return d ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
}
export function parseDbDate(v) {
  if (!v) return null;
  if (v instanceof Date) return v;
  let s = String(v);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) s = s.replace(' ', 'T') + 'Z';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}
export function timeAgo(value) {
  const d = parseDbDate(value);
  if (!d) return 'never';
  const diff = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diff < 0) return 'just now';
  if (diff < 45) return 'just now';
  if (diff < 90) return '1 min ago';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 7200) return '1 hour ago';
  if (diff < 86400) return `${Math.floor(diff / 3600)} hours ago`;
  if (diff < 172800) return 'yesterday';
  if (diff < 2592000) return `${Math.floor(diff / 86400)} days ago`;
  return fmtDate(value);
}
export function fmtDuration(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

export function statusBadge(status, label) {
  const s = String(status || 'unknown').toLowerCase();
  return `<span class="status ${esc(s)}"><i class="dot ${esc(s)}"></i>${esc(label || s)}</span>`;
}

export function meter(used, total, label) {
  const pct = total > 0 ? Math.min(100, (Number(used) / Number(total)) * 100) : 0;
  const cls = pct > 90 ? 'crit' : pct > 75 ? 'warn' : '';
  return `<div>
    <div class="meter-row"><span>${esc(label)}</span><b>${Math.round(pct)}%</b></div>
    <div class="meter"><i class="${cls}" style="width:${pct}%"></i></div>
  </div>`;
}

export function empty(iconName, title, text, action = '') {
  return `<div class="empty">
    <div class="icon">${icon(iconName)}</div>
    <b>${esc(title)}</b>
    <p>${esc(text)}</p>
    ${action}
  </div>`;
}

export function skeletonTable(rows = 5, cols = 4) {
  let html = '<div class="card"><div class="card-body">';
  for (let r = 0; r < rows; r++) {
    html += '<div class="skeleton skel-line" style="height:14px;width:' + (55 + Math.random() * 40) + '%"></div>';
  }
  return html + '</div></div>';
}

export function skeletonStats(n = 4) {
  let html = '<div class="grid cols-4">';
  for (let i = 0; i < n; i++) html += `<div class="card"><div class="card-body"><div class="skeleton skel-line" style="width:40%"></div><div class="skeleton skel-line" style="height:22px;width:55%"></div><div class="skeleton skel-line" style="width:30%"></div></div></div>`;
  return html + '</div>';
}

/* --------------------------------------------------------------- toasts */
export function toast(message, type = 'info', title = '') {
  const host = document.getElementById('toasts');
  if (!host) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `${icon(type === 'success' ? 'check' : type === 'error' ? 'alert' : type === 'warn' ? 'alert' : 'info')}
    <div><b>${esc(title || (type === 'success' ? 'Done' : type === 'error' ? 'Something went wrong' : type === 'warn' ? 'Heads up' : 'Notice'))}</b><div class="msg">${esc(message)}</div></div>`;
  host.appendChild(el);
  const remove = () => { el.style.opacity = '0'; el.style.transition = 'opacity .2s'; setTimeout(() => el.remove(), 220); };
  const timer = setTimeout(remove, type === 'error' ? 7000 : 4200);
  el.addEventListener('click', () => { clearTimeout(timer); remove(); });
}

/* --------------------------------------------------------------- modals */
let openModals = 0;
export function modal({ title, body, footer = '', wide = false, onMount, onClose, dismissable = true }) {
  const root = document.getElementById('modal-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `<div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-head"><h2>${esc(title)}</h2>${dismissable ? `<button class="btn ghost icon sm x" aria-label="Close">${icon('x')}</button>` : ''}</div>
      <div class="modal-body">${body}</div>
      ${footer ? `<div class="modal-foot">${footer}</div>` : ''}
    </div>`;
  document.body.style.overflow = 'hidden';
  root.appendChild(backdrop);
  openModals++;
  const close = () => {
    if (!backdrop.parentNode) return;
    backdrop.remove();
    openModals = Math.max(0, openModals - 1);
    if (openModals === 0) document.body.style.overflow = '';
    onClose && onClose();
  };
  const closeBtn = backdrop.querySelector('.x');
  if (closeBtn) closeBtn.onclick = close;
  if (dismissable) backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(); });
  const onKey = (e) => { if (e.key === 'Escape' && dismissable) { close(); document.removeEventListener('keydown', onKey); } };
  document.addEventListener('keydown', onKey);
  if (onMount) onMount(backdrop.querySelector('.modal'), close);
  const first = backdrop.querySelector('input, textarea, select');
  if (first) setTimeout(() => first.focus(), 40);
  return { close, el: backdrop.querySelector('.modal') };
}

export function confirmDialog({ title = 'Are you sure?', message = '', confirmLabel = 'Confirm', danger = false, requireText = null }) {
  return new Promise((resolve) => {
    const ref = modal({
      title,
      body: `<p class="dim" style="font-size:13px;line-height:1.6">${esc(message)}</p>
        ${requireText ? `<div class="field" style="margin-top:14px"><label>Type <code>${esc(requireText)}</code> to confirm</label><input type="text" id="confirm-text" autocomplete="off"></div>` : ''}`,
      footer: `<button class="btn" data-close>Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" id="confirm-ok">${esc(confirmLabel)}</button>`,
      onMount(el, close) {
        el.querySelector('[data-close]').onclick = () => { close(); resolve(false); };
        el.querySelector('#confirm-ok').onclick = () => {
          if (requireText) {
            const val = el.querySelector('#confirm-text').value.trim();
            if (val !== requireText) { toast(`Type "${requireText}" exactly to confirm.`, 'warn'); return; }
          }
          close(); resolve(true);
        };
      },
      onClose: () => resolve(false),
    });
  });
}

export function copyText(text, message = 'Copied to clipboard') {
  const done = () => toast(message, 'success', 'Copied');
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallback());
  } else fallback();
  function fallback() {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (_) { toast('Copy failed — select the text manually.', 'error'); }
    ta.remove();
  }
}

/* ---------------------------------------------------------------- table */
export function table({ columns, rows, emptyHtml = '', onRow, rowClass }) {
  if (!rows || rows.length === 0) return emptyHtml || empty('file', 'Nothing here yet', 'No records to display.');
  const head = columns.map(c => `<th class="${c.align === 'right' ? 'num' : ''}">${esc(c.label)}</th>`).join('');
  const body = rows.map((row, i) => {
    const cells = columns.map(c => {
      const val = c.render ? c.render(row, i) : esc(row[c.key] ?? '—');
      return `<td class="${c.align === 'right' ? 'num' : ''} ${c.className || ''}">${val}</td>`;
    }).join('');
    return `<tr data-i="${i}" class="${onRow ? 'rowlink' : ''} ${rowClass ? rowClass(row) : ''}">${cells}</tr>`;
  }).join('');
  const html = `<div class="table-wrap"><table class="tbl"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
  return html;
}

export function bindTable(container, { rows, onRow }) {
  if (!onRow) return;
  container.querySelectorAll('tbody tr').forEach(tr => {
    tr.addEventListener('click', (e) => {
      if (e.target.closest('button, a, input, select')) return;
      const row = rows[Number(tr.dataset.i)];
      if (row) onRow(row);
    });
  });
}

/* ---------------------------------------------------------------- chart */
export function lineChart(points, { height = 148, color = 'accent', valueKey = 'value', label = '' } = {}) {
  const width = 640;
  if (!points || points.length < 2) {
    return `<div class="empty" style="padding:26px 10px"><b>No data yet</b><p>${esc(label || 'Metrics appear after the bot has been running for a minute.')}</p></div>`;
  }
  const values = points.map(p => Number(p[valueKey]) || 0);
  const max = Math.max(...values, 1);
  const min = 0;
  const pad = 4;
  const x = (i) => pad + (i / (points.length - 1)) * (width - pad * 2);
  const y = (v) => height - pad - ((v - min) / (max - min || 1)) * (height - pad * 2);
  const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(Number(p[valueKey]) || 0).toFixed(1)}`).join(' ');
  const area = `${line} L${x(points.length - 1).toFixed(1)},${height - pad} L${x(0).toFixed(1)},${height - pad} Z`;
  const cls = color === 'green' ? 'green' : '';
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="${esc(label)} chart">
    <line class="grid-line" x1="0" y1="${height - pad}" x2="${width}" y2="${height - pad}"/>
    <line class="grid-line" x1="0" y1="${height / 2}" x2="${width}" y2="${height / 2}" stroke-dasharray="3 5" opacity=".5"/>
    <path class="area ${cls}" d="${area}"></path>
    <path class="line ${cls}" d="${line}"></path>
  </svg>`;
}
