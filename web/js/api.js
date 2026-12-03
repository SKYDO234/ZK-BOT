/* API client, session storage and realtime channel. */

const TOKEN_KEY = 'zk.token';
const USER_KEY = 'zk.user';

export const state = {
  user: null,
  token: null,
  config: null,
  socket: null,
  socketReady: false,
};

export function loadSession() {
  state.token = localStorage.getItem(TOKEN_KEY) || null;
  try { state.user = JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch (_) { state.user = null; }
  return Boolean(state.token);
}

export function setSession(token, user) {
  state.token = token;
  state.user = user;
  if (token) localStorage.setItem(TOKEN_KEY, token); else localStorage.removeItem(TOKEN_KEY);
  if (user) localStorage.setItem(USER_KEY, JSON.stringify(user)); else localStorage.removeItem(USER_KEY);
}

export function logout() {
  api('/auth/logout', { method: 'POST' }).catch(() => {});
  if (state.socket) { try { state.socket.close(); } catch (_) {} }
  setSession(null, null);
  location.href = '/login';
}

export class ApiError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body; }
}

export async function api(path, { method = 'GET', body, headers = {}, raw = false, signal } = {}) {
  const opts = { method, headers: { ...headers }, signal };
  if (state.token) opts.headers.Authorization = `Bearer ${state.token}`;
  if (body !== undefined && !raw) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  } else if (raw && body !== undefined) {
    opts.body = body;
  }
  let res;
  try {
    res = await fetch(`/api${path}`, opts);
  } catch (e) {
    throw new ApiError('Network error — the panel could not be reached.', 0);
  }
  if (res.status === 401 && !path.startsWith('/auth/login')) {
    setSession(null, null);
    if (!location.pathname.startsWith('/login')) location.href = '/login';
    throw new ApiError('Your session expired. Please sign in again.', 401);
  }
  if (res.status === 204) return null;
  const type = res.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await res.json().catch(() => ({})) : await res.text();
  if (!res.ok) {
    const message = (data && data.error) || (typeof data === 'string' && data.slice(0, 200)) || `Request failed (${res.status})`;
    if (data && data.code === 'MUST_CHANGE_PASSWORD') emitLocal('must-change-password', {});
    throw new ApiError(message, res.status, data);
  }
  return data;
}

/* Chunked upload: sends 4 MB slices so large files never hit body limits. */
export async function uploadFileChunked(botId, path, file, onProgress) {
  const CHUNK = 4 * 1024 * 1024;
  const uploadId = Math.random().toString(36).slice(2, 10);
  let offset = 0;
  while (offset < file.size || (file.size === 0 && offset === 0)) {
    const slice = file.slice(offset, offset + CHUNK);
    const final = offset + slice.size >= file.size;
    await api(`/bots/${botId}/files/upload?path=${encodeURIComponent(path)}&offset=${offset}&final=${final ? 1 : 0}&uploadId=${uploadId}`, {
      method: 'POST', raw: true, body: slice,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    offset += slice.size;
    if (onProgress) onProgress(Math.min(100, Math.round((offset / file.size) * 100)));
    if (file.size === 0) break;
  }
}

export async function downloadFile(botId, path) {
  const res = await fetch(`/api/bots/${botId}/files/download?path=${encodeURIComponent(path)}`, {
    headers: { Authorization: `Bearer ${state.token}` },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(body.error || 'Download failed', res.status);
  }
  return res.blob();
}

/* ------------------------------------------------------------------ realtime */
const listeners = new Map();
export function on(type, fn) {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type).add(fn);
  return () => { const set = listeners.get(type); if (set) set.delete(fn); };
}
export function emitLocal(type, data) {
  const set = listeners.get(type);
  if (set) for (const fn of set) { try { fn(data); } catch (e) { console.warn(e); } }
  const all = listeners.get('*');
  if (all) for (const fn of all) { try { fn({ type, data }); } catch (_) {} }
}

let retry = 0;
export function connectRealtime() {
  if (!state.token || (state.socket && state.socket.readyState <= 1)) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/ws?token=${encodeURIComponent(state.token)}`;
  const ws = new WebSocket(url);
  state.socket = ws;
  ws.onopen = () => { retry = 0; state.socketReady = true; emitLocal('socket:status', { connected: true }); };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (_) { return; }
    emitLocal(msg.type, msg.data);
    emitLocal('*', { type: msg.type, data: msg.data });
  };
  ws.onclose = () => {
    state.socketReady = false;
    emitLocal('socket:status', { connected: false });
    retry += 1;
    if (state.token) setTimeout(connectRealtime, Math.min(15000, 800 * 2 ** Math.min(retry, 4)));
  };
  ws.onerror = () => { try { ws.close(); } catch (_) {} };
}

export function consoleSocket(botId, handlers) {
  let ws = null;
  let closed = false;
  let attempt = 0;
  let retryTimer = null;
  const connect = () => {
    if (closed) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/ws/console?botId=${botId}&token=${encodeURIComponent(state.token)}`);
    ws.onopen = () => { attempt = 0; handlers.onOpen && handlers.onOpen(); };
    ws.onmessage = (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch (_) { return; }
      handlers.onMessage && handlers.onMessage(msg);
    };
    ws.onclose = (ev) => {
      handlers.onClose && handlers.onClose(ev);
      if (closed) return;
      attempt += 1;
      retryTimer = setTimeout(connect, Math.min(15000, 1000 * 2 ** Math.min(attempt, 4)));
    };
    ws.onerror = () => { try { ws.close(); } catch (_) {} };
  };
  connect();
  return {
    send(obj) { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch (_) {} },
    close() { closed = true; clearTimeout(retryTimer); try { ws && ws.close(); } catch (_) {} },
  };
}
