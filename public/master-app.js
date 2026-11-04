'use strict';
// ─── State ───────────────────────────────────────────────────────────────────
const S = {
  role: null,         // 'user'|'admin'|'superadmin'
  userId: null,
  userName: null,
  view: null,
  users: [],          // cached user list
  tableMode: 'smart', // 'smart'|'full'
  mySitesMode: 'normal', // 'normal'|'maintenance' — My Sites user view
  mySitesFilter: '',   // ''|'completed'|...|'hidden' — preserved across hide/restore
};
try { S.tableMode = localStorage.getItem('officeos_table_mode') || 'smart'; } catch { }
try { S.mySitesMode = localStorage.getItem('officeos_mysites_mode') || 'normal'; } catch { }

// ─── DOM ──────────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const landing = $('landing-screen');
const appShell = $('app-shell');
const mainEl = $('main-content');
const pageTitleEl = $('page-title');
const pageSubtitleEl = $('page-subtitle');
const sidebarNavEl = $('sidebar-nav');

// ─── API ──────────────────────────────────────────────────────────────────────
async function api(url, opts = {}) {
  const r = await fetch(url, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'x-officeos-role': S.role || '',
      'x-officeos-user': S.userName || '',
      'x-officeos-user-id': S.userId || '',
      ...(opts.headers || {}),
    },
    ...opts,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    // Prefer the server's human `message` over its machine `error` code. The
    // backend goes to the trouble of writing a real explanation — "Cannot assign
    // to unknown or inactive user(s): Tarikul. Choose an active user." — and
    // this was discarding it in favour of the bare code, so the toast read
    // "INACTIVE_ASSIGNEE" and the reason never reached the person who needed it.
    // The code is still available on e.code for programmatic checks.
    const e = new Error(data.message || data.error || `HTTP ${r.status}`);
    e.code = data.error || `HTTP_${r.status}`;
    // On optimistic-lock rejection (409) the server includes the CURRENT record
    // so the caller can re-render instead of clobbering a concurrent edit.
    if (r.status === 409 && data.current) { e.current = data.current; if (!data.error) e.code = 'STALE_VERSION'; }
    throw e;
  }
  return data;
}

// ─── Session-scoped GET cache ─────────────────────────────────────────────────
// Stable read-only data (users list, months, db-status) does not change while
// the user is on the page. Caching it for the session lifetime eliminates the
// most expensive repeated round-trips on every navigate().
//
// TTL: 60 s for volatile data (db-status, months), 5 min for static lists (users).
// Cache is stored in memory (not sessionStorage) so it is never stale across
// hard-reloads. Call invalidateCache(url) after any write that changes the data.
//
// WHAT IS IN THIS LIST MATTERS. Every entry here is Google-backed or effectively
// static, because those are the reads that used to make navigation wait on the
// Sheets API. Local-state endpoints (/sites, /tasks, /daily-review) are
// deliberately absent: they are a few milliseconds off the JSON DB and they
// change under the user's cursor, so caching them would buy nothing and show
// stale rows right after an edit.
const _getCache = new Map(); // url -> { data, expiresAt, at }
function _cacheGet(url) {
  const entry = _getCache.get(url);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) { _getCache.delete(url); return null; }
  return entry.data;
}
/**
 * Last known value for a url even after its fresh TTL, as long as it is inside
 * `maxAgeMs` — the client half of stale-while-revalidate. A view switch after the
 * TTL answers instantly with the previous payload while a fresh copy is fetched
 * in the background for the NEXT switch.
 */
function _cachePeek(url, maxAgeMs) {
  const entry = _getCache.get(url);
  if (!entry) return null;
  if (Date.now() - entry.at > maxAgeMs) { _getCache.delete(url); return null; }
  return entry.data;
}
function _cacheSet(url, data, ttlMs) {
  _getCache.set(url, { data, expiresAt: Date.now() + ttlMs, at: Date.now() });
}
function invalidateCache(urlPrefix) {
  for (const k of _getCache.keys()) {
    if (k.startsWith(urlPrefix)) _getCache.delete(k);
  }
}

// URLs whose responses are safe to cache (prefix match, first match wins).
// Anything not in this list is always fetched fresh.
const _CACHEABLE = [
  // Google-backed reads first — the slow ones, and the reason this list exists.
  { prefix: '/api/master/sheet-credentials?progress=1', ttl: 60_000 },
  { prefix: '/api/master/dev-projects',   ttl: 60_000 },
  { prefix: '/api/master/sheet-schema',   ttl: 5 * 60_000 },
  // Effectively static lists.
  { prefix: '/api/master/users',      ttl: 5 * 60_000 },
  { prefix: '/api/master/properties', ttl: 5 * 60_000 },
  { prefix: '/api/master/notices',    ttl: 2 * 60_000 },
  { prefix: '/api/master/db-status',  ttl: 60_000 },
  { prefix: '/api/master/months',     ttl: 60_000 },
];

function _cacheTtl(url) {
  const entry = _CACHEABLE.find(e => url.startsWith(e.prefix));
  return entry ? entry.ttl : 0;
}

// In-flight deduplication: if two parts of the page call GET(url) at the same
// time before the first resolves, only one fetch goes to the network.
const _inflight = new Map(); // url -> Promise
// When a cached value was last refreshed in the background, so a hit does not
// re-trigger a revalidation on every single call.
const _revalidatedAt = new Map(); // url -> timestamp

/** Kick off a background refresh of a cached url (deduped, at most one per half-TTL). */
function _revalidate(url, ttl) {
  if (_inflight.has(url)) return;
  const last = _revalidatedAt.get(url) || 0;
  if (Date.now() - last < Math.max(5000, ttl / 2)) return;
  _revalidatedAt.set(url, Date.now());
  const p = api(url).then(data => {
    _cacheSet(url, data, ttl);
    _inflight.delete(url);
    return data;
  }).catch(() => {
    _revalidatedAt.delete(url);
    _inflight.delete(url);
  });
  _inflight.set(url, p);
}

async function GET(url) {
  const ttl = _cacheTtl(url);
  if (ttl > 0) {
    const cached = _cacheGet(url);
    if (cached !== null) {
      _revalidate(url, ttl);           // fresh enough to return, refresh for later
      return cached;
    }
    // Past the fresh TTL but still recognisable: answer now, refresh behind it.
    const stale = _cachePeek(url, ttl * 5);
    if (stale !== null) {
      _revalidate(url, ttl);
      return stale;
    }
    // Deduplicate concurrent identical requests
    if (_inflight.has(url)) return _inflight.get(url);
    const p = api(url).then(data => {
      _cacheSet(url, data, ttl);
      _inflight.delete(url);
      return data;
    }).catch(err => {
      _inflight.delete(url);
      throw err;
    });
    _inflight.set(url, p);
    return p;
  }
  return api(url);
}
const POST = (url, body) => api(url, { method: 'POST', body: JSON.stringify(body) });
const PUT = (url, body) => api(url, { method: 'PUT', body: JSON.stringify(body) });
const DELETE = url => api(url, { method: 'DELETE' });
// Warm the session cache for the most common boot requests in one parallel burst.
// Called immediately so that by the time initLanding runs, data is often ready.
async function prefetchBootData() {
  // Fire the boot burst in parallel; results land in _getCache so GET() hits
  // cache. Notices ride along so the pinned banner can paint with the shell.
  await Promise.allSettled([
    GET('/api/master/db-status'),
    GET('/api/master/users'),
    GET('/api/master/months'),
    GET('/api/master/notices'),
  ]);
}
prefetchBootData();

// ─── HTML escape ──────────────────────────────────────────────────────────────
const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ─── Toast ────────────────────────────────────────────────────────────────────
function toast(msg, type = 'info', duration = 3500) {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('toast-container').appendChild(el);
  setTimeout(() => el.remove(), duration);
}

// Render a "Google Sheet write failed" detail string from the server's sheetSync
// result, so the toast can name exactly which sheet/tab rejected the write.
function sheetSyncFailureText(failed) {
  return (failed || [])
    .map(s => `${s.target}${s.error ? ` — ${s.error}` : ''}`)
    .join('; ')
    .slice(0, 300);
}

// ─── Modal ────────────────────────────────────────────────────────────────────
function openModal(title, bodyHtml, buttons = []) {
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = bodyHtml;
  const footer = $('modal-footer');
  footer.innerHTML = '';
  buttons.forEach(({ label, cls = 'btn btn-primary', id, onClick }) => {
    const btn = document.createElement('button');
    btn.className = cls; btn.textContent = label;
    if (id) btn.id = id;
    if (onClick) btn.addEventListener('click', onClick);
    footer.appendChild(btn);
  });
  $('modal-overlay').classList.remove('hidden');
}
function closeModal() { $('modal-overlay').classList.add('hidden'); }
$('modal-close').addEventListener('click', closeModal);
$('modal-overlay').addEventListener('click', e => { if (e.target === $('modal-overlay')) closeModal(); });

// ─── Page header ─────────────────────────────────────────────────────────────
function setPage(title, subtitle = '') {
  pageTitleEl.textContent = title;
  pageSubtitleEl.textContent = subtitle;
}

// ─── Bespoke Vector SVG Icon System (No cheap OS emojis) ─────────────────────
function getSvg(name, size = 14, extraClass = '') {
  const cls = extraClass ? `class="${extraClass}"` : '';
  const s = size;
  switch (name) {
    case 'wifi':
    case 'network':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>`;
    case 'edit':
    case 'pencil':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`;
    case 'trash':
    case 'delete':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>`;
    case 'zap':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>`;
    case 'columns':
    case 'table':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/><path d="M9 3v18"/></svg>`;
    case 'check':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
    case 'x':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
    case 'eye':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`;
    case 'eyeOff':
    case 'eye-off':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`;
    case 'plus':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`;
    case 'refresh':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>`;
    case 'external':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`;
    case 'download':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
    case 'pin':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.89A2 2 0 0 1 15 10.77V6a3 3 0 0 0-6 0v4.77a2 2 0 0 1-1.11 1.79l-1.78.89A2 2 0 0 0 5 15.24z"/></svg>`;
    case 'pinOff':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="2" x2="22" y2="22"/><line x1="12" y1="17" x2="12" y2="22"/><path d="M9 9v1.77a2 2 0 0 1-1.11 1.79l-1.78.89A2 2 0 0 0 5 15.24V17h12"/><path d="M15 9.34V6a3 3 0 0 0-5.94-.6"/></svg>`;
    case 'bell':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>`;
    case 'settings':
    case 'cog':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`;
    case 'shield':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`;
    case 'database':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>`;
    case 'layers':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>`;
    case 'bar-chart':
    case 'chart':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/><line x1="2" y1="20" x2="22" y2="20"/></svg>`;
    case 'link':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;
    case 'copy':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
    case 'sort':
      return `<svg ${cls} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5h10M11 9h7M11 13h4"/><path d="m3 17 3 3 3-3"/><path d="M6 20V4"/></svg>`;
    default:
      return '';
  }
}

// ─── Badges ───────────────────────────────────────────────────────────────────
function uptimeDot(status) {
  const st = (status || 'unknown').toLowerCase();
  const label = st === 'online' ? 'Online' : (st === 'offline' ? 'Offline' : 'Unknown');
  return `<span class="linear-uptime-pill ${st}">
    <span class="uptime-net-icon ${st}">${getSvg('network', 12)}</span>
    <span>${label}</span>
  </span>`;
}
function statusBadge(s) {
  const map = {
    completed: 'success', in_progress: 'info', todo: 'warning', pending: 'dim',
    sent: 'success', 'no': 'danger',
  };
  const cls = map[s?.toLowerCase()] || 'dim';
  return `<span class="badge badge-${cls}">${esc(s || '—')}</span>`;
}
function domainBadge(days) {
  if (days === null || days === undefined) return '<span class="badge badge-dim">Unknown</span>';
  if (days <= 0) return `<span class="badge badge-danger">Expired</span>`;
  if (days <= 30) return `<span class="badge badge-danger">${days}d left</span>`;
  if (days <= 90) return `<span class="badge badge-warning">${days}d left</span>`;
  return `<span class="badge badge-success">${days}d left</span>`;
}
function priorityBadge(p) {
  const map = { high: 'danger', medium: 'warning', low: 'dim' };
  return `<span class="badge badge-${map[p?.toLowerCase()] || 'dim'}">${esc(p || '—')}</span>`;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function userOptions(selectedId = '') {
  // Locked list, same rule as the assignee grids below (assigneeInputAttrs):
  // an inactive user who is NOT the current selection must not be offered,
  // because the server rejects the whole save with INACTIVE_ASSIGNEE. The
  // current selection is kept even when inactive, so saving never silently
  // rewrites an existing value to blank.
  return S.users.map(u => {
    const inactive = !isActiveUser(u);
    const locked = inactive && u.id !== selectedId;
    return `<option value="${u.id}" ${u.id === selectedId ? 'selected' : ''}${locked ? ' disabled' : ''}>${esc(u.name)}${inactive ? ' (deactivated)' : ''}</option>`;
  }).join('');
}

// ─── Deactivated users in assignee pickers ────────────────────────────────────
// The backend refuses a new assignment for a deactivated account
// (assertActiveAssignees -> 400 INACTIVE_ASSIGNEE, server.js:149) and it refuses
// the WHOLE request, so a single inactive name in the list blocks every other
// assignee in the same save too. These pickers must not offer what the server
// will reject.
//
// But they must NOT simply drop inactive users from the markup. Every one of
// these grids submits the COMPLETE set of checked boxes as the new assignee
// list, so omitting an inactive user who is currently assigned would silently
// REMOVE them the next time somebody saves an unrelated field (company, A/C
// manager) on that same site. The rule, in one place:
//
//   active, any                     -> ordinary checkbox
//   inactive, NOT currently assigned -> DISABLED. Cannot be added; the server
//                                      would reject the entire save.
//   inactive, already assigned       -> left ENABLED and checked, labelled
//                                      "(deactivated)". They are already assigned
//                                      so they belong in the submission either
//                                      way, and staying enabled is what allows
//                                      somebody to deliberately unassign them.
//                                      A disabled box could be neither kept nor
//                                      removed, which is strictly worse.
function isActiveUser(u) { return !!u && u.active !== false; }

/**
 * Decision for one checkbox in a site-assignee grid.
 * @returns {{checked: boolean, locked: boolean, suffix: string}}
 */
function assigneeCheckState(u, isAssigned) {
  if (isActiveUser(u)) return { checked: !!isAssigned, locked: false, suffix: '' };
  return { checked: !!isAssigned, locked: !isAssigned, suffix: ' (deactivated)' };
}

/**
 * The same decision rendered as HTML attribute fragments, so the four grids
 * cannot drift apart on which of them forgot the rule.
 * @returns {{checked: string, disabled: string, title: string, suffix: string}}
 */
function assigneeInputAttrs(u, isAssigned) {
  const st = assigneeCheckState(u, isAssigned);
  return {
    checked: st.checked ? ' checked' : '',
    disabled: st.locked ? ' disabled' : '',
    // esc() escapes " so the name cannot break out of the attribute.
    title: st.locked ? ` title="${esc(u.name)} is deactivated — cannot be newly assigned"` : '',
    suffix: st.suffix,
  };
}
function shortUrl(url, max = 38) {
  const s = (url || '').replace(/^https?:\/\//, '').replace(/^www\./, '');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/**
 * Sheet URL cells are hand-entered. Some start with https://, many are bare
 * domains ("example.com"). The table should make every one of them clickable
 * without guessing at arbitrary text, so only turn values that really look like
 * a hostname into a URL.
 */
function normalizeWebsiteUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^\/\//.test(raw)) return `https:${raw}`;
  if (/^(?:www\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?:[/:?#][^\s]*)?$/i.test(raw)) {
    return `https://${raw}`;
  }
  return '';
}

/** "Updated & Backup" is the sheet's finished marker for a month column. */
function isCompletedSheetValue(value) {
  const s = String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return /^(updated\s*(?:&|and)\s*back(?:up(?:ped)?|ed\s*up)|completed?|done|finished)$/.test(s);
}

// ─── Vector Nav Icons ────────────────────────────────────────────────────────
function getNavSvg(key) {
  const map = {
    'overview': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/></svg>`,
    'all-users': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
    'sites': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>`,
    'my-sites': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>`,
    'tasks': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 11 3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>`,
    'my-tasks': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 11 3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>`,
    'domain-expiry': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="4" rx="2" ry="2"/><line x1="16" x2="16" y1="2" y2="6"/><line x1="8" x2="8" y1="2" y2="6"/><line x1="3" x2="21" y1="10" y2="10"/></svg>`,
    'uptime': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>`,
    'properties': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="16" height="20" x="4" y="2" rx="2" ry="2"/><path d="M9 22v-4h6v4"/><path d="M8 6h.01"/><path d="M16 6h.01"/><path d="M12 6h.01"/><path d="M12 10h.01"/><path d="M12 14h.01"/><path d="M16 10h.01"/><path d="M16 14h.01"/><path d="M8 10h.01"/><path d="M8 14h.01"/></svg>`,
    'dev-projects': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`,
    'user-mgmt': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
    'send-emails': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>`,
    'sync': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M2.5 22v-6h6"/><path d="M22 11.5A10 10 0 0 0 3.2 7.2M2 12.5a10 10 0 0 0 18.8 4.2"/></svg>`,
    'sheet-manager': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>`,
    'ai-settings': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v3"/><path d="M12 18v3"/><path d="M3 12h3"/><path d="M18 12h3"/><circle cx="12" cy="12" r="4"/><path d="M5.6 5.6l2.1 2.1"/><path d="M16.3 16.3l2.1 2.1"/><path d="M18.4 5.6l-2.1 2.1"/><path d="M7.7 16.3l-2.1 2.1"/></svg>`,
    'mailer-settings': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
    'audit-log': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>`,
    'custom-sheet': `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/><path d="M9 3v18"/></svg>`,
  };
  return map[key] || `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/></svg>`;
}

// ─── Categorized Sidebar Navigation ───────────────────────────────────────────
const NAV_SECTIONS = {
  user: [
    {
      title: 'My Workspace',
      items: [
        { id: 'my-sites', icon: 'my-sites', label: 'My Sites' },
        { id: 'my-tasks', icon: 'my-tasks', label: 'My Tasks' },
        { id: 'dev-projects', icon: 'dev-projects', label: 'Dev Tracker' },
      ],
    },
  ],
  admin: [
    {
      title: 'Workspace',
      items: [
        { id: 'overview', icon: 'overview', label: 'Overview' },
        { id: 'my-tasks', icon: 'my-tasks', label: 'My Tasks' },
        { id: 'dev-projects', icon: 'dev-projects', label: 'Dev Tracker & Sitemaps', badge: 'Live' },
        { id: 'all-users', icon: 'all-users', label: 'Team Progress' },
      ],
    },
    {
      title: 'Operations',
      items: [
        { id: 'sites', icon: 'sites', label: 'All Sites' },
        { id: 'tasks', icon: 'tasks', label: 'Daily Tasks' },
        { id: 'domain-expiry', icon: 'domain-expiry', label: 'Domain Expiry' },
        { id: 'uptime', icon: 'uptime', label: 'Uptime Monitor' },
      ],
    },
    {
      title: 'Team & Comms',
      items: [
        { id: 'user-mgmt', icon: 'user-mgmt', label: 'Team Members' },
        { id: 'send-emails', icon: 'send-emails', label: 'Email Reports' },
        { id: 'audit-log', icon: 'audit-log', label: 'Change History' },
      ],
    },
  ],
  superadmin: [
    {
      title: 'Workspace',
      items: [
        { id: 'overview', icon: 'overview', label: 'Overview' },
        { id: 'my-tasks', icon: 'my-tasks', label: 'My Tasks' },
        { id: 'dev-projects', icon: 'dev-projects', label: 'Dev Tracker & Sitemaps', badge: 'Live' },
        { id: 'all-users', icon: 'all-users', label: 'Team Progress' },
      ],
    },
    {
      title: 'Operations',
      items: [
        { id: 'sites', icon: 'sites', label: 'All Sites' },
        { id: 'tasks', icon: 'tasks', label: 'Daily Tasks' },
        { id: 'domain-expiry', icon: 'domain-expiry', label: 'Domain Expiry' },
        { id: 'uptime', icon: 'uptime', label: 'Uptime Monitor' },
        { id: 'properties', icon: 'properties', label: 'Property Registry' },
      ],
    },
    {
      title: 'Administration',
      items: [
        { id: 'user-mgmt', icon: 'user-mgmt', label: 'User Management' },
        { id: 'send-emails', icon: 'send-emails', label: 'Email Reports' },
        { id: 'mailer-settings', icon: 'mailer-settings', label: 'Mailer Settings', badge: 'Super' },
        { id: 'audit-log', icon: 'audit-log', label: 'Change History' },
        { id: 'sync', icon: 'sync', label: 'Sheets Sync' },
        { id: 'sheet-manager', icon: 'sheet-manager', label: 'Sheet Manager', badge: 'Super' },
        { id: 'ai-settings', icon: 'ai-settings', label: 'AI Settings', badge: 'Super' },
      ],
    },
  ],
};

function buildNav(role) {
  const sections = NAV_SECTIONS[role] || [];
  sidebarNavEl.innerHTML = sections.map(sec => `
    <div class="nav-section">
      <div class="nav-section-title">${esc(sec.title)}</div>
      <div class="nav-section-items">
        ${sec.items.map(n => `
          <div class="nav-item" data-view="${n.id}" id="nav-${n.id}" title="${esc(n.label)}">
            <span class="nav-icon">${getNavSvg(n.icon)}</span>
            <span class="nav-label">${esc(n.label)}</span>
            ${n.badge ? `<span class="nav-pill-badge">${esc(n.badge)}</span>` : ''}
          </div>
        `).join('')}
      </div>
    </div>`).join('');

  sidebarNavEl.querySelectorAll('.nav-item').forEach(el => {
    el.addEventListener('click', () => navigate(el.dataset.view));
  });

  // Append dynamic temporary assigned sites section
  buildAssignedSitesNav();

  // Append dynamic custom sheet tabs after static nav
  buildCustomSheetNav();

  // Re-apply the proactive-uptime badge — the nav is rebuilt on login and role
  // change, so the down-count badge has to be repainted with it.
  applyUptimeNavBadge();

  // Same for the personal "due today" count on My Tasks.
  applyAssignmentNavBadge();
}

function getAssignedCoveringUsers() {
  const currentId = (S.authUser && S.authUser.id) || S.userId;
  const currentName = ((S.authUser && S.authUser.name) || S.userName || '').toLowerCase();
  const currentGoogleEmail = ((S.authUser && (S.authUser.googleEmail || S.authUser.email)) || '').toLowerCase();
  if (!currentId && !currentName && !currentGoogleEmail) return [];

  const allUsers = S.users || [];
  const assigned = [];

  for (const u of allUsers) {
    if (u.id === currentId || (u.name && u.name.toLowerCase() === currentName)) continue;
    // Check if u is assigned to current user
    const assignedTo = Array.isArray(u.tempAssignedTo) ? u.tempAssignedTo : [];
    const isAssigned = assignedTo.some(a =>
      (a.userId && a.userId === currentId) ||
      (a.userName && a.userName.toLowerCase() === currentName) ||
      (currentGoogleEmail && a.userEmail && a.userEmail.toLowerCase() === currentGoogleEmail)
    );
    if (isAssigned && !assigned.some(x => x.id === u.id)) {
      assigned.push(u);
    }
  }

  // Also check if current user profile has tempCoveringUsers recorded
  const selfUser = allUsers.find(u =>
    u.id === currentId ||
    (u.name && u.name.toLowerCase() === currentName) ||
    (currentGoogleEmail && (u.googleEmail || u.email || '').toLowerCase() === currentGoogleEmail)
  );
  if (selfUser && Array.isArray(selfUser.tempCoveringUsers)) {
    for (const cov of selfUser.tempCoveringUsers) {
      const u = allUsers.find(x => x.id === cov.userId || (x.name && x.name.toLowerCase() === (cov.userName || '').toLowerCase()));
      if (u && !assigned.some(x => x.id === u.id)) {
        assigned.push(u);
      }
    }
  }

  return assigned;
}

function buildAssignedSitesNav() {
  sidebarNavEl.querySelector('.nav-section-assigned-sites')?.remove();
  const assignedUsers = getAssignedCoveringUsers();
  if (!assignedUsers.length) return;

  const secEl = document.createElement('div');
  secEl.className = 'nav-section nav-section-assigned-sites';
  secEl.innerHTML = `
    <div class="nav-section-title" style="display:flex;align-items:center;justify-content:space-between">
      <span>Assigned Workspace</span>
      <span class="badge badge-accent" style="font-size:9.5px;padding:2px 7px;border-radius:10px;text-transform:none;letter-spacing:0;font-weight:700">${assignedUsers.length} Assigned</span>
    </div>
    <div class="nav-section-items">
      ${assignedUsers.map(u => `
        <div class="nav-item ${S.view === 'assigned-sites-' + u.id ? 'active' : ''}" data-view="assigned-sites-${u.id}" id="nav-assigned-sites-${u.id}" title="Assigned Checklist for ${esc(u.name)}">
          <span class="nav-icon">${getNavSvg('my-sites')}</span>
          <span class="nav-label">${esc(u.name)}</span>
          <span class="nav-pill-badge" style="background:rgba(52,211,153, 0.1);color:var(--text-primary);border:1px solid rgba(52,211,153, 0.15)">Sites</span>
        </div>
      `).join('')}
    </div>
  `;

  secEl.querySelectorAll('.nav-item').forEach(el => {
    el.addEventListener('click', () => navigate(el.dataset.view));
  });

  // Insert right after the first nav section (which is "My Workspace" or "Workspace")
  const firstSec = sidebarNavEl.querySelector('.nav-section');
  if (firstSec && firstSec.nextSibling) {
    sidebarNavEl.insertBefore(secEl, firstSec.nextSibling);
  } else {
    sidebarNavEl.appendChild(secEl);
  }
}

function setActiveNav(viewId) {
  sidebarNavEl.querySelectorAll('.nav-item').forEach(el => {
    el.classList.toggle('active', el.dataset.view === viewId);
  });
}

// ─── Navigation ───────────────────────────────────────────────────────────────
const viewFns = {
  'my-sites': viewMySites,
  'my-tasks': viewMyTasks,
  'overview': viewOverview,
  'all-users': viewAllUsers,
  'sites': viewSites,
  'tasks': viewTasks,
  'domain-expiry': viewDomainExpiry,
  'uptime': viewUptime,
  'properties': viewProperties,
  'dev-projects': viewDevProjects,
  'user-mgmt': viewUserMgmt,
  'send-emails': viewSendEmails,
  'mailer-settings': viewMailerSettings,
  'audit-log': viewAuditLog,
  'sync': viewSync,
  'sheet-manager': viewSheetManager,
  'ai-settings': viewAiSettings,
};

function navigate(viewId) {
  S.view = viewId;
  setActiveNav(viewId);
  // Leaving the uptime view stops its 30 s live refresh. The global watcher
  // keeps polling either way, so nothing is missed.
  if (viewId !== 'uptime' && UPTIME.viewTimer) { clearInterval(UPTIME.viewTimer); UPTIME.viewTimer = null; }
  mainEl.innerHTML = `<div class="empty-state"><div class="loading-spinner"></div><p>Loading…</p></div>`;
  if (viewId.startsWith('assigned-sites-')) {
    const targetUserId = viewId.replace('assigned-sites-', '');
    viewAssignedSites(targetUserId);
    return;
  }
  // Dynamic custom-sheet route
  if (viewId.startsWith('custom-sheet-')) {
    const sheetId = viewId.replace('custom-sheet-', '');
    viewCustomSheet(sheetId);
    return;
  }
  const fn = viewFns[viewId];
  if (fn) fn(); else mainEl.innerHTML = '<div class="empty-state"><p>View not found</p></div>';
}

$('refresh-btn').addEventListener('click', () => { if (S.view) navigate(S.view); });
$('notice-board-top-btn')?.addEventListener('click', () => openNoticeBoardModal());
$('logout-btn').addEventListener('click', async () => {
  // Sign out: revoke the session cookie via /api/auth/logout
  try {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
  } catch {}
  // Clear local state
  try { localStorage.removeItem('officeos_session'); } catch {}
  try { sessionStorage.removeItem('officeos_logged_out'); } catch {}
  window.location.replace('/login.html?logout=1');
});
const savedSidebar = localStorage.getItem('officeos_sidebar_collapsed');
if (savedSidebar === 'true' || (savedSidebar === null && window.innerWidth < 1350)) {
  appShell.classList.add('sidebar-collapsed');
}
$('sidebar-toggle').addEventListener('click', () => {
  const isCollapsed = appShell.classList.toggle('sidebar-collapsed');
  try { localStorage.setItem('officeos_sidebar_collapsed', isCollapsed); } catch { }
});

// ─── Theme Management (Linear Dark & Light) ──────────────────────────────────
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  try { localStorage.setItem('officeos_theme', theme); } catch { }
  const sun = document.querySelector('.theme-icon-sun');
  const moon = document.querySelector('.theme-icon-moon');
  if (sun && moon) {
    if (theme === 'light') {
      sun.classList.remove('hidden');
      moon.classList.add('hidden');
    } else {
      sun.classList.add('hidden');
      moon.classList.remove('hidden');
    }
  }
}
function initTheme() {
  const saved = localStorage.getItem('officeos_theme') || 'dark';
  applyTheme(saved);
  $('theme-toggle-btn')?.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') || 'dark';
    const next = cur === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    toast(`Switched to ${next === 'light' ? 'Light' : 'Dark'} mode`, 'info', 2000);
  });
}
initTheme();

// ─── Command Palette Setup ───────────────────────────────────────────────────
function initCommandPalette() {
  const overlay = $('cmd-overlay');
  const trigger = $('cmd-palette-trigger');
  const input = $('cmd-input');
  const results = $('cmd-results');
  if (!overlay) return;

  function open() {
    overlay.classList.remove('hidden');
    input.value = '';
    input.focus();
    renderResults('');
  }
  function close() { overlay.classList.add('hidden'); }

  if (trigger) trigger.addEventListener('click', open);
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });

  window.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      open();
    }
    if (e.key === 'Escape' && !overlay.classList.contains('hidden')) {
      close();
    }
  });

  input.addEventListener('input', e => renderResults(e.target.value));

  async function renderResults(query) {
    const q = (query || '').toLowerCase().trim();
    let items = [];

    // Quick navigation commands
    const navItems = [
      { type: 'View', title: '🌐 My Assigned Sites', action: () => navigate('my-sites') },
      { type: 'View', title: '✅ My Assigned Tasks', action: () => navigate('my-tasks') },
      { type: 'View', title: '📊 Overview Dashboard', action: () => navigate('overview') },
      { type: 'View', title: '👥 Team Progress Tracker', action: () => navigate('all-users') },
      { type: 'View', title: '🌐 All Sites Directory', action: () => navigate('sites') },
      { type: 'View', title: '📅 Domain Expiry Tracker', action: () => navigate('domain-expiry') },
      { type: 'View', title: '💓 Live Uptime Monitor', action: () => navigate('uptime') },
      { type: 'View', title: '🔄 Sync from Google Sheets', action: () => navigate('sync') },
      { type: 'View', title: '✉️ Send Email Reports', action: () => navigate('send-emails') },
    ];

    if (!q) {
      items = navItems.slice(0, 6);
    } else {
      items = navItems.filter(n => n.title.toLowerCase().includes(q));
      // Search sites if loaded
      try {
        const { sites } = await GET('/api/master/sites');
        const matchedSites = (sites || []).filter(s => (s.url || '').toLowerCase().includes(q) || (s.company || '').toLowerCase().includes(q)).slice(0, 6);
        matchedSites.forEach(s => {
          items.push({
            type: 'Website',
            title: `${s.url} (${s.company || s.account || 'CW'})`,
            action: () => { window.open(s.url, '_blank'); close(); }
          });
        });
      } catch { }
    }

    results.innerHTML = items.map((item, idx) => `
      <div class="cmd-item" data-idx="${idx}">
        <span class="cmd-item-title">${esc(item.title)}</span>
        <span class="cmd-item-meta">${esc(item.type)}</span>
      </div>
    `).join('') || '<div style="padding:20px;text-align:center;color:var(--text-muted)">No matching results</div>';

    results.querySelectorAll('.cmd-item').forEach((el, idx) => {
      el.addEventListener('click', () => {
        close();
        if (items[idx]?.action) items[idx].action();
      });
    });
  }
}

// ─── LANDING ──────────────────────────────────────────────────────────────────
async function initLanding() {
  initCommandPalette();

  // ── Auth guard + parallel boot data ────────────────────────────────────
  let authUser = null;
  try {
    const meResp = await fetch('/api/auth/me', { credentials: 'include' });
    if (meResp.ok) {
      const meData = await meResp.json();
      authUser = meData.user || null;
    }
  } catch {}

  if (!authUser) {
    window.location.replace('/login.html');
    return;
  }

  // Store the authenticated user's real role and info
  S.authUser = authUser;  // the server-authoritative user
  const userRole = authUser.role || 'user';  // 'user' | 'admin' | 'superadmin'

  // Show welcome message with user's name
  const welcomeEl = $('landing-welcome-text');
  if (welcomeEl) {
    welcomeEl.textContent = `Welcome back, ${authUser.name || authUser.email || 'User'}! Select your workspace view.`;
  }

  // Immediately pre-populate the profile dropdown with the logged-in user so it NEVER stays stuck on "Loading profiles..."
  const nameSelect = $('user-name-select');
  if (nameSelect && authUser && authUser.id) {
    nameSelect.innerHTML = `<option value="${authUser.id}" selected>${esc(authUser.name || authUser.email || 'You')}</option>`;
  }

  // ── Role card visibility ────────────────────────────────────────────────
  const roleCardUser = $('role-card-user');
  const roleCardAdmin = $('role-card-admin');
  const roleCardSuperadmin = $('role-card-superadmin');

  if (roleCardUser) roleCardUser.style.display = '';
  if (roleCardAdmin) roleCardAdmin.style.display = (userRole === 'admin' || userRole === 'superadmin') ? '' : 'none';
  if (roleCardSuperadmin) roleCardSuperadmin.style.display = userRole === 'superadmin' ? '' : 'none';

  document.querySelectorAll('.role-card').forEach(rc => {
    rc.classList.toggle('active', rc.dataset.role === userRole);
  });
  $('role-select').value = userRole;
  $('user-select-wrap').classList.toggle('hidden', userRole !== 'user');

  document.querySelectorAll('.role-card').forEach(rc => {
    rc.addEventListener('click', () => {
      const clickedRole = rc.dataset.role;
      const allowed = { user: ['user'], admin: ['user','admin'], superadmin: ['user','admin','superadmin'] };
      if (!(allowed[userRole] || ['user']).includes(clickedRole)) return;

      document.querySelectorAll('.role-card').forEach(c => c.classList.remove('active'));
      rc.classList.add('active');
      $('role-select').value = clickedRole;
      $('user-select-wrap').classList.toggle('hidden', clickedRole !== 'user');
    });
  });

  // ── FAST PATH — the app shell (header) must paint before slow boot data. ──
  // A remembered session (officeos_session) is enough to reveal the shell as
  // soon as the auth check passes; db-status / users / months keep loading in
  // the background (prefetchBootData already has them in flight) and only
  // refine details (user identity, status pill) once they land.
  let enteredFromSaved = false;
  try {
    const saved = JSON.parse(localStorage.getItem('officeos_session') || '{}');
    const isManualLogout = sessionStorage.getItem('officeos_logged_out');
    if (saved.role && !isManualLogout) {
      const allowedRoles = { user: ['user'], admin: ['user','admin'], superadmin: ['user','admin','superadmin'] };
      if ((allowedRoles[userRole] || ['user']).includes(saved.role)) {
        S.role = saved.role;
        if (saved.role === 'user') {
          S.userName = saved.userName || authUser.name || 'User';
          S.userId   = saved.userId || authUser.id || null;
        } else {
          S.userName = saved.role === 'admin' ? 'Admin' : 'Superadmin';
          S.userId   = null;
        }
        enterApp(); // ← header paints now, not after the boot data below
        enteredFromSaved = true;
      }
    }
  } catch { }

  // ── Status pill + full users list — background data; never gates the paint ──
  const statusEl = $('landing-status');
  let loadedUsers = [];
  try {
    const [stResult, usersResult] = await Promise.allSettled([
      GET('/api/master/db-status'),
      GET('/api/master/users'),
    ]);

    // Status pill
    const st = stResult.value;
    if (st) {
      S._cachedDbStatus = st; // save for enterApp reuse
      if (!st.initialised) {
        statusEl.innerHTML = `<div class="status-pill warn">⚠️ <span><strong>First-time setup:</strong> After entering, go to <em>Sync from Sheets</em> to import data.</span></div>`;
      } else {
        const ago = st.lastSync ? Math.round((Date.now() - new Date(st.lastSync)) / 60000) : null;
        statusEl.innerHTML = `<div class="status-pill ok">⚡ <span><strong>${st.totalSites} Sites</strong> · ${st.totalDomains || 0} Domains${ago !== null ? ` · Synced ${ago}m ago` : ''}</span></div>`;
      }
    }

    // Users list
    const usersData = usersResult.value;
    if (usersData && usersData.users && usersData.users.length > 0) {
      S.users = usersData.users;
      loadedUsers = usersData.users.filter(u => u.active !== false);
      const _sv = JSON.parse(localStorage.getItem('officeos_session') || '{}');
      nameSelect.innerHTML = loadedUsers.map(u => {
        const isSelf = (authUser.id && u.id === authUser.id) ||
                       (authUser.name && u.name.toLowerCase() === authUser.name.toLowerCase());
        const isSaved = (_sv.userId && u.id === _sv.userId) ||
                        (!_sv.userId && _sv.userName && u.name.toLowerCase() === (_sv.userName || '').toLowerCase());
        return `<option value="${u.id}"${(isSelf || isSaved) ? ' selected' : ''}>${esc(u.name)}</option>`;
      }).join('');
    } else if (authUser && authUser.id) {
      nameSelect.innerHTML = `<option value="${authUser.id}" selected>${esc(authUser.name || authUser.email || 'You')}</option>`;
    }
  } catch {
    if (authUser && authUser.id) {
      nameSelect.innerHTML = `<option value="${authUser.id}" selected>${esc(authUser.name || authUser.email || 'You')}</option>`;
    }
  }

  // Fast path already revealed the shell: refine the stored identity against
  // the now-known roster, then stop (nothing below may block a paint).
  if (enteredFromSaved) {
    if (S.role === 'user' && loadedUsers.length) {
      const matchById   = loadedUsers.find(u => u.id === S.userId);
      const matchByName = loadedUsers.find(u => u.name.toLowerCase() === (S.userName || '').toLowerCase());
      const selfMatch   = loadedUsers.find(u => u.id === authUser.id);
      const resolved    = matchById || matchByName || selfMatch || null;
      if (resolved && (resolved.name !== S.userName || resolved.id !== S.userId)) {
        const nameChanged = resolved.name !== S.userName;
        S.userName = resolved.name;
        S.userId   = resolved.id;
        try { localStorage.setItem('officeos_session', JSON.stringify({ role: S.role, userName: S.userName, userId: S.userId })); } catch { }
        if (nameChanged) {
          const activeView = document.querySelector('.nav-item.active')?.dataset?.view;
          if (activeView === 'my-sites') navigate('my-sites');
        }
      }
    }
    return;
  }

  function handleEnter() {
    const role = $('role-select').value;
    // Enforce: cannot enter a role above your auth level
    const allowed = { user: ['user'], admin: ['user','admin'], superadmin: ['user','admin','superadmin'] };
    if (!(allowed[userRole] || ['user']).includes(role)) {
      toast(`Your account role is "${userRole}" — you cannot access the ${role} workspace.`, 'error');
      return;
    }

    S.role = role;
    const nameOpt = nameSelect.options[nameSelect.selectedIndex];
    if (role === 'user') {
      const selectedName = nameOpt ? nameOpt.text.trim() : (authUser.name || 'User');
      const selectedId   = nameOpt ? nameOpt.value.trim() : '';
      const resolvedUser = S.users && S.users.find(u => u.name.toLowerCase() === selectedName.toLowerCase()) || null;
      S.userName = resolvedUser ? resolvedUser.name : selectedName;
      S.userId   = resolvedUser ? resolvedUser.id   : (selectedId || (authUser.id || null));
    } else {
      S.userName = role === 'admin' ? 'Admin' : 'Superadmin';
      S.userId   = null;
    }
    try { localStorage.setItem('officeos_session', JSON.stringify({ role: S.role, userName: S.userName, userId: S.userId })); } catch { }
    enterApp();
  }

  // Always attach enter button listener
  const enterBtn = $('enter-btn');
  if (enterBtn) {
    enterBtn.onclick = handleEnter;
  }

  // Default: enter with the auth user's role
  S.role = userRole;
  if (userRole === 'user') {
    const selfUser = loadedUsers.find(u => u.id === authUser.id) ||
                     loadedUsers.find(u => u.name.toLowerCase() === (authUser.name || '').toLowerCase()) ||
                     null;
    S.userName = selfUser ? selfUser.name : (authUser.name || authUser.email || 'User');
    S.userId   = selfUser ? selfUser.id   : (authUser.id || null);
    // For users with only one role, just auto-enter
    enterApp();
  } else {
    // Admin/superadmin: show landing so they can choose their view
    landing.classList.remove('hidden');
  }
}

function enterApp() {
  landing.classList.add('hidden');
  appShell.classList.remove('hidden');

  // Set sidebar user info (use auth user's real name, not just role label)
  const displayName = S.authUser ? (S.authUser.name || S.authUser.email || S.userName) : S.userName;
  $('user-name-display').textContent = S.role === 'user' ? (displayName || S.userName) : (S.role === 'admin' ? (displayName || 'Admin') : (displayName || 'Superadmin'));
  $('user-role-display').textContent = S.role.toUpperCase();
  // Show Google profile picture if available, else initial letter
  const avatarEl = $('user-avatar');
  const googlePic = S.authUser && S.authUser.googlePicture;
  if (googlePic && avatarEl) {
    avatarEl.style.backgroundImage = `url('${googlePic}')`;
    avatarEl.style.backgroundSize = 'cover';
    avatarEl.style.backgroundPosition = 'center';
    avatarEl.textContent = '';
  } else if (avatarEl) {
    avatarEl.style.backgroundImage = '';
    avatarEl.textContent = (displayName || S.userName || S.role)[0].toUpperCase();
  }

  // Topbar quick role switcher — completely hide roles above the user's privilege
  const authUserRole = (S.authUser && S.authUser.role) || S.role || 'user';
  const allowedRoles = { user: ['user'], admin: ['user','admin'], superadmin: ['user','admin','superadmin'] };
  const permitted = allowedRoles[authUserRole] || ['user'];

  const switcher = $('quick-role-switcher');
  if (switcher) {
    switcher.style.display = permitted.length > 1 ? '' : 'none';
  }

  document.querySelectorAll('.role-pill-btn').forEach(btn => {
    const btnRole = btn.dataset.role;
    const isPermitted = permitted.includes(btnRole);
    btn.style.display = isPermitted ? '' : 'none';
    btn.classList.toggle('active', btnRole === S.role);
    btn.title = `Switch to ${btnRole} view`;

    btn.addEventListener('click', () => {
      const newRole = btn.dataset.role;
      if (newRole === S.role) return;
      if (!permitted.includes(newRole)) {
        toast(`Your account (${authUserRole}) cannot access the ${newRole} workspace.`, 'error');
        return;
      }
      S.role = newRole;
      if (newRole === 'user') {
        const activeUsers = (S.users || []).filter(u => u.active !== false);
        const selfMatch = activeUsers.find(u => u.id === (S.authUser && S.authUser.id)) ||
                          activeUsers.find(u => u.email && S.authUser && u.email.toLowerCase() === (S.authUser.email || '').toLowerCase()) ||
                          activeUsers.find(u => u.googleEmail && S.authUser && u.googleEmail.toLowerCase() === (S.authUser.email || S.authUser.googleEmail || '').toLowerCase()) ||
                          activeUsers.find(u => u.name && S.authUser && u.name.toLowerCase() === (S.authUser.name || '').toLowerCase()) ||
                          activeUsers[0];
        if (selfMatch) {
          S.userId = selfMatch.id;
          S.userName = selfMatch.name;
        }
      } else {
        S.userName = newRole === 'admin' ? 'Admin' : 'Superadmin';
        S.userId = null;
      }
      $('user-role-display').textContent = newRole.toUpperCase();
      document.querySelectorAll('.role-pill-btn').forEach(b => b.classList.toggle('active', b.dataset.role === newRole));
      buildNav(newRole);
      updateExpiryApprovalsBadge();
      const defaultViews = { user: 'my-sites', admin: 'overview', superadmin: 'overview' };
      navigate(defaultViews[newRole] || 'overview');
      toast(`Switched to ${newRole} workspace`, 'info');
    });
  });

  // Quick sync sidebar button
  const qSync = $('quick-sync-btn');
  if (qSync) qSync.addEventListener('click', () => navigate('sync'));

  buildNav(S.role);

  // Wire top bar buttons
  $('expiry-approvals-top-btn')?.addEventListener('click', () => openExpiryApprovalsModal());
  updateExpiryApprovalsBadge();

  // Month selector dropdown
  $('month-selector-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (_monthDropdownOpen) closeMonthDropdown();
    else openMonthDropdown();
  });
  updateActiveMonthUI();

  $('active-month-wrapper')?.addEventListener('click', () => {
    if (S.role === 'admin' || S.role === 'superadmin') openAddMonthModal();
  });
  applyColumnVisibilityStyles();

  // Refresh button also updates badge
  $('refresh-btn')?.addEventListener('click', () => {
    updateExpiryApprovalsBadge();
    updateActiveMonthUI();
  });

  // Show sync-status if synced — paint instantly from the last known value so
  // the header never waits on the request; the live value replaces it when the
  // request lands (and is remembered for the next boot).
  const _showSyncStatus = (st) => {
    if (st && st.lastSync) {
      $('sync-status').classList.remove('hidden');
      const mins = Math.round((Date.now() - new Date(st.lastSync)) / 60000);
      $('sync-status-text').textContent =
        mins < 1 ? 'Synced just now'
        : mins < 60 ? `Synced ${mins}m ago`
        : mins < 2880 ? `Synced ${Math.round(mins / 60)}h ago`
        : `Synced ${Math.round(mins / 1440)}d ago`;
    }
  };
  const _rememberSync = (st) => {
    if (st && st.lastSync) { try { localStorage.setItem('officeos_lastSync', st.lastSync); } catch { } }
  };
  try {
    const _cachedSync = localStorage.getItem('officeos_lastSync');
    if (_cachedSync) _showSyncStatus({ lastSync: _cachedSync });
  } catch { }
  if (S._cachedDbStatus) {
    _rememberSync(S._cachedDbStatus);
    _showSyncStatus(S._cachedDbStatus); // instant — no extra request
  } else {
    GET('/api/master/db-status').then((st) => { _rememberSync(st); _showSyncStatus(st); }).catch(() => { });
  }

  // Pinned notice banner — shell-level slot, painted independently of the slow
  // view data so it is visible while the default view is still loading.
  refreshNoticeBanner();

  // Proactive uptime: poll the background monitor's snapshot so a site going
  // down surfaces here (banner + nav badge + toast) without anyone opening the
  // Uptime Monitor. Nothing is checked from the browser — the server sweeps.
  startUptimeWatch();

  // Personal asks/reminders: one poll a minute, so a timed alarm rings even when
  // the user is on another view. Cheap — it is one local JSON read.
  startAssignmentWatch();

  // Default view
  const defaultViews = { user: 'my-sites', admin: 'overview', superadmin: 'overview' };
  navigate(defaultViews[S.role] || 'overview');
}

// ─── Active Month Selector Dropdown ──────────────────────────────────────────
let currentActiveMonth = (typeof localStorage !== 'undefined' && localStorage.getItem('activeMonth')) || 'September 26';
let _monthDropdownOpen = false;

async function updateActiveMonthUI() {
  // Paint the last-known month immediately — the header must never wait on the
  // months request; the live value replaces it when the request lands.
  const _lblEarly = $('active-month-label');
  if (_lblEarly && currentActiveMonth) _lblEarly.textContent = currentActiveMonth;
  try {
    const data = await GET('/api/master/months');
    if (data.activeMonth) {
      currentActiveMonth = data.activeMonth;
      try { localStorage.setItem('activeMonth', currentActiveMonth); } catch {}
      const lbl = $('active-month-label');
      if (lbl) lbl.textContent = currentActiveMonth;
    }
    // Populate dropdown list
    const list = $('month-dropdown-list');
    if (list && Array.isArray(data.months) && data.months.length) {
      // Sort: try to keep chronological order (most recent = last in sheet = top of list)
      const months = [...data.months].reverse();
      list.innerHTML = months.map(m => `
        <button onclick="selectMonth('${esc(m)}')" style="width:100%;text-align:left;padding:7px 14px;font-size:12px;font-weight:${m === currentActiveMonth ? '700' : '400'};color:${m === currentActiveMonth ? '#a78bfa' : '#cbd5e1'};background:${m === currentActiveMonth ? 'rgba(167,139,250,0.1)' : 'none'};border:none;cursor:pointer;display:flex;align-items:center;gap:8px;transition:background .15s" onmouseover="this.style.background='rgba(255,255,255,0.06)'" onmouseout="this.style.background='${m === currentActiveMonth ? 'rgba(167,139,250,0.1)' : 'none'}'">
          ${m === currentActiveMonth ? '✓ ' : ''}<span>${esc(m)}</span>
          ${m === currentActiveMonth ? '<span style="margin-left:auto;font-size:10px;opacity:.6">active</span>' : ''}
        </button>
      `).join('');
    } else if (list) {
      list.innerHTML = '<div style="padding:10px 14px;font-size:12px;color:#64748b">No months found. Add one below.</div>';
    }
  } catch (error) {
    // The selected month is already persisted locally. Keep it visible when a
    // live Sheet request is slow/offline instead of leaving "Loading…" forever.
    const lbl = $('active-month-label');
    if (lbl) lbl.textContent = currentActiveMonth || 'Select month';
    const list = $('month-dropdown-list');
    if (list && !list.children.length) {
      list.innerHTML = '<div style="padding:10px 14px;font-size:12px;color:#fbbf24">Month list is temporarily unavailable. Refresh to retry.</div>';
    }
    console.warn('[month-selector] Could not refresh months:', error);
  }
}

async function selectMonth(monthName) {
  closeMonthDropdown();
  if (monthName === currentActiveMonth) return;
  try {
    await POST('/api/master/months/select', { monthName });
    currentActiveMonth = monthName;
    try { localStorage.setItem('activeMonth', currentActiveMonth); } catch {}
    const lbl = $('active-month-label');
    if (lbl) lbl.textContent = monthName;
    toast(`📅 Switched to "${monthName}" — refreshing data for this month…`, 'info', 3000);
    await updateActiveMonthUI();
    // Re-navigate active page so all data reloads for the selected month
    const _activeNav = document.querySelector('.nav-item.active');
    const _curView = _activeNav?.dataset?.view || null;
    if (_curView) navigate(_curView);
  } catch (e) {
    toast(e.message, 'error');
  }
}

function openMonthDropdown() {
  const dd = $('month-dropdown');
  const caret = $('month-caret');
  if (!dd) return;
  _monthDropdownOpen = true;
  dd.style.display = 'block';
  if (caret) caret.style.transform = 'rotate(180deg)';
  // Close on outside click
  setTimeout(() => {
    document.addEventListener('click', closeMonthDropdownOutside, { once: true });
  }, 10);
}

function closeMonthDropdown() {
  const dd = $('month-dropdown');
  const caret = $('month-caret');
  if (!dd) return;
  _monthDropdownOpen = false;
  dd.style.display = 'none';
  if (caret) caret.style.transform = '';
}

function closeMonthDropdownOutside(e) {
  const wrap = $('month-selector-wrap');
  if (wrap && !wrap.contains(e.target)) {
    closeMonthDropdown();
  } else if (!_monthDropdownOpen) {
    // already closed
  } else {
    // Still inside — re-register
    document.addEventListener('click', closeMonthDropdownOutside, { once: true });
  }
}

function getNextSuggestedMonth(curr) {
  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const match = (curr || '').match(/([a-zA-Z]+)(?:\s*(\d{2,4}))?/);
  if (!match) return 'September';
  const name = match[1];
  const yr = match[2];
  const idx = monthNames.findIndex(m => m.toLowerCase().startsWith(name.toLowerCase().slice(0, 3)));
  if (idx === -1) return 'September';
  const nextIdx = (idx + 1) % 12;
  const nextName = monthNames[nextIdx];
  if (yr) {
    let nextYr = parseInt(yr, 10);
    if (nextIdx === 0) nextYr++;
    return `${nextName} ${nextYr}`;
  }
  return nextName;
}

function openAddMonthModal() {
  closeMonthDropdown();
  const suggested = getNextSuggestedMonth(currentActiveMonth);
  openModal(
    '➕ Create New Month Column in Google Sheets',
    `
    <div style="font-size:13px;color:var(--text-muted);margin-bottom:16px;line-height:1.6">
      This will append a new column at the <strong>rightmost edge</strong> of the <code>Website List</code> tab in both 
      <strong>CW Maintenance</strong> and <strong>RM Maintenance</strong> Google Sheets, automatically inheriting the dropdown validation &amp; styles from ${esc(currentActiveMonth)}, and set it as the active reporting month.
    </div>
    <div class="form-group" style="margin-bottom:16px">
      <label class="form-label" style="font-size:12.5px;font-weight:700">New Month Name *</label>
      <input class="form-input" id="new-month-input" value="${esc(suggested)}" placeholder="e.g. September or September 24" style="font-size:14px;font-weight:600;background:var(--bg-surface-2);color:#fff" />
      <div style="font-size:11.5px;color:var(--text-secondary);margin-top:6px">
        Current active month is <strong>${esc(currentActiveMonth)}</strong>. Suggested next month: <code>${esc(suggested)}</code>.
      </div>
    </div>
    <div id="add-month-progress" class="hidden" style="margin-bottom:16px;padding:12px;border-radius:8px;background:rgba(59,130,246,0.1);border:1px solid rgba(59,130,246,0.3);font-size:12px;color:var(--accent-1)">
      ⏳ Appending column to CW &amp; RM Google Sheets via API... Please wait a few moments.
    </div>
    `,
    [
      { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
      {
        label: '🚀 Create Month Column',
        cls: 'btn btn-primary',
        id: 'btn-confirm-add-month',
        onClick: async () => {
          const val = ($('new-month-input')?.value || '').trim();
          if (!val) { toast('Please enter a month name', 'warning'); return; }
          const btn = $('btn-confirm-add-month');
          if (btn) { btn.disabled = true; btn.textContent = 'Creating in Sheets…'; }
          $('add-month-progress')?.classList.remove('hidden');

          try {
            const res = await POST('/api/master/add-month', { monthName: val });
            currentActiveMonth = val;
            const lbl = $('active-month-label');
            if (lbl) lbl.textContent = val;

            const cwCol = res.cw?.column || 'new';
            const rmCol = res.rm?.column || 'new';
            toast(`✅ "${val}" added to CW (col ${cwCol}) and RM (col ${rmCol}) sheets!`, 'success', 5000);
            closeModal();
            await updateActiveMonthUI();
            if (S.view) navigate(S.view);
          } catch (e) {
            toast(e.message, 'error', 4000);
            if (btn) { btn.disabled = false; btn.textContent = '🚀 Create Month Column'; }
            $('add-month-progress')?.classList.add('hidden');
          }
        }
      }
    ]
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// NOTICE BOARD & PINNED ANNOUNCEMENTS
// ═══════════════════════════════════════════════════════════════════════════════
async function getNoticeBannerHtml() {
  try {
    const { notices } = await GET('/api/master/notices');
    if (!notices || !notices.length) return '';
    const pinned = notices.find(n => n.pinned) || notices[0];
    if (!pinned) return '';
    return `
      <div class="pinned-notice-banner" id="pinned-notice-banner">
        <div class="pnb-left">
          <div class="pnb-icon">📌</div>
          <div class="pnb-content">
            <div class="pnb-title">
              <span>${esc(pinned.title)}</span>
              ${pinned.authorName ? `<span style="font-size:11px;font-weight:400;color:var(--text-dim)">• posted by ${esc(pinned.authorName)}</span>` : ''}
            </div>
            <div class="pnb-text">${esc(pinned.content)}</div>
          </div>
        </div>
        <div class="pnb-actions">
          ${pinned.link ? `<a href="${esc(pinned.link)}" target="_blank" class="btn-notice-meet">${esc(pinned.linkLabel || 'Join Meeting ↗')}</a>` : ''}
          <button class="btn btn-ghost btn-sm btn-open-notices" title="View all team notices">📢 Board</button>
        </div>
      </div>`;
  } catch {
    return '';
  }
}

// Shell-level banner slot: paints the pinned notice independently of the slow
// view data so it is visible while a view is still loading. Called on app
// entry and after notice mutations.
async function refreshNoticeBanner() {
  const slot = $('global-notice-banner');
  if (!slot) return;
  const html = await getNoticeBannerHtml();
  S._cachedNoticeBannerHtml = html;
  slot.innerHTML = html;
  slot.querySelectorAll('.btn-open-notices').forEach(btn =>
    btn.addEventListener('click', openNoticeBoardModal));
}

async function openNoticeBoardModal() {
  let notices = [];
  try {
    const res = await GET('/api/master/notices');
    notices = res.notices || [];
  } catch (e) {
    toast(e.message, 'error');
  }

  const canManage = ['admin', 'superadmin'].includes(S.role);

  const noticesListHtml = notices.length ? notices.map(n => `
    <div style="background:var(--bg-surface-2);border:1px solid ${n.pinned ? 'rgba(52,211,153, 0.25)' : 'var(--border)'};border-radius:var(--radius);padding:14px 16px;margin-bottom:12px;position:relative;${n.pinned ? 'box-shadow:0 0 16px rgba(52,211,153, 0.075)' : ''}">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:6px">
        <div style="display:flex;align-items:center;gap:8px">
          ${n.pinned ? `<span class="badge badge-accent" style="font-size:10.5px;display:inline-flex;align-items:center;gap:4px">${getSvg('pin', 10)} Pinned</span>` : ''}
          <strong style="font-size:14px;color:#fff">${esc(n.title)}</strong>
        </div>
        <div style="font-size:11px;color:var(--text-dim)">${n.authorName ? esc(n.authorName) + ' • ' : ''}${n.createdAt ? new Date(n.createdAt).toLocaleDateString() : ''}</div>
      </div>
      <p style="font-size:13px;color:var(--text-secondary);margin:0 0 10px;line-height:1.5">${esc(n.content)}</p>
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px">
        <div>
          ${n.link ? `<a href="${esc(n.link)}" target="_blank" class="btn-notice-meet" style="font-size:11.5px;padding:4px 12px">${esc(n.linkLabel || 'Open Link ↗')}</a>` : ''}
        </div>
        ${canManage ? `
          <div style="display:flex;gap:6px">
            <button class="btn btn-ghost btn-sm toggle-pin-btn" data-id="${n.id}" data-pinned="${!n.pinned}" title="${n.pinned ? 'Unpin notice' : 'Pin to top banner'}" style="display:inline-flex;align-items:center;gap:5px">
              ${n.pinned ? getSvg('pinOff', 12) + ' Unpin' : getSvg('pin', 12) + ' Pin'}
            </button>
            <button class="btn btn-ghost btn-sm edit-notice-btn" data-id="${n.id}" title="Edit notice" style="display:inline-flex;align-items:center;gap:4px">${getSvg('edit', 12)}</button>
            <button class="btn btn-danger btn-sm del-notice-btn" data-id="${n.id}" title="Delete notice" style="display:inline-flex;align-items:center;gap:4px">${getSvg('trash', 12)}</button>
          </div>
        ` : ''}
      </div>
    </div>
  `).join('') : '<div class="empty-state"><div class="empty-icon">📢</div><p>No notices posted yet.</p></div>';

  openModal(
    '📢 Team Notice Board',
    `
    <div style="margin-bottom:16px;display:flex;justify-content:space-between;align-items:center">
      <div style="font-size:12.5px;color:var(--text-muted)">Important announcements and quick links for the entire team.</div>
      ${canManage ? '<button class="btn btn-primary btn-sm" id="btn-create-notice">+ Post Notice</button>' : ''}
    </div>
    <div id="notices-modal-list" style="max-height:60vh;overflow-y:auto;padding-right:4px">
      ${noticesListHtml}
    </div>
    `,
    [{ label: 'Close', cls: 'btn btn-secondary', onClick: closeModal }]
  );

  const modalList = $('notices-modal-list');
  if (!modalList) return;

  if (canManage) {
    $('btn-create-notice')?.addEventListener('click', () => {
      openModal('Post New Notice',
        `
        <div class="form-group"><label class="form-label">Notice Title *</label><input class="form-input" id="nn-title" placeholder="e.g. Daily Standup Google Meet"></div>
        <div class="form-group"><label class="form-label">Details / Message</label><textarea class="form-textarea" id="nn-content" placeholder="e.g. Join the team every morning at 10:00 AM..."></textarea></div>
        <div class="form-group"><label class="form-label">Link URL (Optional, e.g. Meet link)</label><input class="form-input" id="nn-link" placeholder="https://meet.google.com/xyz"></div>
        <div class="form-group"><label class="form-label">Link Button Label</label><input class="form-input" id="nn-label" placeholder="e.g. Join Google Meet ↗" value="Join Google Meet ↗"></div>
        <div class="form-group" style="display:flex;align-items:center;gap:8px;margin-top:10px">
          <input type="checkbox" id="nn-pin" checked style="width:16px;height:16px;accent-color:var(--accent)">
          <label for="nn-pin" class="form-label" style="margin:0;cursor:pointer">📌 Pin to top of dashboard</label>
        </div>
        `,
        [
          { label: 'Cancel', cls: 'btn btn-secondary', onClick: openNoticeBoardModal },
          {
            label: 'Publish Notice', cls: 'btn btn-primary', onClick: async () => {
              const title = $('nn-title').value.trim();
              if (!title) { toast('Title required', 'error'); return; }
              try {
                await POST('/api/master/notices', {
                  title,
                  content: $('nn-content').value.trim(),
                  link: $('nn-link').value.trim(),
                  linkLabel: $('nn-label').value.trim(),
                  pinned: $('nn-pin').checked,
                  authorName: S.userName || 'Admin',
                  authorRole: S.role || 'admin',
                });
                toast('Notice published!', 'success');
                invalidateCache('/api/master/notices');
                refreshNoticeBanner();
                openNoticeBoardModal();
              } catch (e) { toast(e.message, 'error'); }
            }
          }
        ]
      );
    });

    modalList.querySelectorAll('.toggle-pin-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const targetPinned = btn.dataset.pinned === 'true';
        try {
          await PUT(`/api/master/notices/${id}`, { pinned: targetPinned });
          toast(targetPinned ? 'Notice pinned to top!' : 'Notice unpinned', 'success');
          invalidateCache('/api/master/notices');
          refreshNoticeBanner();
          openNoticeBoardModal();
        } catch (e) { toast(e.message, 'error'); }
      });
    });

    modalList.querySelectorAll('.del-notice-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Delete this notice?')) return;
        try {
          await DELETE(`/api/master/notices/${btn.dataset.id}`);
          toast('Notice deleted', 'success');
          invalidateCache('/api/master/notices');
          refreshNoticeBanner();
          openNoticeBoardModal();
        } catch (e) { toast(e.message, 'error'); }
      });
    });

    modalList.querySelectorAll('.edit-notice-btn').forEach(btn => {
      const notice = notices.find(n => n.id === btn.dataset.id);
      if (!notice) return;
      btn.addEventListener('click', () => {
        openModal(`Edit: ${notice.title}`,
          `
          <div class="form-group"><label class="form-label">Notice Title *</label><input class="form-input" id="en-title" value="${esc(notice.title)}"></div>
          <div class="form-group"><label class="form-label">Details / Message</label><textarea class="form-textarea" id="en-content">${esc(notice.content || '')}</textarea></div>
          <div class="form-group"><label class="form-label">Link URL</label><input class="form-input" id="en-link" value="${esc(notice.link || '')}"></div>
          <div class="form-group"><label class="form-label">Link Button Label</label><input class="form-input" id="en-label" value="${esc(notice.linkLabel || '')}"></div>
          <div class="form-group" style="display:flex;align-items:center;gap:8px;margin-top:10px">
            <input type="checkbox" id="en-pin" ${notice.pinned ? 'checked' : ''} style="width:16px;height:16px;accent-color:var(--accent)">
            <label for="en-pin" class="form-label" style="margin:0;cursor:pointer">📌 Pin to top of dashboard</label>
          </div>
          `,
          [
            { label: 'Cancel', cls: 'btn btn-secondary', onClick: openNoticeBoardModal },
            {
              label: 'Save Changes', cls: 'btn btn-primary', onClick: async () => {
                try {
                  await PUT(`/api/master/notices/${notice.id}`, {
                    title: $('en-title').value.trim(),
                    content: $('en-content').value.trim(),
                    link: $('en-link').value.trim(),
                    linkLabel: $('en-label').value.trim(),
                    pinned: $('en-pin').checked,
                  });
                  toast('Notice updated', 'success');
                  invalidateCache('/api/master/notices');
                  refreshNoticeBanner();
                  openNoticeBoardModal();
                } catch (e) { toast(e.message, 'error'); }
              }
            }
          ]
        );
      });
    });
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// COLUMN VISIBILITY MANAGER (Add or Hide Columns)
// ═══════════════════════════════════════════════════════════════════════════════
const COLUMN_DEFS = [
  { id: 'company', label: 'Company (CW / RM)' },
  { id: 'maintenance', label: 'Maintenance Status' },
  { id: 'report', label: 'Report Sent' },
  { id: 'clickup', label: 'ClickUp Link' },
  { id: 'ga4', label: 'GA4 Report' },
  { id: 'newsletter', label: 'Newsletter Mail' },
  { id: 'form', label: 'Form Submission Mail' },
  { id: 'response', label: 'Client Response' },
  { id: 'booking', label: 'Booking Engine' },
  { id: 'expiry', label: 'Domain Expiry' },
  { id: 'cloudflare', label: 'Cloudflare Issues' },
];

function getHiddenColumns() {
  try {
    return JSON.parse(localStorage.getItem('officeos_hidden_columns') || '[]');
  } catch {
    return [];
  }
}

function setHiddenColumns(hiddenCols) {
  try {
    localStorage.setItem('officeos_hidden_columns', JSON.stringify(hiddenCols));
  } catch { }
  applyColumnVisibilityStyles();
}

function applyColumnVisibilityStyles() {
  let styleEl = document.getElementById('dynamic-column-visibility');
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = 'dynamic-column-visibility';
    document.head.appendChild(styleEl);
  }
  const hidden = getHiddenColumns();
  if (!hidden.length) {
    styleEl.textContent = '';
    return;
  }
  const rules = hidden.map(c => `th[data-col="${c}"], td[data-col="${c}"] { display: none !important; }`).join('\n');
  styleEl.textContent = rules;
}

function openColumnManagerModal() {
  const hidden = new Set(getHiddenColumns());

  openModal('Customize Table Columns', `
    <div style="font-size:12.5px;color:var(--text-secondary);margin-bottom:14px">
      Toggle columns to show or hide them dynamically. Preferences are saved automatically.
    </div>
    <div style="display:flex;justify-content:space-between;margin-bottom:12px;gap:8px">
      <button class="btn btn-ghost btn-sm" id="btn-col-show-all">✓ Show All</button>
      <button class="btn btn-ghost btn-sm" id="btn-col-reset-defaults">↺ Reset Defaults</button>
    </div>
    <div class="col-visibility-grid" style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:16px">
      ${COLUMN_DEFS.map(c => `
        <label style="display:flex;align-items:center;gap:8px;font-size:12px;cursor:pointer;padding:8px 12px;background:var(--bg-surface-2);border-radius:6px;border:1px solid var(--border)">
          <input type="checkbox" class="col-toggle-cb" data-col="${c.id}" ${!hidden.has(c.id) ? 'checked' : ''} style="accent-color:var(--accent);width:15px;height:15px" />
          <span style="font-weight:600">${esc(c.label)}</span>
        </label>
      `).join('')}
    </div>
    <div style="display:flex;justify-content:flex-end">
      <button class="btn btn-primary" onclick="closeModal()">Done</button>
    </div>
  `);

  document.querySelectorAll('.col-toggle-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const col = cb.dataset.col;
      const curHidden = new Set(getHiddenColumns());
      if (cb.checked) curHidden.delete(col);
      else curHidden.add(col);
      setHiddenColumns([...curHidden]);
    });
  });

  const showAllBtn = $('btn-col-show-all');
  if (showAllBtn) {
    showAllBtn.addEventListener('click', () => {
      setHiddenColumns([]);
      document.querySelectorAll('.col-toggle-cb').forEach(cb => cb.checked = true);
      toast('All columns visible', 'info');
    });
  }

  const resetBtn = $('btn-col-reset-defaults');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      setHiddenColumns([]);
      document.querySelectorAll('.col-toggle-cb').forEach(cb => cb.checked = true);
      toast('Columns reset to default', 'info');
    });
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// DOMAIN EXPIRY APPROVALS (Admin / Superadmin)
// ═══════════════════════════════════════════════════════════════════════════════
async function openExpiryApprovalsModal(onResolved) {
  let requests = [];
  try {
    const data = await GET('/api/master/domain-expiry-requests?status=pending');
    requests = data.requests || [];
  } catch (e) {
    toast(e.message, 'error');
    return;
  }

  if (!requests.length) {
    openModal('Domain Expiry Approvals', `
      <div style="text-align:center;padding:24px 10px">
        <div style="font-size:32px;margin-bottom:10px">🎉</div>
        <h3 style="margin-bottom:6px">All Caught Up!</h3>
        <p style="color:var(--text-muted);font-size:13px">There are currently no pending domain expiration change requests.</p>
      </div>
    `);
    return;
  }

  openModal(`Domain Expiry Approvals (${requests.length})`, `
    <div style="font-size:12px;color:var(--text-secondary);margin-bottom:14px">
      Review and approve or reject expiration date changes submitted by team members.
    </div>
    <div style="max-height:400px;overflow-y:auto;display:flex;flex-direction:column;gap:10px">
      ${requests.map(r => `
        <div style="background:var(--bg-surface-2);border:1px solid var(--border);border-radius:8px;padding:12px 14px;display:flex;align-items:center;justify-content:space-between;gap:12px">
          <div>
            <div style="font-weight:700;font-size:13.5px;color:#fff;margin-bottom:3px">
              <a href="${esc(r.siteUrl)}" target="_blank" style="color:var(--accent-2)">${esc(shortUrl(r.siteUrl, 32))} ↗</a>
            </div>
            <div style="font-size:11.5px;color:var(--text-muted);display:flex;gap:10px;align-items:center">
              <span>Proposed: <strong style="color:#fbbf24">${esc(r.requestedDate)}</strong></span>
              <span>By: <strong>${esc(r.requestedByName || 'Team Member')}</strong></span>
            </div>
          </div>
          <div style="display:flex;gap:6px">
            <button class="btn btn-success btn-sm modal-approve-btn" data-id="${r.id}" style="padding:5px 10px;font-size:11.5px">✓ Approve</button>
            <button class="btn btn-danger btn-sm modal-reject-btn" data-id="${r.id}" style="padding:5px 10px;font-size:11.5px">✕ Reject</button>
          </div>
        </div>
      `).join('')}
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-top:16px">
      <button class="btn btn-ghost btn-sm" id="btn-approve-all-expiry">✓ Approve All (${requests.length})</button>
      <button class="btn btn-secondary" onclick="closeModal()">Close</button>
    </div>
  `);

  document.querySelectorAll('.modal-approve-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await POST(`/api/master/domain-expiry-requests/${btn.dataset.id}/resolve`, {
          action: 'approved',
          resolvedBy: S.userName || 'Admin'
        });
        toast('Date approved & applied!', 'success');
        closeModal();
        updateExpiryApprovalsBadge();
        if (onResolved) onResolved();
        else if (S.role === 'admin' || S.role === 'superadmin') viewAllUsers();
        else viewMySites();
      } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
    });
  });

  document.querySelectorAll('.modal-reject-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await POST(`/api/master/domain-expiry-requests/${btn.dataset.id}/resolve`, {
          action: 'rejected',
          resolvedBy: S.userName || 'Admin'
        });
        toast('Date rejected', 'info');
        closeModal();
        updateExpiryApprovalsBadge();
        if (onResolved) onResolved();
        else if (S.role === 'admin' || S.role === 'superadmin') viewAllUsers();
        else viewMySites();
      } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
    });
  });

  const approveAllBtn = $('btn-approve-all-expiry');
  if (approveAllBtn) {
    approveAllBtn.addEventListener('click', async () => {
      approveAllBtn.disabled = true;
      approveAllBtn.textContent = 'Approving…';
      for (const r of requests) {
        try {
          await POST(`/api/master/domain-expiry-requests/${r.id}/resolve`, {
            action: 'approved',
            resolvedBy: S.userName || 'Admin'
          });
        } catch { }
      }
      toast('All pending dates approved & applied!', 'success');
      closeModal();
      updateExpiryApprovalsBadge();
      if (onResolved) onResolved();
      else if (S.role === 'admin' || S.role === 'superadmin') viewAllUsers();
      else viewMySites();
    });
  }
}

async function updateExpiryApprovalsBadge() {
  const badgeBtn = $('expiry-approvals-top-btn');
  const countSpan = $('expiry-approvals-count');
  if (!badgeBtn) return;

  const isAdmin = S.role === 'admin' || S.role === 'superadmin';
  if (!isAdmin) {
    badgeBtn.classList.add('hidden');
    return;
  }

  try {
    const data = await GET('/api/master/domain-expiry-requests?status=pending');
    const count = (data.requests || []).length;
    if (count > 0) {
      if (countSpan) countSpan.textContent = count;
      badgeBtn.classList.remove('hidden');
    } else {
      badgeBtn.classList.add('hidden');
    }
  } catch { }
}

// ─── Shared Checklist Table Interactivity (Quick Uptime, Bulk Edit, Live Stats) ───
function initChecklistTable(containerEl, isUserView = false, activeUserId = null, onRefresh = null) {
  // 1. Recalculate stats helper
  function recalcStats() {
    const rows = containerEl.querySelectorAll('tr.smart-row, tr[data-status]:not(.smart-row):not(.detail-accordion-row)');
    let comp = 0, inProg = 0, pending = 0, na = 0, total = 0;
    rows.forEach(r => {
      // Hidden rows are kept in the DOM so the Hidden filter can reveal them,
      // but they must never count toward the active checklist stats.
      if (r.dataset.hidden === '1') return;
      total++;
      const s = r.dataset.status;
      if (s === 'completed') comp++;
      else if (s === 'in_progress') inProg++;
      else if (s === 'n/a') na++;
      else pending++;
    });
    // N/A is not work: do not inflate Pending, and keep it out of the
    // completion-percentage denominator.
    const counted = total - na;
    const pct = counted ? Math.round(comp / counted * 100) : 0;

    // Update stat cards
    const cEl = $('stat-completed'); if (cEl) cEl.textContent = comp;
    const ipEl = $('stat-inprogress'); if (ipEl) ipEl.textContent = inProg;
    const pEl = $('stat-pending'); if (pEl) pEl.textContent = pending;

    // Update progress text & fill
    containerEl.querySelectorAll('.completion-pct-text').forEach(el => el.textContent = `${pct}% Completed`);
    containerEl.querySelectorAll('.user-pct-text').forEach(el => el.textContent = `${pct}% complete`);
    containerEl.querySelectorAll('.completion-progress-fill, .user-progress-fill').forEach(el => el.style.width = `${pct}%`);

    // If active user tab is open on Team Progress, update tab badge
    if (activeUserId) {
      const tabBtn = document.querySelector(`.user-tab-btn[data-uid="${activeUserId}"]`);
      if (tabBtn) {
        const badge = tabBtn.querySelector('.badge');
        if (badge) {
          badge.textContent = `${pct}%`;
          badge.className = `badge badge-${pct >= 100 ? 'success' : (pct > 50 ? 'info' : 'warning')}`;
        }
      }
    }
  }

  // Re-render whichever checklist this table belongs to (My Sites or a team
  // member's panel) without re-implementing each view's load path here.
  const refreshView = () => {
    if (typeof onRefresh === 'function') return onRefresh();
    return viewMySites();
  };

  // 2. Quick Uptime Check button listener
  containerEl.querySelectorAll('.btn-uptime-check').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      btn.classList.add('spinning');
      try {
        const resp = await POST('/api/master/check-uptime', {
          rowId: btn.dataset.rowId,
          url: btn.dataset.siteUrl,
          siteId: btn.dataset.siteId || undefined,
        });
        btn.classList.remove('spinning');
        if (resp.result?.status === 'unknown') {
          toast(`⚠️ Check skipped — ${resp.result.error || 'monitor error'}`, 'error', 6000);
          return;
        }
        const isUp = resp.result?.status === 'online';
        const dot = document.getElementById(`live-dot-${btn.dataset.rowId}`);
        if (dot) {
          dot.className = `live-network-icon ${isUp ? 'online' : 'offline'}`;
          dot.title = isUp ? `Website Online & Active (${resp.result?.responseTime || 0}ms)` : 'Website Down / Offline';
          dot.innerHTML = getSvg('network', 11);
        }
        toast(`${isUp ? 'Online' : 'Offline'} — ${shortUrl(btn.dataset.siteUrl, 24)}${resp.result?.responseTime ? ' (' + resp.result.responseTime + 'ms)' : ''}`, isUp ? 'success' : 'error');
      } catch (err) {
        btn.classList.remove('spinning');
        toast(err.message, 'error');
      }
    });
  });

  // 2b. Hide / restore one row. Dashboard-only: the sheet row and every value
  // stay where they are, so hiding never deletes history.
  containerEl.querySelectorAll('.toggle-hide-row-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      const nextHidden = btn.dataset.hidden !== '1';
      const okToChange = confirm(nextHidden
        ? 'Hide this row from the active checklist?\n\nThe Google Sheet row and all its data are kept. Restore it any time from the Hidden filter.'
        : 'Restore this row to the active checklist?');
      if (!okToChange) return;
      btn.disabled = true;
      try {
        const tr = btn.closest('tr');
        await PUT(`/api/master/daily-review/${id}`, {
          hidden: nextHidden,
          expectedUpdatedAt: tr?.dataset?.updatedAt || undefined,
        });
        toast(nextHidden ? 'Row hidden — all data kept' : 'Row restored to the checklist', 'success');
        await refreshView();
      } catch (err) {
        btn.disabled = false;
        toast(err.message, 'error');
      }
    });
  });

  // 3. Status change listener for live stat recalculation
  containerEl.querySelectorAll('.select-maint-compact, .select-maint').forEach(sel => {
    sel.addEventListener('change', () => {
      const row = sel.closest('tr');
      if (row) row.dataset.status = sel.value;
      recalcStats();
    });
  });

  // 4. Bulk Edit Dock functionality
  const dock = containerEl.querySelector('#bulk-dock') || $('bulk-dock');
  const countEl = containerEl.querySelector('#bulk-selected-count') || $('bulk-selected-count');
  const selectAll = containerEl.querySelector('.select-all-checkbox');
  const rowCheckboxes = containerEl.querySelectorAll('.row-checkbox');

  function updateDock() {
    const checked = containerEl.querySelectorAll('.row-checkbox:checked');
    if (countEl) countEl.textContent = checked.length;
    if (dock) {
      if (checked.length > 0) dock.classList.remove('hidden');
      else dock.classList.add('hidden');
    }
    if (selectAll) {
      const visibleBoxes = [...rowCheckboxes].filter(cb => {
        const tr = cb.closest('tr');
        return tr && !tr.classList.contains('hidden');
      });
      const checkedVisible = visibleBoxes.filter(cb => cb.checked).length;
      selectAll.checked = visibleBoxes.length > 0 && checkedVisible === visibleBoxes.length;
      selectAll.indeterminate = checkedVisible > 0 && checkedVisible < visibleBoxes.length;
    }
  }

  if (selectAll) {
    selectAll.addEventListener('change', () => {
      rowCheckboxes.forEach(cb => {
        const tr = cb.closest('tr');
        if (tr && !tr.classList.contains('hidden')) cb.checked = selectAll.checked;
      });
      updateDock();
    });
  }

  rowCheckboxes.forEach(cb => {
    cb.addEventListener('change', updateDock);
  });

  const clearBtn = containerEl.querySelector('#btn-clear-selection') || $('btn-clear-selection');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      rowCheckboxes.forEach(cb => cb.checked = false);
      updateDock();
    });
  }

  const applyBtn = containerEl.querySelector('#btn-apply-bulk') || $('btn-apply-bulk');
  if (applyBtn) {
    applyBtn.addEventListener('click', async () => {
      const checked = [...containerEl.querySelectorAll('.row-checkbox:checked')];
      if (!checked.length) return;
      const ids = checked.map(cb => cb.dataset.rowId);
      const maintVal = ($('bulk-maint-status') || {}).value;
      const reportVal = ($('bulk-report-status') || {}).value;
      const ga4Val = ($('bulk-ga4-status') || {}).value;

      if (!maintVal && !reportVal && !ga4Val) {
        toast('Please select a Maintenance, Report, or GA4 status to apply', 'warning');
        return;
      }

      const updates = {};
      if (maintVal) {
        updates.maintenanceStatus = maintVal;
        updates.maintenanceRaw = maintVal === 'completed' ? 'Completed'
          : maintVal === 'in_progress' ? 'In Progress'
          : maintVal === 'n/a' ? 'N/A'
          : 'To Do';
      }
      if (reportVal) {
        updates.reportSentStatus = reportVal;
        updates.reportSentRaw = reportVal === 'sent' ? 'Yes' : 'No';
      }
      if (ga4Val) {
        updates.ga4 = ga4Val;
      }

      applyBtn.disabled = true;
      applyBtn.textContent = 'Applying…';
      try {
        // Optimistic lock: send last-seen updatedAt per selected row. If any row
        // changed elsewhere, the server aborts the batch (409) without writing.
        const expectedUpdatedAtMap = {};
        containerEl.querySelectorAll('tr[data-id]').forEach(tr => {
          if (ids.includes(tr.dataset.id) && tr.dataset.updatedAt) expectedUpdatedAtMap[tr.dataset.id] = tr.dataset.updatedAt;
        });
        const res = await POST('/api/master/daily-review/batch', { ids, updates, expectedUpdatedAtMap });
        ids.forEach(id => {
          const row = containerEl.querySelector(`tr[data-id="${id}"]`);
          if (row) {
            if (updates.maintenanceStatus) {
              row.dataset.status = updates.maintenanceStatus;
              const sel = row.querySelector('.select-maint-compact, .select-maint');
              if (sel) sel.value = updates.maintenanceStatus;
            }
            if (updates.reportSentStatus) {
              const btn = row.querySelector('.btn-report-toggle');
              if (btn) {
                btn.className = `btn-report-toggle ${updates.reportSentStatus === 'sent' ? 'sent' : 'pending'}`;
                btn.dataset.status = updates.reportSentStatus;
                btn.textContent = updates.reportSentStatus === 'sent' ? '✓ Sent' : '✉ No';
              }
            }
            if (updates.ga4) {
              const ga4Sel = row.querySelector('.select-ga4-status');
              if (ga4Sel) {
                ga4Sel.value = updates.ga4;
                ga4Sel.className = `select-ga4-status ${/no|n\/a/i.test(updates.ga4) ? 'val-dim' : ''}`;
              }
            }
          }
        });
        const failedWrites = (Array.isArray(res && res.sheetSync) ? res.sheetSync : []).filter(s => !s.ok);
        if (failedWrites.length) {
          toast(`⚠ Bulk updated ${ids.length} sites, but ${failedWrites.length} Google Sheet write(s) failed — ${sheetSyncFailureText(failedWrites)}`, 'error', 9000);
        } else {
          toast(`⚡ Bulk updated ${ids.length} sites & synced to Google Sheets!`, 'success', 3500);
        }
        recalcStats();
        rowCheckboxes.forEach(cb => cb.checked = false);
        updateDock();
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        applyBtn.disabled = false;
        applyBtn.textContent = 'Apply Updates';
      }
    });
  }

  const bulkHideBtn = containerEl.querySelector('#btn-bulk-hide') || $('btn-bulk-hide');
  if (bulkHideBtn) {
    bulkHideBtn.addEventListener('click', async () => {
      const checked = [...containerEl.querySelectorAll('.row-checkbox:checked')];
      if (!checked.length) return;
      const okToHide = confirm(`Hide ${checked.length} selected row(s) from the active checklist?\n\nThe Google Sheet rows and all their data are kept. Restore them any time from the Hidden filter.`);
      if (!okToHide) return;
      const ids = checked.map(cb => cb.dataset.rowId);
      const expectedUpdatedAtMap = {};
      checked.forEach(cb => {
        const tr = cb.closest('tr');
        if (tr && tr.dataset.updatedAt) expectedUpdatedAtMap[cb.dataset.rowId] = tr.dataset.updatedAt;
      });
      bulkHideBtn.disabled = true;
      try {
        await POST('/api/master/daily-review/batch', { ids, updates: { hidden: true }, expectedUpdatedAtMap });
        toast(`Hidden ${ids.length} row(s) — all data kept`, 'success');
        await refreshView();
      } catch (err) {
        bulkHideBtn.disabled = false;
        toast(err.message, 'error');
      }
    });
  }

  const bulkRestoreBtn = containerEl.querySelector('#btn-bulk-restore') || $('btn-bulk-restore');
  if (bulkRestoreBtn) {
    bulkRestoreBtn.addEventListener('click', async () => {
      const checked = [...containerEl.querySelectorAll('.row-checkbox:checked')];
      if (!checked.length) return;
      // A site-deactivated row is hidden by the site's lifecycle status, not
      // by its own flag; restoring it here would be a no-op. Report those
      // separately instead of pretending they were restored.
      const restorable = checked.filter(cb => {
        const tr = cb.closest('tr');
        const btn = tr && tr.querySelector('.toggle-hide-row-btn');
        return btn && btn.dataset.hidden === '1';
      });
      const siteDeact = checked.length - restorable.length;
      if (!restorable.length) {
        toast('Selected row(s) are hidden because their site is deactivated — reactivate the site in Uptime Monitor to restore them.', 'warning', 6500);
        return;
      }
      const okToRestore = confirm(`Restore ${restorable.length} selected row(s) to the active checklist?${siteDeact ? `\n\n${siteDeact} site-deactivated row(s) will stay hidden until their site is reactivated.` : ''}`);
      if (!okToRestore) return;
      const ids = restorable.map(cb => cb.dataset.rowId);
      const expectedUpdatedAtMap = {};
      restorable.forEach(cb => {
        const tr = cb.closest('tr');
        if (tr && tr.dataset.updatedAt) expectedUpdatedAtMap[cb.dataset.rowId] = tr.dataset.updatedAt;
      });
      bulkRestoreBtn.disabled = true;
      try {
        await POST('/api/master/daily-review/batch', { ids, updates: { hidden: false }, expectedUpdatedAtMap });
        toast(`Restored ${ids.length} row(s)${siteDeact ? ` · ${siteDeact} site-deactivated skipped` : ''}`, 'success');
        await refreshView();
      } catch (err) {
        bulkRestoreBtn.disabled = false;
        toast(err.message, 'error');
      }
    });
  }

  const bulkUptimeBtn = containerEl.querySelector('#btn-bulk-uptime') || $('btn-bulk-uptime');
  if (bulkUptimeBtn) {
    bulkUptimeBtn.addEventListener('click', async () => {
      const checked = [...containerEl.querySelectorAll('.row-checkbox:checked')];
      if (!checked.length) return;
      bulkUptimeBtn.disabled = true;
      bulkUptimeBtn.textContent = `⏳ 0/${checked.length}`;
      let done = 0;
      for (const cb of checked) {
        try {
          const resp = await POST('/api/master/check-uptime', {
            rowId: cb.dataset.rowId,
            url: cb.dataset.url,
          });
          const isUp = resp.result?.status === 'online';
          const dot = document.getElementById(`live-dot-${cb.dataset.rowId}`);
          if (dot) {
            dot.className = `live-network-icon ${isUp ? 'online' : 'offline'}`;
            dot.title = isUp ? `Website Online & Active (${resp.result?.responseTime || 0}ms)` : 'Website Down / Offline';
            dot.innerHTML = getSvg('network', 11);
          }
        } catch { }
        done++;
        bulkUptimeBtn.textContent = `⏳ ${done}/${checked.length}`;
      }
      toast(`Completed live uptime check for ${checked.length} sites`, 'success');
      bulkUptimeBtn.disabled = false;
      bulkUptimeBtn.textContent = '↺ Check Uptime';
    });
  }

  // 5. GA4 inline status change listener
  containerEl.querySelectorAll('.select-ga4-status').forEach(sel => {
    sel.addEventListener('change', async (e) => {
      const rowId = sel.dataset.rowId;
      const value = sel.value;
      sel.className = `select-ga4-status ${/no|n\/a/i.test(value) ? 'val-dim' : ''}`;
      try {
        const tr = sel.closest('tr');
        await PUT(`/api/master/daily-review/${rowId}`, { ga4: value, expectedUpdatedAt: tr?.dataset?.updatedAt || undefined });
        toast('GA4 status updated', 'success');
      } catch (err) { toast(err.message, 'error'); }
    });
  });

  // 6. Domain Expiry edit button listener
  containerEl.querySelectorAll('.btn-edit-expiry').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const { siteId, url, current, rowId } = btn.dataset;
      openExpiryEditModal({ siteId, siteUrl: url, currentDate: current, rowId }, () => {
        refreshView();
      });
    });
  });

  // 7. Domain Expiry approval actions (Admin / Superadmin)
  containerEl.querySelectorAll('.btn-approve-expiry').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const reqId = btn.dataset.reqId;
      try {
        btn.disabled = true;
        await POST(`/api/master/domain-expiry-requests/${reqId}/resolve`, {
          action: 'approved',
          resolvedBy: S.userName || 'Admin'
        });
        toast('Domain expiration date approved & applied!', 'success');
        updateExpiryApprovalsBadge();
        if (isUserView) viewMySites();
        else if (activeUserId) loadUser(activeUserId);
      } catch (err) {
        toast(err.message, 'error');
        btn.disabled = false;
      }
    });
  });

  containerEl.querySelectorAll('.btn-reject-expiry').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const reqId = btn.dataset.reqId;
      try {
        btn.disabled = true;
        await POST(`/api/master/domain-expiry-requests/${reqId}/resolve`, {
          action: 'rejected',
          resolvedBy: S.userName || 'Admin'
        });
        toast('Domain expiration date change rejected', 'info');
        updateExpiryApprovalsBadge();
        if (isUserView) viewMySites();
        else if (activeUserId) loadUser(activeUserId);
      } catch (err) {
        toast(err.message, 'error');
        btn.disabled = false;
      }
    });
  });

  // 8. Open Notice Board listener
  containerEl.querySelectorAll('.btn-open-notices').forEach(btn => {
    btn.addEventListener('click', openNoticeBoardModal);
  });

  // 9. Columns toggle listener
  containerEl.querySelectorAll('#btn-toggle-columns, .btn-toggle-columns').forEach(btn => {
    btn.addEventListener('click', openColumnManagerModal);
  });
  // 10. Copy URL button listener
  containerEl.querySelectorAll(".btn-copy-url").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const u = btn.dataset.url;
      if (u) {
        navigator.clipboard.writeText(u).then(() => {
          btn.classList.add("copied");
          const origHtml = btn.innerHTML;
          btn.innerHTML = "<span style=\"font-size:10px;font-weight:700\">✓</span>";
          setTimeout(() => {
            btn.classList.remove("copied");
            btn.innerHTML = origHtml;
          }, 1500);
          toast("Copied " + u + " to clipboard", "info", 2000);
        }).catch(() => {
          toast(u, "info", 3000);
        });
      }
    });
  });
}

function openExpiryEditModal({ siteId, siteUrl, currentDate, rowId }, onSaved) {
  const isAdminOrSuper = S.role === 'admin' || S.role === 'superadmin';
  const cleanCurrent = currentDate ? currentDate.slice(0, 10) : '';

  openModal(`Domain Expiry: ${shortUrl(siteUrl, 28)}`, `
    <div style="font-size:12px;color:var(--text-muted);margin-bottom:14px;word-break:break-all">
      Site: <a href="${esc(siteUrl)}" target="_blank" style="color:var(--accent-2)">${esc(siteUrl)} ↗</a>
    </div>
    <div class="form-group" style="margin-bottom:16px">
      <label class="form-label" style="font-size:12.5px;font-weight:700">Domain Expiration Date</label>
      <input type="date" id="modal-expiry-date" class="form-input" value="${esc(cleanCurrent)}" style="background:var(--bg-surface-2);color:var(--text-primary);border-color:var(--border)" />
      <div style="font-size:11.5px;color:var(--text-secondary);margin-top:6px">
        ${isAdminOrSuper
      ? '⚡ As an Admin/Superadmin, changes apply immediately across the system.'
      : '⏳ As a Team Member, this change will be submitted to Admin/Superadmin for approval.'}
      </div>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:10px">
      <button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" id="btn-submit-expiry-change">
        ${isAdminOrSuper ? '✓ Save Expiry Date' : '📤 Submit for Approval'}
      </button>
    </div>
  `);

  const submitBtn = $('btn-submit-expiry-change');
  if (submitBtn) {
    submitBtn.addEventListener('click', async () => {
      const newDate = ($('modal-expiry-date').value || '').trim();
      if (!newDate) {
        toast('Please choose a valid expiration date', 'warning');
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = 'Saving…';
      try {
        if (isAdminOrSuper) {
          await POST('/api/master/domain-expiry-requests', {
            siteId,
            siteUrl,
            requestedDate: newDate,
            directApply: true,
          });
          toast('Domain expiration date updated!', 'success');
        } else {
          await POST('/api/master/domain-expiry-requests', {
            siteId,
            siteUrl,
            requestedDate: newDate,
            requestedBy: S.userId || '',
            requestedByName: S.userName || 'User',
          });
          toast('Submitted to Admin/Superadmin for approval!', 'success');
        }
        closeModal();
        updateExpiryApprovalsBadge();
        if (onSaved) onSaved();
      } catch (err) {
        toast(err.message, 'error');
        submitBtn.disabled = false;
        submitBtn.textContent = isAdminOrSuper ? '✓ Save Expiry Date' : '📤 Submit for Approval';
      }
    });
  }
}

async function viewAssignedSites(targetUserId) {
  if (!S.users || !S.users.length) {
    try {
      const res = await GET('/api/master/users');
      if (res && res.users) S.users = res.users;
    } catch {}
  }
  const targetUser = (S.users || []).find(u => u.id === targetUserId || u.name.toLowerCase() === String(targetUserId).toLowerCase());
  if (!targetUser) {
    mainEl.innerHTML = `<div class="empty-state"><p>Assigned team member not found.</p><button class="btn btn-primary btn-sm" onclick="navigate('my-sites')">Return to My Sites</button></div>`;
    return;
  }
  await viewMySites(null, targetUser);
}

// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: MY SITES (User)
// ═══════════════════════════════════════════════════════════════════════════════
async function viewMySites(preloadedRows = null, targetUserOverride = null) {
  if (!S.users || S.users.length === 0) {
    try {
      const res = await GET('/api/master/users');
      if (res && res.users) S.users = res.users;
    } catch {}
  }

  const isCoveringView = !!targetUserOverride;
  let effectiveUserId = targetUserOverride ? targetUserOverride.id : S.userId;
  let effectiveUserName = targetUserOverride ? targetUserOverride.name : S.userName;

  if (!isCoveringView) {
    // If S.userName is generic Superadmin/Admin or empty, resolve to authUser profile or first team member
    if (!S.userName || S.userName === 'Superadmin' || S.userName === 'Admin') {
      const activeUsers = (S.users || []).filter(u => u.active !== false);
      const selfMatch = activeUsers.find(u => u.id === (S.authUser && S.authUser.id)) ||
                        activeUsers.find(u => u.email && S.authUser && u.email.toLowerCase() === (S.authUser.email || '').toLowerCase()) ||
                        activeUsers.find(u => u.googleEmail && S.authUser && u.googleEmail.toLowerCase() === (S.authUser.email || S.authUser.googleEmail || '').toLowerCase()) ||
                        activeUsers.find(u => u.name && S.authUser && u.name.toLowerCase() === (S.authUser.name || '').toLowerCase()) ||
                        activeUsers[0];
      if (selfMatch) {
        S.userId = selfMatch.id;
        S.userName = selfMatch.name;
        effectiveUserId = selfMatch.id;
        effectiveUserName = selfMatch.name;
      }
    }
  }

  setPage('My Sites', `Assigned checklist for ${effectiveUserName || 'Team'}`);

  let rows = preloadedRows || [];
  if (!preloadedRows) {
    try {
      const queryParts = [];
      if (effectiveUserName && effectiveUserName !== 'All Team Sites') {
        queryParts.push(`user=${encodeURIComponent(effectiveUserName)}`);
      }
      if (effectiveUserId && effectiveUserName !== 'All Team Sites') {
        queryParts.push(`userId=${encodeURIComponent(effectiveUserId)}`);
      }
      if (currentActiveMonth) {
        queryParts.push(`month=${encodeURIComponent(currentActiveMonth)}`);
      }
      const qStr = queryParts.length ? `?${queryParts.join('&')}` : '';

      const data = await GET(`/api/master/daily-review${qStr}`);
      rows = data.rows || [];
    } catch (e) { toast(e.message, 'error'); }
  }

  // A hidden row still exists and still keeps its history; it just does not
  // count toward the active checklist. Site-deactivated rows are auto-hidden.
  const hiddenRows = rows.filter(isDailyRowHidden);
  const activeRows = rows.filter(r => !isDailyRowHidden(r));

  const completed = activeRows.filter(r => r.maintenanceStatus === 'completed').length;
  const inProgress = activeRows.filter(r => r.maintenanceStatus === 'in_progress').length;
  const na = activeRows.filter(r => r.maintenanceStatus === 'n/a').length;
  const pending = activeRows.filter(r => !['completed', 'in_progress', 'n/a'].includes(r.maintenanceStatus)).length;
  const counted = activeRows.length - na;
  const pct = counted ? Math.round(completed / counted * 100) : 0;

  // Keep the chosen filter across hide/restore re-renders, but never strand the
  // user on a Hidden view that no longer has anything in it.
  const validFilters = new Set(['', 'completed', 'in_progress', 'pending', 'n/a', 'cw', 'rm', 'hidden']);
  let initialFilter = validFilters.has(S.mySitesFilter) ? S.mySitesFilter : '';
  if (initialFilter === 'hidden' && hiddenRows.length === 0) initialFilter = '';
  if (activeRows.length === 0 && hiddenRows.length > 0) initialFilter = 'hidden';
  
  // Unified 3-mode active state
  const activeViewMode = S.mySitesMode === 'maintenance' ? 'maintenance' : (S.tableMode === 'full' ? 'full' : 'smart');
  const isSmart = activeViewMode === 'smart';
  const isMaint = activeViewMode === 'maintenance';

  const coveringNoticeHtml = isCoveringView ? `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;background:rgba(52,211,153, 0.06);border:1px solid rgba(52,211,153, 0.14);border-radius:var(--radius);margin-bottom:16px;flex-wrap:wrap">
      <div style="display:flex;align-items:center;gap:9px;font-size:13px;color:var(--text-primary)">
        <span style="font-size:16px">⚡</span>
        <span>Temporary Coverage: Viewing and managing <strong>${esc(effectiveUserName)}'s</strong> assigned site checklist.</span>
      </div>
      <button class="btn btn-secondary btn-sm" id="exit-coverage-btn" style="display:inline-flex;align-items:center;gap:6px;font-size:12px">
        ← Back to My Sites
      </button>
    </div>
  ` : '';

  mainEl.innerHTML = `
    <div class="fade-in">
      ${coveringNoticeHtml}
      <div class="stat-grid">
        <div class="stat-card accent"><div class="stat-value" id="stat-total">${activeRows.length}</div><div class="stat-label">Assigned Sites</div></div>
        <div class="stat-card success"><div class="stat-value" id="stat-completed">${completed}</div><div class="stat-label">Completed</div></div>
        <div class="stat-card warning"><div class="stat-value" id="stat-inprogress">${inProgress}</div><div class="stat-label">In Progress</div></div>
        <div class="stat-card danger"><div class="stat-value" id="stat-pending">${pending}</div><div class="stat-label">Pending Review</div></div>
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title" style="display:inline-flex;align-items:center;gap:7px">${getSvg('table', 14)} Daily Maintenance Checklist</span>
          <div class="card-actions">
            <span class="completion-pct-text" style="font-size:12px;font-weight:600;color:var(--text-secondary)">${pct}% Completed</span>
            <div class="progress-wrap" style="width:120px"><div class="progress-fill completion-progress-fill" style="width:${pct}%"></div></div>
            <div class="view-mode-toggle tip-below" id="table-mode-toggle" data-tooltip="Table view mode">
              <button class="btn btn-sm mode-btn ${activeViewMode === 'smart' ? 'active' : ''}" data-mode="smart" title="Smart Fit — compact 7-column view" style="display:inline-flex;align-items:center;gap:5px">${getSvg('zap', 11)} Smart Fit</button>
              <button class="btn btn-sm mode-btn ${activeViewMode === 'full' ? 'active' : ''}" data-mode="full" title="Full Spread — all 14 columns visible" style="display:inline-flex;align-items:center;gap:5px">${getSvg('columns', 11)} Full Spread</button>
              <button class="btn btn-sm mode-btn ${activeViewMode === 'maintenance' ? 'active' : ''}" data-mode="maintenance" title="Maintenance Mode — URL, company, status, ClickUp, sheet & account manager" style="display:inline-flex;align-items:center;gap:5px">${getSvg('shield', 11)} Maintenance Mode</button>
            </div>
            <button id="export-csv-btn" class="btn btn-secondary btn-sm" title="Export this checklist to CSV" style="display:inline-flex;align-items:center;gap:5px">
              ${getSvg('download', 12)} Export CSV
            </button>
          </div>
        </div>

        <div class="toolbar" style="padding:14px 18px 0;gap:10px;display:flex;align-items:center;flex-wrap:wrap">
          <div class="search-wrap" style="flex:1;max-width:320px;min-width:180px">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
            <input id="site-search" class="search-input" placeholder="Search URL, ClickUp, notes…">
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <span style="font-size:12px;font-weight:600;color:var(--text-secondary);white-space:nowrap">${getSvg('user', 12)} Team Member:</span>
            <select id="my-sites-user-select" class="form-select select-sm" style="font-size:12px;padding:4px 8px;border-radius:6px;min-width:140px;background:var(--bg-surface-2);color:var(--text-primary);border:1px solid var(--border)">
              <option value="all" ${effectiveUserName === 'All Team Sites' ? 'selected' : ''}>🌐 All Team Sites</option>
              ${(S.users || []).filter(u => u.active !== false).map(u => {
                const isCov = getAssignedCoveringUsers().some(cov => cov.id === u.id);
                const isSelected = (!['All Team Sites', 'Superadmin', 'Admin'].includes(effectiveUserName) && (effectiveUserId === u.id || (effectiveUserName && effectiveUserName.toLowerCase() === u.name.toLowerCase())));
                return `<option value="${u.id}" ${isSelected ? 'selected' : ''}>👤 ${esc(u.name)}${isCov ? ' (Assigned Coverage)' : ''}</option>`;
              }).join('')}
            </select>
          </div>
          <div style="display:flex;gap:5px;flex-wrap:wrap" id="quick-filter-chips">
            <button class="btn btn-secondary btn-sm chip-btn active" data-filter="">All (${activeRows.length})</button>
            <button class="btn btn-secondary btn-sm chip-btn" data-filter="completed">Completed (${completed})</button>
            <button class="btn btn-secondary btn-sm chip-btn" data-filter="in_progress">In Progress (${inProgress})</button>
            <button class="btn btn-secondary btn-sm chip-btn" data-filter="pending">Pending (${pending})</button>
            <button class="btn btn-secondary btn-sm chip-btn" data-filter="n/a">N/A (${na})</button>
            <button class="btn btn-secondary btn-sm chip-btn" data-filter="cw">CW</button>
            <button class="btn btn-secondary btn-sm chip-btn" data-filter="rm">RM</button>
            ${hiddenRows.length > 0 ? `<button class="btn btn-secondary btn-sm chip-btn" data-filter="hidden" title="Rows hidden from the active checklist — all data is kept">${getSvg('eyeOff', 11)} Hidden (${hiddenRows.length})</button>` : ''}
          </div>
        </div>

        <div class="table-wrap">
          <table class="${isMaint ? 'table-maint-mode' : (isSmart ? 'table-smart-fit' : 'table-full-spread')}">
            <thead>
              ${isMaint ? `
                <tr>
                  <th class="col-select" style="text-align:center">
                    <input type="checkbox" class="select-all-checkbox" title="Select all sites" />
                  </th>
                  <th class="col-url">Website URL</th>
                  <th class="col-company">Company</th>
                  <th class="col-maint">Maintenance Status</th>
                  <th class="col-clickup">ClickUp Link</th>
                  <th class="col-timetrack">ClickUp Time Track</th>
                  <th class="col-sheet">Website Sheet</th>
                  <th class="col-acm">Account Manager</th>
                  <th class="col-actions" style="text-align:right">Actions</th>
                </tr>
              ` : isSmart ? `
                <tr>
                  <th class="col-select" style="text-align:center">
                    <input type="checkbox" class="select-all-checkbox" title="Select all sites" />
                  </th>
                  <th class="col-url">Website &amp; Account</th>
                  <th class="col-maint">Maintenance &amp; Report</th>
                  <th class="col-links">Tasks &amp; Links</th>
                  <th class="col-integ">Integrations</th>
                  <th class="col-resp">Response</th>
                  <th class="col-actions" style="text-align:right">Actions</th>
                </tr>
              ` : `
                <tr>
                  <th style="width:36px;text-align:center">
                    <input type="checkbox" class="select-all-checkbox" title="Select all sites" />
                  </th>
                  <th>Website URL</th>
                  <th>Company</th>
                  <th>Maintenance</th>
                  <th>Report Sent</th>
                  <th>ClickUp Link</th>
                  <th>ClickUp Time Track</th>
                  <th>GA4 Report</th>
                  <th>Newsletter Mail</th>
                  <th>Form Submission Mail</th>
                  <th>Client Response</th>
                  <th>Booking Engine</th>
                  <th>Domain Expiry</th>
                  <th>Cloudflare</th>
                  <th>Actions</th>
                </tr>
              `}
            </thead>
            <tbody id="sites-tbody">
              ${rows.length > 0 ? rows.map((r, i) => isMaint ? maintSiteRow(r, i) : siteRow(r, i, isSmart ? 'smart' : 'full')).join('') : `
                <tr>
                  <td colspan="${isMaint ? 9 : (isSmart ? 7 : 14)}" style="text-align:center;padding:48px 20px;color:var(--text-secondary)">
                    <div style="font-size:32px;margin-bottom:12px">📋</div>
                    <div style="font-size:15px;font-weight:600;color:var(--text-primary);margin-bottom:6px">No checklist items found for ${esc(S.userName || 'this user')} (${esc(currentActiveMonth || 'this month')})</div>
                    <div style="font-size:13px;max-width:460px;margin:0 auto 16px;line-height:1.5">Switch team members using the dropdown above, view all team sites, or sync from Google Sheets to populate records.</div>
                    <div style="display:flex;gap:8px;justify-content:center">
                      <button class="btn btn-primary btn-sm" id="empty-view-all-btn">View All Team Sites</button>
                    </div>
                  </td>
                </tr>
              `}
            </tbody>
          </table>
        </div>

        <!-- Bulk Edit Sticky Dock -->
        <div class="bulk-dock hidden" id="bulk-dock">
          <div class="bulk-dock-count"><span id="bulk-selected-count">0</span> sites selected</div>
          <div class="bulk-dock-controls">
            <select class="form-select select-sm" id="bulk-maint-status" style="width:130px;background:var(--bg-surface-3);color:#fff;border-color:var(--border)">
              <option value="">— Maintenance —</option>
              <option value="completed">Completed</option>
              <option value="in_progress">In Progress</option>
              <option value="todo">To Do</option>
              <option value="n/a">N/A</option>
            </select>
            <select class="form-select select-sm" id="bulk-report-status" style="width:110px;background:var(--bg-surface-3);color:#fff;border-color:var(--border)">
              <option value="">— Report —</option>
              <option value="sent">Sent (Yes)</option>
              <option value="no">No</option>
            </select>
            <select class="form-select select-sm select-ga4-status" id="bulk-ga4-status" style="width:125px;border-radius:6px">
              <option value="">— GA4 Status —</option>
              <option value="Completed">Completed</option>
              <option value="In Progress">In Progress</option>
              <option value="Pending">Pending</option>
              <option value="No GA4 Tag">No GA4 Tag</option>
              <option value="N/A">N/A</option>
            </select>
            <button class="btn btn-primary btn-sm" id="btn-apply-bulk">Apply Updates</button>
            <button class="btn btn-secondary btn-sm" id="btn-bulk-hide" title="Hide selected rows — all data is kept and can be restored from the Hidden filter">${getSvg('eyeOff', 12)} Hide</button>
            <button class="btn btn-secondary btn-sm" id="btn-bulk-restore" title="Restore selected hidden rows">${getSvg('eye', 12)} Restore</button>
            <button class="btn btn-secondary btn-sm" id="btn-bulk-uptime" title="Check uptime for all selected sites">↺ Check Uptime</button>
            <button class="btn btn-ghost btn-sm" id="btn-clear-selection" title="Clear selection">✕</button>
          </div>
        </div>
      </div>
    </div>`;

  // Search + Filter Chips
  const tbody = $('sites-tbody');
  const allRows = [...tbody.querySelectorAll('tr')];
  let activeFilter = initialFilter;

  function applyFilter() {
    const q = ($('site-search').value || '').toLowerCase().trim();
    allRows.forEach(tr => {
      // If it's a detail row, toggle based on parent row
      if (tr.classList.contains('detail-accordion-row')) {
        const parentId = tr.dataset.parentId;
        const parentTr = tbody.querySelector(`tr[data-id="${parentId}"]:not(.detail-accordion-row)`);
        if (parentTr && parentTr.classList.contains('hidden')) {
          tr.classList.add('hidden');
        }
        return;
      }

      const url = tr.dataset.url || '';
      const status = tr.dataset.status || '';
      const text = tr.innerText.toLowerCase();
      const isHiddenRow = tr.dataset.hidden === '1';

      let matchFilter = activeFilter === 'hidden' ? isHiddenRow : !isHiddenRow;
      if (activeFilter === 'completed') matchFilter = !isHiddenRow && status === 'completed';
      else if (activeFilter === 'in_progress') matchFilter = !isHiddenRow && status === 'in_progress';
      else if (activeFilter === 'n/a') matchFilter = !isHiddenRow && status === 'n/a';
      else if (activeFilter === 'pending') matchFilter = !isHiddenRow && !['completed', 'in_progress', 'n/a'].includes(status);
      else if (activeFilter === 'cw') matchFilter = !isHiddenRow && text.includes('cw');
      else if (activeFilter === 'rm') matchFilter = !isHiddenRow && text.includes('rm');

      const matchQuery = !q || url.includes(q) || text.includes(q);
      const isVisible = matchFilter && matchQuery;
      tr.classList.toggle('hidden', !isVisible);

      // Hide corresponding detail row if parent is hidden
      const rowId = tr.dataset.id;
      const detailRow = $(`detail-row-${rowId}`);
      if (detailRow && !isVisible) detailRow.classList.add('hidden');
    });
  }

  $('site-search').addEventListener('input', applyFilter);

  document.querySelectorAll('#quick-filter-chips .chip-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#quick-filter-chips .chip-btn').forEach(b => b.classList.remove('btn-primary', 'active'));
      btn.classList.add('btn-primary', 'active');
      activeFilter = btn.dataset.filter;
      S.mySitesFilter = activeFilter;
      // A selection belongs to the rows the user can see. Clear it when the
      // filter changes so a row that becomes hidden can never be bulk-acted on
      // by accident.
      tbody.querySelectorAll('.row-checkbox:checked').forEach(cb => {
        cb.checked = false;
        cb.dispatchEvent(new Event('change', { bubbles: true }));
      });
      applyFilter();
    });
  });

  // Restore the selected chip after a re-render (e.g. after hiding a row).
  if (initialFilter) {
    document.querySelectorAll('#quick-filter-chips .chip-btn').forEach(b => {
      const on = b.dataset.filter === initialFilter;
      b.classList.toggle('active', on);
      b.classList.toggle('btn-primary', on);
    });
  }
  applyFilter();

  $('exit-coverage-btn')?.addEventListener('click', () => navigate('my-sites'));

  const mySitesUserSelect = $('my-sites-user-select');
  if (mySitesUserSelect) {
    mySitesUserSelect.addEventListener('change', () => {
      const val = mySitesUserSelect.value;
      if (val === 'all') {
        S.userName = 'All Team Sites';
        S.userId = null;
        try { localStorage.setItem('officeos_session', JSON.stringify({ role: S.role, userName: S.userName, userId: S.userId })); } catch {}
        navigate('my-sites');
      } else {
        const u = (S.users || []).find(x => x.id === val);
        if (u) {
          const isCovering = getAssignedCoveringUsers().some(cov => cov.id === u.id);
          if (isCovering) {
            navigate('assigned-sites-' + u.id);
            return;
          }
          S.userId = u.id;
          S.userName = u.name;
          try { localStorage.setItem('officeos_session', JSON.stringify({ role: S.role, userName: S.userName, userId: S.userId })); } catch {}
          navigate('my-sites');
        }
      }
    });
  }

  const emptyViewAllBtn = $('empty-view-all-btn');
  if (emptyViewAllBtn) {
    emptyViewAllBtn.addEventListener('click', () => {
      S.userName = 'All Team Sites';
      S.userId = null;
      try { localStorage.setItem('officeos_session', JSON.stringify({ role: S.role, userName: S.userName, userId: S.userId })); } catch {}
      viewMySites();
    });
  }

  // Unified Mode switcher (Smart Fit vs Full Spread vs Maintenance Mode)
  document.querySelectorAll('#table-mode-toggle .mode-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const mode = btn.dataset.mode;
      if (mode === 'maintenance') {
        S.mySitesMode = 'maintenance';
        S.tableMode = 'maintenance';
        try { localStorage.setItem('officeos_mysites_mode', 'maintenance'); } catch { }
      } else {
        S.mySitesMode = 'normal';
        S.tableMode = mode;
        try { 
          localStorage.setItem('officeos_mysites_mode', 'normal'); 
          localStorage.setItem('officeos_table_mode', mode);
        } catch { }
      }
      viewMySites(rows, isCoveringView ? targetUserOverride : null); // Instant 0ms switch without network re-fetch!
    });
  });

  // Export CSV
  $('export-csv-btn').addEventListener('click', () => {
    const filename = `Daily_Maintenance_${S.userName}_${new Date().toISOString().slice(0, 10)}.csv`;
    // Never export the hidden history into the active checklist by default.
    const exportRows = activeFilter === 'hidden' ? hiddenRows : activeRows;
    if (isMaint) exportMaintenanceCsv(exportRows, filename);
    else exportChecklistCsv(exportRows, filename);
  });

  // Status dropdown auto-save
  tbody.querySelectorAll('.status-select').forEach(sel => {
    sel.addEventListener('change', async e => {
      const { rowId, field } = e.target.dataset;
      const value = e.target.value;
      const normMap = { 'Completed': 'completed', 'In Progress': 'in_progress', 'To Do': 'todo', 'Pending': 'pending', 'N/A': 'n/a', 'Yes': 'sent', 'No': 'no' };
      const isMaint = field === 'maintenanceStatus' || field === 'maintenanceRaw';
      const statusKey = isMaint ? 'maintenanceStatus' : 'reportSentStatus';
      const rawKey = isMaint ? 'maintenanceRaw' : 'reportSentRaw';
      try {
        const tr = e.target.closest('tr');
        const res = await PUT(`/api/master/daily-review/${rowId}`, {
          [statusKey]: normMap[value] || value,
          [rawKey]: value,
          maintenanceStatus: isMaint ? (normMap[value] || value) : undefined,
          maintenanceRaw: isMaint ? value : undefined,
          expectedUpdatedAt: (rows.find(r => r.id === rowId) || {}).updatedAt || tr?.dataset?.updatedAt || undefined,
        });
        // The DB write just succeeded; the Google Sheet write is the step that can
        // fail. Report the REAL result instead of always claiming "synced".
        const failed = (Array.isArray(res && res.sheetSync) ? res.sheetSync : []).filter(s => !s.ok);
        if (failed.length) {
          toast(`⚠ Saved, but Google Sheet write failed — ${sheetSyncFailureText(failed)}`, 'error', 9000);
        } else if (isMaint) {
          const sheetVal = (value === 'Completed' || value === 'completed') ? 'Updated & Backup' : value;
          toast(`⚡ Status saved & synced to Google Sheet (${sheetVal})`, 'success', 3000);
        } else {
          toast('Status updated', 'success');
        }
      } catch (err) { toast(err.message, 'error'); }
    });
  });

  // Quick 1-click toggle for Report Sent
  tbody.querySelectorAll('.btn-report-toggle').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const { rowId, status } = btn.dataset;
      const newStatus = status === 'sent' ? 'no' : 'sent';
      const newRaw = newStatus === 'sent' ? 'Yes' : 'No';
      try {
        await PUT(`/api/master/daily-review/${rowId}`, {
          reportSentStatus: newStatus,
          reportSentRaw: newRaw
        });
        btn.dataset.status = newStatus;
        btn.className = `btn-report-toggle ${newStatus === 'sent' ? 'sent' : 'pending'}`;
        btn.textContent = newStatus === 'sent' ? '✉️ Sent' : '✉️ No';
        toast(`Report marked ${newRaw}`, 'success');
      } catch (err) { toast(err.message, 'error'); }
    });
  });

  // Toggle detail accordion
  tbody.querySelectorAll('.toggle-detail-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      const detailRow = $(`detail-row-${id}`);
      const parentTr = tbody.querySelector(`tr[data-id="${id}"]:not(.detail-accordion-row)`);
      if (detailRow) {
        const isHidden = detailRow.classList.contains('hidden');
        detailRow.classList.toggle('hidden', !isHidden);
        if (parentTr) parentTr.classList.toggle('active-row', isHidden);
        btn.innerHTML = isHidden ? getSvg('x', 11) : getSvg('eye', 11);
      }
    });
  });

  // Click on row to toggle detail accordion
  tbody.querySelectorAll('tr.smart-row').forEach(tr => {
    tr.addEventListener('click', (e) => {
      if (['A', 'BUTTON', 'SELECT', 'INPUT'].includes(e.target.tagName) || e.target.closest('button, a, select, input')) return;
      const id = tr.dataset.id;
      const detailRow = $(`detail-row-${id}`);
      const toggleBtn = tr.querySelector('.toggle-detail-btn');
      if (detailRow) {
        const isHidden = detailRow.classList.contains('hidden');
        detailRow.classList.toggle('hidden', !isHidden);
        tr.classList.toggle('active-row', isHidden);
        if (toggleBtn) toggleBtn.textContent = isHidden ? '🔼' : '👁️';
      }
    });
  });

  // Edit row buttons
  tbody.querySelectorAll('.edit-dr-row-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const r = rows.find(x => x.id === btn.dataset.id);
      if (r) editDailyReviewRowModal(r, () => viewMySites());
    });
  });

  initChecklistTable(mainEl, true, null, () => {
    // Keep Temporary Coverage on the same person's checklist after a hide,
    // restore, or expiry edit.
    return viewMySites(null, isCoveringView ? targetUserOverride : null);
  });
}

function exportChecklistCsv(rows, filename) {
  const headers = [
    '#', 'Website URL', 'Company', 'Maintenance', 'Maintenance Report Sent',
    'ClickUp Link', 'ClickUp Time Track', 'GA4 Report', 'Newsletter Mail', 'Form Submission Mail',
    'Client Response', 'Booking Engine', 'UPTimeRobot Monitoring', 'Cloudflare issues'
  ];

  const lines = [headers.map(h => `"${h}"`).join(',')];

  rows.forEach((r, idx) => {
    const row = [
      idx + 1,
      r.siteUrl || '',
      r.company || '',
      r.maintenanceRaw || r.maintenanceStatus || '',
      r.reportSentRaw || r.reportSentStatus || '',
      r.clickupLink || '',
      r.clickupTimeTrackUrl || '',
      r.ga4 || '',
      r.newsletterMail || '',
      r.formSubmissionMail || '',
      r.clientResponse || '',
      r.bookingLink || '',
      r.uptimeRobot || '',
      r.cloudflare || ''
    ];
    lines.push(row.map(val => `"${String(val).replace(/"/g, '""')}"`).join(','));
  });

  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  toast('📥 Checklist exported to CSV', 'success');
}

function exportMaintenanceCsv(rows, filename) {
  const headers = [
    'Website URL', 'Company', 'Maintenance Status', 'ClickUp Link', 'ClickUp Time Track',
    'Website Sheet', 'Account Manager'
  ];

  const lines = [headers.map(h => `"${h}"`).join(',')];

  rows.forEach(r => {
    const row = [
      r.siteUrl || '',
      r.siteAccount || r.company || '',
      r.maintenanceRaw || r.maintenanceStatus || '',
      r.clickupLink || '',
      r.clickupTimeTrackUrl || '',
      r.reportUrl || '',
      r.accountManager || ''
    ];
    lines.push(row.map(val => `"${String(val).replace(/"/g, '""')}"`).join(','));
  });

  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  toast('📥 Maintenance list exported to CSV', 'success');
}

/**
 * A row is hidden from the active checklist when the team hid that individual
 * row, or when its site was deactivated in the Uptime Monitor. Hiding is
 * dashboard-only: the sheet row and every value stay intact.
 */
function isDailyRowHidden(r) {
  if (!r) return false;
  if (r.hidden === true || r.hidden === 'true' || r.hidden === 1) return true;
  return String(r.siteStatus || '').toLowerCase().includes('deactiv');
}

function siteRow(r, i, mode = (S.tableMode || 'smart')) {
  // Build maintenance dropdown — maintenanceStatus (from month overlay) is the source of truth
  // maintenanceRaw may be "" for months where work hasn't started yet
  const _mStatus = (r.maintenanceStatus || '').toLowerCase();
  const _mRaw    = (r.maintenanceRaw || '').trim();
  const maintOpts = [
    { val: '',            label: '\u2014 Pending \u2014', sel: _mStatus === 'todo' || _mStatus === 'pending' || (!_mRaw && _mStatus !== 'completed' && _mStatus !== 'in_progress' && _mStatus !== 'n/a') },
    { val: 'Completed',   label: 'Completed',     sel: _mStatus === 'completed'   || _mRaw === 'Completed'   },
    { val: 'In Progress', label: 'In Progress',    sel: _mStatus === 'in_progress' || _mRaw === 'In Progress' },
    { val: 'To Do',       label: 'To Do',          sel: _mRaw === 'To Do' },
    { val: 'Pending',     label: 'Pending',         sel: _mRaw === 'Pending' },
    { val: 'N/A',         label: 'N/A',             sel: _mStatus === 'n/a' || _mRaw === 'N/A' },
  ].map(o => `<option value="${o.val}" ${o.sel ? 'selected' : ''}>${o.label}</option>`).join('');
  const sentOpts = ['Yes', 'No', 'To Do'].map(o =>
    `<option ${r.reportSentRaw === o ? 'selected' : ''}>${o}</option>`).join('');

  // 1. ClickUp Link
  const cuLink = r.clickupLink
    ? `<a href="${esc(r.clickupLink)}" target="_blank" class="btn-clickup" title="${esc(r.clickupLink)}">⚡ ClickUp</a>`
    : '<span class="dim-dash">—</span>';

  // 1b. ClickUp Time Track (CW "Maintenance time tracking ClickUp URL" column)
  const ttLink = r.clickupTimeTrackUrl
    ? `<a href="${esc(r.clickupTimeTrackUrl)}" target="_blank" class="btn-timetrack" title="${esc(r.clickupTimeTrackUrl)}">⏱ Time Track</a>`
    : '<span class="dim-dash">—</span>';

  // 2. GA4 Report (Interactive Status Dropdown matching custom design)
  const ga4Options = ['Completed', 'In Progress', 'Pending', 'No GA4 Tag', 'N/A'];
  const curGa4 = (r.ga4 || 'No GA4 Tag').trim();
  const isCustomGa4 = curGa4 && !ga4Options.some(o => o.toLowerCase() === curGa4.toLowerCase());
  const isDimGa4 = /no|n\/a/i.test(curGa4);
  const ga4SelectHtml = `
    <select class="select-ga4-status ${isDimGa4 ? 'val-dim' : ''}" data-row-id="${r.id}" title="GA4 Report Status">
      ${ga4Options.map(o => `<option value="${o}" ${curGa4.toLowerCase() === o.toLowerCase() ? 'selected' : ''}>${o}</option>`).join('')}
      ${isCustomGa4 ? `<option value="${esc(curGa4)}" selected>${esc(curGa4)}</option>` : ''}
    </select>
  `;

  // 3. Newsletter Mail
  let newsHtml = '<span class="dim-dash">—</span>';
  if (r.newsletterMail) {
    const isDim = /no|n\/a/i.test(r.newsletterMail);
    newsHtml = `<span class="cell-text-badge ${isDim ? 'badge-dim' : 'badge-purple'}" title="${esc(r.newsletterMail)}">${esc(r.newsletterMail)}</span>`;
  }

  // 4. Form Submission Mail
  let formHtml = '<span class="dim-dash">—</span>';
  if (r.formSubmissionMail) {
    const isDim = /no|n\/a/i.test(r.formSubmissionMail);
    formHtml = `<span class="cell-text-badge ${isDim ? 'badge-dim' : 'badge-accent'}" title="${esc(r.formSubmissionMail)}">${esc(r.formSubmissionMail)}</span>`;
  }

  // 5. Client Response
  let respHtml = '<span class="dim-dash">—</span>';
  if (r.clientResponse) {
    const isSuccess = /responded|yes|done/i.test(r.clientResponse);
    const isDim = /no|n\/a/i.test(r.clientResponse);
    respHtml = `<span class="cell-text-badge ${isSuccess ? 'badge-success' : isDim ? 'badge-dim' : 'badge-warning'}" title="${esc(r.clientResponse)}">${esc(r.clientResponse)}</span>`;
  }

  // 6. Booking Engine
  let bookHtml = '<span class="dim-dash">—</span>';
  if (r.bookingLink) {
    if (/^https?:\/\//i.test(r.bookingLink)) {
      bookHtml = `<a href="${esc(r.bookingLink)}" target="_blank" class="btn-booking" title="${esc(r.bookingLink)}">🍽️ Booking ↗</a>`;
    } else {
      const isYes = /yes/i.test(r.bookingLink);
      bookHtml = `<span class="cell-text-badge ${isYes ? 'badge-success' : 'badge-dim'}">${esc(r.bookingLink)}</span>`;
    }
  }

  // 7. Domain Expiry (Replaces UptimeRobot column)
  let expiryHtml = '<span class="dim-dash">—</span>';
  const cleanExp = r.domainExpiry ? r.domainExpiry.slice(0, 10) : '';
  if (r.domainExpiry) {
    let daysBadge = '';
    if (r.daysLeft !== null && r.daysLeft !== undefined) {
      if (r.daysLeft <= 0) {
        daysBadge = `<span class="badge-expiry-danger">EXPIRED</span>`;
      } else if (r.daysLeft <= 30) {
        daysBadge = `<span class="badge-expiry-danger">${r.daysLeft}d left</span>`;
      } else if (r.daysLeft <= 90) {
        daysBadge = `<span class="badge-expiry-warning">${r.daysLeft}d left</span>`;
      } else {
        daysBadge = `<span class="badge-expiry-safe">${r.daysLeft}d left</span>`;
      }
    }
    expiryHtml = `
      <div class="expiry-cell-grp" title="Domain Expiration: ${esc(cleanExp || 'Not set')}">
        ${daysBadge}
        <button class="btn-edit-expiry" data-row-id="${r.id}" data-site-id="${r.siteId || ''}" data-url="${esc(r.siteUrl)}" data-current="${esc(cleanExp)}" title="Edit expiration date (Current: ${esc(cleanExp || 'None')})">✏️</button>
      </div>
    `;
  } else {
    expiryHtml = `
      <div class="expiry-cell-grp" title="No expiration date set">
        <span class="dim-dash">—</span>
        <button class="btn-edit-expiry" data-row-id="${r.id}" data-site-id="${r.siteId || ''}" data-url="${esc(r.siteUrl)}" data-current="" title="Set expiration date">✏️</button>
      </div>
    `;
  }

  // Pending Expiry Approval Badge + Actions (Visible to Admin/Superadmin)
  if (r.pendingExpiryRequest) {
    const pr = r.pendingExpiryRequest;
    const isAdmin = S.role === 'admin' || S.role === 'superadmin';
    expiryHtml += `
      <div style="margin-top:4px;display:flex;align-items:center;gap:4px;flex-wrap:wrap">
        <span class="expiry-pending-pill" title="Proposed by ${esc(pr.requestedByName || 'User')}: ${esc(pr.requestedDate)}">
          ⏳ Req: ${esc(pr.requestedDate)}
        </span>
        ${isAdmin ? `
          <button class="btn-approve-expiry" data-req-id="${pr.id}" title="Approve date: ${esc(pr.requestedDate)}">✓</button>
          <button class="btn-reject-expiry" data-req-id="${pr.id}" title="Reject date">✕</button>
        ` : ''}
      </div>
    `;
  }

  // 8. Cloudflare Issues
  const isCfIssue = r.cloudflare && !/no/i.test(r.cloudflare) && r.cloudflare.trim() !== '';
  const cfHtml = isCfIssue
    ? `<span class="badge badge-danger" title="${esc(r.cloudflare)}">⚠️ Issue</span>`
    : `<span class="badge badge-success">✓ None</span>`;

  const isOnline = r.uptimeStatus === 'online';
  const isOffline = r.uptimeStatus === 'offline';
  const netSt = isOffline ? 'offline' : (isOnline ? 'online' : 'pending');
  const liveBall = `<span class="live-network-icon ${netSt}" id="live-dot-${r.id}" title="${isOffline ? 'Website Offline / Down' : (isOnline ? 'Website Active & Online' : 'Website Status: Unknown')}">${getSvg('network', 11)}</span>`;
  const co = (r.company || 'CW').trim();
  const isHidden = isDailyRowHidden(r);
  const isSiteDeact = String(r.siteStatus || '').toLowerCase().includes('deactiv');
  const hiddenBadge = isHidden
    ? `<span class="badge badge-dim badge-xs" title="${isSiteDeact ? 'Site deactivated in the Uptime Monitor — row hidden from the active checklist' : 'Hidden from the active checklist — all data is kept'}">${isSiteDeact ? 'Site Deactive' : 'Hidden'}</span>`
    : '';
  const hideBtn = isSiteDeact ? '' : `<button class="btn btn-ghost btn-sm toggle-hide-row-btn" data-id="${r.id}" data-hidden="${isHidden ? '1' : '0'}" title="${isHidden ? 'Restore this row to the active checklist' : 'Hide this row from the checklist (all data is kept)'}">${getSvg(isHidden ? 'eye' : 'eyeOff', 12)}</button>`;

  // Smart Fit Expiry Badge line
  let smartExpiryBadge = '';
  if (r.domainExpiry) {
    let dBadge = '';
    if (r.daysLeft !== null && r.daysLeft !== undefined) {
      if (r.daysLeft <= 0) {
        dBadge = '<span class="badge-expiry-danger badge-xs">EXPIRED</span>';
      } else if (r.daysLeft <= 30) {
        dBadge = '<span class="badge-expiry-danger badge-xs">' + r.daysLeft + 'd left</span>';
      } else if (r.daysLeft <= 90) {
        dBadge = '<span class="badge-expiry-warning badge-xs">' + r.daysLeft + 'd left</span>';
      } else {
        dBadge = '<span class="badge-expiry-safe badge-xs">' + r.daysLeft + 'd left</span>';
      }
    }
    smartExpiryBadge = `
      <div class="smart-expiry-line" title="Domain Expiration: ${esc(cleanExp || 'Not set')}">
        <span class="smart-expiry-pill">📅 Exp: <strong>${esc(cleanExp)}</strong></span>
        ${dBadge}
        <button class="btn-edit-expiry" data-row-id="${r.id}" data-site-id="${r.siteId || ''}" data-url="${esc(r.siteUrl)}" data-current="${esc(cleanExp)}" title="Edit expiration date (Current: ${esc(cleanExp)})">✏️</button>
      </div>
    `;
  } else {
    smartExpiryBadge = `
      <div class="smart-expiry-line" title="No expiration date set">
        <span class="smart-expiry-pill no-exp">📅 Exp: <span class="dim-dash">—</span></span>
        <button class="btn-edit-expiry" data-row-id="${r.id}" data-site-id="${r.siteId || ''}" data-url="${esc(r.siteUrl)}" data-current="" title="Set expiration date">✏️</button>
      </div>
    `;
  }

  if (r.pendingExpiryRequest) {
    const pr = r.pendingExpiryRequest;
    smartExpiryBadge += `
      <div class="smart-expiry-line" style="margin-top:2px">
        <span class="expiry-pending-pill" style="font-size:10px;padding:1px 5px" title="Proposed by ${esc(pr.requestedByName || 'User')}: ${esc(pr.requestedDate)}">⏳ Req: ${esc(pr.requestedDate)}</span>
      </div>
    `;
  }

  if (mode === 'smart') {
    return `
      <tr class="smart-row${isHidden ? ' is-hidden-row' : ''}" data-url="${esc((r.siteUrl || '').toLowerCase())}" data-status="${r.maintenanceStatus}" data-id="${r.id}" data-updated-at="${esc(r.updatedAt || '')}" data-hidden="${isHidden ? '1' : '0'}">
        <td class="col-select" style="text-align:center">
          <input type="checkbox" class="row-checkbox" data-row-id="${r.id}" data-url="${esc(r.siteUrl)}" data-company="${esc(co)}" />
        </td>
        <td class="col-url url-cell" data-col="url">
          <div class="site-identity-wrapper">
            <div class="site-identity-cell">
              ${liveBall}
              <span class="badge badge-${co.toLowerCase().includes('cw') ? 'cw' : 'rm'} badge-xs">${esc(co)}</span>
              ${hiddenBadge}
              <a href="${esc(r.siteUrl)}" target="_blank" class="site-domain-link" title="${esc(r.siteUrl)}">
                ${esc(shortUrl(r.siteUrl, 26))} <span class="ext-icon">↗</span>
              </a>
              <button class="btn-copy-url" data-url="${esc(r.siteUrl)}" title="Copy site URL to clipboard">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
              </button>
            </div>
            ${smartExpiryBadge}
          </div>
        </td>
        <td class="col-maint" data-col="maintenance">
          <div class="status-cell-grp">
            <select class="status-select select-maint-compact" data-row-id="${r.id}" data-field="maintenanceStatus">${maintOpts}</select>
            <button class="btn-report-toggle ${r.reportSentStatus === 'sent' ? 'sent' : 'pending'}" data-row-id="${r.id}" data-status="${r.reportSentStatus}" title="Click to toggle Report Sent">
              ${r.reportSentStatus === 'sent' ? '✓ Sent' : '✉ No'}
            </button>
          </div>
        </td>
        <td class="col-links" data-col="clickup">
          <div class="quick-links-grp">
            ${ttLink !== '<span class="dim-dash">—</span>' ? ttLink : ''}
            ${cuLink !== '<span class="dim-dash">—</span>' ? cuLink : ''}
            ${bookHtml !== '<span class="dim-dash">—</span>' ? bookHtml : ''}
            ${cuLink === '<span class="dim-dash">—</span>' && bookHtml === '<span class="dim-dash">—</span>' && ttLink === '<span class="dim-dash">—</span>' ? '<span class="dim-dash">—</span>' : ''}
          </div>
        </td>
        <td class="col-integ" data-col="ga4">
          <div class="integrations-pill-grp">
            <div class="integ-row integ-row-ga4">${ga4SelectHtml}</div>
            <div class="integ-row integ-row-mail">
              ${newsHtml !== '<span class="dim-dash">—</span>' ? newsHtml : ''}
              ${formHtml !== '<span class="dim-dash">—</span>' ? formHtml : ''}
            </div>
          </div>
        </td>
        <td class="col-resp" data-col="response">${respHtml}</td>
        <td class="col-actions" data-col="actions" style="text-align:right">
          <div class="actions-grp" style="justify-content:flex-end">
            ${hideBtn}
            <button class="btn btn-ghost btn-sm toggle-detail-btn" data-id="${r.id}" title="Show all 12 details" style="display:inline-flex;align-items:center;gap:4px">${getSvg('eye', 12)}</button>
            <button class="btn btn-ghost btn-sm edit-dr-row-btn" data-id="${r.id}" title="Edit row data" style="display:inline-flex;align-items:center;gap:4px">${getSvg('edit', 12)}</button>
          </div>
        </td>
      </tr>
      <tr class="detail-accordion-row hidden" id="detail-row-${r.id}" data-parent-id="${r.id}">
        <td colspan="7">
          <div class="row-detail-bento">
            <div class="detail-bento-card">
              <div class="dbc-head">🌐 Website &amp; Account</div>
              <div class="dbc-row"><span class="dbc-lbl">Full URL:</span> <a href="${esc(r.siteUrl)}" target="_blank" class="dbc-val">${esc(r.siteUrl)} ↗</a></div>
              <div class="dbc-row"><span class="dbc-lbl">Company:</span> <span class="badge badge-${co.toLowerCase().includes('cw') ? 'cw' : 'rm'}">${esc(co)} Maintenance</span></div>
              <div class="dbc-row"><span class="dbc-lbl">ClickUp:</span> ${r.clickupLink ? `<a href="${esc(r.clickupLink)}" target="_blank" class="btn-clickup">⚡ View Task ↗</a>` : '<span class="dim-dash">—</span>'}</div>
              <div class="dbc-row"><span class="dbc-lbl">Time Track:</span> ${r.clickupTimeTrackUrl ? `<a href="${esc(r.clickupTimeTrackUrl)}" target="_blank" class="btn-timetrack">⏱ Time Track ↗</a>` : '<span class="dim-dash">—</span>'}</div>
            </div>
            <div class="detail-bento-card">
              <div class="dbc-head">🛠️ Review &amp; Report</div>
              <div class="dbc-row"><span class="dbc-lbl">Maintenance:</span> <span class="badge badge-${r.maintenanceStatus === 'completed' ? 'success' : r.maintenanceStatus === 'in_progress' ? 'info' : r.maintenanceStatus === 'n/a' ? 'dim' : 'warning'}">${esc(r.maintenanceRaw || r.maintenanceStatus || 'Pending')}</span></div>
              <div class="dbc-row"><span class="dbc-lbl">Report Sent:</span> <span class="badge badge-${r.reportSentStatus === 'sent' ? 'success' : 'dim'}">${esc(r.reportSentRaw || r.reportSentStatus || 'No')}</span></div>
              <div class="dbc-row"><span class="dbc-lbl">Client Response:</span> <span class="dbc-val">${esc(r.clientResponse || '—')}</span></div>
            </div>
            <div class="detail-bento-card">
              <div class="dbc-head">📈 Analytics &amp; Comms</div>
              <div class="dbc-row"><span class="dbc-lbl">GA4 Report:</span> ${ga4SelectHtml}</div>
              <div class="dbc-row"><span class="dbc-lbl">Newsletter:</span> <span class="dbc-val">${esc(r.newsletterMail || '—')}</span></div>
              <div class="dbc-row"><span class="dbc-lbl">Form Mail:</span> <span class="dbc-val" title="${esc(r.formSubmissionMail)}">${esc(r.formSubmissionMail || '—')}</span></div>
            </div>
            <div class="detail-bento-card">
              <div class="dbc-head">🛡️ Health &amp; Domain</div>
              <div class="dbc-row"><span class="dbc-lbl">Domain Expiry:</span> ${expiryHtml}</div>
              <div class="dbc-row"><span class="dbc-lbl">Booking Engine:</span> ${r.bookingLink ? `<a href="${esc(r.bookingLink)}" target="_blank" class="btn-booking">🍽️ Booking ↗</a>` : '<span class="dim-dash">—</span>'}</div>
              <div class="dbc-row"><span class="dbc-lbl">Cloudflare:</span> ${cfHtml}</div>
              <div style="margin-top:6px;display:flex;justify-content:flex-end">
                <button class="btn btn-secondary btn-sm edit-dr-row-btn" data-id="${r.id}" style="display:inline-flex;align-items:center;gap:5px">${getSvg('edit', 12)} Edit Details</button>
              </div>
            </div>
          </div>
        </td>
      </tr>`;
  }

  // Full spreadsheet mode
  return `
    <tr class="${isHidden ? 'is-hidden-row' : ''}" data-url="${esc((r.siteUrl || '').toLowerCase())}" data-status="${r.maintenanceStatus}" data-id="${r.id}" data-hidden="${isHidden ? '1' : '0'}">
      <td style="color:var(--text-dim);font-size:11px;text-align:center">
        <input type="checkbox" class="row-checkbox" data-row-id="${r.id}" data-url="${esc(r.siteUrl)}" data-company="${esc(co)}" />
      </td>
      <td class="url-cell" data-col="url">
        <div class="site-identity-cell">
          ${liveBall}
          <a href="${esc(r.siteUrl)}" target="_blank" class="site-domain-link" title="${esc(r.siteUrl)}">${esc(shortUrl(r.siteUrl))} ↗</a>
          ${hiddenBadge}
          <button class="btn-copy-url" data-url="${esc(r.siteUrl)}" title="Copy website URL to clipboard">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
          </button>
        </div>
      </td>
      <td data-col="company"><span class="badge badge-${co.toLowerCase().includes('cw') ? 'cw' : 'rm'}">${esc(co)}</span></td>
      <td data-col="maintenance"><select class="status-select select-maint" data-row-id="${r.id}" data-field="maintenanceStatus">${maintOpts}</select></td>
      <td data-col="report"><select class="status-select select-sent" data-row-id="${r.id}" data-field="reportSentStatus">${sentOpts}</select></td>
      <td data-col="clickup">${cuLink}</td>
      <td data-col="timetrack">${ttLink}</td>
      <td data-col="ga4">${ga4SelectHtml}</td>
      <td data-col="newsletter">${newsHtml}</td>
      <td data-col="form">${formHtml}</td>
      <td data-col="response">${respHtml}</td>
      <td data-col="booking">${bookHtml}</td>
      <td data-col="expiry">${expiryHtml}</td>
      <td data-col="cloudflare">${cfHtml}</td>
      <td data-col="actions">
        ${hideBtn}
        <button class="btn btn-ghost btn-sm edit-dr-row-btn" data-id="${r.id}" title="Edit all columns" style="display:inline-flex;align-items:center;gap:5px">${getSvg('edit', 12)} Edit</button>
      </td>
    </tr>`;
}

// Maintenance-mode row (My Sites): URL, company, status, ClickUp, per-site sheet, account manager
function maintSiteRow(r, i) {
  const _mStatus = (r.maintenanceStatus || '').toLowerCase();
  const _mRaw    = (r.maintenanceRaw || '').trim();
  const maintOpts = [
    { val: '',            label: '\u2014 Pending \u2014', sel: _mStatus === 'todo' || _mStatus === 'pending' || (!_mRaw && _mStatus !== 'completed' && _mStatus !== 'in_progress' && _mStatus !== 'n/a') },
    { val: 'Completed',   label: 'Completed',     sel: _mStatus === 'completed'   || _mRaw === 'Completed'   },
    { val: 'In Progress', label: 'In Progress',    sel: _mStatus === 'in_progress' || _mRaw === 'In Progress' },
    { val: 'To Do',       label: 'To Do',          sel: _mRaw === 'To Do' },
    { val: 'Pending',     label: 'Pending',         sel: _mRaw === 'Pending' },
    { val: 'N/A',         label: 'N/A',             sel: _mStatus === 'n/a' || _mRaw === 'N/A' },
  ].map(o => `<option value="${o.val}" ${o.sel ? 'selected' : ''}>${o.label}</option>`).join('');

  // ClickUp link (same treatment as siteRow)
  const cuLink = r.clickupLink
    ? `<a href="${esc(r.clickupLink)}" target="_blank" class="btn-clickup" title="${esc(r.clickupLink)}">⚡ ClickUp</a>`
    : '<span class="dim-dash">—</span>';

  // ClickUp time-tracking link (CW "Maintenance time tracking ClickUp URL" column)
  const ttLink = r.clickupTimeTrackUrl
    ? `<a href="${esc(r.clickupTimeTrackUrl)}" target="_blank" class="btn-timetrack" title="${esc(r.clickupTimeTrackUrl)}">⏱ Time Track</a>`
    : '<span class="dim-dash">—</span>';

  // Individual website sheet link (CW/RM spreadsheet tab, named after the website URL)
  const sheetLink = r.reportUrl
    ? `<a href="${esc(r.reportUrl)}" target="_blank" class="btn-sheet" title="${esc(r.reportUrl)}">📊 Sheet ↗</a>`
    : '<span class="dim-dash">—</span>';

  // Account manager name from the CW/RM sheet (A/C Manager column)
  const acm = (r.accountManager || '').trim();
  const acmHtml = acm
    ? `<span class="cell-text-badge badge-accent" title="Account Manager: ${esc(acm)}">${esc(acm)}</span>`
    : '<span class="dim-dash">—</span>';

  const isOnline = r.uptimeStatus === 'online';
  const isOffline = r.uptimeStatus === 'offline';
  const netSt = isOffline ? 'offline' : (isOnline ? 'online' : 'pending');
  const liveBall = `<span class="live-network-icon ${netSt}" id="live-dot-${r.id}" title="${isOffline ? 'Website Offline / Down' : (isOnline ? 'Website Active & Online' : 'Website Status: Unknown')}">${getSvg('network', 11)}</span>`;
  const co = (r.siteAccount || r.company || 'CW').trim();
  const isHidden = isDailyRowHidden(r);
  const isSiteDeact = String(r.siteStatus || '').toLowerCase().includes('deactiv');
  const hiddenBadge = isHidden
    ? `<span class="badge badge-dim badge-xs" title="${isSiteDeact ? 'Site deactivated in the Uptime Monitor — row hidden from the active checklist' : 'Hidden from the active checklist — all data is kept'}">${isSiteDeact ? 'Site Deactive' : 'Hidden'}</span>`
    : '';
  const hideBtn = isSiteDeact ? '' : `<button class="btn btn-ghost btn-sm toggle-hide-row-btn" data-id="${r.id}" data-hidden="${isHidden ? '1' : '0'}" title="${isHidden ? 'Restore this row to the active checklist' : 'Hide this row from the checklist (all data is kept)'}">${getSvg(isHidden ? 'eye' : 'eyeOff', 12)}</button>`;

  return `
    <tr class="${isHidden ? 'is-hidden-row' : ''}" data-url="${esc((r.siteUrl || '').toLowerCase())}" data-status="${r.maintenanceStatus}" data-id="${r.id}" data-hidden="${isHidden ? '1' : '0'}">
      <td class="col-select" style="text-align:center">
        <input type="checkbox" class="row-checkbox" data-row-id="${r.id}" data-url="${esc(r.siteUrl)}" data-company="${esc(co)}" />
      </td>
      <td class="url-cell" data-col="url">
        <div class="site-identity-cell">
          ${liveBall}
          <span class="badge badge-${co.toLowerCase().includes('cw') ? 'cw' : 'rm'} badge-xs">${esc(co)}</span>
          ${hiddenBadge}
          <a href="${esc(r.siteUrl)}" target="_blank" class="site-domain-link" title="${esc(r.siteUrl)}">
            ${esc(shortUrl(r.siteUrl, 26))} <span class="ext-icon">↗</span>
          </a>
          <button class="btn-copy-url" data-url="${esc(r.siteUrl)}" title="Copy website URL to clipboard">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
          </button>
        </div>
      </td>
      <td data-col="company"><span class="badge badge-${co.toLowerCase().includes('cw') ? 'cw' : 'rm'}">${esc(co)}</span></td>
      <td data-col="maintenance"><select class="status-select select-maint" data-row-id="${r.id}" data-field="maintenanceStatus">${maintOpts}</select></td>
      <td data-col="clickup">${cuLink}</td>
      <td data-col="timetrack">${ttLink}</td>
      <td data-col="sheet">${sheetLink}</td>
      <td data-col="acm">${acmHtml}</td>
      <td data-col="actions" style="text-align:right">
        <div class="actions-grp" style="justify-content:flex-end">
          ${hideBtn}
          <button class="btn btn-ghost btn-sm edit-dr-row-btn" data-id="${r.id}" title="Edit row data" style="display:inline-flex;align-items:center;gap:4px">${getSvg('edit', 12)}</button>
        </div>
      </td>
    </tr>`;
}

function editDailyReviewRowModal(row, onSaved) {
  if (!row) return;
  const maintOptions = ['Completed', 'In Progress', 'To Do', 'Pending', 'N/A'].map(o =>
    `<option ${row.maintenanceRaw === o ? 'selected' : ''}>${o}</option>`).join('');
  const sentOptions = ['Yes', 'No', 'To Do'].map(o =>
    `<option ${row.reportSentRaw === o ? 'selected' : ''}>${o}</option>`).join('');
  const uptimeOptions = ['Yes', 'No'].map(o =>
    `<option ${(row.uptimeRobot || '').toLowerCase() === o.toLowerCase() ? 'selected' : ''}>${o}</option>`).join('');

  openModal(`Edit Review: ${shortUrl(row.siteUrl)}`, `
    <div style="font-size:12px;color:var(--accent-2);margin-bottom:12px;word-break:break-all">
      <a href="${esc(row.siteUrl)}" target="_blank" style="color:inherit">🌐 ${esc(row.siteUrl)}</a>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
      <div class="form-group">
        <label class="form-label">Company / Account</label>
        <input class="form-input" id="edr-company" value="${esc(row.company || 'CW')}">
      </div>
      <div class="form-group">
        <label class="form-label">Maintenance Status</label>
        <select class="form-select" id="edr-maint">${maintOptions}</select>
      </div>
      <div class="form-group">
        <label class="form-label">Report Sent</label>
        <select class="form-select" id="edr-sent">${sentOptions}</select>
      </div>
      <div class="form-group">
        <label class="form-label">ClickUp Task Link</label>
        <input class="form-input" id="edr-clickup" value="${esc(row.clickupLink || '')}" placeholder="https://app.clickup.com/t/...">
      </div>
      <div class="form-group">
        <label class="form-label">ClickUp Time Track</label>
        <input class="form-input" id="edr-timetrack" value="${esc(row.clickupTimeTrackUrl || '')}" placeholder="https://app.clickup.com/...time tracking sheet">
      </div>
      <div class="form-group">
        <label class="form-label">GA4 Report</label>
        <input class="form-input" id="edr-ga4" value="${esc(row.ga4 || '')}" placeholder="No GA4 Tag / link">
      </div>
      <div class="form-group">
        <label class="form-label">Newsletter Mail</label>
        <input class="form-input" id="edr-newsletter" value="${esc(row.newsletterMail || '')}" placeholder="MailChimp / email">
      </div>
      <div class="form-group">
        <label class="form-label">Form Submission Mail</label>
        <input class="form-input" id="edr-form" value="${esc(row.formSubmissionMail || '')}" placeholder="Recipient email / form name">
      </div>
      <div class="form-group">
        <label class="form-label">Client Response</label>
        <input class="form-input" id="edr-client-resp" value="${esc(row.clientResponse || '')}" placeholder="Client Responded / N/A">
      </div>
      <div class="form-group">
        <label class="form-label">Booking Engine</label>
        <input class="form-input" id="edr-booking" value="${esc(row.bookingLink || '')}" placeholder="OpenTable / Resy link / Yes / No">
      </div>
      <div class="form-group">
        <label class="form-label">UPTimeRobot Monitoring</label>
        <select class="form-select" id="edr-uptime">${uptimeOptions}</select>
      </div>
      <div class="form-group" style="grid-column: span 2">
        <label class="form-label">Cloudflare Issues</label>
        <input class="form-input" id="edr-cf" value="${esc(row.cloudflare || 'No')}" placeholder="No / Issue description">
      </div>
    </div>
  `, [
    { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
    {
      label: 'Save Changes', cls: 'btn btn-primary', onClick: async () => {
        const maintRaw = $('edr-maint').value;
        const sentRaw = $('edr-sent').value;
        const normMap = { 'Completed': 'completed', 'In Progress': 'in_progress', 'To Do': 'todo', 'Pending': 'pending', 'N/A': 'n/a', 'Yes': 'sent', 'No': 'no' };

        const updates = {
          company: $('edr-company').value.trim(),
          maintenanceRaw: maintRaw,
          maintenanceStatus: normMap[maintRaw] || 'pending',
          reportSentRaw: sentRaw,
          reportSentStatus: normMap[sentRaw] || 'no',
          clickupLink: $('edr-clickup').value.trim(),
          clickupTimeTrackUrl: $('edr-timetrack').value.trim(),
          ga4: $('edr-ga4').value.trim(),
          newsletterMail: $('edr-newsletter').value.trim(),
          formSubmissionMail: $('edr-form').value.trim(),
          clientResponse: $('edr-client-resp').value.trim(),
          bookingLink: $('edr-booking').value.trim(),
          uptimeRobot: $('edr-uptime').value,
          cloudflare: $('edr-cf').value.trim(),
        };

        try {
          await PUT(`/api/master/daily-review/${row.id}`, updates);
          toast('✅ Row updated successfully', 'success');
          closeModal();
          if (onSaved) onSaved();
        } catch (e) { toast(e.message, 'error'); }
      }
    }
  ]);
}

// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: MY TASKS — personal asks, requests and reminders
// ═══════════════════════════════════════════════════════════════════════════════
// A teammate can ask anyone for anything ("please check the mail"), pick the day,
// and optionally set a time. The receiver sees it in My Tasks with a nav badge,
// and at that time the open dashboard rings an alarm (toast + chime + browser
// notification). This is a SEPARATE store from ClickUp's `tasks` mirror, so a
// sheet sync can never wipe a hand-written ask.
const ASSIGN = {
  mine: [],
  sent: [],
  tab: 'mine',
  kind: 'task',
  ticker: null,
  inFlight: null,
  lastAt: 0,
  startedAt: 0,
  audio: null,
  fired: null,
};

const ASSIGN_FIRED_KEY = 'officeos_assign_fired_v1';

function _assignMe() {
  const au = S.authUser || {};
  return {
    id: au.id || S.userId || '',
    name: au.name || S.userName || 'You',
    role: au.role || S.role || 'user',
  };
}

/** Local calendar date, YYYY-MM-DD — "today" is the user's today, not UTC's. */
function _assignToday(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function _assignDateOf(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : _assignToday(d);
}

function _assignDayLabel(dateStr) {
  if (!dateStr) return 'someday';
  const today = _assignToday();
  if (dateStr === today) return 'Today';
  const t = new Date();
  t.setDate(t.getDate() + 1);
  if (dateStr === _assignToday(t)) return 'Tomorrow';
  const parsed = new Date(`${dateStr}T12:00:00`);
  if (Number.isNaN(parsed.getTime())) return dateStr;
  return parsed.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

function _assignChip(kind) {
  const k = kind === 'request' ? 'request' : kind === 'reminder' ? 'reminder' : 'task';
  const label = k === 'request' ? 'Request' : k === 'reminder' ? 'Reminder' : 'Task';
  return `<span class="mt-chip mt-chip--${k}">${label}</span>`;
}

function _assignEmpty(title, sub) {
  return `<div class="mt-empty">
    <div class="mt-empty-icon" aria-hidden="true">✓</div>
    <div><div class="mt-empty-title">${esc(title)}</div><div class="mt-empty-sub">${esc(sub)}</div></div>
  </div>`;
}

function _assignRow(a, mode) {
  const today = _assignToday();
  const late = a.status === 'open' && a.date && a.date < today;
  const done = a.status === 'done';
  const dismissed = a.status === 'dismissed';
  const who = mode === 'sent'
    ? `to <b>${esc(a.toUserName || 'someone')}</b>`
    : `from <b>${esc(a.fromUserName || 'a teammate')}</b>`;
  const statusChip = mode === 'sent'
    ? `<span class="mt-status mt-status--${esc(a.status || 'open')}">${done ? 'Done' : dismissed ? 'Dismissed' : 'Waiting'}</span>`
    : '';
  return `
    <div class="mt-row ${late ? 'is-late' : ''} ${done ? 'is-done' : ''} ${dismissed ? 'is-dismissed' : ''}" data-id="${esc(a.id)}">
      <div class="mt-row-time">${a.time ? esc(a.time) : '<span class="mt-anytime">Any time</span>'}</div>
      <div class="mt-row-body">
        <div class="mt-row-top">
          <span class="mt-row-title">${esc(a.title)}</span>
          ${_assignChip(a.kind)}
          ${statusChip}
        </div>
        <div class="mt-row-meta">${who} · ${esc(_assignDayLabel(a.date))}${late ? ' · <span class="mt-late">overdue</span>' : ''}</div>
        ${a.details ? `<div class="mt-row-note">${esc(a.details)}</div>` : ''}
      </div>
      <div class="mt-row-actions">
        ${mode === 'mine' && a.status === 'open' ? `
          <button type="button" class="mt-act mt-act--done" data-act="done" title="Mark done">✓ Done</button>
          ${(a.time || a.remindAt) ? `<button type="button" class="mt-act" data-act="snooze" title="Snooze 10 minutes">+10m</button>` : ''}
          <button type="button" class="mt-act mt-act--quiet" data-act="dismiss" title="Dismiss">✕</button>` : ''}
        ${mode === 'sent' && a.status === 'open' ? `<button type="button" class="mt-act mt-act--quiet" data-act="cancel" title="Cancel this ask">✕</button>` : ''}
      </div>
    </div>`;
}

function _assignListHtml(list, mode) {
  const today = _assignToday();
  if (mode === 'sent') {
    const rows = (list || []).slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    if (!rows.length) return _assignEmpty('Nothing sent yet', 'Ask someone above — it lands in their My Tasks.');
    return `<div class="mt-group"><div class="mt-group-head">Your asks <span>${rows.length}</span></div>${rows.map(a => _assignRow(a, 'sent')).join('')}</div>`;
  }

  const rows = (list || []).slice().sort((a, b) => {
    const ak = `${a.date || '9999-99-99'}T${a.time || '00:00'}`;
    const bk = `${b.date || '9999-99-99'}T${b.time || '00:00'}`;
    return ak.localeCompare(bk);
  });
  const open = rows.filter(a => a.status === 'open');
  const doneToday = rows.filter(a => a.status === 'done' && _assignDateOf(a.completedAt) === today);
  if (!open.length && !doneToday.length) {
    return _assignEmpty('Nothing for today', 'Ask someone above, or enjoy the quiet.');
  }
  const late = open.filter(a => a.date && a.date < today);
  const due = open.filter(a => a.date === today);
  const later = open.filter(a => !a.date || a.date > today);
  const group = (title, items, cls = '') => items.length
    ? `<div class="mt-group ${cls}"><div class="mt-group-head">${title} <span>${items.length}</span></div>${items.map(a => _assignRow(a, 'mine')).join('')}</div>`
    : '';
  return [
    group('Overdue', late, 'mt-group--late'),
    group('Today', due),
    group('Upcoming', later),
    group('Done today', doneToday.slice(0, 8), 'mt-group--done'),
    (!open.length ? `<div class="mt-clear">All clear for today ✓</div>` : ''),
  ].join('');
}

function _assignUpdateHero(list) {
  const today = _assignToday();
  const rows = list || ASSIGN.mine;
  const open = rows.filter(a => a.status === 'open');
  const late = open.filter(a => a.date && a.date < today).length;
  const due = open.filter(a => a.date === today).length + late;
  const done = rows.filter(a => a.status === 'done' && _assignDateOf(a.completedAt) === today).length;
  const set = (id, n) => { const el = $(id); if (el) el.textContent = String(n); };
  set('mt-stat-due', due);
  set('mt-stat-done', done);
  set('mt-stat-late', late);
  const tabCount = $('mt-tab-count');
  if (tabCount) tabCount.textContent = due ? String(due) : '';
  const sub = $('mt-hero-sub');
  if (sub) {
    sub.textContent = open.length
      ? `${open.length} open${due ? ` · ${due} for today` : ''}${late ? ` · ${late} overdue` : ''}`
      : 'Nothing open — enjoy the quiet.';
  }
}

function _assignFiredMap() {
  if (ASSIGN.fired) return ASSIGN.fired;
  try {
    ASSIGN.fired = new Map(Object.entries(JSON.parse(localStorage.getItem(ASSIGN_FIRED_KEY) || '{}')));
  } catch { ASSIGN.fired = new Map(); }
  return ASSIGN.fired;
}

function _assignFiredSave() {
  try {
    const m = _assignFiredMap();
    const cutoff = Date.now() - 7 * 864e5;
    for (const [id, at] of m) {
      const t = Date.parse(at);
      if (!t || t < cutoff) m.delete(id);
    }
    localStorage.setItem(ASSIGN_FIRED_KEY, JSON.stringify(Object.fromEntries(m)));
  } catch { }
}

/** Create/resume the audio context. Browsers only allow this after a gesture. */
function _assignPrimeAudio() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!ASSIGN.audio) ASSIGN.audio = new Ctx();
    if (ASSIGN.audio.state === 'suspended') ASSIGN.audio.resume();
  } catch { }
}

/** Three soft notes — a nudge, not a fire alarm. */
function _assignChime() {
  const ctx = ASSIGN.audio;
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') ctx.resume();
    const t0 = ctx.currentTime;
    [0, 0.2, 0.4].forEach((off, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = i === 1 ? 1046.5 : 880;
      g.gain.setValueAtTime(0.0001, t0 + off);
      g.gain.exponentialRampToValueAtTime(0.16, t0 + off + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + off + 0.18);
      o.connect(g).connect(ctx.destination);
      o.start(t0 + off);
      o.stop(t0 + off + 0.2);
    });
  } catch { }
}

function _assignFire(a) {
  const from = a.fromUserName ? ` · from ${a.fromUserName}` : '';
  toast(`⏰ ${a.title}${from}${a.time ? ` · ${a.time}` : ''}`, 'info', 15000);
  _assignChime();
  try {
    if ('Notification' in window && Notification.permission === 'granted') {
      const kind = a.kind === 'reminder' ? 'Reminder' : a.kind === 'request' ? 'Request' : 'Task';
      new Notification(`⏰ ${a.title}`, {
        body: `${kind} from ${a.fromUserName || 'a teammate'}${a.time ? ` at ${a.time}` : ''}`,
        icon: '/favicon.svg',
        tag: `officeos-ask-${a.id}`,
      });
    }
  } catch { }
}

/** Ring once per item per remindAt, across tabs (localStorage), never for history. */
function _assignAlarms(list) {
  const now = Date.now();
  const start = ASSIGN.startedAt || now;
  const firedMap = _assignFiredMap();
  let fired = 0;
  for (const a of list) {
    if (a.status !== 'open' || !a.remindAt) continue;
    const at = Date.parse(a.remindAt);
    if (!at || at > now) continue;
    if (firedMap.get(a.id) === a.remindAt) continue;
    firedMap.set(a.id, a.remindAt);
    if (at < start - 5 * 60_000) continue; // loaded a page with old asks: stay quiet
    _assignFire(a);
    if (++fired >= 3) break;
  }
  if (fired) _assignFiredSave();
}

/** Red count badge on the My Tasks nav item (due today + overdue). */
function applyAssignmentNavBadge(list) {
  const rows = Array.isArray(list) ? list : ASSIGN.mine;
  const today = _assignToday();
  const late = rows.filter(a => a.status === 'open' && a.date && a.date < today).length;
  const due = rows.filter(a => a.status === 'open' && a.date === today).length;
  const count = due + late;
  const nav = document.getElementById('nav-my-tasks');
  if (!nav) return;
  let badge = nav.querySelector('.nav-pill-badge[data-ask-badge]');
  if (!count) {
    if (badge) badge.remove();
    nav.removeAttribute('title');
    return;
  }
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'nav-pill-badge';
    badge.dataset.askBadge = '1';
    nav.appendChild(badge);
  }
  badge.textContent = String(count);
  badge.classList.toggle('nav-pill-badge--danger', late > 0);
  nav.title = `My Tasks — ${count} for today${late ? ` (${late} overdue)` : ''}`;
}

/** One poll: my open asks → badge, alarms, and a live list if the view is open. */
async function assignmentTick() {
  if (ASSIGN.inFlight) return ASSIGN.inFlight;
  if (!_assignMe().id) return null;
  ASSIGN.inFlight = (async () => {
    try {
      const data = await GET('/api/master/assignments?scope=mine&status=all&limit=200');
      const list = (data && data.assignments) || [];
      ASSIGN.mine = list;
      ASSIGN.lastAt = Date.now();
      applyAssignmentNavBadge(list);
      _assignAlarms(list);
      if (S.view === 'my-tasks' && ASSIGN.tab === 'mine') {
        const box = $('mt-list');
        if (box) {
          box.innerHTML = _assignListHtml(list, 'mine');
          _wireAssignRows();
        }
        _assignUpdateHero(list);
      }
      return list;
    } catch {
      return null;
    } finally {
      ASSIGN.inFlight = null;
    }
  })();
  return ASSIGN.inFlight;
}

function startAssignmentWatch() {
  ASSIGN.startedAt = Date.now();
  document.addEventListener('pointerdown', _assignPrimeAudio, { passive: true });
  assignmentTick();
  if (ASSIGN.ticker) return;
  // Timed asks must ring even when the tab is in the background — that is
  // exactly when an alarm earns its keep. Background timers are throttled to
  // about one a minute by the browser, which is the same cadence anyway.
  ASSIGN.ticker = setInterval(() => assignmentTick(), 60_000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - ASSIGN.lastAt > 30_000) assignmentTick();
  });
}

async function _assignSend() {
  const me = _assignMe();
  const toUserId = $('mt-to') && $('mt-to').value;
  const title = (($('mt-title') && $('mt-title').value) || '').trim();
  if (!title) { $('mt-title')?.focus(); toast('Write what you need first.', 'error'); return; }
  if (!toUserId) { toast('Pick a teammate.', 'error'); return; }
  const date = ($('mt-date') && $('mt-date').value) || _assignToday();
  const time = ($('mt-time') && $('mt-time').value) || '';
  const btn = $('mt-send');
  const label = btn ? btn.textContent : 'Send';
  if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
  _assignPrimeAudio();
  try {
    const r = await POST('/api/master/assignments', {
      toUserId, title, date, time, kind: ASSIGN.kind,
      details: ($('mt-details') && $('mt-details').value) || '',
    });
    const a = r.assignment;
    ASSIGN.sent.unshift(a);
    if (a.toUserId === me.id) ASSIGN.mine.push(a);
    $('mt-title').value = '';
    $('mt-details').value = '';
    $('mt-time').value = '';
    ASSIGN.tab = 'mine';
    document.querySelectorAll('#mt-tabs button[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === 'mine'));
    $('mt-list').innerHTML = _assignListHtml(ASSIGN.mine, 'mine');
    applyAssignmentNavBadge(ASSIGN.mine);
    _assignUpdateHero(ASSIGN.mine);
    _wireAssignRows();
    toast(`Sent to ${a.toUserName} · ${_assignDayLabel(date)}${time ? ` at ${time} — alarm set` : ''}`, 'success', 5000);
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
  }
}

function _wireAssignRows() {
  const box = $('mt-list');
  if (!box) return;
  box.querySelectorAll('.mt-row-actions button[data-act]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const row = btn.closest('.mt-row');
      const id = row && row.dataset.id;
      if (!id) return;
      const act = btn.dataset.act;
      const item = (ASSIGN.mine || []).find(a => a.id === id) || (ASSIGN.sent || []).find(a => a.id === id);
      if (!item) return;
      btn.disabled = true;
      try {
        if (act === 'done') {
          await PUT(`/api/master/assignments/${encodeURIComponent(id)}`, { status: 'done' });
          item.status = 'done';
          item.completedAt = new Date().toISOString();
          toast('Done ✓', 'success', 2000);
        } else if (act === 'dismiss') {
          await PUT(`/api/master/assignments/${encodeURIComponent(id)}`, { status: 'dismissed' });
          item.status = 'dismissed';
        } else if (act === 'snooze') {
          const r = await PUT(`/api/master/assignments/${encodeURIComponent(id)}`, { snoozeMinutes: 10 });
          item.remindAt = r.assignment.remindAt;
          item.snoozeCount = r.assignment.snoozeCount;
          item.status = 'open';
          _assignFiredMap().delete(id); // the new instant may ring again
          toast('Snoozed 10 minutes', 'info', 2500);
        } else if (act === 'cancel') {
          if (!confirm('Cancel this ask?')) { btn.disabled = false; return; }
          await DELETE(`/api/master/assignments/${encodeURIComponent(id)}`);
          ASSIGN.sent = ASSIGN.sent.filter(a => a.id !== id);
          toast('Cancelled', 'info', 2000);
        }
        $('mt-list').innerHTML = _assignListHtml(ASSIGN.tab === 'sent' ? ASSIGN.sent : ASSIGN.mine, ASSIGN.tab);
        applyAssignmentNavBadge(ASSIGN.mine);
        _assignUpdateHero(ASSIGN.mine);
        _wireAssignRows();
      } catch (e) {
        toast(e.message, 'error');
        btn.disabled = false;
      }
    });
  });
}

function _wireAssignView() {
  const seg = $('mt-kind-seg');
  if (seg) {
    seg.querySelectorAll('button[data-kind]').forEach(btn => {
      btn.addEventListener('click', () => {
        ASSIGN.kind = btn.dataset.kind;
        seg.querySelectorAll('button').forEach(b => b.classList.toggle('active', b === btn));
      });
    });
  }

  $('mt-quick-day')?.querySelectorAll('button[data-day]').forEach(btn => {
    btn.addEventListener('click', () => {
      const d = new Date();
      d.setDate(d.getDate() + Number(btn.dataset.day));
      $('mt-date').value = _assignToday(d);
      $('mt-quick-day').querySelectorAll('button').forEach(b => b.classList.toggle('active', b === btn));
    });
  });

  $('mt-alarms-btn')?.addEventListener('click', async () => {
    try {
      const p = await Notification.requestPermission();
      const b = $('mt-alarms-btn');
      if (p === 'granted') {
        toast('Alarms on — keep this dashboard open to hear them.', 'success', 5000);
        if (b) b.outerHTML = '<span class="mt-alarm-on">🔔 Alarms on</span>';
      } else {
        toast('Alarms stay silent in the tab; the badge still updates.', 'info', 5000);
      }
    } catch { }
  });

  $('mt-send')?.addEventListener('click', _assignSend);
  $('mt-title')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); _assignSend(); }
  });

  $('mt-tabs')?.querySelectorAll('button[data-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      ASSIGN.tab = btn.dataset.tab;
      $('mt-tabs').querySelectorAll('button').forEach(b => b.classList.toggle('active', b === btn));
      $('mt-list').innerHTML = _assignListHtml(ASSIGN.tab === 'sent' ? ASSIGN.sent : ASSIGN.mine, ASSIGN.tab);
      _wireAssignRows();
    });
  });

  _wireAssignRows();
}

async function viewMyTasks() {
  setPage('My Tasks', 'Ask anyone — it lands on their day. Set a time to ring an alarm.');
  const me = _assignMe();

  if (!S.users || !S.users.length) {
    try { const u = await GET('/api/master/users'); if (u && u.users) S.users = u.users; } catch { }
  }

  let mine = [];
  let sent = [];
  try {
    const [m, s] = await Promise.all([
      GET('/api/master/assignments?scope=mine&status=all&limit=200'),
      GET('/api/master/assignments?scope=sent&status=all&limit=200'),
    ]);
    mine = (m && m.assignments) || [];
    sent = (s && s.assignments) || [];
  } catch (e) { toast(e.message, 'error'); }
  ASSIGN.mine = mine;
  ASSIGN.sent = sent;
  ASSIGN.tab = 'mine';
  applyAssignmentNavBadge(mine);

  // ClickUp's mirrored work tasks are kept — folded away at the bottom so they
  // never crowd out the personal asks this page is actually for.
  let work = [];
  try {
    let wid = S.userId;
    let wname = S.userName;
    if (!wid || wname === 'Superadmin' || wname === 'Admin') {
      const au = S.authUser || {};
      if (au.id) { wid = au.id; wname = au.name; }
    }
    const qParts = [];
    if (wid && wname !== 'All Team Sites') qParts.push(`assigneeId=${encodeURIComponent(wid)}`);
    if (wname && wname !== 'All Team Sites') qParts.push(`user=${encodeURIComponent(wname)}`);
    const data = await GET(`/api/master/tasks${qParts.length ? '?' + qParts.join('&') : ''}`);
    work = data.tasks || [];
  } catch { }

  const today = _assignToday();
  const dateLabel = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  const users = (S.users || []).filter(u => u.active !== false && !u.mergedInto);
  const canNotify = 'Notification' in window;
  const alarmState = canNotify ? Notification.permission : 'unsupported';

  mainEl.innerHTML = `
    <div class="fade-in mt-page">
      <div class="mt-hero">
        <div class="mt-hero-copy">
          <div class="mt-kicker">MY DAY</div>
          <div class="mt-hero-title">${esc(dateLabel)}</div>
          <div class="mt-hero-sub" id="mt-hero-sub"></div>
        </div>
        <div class="mt-hero-stats">
          <div class="mt-stat"><b id="mt-stat-due">0</b><span>due today</span></div>
          <div class="mt-stat"><b id="mt-stat-done">0</b><span>done</span></div>
          <div class="mt-stat mt-stat--late"><b id="mt-stat-late">0</b><span>overdue</span></div>
        </div>
      </div>

      <div class="card mt-ask">
        <div class="mt-ask-head">
          <div class="mt-ask-title">Ask someone</div>
          <div class="mt-seg" id="mt-kind-seg">
            <button type="button" data-kind="task" class="active">Task</button>
            <button type="button" data-kind="request">Request</button>
            <button type="button" data-kind="reminder">Reminder</button>
          </div>
        </div>
        <div class="mt-ask-row">
          <label class="mt-field mt-field--to"><span>To</span>
            <select id="mt-to" class="form-select">
              ${users.map(u => `<option value="${esc(u.id)}"${u.id === me.id ? ' selected' : ''}>${esc(u.name)}${u.id === me.id ? ' (me)' : ''}</option>`).join('')}
            </select>
          </label>
          <label class="mt-field mt-field--what"><span>What</span>
            <input id="mt-title" class="form-input" maxlength="300" placeholder="e.g. Please check the morning mail" autocomplete="off">
          </label>
        </div>
        <div class="mt-ask-row mt-ask-row--when">
          <label class="mt-field mt-field--day"><span>Day</span>
            <input id="mt-date" type="date" class="form-input" value="${today}">
          </label>
          <div class="mt-quick-day" id="mt-quick-day">
            <button type="button" data-day="0" class="active">Today</button>
            <button type="button" data-day="1">Tomorrow</button>
          </div>
          <label class="mt-field mt-field--time"><span>Time <em>optional</em></span>
            <input id="mt-time" type="time" class="form-input">
          </label>
          <button class="btn btn-primary mt-send" id="mt-send">Send</button>
        </div>
        <input id="mt-details" class="form-input mt-details" maxlength="2000" placeholder="Add a note (optional)" autocomplete="off">
        <div class="mt-ask-foot">
          <span class="mt-hint">Add a time and their dashboard rings like an alarm.</span>
          ${alarmState === 'default' ? '<button type="button" class="mt-alarm-btn" id="mt-alarms-btn">🔔 Enable alarms</button>'
            : alarmState === 'granted' ? '<span class="mt-alarm-on">🔔 Alarms on</span>' : ''}
        </div>
      </div>

      <div class="mt-tabs" id="mt-tabs">
        <button type="button" data-tab="mine" class="active">For me <span id="mt-tab-count"></span></button>
        <button type="button" data-tab="sent">I sent</button>
        <span class="mt-tabs-me">${esc(me.name)}</span>
      </div>

      <div class="card mt-list-card">
        <div id="mt-list">${_assignListHtml(mine, 'mine')}</div>
      </div>

      <details class="card mt-work">
        <summary>Assigned work tasks <span class="mt-work-count">${work.length}</span><span class="mt-work-sub">ClickUp mirror</span></summary>
        <div class="table-wrap">
          <table class="table-smart-fit">
            <thead><tr><th>Task</th><th>Site</th><th>Type</th><th>Priority</th><th>Status</th><th>ClickUp</th></tr></thead>
            <tbody>${work.length ? work.map(t => `
              <tr>
                <td style="font-weight:500">${esc(t.taskName)}</td>
                <td class="url-cell"><a href="${esc(t.siteUrl)}" target="_blank">${esc(shortUrl(t.siteUrl))}</a></td>
                <td>${esc(t.taskType || '—')}</td>
                <td>${priorityBadge(t.priority)}</td>
                <td>${statusBadge(t.status)}</td>
                <td>${t.clickupLink ? `<a class="btn btn-ghost btn-sm" href="${esc(t.clickupLink)}" target="_blank">Open</a>` : '—'}</td>
              </tr>`).join('') : '<tr><td colspan="6" class="empty-state" style="text-align:center;padding:24px">No work tasks assigned.</td></tr>'}
            </tbody>
          </table>
        </div>
      </details>
    </div>`;

  _assignUpdateHero(mine);
  _wireAssignView();
}

// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: OVERVIEW (Admin/Superadmin)
// ═══════════════════════════════════════════════════════════════════════════════
async function viewOverview() {
  setPage('Overview', 'Team-wide snapshot');
  let stats = {}, summary = [];
  let sheetCredsData = { credentials: [] };
  let reportStatus = { rows: [], latestDate: null, today: '', count: 0, configured: false, freshness: {} };
  try {
    [stats, { summary }, sheetCredsData, reportStatus] = await Promise.all([
      GET('/api/master/stats'),
      GET(`/api/master/summary?month=${encodeURIComponent(currentActiveMonth || '')}`),
      GET(`/api/master/sheet-credentials?role=${S.role}&progress=1`).catch(() => ({ credentials: [] })),
      GET(`/api/master/report-status?role=${encodeURIComponent(S.role || '')}`).catch(() => ({ rows: [], latestDate: null, today: '', count: 0, configured: false, freshness: {} }))
    ]);
  } catch (e) { toast(e.message, 'error'); }

  const totalSites = summary.reduce((a, u) => a + u.total, 0);
  const totalDone = summary.reduce((a, u) => a + u.completed, 0);
  const overallPct = totalSites ? Math.round(totalDone / totalSites * 100) : 0;
  const connectedSheets = (sheetCredsData?.credentials || []).filter(c => c.active !== false);

  mainEl.innerHTML = `
    <div class="fade-in">
      <div class="stat-grid">
        <div class="stat-card accent"><div class="stat-value">${stats.totalSites || 0}</div><div class="stat-label">Total Sites</div></div>
        <div class="stat-card success"><div class="stat-value">${overallPct}%</div><div class="stat-label">Today's Completion</div></div>
        <div class="stat-card ${stats.urgentDomains > 0 ? 'danger' : 'success'}"><div class="stat-value">${stats.urgentDomains || 0}</div><div class="stat-label">Urgent Domains (≤30d)</div></div>
        <div class="stat-card info"><div class="stat-value">${stats.totalTasks || 0}</div><div class="stat-label">Open Tasks</div></div>
        <div class="stat-card success"><div class="stat-value">${stats.onlineSites || 0}</div><div class="stat-label">Sites Online</div></div>
        <div class="stat-card ${stats.offlineSites > 0 ? 'danger' : 'dim'}"><div class="stat-value">${stats.offlineSites || 0}</div><div class="stat-label">Sites Offline</div></div>
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">👥 Team Progress Today</span>
          <div class="card-actions">
            <span style="font-size:12px;color:var(--text-muted)">${totalDone}/${totalSites} sites completed</span>
          </div>
        </div>
        <div class="card-body" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px">
          ${summary.filter(u => u.total > 0).map(u => `
            <div class="user-progress-card">
              <div class="upc-top">
                <span class="upc-name">${esc(u.user)}</span>
                <span class="upc-pct">${u.pct}%</span>
              </div>
              <div class="progress-wrap" style="margin-bottom:8px"><div class="progress-fill" style="width:${u.pct}%"></div></div>
              <div class="upc-meta">
                <span>✅ ${u.completed} done</span>
                <span>🔄 ${u.inProgress} in progress</span>
                <span>📧 ${u.reportSent} sent</span>
              </div>
            </div>`).join('')}
        </div>
      </div>

      <div class="card" style="margin-top:20px">
        <div class="card-header" style="flex-wrap:wrap;gap:10px">
          <span class="card-title">📋 Daily Report Status</span>
          <div class="card-actions">
            ${reportStatus.configured ? `
              <span style="font-size:12px;color:var(--text-muted)">
                ${reportStatus.count} report(s) · latest ${reportStatus.latestDate ? esc(reportStatus.latestDate) : '—'}
                ${reportStatus.freshness?.updatedAt ? `· synced ${esc((reportStatus.freshness.updatedAt || '').slice(0, 16).replace('T', ' '))}` : ''}
              </span>` : '<span style="font-size:12px;color:var(--text-muted)">Report Automation feed not configured</span>'}
          </div>
        </div>
        <div class="card-body">
          ${reportStatus.configured && reportStatus.rows.length ? `
            <div class="table-wrap">
              <table class="table-smart-fit">
                <thead>
                  <tr><th>User</th><th>Latest Report</th><th>✅ Done</th><th>🔍 In Review</th><th>🔄 In Progress</th><th>⚠️ Overdue</th></tr>
                </thead>
                <tbody>
                  ${reportStatus.rows.map(r => `
                    <tr>
                      <td style="font-weight:500">${esc(r.user)}</td>
                      <td>
                        ${r.reportDate ? `${esc(r.reportDate)}` : '<span style="color:var(--text-muted)">no report</span>'}
                        ${r.reportDate === reportStatus.today ? ' <span class="badge badge-success" style="font-size:10.5px">today</span>' : ''}
                      </td>
                      <td>${r.submitted ? r.tasksDone : '<span style="color:var(--text-muted)">—</span>'}</td>
                      <td>${r.submitted ? r.inReview : '<span style="color:var(--text-muted)">—</span>'}</td>
                      <td>${r.submitted ? r.inProgress : '<span style="color:var(--text-muted)">—</span>'}</td>
                      <td>${r.submitted ? (r.overdueTasks > 0 ? `<span style="color:var(--danger, #e5484d)">${r.overdueTasks}</span>` : r.overdueTasks) : '<span style="color:var(--text-muted)">—</span>'}</td>
                    </tr>`).join('')}
                </tbody>
              </table>
            </div>` : (reportStatus.configured ? '<div class="empty-state" style="text-align:center;padding:24px">No daily reports in the log yet</div>' : '<div class="empty-state" style="text-align:center;padding:24px">Connect the Report Automation feed in <b>AI Settings → Report Feed</b> to see per-user daily statuses here.</div>')}
        </div>
      </div>

      ${connectedSheets.length ? `
        <div class="card" style="margin-top:20px">
          <div class="card-header" style="flex-wrap:wrap;gap:10px">
            <div style="display:flex;align-items:center;gap:8px">
              <span class="card-title" style="display:inline-flex;align-items:center;gap:8px;color:var(--text-primary)">
                ${getSvg('database', 16)} Connected Sheets Intelligence & Progress
              </span>
              <span class="badge badge-accent" style="font-size:11px">Live Sync</span>
            </div>
            <div class="card-actions">
              <span style="font-size:12px;color:var(--text-muted)">Tracking ${connectedSheets.length} active sheets</span>
              ${S.role === 'superadmin' ? '<button class="btn btn-ghost btn-sm" onclick="navigate(\'sheet-manager\')">Sheet Manager</button>' : ''}
            </div>
          </div>
          <div class="card-body" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:14px">
            ${connectedSheets.map(c => {
    const m = c.metrics || { total: 0, completed: 0, inProgress: 0, pending: 0, completionPct: 0 };
    return `
                <div class="overview-sheet-card">
                  <div class="osc-top">
                    <div class="osc-title-wrap">
                      <span class="osc-title">
                        ${getSvg('table', 14)} ${esc(c.title || c.label)}
                      </span>
                      <span class="osc-sub">${esc(c.tabName || 'Default')} · ${m.total.toLocaleString()} total items</span>
                    </div>
                    <span class="osc-pct">${m.completionPct}%</span>
                  </div>
                  <div class="osc-bar-wrap">
                    <div class="osc-bar-fill" style="width:${m.completionPct}%"></div>
                  </div>
                  <div class="osc-meta-row">
                    <span>${m.completed} Done · ${m.inProgress} In Progress · ${m.pending} Pending</span>
                    <span class="badge ${c.canEdit ? 'badge-success' : 'badge-dim'}" style="font-size:10.5px">
                      ${c.canEdit ? 'Can Edit' : 'View Only'}
                    </span>
                  </div>
                  <button class="osc-action-btn" onclick="navigate('custom-sheet-${c.id}')">
                    ${getSvg('table', 13)} Open Smart Dashboard →
                  </button>
                </div>
              `;
  }).join('')}
          </div>
        </div>
      ` : ''}
    </div>`;

  mainEl.querySelectorAll('.btn-open-notices').forEach(btn => btn.addEventListener('click', openNoticeBoardModal));
}


// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: ALL USERS (Admin/Superadmin)
// ═══════════════════════════════════════════════════════════════════════════════
let _persistedTeamView = 'directory';
let _persistedActiveMemberId = null;

async function viewAllUsers() {
  setPage('Team Progress & Website Assignments', 'Centralized directory of all websites, team assignments, and maintenance progress');

  let teamMainView = _persistedTeamView || 'directory'; // 'directory' (1st default view) | 'member-checklists' (existing view)
  let sites = [];
  let users = [];
  let summary = [];
  let dailyReviewRows = [];

  let selectedSiteIds = new Set();
  let dirSearch = '';
  let dirUserFilter = 'all'; // 'all' | 'unassigned' | userId
  let dirAcctFilter = 'all'; // 'all' | 'CW' | 'RM'
  let dirStatusFilter = 'all'; // 'all' | 'completed' | 'in_progress' | 'todo'
  let activeMemberId = _persistedActiveMemberId || null;

  async function loadData() {
    try {
      const [sData, uData, sumData, drData] = await Promise.all([
        GET('/api/master/sites'),
        GET('/api/master/users'),
        GET(`/api/master/summary?month=${encodeURIComponent(currentActiveMonth || '')}`),
        GET(`/api/master/daily-review?month=${encodeURIComponent(currentActiveMonth || '')}`).catch(() => ({ rows: [] }))
      ]);
      sites = sData.sites || [];
      users = uData.users || S.users || [];
      summary = sumData.summary || [];
      dailyReviewRows = drData.rows || [];
      if (!activeMemberId && summary.length) {
        activeMemberId = summary[0].userId;
      }
    } catch (e) {
      toast('Failed to load team data: ' + e.message, 'error');
    }
  }

  await loadData();

  function render() {
    if (teamMainView === 'directory') {
      renderTeamDirectory();
    } else {
      renderMemberChecklists();
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // VIEW 1: DEDICATED WEBSITES & ASSIGNEES DIRECTORY (1st Default Screen)
  // ══════════════════════════════════════════════════════════════════════════
  function renderTeamDirectory() {
    const userMap = new Map(users.map(u => [u.id, u]));
    // Assignment targets must be active users. Keep the full `users` list for
    // displaying existing assignments, but never offer a deactivated account
    // as a new assignee (the server enforces the same rule).
    const activeUsers = users.filter(u => u.active !== false);
    const q = dirSearch.toLowerCase().trim();

    // Map sites with assignees and daily-review status
    const siteItems = sites.map(s => {
      const assigned = (s.assignedUsers || []).map(uid => userMap.get(uid)).filter(Boolean);
      const dr = dailyReviewRows.find(r => r.siteId === s.id || (r.siteUrl && s.url && r.siteUrl.toLowerCase() === s.url.toLowerCase()));
      const maintStatus = dr?.maintenanceStatus || 'todo';
      const reportSent = dr?.reportSentStatus === 'sent' || dr?.reportSentRaw === 'Yes';
      return {
        site: s,
        assigned,
        dr,
        maintStatus,
        reportSent,
      };
    });

    const totalSites = siteItems.length;
    const assignedCount = siteItems.filter(it => it.assigned.length > 0).length;
    const unassignedCount = totalSites - assignedCount;
    const completedCount = siteItems.filter(it => it.maintStatus === 'completed').length;
    const overallPct = totalSites > 0 ? Math.round((completedCount / totalSites) * 100) : 0;

    // Filter sites
    const filtered = siteItems.filter(it => {
      // User filter
      if (dirUserFilter === 'unassigned') {
        if (it.assigned.length > 0) return false;
      } else if (dirUserFilter !== 'all') {
        if (!it.site.assignedUsers || !it.site.assignedUsers.includes(dirUserFilter)) return false;
      }

      // Account filter
      if (dirAcctFilter !== 'all' && (it.site.account || 'CW') !== dirAcctFilter) return false;

      // Status filter
      if (dirStatusFilter !== 'all' && it.maintStatus !== dirStatusFilter) return false;

      // Search query
      if (q) {
        const inUrl = (it.site.url || '').toLowerCase().includes(q);
        const inComp = (it.site.company || '').toLowerCase().includes(q);
        const inAssignees = it.assigned.some(u => (u.name || '').toLowerCase().includes(q));
        if (!inUrl && !inComp && !inAssignees) return false;
      }

      return true;
    });

    mainEl.innerHTML = `
      <div class="fade-in team-dir-container">
        <!-- Top Executive Header -->
        <div class="team-dir-header">
          <div>
            <div class="team-dir-title">
              <span>👥 Team Progress &amp; Website Assignments</span>
              <span class="dev-sync-tag">Live Sync</span>
            </div>
            <div class="team-dir-sub">
              View all websites and their assigned team members. Select multiple websites to assign or reassign them in bulk.
            </div>
          </div>

          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <button class="btn btn-primary" id="btn-add-multiple-sites-modal">
              <span>➕ Add Websites to Assignee</span>
            </button>
            <button class="btn btn-secondary" id="btn-goto-member-checklists" title="Open the per-member checklist spreadsheet">
              <span>👥 View Member Checklists &amp; Daily Review →</span>
            </button>
            <button class="btn btn-secondary btn-sm" id="btn-team-refresh" title="Refresh data">
              <span id="refresh-icon">🔄</span> Refresh
            </button>
          </div>
        </div>

        <!-- KPI Strip: Instant Team Context -->
        <div class="team-dir-kpis">
          <div class="team-dir-kpi">
            <span class="team-dir-kpi-lbl">Total Websites</span>
            <span class="team-dir-kpi-val">${totalSites}</span>
          </div>
          <div class="team-dir-kpi">
            <span class="team-dir-kpi-lbl">Assigned Sites</span>
            <span class="team-dir-kpi-val" style="color:var(--accent)">${assignedCount}</span>
          </div>
          <div class="team-dir-kpi" style="${unassignedCount > 0 ? 'border-color:rgba(245,158,11,0.4);background:rgba(245,158,11,0.04)' : ''}">
            <span class="team-dir-kpi-lbl">Unassigned Sites</span>
            <span class="team-dir-kpi-val" style="color:#f59e0b">${unassignedCount}</span>
          </div>
          <div class="team-dir-kpi">
            <span class="team-dir-kpi-lbl">Team Members</span>
            <span class="team-dir-kpi-val">${activeUsers.length}</span>
          </div>
          <div class="team-dir-kpi">
            <span class="team-dir-kpi-lbl">Maintenance Complete</span>
            <span class="team-dir-kpi-val" style="color:var(--success)">${completedCount} (${overallPct}%)</span>
          </div>
        </div>

        <!-- Filter & Search Toolbar -->
        <div class="team-dir-filter-bar">
          <div class="team-dir-filter-left">
            <!-- User Filter Chips -->
            <button class="site-tab-pill ${dirUserFilter === 'all' ? 'active' : ''}" data-ufilter="all">
              All Sites (${totalSites})
            </button>
            <button class="site-tab-pill pill-warn ${dirUserFilter === 'unassigned' ? 'active' : ''}" data-ufilter="unassigned" style="${unassignedCount > 0 ? 'border-color:#f59e0b;color:#f59e0b' : ''}">
              ⚠️ Unassigned (${unassignedCount})
            </button>
            ${activeUsers.map(u => {
              const uSiteCount = sites.filter(s => (s.assignedUsers || []).includes(u.id)).length;
              return `
                <button class="site-tab-pill ${dirUserFilter === u.id ? 'active' : ''}" data-ufilter="${u.id}">
                  ${esc(u.name)} (${uSiteCount})
                </button>`;
            }).join('')}
          </div>

          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <!-- Account Filter -->
            <select class="form-select" id="dir-acct-select" style="padding:4px 8px;font-size:12px;height:30px">
              <option value="all" ${dirAcctFilter === 'all' ? 'selected' : ''}>All Accounts</option>
              <option value="CW" ${dirAcctFilter === 'CW' ? 'selected' : ''}>CW</option>
              <option value="RM" ${dirAcctFilter === 'RM' ? 'selected' : ''}>RM</option>
            </select>

            <!-- Status Filter -->
            <select class="form-select" id="dir-status-select" style="padding:4px 8px;font-size:12px;height:30px">
              <option value="all" ${dirStatusFilter === 'all' ? 'selected' : ''}>All Status</option>
              <option value="completed" ${dirStatusFilter === 'completed' ? 'selected' : ''}>🟢 Completed</option>
              <option value="in_progress" ${dirStatusFilter === 'in_progress' ? 'selected' : ''}>🟡 In Progress</option>
              <option value="todo" ${dirStatusFilter === 'todo' ? 'selected' : ''}>⚪ To Do</option>
            </select>

            <!-- Search input -->
            <div class="search-bar" style="max-width:200px">
              <input id="dir-search-input" class="search-input" placeholder="Search site or assignee…" value="${esc(dirSearch)}">
            </div>

            ${(dirSearch || dirUserFilter !== 'all' || dirAcctFilter !== 'all' || dirStatusFilter !== 'all') ? `
              <button class="btn btn-ghost btn-sm" id="btn-dir-reset-filters" style="font-size:11px;padding:3px 7px" title="Reset all filters">
                ✕ Reset
              </button>
            ` : ''}
          </div>
        </div>

        <!-- Directory Table -->
        <div class="team-dir-table-wrap">
          <table class="team-dir-table">
            <thead>
              <tr>
                <th style="width:40px;text-align:center">
                  <input type="checkbox" id="dir-select-all" ${filtered.length > 0 && filtered.every(it => selectedSiteIds.has(it.site.id)) ? 'checked' : ''} title="Select all visible sites">
                </th>
                <th style="width:260px">Website URL</th>
                <th style="width:160px">Company</th>
                <th style="width:65px">Acct</th>
                <th>Assignee(s)</th>
                <th style="width:140px">Maintenance</th>
                <th style="width:90px">Report</th>
                <th style="width:120px;text-align:right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${filtered.length > 0 ? filtered.map(it => {
                const s = it.site;
                const isSelected = selectedSiteIds.has(s.id);
                return `
                  <tr class="${isSelected ? 'active-row' : ''}">
                    <td style="text-align:center">
                      <input type="checkbox" class="dir-site-checkbox" value="${s.id}" ${isSelected ? 'checked' : ''}>
                    </td>
                    <td>
                      <div style="font-weight:600;font-family:var(--font-mono);font-size:12.5px;color:var(--text-primary)">
                        ${esc(shortUrl(s.url, 38))}
                      </div>
                      <div style="font-size:11px;color:var(--text-muted)">
                        ${s.accountManager ? 'ACM: ' + esc(s.accountManager) : ''}
                        ${s.cms ? ' · ' + esc(s.cms) : ''}
                      </div>
                    </td>
                    <td style="color:var(--text-secondary);font-size:12px">
                      ${esc(s.company || '—')}
                    </td>
                    <td>
                      <span class="badge badge-${s.account === 'CW' ? 'cw' : 'rm'}">${esc(s.account || 'CW')}</span>
                    </td>
                    <td>
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                        ${it.assigned.length > 0 ? it.assigned.map(u => `
                          <button class="team-assignee-badge btn-quick-assign-site" data-site-id="${s.id}" title="Click to manage assignees for this website">
                            <span>👤</span>
                            <span>${esc(u.name)}</span>
                          </button>
                        `).join('') : `
                          <button class="team-assignee-badge unassigned btn-quick-assign-site" data-site-id="${s.id}" title="Click to assign team members">
                            <span>⚠️ Unassigned</span>
                            <span style="font-size:10px">+ Assign</span>
                          </button>
                        `}
                      </div>
                    </td>
                    <td>
                      ${statusBadge(it.maintStatus)}
                    </td>
                    <td>
                      <span class="badge badge-${it.reportSent ? 'success' : 'dim'}" style="font-size:11px">
                        ${it.reportSent ? '✓ Sent' : '✉ No'}
                      </span>
                    </td>
                    <td style="text-align:right">
                      <button class="btn btn-ghost btn-sm btn-quick-assign-site" data-site-id="${s.id}" title="Assign users to this site">
                        👤 Assign
                      </button>
                      <a href="${esc(s.url)}" target="_blank" class="btn btn-ghost btn-sm" style="padding:2px 6px;font-size:11px" title="Open website">
                        Open ↗
                      </a>
                    </td>
                  </tr>`;
              }).join('') : `
                <tr>
                  <td colspan="8" style="text-align:center;padding:48px 20px;color:var(--text-muted)">
                    <div style="font-size:28px;margin-bottom:8px">🔍</div>
                    <div>No websites match your current filters.</div>
                  </td>
                </tr>
              `}
            </tbody>
          </table>
        </div>

        <!-- Floating Bulk Assign Dock -->
        <div class="team-bulk-dock ${selectedSiteIds.size === 0 ? 'hidden' : ''}" id="team-bulk-dock">
          <div class="team-bulk-dock-count">
            <span>✓</span>
            <span><strong id="bulk-dock-num">${selectedSiteIds.size}</strong> websites selected</span>
          </div>

          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span style="font-size:12px;color:var(--text-muted)">Assign to:</span>
            <select class="form-select" id="dock-target-user" style="padding:4px 8px;font-size:12px;height:32px;background:var(--bg-surface-2);color:var(--text-primary);min-width:140px">
              <option value="">— Select Assignee —</option>
              ${activeUsers.map(u => `<option value="${u.id}">👤 ${esc(u.name)}</option>`).join('')}
            </select>

            <select class="form-select" id="dock-assign-mode" style="padding:4px 8px;font-size:12px;height:32px;background:var(--bg-surface-2);color:var(--text-primary)">
              <option value="add">➕ Add to Assignee</option>
              <option value="replace">🔁 Replace Assignees</option>
              <option value="remove">❌ Remove from Assignee</option>
            </select>

            <button class="btn btn-primary btn-sm" id="btn-apply-bulk-dock">
              Apply Assignment
            </button>

            <button class="btn btn-ghost btn-sm" id="btn-cancel-bulk-dock" style="color:var(--text-muted)">
              Cancel
            </button>
          </div>
        </div>
      </div>`;

    attachTeamDirectoryListeners();
  }

  function attachTeamDirectoryListeners() {
    // Switch to member checklists view
    $('btn-goto-member-checklists')?.addEventListener('click', () => {
      teamMainView = 'member-checklists'; _persistedTeamView = 'member-checklists';
      render();
    });

    // Refresh
    $('btn-team-refresh')?.addEventListener('click', async () => {
      const icon = $('refresh-icon');
      if (icon) icon.classList.add('rotating');
      toast('Refreshing websites and assignments...', 'info');
      await loadData();
      render();
    });

    // Add Multiple Websites to Assignee modal
    $('btn-add-multiple-sites-modal')?.addEventListener('click', () => {
      openAddMultipleWebsitesToAssigneeModal(null, async () => {
        await loadData();
        render();
      });
    });

    // User filter chips
    mainEl.querySelectorAll('.site-tab-pill[data-ufilter]').forEach(pill => {
      pill.addEventListener('click', () => {
        dirUserFilter = pill.dataset.ufilter;
        render();
      });
    });

    // Account & status dropdowns
    $('dir-acct-select')?.addEventListener('change', (e) => {
      dirAcctFilter = e.target.value;
      render();
    });
    $('dir-status-select')?.addEventListener('change', (e) => {
      dirStatusFilter = e.target.value;
      render();
    });

    // Search
    $('dir-search-input')?.addEventListener('input', (e) => {
      dirSearch = e.target.value;
      render();
    });

    // Reset filters
    $('btn-dir-reset-filters')?.addEventListener('click', () => {
      dirSearch = '';
      dirUserFilter = 'all';
      dirAcctFilter = 'all';
      dirStatusFilter = 'all';
      render();
    });

    // Checkboxes
    const selectAll = $('dir-select-all');
    if (selectAll) {
      selectAll.addEventListener('change', (e) => {
        const isChecked = e.target.checked;
        const visibleCheckboxes = mainEl.querySelectorAll('.dir-site-checkbox');
        visibleCheckboxes.forEach(cb => {
          cb.checked = isChecked;
          if (isChecked) selectedSiteIds.add(cb.value);
          else selectedSiteIds.delete(cb.value);
        });
        updateBulkDockState();
      });
    }

    mainEl.querySelectorAll('.dir-site-checkbox').forEach(cb => {
      cb.addEventListener('change', () => {
        if (cb.checked) selectedSiteIds.add(cb.value);
        else selectedSiteIds.delete(cb.value);
        updateBulkDockState();
      });
    });

    function updateBulkDockState() {
      const dock = $('team-bulk-dock');
      const numEl = $('bulk-dock-num');
      if (dock && numEl) {
        numEl.textContent = selectedSiteIds.size;
        dock.classList.toggle('hidden', selectedSiteIds.size === 0);
      }
    }

    // Bulk dock apply
    $('btn-apply-bulk-dock')?.addEventListener('click', async () => {
      const targetUserId = $('dock-target-user')?.value;
      const mode = $('dock-assign-mode')?.value || 'add';
      if (!targetUserId) {
        toast('Please select an assignee from the dropdown first', 'warning');
        return;
      }
      if (selectedSiteIds.size === 0) {
        toast('Please select at least one website', 'warning');
        return;
      }

      const user = users.find(u => u.id === targetUserId);
      const userName = user ? user.name : 'User';
      const siteIds = Array.from(selectedSiteIds);
      const modeLabel = mode === 'add' ? 'Assign' : mode === 'replace' ? 'Reassign' : 'Unassign';

      // Confirmation step before any change is written (explicit, cancellable).
      openModal(`${modeLabel} ${siteIds.length} ${siteIds.length === 1 ? 'website' : 'websites'} to ${esc(userName)}?`, `
        <div style="margin:4px 0 12px">
          <p style="margin:0 0 6px"><b>${siteIds.length}</b> record(s) will be updated.</p>
          <p style="margin:0;font-size:13px;color:var(--text-muted)">
            ${mode === 'add' ? `Add ${esc(userName)} to the assignees of ${siteIds.length} selected site(s). Existing assignees are kept.`
              : mode === 'replace' ? `Replace the assignees of ${siteIds.length} selected site(s) with ${esc(userName)}.`
              : `Remove ${esc(userName)} from ${siteIds.length} selected site(s).`}
          </p>
          <p style="margin:10px 0 0;font-size:12px;color:var(--text-muted)">This change is recorded in the audit log.</p>
        </div>`, [
        { label: 'Cancel', cls: 'btn btn-ghost', onClick: () => closeModal() },
        {
          label: `Confirm ${modeLabel}`,
          cls: 'btn btn-primary',
          id: 'btn-confirm-bulk-assign',
          onClick: async () => {
            closeModal();
            toast(`Assigning ${siteIds.length} websites to ${userName}...`, 'info');
            try {
              const res = await POST('/api/master/sites/bulk-assign', {
                siteIds,
                userIds: [targetUserId],
                mode,
                // Optimistic lock: last-seen updatedAt per selected site. If any
                // changed since this page loaded, the server rejects the whole
                // batch (409) instead of silently clobbering a concurrent edit.
                expectedUpdatedAtMap: Object.fromEntries(
                  siteIds.map(id => [id, (sites.find(s => s.id === id) || {}).updatedAt])
                    .filter(([, u]) => !!u)
                ),
              });
              if (res.success) {
                const parts = [`✅ ${res.assigned ?? res.count ?? 0} updated`];
                if (res.skipped > 0) parts.push(`${res.skipped} skipped`);
                if (res.failed > 0) parts.push(`${res.failed} failed`);
                toast(parts.join(' · '), 'success', 5000);
                selectedSiteIds.clear();
                await loadData();
                render();
              }
            } catch (err) {
              toast('Failed to bulk assign: ' + err.message, 'error');
            }
          },
        },
      ]);
    });

    $('btn-cancel-bulk-dock')?.addEventListener('click', () => {
      selectedSiteIds.clear();
      render();
    });

    // Quick assign on row
    mainEl.querySelectorAll('.btn-quick-assign-site').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const siteId = btn.dataset.siteId;
        const site = sites.find(s => s.id === siteId);
        if (site) {
          openQuickAssignSiteModal(site, async () => {
            await loadData();
            render();
          });
        }
      });
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // VIEW 2: MEMBER CHECKLISTS & DAILY REVIEW TABLE (Current View Preserved)
  // ══════════════════════════════════════════════════════════════════════════
  function renderMemberChecklists() {
    const tabs = summary.filter(u => u.total > 0);
    if (!tabs.length) {
      mainEl.innerHTML = `
        <div class="fade-in">
          <button class="btn btn-secondary btn-sm" id="btn-back-to-team-dir" style="margin-bottom:16px">
            ← Back to Websites &amp; Assignees Directory
          </button>
          <div class="empty-state"><div class="empty-icon">👥</div><p>No member checklist data synced yet.</p></div>
        </div>`;
      $('btn-back-to-team-dir')?.addEventListener('click', () => {
        teamMainView = 'directory'; _persistedTeamView = 'directory'; _persistedTeamView = 'directory';
        render();
      });
      return;
    }

    const currentTabUser = tabs.find(u => u.userId === activeMemberId) || tabs[0];
    activeMemberId = currentTabUser.userId;

    mainEl.innerHTML = `
      <div class="fade-in">
        <!-- Top Return Header -->
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;margin-bottom:16px;padding:12px 18px;background:var(--bg-surface);border:1px solid var(--border);border-radius:var(--radius-lg)">
          <div style="display:flex;align-items:center;gap:10px">
            <button class="btn btn-primary btn-sm" id="btn-back-to-team-dir">
              <span>← Back to Websites &amp; Assignees</span>
            </button>
            <span style="font-size:13px;font-weight:600;color:var(--text-primary)">
              Member Checklists &amp; Daily Review
            </span>
          </div>
          <button class="btn btn-secondary btn-sm" id="btn-assign-sites-to-user-top">
            ➕ Add Multiple Websites to ${esc(currentTabUser.user)}
          </button>
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:20px">
          ${tabs.map(u => `
            <button class="btn ${u.userId === activeMemberId ? 'btn-primary' : 'btn-secondary'} user-tab-btn" data-uid="${u.userId}" data-uname="${esc(u.user)}">
              ${esc(u.user)} <span class="badge badge-${u.pct >= 100 ? 'success' : u.pct > 50 ? 'info' : 'warning'}">${u.pct}%</span>
            </button>`).join('')}
        </div>
        <div id="user-sites-panel"></div>
      </div>`;

    $('btn-back-to-team-dir')?.addEventListener('click', () => {
      teamMainView = 'directory';
      render();
    });

    $('btn-assign-sites-to-user-top')?.addEventListener('click', () => {
      openAddMultipleWebsitesToAssigneeModal(currentTabUser.userId, async () => {
        await loadData();
        render();
      });
    });

    mainEl.querySelectorAll('.btn-open-notices').forEach(btn => btn.addEventListener('click', openNoticeBoardModal));

    mainEl.querySelectorAll('.user-tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        activeMemberId = btn.dataset.uid; _persistedActiveMemberId = btn.dataset.uid;
        mainEl.querySelectorAll('.user-tab-btn').forEach(b => {
          b.className = b.dataset.uid === activeMemberId ? 'btn btn-primary user-tab-btn' : 'btn btn-secondary user-tab-btn';
        });
        loadUser(btn.dataset.uid, btn.dataset.uname);
      });
    });

    loadUser(currentTabUser.userId, currentTabUser.user);
  }

  const _userRowsCache = new Map();
  async function loadUser(userId, userName) {
    const panel = $('user-sites-panel');
    if (!panel) return;
    const cacheKey = `${userId}_${currentActiveMonth}`;
    const cachedRows = _userRowsCache.get(cacheKey);
    // Only show loading placeholder if we have never loaded this user's data for this month
    if (!cachedRows) {
      panel.innerHTML = '<div class="empty-state"><div class="empty-icon">⏳</div><p>Loading…</p></div>';
    }
    try {
      const { rows } = await GET(`/api/master/daily-review?userId=${userId}&user=${encodeURIComponent(userName)}&month=${encodeURIComponent(currentActiveMonth || '')}`);
      _userRowsCache.set(cacheKey, rows);
      const u = summary.find(x => x.userId === userId) || {};
      const isSmart = S.tableMode !== 'full';
      panel.innerHTML = `
        <div class="card">
          <div class="card-header">
            <span class="card-title">🌐 ${esc(userName)}'s Assigned Sites (${rows.length})</span>
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
              <span class="user-pct-text" style="font-size:12px;color:var(--text-muted)">${u.pct || 0}% complete</span>
              <div class="progress-wrap" style="width:100px"><div class="progress-fill user-progress-fill" style="width:${u.pct || 0}%"></div></div>
              <div class="view-mode-toggle" id="user-table-mode-toggle">
                <button class="btn btn-sm mode-btn ${isSmart ? 'active' : ''}" data-mode="smart" title="Smart Fit 100vw - No horizontal scroll">⚡ Smart Fit</button>
                <button class="btn btn-sm mode-btn ${!isSmart ? 'active' : ''}" data-mode="full" title="Spreadsheet mode">📋 Full Spread</button>
              </div>
              <button class="btn btn-secondary btn-sm" id="btn-assign-sites-to-user">➕ Assign Websites</button>
            </div>
          </div>
          <div class="table-wrap">
            <table class="${isSmart ? 'table-smart-fit' : 'table-full-spread'}">
              <thead>
                ${isSmart ? `
                  <tr>
                    <th class="col-select" style="text-align:center">
                      <input type="checkbox" class="select-all-checkbox" title="Select all sites" />
                    </th>
                    <th class="col-url">Website &amp; Account</th>
                    <th class="col-maint">Maintenance &amp; Report</th>
                    <th class="col-links">Tasks &amp; Links</th>
                    <th class="col-integ">Integrations</th>
                    <th class="col-resp">Response</th>
                    <th class="col-actions" style="text-align:right">Actions</th>
                  </tr>
                ` : `
                  <tr>
                    <th style="width:36px;text-align:center">
                      <input type="checkbox" class="select-all-checkbox" title="Select all sites" />
                    </th>
                    <th>Website URL</th>
                    <th>Company</th>
                    <th>Maintenance</th>
                    <th>Report Sent</th>
                    <th>ClickUp Link</th>
                    <th>ClickUp Time Track</th>
                    <th>GA4 Report</th>
                    <th>Newsletter Mail</th>
                    <th>Form Submission Mail</th>
                    <th>Client Response</th>
                    <th>Booking Engine</th>
                    <th>Domain Expiry</th>
                    <th>Cloudflare</th>
                    <th>Actions</th>
                  </tr>
                `}
              </thead>
              <tbody id="user-sites-tbody">${rows.map((r, i) => siteRow(r, i, isSmart ? 'smart' : 'full')).join('')}</tbody>
            </table>
          </div>

          <!-- Bulk Edit Sticky Dock -->
          <div class="bulk-dock hidden" id="bulk-dock">
            <div class="bulk-dock-count"><span id="bulk-selected-count">0</span> sites selected</div>
            <div class="bulk-dock-controls">
              <select class="form-select select-sm" id="bulk-maint-status" style="width:130px;background:var(--bg-surface-3);color:#fff;border-color:var(--border)">
                <option value="">— Maintenance —</option>
                <option value="completed">Completed</option>
                <option value="in_progress">In Progress</option>
                <option value="todo">To Do</option>
                <option value="n/a">N/A</option>
              </select>
              <select class="form-select select-sm" id="bulk-report-status" style="width:110px;background:var(--bg-surface-3);color:#fff;border-color:var(--border)">
                <option value="">— Report —</option>
                <option value="sent">Sent (Yes)</option>
                <option value="no">No</option>
              </select>
              <select class="form-select select-sm select-ga4-status" id="bulk-ga4-status" style="width:125px;border-radius:6px">
                <option value="">— GA4 Status —</option>
                <option value="Completed">Completed</option>
                <option value="In Progress">In Progress</option>
                <option value="Pending">Pending</option>
                <option value="N/A">N/A</option>
              </select>
              <select class="form-select select-sm select-newsletter-status" id="bulk-newsletter-status" style="width:125px;border-radius:6px">
                <option value="">— Newsletter —</option>
                <option value="Completed">Completed</option>
                <option value="In Progress">In Progress</option>
                <option value="Pending">Pending</option>
                <option value="N/A">N/A</option>
              </select>
              <button class="btn btn-primary btn-sm" id="bulk-apply-btn">Apply</button>
              <button class="btn btn-ghost btn-sm" id="bulk-clear-btn" style="color:#8a8f98">Cancel</button>
            </div>
          </div>
        </div>`;

      // Mode toggles
      panel.querySelectorAll('#user-table-mode-toggle .mode-btn').forEach(b => {
        b.addEventListener('click', () => {
          S.tableMode = b.dataset.mode;
          loadUser(userId, userName);
        });
      });

      // Wire up Assign Websites button
      const assignBtn = $('btn-assign-sites-to-user');
      if (assignBtn) {
        assignBtn.addEventListener('click', () => {
          openAddMultipleWebsitesToAssigneeModal(userId, () => loadUser(userId, userName));
        });
      }

      // Wire up edit buttons
      panel.querySelectorAll('.edit-dr-row-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const r = rows.find(x => x.id === btn.dataset.id);
          if (r) editDailyReviewRowModal(r, () => loadUser(userId, userName));
        });
      });

      // Quick toggle for Report Sent
      panel.querySelectorAll('.btn-report-toggle').forEach(btn => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const { rowId, status } = btn.dataset;
          const newStatus = status === 'sent' ? 'no' : 'sent';
          const newRaw = newStatus === 'sent' ? 'Yes' : 'No';
          try {
            await PUT(`/api/master/daily-review/${rowId}`, {
              reportSentStatus: newStatus,
              reportSentRaw: newRaw
            });
            btn.dataset.status = newStatus;
            btn.className = `btn-report-toggle ${newStatus === 'sent' ? 'sent' : 'pending'}`;
            btn.textContent = newStatus === 'sent' ? '✓ Sent' : '✉ No';
            toast(`Report marked ${newRaw}`, 'success');
          } catch (err) { toast(err.message, 'error'); }
        });
      });

      // Toggle detail accordion
      panel.querySelectorAll('.toggle-detail-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const id = btn.dataset.id;
          const detailRow = $(`detail-row-${id}`);
          const parentTr = panel.querySelector(`tr[data-id="${id}"]:not(.detail-accordion-row)`);
          if (detailRow) {
            const isHidden = detailRow.classList.contains('hidden');
            detailRow.classList.toggle('hidden', !isHidden);
            if (parentTr) parentTr.classList.toggle('active-row', isHidden);
            btn.textContent = isHidden ? '🔼' : '👁️';
          }
        });
      });

      panel.querySelectorAll('tr.smart-row').forEach(tr => {
        tr.addEventListener('click', (e) => {
          if (['A', 'BUTTON', 'SELECT', 'INPUT'].includes(e.target.tagName) || e.target.closest('button, a, select, input')) return;
          const id = tr.dataset.id;
          const detailRow = $(`detail-row-${id}`);
          const toggleBtn = tr.querySelector('.toggle-detail-btn');
          if (detailRow) {
            const isHidden = detailRow.classList.contains('hidden');
            detailRow.classList.toggle('hidden', !isHidden);
            tr.classList.toggle('active-row', isHidden);
            if (toggleBtn) toggleBtn.textContent = isHidden ? '🔼' : '👁️';
          }
        });
      });

      panel.querySelectorAll('.status-select').forEach(sel => {
        sel.addEventListener('change', async e => {
          const { rowId, field } = e.target.dataset;
          const value = e.target.value;
          const normMap = { 'Completed':'completed','In Progress':'in_progress','To Do':'todo','Pending':'pending','N/A':'n/a','Yes':'sent','No':'no' };
          try {
            const isMaint = field === 'maintenanceStatus' || field === 'maintenanceRaw';
            await PUT(`/api/master/daily-review/${rowId}`, {
              [field]: normMap[value] || value,
              [field + 'Raw']: value,
              maintenanceStatus: isMaint ? (normMap[value] || value) : undefined,
              maintenanceRaw: isMaint ? value : undefined,
            });
            if (isMaint) {
              const sheetVal = (value === 'Completed' || value === 'completed') ? 'Updated & Backup' : value;
              toast(`⚡ Status saved & synced to Google Sheets (${sheetVal})`, 'success', 3000);
            } else {
              toast('⚡ Status saved & synced to Google Sheets', 'success', 3000);
            }
          } catch (err) { toast(err.message, 'error'); }
        });
      });

      initChecklistTable(panel, false, userId, () => loadUser(userId, userName));
    } catch (e) {
      panel.innerHTML = `<div class="card" style="padding:20px;color:var(--danger)">Failed to load: ${esc(e.message)}</div>`;
    }
  }

  // Initial render
  render();
}

// ══════════════════════════════════════════════════════════════════════════════
// MODAL: ADD MULTIPLE WEBSITES TO AN ASSIGNEE
// ══════════════════════════════════════════════════════════════════════════
async function openAddMultipleWebsitesToAssigneeModal(preselectedUserId, onSaved) {
  let sites = [];
  let users = [];
  try {
    const [sData, uData] = await Promise.all([
      GET('/api/master/sites'),
      GET('/api/master/users')
    ]);
    sites = sData.sites || [];
    users = uData.users || S.users || [];
  } catch (e) { toast(e.message, 'error'); return; }

  let currentUserId = preselectedUserId || (users[0] ? users[0].id : '');
  let modalFilter = 'all'; // 'all' | 'unassigned' | 'cw' | 'rm'
  let modalSearch = '';

  function getCheckedSiteIds() {
    return new Set([...document.querySelectorAll('.modal-multi-site-checkbox:checked')].map(cb => cb.value));
  }

  function renderModalBody() {
    const user = users.find(u => u.id === currentUserId);
    const q = modalSearch.toLowerCase().trim();

    return `
      <div style="display:flex;flex-direction:column;gap:14px">
        <!-- Target Assignee Selector -->
        <div class="form-group" style="margin-bottom:0">
          <label class="form-label" style="font-weight:600">Select Team Member (Assignee) *</label>
          <select class="form-select" id="m-assignee-select" style="font-size:13px;font-weight:600">
            ${users.map(u => `
              <option value="${u.id}" ${u.id === currentUserId ? 'selected' : ''}>
                👤 ${esc(u.name)} (${esc(u.role || 'user')})
              </option>
            `).join('')}
          </select>
          <span style="font-size:11px;color:var(--text-muted)">
            Select which websites will be assigned to <strong>${esc(user ? user.name : 'this user')}</strong>.
          </span>
        </div>

        <!-- Toolbar: Search & Filter Chips -->
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;padding:8px 12px;background:var(--bg-surface-2);border-radius:var(--radius)">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn btn-xs ${modalFilter === 'all' ? 'btn-primary' : 'btn-secondary'} m-filter-btn" data-mfilter="all">All Sites (${sites.length})</button>
            <button type="button" class="btn btn-xs ${modalFilter === 'unassigned' ? 'btn-primary' : 'btn-secondary'} m-filter-btn" data-mfilter="unassigned">Unassigned Only</button>
            <button type="button" class="btn btn-xs ${modalFilter === 'assigned' ? 'btn-primary' : 'btn-secondary'} m-filter-btn" data-mfilter="assigned">Currently Assigned</button>
            <button type="button" class="btn btn-xs ${modalFilter === 'cw' ? 'btn-primary' : 'btn-secondary'} m-filter-btn" data-mfilter="cw">CW</button>
            <button type="button" class="btn btn-xs ${modalFilter === 'rm' ? 'btn-primary' : 'btn-secondary'} m-filter-btn" data-mfilter="rm">RM</button>
          </div>

          <div style="display:flex;align-items:center;gap:6px">
            <button type="button" class="btn btn-ghost btn-xs" id="btn-m-select-all" style="font-size:11px">Select All Visible</button>
            <button type="button" class="btn btn-ghost btn-xs" id="btn-m-clear-all" style="font-size:11px">Clear Visible</button>
          </div>
        </div>

        <div class="search-bar" style="width:100%">
          <input id="m-site-search" class="search-input" placeholder="Search websites or company…" value="${esc(modalSearch)}">
        </div>

        <!-- Websites Checklist -->
        <div id="modal-sites-checklist" style="max-height:300px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;border:1px solid var(--border);border-radius:var(--radius);padding:8px">
          ${renderChecklistRows()}
        </div>
      </div>`;
  }

  function renderChecklistRows() {
    const q = modalSearch.toLowerCase().trim();
    const filteredSites = sites.filter(s => {
      const isAssigned = (s.assignedUsers || []).includes(currentUserId);
      const isUnassigned = !(s.assignedUsers && s.assignedUsers.length > 0);
      const acct = (s.account || 'CW').toLowerCase();

      if (modalFilter === 'unassigned' && !isUnassigned) return false;
      if (modalFilter === 'assigned' && !isAssigned) return false;
      if (modalFilter === 'cw' && acct !== 'cw') return false;
      if (modalFilter === 'rm' && acct !== 'rm') return false;

      if (q) {
        const u = (s.url || '').toLowerCase();
        const c = (s.company || '').toLowerCase();
        if (!u.includes(q) && !c.includes(q)) return false;
      }
      return true;
    });

    if (!filteredSites.length) {
      return '<div style="padding:24px;text-align:center;color:var(--text-muted);font-size:12px">No websites match your search or filter.</div>';
    }

    return filteredSites.map(s => {
      const isAssigned = (s.assignedUsers || []).includes(currentUserId);
      const otherAssignees = (s.assignedUsers || []).filter(id => id !== currentUserId).map(id => {
        const u = users.find(x => x.id === id);
        return u ? u.name : 'User';
      });

      return `
        <label class="user-check-item m-site-check-row" style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border-radius:var(--radius-sm);cursor:pointer;background:var(--bg-surface)">
          <div style="display:flex;align-items:center;gap:10px;min-width:0">
            <input type="checkbox" class="modal-multi-site-checkbox" value="${s.id}" ${isAssigned ? 'checked' : ''}>
            <div style="min-width:0">
              <div style="font-weight:600;font-size:12.5px;color:var(--text-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                ${esc(shortUrl(s.url, 42))}
              </div>
              <div style="font-size:11px;color:var(--text-muted)">
                ${esc(s.company || '—')} · ${esc(s.account || 'CW')}
                ${otherAssignees.length ? `<span style="color:var(--accent)"> · Also: ${esc(otherAssignees.join(', '))}</span>` : ''}
              </div>
            </div>
          </div>
          <span class="badge badge-${(s.account || 'CW') === 'CW' ? 'cw' : 'rm'}">${esc(s.account || 'CW')}</span>
        </label>`;
    }).join('');
  }

  function wireModalEvents() {
    $('m-assignee-select')?.addEventListener('change', (e) => {
      currentUserId = e.target.value;
      const listEl = $('modal-sites-checklist');
      if (listEl) listEl.innerHTML = renderChecklistRows();
      wireChecklistEvents();
    });

    document.querySelectorAll('.m-filter-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        modalFilter = btn.dataset.mfilter;
        document.querySelectorAll('.m-filter-btn').forEach(b => {
          b.className = b.dataset.mfilter === modalFilter ? 'btn btn-xs btn-primary m-filter-btn' : 'btn btn-xs btn-secondary m-filter-btn';
        });
        const listEl = $('modal-sites-checklist');
        if (listEl) listEl.innerHTML = renderChecklistRows();
        wireChecklistEvents();
      });
    });

    $('m-site-search')?.addEventListener('input', (e) => {
      modalSearch = e.target.value;
      const listEl = $('modal-sites-checklist');
      if (listEl) listEl.innerHTML = renderChecklistRows();
      wireChecklistEvents();
    });

    $('btn-m-select-all')?.addEventListener('click', () => {
      document.querySelectorAll('.modal-multi-site-checkbox').forEach(cb => cb.checked = true);
    });

    $('btn-m-clear-all')?.addEventListener('click', () => {
      document.querySelectorAll('.modal-multi-site-checkbox').forEach(cb => cb.checked = false);
    });

    wireChecklistEvents();
  }

  function wireChecklistEvents() {
    // Keep state responsive
  }

  openModal('➕ Add Multiple Websites to Assignee', renderModalBody(), [
    { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
    {
      label: 'Save Assignments',
      cls: 'btn btn-primary',
      onClick: async () => {
        if (!currentUserId) {
          toast('Please select an assignee first', 'warning');
          return;
        }
        const user = users.find(u => u.id === currentUserId);
        const userName = user ? user.name : 'User';
        const checkedSiteIds = new Set([...document.querySelectorAll('.modal-multi-site-checkbox:checked')].map(cb => cb.value));

        let updatedCount = 0;
        toast(`Saving website assignments for ${userName}...`, 'info');
        try {
          for (const s of sites) {
            const isCurrentlyAssigned = (s.assignedUsers || []).includes(currentUserId);
            const shouldBeAssigned = checkedSiteIds.has(s.id);
            if (isCurrentlyAssigned !== shouldBeAssigned) {
              let newUserIds = (s.assignedUsers || []).filter(uid => uid !== currentUserId);
              if (shouldBeAssigned) newUserIds.push(currentUserId);
              await POST(`/api/master/sites/${s.id}/assign`, { userIds: newUserIds });
              updatedCount++;
            }
          }
          toast(`✅ Successfully updated ${updatedCount} website assignments for ${userName}!`, 'success');
          closeModal();
          if (onSaved) onSaved();
        } catch (err) {
          toast('Failed to save assignments: ' + err.message, 'error');
        }
      }
    }
  ]);

  setTimeout(wireModalEvents, 50);
}

// ══════════════════════════════════════════════════════════════════════════════
// MODAL: QUICK ASSIGN SINGLE SITE
// ══════════════════════════════════════════════════════════════════════════════
async function openQuickAssignSiteModal(site, onSaved) {
  let users = [];
  try {
    const uData = await GET('/api/master/users');
    users = uData.users || S.users || [];
  } catch (e) { toast(e.message, 'error'); return; }

  const currentAssigned = site.assignedUsers || [];

  openModal(`Assign Users: ${shortUrl(site.url, 40)}`, `
    <div style="font-size:12px;color:var(--text-muted);margin-bottom:12px">
      Select which team members are assigned to <strong>${esc(site.url)}</strong> (${esc(site.company || '—')}):
    </div>
    <div class="user-assign-grid" style="display:grid;grid-template-columns:repeat(auto-fill, minmax(140px, 1fr));gap:8px">
      ${users.map(u => {
        const a = assigneeInputAttrs(u, currentAssigned.includes(u.id));
        return `
        <label class="user-check-item" style="display:flex;align-items:center;gap:8px;padding:8px 10px;background:var(--bg-surface-2);border-radius:var(--radius-sm);${a.disabled ? 'opacity:.55;cursor:not-allowed' : 'cursor:pointer'}">
          <input type="checkbox" class="site-quick-user-cb" value="${u.id}"${a.checked}${a.disabled}${a.title}>
          <span style="font-size:12.5px;font-weight:600">${esc(u.name)}${a.suffix}</span>
        </label>
      `;
      }).join('')}
    </div>
  `, [
    { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
    {
      label: 'Save',
      cls: 'btn btn-primary',
      onClick: async () => {
        const selected = [...document.querySelectorAll('.site-quick-user-cb:checked')].map(cb => cb.value);
        try {
          await POST(`/api/master/sites/${site.id}/assign`, { userIds: selected });
          toast(`✅ Updated assignees for ${shortUrl(site.url, 25)}`, 'success');
          closeModal();
          if (onSaved) onSaved();
        } catch (err) {
          toast(err.message, 'error');
        }
      }
    }
  ]);
}


// VIEW: SITES (Admin/Superadmin)
// ═══════════════════════════════════════════════════════════════════════════════
async function viewSites() {
  setPage('All Sites', 'Client website portfolio & live maintenance tracker');
  let sites = [];
  try { ({ sites } = await GET('/api/master/sites')); } catch (e) { toast(e.message, 'error'); }

  const total = sites.length;
  const activeSites = sites.filter(s => !(s.status || '').toLowerCase().includes('deactiv'));
  const deactSites = sites.filter(s => (s.status || '').toLowerCase().includes('deactiv'));
  const onlineSites = sites.filter(s => s.uptimeStatus === 'online');
  const cwCount = sites.filter(s => s.account === 'CW').length;
  const rmCount = sites.filter(s => s.account === 'RM').length;

  mainEl.innerHTML = `
    <div class="fade-in" style="padding: 4px 0 24px">
      <!-- Linear View Header (Matches Reference Screenshot) -->
      <div class="linear-view-header">
        <div class="linear-view-title-wrap">
          <h2 class="linear-view-title">Active sites</h2>
          <span class="linear-count-pill" id="header-count-pill">${activeSites.length}</span>
        </div>
        <div class="linear-header-actions">
          <button class="linear-icon-btn active" title="List View">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>
          </button>
          <button class="linear-icon-btn" title="Board View">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>
          </button>
          <button class="linear-icon-btn" id="check-uptime-btn" title="Check Sites Uptime">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
          </button>
        </div>
      </div>

      <!-- Linear Action Bar (Filter [F], Display [D], + New site [C]) -->
      <div class="linear-action-bar">
        <div class="linear-action-bar-left">
          <!-- Interactive Filter Popover Trigger -->
          <div style="position:relative">
            <button class="btn-linear-capsule tip-below active" id="btn-filter-capsule" data-tooltip="Open filter options (F)">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>
              <span>Filter</span>
              <kbd class="linear-kbd">F</kbd>
            </button>
            <div id="linear-filter-popover" class="linear-filter-popover hidden">
              <div>
                <div class="linear-filter-group-title">Account Checklist</div>
                <div class="linear-filter-options">
                  <button class="linear-filter-opt active" data-filter-type="acct" data-filter-val="">All Accounts</button>
                  <button class="linear-filter-opt" data-filter-type="acct" data-filter-val="CW">CW (Cogwheel)</button>
                  <button class="linear-filter-opt" data-filter-type="acct" data-filter-val="RM">RM (RevMax)</button>
                </div>
              </div>
              <div>
                <div class="linear-filter-group-title">Site Status</div>
                <div class="linear-filter-options">
                  <button class="linear-filter-opt active" data-filter-type="status" data-filter-val="">All Status</button>
                  <button class="linear-filter-opt" data-filter-type="status" data-filter-val="active">🟢 Active</button>
                  <button class="linear-filter-opt" data-filter-type="status" data-filter-val="deactive">⚪ Deactive</button>
                </div>
              </div>
              <div>
                <div class="linear-filter-group-title">Uptime Status</div>
                <div class="linear-filter-options">
                  <button class="linear-filter-opt active" data-filter-type="uptime" data-filter-val="">All</button>
                  <button class="linear-filter-opt" data-filter-type="uptime" data-filter-val="online">🟢 Online</button>
                  <button class="linear-filter-opt" data-filter-type="uptime" data-filter-val="offline">🔴 Offline</button>
                </div>
              </div>
              <div style="display:flex;justify-content:space-between;align-items:center;border-top:1px solid rgba(255,255,255,0.06);padding-top:8px">
                <span id="popover-match-count" style="font-size:11px;color:#8a8f98">${sites.length} matching</span>
                <button class="btn-linear-capsule" id="btn-reset-popover" style="padding:2px 8px;font-size:11px">Reset</button>
              </div>
            </div>
          </div>

          <!-- Quick Filter Status Pills -->
          <div style="display:flex;align-items:center;gap:4px;margin-left:4px">
            <button class="site-tab-pill active" data-filter="all">All (${total})</button>
            <button class="site-tab-pill" data-filter="active">Active (${activeSites.length})</button>
            <button class="site-tab-pill" data-filter="deactive">Deactive (${deactSites.length})</button>
            <button class="site-tab-pill" data-filter="CW">CW (${cwCount})</button>
            <button class="site-tab-pill" data-filter="RM">RM (${rmCount})</button>
          </div>
        </div>

        <div class="linear-action-bar-right">
          <!-- Search input with hotkey -->
          <div class="search-wrap" style="width:220px;height:30px">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
            <input id="site-search" class="search-input" placeholder="Search sites…" style="font-size:12px">
            <kbd class="linear-kbd" style="margin-right:6px">/</kbd>
          </div>

          <!-- + New Site [C] Button -->
          <button class="btn-linear-primary tip-below" id="add-site-btn" data-tooltip="Add new site to inventory & Google Sheet (C)">
            <span>+ New site</span>
            <kbd class="linear-kbd">C</kbd>
          </button>
        </div>
      </div>

      <!-- Linear List Card (Precision 38px rows, hairline dividers) -->
      <div class="linear-list-card">
        <table class="linear-table">
          <thead>
            <tr>
              <th style="width:28px;text-align:center"></th>
              <th style="width:24px;text-align:center"></th>
              <th style="width:72px">ID</th>
              <th>Website &amp; Client</th>
              <th style="width:65px">Account</th>
              <th style="width:85px">CMS</th>
              <th style="width:90px">Uptime</th>
              <th style="width:105px">Domain Expiry</th>
              <th style="width:140px">A/C Manager</th>
              <th style="text-align:right;width:115px">Actions</th>
            </tr>
          </thead>
          <tbody id="sites-tbody">
            ${sites.map((s, i) => siteFullRow(s, i)).join('')}
          </tbody>
        </table>
      </div>
    </div>`;

  // Filter state
  let currentTab = 'all';
  let filterAcct = '';
  let filterStatus = '';
  let filterUptime = '';

  const tbody = $('sites-tbody');
  const allRows = [...tbody.querySelectorAll('tr')];

  function applyFilters() {
    const q = ($('site-search')?.value || '').toLowerCase().trim();

    let visibleCount = 0;
    allRows.forEach(tr => {
      const url = tr.dataset.url || '';
      const comp = tr.dataset.company || '';
      const acm = tr.dataset.acm || '';
      const cms = tr.dataset.cms || '';
      const acc = tr.dataset.account || '';
      const st = tr.dataset.status || '';
      const upt = tr.dataset.uptime || '';

      let matchTab = true;
      if (currentTab === 'active') matchTab = st === 'active';
      else if (currentTab === 'deactive') matchTab = st === 'deactive';
      else if (currentTab === 'CW') matchTab = acc === 'CW';
      else if (currentTab === 'RM') matchTab = acc === 'RM';

      let matchSearch = true;
      if (q) {
        matchSearch = url.includes(q) || comp.includes(q) || acm.includes(q) || cms.includes(q);
      }

      let matchAcct = !filterAcct || acc === filterAcct;
      let matchStatus = !filterStatus || st === filterStatus;
      let matchUptime = !filterUptime || upt === filterUptime;

      const show = matchTab && matchSearch && matchAcct && matchStatus && matchUptime;
      tr.classList.toggle('hidden', !show);
      if (show) visibleCount++;
    });

    const badge = $('header-count-pill');
    if (badge) badge.textContent = visibleCount;
    const popoverBadge = $('popover-match-count');
    if (popoverBadge) popoverBadge.textContent = `${visibleCount} matching`;
  }

  // Bind tab pills
  document.querySelectorAll('.site-tab-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.site-tab-pill').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentTab = btn.dataset.filter;
      applyFilters();
    });
  });

  // Filter Popover Toggling
  const filterBtn = $('btn-filter-capsule');
  const filterPopover = $('linear-filter-popover');
  if (filterBtn && filterPopover) {
    filterBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      filterPopover.classList.toggle('hidden');
    });

    // Option clicks inside popover
    filterPopover.querySelectorAll('.linear-filter-opt').forEach(opt => {
      opt.addEventListener('click', (e) => {
        e.stopPropagation();
        const type = opt.dataset.filterType;
        const val = opt.dataset.filterVal;
        filterPopover.querySelectorAll(`.linear-filter-opt[data-filter-type="${type}"]`).forEach(b => b.classList.remove('active'));
        opt.classList.add('active');

        if (type === 'acct') filterAcct = val;
        else if (type === 'status') filterStatus = val;
        else if (type === 'uptime') filterUptime = val;

        applyFilters();
      });
    });

    // Reset popover filters
    $('btn-reset-popover')?.addEventListener('click', (e) => {
      e.stopPropagation();
      filterAcct = '';
      filterStatus = '';
      filterUptime = '';
      filterPopover.querySelectorAll('.linear-filter-opt').forEach(b => {
        b.classList.toggle('active', b.dataset.filterVal === '');
      });
      applyFilters();
    });

    // Close when clicking outside
    document.addEventListener('click', (e) => {
      if (!filterPopover.contains(e.target) && e.target !== filterBtn) {
        filterPopover.classList.add('hidden');
      }
    });
  }

  $('site-search')?.addEventListener('input', applyFilters);

  // Add website button
  $('add-site-btn')?.addEventListener('click', () => openAddSiteModal());

  // Assign buttons
  tbody.querySelectorAll('.assign-site-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const s = sites.find(x => x.id === btn.dataset.id);
      if (s) openAssignModal(btn.dataset.id, s, () => viewSites());
    });
  });

  // Edit buttons
  tbody.querySelectorAll('.edit-site-btn').forEach(btn => {
    btn.addEventListener('click', () => editSiteModal(btn.dataset.id, sites.find(s => s.id === btn.dataset.id)));
  });

  // Quick toggle active/deactive buttons
  tbody.querySelectorAll('.toggle-status-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      const action = btn.dataset.action;
      const targetStatus = action === 'activate' ? 'Active' : 'Deactive';
      const s = sites.find(x => x.id === id);
      const originalText = btn.innerHTML;
      btn.disabled = true;
      btn.textContent = 'Syncing…';
      try {
        await PUT(`/api/master/sites/${id}/status`, { status: targetStatus });
        toast(`Site "${s?.url || id}" marked as ${targetStatus} and synchronized with ${s?.account || 'CW'} Sheet!`, 'success', 5000);
        viewSites();
      } catch (err) {
        btn.disabled = false;
        btn.innerHTML = originalText;
        toast(err.message, 'error');
      }
    });
  });

  // Copy URL buttons
  tbody.querySelectorAll('.btn-copy-url').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const u = btn.dataset.url;
      if (u) {
        navigator.clipboard.writeText(u);
        toast(`Copied "${u}" to clipboard`, 'info', 2500);
      }
    });
  });

  // Check uptime
  $('check-uptime-btn')?.addEventListener('click', async () => {
    toast('Checking sites…', 'info', 8000);
    try {
      const r = await POST('/api/master/check-uptime', {});
      // On the cloud dashboard a fleet check is a bounded batch (Worker
      // subrequest budget), so say how many were actually checked.
      const batch = r.workerBatch ? ` · cloud batch of ${r.checked}` : '';
      if (!r.checked && r.skippedInfra) {
        // Platform budget ran out — that is not a fleet outage, say so.
        toast(`⚠️ No site could be checked — ${r.skippedInfra} skipped after a monitor error`, 'error', 6000);
      } else {
        const skip = r.skippedInfra ? ` · ${r.skippedInfra} skipped (worker limit)` : '';
        toast(`✅ ${r.online} online, ${r.offline} offline${batch}${skip}`, 'success', 6000);
      }
      navigate('sites');
    } catch (e) { toast(e.message, 'error'); }
  });
}

function siteFullRow(s, idx = 0) {
  const isDeact = (s.status || '').toLowerCase().includes('deactiv');
  const cleanUrl = (s.url || '').trim();
  const href = cleanUrl.startsWith('http') ? cleanUrl : `https://${cleanUrl}`;

  // 2-Letter clean initials without parenthesis or special characters
  let initials = '—';
  const cleanManager = (s.accountManager || '').replace(/[^a-zA-Z0-9\s]/g, '').trim();
  if (cleanManager) {
    const parts = cleanManager.split(/\s+/);
    initials = parts.length > 1 ? (parts[0][0] + parts[1][0]).toUpperCase() : parts[0].slice(0, 2).toUpperCase();
  } else if (s.assignedUsers && s.assignedUsers.length) {
    const u = S.users.find(u => u.id === s.assignedUsers[0]);
    if (u && u.name) {
      const cleanU = u.name.replace(/[^a-zA-Z0-9\s]/g, '').trim();
      const parts = cleanU.split(/\s+/);
      initials = parts.length > 1 ? (parts[0][0] + parts[1][0]).toUpperCase() : parts[0].slice(0, 2).toUpperCase();
    }
  }

  const idCode = `${esc(s.account || 'CW')}-${String((idx || 0) + 1).padStart(3, '0')}`;

  return `
    <tr data-url="${esc(cleanUrl.toLowerCase())}" 
        data-account="${esc(s.account)}" 
        data-company="${esc((s.company || '').toLowerCase())}" 
        data-acm="${esc((s.accountManager || '').toLowerCase())}"
        data-cms="${esc((s.cms || '').toLowerCase())}"
        data-status="${isDeact ? 'deactive' : 'active'}" 
        data-uptime="${esc(s.uptimeStatus || 'unknown')}">
      
      <!-- 1. Status Glyph -->
      <td style="text-align:center">
        <span class="linear-status-icon ${isDeact ? 'deactive' : 'active'}" data-tooltip="${isDeact ? 'Deactivated: archived in spreadsheet' : 'Active: live monitored site'}">
          ${isDeact ? '⚪' : '⊙'}
        </span>
      </td>

      <!-- 2. Signal Bars -->
      <td style="text-align:center">
        <span class="linear-signal-icon" data-tooltip="Standard Priority">
          <span class="linear-signal-bar" style="height:4px"></span>
          <span class="linear-signal-bar" style="height:7px"></span>
          <span class="linear-signal-bar" style="height:10px"></span>
        </span>
      </td>

      <!-- 3. Monospace Code -->
      <td>
        <span class="linear-code">${idCode}</span>
      </td>

      <!-- 4. Website & Client -->
      <td>
        <div style="display:flex;align-items:center;gap:6px">
          <a href="${esc(href)}" target="_blank" rel="noopener" class="linear-title" data-tooltip="Open website in new tab ↗">
            ${esc(shortUrl(cleanUrl, 28))}
          </a>
          <button class="btn-icon-micro btn-copy-url" data-url="${esc(cleanUrl)}" data-tooltip="Copy website URL">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          </button>
          ${s.company ? `<span style="font-size:11.5px;color:var(--text-muted)">• ${esc(s.company)}</span>` : ''}
        </div>
      </td>

      <!-- 5. Account Tag -->
      <td>
        <span class="linear-badge ${s.account === 'CW' ? 'cw' : 'rm'}" data-tooltip="${s.account === 'CW' ? 'Cogwheel Checklist' : 'RevMax Checklist'}">${esc(s.account)}</span>
      </td>

      <!-- 6. CMS Tag -->
      <td>
        <span class="linear-badge infra" data-tooltip="Platform: ${esc(s.cms || 'Custom')}">${esc(s.cms || 'Web')}</span>
      </td>

      <!-- 7. Uptime Status -->
      <td>
        <div data-tooltip="Uptime: ${esc(s.uptimeStatus || 'unknown')}">
          ${uptimeDot(s.uptimeStatus)}
        </div>
      </td>

      <!-- 8. Domain Expiry -->
      <td>
        <div data-tooltip="Domain Expiration">
          ${domainBadge(s.daysLeft)}
        </div>
      </td>

      <!-- 9. Account Manager with Avatar Initials -->
      <td>
        <div style="display:flex;align-items:center;gap:7px" data-tooltip="Account Manager: ${esc(s.accountManager || 'Unassigned')}">
          <span class="linear-avatar-initials">${esc(initials)}</span>
          <span style="font-size:12px;color:var(--text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:95px">${esc(s.accountManager || '—')}</span>
        </div>
      </td>

      <!-- 10. Linear Vector SVG Action Buttons -->
      <td style="text-align:right">
        <div style="display:inline-flex;align-items:center;gap:4px">
          ${isDeact
      ? `<button class="btn-linear-action toggle-status-btn" data-id="${s.id}" data-action="activate" data-tooltip="Activate site & sync to Google Sheet" style="color:#10b981">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><line x1="12" y1="2" x2="12" y2="12"/></svg>
              </button>`
      : `<button class="btn-linear-action toggle-status-btn" data-id="${s.id}" data-action="deactivate" data-tooltip="Deactivate site & sync to Google Sheet" style="color:#f43f5e">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><line x1="12" y1="2" x2="12" y2="12"/></svg>
              </button>`}
          <button class="btn-linear-action assign-site-btn" data-id="${s.id}" data-tooltip="Assign team members">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="23" y1="11" x2="17" y2="11"/></svg>
          </button>
          <button class="btn-linear-action edit-site-btn" data-id="${s.id}" data-tooltip="Edit site metadata">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
          </button>
        </div>
      </td>
    </tr>`;
}

function openAddSiteModal() {
  openModal(`➕ Add New Website`, `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="form-group">
        <label class="form-label">Website URL <span style="color:var(--danger)">*</span></label>
        <input class="form-input" id="new-site-url" placeholder="e.g. acmehotel.com or https://acmehotel.com">
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
        <div class="form-group">
          <label class="form-label">Account / Sheet</label>
          <select class="form-select" id="new-site-account">
            <option value="CW" selected>CW (Checklist)</option>
            <option value="RM">RM (Checklist)</option>
          </select>
        </div>
        <div class="form-group">
          <label class="form-label">Initial Status</label>
          <select class="form-select" id="new-site-status">
            <option value="Active" selected>🟢 Active</option>
            <option value="Deactive">⚪ Deactive</option>
          </select>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
        <div class="form-group">
          <label class="form-label">Company / Client Name</label>
          <input class="form-input" id="new-site-company" placeholder="e.g. Acme Hotel Group">
        </div>
        <div class="form-group">
          <label class="form-label">CMS Platform</label>
          <input class="form-input" id="new-site-cms" placeholder="e.g. WordPress, Shopify, Custom" value="Wordpress">
        </div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
        <div class="form-group">
          <label class="form-label">Account Manager</label>
          <input class="form-input" id="new-site-acm" placeholder="e.g. Jacob, Mohammed, Yana">
        </div>
        <div class="form-group">
          <label class="form-label">Domain Expiry Date (optional)</label>
          <input class="form-input" id="new-site-expiry" type="date">
        </div>
      </div>
      <div class="form-group">
        <label class="form-label">Assign Developers / Team Members</label>
        <div class="user-assign-grid">
          ${S.users.map(u => {
            // New site: nobody is assigned yet, so every deactivated user is locked.
            const a = assigneeInputAttrs(u, false);
            return `
            <label class="user-check-item"${a.disabled ? ' style="opacity:.55;cursor:not-allowed"' : ''}>
              <input type="checkbox" class="modal-new-assignee" value="${u.id}"${a.disabled}${a.title}>
              <span class="user-check-avatar">${esc((u.name || 'U')[0].toUpperCase())}</span>
              <span class="user-check-name">${esc(u.name)}${a.suffix}</span>
            </label>
          `;
          }).join('')}
        </div>
      </div>
      <div class="form-group">
        <label class="form-label">Notes (optional)</label>
        <input class="form-input" id="new-site-note" placeholder="Any special notes or client instructions…">
      </div>
    </div>
  `, [
    { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
    {
      label: '➕ Add & Sync to Sheet', cls: 'btn btn-primary', onClick: async () => {
        const url = ($('new-site-url')?.value || '').trim();
        if (!url) { toast('Please enter a website URL', 'warning'); return; }

        const selected = [...document.querySelectorAll('.modal-new-assignee:checked')].map(cb => cb.value);
        const submitBtn = document.querySelector('.modal-footer .btn-primary');
        if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Adding & Syncing…'; }

        try {
          const account = $('new-site-account')?.value || 'CW';
          await POST('/api/master/sites', {
            url,
            account,
            status: $('new-site-status')?.value || 'Active',
            company: $('new-site-company')?.value || '',
            cms: $('new-site-cms')?.value || '',
            accountManager: $('new-site-acm')?.value || '',
            domainExpiry: $('new-site-expiry')?.value || '',
            note: $('new-site-note')?.value || '',
            assignedUsers: selected,
          });

          toast(`🎉 Added "${url}" and synchronized with ${account} Sheet!`, 'success', 5000);
          closeModal();
          viewSites();
        } catch (e) {
          if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = '➕ Add & Sync to Sheet'; }
          toast(e.message, 'error', 6000);
        }
      }
    }
  ]);
}

function openAssignModal(siteId, site, onSaved) {
  if (!site) return;
  const currentAssigned = site.assignedUsers || [];

  openModal(`Assign Users: ${shortUrl(site.url)}`, `
    <div style="font-size:12px;color:var(--text-muted);margin-bottom:12px">
      Assign team members to manage <strong>${esc(site.url)}</strong> (${esc(site.company || site.account || 'CW')}).<br>
      Changes will automatically update their <em>My Sites</em> checklist.
    </div>
    <div style="display:flex;gap:8px;margin-bottom:12px">
      <button type="button" class="btn btn-secondary btn-sm" id="btn-select-all-users">Select All</button>
      <button type="button" class="btn btn-secondary btn-sm" id="btn-clear-all-users">Clear All</button>
    </div>
    <div class="user-assign-grid">
      ${S.users.map(u => {
        const a = assigneeInputAttrs(u, currentAssigned.includes(u.id));
        return `
        <label class="user-check-item"${a.disabled ? ' style="opacity:.55;cursor:not-allowed"' : ''}>
          <input type="checkbox" class="user-assign-checkbox" value="${u.id}"${a.checked}${a.disabled}${a.title}>
          <span class="user-check-avatar">${esc((u.name || 'U')[0].toUpperCase())}</span>
          <div>
            <div class="user-check-name">${esc(u.name)}${a.suffix}</div>
            <div class="user-check-role">${esc(u.role)}</div>
          </div>
        </label>
      `;
      }).join('')}
    </div>
  `, [
    { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
    {
      label: 'Save Assignments', cls: 'btn btn-primary', onClick: async () => {
        const selected = [...document.querySelectorAll('.user-assign-checkbox:checked')].map(cb => cb.value);
        try {
          await POST(`/api/master/sites/${siteId}/assign`, { userIds: selected });
          toast(`✅ Assigned ${selected.length} user(s) to site`, 'success');
          closeModal();
          if (onSaved) onSaved();
          else navigate('sites');
        } catch (err) { toast(err.message, 'error'); }
      }
    }
  ]);

  setTimeout(() => {
    const selAll = $('btn-select-all-users');
    const clrAll = $('btn-clear-all-users');
    if (selAll) selAll.addEventListener('click', () => {
      // Skip locked (disabled) boxes. Assigning .checked from script DOES work on
      // a disabled input — the attribute only blocks the user — so without this
      // guard "Select All" would tick every deactivated user and the save would
      // come back 400 INACTIVE_ASSIGNEE, taking the whole assignment with it.
      // That is the same offer-the-server-will-refuse bug, one click away.
      document.querySelectorAll('.user-assign-checkbox').forEach(cb => { if (!cb.disabled) cb.checked = true; });
    });
    if (clrAll) clrAll.addEventListener('click', () => {
      // Deliberately includes disabled boxes: clearing everything is the one
      // intentional way to drop an already-assigned deactivated user.
      document.querySelectorAll('.user-assign-checkbox').forEach(cb => { cb.checked = false; });
    });
  }, 50);
}

async function openAssignSitesToUserModal(userId, userName, onSaved) {
  let sites = [];
  try {
    const data = await GET('/api/master/sites');
    sites = data.sites || [];
  } catch (e) { toast(e.message, 'error'); return; }

  openModal(`Assign Websites to ${esc(userName)}`, `
    <div style="font-size:12px;color:var(--text-muted);margin-bottom:12px">
      Select websites that <strong>${esc(userName)}</strong> is responsible for. These will appear in their <em>My Sites</em> checklist.
    </div>
    <div class="toolbar" style="margin-bottom:12px">
      <div class="search-wrap">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
        <input id="assign-site-search" class="search-input" placeholder="Search websites…">
      </div>
      <button type="button" class="btn btn-secondary btn-sm" id="btn-select-all-sites">Select All Visible</button>
      <button type="button" class="btn btn-secondary btn-sm" id="btn-clear-all-sites">Clear All</button>
    </div>
    <div id="assign-sites-list" style="max-height:340px;overflow-y:auto;display:flex;flex-direction:column;gap:6px">
      ${sites.map(s => {
    const isAssigned = (s.assignedUsers || []).includes(userId);
    return `
          <label class="user-check-item site-check-row" data-url="${esc((s.url || '').toLowerCase())}" data-comp="${esc((s.company || '').toLowerCase())}" style="justify-content:space-between">
            <div style="display:flex;align-items:center;gap:10px">
              <input type="checkbox" class="site-assign-checkbox" value="${s.id}" ${isAssigned ? 'checked' : ''}>
              <div>
                <div style="font-weight:600;font-size:12px">${esc(shortUrl(s.url, 45))}</div>
                <div style="font-size:11px;color:var(--text-muted)">${esc(s.company || '—')} · ${esc(s.account || 'CW')}</div>
              </div>
            </div>
            <span class="badge badge-${s.account === 'CW' ? 'cw' : 'rm'}">${esc(s.account || 'CW')}</span>
          </label>`;
  }).join('')}
    </div>
  `, [
    { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
    {
      label: 'Save Assignments', cls: 'btn btn-primary', onClick: async () => {
        const checkedSiteIds = new Set([...document.querySelectorAll('.site-assign-checkbox:checked')].map(cb => cb.value));
        let count = 0;
        try {
          for (const s of sites) {
            const currentlyAssigned = (s.assignedUsers || []).includes(userId);
            const shouldAssign = checkedSiteIds.has(s.id);
            if (currentlyAssigned !== shouldAssign) {
              let newUserIds = (s.assignedUsers || []).filter(id => id !== userId);
              if (shouldAssign) newUserIds.push(userId);
              await POST(`/api/master/sites/${s.id}/assign`, { userIds: newUserIds });
              count++;
            }
          }
          toast(`✅ Updated assignments for ${count} site(s)`, 'success');
          closeModal();
          if (onSaved) onSaved();
        } catch (err) { toast(err.message, 'error'); }
      }
    }
  ]);

  setTimeout(() => {
    const searchInput = $('assign-site-search');
    const siteRows = document.querySelectorAll('.site-check-row');
    if (searchInput) {
      searchInput.addEventListener('input', e => {
        const q = e.target.value.toLowerCase();
        siteRows.forEach(row => {
          const u = row.dataset.url || '';
          const c = row.dataset.comp || '';
          row.classList.toggle('hidden', q && !u.includes(q) && !c.includes(q));
        });
      });
    }
    const selAll = $('btn-select-all-sites');
    const clrAll = $('btn-clear-all-sites');
    if (selAll) selAll.addEventListener('click', () => {
      document.querySelectorAll('.site-check-row:not(.hidden) .site-assign-checkbox').forEach(cb => cb.checked = true);
    });
    if (clrAll) clrAll.addEventListener('click', () => {
      document.querySelectorAll('.site-assign-checkbox').forEach(cb => cb.checked = false);
    });
  }, 50);
}

function editSiteModal(id, site) {
  if (!site) return;
  const currentAssigned = site.assignedUsers || [];
  openModal(`Edit Site: ${shortUrl(site.url)}`,
    `<div class="form-group"><label class="form-label">Company</label><input class="form-input" id="edit-company" value="${esc(site.company)}"></div>
     <div class="form-group"><label class="form-label">A/C Manager</label><input class="form-input" id="edit-acm" value="${esc(site.accountManager)}"></div>
     <div class="form-group"><label class="form-label">CMS</label><input class="form-input" id="edit-cms" value="${esc(site.cms)}"></div>
     <div class="form-group"><label class="form-label">Status</label>
       <select class="form-select" id="edit-status">
         <option value="Active" ${!(site.status || '').toLowerCase().includes('deactiv') ? 'selected' : ''}>🟢 Active</option>
         <option value="Deactive" ${(site.status || '').toLowerCase().includes('deactiv') ? 'selected' : ''}>⚪ Deactive</option>
       </select></div>
     <div class="form-group"><label class="form-label">Assign Users</label>
       <div class="user-assign-grid">
          ${S.users.map(u => {
            // THIS grid is why inactive users must NOT simply be filtered out:
            // the save below submits the complete checked set as assignedUsers,
            // so an assigned-but-inactive user has to stay checked and enabled
            // or they would be silently dropped by an unrelated company/ACM edit.
            const a = assigneeInputAttrs(u, currentAssigned.includes(u.id));
            return `
            <label class="user-check-item"${a.disabled ? ' style="opacity:.55;cursor:not-allowed"' : ''}>
              <input type="checkbox" class="modal-edit-assignee" value="${u.id}"${a.checked}${a.disabled}${a.title}>
              <span class="user-check-avatar">${esc((u.name || 'U')[0].toUpperCase())}</span>
              <span class="user-check-name">${esc(u.name)}${a.suffix}</span>
            </label>
          `;
          }).join('')}
       </div>
     </div>`,
    [
      { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
      {
        label: 'Save', cls: 'btn btn-primary', onClick: async () => {
          const selected = [...document.querySelectorAll('.modal-edit-assignee:checked')].map(cb => cb.value);
          try {
            await PUT(`/api/master/sites/${id}`, {
              company: $('edit-company').value,
              accountManager: $('edit-acm').value,
              cms: $('edit-cms').value,
              status: $('edit-status').value,
              assignedUsers: selected,
            });
            toast(`Site updated & synced with ${site.account || 'CW'} Sheet!`, 'success');
            closeModal();
            viewSites();
          } catch (e) { toast(e.message, 'error'); }
        }
      },
    ]
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: TASKS (Admin/Superadmin)
// ═══════════════════════════════════════════════════════════════════════════════
async function viewTasks() {
  setPage('Tasks', 'Manage and assign tasks');
  let tasks = [];
  try { ({ tasks } = await GET('/api/master/tasks')); } catch (e) { toast(e.message, 'error'); }

  mainEl.innerHTML = `
    <div class="fade-in">
      <div class="toolbar">
        <div class="search-wrap">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
          <input id="task-search" class="search-input" placeholder="Search tasks…">
        </div>
        <select id="task-status-filter" class="filter-select">
          <option value="">All Status</option>
          <option value="todo">To Do</option>
          <option value="in_progress">In Progress</option>
          <option value="completed">Completed</option>
        </select>
        <select id="task-assignee-filter" class="filter-select">
          <option value="">All Assignees</option>
          ${S.users.map(u => `<option value="${esc(u.name)}">${esc(u.name)}</option>`).join('')}
        </select>
        <button class="btn btn-primary btn-sm" id="new-task-btn">+ New Task</button>
      </div>
      <div class="card">
        <div class="card-header"><span class="card-title">📋 Tasks (${tasks.length})</span></div>
        <div class="table-wrap">
          <table class="table-smart-fit">
            <thead><tr><th>Task</th><th>Site</th><th>Assignee</th><th>Type</th><th>Priority</th><th>Status</th><th>ClickUp</th><th>Actions</th></tr></thead>
            <tbody id="tasks-tbody">
              ${tasks.map(t => taskRow(t)).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>`;

  // Filters
  const tbody = $('tasks-tbody');
  const allRows = [...tbody.querySelectorAll('tr')];
  function filterTasks() {
    const q = $('task-search').value.toLowerCase();
    const st = $('task-status-filter').value;
    const as = $('task-assignee-filter').value;
    allRows.forEach(tr => {
      tr.classList.toggle('hidden',
        (q && !tr.dataset.task?.includes(q) && !tr.dataset.site?.includes(q)) ||
        (st && tr.dataset.status !== st) ||
        (as && tr.dataset.assignee !== as)
      );
    });
  }
  $('task-search').addEventListener('input', filterTasks);
  $('task-status-filter').addEventListener('change', filterTasks);
  $('task-assignee-filter').addEventListener('change', filterTasks);

  $('new-task-btn').addEventListener('click', () => newTaskModal());
  tbody.querySelectorAll('.edit-task-btn').forEach(btn => {
    btn.addEventListener('click', () => editTaskModal(btn.dataset.id, tasks.find(t => t.id === btn.dataset.id)));
  });
  tbody.querySelectorAll('.del-task-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this task?')) return;
      try { await DELETE(`/api/master/tasks/${btn.dataset.id}`); toast('Deleted', 'success'); navigate('tasks'); }
      catch (e) { toast(e.message, 'error'); }
    });
  });
  // Inline status change
  tbody.querySelectorAll('.task-status-sel').forEach(sel => {
    sel.addEventListener('change', async e => {
      const id = e.target.dataset.id;
      try { await PUT(`/api/master/tasks/${id}`, { status: e.target.value }); toast('Status updated', 'success'); }
      catch (e2) { toast(e2.message, 'error'); }
    });
  });
}

function taskRow(t) {
  const statuses = ['todo', 'in_progress', 'completed'];
  const opts = statuses.map(s => `<option value="${s}" ${t.status === s ? 'selected' : ''}>${s.replace('_', ' ')}</option>`).join('');
  return `
    <tr data-task="${esc((t.taskName || '').toLowerCase())}" data-site="${esc((t.siteUrl || '').toLowerCase())}" data-status="${esc(t.status)}" data-assignee="${esc(t.assigneeName)}">
      <td style="font-weight:500;max-width:200px">${esc(t.taskName)}</td>
      <td class="url-cell"><a href="${esc(t.siteUrl)}" target="_blank">${esc(shortUrl(t.siteUrl))}</a></td>
      <td>${esc(t.assigneeName || 'Unassigned')}</td>
      <td style="font-size:12px">${esc(t.taskType || '—')}</td>
      <td>${priorityBadge(t.priority)}</td>
      <td><select class="task-status-sel status-select" data-id="${t.id}">${opts}</select></td>
      <td>${t.clickupLink ? `<a class="btn btn-ghost btn-sm" href="${esc(t.clickupLink)}" target="_blank">Open</a>` : '—'}</td>
      <td style="display:flex;gap:4px">
        <button class="btn btn-ghost btn-sm edit-task-btn" data-id="${t.id}" title="Edit task" style="display:inline-flex;align-items:center;justify-content:center">${getSvg('edit', 12)}</button>
        <button class="btn btn-danger btn-sm del-task-btn" data-id="${t.id}" title="Delete task" style="display:inline-flex;align-items:center;justify-content:center">${getSvg('trash', 12)}</button>
      </td>
    </tr>`;
}

function taskModalBody(t = {}) {
  return `
    <div class="form-group"><label class="form-label">Task Name *</label><input class="form-input" id="t-name" value="${esc(t.taskName || '')}"></div>
    <div class="form-group"><label class="form-label">Site URL</label><input class="form-input" id="t-site" value="${esc(t.siteUrl || '')}"></div>
    <div class="form-group"><label class="form-label">Assignee</label>
      <select class="form-select" id="t-assignee">
        <option value="">Unassigned</option>
        ${S.users.map(u => `<option value="${u.id}" ${t.assigneeId === u.id ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}
      </select>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
      <div class="form-group"><label class="form-label">Task Type</label><input class="form-input" id="t-type" value="${esc(t.taskType || '')}"></div>
      <div class="form-group"><label class="form-label">Priority</label>
        <select class="form-select" id="t-priority">
          ${['high', 'medium', 'low'].map(p => `<option ${t.priority === p ? 'selected' : ''}>${p}</option>`).join('')}
        </select>
      </div>
    </div>
    <div class="form-group"><label class="form-label">ClickUp Link</label><input class="form-input" id="t-clickup" value="${esc(t.clickupLink || '')}"></div>
    <div class="form-group"><label class="form-label">Notes</label><textarea class="form-textarea" id="t-notes">${esc(t.notes || '')}</textarea></div>`;
}

function gatherTask() {
  const uid = $('t-assignee').value;
  const u = S.users.find(x => x.id === uid);
  return {
    taskName: $('t-name').value,
    siteUrl: $('t-site').value,
    assigneeId: uid || null,
    assigneeName: u?.name || '',
    taskType: $('t-type').value,
    priority: $('t-priority').value,
    clickupLink: $('t-clickup').value,
    notes: $('t-notes').value,
  };
}

function newTaskModal() {
  openModal('New Task', taskModalBody(), [
    { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
    {
      label: 'Create', cls: 'btn btn-primary', onClick: async () => {
        const b = gatherTask();
        if (!b.taskName) { toast('Task name required', 'error'); return; }
        try { await POST('/api/master/tasks', b); toast('Task created', 'success'); closeModal(); navigate('tasks'); }
        catch (e) { toast(e.message, 'error'); }
      }
    },
  ]);
}

function editTaskModal(id, t) {
  if (!t) return;
  openModal('Edit Task', taskModalBody(t), [
    { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
    {
      label: 'Save', cls: 'btn btn-primary', onClick: async () => {
        try { await PUT(`/api/master/tasks/${id}`, gatherTask()); toast('Saved', 'success'); closeModal(); navigate('tasks'); }
        catch (e) { toast(e.message, 'error'); }
      }
    },
  ]);
}

// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: DOMAIN EXPIRY
// ═══════════════════════════════════════════════════════════════════════════════
async function viewDomainExpiry() {
  setPage('Domain Expiry', 'Sorted by urgency');
  let domains = [];
  try { ({ domains } = await GET('/api/master/domain-expiry')); } catch (e) { toast(e.message, 'error'); }

  const urgent = domains.filter(d => d.urgent).length;
  const warning = domains.filter(d => d.warning).length;

  mainEl.innerHTML = `
    <div class="fade-in">
      <div class="stat-grid" style="margin-bottom:20px">
        <div class="stat-card danger">
          <div class="stat-header">
            <span class="stat-label">Critical Expiry</span>
            <span class="linear-badge bug" style="font-size:10px">≤30d</span>
          </div>
          <div class="stat-value" style="color:#f43f5e">${urgent}</div>
          <div class="stat-sub">Expiring within 30 days</div>
        </div>
        <div class="stat-card warning">
          <div class="stat-header">
            <span class="stat-label">Expiring Soon</span>
            <span class="linear-badge" style="background:rgba(245,158,11,0.12);color:#fbbf24;font-size:10px">31–90d</span>
          </div>
          <div class="stat-value" style="color:#fbbf24">${warning}</div>
          <div class="stat-sub">Action needed this quarter</div>
        </div>
        <div class="stat-card success">
          <div class="stat-header">
            <span class="stat-label">Healthy Domains</span>
            <span class="linear-badge active" style="font-size:10px">&gt;90d</span>
          </div>
          <div class="stat-value" style="color:#10b981">${domains.length - urgent - warning}</div>
          <div class="stat-sub">Valid for over 3 months</div>
        </div>
        <div class="stat-card accent">
          <div class="stat-header">
            <span class="stat-label">Domain Portfolio</span>
            <span class="linear-badge feature" style="font-size:10px">Total</span>
          </div>
          <div class="stat-value" style="color:var(--text-primary)">${domains.length}</div>
          <div class="stat-sub">Monitored domain records</div>
        </div>
      </div>
      <div class="card">
        <div class="card-header"><span class="card-title">📅 All Domains</span></div>
        <div class="table-wrap"><table class="table-smart-fit">
          <thead><tr><th>URL</th><th>Account</th><th>Company</th><th>A/C Manager</th><th>CMS</th><th>Expiry Date</th><th>Status</th></tr></thead>
          <tbody>
            ${domains.map(d => `<tr>
              <td class="url-cell"><a href="${esc(d.url)}" target="_blank">${esc(shortUrl(d.url))}</a></td>
              <td><span class="badge badge-${d.account === 'CW' ? 'cw' : 'rm'}">${esc(d.account || '—')}</span></td>
              <td style="font-size:12px">${esc(d.company || '—')}</td>
              <td style="font-size:12px">${esc(d.accountManager || '—')}</td>
              <td style="font-size:12px">${esc(d.cms || '—')}</td>
              <td style="font-size:12px">${esc(d.expiryDate || '—')}</td>
              <td>${domainBadge(d.daysLeft)}</td>
            </tr>`).join('')}
          </tbody>
        </table></div>
      </div>
    </div>`;
}

// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: UPTIME MONITOR
// ═══════════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════════
// PROACTIVE UPTIME WATCH
//
// The server sweeps site URLs in the background (src/uptimeMonitor.js). This
// block keeps the UI in step with that sweep WITHOUT anyone opening the Uptime
// Monitor: it polls the fast snapshot endpoint, raises a pinned banner + nav
// badge + toast when something is down, and repaints the uptime dots already on
// screen (site tables, cards). Nothing here triggers network checks of its own —
// only the background sweep and the explicit "check now" buttons do that.
// ═══════════════════════════════════════════════════════════════════════════════
const UPTIME_POLL_MS = 60_000;          // snapshot poll while the tab is visible
const UPTIME_VIEW_REFRESH_MS = 30_000;  // uptime view repaint while it is open
const UPTIME = {
  timer: null,
  viewTimer: null,
  startedAt: 0,
  snapshot: null,
  inFlight: null,
  lastFetchAt: 0,
  seenAlerts: new Set(),
  bannerHiddenFor: null,
};

/** Same normalisation the sheet/DB layers use, so URLs match across sources. */
function _normUrl(u) {
  return String(u || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
}

function _uptimeAge(iso) {
  if (!iso) return 'never';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return 'never';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
}

/** Replace the uptime pill inside an existing row with the current status. */
function _patchUptimePill(host, status) {
  if (!host) return;
  const pill = host.querySelector('.linear-uptime-pill, .uptime-pill, .uptime-dot');
  if (pill) {
    const tmp = document.createElement('div');
    tmp.innerHTML = uptimeDot(status).trim();
    const next = tmp.firstElementChild;
    if (next) pill.replaceWith(next);
  }
  if (host.dataset) host.dataset.uptime = status;
  const tip = host.querySelector('[data-tooltip^="Uptime:"]');
  if (tip) tip.setAttribute('data-tooltip', 'Uptime: ' + status);
}

/**
 * Repaint every uptime dot currently in the DOM from the snapshot.
 * Rows are matched by site id first, then by URL — the All Sites table carries
 * data-url, and the identity cells carry a copy chip with data-url.
 */
function _applyUptimeDots(snap) {
  if (!snap || !Array.isArray(snap.sites)) return 0;
  const byId = new Map();
  const byUrl = new Map();
  const byHost = new Map();
  for (const r of snap.sites) {
    byId.set(r.id, r);
    const n = _normUrl(r.u);
    byUrl.set(n, r);
    const h = n.split('/')[0];
    if (h && !byHost.has(h)) byHost.set(h, r);
  }
  const resolve = (host) => {
    if (!host || !host.dataset) return null;
    const id = host.dataset.siteId || host.dataset.id;
    if (id && byId.has(id)) return byId.get(id);
    const raw = host.dataset.url || host.dataset.siteUrl;
    if (raw) {
      const n = _normUrl(raw);
      if (byUrl.has(n)) return byUrl.get(n);
      if (byHost.has(n.split('/')[0])) return byHost.get(n.split('/')[0]);
    }
    const chip = host.querySelector && host.querySelector('.btn-copy-url[data-url]');
    if (chip) {
      const n = _normUrl(chip.dataset.url);
      if (byUrl.has(n)) return byUrl.get(n);
      if (byHost.has(n.split('/')[0])) return byHost.get(n.split('/')[0]);
    }
    return null;
  };

  let patched = 0;
  document.querySelectorAll('.linear-uptime-pill, .uptime-dot').forEach((el) => {
    const host = el.closest('[data-site-id], [data-url], .uptime-item, tr') || el.parentElement;
    const row = resolve(host);
    if (!row) return;
    const status = row.s || 'unknown';
    if (host.dataset.uptime !== status) _patchUptimePill(host, status);
    patched++;
  });
  return patched;
}

/** Pinned red banner while anything is down. Session-dismissible per outage set. */
function _renderUptimeBanner(snap) {
  const down = (snap && snap.down) || [];
  let el = document.getElementById('uptime-alert-banner');
  const sig = down.map(d => d.id).sort().join(',');
  if (!down.length || UPTIME.bannerHiddenFor === sig) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'uptime-alert-banner';
    el.className = 'uptime-alert-banner';
    document.body.appendChild(el);
  }
  const names = down.slice(0, 3).map(d => shortUrl(d.url, 26)).join(', ');
  const extra = down.length > 3 ? ` +${down.length - 3} more` : '';
  el.innerHTML = `
    <span class="uab-dot"></span>
    <span class="uab-text"><b>${down.length} site${down.length === 1 ? '' : 's'} down</b> — ${esc(names)}${esc(extra)}</span>
    <button class="uab-view" type="button">View</button>
    <button class="uab-close" type="button" title="Hide until this outage set changes">✕</button>`;
  const viewBtn = el.querySelector('.uab-view');
  if (viewBtn) viewBtn.onclick = () => navigate('uptime');
  const closeBtn = el.querySelector('.uab-close');
  if (closeBtn) closeBtn.onclick = () => { UPTIME.bannerHiddenFor = sig; el.remove(); };
}

/** Red count badge on the Uptime Monitor nav item. */
function applyUptimeNavBadge(snap) {
  const s = snap || UPTIME.snapshot;
  const count = (s && s.summary && s.summary.downCount) || 0;
  const item = document.getElementById('nav-uptime');
  if (!item) return;
  let badge = item.querySelector('.nav-pill-badge[data-uptime-badge]');
  if (!count) { if (badge) badge.remove(); return; }
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'nav-pill-badge';
    badge.dataset.uptimeBadge = '1';
    item.appendChild(badge);
  }
  badge.textContent = String(count);
  badge.classList.add('nav-pill-badge--danger');
  item.setAttribute('title', `Uptime Monitor — ${count} site${count === 1 ? '' : 's'} down`);
}

/** Toast once per outage transition; historic ones stay silent on first paint. */
function _uptimeToasts(snap) {
  const alerts = (snap && snap.alerts) || [];
  const freshAfter = Math.max(0, UPTIME.startedAt - 5 * 60_000);
  for (const a of alerts) {
    if (!a || a.type !== 'down') continue;
    const key = a.siteId + '@' + a.at;
    if (UPTIME.seenAlerts.has(key)) continue;
    UPTIME.seenAlerts.add(key);
    if (Date.parse(a.at) < freshAfter) continue;
    toast(`🔴 Site down: ${shortUrl(a.url, 40)}${a.error ? ' · ' + a.error : ''}`, 'error', 9000);
  }
}

/** One poll: fetch the snapshot and push it to every surface that shows uptime. */
async function uptimeTick() {
  if (UPTIME.inFlight) return UPTIME.inFlight;
  UPTIME.inFlight = (async () => {
    try {
      const snap = await GET('/api/master/uptime-snapshot');
      if (!snap || !snap.ok) return null;
      UPTIME.snapshot = snap;
      UPTIME.lastFetchAt = Date.now();
      _uptimeToasts(snap);
      _renderUptimeBanner(snap);
      applyUptimeNavBadge(snap);
      _applyUptimeDots(snap);
      const bar = document.getElementById('uptime-monitor-bar');
      if (bar) bar.innerHTML = uptimeMonitorBar(snap);
      return snap;
    } catch (e) {
      return null;
    } finally {
      UPTIME.inFlight = null;
    }
  })();
  return UPTIME.inFlight;
}

/** Start polling. Called once from enterApp(); safe to call again. */
function startUptimeWatch() {
  UPTIME.startedAt = Date.now();
  uptimeTick();
  if (UPTIME.timer) return;
  UPTIME.timer = setInterval(() => {
    if (document.hidden) return; // never poll a hidden tab
    uptimeTick();
  }, UPTIME_POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - UPTIME.lastFetchAt > 30_000) uptimeTick();
  });
}

// ─── Uptime view pieces ──────────────────────────────────────────────────────
function uptimeMonitorBar(snap) {
  const m = (snap && snap.monitor) || {};
  const on = !!m.enabled;
  const every = m.intervalMs ? Math.max(1, Math.round(m.intervalMs / 60000)) + 'm' : '';
  const mode = m.mode === 'cloud' ? 'cloud cron' : (m.mode === 'local' ? 'local scheduler' : 'no scheduler');
  const downCount = (snap && snap.summary && snap.summary.downCount) || 0;
  return `
    <span class="umb-led ${on ? 'on' : 'off'}"></span>
    <b>${on ? 'Background monitor running' : 'Background monitor idle'}</b>
    <span class="umb-sep">·</span>
    <span>${mode}${on && every ? ' every ' + every : ''}</span>
    <span class="umb-sep">·</span>
    <span id="uptime-last-sweep">last sweep ${esc(_uptimeAge(snap && snap.lastSweepAt))}</span>
    ${downCount
      ? `<span class="umb-down">${downCount} down</span>`
      : `<span class="umb-ok">all reachable</span>`}`;
}

/**
 * Is this site actually part of the monitored set? Mirrors the server's rule
 * (selectCandidates): a site needs a URL and must not be Deactive. Sites that
 * fail this test keep whatever status an old manual check left on them, which is
 * why they must never be counted as part of the current outage picture.
 */
function _monitorable(s) {
  return !!s && !!String(s.url || '').trim() && !String(s.status || '').toLowerCase().includes('deactiv');
}

/**
 * Everything about a row that is visible in its markup. When this string is
 * unchanged the helper can leave the row completely alone; when it changes the
 * row is rebuilt, so the dot and the chips explaining it never drift apart.
 */
function _rowSignature(s) {
  const watched = _monitorable(s);
  const status = watched ? (s.uptimeStatus || 'unknown') : 'unknown';
  return [
    status,
    watched ? 'w' : 'x',
    watched ? (s.uptimeFails || 0) : 0,
    s.uptimeNote || '',
    s.uptimeLastError || '',
    s.uptimeResponseTime || 0,
    _uptimeAge(s.lastUptimeCheck),
  ].join('|');
}

function uptimeItemHtml(s) {
  const watched = _monitorable(s);
  const status = watched ? (s.uptimeStatus || 'unknown') : 'unknown';
  const fails = watched ? (s.uptimeFails || 0) : 0;
  const sig = _rowSignature(s);
  // A site can be up while the exact URL in the sheet is not answerable (a
  // guarded /wp-admin/ path, say). Say so instead of showing a bare green dot
  // that hides a real caveat.
  const note = status === 'online' && s.uptimeNote
    ? `<span class="uptime-note" title="${esc(s.uptimeNote)}">root only</span>`
    : '';
  const err = status === 'offline' && s.uptimeLastError
    ? `<span class="uptime-err" title="${esc(s.uptimeLastError)}">${esc(String(s.uptimeLastError).slice(0, 26))}</span>`
    : '';
  const pending = status !== 'offline' && fails > 0
    ? `<span class="uptime-fails" title="Consecutive failed checks — a site is only reported down after 2 in a row">${fails} failed</span>`
    : '';
  const skipped = !watched
    ? `<span class="uptime-note" title="No URL, or the site is inactive, so the monitor skips it.">not monitored</span>`
    : '';
  return `<div class="uptime-item ${status}${watched ? '' : ' unwatched'}" data-sig="${esc(sig)}" data-site-id="${esc(s.id)}" data-url="${esc(_normUrl(s.url))}">
      ${uptimeDot(status)}
      <span class="uptime-url" title="${esc(s.url)}">${esc(shortUrl(s.url, 32))}</span>
      ${s.uptimeResponseTime ? `<span class="uptime-ms">${s.uptimeResponseTime}ms</span>` : ''}
      ${skipped}
      ${err}
      ${note}
      ${pending}
      <span class="uptime-age">${esc(_uptimeAge(s.lastUptimeCheck))}</span>
      <button class="btn btn-ghost btn-sm check-one-btn" data-id="${s.id}" style="padding:2px 6px" title="Re-check this site now">↺</button>
    </div>`;
}

/** In-place repaint of the open uptime view (no full re-render → no flicker). */
function applyUptimeToView(sites) {
  if (!Array.isArray(sites)) return;
  const set = (id, v) => { const el = document.getElementById(id); if (el && el.textContent !== String(v)) el.textContent = String(v); };
  const watched = sites.filter(_monitorable);
  const online = watched.filter(s => s.uptimeStatus === 'online').length;
  const offline = watched.filter(s => s.uptimeStatus === 'offline').length;
  const unknown = watched.filter(s => !s.uptimeStatus || s.uptimeStatus === 'unknown').length;
  set('upt-stat-online', online);
  set('upt-stat-offline', offline);
  set('upt-stat-unknown', unknown);
  set('upt-stat-total', watched.length);
  const sub = document.getElementById('upt-stat-offline-sub');
  if (sub) sub.textContent = offline ? 'Requires team review' : 'No outages detected';

  const grid = document.getElementById('uptime-grid');
  if (!grid) return;
  const existing = new Map();
  grid.querySelectorAll('.uptime-item').forEach(el => existing.set(el.dataset.siteId, el));
  for (const s of sites) {
    const row = existing.get(s.id);
    if (!row) { grid.insertAdjacentHTML('beforeend', uptimeItemHtml(s)); continue; }
    existing.delete(s.id);
    // Rebuild only the rows whose visible content actually changed. This is
    // deliberately declarative: the old code patched the pill and forced
    // `uptime-item <status>`, which silently dropped the extra classes and left
    // the chips (root only / not monitored / failure reason) describing a state
    // the dot was no longer in.
    if (row.dataset.sig !== _rowSignature(s)) row.outerHTML = uptimeItemHtml(s);
  }
  for (const el of existing.values()) el.remove();
}

async function viewUptime() {
  setPage('Uptime Monitor', 'Continuous monitoring');
  let sites = [];
  try { ({ sites } = await GET('/api/master/sites')); } catch (e) { toast(e.message, 'error'); }
  const snap = UPTIME.snapshot;

  // Count only what the monitor actually watches, so these cards, the monitor
  // bar above them and the outage banner always tell the same story. Sites with
  // no URL, or Deactive ones, still appear in the grid below but are skipped by
  // the monitor — and they keep whatever status an old manual check left behind.
  const watched = sites.filter(_monitorable);
  const skippedCount = sites.length - watched.length;
  const online = watched.filter(s => s.uptimeStatus === 'online').length;
  const offline = watched.filter(s => s.uptimeStatus === 'offline').length;
  const unknown = watched.filter(s => !s.uptimeStatus || s.uptimeStatus === 'unknown').length;

  mainEl.innerHTML = `
    <div class="fade-in">
      <div class="uptime-monitor-bar" id="uptime-monitor-bar">${uptimeMonitorBar(snap)}</div>
      <div class="stat-grid" style="margin-bottom:20px">
        <div class="stat-card success">
          <div class="stat-header">
            <span class="stat-label">Online Sites</span>
            <span class="linear-badge active" style="font-size:10px">Reachable</span>
          </div>
          <div class="stat-value" id="upt-stat-online">${online}</div>
          <div class="stat-sub">${Math.round(watched.length ? (online / watched.length) * 100 : 0)}% healthy responses</div>
        </div>
        <div class="stat-card danger">
          <div class="stat-header">
            <span class="stat-label">Offline Detected</span>
            <span class="linear-badge bug" style="font-size:10px">Alert</span>
          </div>
          <div class="stat-value" id="upt-stat-offline">${offline}</div>
          <div class="stat-sub" id="upt-stat-offline-sub">${offline ? 'Requires team review' : 'No outages detected'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-header">
            <span class="stat-label">Pending Checks</span>
            <span class="linear-badge infra" style="font-size:10px">Queue</span>
          </div>
          <div class="stat-value" id="upt-stat-unknown">${unknown}</div>
          <div class="stat-sub">Never checked yet</div>
        </div>
        <div class="stat-card accent">
          <div class="stat-header">
            <span class="stat-label">Total Monitored</span>
            <span class="linear-badge feature" style="font-size:10px">Active</span>
          </div>
          <div class="stat-value" id="upt-stat-total">${watched.length}</div>
          <div class="stat-sub">${skippedCount ? `${skippedCount} skipped (no URL / inactive)` : 'Across CW and RM checklists'}</div>
        </div>
      </div>
      <div class="card">
        <div class="card-header">
          <span class="card-title">💓 Site Availability</span>
          <div class="card-actions">
            <button class="btn btn-primary btn-sm" id="check-all-btn">🔄 Check all now</button>
            <div id="uptime-progress" class="hidden" style="font-size:12px;color:var(--text-muted)"></div>
          </div>
        </div>
        <div id="uptime-results" class="card-body">
          <div class="uptime-grid" id="uptime-grid">
            ${sites.map(uptimeItemHtml).join('')}
          </div>
        </div>
      </div>
    </div>`;

  // "Check all now" — one sweep, one state write, no SSE plumbing. The
  // background monitor already keeps this fresh; this is just a manual nudge.
  $('check-all-btn').addEventListener('click', async () => {
    const btn = $('check-all-btn');
    const prog = $('uptime-progress');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '⏳ Checking…';
    prog.classList.remove('hidden');
    prog.textContent = 'Sweeping sites — the page stays responsive';
    try {
      const r = await POST('/api/master/uptime-sweep', {});
      const capped = !!(r.scope && r.scope.capped);
      prog.textContent = `${r.checked} checked · ${r.online} up · ${r.offline} down · ${Math.round((r.tookMs || 0) / 1000)}s`
        + (capped ? ' — cloud batch; run again for the next sites' : '');
      toast(`Sweep done — ${r.online} online, ${r.offline} down` + (capped ? ' · next batch with another click' : ''), r.offline ? 'error' : 'success', 4000);
      await uptimeTick();
      const fresh = await GET('/api/master/sites').catch(() => null);
      if (fresh && fresh.sites) applyUptimeToView(fresh.sites);
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  });

  // Per-row re-check — patches the row in place. (The old code looked for a
  // .uptime-dot element that no longer exists, so it threw after the request.)
  mainEl.querySelectorAll('.check-one-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const label = btn.textContent;
      btn.textContent = '⏳';
      try {
        const { result } = await POST('/api/master/check-uptime', { siteId: btn.dataset.id });
        btn.textContent = label;
        if (result.status === 'unknown') {
          // The platform could not finish the probe. Do not repaint the row
          // (or the pill) as if the site had answered.
          toast(`⚠️ Check skipped — ${result.error || 'monitor error'}`, 'error', 6000);
          return;
        }
        const item = btn.closest('.uptime-item');
        if (item) { item.className = 'uptime-item ' + result.status; _patchUptimePill(item, result.status); }
        toast(`${result.status === 'online' ? '🟢 Online' : '🔴 Offline'}${result.responseTime ? ' · ' + result.responseTime + 'ms' : ''}`, result.status === 'online' ? 'success' : 'error');
        uptimeTick();
      } catch (e) { toast(e.message, 'error'); btn.textContent = label; }
    });
  });

  // Keep the open view live — dots, counters and the monitor bar repaint every
  // 30 s without a full re-render.
  if (UPTIME.viewTimer) clearInterval(UPTIME.viewTimer);
  UPTIME.viewTimer = setInterval(async () => {
    if (document.hidden || S.view !== 'uptime') return;
    try {
      const fresh = await GET('/api/master/sites');
      if (fresh && fresh.sites) applyUptimeToView(fresh.sites);
      const bar = document.getElementById('uptime-monitor-bar');
      if (bar && UPTIME.snapshot) bar.innerHTML = uptimeMonitorBar(UPTIME.snapshot);
    } catch { }
  }, UPTIME_VIEW_REFRESH_MS);
  applyUptimeToView(sites);
}

// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: PROPERTY REGISTRY (Superadmin)
// ═══════════════════════════════════════════════════════════════════════════════
async function viewProperties() {
  setPage('Property Registry', 'RM Active Projects');
  let properties = [];
  try { ({ properties } = await GET('/api/master/properties')); } catch (e) { toast(e.message, 'error'); }

  mainEl.innerHTML = `
    <div class="fade-in">
      <div class="toolbar">
        <div class="search-wrap">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
          <input id="prop-search" class="search-input" placeholder="Search properties…">
        </div>
      </div>
      <div class="card">
        <div class="card-header"><span class="card-title">🏢 Properties (${properties.length})</span></div>
        <div class="table-wrap"><table class="table-smart-fit">
          <thead><tr><th>Property</th><th>URL</th><th>Type</th><th>Status</th><th>SEO</th><th>H&amp;M</th><th>SEO Assignee</th><th>Web Assignee</th><th>Actions</th></tr></thead>
          <tbody id="prop-tbody">
            ${properties.map(p => `
              <tr data-name="${esc((p.name || '').toLowerCase())}">
                <td style="font-weight:500">${esc(p.name || '—')}</td>
                <td class="url-cell"><a href="${esc(p.url)}" target="_blank">${esc(shortUrl(p.url))}</a></td>
                <td style="font-size:12px">${esc(p.type || '—')}</td>
                <td><span class="badge badge-${p.status === 'Active' ? 'success' : 'dim'}">${esc(p.status)}</span></td>
                <td><span class="badge badge-${p.seo === 'Yes' ? 'success' : 'dim'}">${esc(p.seo || '—')}</span></td>
                <td><span class="badge badge-${p.hm === 'Yes' ? 'success' : 'dim'}">${esc(p.hm || '—')}</span></td>
                <td style="font-size:12px">${esc(p.seoAssignee || '—')}</td>
                <td style="font-size:12px">${esc(p.webAssignee || '—')}</td>
                <td><button class="btn btn-ghost btn-sm edit-prop-btn" data-id="${p.id}">✏️ Edit</button></td>
              </tr>`).join('')}
          </tbody>
        </table></div>
      </div>
    </div>`;

  // Search
  $('prop-search').addEventListener('input', e => {
    const q = e.target.value.toLowerCase();
    [...$('prop-tbody').querySelectorAll('tr')].forEach(tr => tr.classList.toggle('hidden', q && !tr.dataset.name?.includes(q)));
  });

  // Edit
  mainEl.querySelectorAll('.edit-prop-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const prop = properties.find(p => p.id === btn.dataset.id);
      if (!prop) return;
      openModal(`Edit: ${prop.name}`,
        `<div class="form-group"><label class="form-label">Property Name</label><input class="form-input" id="p-name" value="${esc(prop.name)}"></div>
         <div class="form-group"><label class="form-label">URL</label><input class="form-input" id="p-url" value="${esc(prop.url)}"></div>
         <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
           <div class="form-group"><label class="form-label">Type</label><input class="form-input" id="p-type" value="${esc(prop.type)}"></div>
           <div class="form-group"><label class="form-label">Status</label>
             <select class="form-select" id="p-status">
               <option ${prop.status === 'Active' ? 'selected' : ''}>Active</option>
               <option ${prop.status === 'Inactive' ? 'selected' : ''}>Inactive</option>
             </select></div>
         </div>
         <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
           <div class="form-group"><label class="form-label">SEO</label>
             <select class="form-select" id="p-seo"><option ${prop.seo === 'Yes' ? 'selected' : ''}>Yes</option><option ${prop.seo === 'No' ? 'selected' : ''}>No</option></select></div>
           <div class="form-group"><label class="form-label">H&M</label>
             <select class="form-select" id="p-hm"><option ${prop.hm === 'Yes' ? 'selected' : ''}>Yes</option><option ${prop.hm === 'No' ? 'selected' : ''}>No</option></select></div>
         </div>
         <div class="form-group"><label class="form-label">SEO Assignee</label>
           <select class="form-select" id="p-seo-assignee">
             <option value="">— None —</option>
             ${S.users.map(u => `<option value="${u.name}" ${prop.seoAssignee === u.name ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}
           </select></div>
         <div class="form-group"><label class="form-label">Web Assignee</label>
           <select class="form-select" id="p-web-assignee">
             <option value="">— None —</option>
             ${S.users.map(u => `<option value="${u.name}" ${prop.webAssignee === u.name ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}
           </select></div>`,
        [
          { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
          {
            label: 'Save', cls: 'btn btn-primary', onClick: async () => {
              try {
                const seoName = $('p-seo-assignee').value;
                const webName = $('p-web-assignee').value;
                const seoUser = S.users.find(u => u.name === seoName);
                const webUser = S.users.find(u => u.name === webName);
                await PUT(`/api/master/properties/${prop.id}`, {
                  name: $('p-name').value,
                  url: $('p-url').value,
                  type: $('p-type').value,
                  status: $('p-status').value,
                  seo: $('p-seo').value,
                  hm: $('p-hm').value,
                  seoAssignee: seoName,
                  seoAssigneeId: seoUser?.id || null,
                  webAssignee: webName,
                  webAssigneeId: webUser?.id || null,
                });
                toast('Property updated', 'success'); closeModal(); navigate('properties');
              } catch (e) { toast(e.message, 'error'); }
            }
          },
        ]
      );
    });
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: DEV TRACKER & FEEDBACK WORK LOG (Brand Guidelines & Bulk Sitemap)
// ═══════════════════════════════════════════════════════════════════════════════

// Helper: parse pasted text, XML sitemaps, or lists into clean deduplicated URLs
function parsePastedSitemapUrls(text) {
  if (!text) return [];
  const urls = [];
  const locRegex = /<loc>\s*(https?:\/\/[^<\s]+)\s*<\/loc>/gi;
  let match;
  while ((match = locRegex.exec(text)) !== null) {
    if (match[1]) urls.push(match[1].trim());
  }
  if (urls.length > 0) {
    return [...new Set(urls)];
  }

  const lines = text.split(/[\r\n,]+/);
  for (let l of lines) {
    l = l.trim();
    if (!l) continue;
    const urlMatch = l.match(/https?:\/\/[^\s"'<>]+/i);
    if (urlMatch) {
      urls.push(urlMatch[0].trim());
    } else if (l.startsWith('/') || (l.includes('.') && !l.includes(' '))) {
      urls.push(l);
    }
  }
  return [...new Set(urls)];
}

async function viewDevProjects() {
  setPage('Dev Tracker & Feedback Log', 'Website sitemaps, client feedback rounds, and live work updates');

  const SHEET_URL = 'https://docs.google.com/spreadsheets/d/14PXRHUkFG-gf0DwbGVqeyPA7aQ4LyhDMjAeTVatOI78/edit?gid=0#gid=0';
  let projects = [];
  let activeIdx = 0;
  let activeMainView = 'quick-view'; // 'quick-view' | 'projects-workspace'
  let quickViewMode = 'sites'; // 'sites' (1 row per website) | 'stream' (chronological linear feed)
  let qvTimeSort = 'recent'; // 'recent' (most recent date 1st) | 'oldest' | 'name' | 'updates'
  let qvTimeRange = 'all'; // 'all' | '7d' | '30d' | '90d'
  let qvStatusFilter = 'all'; // 'all' | 'completed' | 'in_progress' | 'pending'
  let activeSubTab = 'feedback'; // 'feedback' | 'sitemap' | 'sheet'
  let sitemapSearch = '';
  let qvSearch = '';

  async function loadData(fresh = false) {
    try {
      const url = fresh ? '/api/master/dev-projects?fresh=true' : '/api/master/dev-projects';
      const data = await GET(url);
      projects = data.projects || [];
    } catch (e) {
      toast('Failed to load dev projects: ' + e.message, 'error');
    }
  }

  await loadData();

  if (!projects.length) {
    mainEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">💻</div>
        <h3>No Dev Projects Found</h3>
        <p>You can create a new website project or fetch live tabs from your Google Sheet.</p>
        <div style="display:flex;gap:10px;justify-content:center;margin-top:16px">
          <button class="btn btn-primary" id="btn-create-first-proj">➕ Create New Website</button>
          <button class="btn btn-secondary" id="btn-initial-fetch">🔄 Fetch from Google Sheets</button>
        </div>
      </div>`;
    $('btn-create-first-proj')?.addEventListener('click', () => openCreateWebsiteModal());
    $('btn-initial-fetch')?.addEventListener('click', async () => {
      toast('Connecting to Google Sheet...', 'info');
      await POST('/api/master/dev-projects/fetch-live');
      await loadData();
      render();
    });
    return;
  }

  function parseDateToSortable(dStr, fallback) {
    const raw = (dStr || fallback || '').trim();
    if (!raw) return 0;
    if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
      const t = Date.parse(raw);
      if (!isNaN(t)) return t;
    }
    const dmy = raw.match(/^(\d{1,2})[\/\.-](\d{1,2})[\/\.-](\d{2,4})/);
    if (dmy) {
      let day = parseInt(dmy[1], 10);
      let month = parseInt(dmy[2], 10) - 1;
      let year = parseInt(dmy[3], 10);
      if (year < 100) year += 2000;
      const d = new Date(year, month, day);
      if (!isNaN(d.getTime())) return d.getTime();
    }
    const t = Date.parse(raw);
    if (!isNaN(t)) return t;
    return 0;
  }

  function formatDisplayDate(dStr, fallback) {
    const raw = (dStr || fallback || '').trim();
    if (!raw) return 'No date set';
    if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
      try {
        const parts = raw.split('T')[0].split('-');
        const d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
        return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      } catch (e) {
        return raw;
      }
    }
    const dmy = raw.match(/^(\d{1,2})[\/\.-](\d{1,2})[\/\.-](\d{2,4})/);
    if (dmy) {
      let day = parseInt(dmy[1], 10);
      let month = parseInt(dmy[2], 10) - 1;
      let year = parseInt(dmy[3], 10);
      if (year < 100) year += 2000;
      const d = new Date(year, month, day);
      if (!isNaN(d.getTime())) {
        return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      }
    }
    return raw;
  }

  function getAllRecentUpdates() {
    const list = [];
    projects.forEach((p, pIdx) => {
      (p.items || []).forEach((item, itemIdx) => {
        const hasNotes = Boolean(item.notes && item.notes.trim().length > 0);
        const hasDevNotes = Boolean(item.devNotes && item.devNotes.trim().length > 0);
        const hasDate = Boolean((item.date && item.date.trim().length > 0) || (item.devDate && item.devDate.trim().length > 0));

        if (hasNotes || hasDevNotes || (hasDate && item.status)) {
          const effectiveDate = item.devDate || item.date || '';
          const sortTime = parseDateToSortable(effectiveDate, item.updatedAt);
          list.push({
            project: p.project,
            projectId: p.id,
            projectIdx: pIdx,
            item,
            itemIdx,
            effectiveDate,
            displayDate: formatDisplayDate(effectiveDate, item.updatedAt),
            sortTime,
            status: item.status || 'Pending',
            feedbackGroup: item.feedbackGroup || '',
            url: item.url || '',
            docLink: (item.feedbackUrl && item.feedbackUrl.startsWith('http')) ? item.feedbackUrl : '',
            notes: item.notes || '',
            devNotes: item.devNotes || '',
            devDate: item.devDate || '',
            feedbackDate: item.date || '',
          });
        }
      });
    });

    list.sort((a, b) => {
      if (b.sortTime !== a.sortTime) return b.sortTime - a.sortTime;
      return (b.item.rowNum || 0) - (a.item.rowNum || 0);
    });

    return list;
  }

  function getWebsitesPulse(allUpdates) {
    const list = projects.map((p, pIdx) => {
      const siteUpdates = allUpdates.filter(u => u.projectIdx === pIdx);
      const latest = siteUpdates[0] || null;
      const pageCount = (p.items || []).filter(it => it.url && !it.isHeader).length;
      const completedPages = (p.items || []).filter(it => it.url && !it.isHeader && (it.status || '').toLowerCase() === 'completed').length;
      return {
        project: p.project,
        projectIdx: pIdx,
        projectId: p.id,
        pageCount,
        completedPages,
        totalUpdates: siteUpdates.length,
        latest,
      };
    });

    if (qvTimeSort === 'recent') {
      list.sort((a, b) => {
        const timeA = a.latest?.sortTime || 0;
        const timeB = b.latest?.sortTime || 0;
        return timeB - timeA;
      });
    } else if (qvTimeSort === 'oldest') {
      list.sort((a, b) => {
        const timeA = a.latest?.sortTime || 0;
        const timeB = b.latest?.sortTime || 0;
        return timeA - timeB;
      });
    } else if (qvTimeSort === 'name') {
      list.sort((a, b) => a.project.localeCompare(b.project));
    } else if (qvTimeSort === 'updates') {
      list.sort((a, b) => b.totalUpdates - a.totalUpdates);
    }

    return list;
  }

  // ── SIMPLE FEEDBACK LOGGER (the Dev Tracker's default view) ───────────────
  // The old Quick View asked people to read a table, two tabs, four filters and
  // a stats strip before they could log one sentence. This view is just the job:
  //   1. pick a website, 2. pick a feedback round (or start the next one),
  //   3. type as many comments as you like — one per line.
  // Every comment is appended as its own row in that project's tab of the Dev
  // Tracker sheet (Feedback-Date = today, Feedback-Notes = the comment, status
  // = Todo) through the same endpoints the advanced workspace uses, so the
  // sheet keeps its normal, filterable shape. The legacy Quick View
  // (renderQuickView, below) and the full workspace are untouched and one click
  // away, which also makes this trivial to revert.
  let sfProjectId = projects[0] ? projects[0].id : '';
  let sfRound = '';        // selected round name, or '__new__'
  let sfComments = '';     // survives re-renders, so choosing a project never eats typed text
  let sfSaving = false;
  let sfLastSaved = null;  // { project, round, count }
  let sfError = '';

  /** Local calendar date (not UTC) — "today" means the user's today. */
  function sfToday() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function sfProject() {
    return projects.find((p) => p.id === sfProjectId) || projects[0] || null;
  }

  /** Feedback rounds of a project, in sheet order. */
  function sfRounds(p) {
    const names = [];
    ((p && p.items) || []).forEach((it) => {
      const g = String(it.feedbackGroup || '').trim();
      // 'General' is the bucket bulk-imported sitemap pages carry — it is a page
      // list, not a feedback round, so it is not offered as one.
      if (!g || g.toLowerCase() === 'general') return;
      if (!names.includes(g)) names.push(g);
    });
    return names;
  }

  /** Next free "Feedback N" name for a project. */
  function sfNextRoundName(p) {
    const names = sfRounds(p);
    let max = 0;
    names.forEach((n) => {
      const m = n.match(/^feedback\s*(\d+)$/i);
      if (m) max = Math.max(max, parseInt(m[1], 10));
    });
    return `Feedback ${max > 0 ? max + 1 : names.length + 1}`;
  }

  /** The textarea, one comment per line. Leading bullets are cosmetic — drop them. */
  function sfParsedComments() {
    return sfComments
      .split('\n')
      .map((line) => line.replace(/^\s*[-–•*·]\s*/, '').trim())
      .filter(Boolean);
  }

  function sfPreviewHtml(comments, proj, roundName) {
    if (sfSaving) return '<span class="df-count">⏳ Saving…</span>';
    if (!comments.length) {
      return `<span class="df-hint-line">Each line becomes its own row · dated ${sfToday()}</span>`;
    }
    return `<span class="df-count">${comments.length} comment${comments.length === 1 ? '' : 's'}</span>
      <span class="df-hint-line">→ <strong>${esc(proj.project)}</strong> · <strong>${esc(roundName)}</strong> · ${sfToday()}</span>`;
  }

  function renderSimpleFeedback(allUpdates) {
    const proj = sfProject();
    if (!proj) return;

    const rounds = sfRounds(proj);
    if (!sfRound || (sfRound !== '__new__' && !rounds.includes(sfRound))) {
      // Default to the newest round — logging into the latest feedback is the
      // common case; a project with no rounds starts a new one.
      sfRound = rounds.length ? rounds[rounds.length - 1] : '__new__';
    }
    const isNewRound = sfRound === '__new__';
    const roundName = isNewRound ? sfNextRoundName(proj) : sfRound;
    const comments = sfParsedComments();
    const all = allUpdates || getAllRecentUpdates();
    const recent = all.slice(0, 6);

    mainEl.innerHTML = `
      <div class="fade-in dev-feedback-view">
        <div class="dev-qv-header">
          <div class="dev-qv-title-group">
            <div class="dev-qv-title"><span>⚡ Dev Tracker — Feedback Log</span></div>
            <span class="dev-sync-tag">Live Google Sheets</span>
          </div>
          <div class="df-head-links">
            <button class="btn btn-secondary btn-sm" id="df-refresh" title="Pull the latest rows from Google Sheets">↻ Refresh</button>
            <a class="dev-sheet-link-btn" href="${SHEET_URL}" target="_blank" rel="noopener">Open sheet ↗</a>
            <button class="btn btn-secondary btn-sm" id="df-advanced" title="Full sitemap / feedback workspace — the advanced view">Advanced workspace →</button>
          </div>
        </div>

        ${sfLastSaved ? `<div class="df-banner success">
          <span class="df-banner-icon">✅</span>
          <span><strong>${sfLastSaved.count} comment${sfLastSaved.count === 1 ? '' : 's'}</strong> saved to
            <strong>${esc(sfLastSaved.project)}</strong> · <strong>${esc(sfLastSaved.round)}</strong> — written to the sheet as new rows.</span>
          <a class="df-banner-link" href="${SHEET_URL}" target="_blank" rel="noopener">Open sheet ↗</a>
        </div>` : ''}
        ${sfError ? `<div class="df-banner error">
          <span class="df-banner-icon">⚠️</span><span>${esc(sfError)}</span>
        </div>` : ''}

        <div class="card df-card">
          <div class="card-header">
            <span class="card-title">💬 Log feedback</span>
            <span class="df-summary">${projects.length} website${projects.length === 1 ? '' : 's'} · ${all.length} logged</span>
          </div>
          <div class="df-body">
            <div class="df-grid">
              <div class="form-group">
                <label class="form-label" for="df-project">1 · Website / project</label>
                <select class="form-select" id="df-project">
                  ${projects.map((p) => `<option value="${esc(p.id)}" ${p.id === proj.id ? 'selected' : ''}>${esc(p.project)}</option>`).join('')}
                </select>
              </div>
              <div class="form-group">
                <label class="form-label" for="df-round">2 · Feedback round</label>
                <select class="form-select" id="df-round">
                  ${rounds.map((r) => `<option value="${esc(r)}" ${r === sfRound ? 'selected' : ''}>💬 ${esc(r)}</option>`).join('')}
                  <option value="__new__" ${isNewRound ? 'selected' : ''}>➕ Start a new round — “${esc(sfNextRoundName(proj))}”</option>
                </select>
              </div>
            </div>

            <div class="form-group">
              <label class="form-label" for="df-comments">3 · Comments
                <span class="df-hint-inline">one per line — add as many as you like</span>
              </label>
              <textarea class="form-textarea" id="df-comments" rows="7"
                placeholder="Paste or type the feedback, one comment per line.&#10;&#10;Homepage hero image should be swapped for the new photo&#10;Services page needs the updated phone number&#10;Add the summer promo banner to the footer">${esc(sfComments)}</textarea>
            </div>

            <div class="df-foot">
              <div class="df-preview" id="df-preview">${sfPreviewHtml(comments, proj, roundName)}</div>
              <button class="btn btn-primary" id="df-save" ${sfSaving ? 'disabled' : ''}>${sfSaving ? '⏳ Saving…' : 'Save to Google Sheet'}</button>
            </div>
          </div>
        </div>

        <div class="card df-recent-card">
          <div class="card-header">
            <span class="card-title">🕓 Recent feedback &amp; work</span>
            <span class="df-summary">${recent.length ? `latest ${recent.length}` : 'nothing yet'}</span>
          </div>
          <div class="df-recent">
            ${recent.length ? recent.map((u) => {
              const st = String(u.status || '').toLowerCase().replace(/\s+/g, '_');
              const note = u.notes || u.devNotes || '—';
              return `<div class="df-recent-row">
                <span class="df-recent-site">${esc(u.project)}</span>
                <span class="df-recent-note" title="${esc(note)}">${esc(note)}</span>
                ${u.feedbackGroup ? `<span class="df-chip">💬 ${esc(u.feedbackGroup)}</span>` : ''}
                <span class="df-chip">${esc(u.displayDate || '')}</span>
                <span class="df-status st-${esc(st || 'pending')}">${esc(u.status || '')}</span>
              </div>`;
            }).join('') : '<div class="df-empty">No feedback or work logged yet — the first comment you save will appear here.</div>'}
          </div>
        </div>
      </div>`;

    // ── wiring ──────────────────────────────────────────────────────────────
    $('df-project')?.addEventListener('change', (e) => {
      sfProjectId = e.target.value;
      sfRound = '';            // let the new project pick its newest round
      sfLastSaved = null;
      sfError = '';
      renderSimpleFeedback();
    });

    $('df-round')?.addEventListener('change', (e) => {
      sfRound = e.target.value;
      sfLastSaved = null;
      sfError = '';
      const p = sfProject();
      const name = sfRound === '__new__' ? sfNextRoundName(p) : sfRound;
      const pv = $('df-preview');
      if (pv) pv.innerHTML = sfPreviewHtml(sfParsedComments(), p, name);
    });

    $('df-comments')?.addEventListener('input', (e) => {
      sfComments = e.target.value;
      const p = sfProject();
      const name = sfRound === '__new__' ? sfNextRoundName(p) : sfRound;
      const pv = $('df-preview');
      if (pv) pv.innerHTML = sfPreviewHtml(sfParsedComments(), p, name);
    });

    $('df-save')?.addEventListener('click', saveSimpleFeedback);

    $('df-advanced')?.addEventListener('click', () => {
      activeMainView = 'projects-workspace';
      render();
    });

    $('df-refresh')?.addEventListener('click', async () => {
      const btn = $('df-refresh');
      if (btn) { btn.disabled = true; btn.textContent = '↻ Refreshing…'; }
      try {
        await POST('/api/master/dev-projects/fetch-live');
        await loadData();
        toast('Pulled the latest rows from Google Sheets', 'success');
      } catch (e) {
        toast('Refresh failed: ' + e.message, 'error');
      }
      renderSimpleFeedback();
    });
  }

  /**
   * Saves the textarea, one comment per line, into the chosen project + round.
   *
   * Sequential on purpose: each append is a real Google Sheets call, and firing
   * ten in parallel is how you get rate-limited halfway through a batch. A
   * failure is reported per-run ("2 of 3 saved") instead of losing the rest.
   */
  async function saveSimpleFeedback() {
    if (sfSaving) return;
    const proj = sfProject();
    if (!proj) return;

    const comments = sfParsedComments();
    if (!comments.length) {
      toast('Type at least one comment first', 'warning');
      $('df-comments')?.focus();
      return;
    }

    const isNewRound = sfRound === '__new__';
    const roundName = isNewRound ? sfNextRoundName(proj) : sfRound;
    const today = sfToday();
    const hadText = sfComments;

    sfSaving = true;
    sfError = '';
    sfLastSaved = null;
    renderSimpleFeedback();

    let saved = 0;
    let sheetMissed = 0;
    const failures = [];

    const addItem = async (note) => {
      try {
        const res = await POST(`/api/master/dev-projects/${encodeURIComponent(proj.id)}/items`, {
          feedbackGroup: roundName,
          date: today,
          status: 'Pending',
          notes: note,
          extra: {},
        });
        if (res && res.sheetResult === null) sheetMissed++;
        saved++;
      } catch (e) {
        failures.push(e.message || String(e));
      }
    };

    try {
      if (isNewRound) {
        // A new round is created together with its first comment (the sheet gets
        // the "Feedback-N URL" section header + the comment in one write); the
        // remaining comments are appended beneath it.
        const res = await POST(`/api/master/dev-projects/${encodeURIComponent(proj.id)}/feedback-round`, {
          feedbackGroup: roundName,
          date: today,
          status: 'Pending',
          notes: comments[0],
        });
        if (res && res.sheetResult === null) sheetMissed++;
        saved = 1;
        for (const note of comments.slice(1)) await addItem(note);
      } else {
        for (const note of comments) await addItem(note);
      }
    } catch (e) {
      failures.push(e.message || String(e));
    }

    sfSaving = false;

    if (failures.length) {
      sfError = `${saved} of ${comments.length} comment${comments.length === 1 ? '' : 's'} saved. Last error: ${failures[failures.length - 1]}`;
      toast(sfError, 'error');
    }
    if (sheetMissed) {
      const msg = `The dashboard saved ${saved}, but ${sheetMissed} Google Sheet write${sheetMissed === 1 ? '' : 's'} failed — use Refresh after checking the sheet connection.`;
      sfError = sfError ? `${sfError} ${msg}` : msg;
      toast(msg, 'warning');
    }

    if (saved > 0) {
      sfLastSaved = { project: proj.project, round: roundName, count: saved };
      sfComments = '';
      sfRound = roundName;      // keep logging into the same round
      try { await loadData(); } catch { /* keep the saved banner even if the reload fails */ }
      if (!failures.length && !sheetMissed) {
        toast(`✅ ${saved} comment${saved === 1 ? '' : 's'} saved to ${proj.project} · ${roundName}`, 'success');
      }
    } else {
      sfComments = hadText;     // put their words back if nothing could be saved
    }
    renderSimpleFeedback();
  }

  function render() {
    const allUpdates = getAllRecentUpdates();

    if (activeMainView === 'quick-view') {
      renderSimpleFeedback(allUpdates);
    } else {
      renderProjectsWorkspaceView(allUpdates);
    }
  }

  function renderQuickView(allUpdates, sitePulses) {
    const q = qvSearch.toLowerCase().trim();
    const refNow = Date.now();

    const matchesTimeRange = (time) => {
      if (qvTimeRange === 'all') return true;
      if (!time) return false;
      const diffDays = (refNow - time) / (1000 * 60 * 60 * 24);
      if (qvTimeRange === '7d') return diffDays >= -2 && diffDays <= 7;
      if (qvTimeRange === '30d') return diffDays >= -2 && diffDays <= 30;
      if (qvTimeRange === '90d') return diffDays >= -2 && diffDays <= 90;
      return true;
    };

    const matchesStatus = (st) => {
      if (qvStatusFilter === 'all') return true;
      const s = (st || '').toLowerCase();
      if (qvStatusFilter === 'completed') return s === 'completed';
      if (qvStatusFilter === 'in_progress') return s === 'in_progress';
      if (qvStatusFilter === 'pending') return s !== 'completed' && s !== 'in_progress';
      return true;
    };

    const filteredSites = sitePulses.filter(sp => {
      if (!matchesTimeRange(sp.latest?.sortTime)) return false;
      if (qvStatusFilter !== 'all') {
        const siteStatus = sp.latest?.status || (sp.completedPages === sp.pageCount && sp.pageCount > 0 ? 'Completed' : 'Pending');
        if (!matchesStatus(siteStatus)) return false;
      }
      if (!q) return true;
      const inName = sp.project.toLowerCase().includes(q);
      const inWork = (sp.latest?.notes || '').toLowerCase().includes(q) || (sp.latest?.devNotes || '').toLowerCase().includes(q);
      const inDate = (sp.latest?.displayDate || '').toLowerCase().includes(q);
      return inName || inWork || inDate;
    });

    let filteredStream = allUpdates.filter(u => {
      if (!matchesTimeRange(u.sortTime)) return false;
      if (!matchesStatus(u.status)) return false;
      if (!q) return true;
      const inName = u.project.toLowerCase().includes(q);
      const inWork = (u.notes || '').toLowerCase().includes(q) || (u.devNotes || '').toLowerCase().includes(q);
      const inUrl = (u.url || '').toLowerCase().includes(q);
      const inDate = (u.displayDate || '').toLowerCase().includes(q);
      return inName || inWork || inUrl || inDate;
    });

    if (qvTimeSort === 'oldest') {
      filteredStream = [...filteredStream].sort((a, b) => a.sortTime - b.sortTime);
    } else if (qvTimeSort === 'name') {
      filteredStream = [...filteredStream].sort((a, b) => a.project.localeCompare(b.project));
    }

    const latestOverall = allUpdates[0];
    const completedTasks = allUpdates.filter(u => (u.status || '').toLowerCase() === 'completed').length;

    mainEl.innerHTML = `
      <div class="fade-in dev-qv-container">
        <!-- Executive Top Bar -->
        <div class="dev-qv-header">
          <div class="dev-qv-title-group">
            <div class="dev-qv-title">
              <span>⚡ Dev Tracker — Quick View</span>
            </div>
            <span class="dev-sync-tag">Live Google Sheets</span>
          </div>

          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <button class="btn btn-primary" id="btn-goto-workspace">
              <span>📂 Open Full Projects &amp; Sitemaps (${projects.length} Sites) →</span>
            </button>
            <button class="btn btn-secondary btn-sm" id="btn-dev-refresh" title="Pull fresh updates directly from Google Sheets">
              <span id="refresh-icon">🔄</span> Refresh Sheet
            </button>
            <a class="dev-sheet-link-btn" href="${SHEET_URL}" target="_blank" title="Open Google Sheet in new tab">
              <svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3"/></svg>
              Open Sheet ↗
            </a>
          </div>
        </div>

        <!-- KPI Strip: Instant Context in 1 Line -->
        <div class="dev-qv-kpis">
          <div class="dev-qv-kpi-card">
            <span class="dev-qv-kpi-label">Connected Websites</span>
            <span class="dev-qv-kpi-val">${projects.length}</span>
          </div>
          <div class="dev-qv-kpi-card">
            <span class="dev-qv-kpi-label">Total Work Logs</span>
            <span class="dev-qv-kpi-val">${allUpdates.length}</span>
          </div>
          <div class="dev-qv-kpi-card">
            <span class="dev-qv-kpi-label">Completed Tasks</span>
            <span class="dev-qv-kpi-val" style="color:var(--success)">${completedTasks}</span>
          </div>
          <div class="dev-qv-kpi-card">
            <span class="dev-qv-kpi-label">Most Recent Activity</span>
            <span class="dev-qv-kpi-val" style="font-size:14px">${esc(latestOverall?.displayDate || 'None')}</span>
          </div>
        </div>

        <!-- Filter & View Switcher Bar with Time Filters -->
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;background:var(--bg-surface);padding:10px 16px;border:1px solid var(--border);border-radius:var(--radius-lg)">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <button class="dev-subnav-btn ${quickViewMode === 'sites' ? 'active' : ''}" id="btn-qv-mode-sites">
              🌐 Websites Pulse (${filteredSites.length})
            </button>
            <button class="dev-subnav-btn ${quickViewMode === 'stream' ? 'active' : ''}" id="btn-qv-mode-stream">
              ⚡ Chronological Stream (${filteredStream.length})
            </button>
          </div>

          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <!-- Time Sort Filter -->
            <div style="display:flex;align-items:center;gap:6px">
              <span style="font-size:12px;color:var(--text-muted);font-weight:600">Sort:</span>
              <select class="form-select" id="qv-sort-select" style="padding:4px 8px;font-size:12px;height:30px;min-width:180px">
                <option value="recent" ${qvTimeSort === 'recent' ? 'selected' : ''}>🕒 Most Recent Date (1st)</option>
                <option value="oldest" ${qvTimeSort === 'oldest' ? 'selected' : ''}>⏳ Oldest Date (1st)</option>
                <option value="name" ${qvTimeSort === 'name' ? 'selected' : ''}>🔤 Website Name (A-Z)</option>
                <option value="updates" ${qvTimeSort === 'updates' ? 'selected' : ''}>📊 Most Updates Logged</option>
              </select>
            </div>

            <!-- Time Range Filter -->
            <div style="display:flex;align-items:center;gap:6px">
              <span style="font-size:12px;color:var(--text-muted);font-weight:600">Time:</span>
              <select class="form-select" id="qv-range-select" style="padding:4px 8px;font-size:12px;height:30px">
                <option value="all" ${qvTimeRange === 'all' ? 'selected' : ''}>All Dates</option>
                <option value="7d" ${qvTimeRange === '7d' ? 'selected' : ''}>Last 7 Days</option>
                <option value="30d" ${qvTimeRange === '30d' ? 'selected' : ''}>Last 30 Days</option>
                <option value="90d" ${qvTimeRange === '90d' ? 'selected' : ''}>Last 90 Days</option>
              </select>
            </div>

            <!-- Status Filter -->
            <div style="display:flex;align-items:center;gap:6px">
              <span style="font-size:12px;color:var(--text-muted);font-weight:600">Status:</span>
              <select class="form-select" id="qv-status-select" style="padding:4px 8px;font-size:12px;height:30px">
                <option value="all" ${qvStatusFilter === 'all' ? 'selected' : ''}>All</option>
                <option value="completed" ${qvStatusFilter === 'completed' ? 'selected' : ''}>🟢 Completed</option>
                <option value="in_progress" ${qvStatusFilter === 'in_progress' ? 'selected' : ''}>🟡 In Progress</option>
                <option value="pending" ${qvStatusFilter === 'pending' ? 'selected' : ''}>⚪ Pending</option>
              </select>
            </div>

            <!-- Search input -->
            <div class="search-bar" style="max-width:180px">
              <input id="qv-search-input" class="search-input" placeholder="Search…" value="${esc(qvSearch)}">
            </div>

            ${(qvSearch || qvTimeRange !== 'all' || qvStatusFilter !== 'all' || qvTimeSort !== 'recent') ? `
              <button class="btn btn-ghost btn-sm" id="btn-qv-reset-filters" style="font-size:11px;padding:3px 7px" title="Reset all filters">
                ✕ Reset
              </button>
            ` : ''}
          </div>
        </div>

        <!-- Content Mode 1: Website Pulse (1 row per website) -->
        ${quickViewMode === 'sites' ? `
          <div class="dev-qv-board">
            <div class="dev-qv-board-header">
              <span>Website</span>
              <span>Recent Work Done</span>
              <span style="text-align:center">Status</span>
              <span style="text-align:right">Action</span>
            </div>

            ${filteredSites.length > 0 ? filteredSites.map(sp => {
              const u = sp.latest;
              const workText = u ? (u.notes || u.devNotes || 'Work logged without notes') : 'No work logged yet';
              const dateText = u?.displayDate || '—';
              const status = u?.status || (sp.completedPages === sp.pageCount && sp.pageCount > 0 ? 'Completed' : 'Pending');

              return `
                <div class="dev-qv-row">
                  <!-- Col 1: Website -->
                  <div class="dev-qv-site-cell">
                    <div class="dev-qv-site-name btn-jump-to-project" data-proj-idx="${sp.projectIdx}" title="Click to view ${esc(sp.project)} full workspace">
                      <span>💻</span>
                      <span>${esc(sp.project)}</span>
                    </div>
                    <div class="dev-qv-site-meta">
                      <span>${sp.pageCount} pages</span>
                      <span>•</span>
                      <span>${sp.totalUpdates} updates</span>
                      ${sp.completedPages === sp.pageCount && sp.pageCount > 0 ? '<span style="color:var(--success);font-weight:600">Ready</span>' : ''}
                    </div>
                  </div>

                  <!-- Col 2: Recent Work Done -->
                  <div class="dev-qv-work-cell">
                    <div class="dev-qv-work-desc" title="${esc(workText)}">
                      ${u ? esc(workText) : '<span style="color:var(--text-muted);font-style:italic">No feedback or development update recorded yet</span>'}
                    </div>
                    ${u ? `
                      <div class="dev-qv-work-meta">
                        <span class="dev-qv-date-pill">📅 ${esc(dateText)}</span>
                        ${u.feedbackGroup ? `<span style="color:var(--text-secondary);font-size:11px">💬 ${esc(u.feedbackGroup)}</span>` : ''}
                        ${u.url ? `<a href="${esc(u.url)}" target="_blank" class="url-cell" style="font-size:11px;color:var(--accent);text-decoration:none">🔗 ${esc(shortUrl(u.url, 28))}</a>` : ''}
                        ${u.docLink ? `<a href="${esc(u.docLink)}" target="_blank" style="font-size:11px;color:var(--text-muted)">📄 Doc ↗</a>` : ''}
                      </div>
                    ` : ''}
                  </div>

                  <!-- Col 3: Status -->
                  <div style="text-align:center">
                    ${statusBadge(status)}
                  </div>

                  <!-- Col 4: Action Button -->
                  <div class="dev-qv-actions-cell">
                    <button class="btn btn-secondary btn-sm btn-jump-to-project" data-proj-idx="${sp.projectIdx}">
                      Open →
                    </button>
                  </div>
                </div>`;
            }).join('') : `
              <div style="padding:40px 20px;text-align:center;color:var(--text-muted)">
                <div style="font-size:28px;margin-bottom:8px">🔍</div>
                <div>No website updates match your current filters.</div>
                <button class="btn btn-secondary btn-sm" id="btn-empty-reset" style="margin-top:12px">Clear Filters</button>
              </div>
            `}
          </div>
        ` : ''}

        <!-- Content Mode 2: Stream (Linear single-line chronological feed) -->
        ${quickViewMode === 'stream' ? `
          <div class="dev-qv-stream">
            <div class="dev-qv-board-header" style="grid-template-columns:100px 180px 1fr 110px 80px;display:grid">
              <span>Date</span>
              <span>Website</span>
              <span>What Was Updated</span>
              <span>Status</span>
              <span style="text-align:right">Action</span>
            </div>

            ${filteredStream.length > 0 ? filteredStream.map(u => `
              <div class="dev-qv-stream-item">
                <span class="dev-qv-date-pill">📅 ${esc(u.displayDate)}</span>
                <span style="font-weight:600;color:var(--text-primary);cursor:pointer" class="btn-jump-to-project" data-proj-idx="${u.projectIdx}">
                  💻 ${esc(u.project)}
                </span>
                <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text-secondary)" title="${esc(u.notes || u.devNotes)}">
                  ${esc(u.notes || u.devNotes || '—')}
                </div>
                <div>${statusBadge(u.status)}</div>
                <div style="text-align:right">
                  <button class="btn btn-ghost btn-sm btn-jump-to-project" data-proj-idx="${u.projectIdx}">
                    Open →
                  </button>
                </div>
              </div>
            `).join('') : `
              <div style="padding:40px 20px;text-align:center;color:var(--text-muted)">
                <div style="font-size:28px;margin-bottom:8px">🔍</div>
                <div>No updates match your current filters.</div>
                <button class="btn btn-secondary btn-sm" id="btn-empty-reset" style="margin-top:12px">Clear Filters</button>
              </div>
            `}
          </div>
        ` : ''}
      </div>`;

    attachQuickViewListeners(allUpdates);
  }

  function attachQuickViewListeners(allUpdates) {
    // Mode switchers
    $('btn-qv-mode-sites')?.addEventListener('click', () => {
      quickViewMode = 'sites';
      render();
    });
    $('btn-qv-mode-stream')?.addEventListener('click', () => {
      quickViewMode = 'stream';
      render();
    });

    // Go to full workspace
    $('btn-goto-workspace')?.addEventListener('click', () => {
      activeMainView = 'projects-workspace';
      render();
    });

    // Time sort filter
    $('qv-sort-select')?.addEventListener('change', (e) => {
      qvTimeSort = e.target.value;
      render();
    });

    // Time range filter
    $('qv-range-select')?.addEventListener('change', (e) => {
      qvTimeRange = e.target.value;
      render();
    });

    // Status filter
    $('qv-status-select')?.addEventListener('change', (e) => {
      qvStatusFilter = e.target.value;
      render();
    });

    // Reset filters
    const resetAll = () => {
      qvSearch = '';
      qvTimeSort = 'recent';
      qvTimeRange = 'all';
      qvStatusFilter = 'all';
      render();
    };
    $('btn-qv-reset-filters')?.addEventListener('click', resetAll);
    $('btn-empty-reset')?.addEventListener('click', resetAll);

    // Search input
    $('qv-search-input')?.addEventListener('input', (e) => {
      qvSearch = e.target.value;
      render();
    });

    // Refresh Sheet
    $('btn-dev-refresh')?.addEventListener('click', async () => {
      const icon = $('refresh-icon');
      if (icon) icon.classList.add('rotating');
      toast('Pulling latest updates directly from Google Sheets...', 'info');
      try {
        await POST('/api/master/dev-projects/fetch-live');
        await loadData(true);
        toast('Google Sheets sync complete!', 'success');
        render();
      } catch (e) {
        toast('Failed to refresh from Sheet: ' + e.message, 'error');
      } finally {
        if (icon) icon.classList.remove('rotating');
      }
    });

    // Jump to specific project workspace
    mainEl.querySelectorAll('.btn-jump-to-project').forEach(btn => {
      btn.addEventListener('click', () => {
        const pIdx = parseInt(btn.dataset.projIdx, 10);
        if (!isNaN(pIdx) && projects[pIdx]) {
          activeIdx = pIdx;
          activeMainView = 'projects-workspace';
          render();
        }
      });
    });
  }

  function renderProjectsWorkspaceView(allUpdates) {
    const proj = projects[activeIdx] || projects[0];
    const items = proj.items || [];

    const sitemapItems = items.filter(it => it.url && !it.isHeader);

    const feedbackGroupsMap = new Map();
    items.forEach((it, origIdx) => {
      const g = it.feedbackGroup || 'General';
      if (!feedbackGroupsMap.has(g)) {
        feedbackGroupsMap.set(g, []);
      }
      feedbackGroupsMap.get(g).push({ ...it, origIdx });
    });

    const feedbackRounds = Array.from(feedbackGroupsMap.entries()).map(([groupName, groupItems]) => {
      const docLink = groupItems.find(it => it.feedbackUrl && it.feedbackUrl.startsWith('http'))?.feedbackUrl || '';
      const dates = groupItems.map(it => it.date).filter(Boolean);
      const primaryDate = dates[0] || '';
      const statuses = groupItems.map(it => it.status).filter(Boolean);
      const isCompleted = statuses.length > 0 && statuses.every(s => s.toLowerCase() === 'completed');
      const hasInProgress = statuses.some(s => s.toLowerCase() === 'in_progress');
      const roundStatus = isCompleted ? 'Completed' : (hasInProgress ? 'In Progress' : (statuses[0] || 'Pending'));

      const workEntries = groupItems.filter(it => it.notes && it.notes.trim().length > 0);
      const devEntries = groupItems.filter(it => it.devNotes && it.devNotes.trim().length > 0);

      return {
        name: groupName,
        docLink,
        primaryDate,
        status: roundStatus,
        items: groupItems,
        workEntries,
        devEntries,
      };
    }).reverse();

    const totalPages = sitemapItems.length;
    const completedPages = sitemapItems.filter(p => (p.status || '').toLowerCase() === 'completed').length;
    const latestFeedback = feedbackRounds[0];

    mainEl.innerHTML = `
      <div class="fade-in">
        <!-- Top Workspace Bar with Return Button -->
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;margin-bottom:16px;padding:12px 18px;background:var(--bg-surface);border:1px solid var(--border);border-radius:var(--radius-lg)">
          <div style="display:flex;align-items:center;gap:10px">
            <button class="btn btn-primary btn-sm" id="btn-back-to-quickview">
              <span>← Back to Quick View</span>
            </button>
            <span style="font-size:13px;font-weight:600;color:var(--text-primary)">
              Project Workspace: <strong>${esc(proj.project)}</strong>
            </span>
          </div>
          <div style="display:flex;align-items:center;gap:10px">
            <button class="btn btn-secondary btn-sm" id="btn-dev-refresh">
              <span id="refresh-icon">🔄</span> Refresh Sheet
            </button>
            <a class="dev-sheet-link-btn" href="${SHEET_URL}" target="_blank">
              Open Sheet ↗
            </a>
          </div>
        </div>

        <!-- Top Action Bar -->
        <div class="dev-header-actions">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <button class="btn btn-primary" id="btn-new-feedback">
              <span>➕ Log New Feedback</span>
            </button>
            <button class="btn btn-secondary" id="btn-create-website">
              <span>🚀 New Website Project</span>
            </button>
            <button class="btn btn-secondary" id="btn-top-import-sitemap">
              <span>📋 Paste Sitemap</span>
            </button>
          </div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <span class="dev-sync-tag" title="Connected to Google Sheet ID: 14PXRHUkFG-gf0DwbGVqeyPA7aQ4LyhDMjAeTVatOI78">
              Live Google Sheets Sync
            </span>
          </div>
        </div>

        <!-- Project Selector Pills -->
        <div class="dev-project-pills">
          ${projects.map((p, i) => {
            const pageCount = (p.items || []).filter(it => it.url && !it.isHeader).length;
            return `
              <button class="dev-project-pill ${i === activeIdx ? 'active' : ''}" data-idx="${i}">
                <span>💻 ${esc(p.project)}</span>
                <span class="dev-pill-badge">${pageCount} pages</span>
              </button>`;
          }).join('')}
          <button class="btn btn-ghost btn-sm" id="btn-pill-add-website" style="align-self:center;margin-left:4px" title="Create new website project">
            + New Site
          </button>
        </div>

        <!-- Stats Overview Cards -->
        <div class="dev-stats-row">
          <div class="dev-stat-card">
            <div class="dev-stat-val">${totalPages}</div>
            <div class="dev-stat-label">Sitemap Pages (${completedPages} Completed)</div>
          </div>
          <div class="dev-stat-card">
            <div class="dev-stat-val">${feedbackRounds.length}</div>
            <div class="dev-stat-label">Feedback Rounds</div>
          </div>
          <div class="dev-stat-card">
            <div class="dev-stat-val" style="font-size:16px;padding-top:4px">${esc(latestFeedback?.primaryDate || 'None')}</div>
            <div class="dev-stat-label">Latest Feedback Date (${esc(latestFeedback?.name || '—')})</div>
          </div>
          <div class="dev-stat-card">
            <div class="dev-stat-val" style="color:var(--success)">
              ${Math.round((completedPages / (totalPages || 1)) * 100)}%
            </div>
            <div class="dev-stat-label">Website Readiness</div>
          </div>
        </div>

        <!-- Sub-View Tabs -->
        <div class="dev-subnav-tabs">
          <button class="dev-subnav-btn ${activeSubTab === 'feedback' ? 'active' : ''}" data-subtab="feedback">
            💬 Feedback &amp; Work Log (${feedbackRounds.length})
          </button>
          <button class="dev-subnav-btn ${activeSubTab === 'sitemap' ? 'active' : ''}" data-subtab="sitemap">
            🗺️ Website Sitemap / Pages (${totalPages})
          </button>
          <button class="dev-subnav-btn ${activeSubTab === 'sheet' ? 'active' : ''}" data-subtab="sheet">
            📊 Full Sheet Grid (${items.length} rows)
          </button>
        </div>

        <!-- Sub-View Content -->
        <div id="dev-subtab-container">
          ${renderSubTabContent(proj, items, sitemapItems, feedbackRounds)}
        </div>
      </div>`;

    attachWorkspaceEventListeners(proj, feedbackRounds, allUpdates);
  }

  function renderSubTabContent(proj, items, sitemapItems, feedbackRounds) {
    if (activeSubTab === 'feedback') {
      if (!feedbackRounds.length) {
        return `
          <div class="card" style="text-align:center;padding:40px 20px">
            <div style="font-size:32px;margin-bottom:12px">💬</div>
            <h3 style="margin-bottom:8px;font-family:var(--font-heading)">No Feedback Logged Yet</h3>
            <p style="color:var(--text-muted);font-size:13px;max-width:420px;margin:0 auto 18px">
              When client sends feedback via email or Google Docs, click below to record the arrival date, doc link, and work notes.
            </p>
            <button class="btn btn-primary" id="btn-empty-feedback">
              ➕ Log First Feedback Round
            </button>
          </div>`;
      }

      return `
        <div class="feedback-rounds-container">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
            <div style="font-size:12px;color:var(--text-muted)">
              Showing all feedback rounds for <strong>${esc(proj.project)}</strong>. Every comment and status change is saved directly to Google Sheets.
            </div>
            <button class="btn btn-primary btn-sm" id="btn-add-fb-top">
              ➕ Log New Feedback
            </button>
          </div>

          ${feedbackRounds.map(round => `
            <div class="feedback-round-card">
              <div class="feedback-round-header">
                <div class="feedback-round-title-row">
                  <div class="feedback-round-title">
                    <span>💬</span>
                    <span>${esc(round.name)}</span>
                  </div>
                  <span class="badge badge-dim" style="font-size:11px">
                    📅 Arrived: ${esc(round.primaryDate || 'Date not set')}
                  </span>
                  ${statusBadge(round.status)}
                </div>

                <div class="feedback-round-actions">
                  ${round.docLink ? `
                    <a href="${esc(round.docLink)}" target="_blank" class="btn btn-secondary btn-sm" style="display:inline-flex;align-items:center;gap:6px">
                      <svg width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
                      Open Doc ↗
                    </a>` : ''}
                  <button class="btn btn-secondary btn-sm btn-card-add-work" data-round="${esc(round.name)}">
                    💬 + Add Work Comment
                  </button>
                </div>
              </div>

              <div class="feedback-work-list">
                ${round.workEntries.length > 0 ? round.workEntries.map(entry => `
                  <div class="feedback-work-entry">
                    <div class="feedback-work-entry-top">
                      <div class="feedback-work-meta">
                        <span style="font-weight:600;color:var(--text-primary)">📅 ${esc(entry.date || 'No date')}</span>
                        <span>•</span>
                        <span>${statusBadge(entry.status)}</span>
                        ${entry.url ? `<span class="url-cell" style="font-size:11px"><a href="${esc(entry.url)}" target="_blank">${esc(shortUrl(entry.url, 28))}</a></span>` : ''}
                      </div>
                      <div style="display:flex;align-items:center;gap:6px">
                        <span class="dev-sync-tag" style="font-size:10px;padding:1px 6px">Synced (Row ${entry.rowNum || entry.origIdx + 2})</span>
                        <button class="btn btn-ghost btn-sm btn-edit-entry" data-orig-idx="${entry.origIdx}" title="Edit note or status">✏️</button>
                      </div>
                    </div>
                    <div class="feedback-work-note">${esc(entry.notes)}</div>
                  </div>
                `).join('') : `
                  <div style="padding:14px 18px;background:var(--bg-surface-2);border-radius:var(--radius-sm);border:1px dashed var(--border);color:var(--text-muted);font-size:13px;display:flex;justify-content:space-between;align-items:center">
                    <span>No work comments logged for this feedback round yet.</span>
                    <button class="btn btn-secondary btn-sm btn-card-add-work" data-round="${esc(round.name)}">
                      💬 Record Work Done
                    </button>
                  </div>
                `}
              </div>

              ${(round.devEntries || []).length > 0 ? `
                <div class="feedback-work-list" style="border-top:1px dashed var(--border)">
                  <div style="padding:12px 18px 0;font-size:11px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;color:var(--text-muted)">
                    🛠 Development Updates <span style="font-weight:400;text-transform:none">(sheet columns C &amp; D)</span>
                  </div>
                  ${(round.devEntries || []).map(entry => `
                    <div class="feedback-work-entry">
                      <div class="feedback-work-entry-top">
                        <div class="feedback-work-meta">
                          <span style="font-weight:600;color:var(--text-primary)">📅 ${esc(entry.devDate || 'No date')}</span>
                          <span>•</span>
                          <span class="badge badge-dim" style="font-size:10px">Development</span>
                          ${entry.url ? `<span class="url-cell" style="font-size:11px"><a href="${esc(entry.url)}" target="_blank">${esc(shortUrl(entry.url, 28))}</a></span>` : ''}
                        </div>
                        <div style="display:flex;align-items:center;gap:6px">
                          <span class="dev-sync-tag" style="font-size:10px;padding:1px 6px">Synced (Row ${entry.rowNum || entry.origIdx + 2})</span>
                          <button class="btn btn-ghost btn-sm btn-edit-entry" data-orig-idx="${entry.origIdx}" title="Edit development date / notes">✏️</button>
                        </div>
                      </div>
                      <div class="feedback-work-note">${esc(entry.devNotes)}</div>
                    </div>
                  `).join('')}
                </div>` : ''}
            </div>
          `).join('')}
        </div>`;
    }

    if (activeSubTab === 'sitemap') {
      const filtered = sitemapItems.filter(p => {
        if (!sitemapSearch) return true;
        const q = sitemapSearch.toLowerCase();
        return (p.url || '').toLowerCase().includes(q)
          || (p.notes || '').toLowerCase().includes(q)
          || (p.devNotes || '').toLowerCase().includes(q)
          || (p.devDate || '').toLowerCase().includes(q)
          || (p.status || '').toLowerCase().includes(q);
      });

      return `
        <div class="card">
          <div class="card-header" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:gap;gap:12px">
            <div style="display:flex;align-items:center;gap:10px">
              <span class="card-title">🗺️ Website Sitemap (${sitemapItems.length} pages)</span>
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <div class="search-bar" style="max-width:220px">
                <input id="sitemap-search-input" class="search-input" placeholder="Search pages…" value="${esc(sitemapSearch)}">
              </div>
              <button class="btn btn-primary btn-sm" id="btn-sitemap-bulk-import">
                📋 Paste / Bulk Import
              </button>
              <button class="btn btn-secondary btn-sm" id="btn-sitemap-add-page">
                ➕ Add Page
              </button>
            </div>
          </div>
          <div class="table-wrap">
            <table class="table-smart-fit">
              <thead>
                <tr>
                  <th style="width:40px">#</th>
                  <th>Page URL</th>
                  <th>Preview</th>
                  <th style="width:160px">Status</th>
                  <th style="width:190px">🛠 Development Update (Col C/D)</th>
                  <th>Feedback Notes (Col G)</th>
                  <th style="width:70px;text-align:center">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${filtered.length ? filtered.map((item, localIdx) => {
        const origIdx = items.indexOf(item);
        return `
                    <tr>
                      <td style="color:var(--text-muted);font-size:11px">${localIdx + 1}</td>
                      <td style="font-weight:500;font-family:var(--font-mono);font-size:12px;color:var(--text-primary)">
                        ${esc(item.url)}
                      </td>
                      <td>
                        <a href="${esc(item.url)}" target="_blank" class="btn btn-ghost btn-sm" style="padding:3px 7px;font-size:11px" title="Open page">
                          Open ↗
                        </a>
                      </td>
                      <td>
                        <select class="form-select sitemap-status-select" data-orig-idx="${origIdx}" style="padding:4px 8px;font-size:12px;height:28px">
                          ${['todo', 'in_progress', 'completed', 'review', 'blocked'].map(s => `
                            <option value="${s}" ${(item.status || '').toLowerCase() === s.toLowerCase() ? 'selected' : ''}>
                              ${s === 'completed' ? '🟢 Completed' : (s === 'in_progress' ? '🟡 In Progress' : (s === 'review' ? '🔵 Review' : '⚪ ' + s))}
                            </option>
                          `).join('')}
                        </select>
                      </td>
                      <td style="font-size:12px;color:var(--text-muted);max-width:240px">
                        ${item.devNotes ? `
                          <div style="font-size:11px;color:var(--text-secondary);font-weight:600">${esc(item.devDate || 'No date')}</div>
                          <div title="${esc(item.devNotes)}">${esc(item.devNotes)}</div>
                        ` : '<span style="color:var(--text-muted)">—</span>'}
                      </td>
                      <td style="font-size:12px;color:var(--text-muted);max-width:240px" title="${esc(item.notes || '')}">
                        ${esc(item.notes || '—')}
                      </td>
                      <td style="text-align:center">
                        <button class="btn btn-ghost btn-sm btn-edit-entry" data-orig-idx="${origIdx}" title="Edit page details">
                          ✏️
                        </button>
                      </td>
                    </tr>`;
      }).join('') : `
                  <tr>
                    <td colspan="7" style="text-align:center;padding:32px;color:var(--text-muted)">
                      No sitemap pages found. Click <strong>"📋 Paste / Bulk Import"</strong> to paste your website's sitemap URLs.
                    </td>
                  </tr>
                `}
              </tbody>
            </table>
          </div>
        </div>`;
    }

    if (activeSubTab === 'sheet') {
      const sheetCols = proj.columns || {};
      const extras = proj.extraColumns || sheetCols.extras || [];
      const colLetter = (i) => (typeof i === 'number' && i >= 0 && i < 26 ? String.fromCharCode(65 + i) : '?');
      const baseCols = [
        { key: 'url', label: 'URL / Page', index: typeof sheetCols.url === 'number' ? sheetCols.url : 0 },
        { key: 'status', label: 'Status', index: typeof sheetCols.status === 'number' ? sheetCols.status : 1 },
        { key: 'devDate', label: 'Development Date', index: sheetCols.devDate },
        { key: 'devNotes', label: 'Development Updates', index: sheetCols.devNotes },
        { key: 'feedbackUrl', label: 'Feedback URL', index: sheetCols.feedbackUrl },
        { key: 'date', label: 'Feedback Date', index: sheetCols.date },
        { key: 'notes', label: 'Feedback Notes', index: sheetCols.notes },
      ].filter(c => typeof c.index === 'number' && c.index >= 0);
      const sheetTableCols = [
        ...baseCols,
        ...extras.map(e => ({ key: e.key, label: e.label || e.key, index: e.index, kind: e.kind, extra: true })),
      ].sort((a, b) => a.index - b.index);
      const cellValue = (item, c) => String((c.extra ? (item.extra || {})[c.key] : item[c.key]) || '');
      const sheetCell = (item, c) => {
        const raw = cellValue(item, c);
        if (c.key === 'url') {
          return `<td class="url-cell">${raw ? `<a href="${esc(raw)}" target="_blank">${esc(shortUrl(raw, 40))}</a>` : '<span style="color:var(--text-muted)">&#8212;</span>'}</td>`;
        }
        if (c.key === 'status') return `<td>${statusBadge(item.status)}</td>`;
        if (c.key === 'feedbackUrl') {
          return `<td style="font-size:11px">${raw ? (raw.startsWith('http') ? `<a href="${esc(raw)}" target="_blank" class="btn btn-ghost btn-sm" style="padding:2px 6px">View Doc &#8599;</a>` : esc(raw)) : '&#8212;'}</td>`;
        }
        const badge = c.extra && raw ? ' <span class="badge" style="font-size:9.5px">custom</span>' : '';
        return `<td style="font-size:12px;color:var(--text-secondary);max-width:250px" title="${esc(raw)}">${esc(raw || '-')}${badge}</td>`;
      };
      return `
        <div class="card">
          <div class="card-header" style="display:flex;justify-content:space-between;align-items:center">
            <span class="card-title">📊 Google Sheet Tab: ${esc(proj.project)}</span>
            <div style="display:flex;align-items:center;gap:10px">
              <span class="dev-sync-tag">1:1 Row Level Sync</span>
              <a href="${SHEET_URL}" target="_blank" class="btn btn-secondary btn-sm">Open in Sheets ↗</a>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th style="width:50px">Row</th>
                  ${sheetTableCols.map(c => `<th${c.extra ? ' title="Column added to the sheet by hand — understood automatically"' : ''}>Col ${colLetter(c.index)}: ${esc(c.label)}</th>`).join('')}
                  <th style="width:60px">Edit</th>
                </tr>
              </thead>
              <tbody>
                ${items.map((item, idx) => `
                  <tr style="${item.isHeader ? 'background:rgba(37,99,235,0.06);font-weight:600' : ''}">
                    <td style="color:var(--text-muted);font-size:11px">${item.rowNum || idx + 2}</td>
                    ${sheetTableCols.map(c => sheetCell(item, c)).join('')}
                    <td>
                      <button class="btn btn-ghost btn-sm btn-edit-entry" data-orig-idx="${idx}">&#9998;</button>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
          ${extras.length ? `<div style="font-size:11px;color:var(--text-muted);padding:8px 4px">
            Custom column${extras.length === 1 ? '' : 's'} detected from this tab's header row (${esc(extras.map(e => e.label).join(', '))}) — read, editable and answerable by the assistant automatically.
          </div>` : ''}
        </div>`;
    }

    return '';
  }

  function attachWorkspaceEventListeners(proj, feedbackRounds, allUpdates) {
    $('btn-back-to-quickview')?.addEventListener('click', () => {
      activeMainView = 'quick-view';
      render();
    });

    mainEl.querySelectorAll('.dev-project-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        activeIdx = parseInt(btn.dataset.idx, 10);
        render();
      });
    });

    mainEl.querySelectorAll('.dev-subnav-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        activeSubTab = btn.dataset.subtab;
        render();
      });
    });

    const searchInput = $('sitemap-search-input');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        sitemapSearch = e.target.value;
        const container = $('dev-subtab-container');
        if (container) {
          const sitemapItems = (proj.items || []).filter(it => it.url && !it.isHeader);
          container.innerHTML = renderSubTabContent(proj, proj.items || [], sitemapItems, feedbackRounds);
          attachWorkspaceEventListeners(proj, feedbackRounds, allUpdates);
        }
      });
    }

    $('btn-dev-refresh')?.addEventListener('click', async () => {
      const icon = $('refresh-icon');
      if (icon) icon.classList.add('rotating');
      toast('Pulling latest updates directly from Google Sheets...', 'info');
      try {
        await POST('/api/master/dev-projects/fetch-live');
        await loadData(true);
        toast('Google Sheets sync complete!', 'success');
        render();
      } catch (e) {
        toast('Failed to refresh from Sheet: ' + e.message, 'error');
      } finally {
        if (icon) icon.classList.remove('rotating');
      }
    });

    // New Feedback button
    const triggerNewFeedback = () => openNewFeedbackModal(proj, feedbackRounds);
    $('btn-new-feedback')?.addEventListener('click', triggerNewFeedback);
    $('btn-add-fb-top')?.addEventListener('click', triggerNewFeedback);
    $('btn-empty-feedback')?.addEventListener('click', triggerNewFeedback);

    // Create New Website
    const triggerNewWebsite = () => openCreateWebsiteModal();
    $('btn-create-website')?.addEventListener('click', triggerNewWebsite);
    $('btn-pill-add-website')?.addEventListener('click', triggerNewWebsite);

    // Bulk Sitemap Import
    const triggerBulkSitemap = () => openBulkSitemapModal(proj);
    $('btn-top-import-sitemap')?.addEventListener('click', triggerBulkSitemap);
    $('btn-sitemap-bulk-import')?.addEventListener('click', triggerBulkSitemap);

    // Single Add Page
    const triggerAddPage = () => openAddPageModal(proj);
    $('btn-add-page')?.addEventListener('click', triggerAddPage);
    $('btn-sitemap-add-page')?.addEventListener('click', triggerAddPage);

    mainEl.querySelectorAll('.btn-card-add-work').forEach(btn => {
      btn.addEventListener('click', () => {
        const roundName = btn.dataset.round;
        openAddWorkCommentModal(proj, roundName);
      });
    });

    mainEl.querySelectorAll('.btn-edit-entry').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.origIdx, 10);
        const item = (proj.items || [])[idx];
        if (item) openEditItemModal(proj, item, idx);
      });
    });

    mainEl.querySelectorAll('.sitemap-status-select').forEach(sel => {
      sel.addEventListener('change', async () => {
        const idx = parseInt(sel.dataset.origIdx, 10);
        const newStatus = sel.value;
        const item = (proj.items || [])[idx];
        if (!item) return;

        try {
          await PUT(`/api/master/dev-projects/${proj.id}/items/${idx}`, {
            status: newStatus,
          });
          item.status = newStatus;
          toast(`Updated "${shortUrl(item.url, 25)}" status to ${newStatus} & synced to Google Sheet!`, 'success', 2500);
        } catch (e) {
          toast('Failed to update status: ' + e.message, 'error');
        }
      });
    });
  }


    // ── Modal: Create New Website Project with Sitemap & Feedback ──
  function openCreateWebsiteModal() {
    const today = new Date().toISOString().split('T')[0];

    openModal('🚀 Create New Website Project',
      `<div class="form-group">
         <label class="form-label">Website / Project Name *</label>
         <input class="form-input" id="cwp-name" placeholder="e.g. Acme Corp or Sunshine Dental">
         <span style="font-size:11px;color:var(--text-muted)">Will create a dedicated tab in your Google Sheet</span>
       </div>
       <div class="form-group">
         <label class="form-label">Copy &amp; Paste Sitemap URLs (XML or Links)</label>
         <textarea class="sitemap-import-textarea" id="cwp-sitemap" rows="5" placeholder="Paste full XML sitemap or list of URLs copied from browser/text..."></textarea>
         <div id="cwp-counter-badge" class="sitemap-detected-badge" style="display:none;margin-top:6px">
           Detected 0 URLs
         </div>
       </div>
       <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px">
         <div class="form-group">
           <label class="form-label">Feedback Source / Google Doc</label>
           <input class="form-input" id="cwp-fb-url" placeholder="https://docs.google.com/document/d/...">
         </div>
         <div class="form-group">
           <label class="form-label">Date Arrived</label>
           <input class="form-input" id="cwp-date" type="date" value="${today}">
         </div>
       </div>
       <div class="form-group">
         <label class="form-label">Initial Notes / Scope</label>
         <textarea class="form-textarea" id="cwp-notes" rows="2" placeholder="Initial requirements, design phase, or client requests..."></textarea>
       </div>`,
      [
        { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
        {
          label: 'Create Website & Sync to Google Sheet',
          cls: 'btn btn-primary',
          onClick: async () => {
            const projectName = $('cwp-name')?.value.trim();
            if (!projectName) {
              toast('Website project name is required', 'warning');
              return;
            }
            const sitemapText = $('cwp-sitemap')?.value || '';
            const urls = parsePastedSitemapUrls(sitemapText);
            const feedbackUrl = $('cwp-fb-url')?.value.trim() || '';
            const date = $('cwp-date')?.value || today;
            const notes = $('cwp-notes')?.value.trim() || '';

            try {
              toast('Creating project tab and saving sitemap to Google Sheet...', 'info');
              await POST('/api/master/dev-projects/create-project', {
                projectName,
                urls,
                feedbackUrl,
                date,
                notes,
                status: 'todo',
              });
              closeModal();
              toast(`✅ Website "${projectName}" created with ${urls.length} sitemap pages in Google Sheets!`, 'success');
              await loadData(true);
              activeIdx = projects.findIndex(p => p.project.toLowerCase() === projectName.toLowerCase());
              if (activeIdx === -1) activeIdx = projects.length - 1;
              activeSubTab = urls.length ? 'sitemap' : 'feedback';
              render();
            } catch (e) {
              toast('Failed to create project: ' + e.message, 'error');
            }
          },
        },
      ]
    );

    // Live URL counter listener
    $('cwp-sitemap')?.addEventListener('input', (e) => {
      const detected = parsePastedSitemapUrls(e.target.value);
      const badge = $('cwp-counter-badge');
      if (badge) {
        if (detected.length > 0) {
          badge.style.display = 'inline-flex';
          badge.textContent = `🟢 Detected ${detected.length} valid URLs`;
        } else {
          badge.style.display = 'none';
        }
      }
    });
  }

  // ── Modal: Bulk Import / Paste Sitemap into Existing Project ──
  function openBulkSitemapModal(proj) {
    openModal(`📋 Paste Sitemap into "${proj.project}"`,
      `<p style="font-size:12px;color:var(--text-muted);margin-bottom:12px">
         Copy any sitemap (XML, list of URLs, or links from your browser) and paste below. They will be automatically extracted and appended to Google Sheets.
       </p>
       <div class="form-group">
         <label class="form-label">Paste Sitemap Content *</label>
         <textarea class="sitemap-import-textarea" id="bs-text" rows="6" placeholder="Paste XML sitemap (e.g. <loc>https://...</loc>) or plaintext URLs separated by newlines..."></textarea>
         <div id="bs-counter-badge" class="sitemap-detected-badge" style="display:none;margin-top:6px">
           Detected 0 URLs
         </div>
       </div>
       <div class="form-group">
         <label class="form-label">Initial Status for Imported Pages</label>
         <select class="form-select" id="bs-status">
           <option value="todo" selected>⚪ Todo</option>
           <option value="in_progress">🟡 In Progress</option>
           <option value="completed">🟢 Completed</option>
           <option value="review">🔵 Review</option>
         </select>
       </div>`,
      [
        { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
        {
          label: 'Import & Append to Google Sheet',
          cls: 'btn btn-primary',
          onClick: async () => {
            const text = $('bs-text')?.value || '';
            const urls = parsePastedSitemapUrls(text);
            if (!urls.length) {
              toast('No valid URLs detected in the pasted text', 'warning');
              return;
            }
            const status = $('bs-status')?.value || 'todo';

            try {
              toast(`Appending ${urls.length} URLs to Google Sheet "${proj.project}"...`, 'info');
              await POST(`/api/master/dev-projects/${proj.id}/bulk-sitemap`, {
                urls,
                status,
              });
              closeModal();
              toast(`✅ Successfully imported ${urls.length} pages into sitemap & Google Sheet!`, 'success');
              await loadData();
              activeSubTab = 'sitemap';
              render();
            } catch (e) {
              toast('Bulk import failed: ' + e.message, 'error');
            }
          },
        },
      ]
    );

    $('bs-text')?.addEventListener('input', (e) => {
      const detected = parsePastedSitemapUrls(e.target.value);
      const badge = $('bs-counter-badge');
      if (badge) {
        if (detected.length > 0) {
          badge.style.display = 'inline-flex';
          badge.textContent = `🟢 Detected ${detected.length} valid URLs`;
        } else {
          badge.style.display = 'none';
        }
      }
    });
  }

  // ── Modal: Log New Feedback Came In ──
  function openNewFeedbackModal(proj, feedbackRounds) {
    const today = new Date().toISOString().split('T')[0];
    const nextNum = feedbackRounds.length + 1;
    const defaultRoundName = `Feedback ${nextNum}`;

    openModal('➕ Log New Client Feedback',
      `<div class="form-group">
         <label class="form-label">Project</label>
         <input class="form-input" value="${esc(proj.project)}" disabled style="opacity:0.8">
       </div>
       <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px">
         <div class="form-group">
           <label class="form-label">Feedback Round / Title *</label>
           <input class="form-input" id="fb-round-name" value="${esc(defaultRoundName)}" placeholder="e.g. Feedback 4 or Client Email Rev 2">
         </div>
         <div class="form-group">
           <label class="form-label">Date Feedback Came In *</label>
           <input class="form-input" id="fb-date" type="date" value="${today}">
         </div>
       </div>
       <div class="form-group">
         <label class="form-label">Feedback Source / Google Doc Link</label>
         <input class="form-input" id="fb-url" placeholder="https://docs.google.com/document/d/... or Loom URL">
         <span style="font-size:11px;color:var(--text-muted);margin-top:4px;display:block">Paste Google Doc, client email link, or review document URL</span>
       </div>
       <div class="form-group">
         <label class="form-label">Initial Status</label>
         <select class="form-select" id="fb-status">
           <option value="todo" selected>⚪ Todo / New Feedback</option>
           <option value="in_progress">🟡 In Progress (Working on it)</option>
           <option value="review">🔵 Review (Waiting for client)</option>
           <option value="completed">🟢 Completed</option>
         </select>
       </div>
       <div class="form-group">
         <label class="form-label">Initial Work Notes / Details</label>
         <textarea class="form-textarea" id="fb-notes" rows="3" placeholder="Summary of what client requested or initial tasks to do..."></textarea>
       </div>
       <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px">
         <div class="form-group">
           <label class="form-label">🛠 Development Date (Col C)</label>
           <input class="form-input" id="fb-dev-date" type="date" value="${today}">
         </div>
         <div class="form-group">
           <label class="form-label">🛠 Development Notes (Col D)</label>
           <input class="form-input" id="fb-dev-notes" placeholder="Optional — what was built/changed">
         </div>
       </div>`,
      [
        { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
        {
          label: 'Save & Sync to Google Sheet',
          cls: 'btn btn-primary',
          onClick: async () => {
            const roundName = $('fb-round-name')?.value.trim() || defaultRoundName;
            const date = $('fb-date')?.value || today;
            const feedbackUrl = $('fb-url')?.value.trim() || '';
            const status = $('fb-status')?.value || 'todo';
            const notes = $('fb-notes')?.value.trim() || '';
            const devNotes = $('fb-dev-notes')?.value.trim() || '';
            const devDate = devNotes ? ($('fb-dev-date')?.value || today) : '';

            try {
              toast('Creating new feedback round & syncing to Google Sheet...', 'info');
              await POST(`/api/master/dev-projects/${proj.id}/feedback-round`, {
                feedbackGroup: roundName,
                feedbackUrl,
                date,
                notes,
                status,
                devDate,
                devNotes,
              });
              closeModal();
              toast(`✅ "${roundName}" logged & synced directly to Google Sheet!`, 'success');
              await loadData();
              activeSubTab = 'feedback';
              render();
            } catch (e) {
              toast('Error creating feedback: ' + e.message, 'error');
            }
          },
        },
      ]
    );
  }

  // ── Modal: Add Work Comment to a Feedback Round ──
  function openAddWorkCommentModal(proj, roundName) {
    const today = new Date().toISOString().split('T')[0];

    openModal(`💬 Add Work Comment to "${roundName}"`,
      `<div class="form-group">
         <label class="form-label">Feedback Round</label>
         <input class="form-input" value="${esc(roundName)}" disabled style="opacity:0.8">
       </div>
       <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px">
         <div class="form-group">
           <label class="form-label">Date Worked *</label>
           <input class="form-input" id="wc-date" type="date" value="${today}">
         </div>
         <div class="form-group">
           <label class="form-label">Status Update</label>
           <select class="form-select" id="wc-status">
             <option value="in_progress" selected>🟡 In Progress</option>
             <option value="completed">🟢 Completed</option>
             <option value="review">🔵 Review / Waiting</option>
             <option value="todo">⚪ Todo</option>
           </select>
         </div>
       </div>
       <div class="form-group">
         <label class="form-label">What Did You Work On? (Work Comment) *</label>
         <textarea class="form-textarea" id="wc-notes" rows="4" placeholder="Explain what you worked on, changes made, pages updated, or % progress..."></textarea>
       </div>
       <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px">
         <div class="form-group">
           <label class="form-label">🛠 Development Date (Col C)</label>
           <input class="form-input" id="wc-dev-date" type="date" value="${today}">
         </div>
         <div class="form-group">
           <label class="form-label">🛠 Development Notes (Col D)</label>
           <input class="form-input" id="wc-dev-notes" placeholder="Optional — e.g. All the pages are completed">
         </div>
       </div>                ${(() => {
          const extras = proj.extraColumns || (proj.columns && proj.columns.extras) || [];
          if (!extras.length) return '';
          return `<div class="form-group">
            <label class="form-label">Custom columns on this tab</label>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px">
              ${extras.map(e => `
                <div>
                  <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">${esc(e.label || e.key)} ${e.kind ? `<span class="badge" style="font-size:9.5px">${esc(e.kind)}</span>` : ''}</div>
                  <input class="form-input wc-extra" data-key="${esc(e.key)}" placeholder="${esc(e.label || e.key)}">
                </div>`).join('')}
            </div>
          </div>`;
        })()}`,

      [
        { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
        {
          label: 'Save Work Comment & Sync to Sheet',
          cls: 'btn btn-primary',
          onClick: async () => {
            const notes = $('wc-notes')?.value.trim();
            if (!notes) {
              toast('Please describe what you worked on', 'warning');
              return;
            }
            const date = $('wc-date')?.value || today;
            const status = $('wc-status')?.value || 'in_progress';
            const devNotes = $('wc-dev-notes')?.value.trim() || '';
            const devDate = devNotes ? ($('wc-dev-date')?.value || today) : '';
            // Hand-added columns of THIS tab — included so a custom column never
            // gets blanked when a new work comment row is appended.
            const extras = proj.extraColumns || (proj.columns && proj.columns.extras) || [];
            const extra = {};
            if (extras.length) {
              mainEl.querySelectorAll('.wc-extra').forEach(inp => { extra[inp.dataset.key] = inp.value ?? ''; });
            }

            try {
              toast('Saving comment & updating Google Sheet...', 'info');
              await POST(`/api/master/dev-projects/${proj.id}/items`, {
                feedbackGroup: roundName,
                date,
                status,
                notes,
                devDate,
                devNotes,
                extra,
              });
              closeModal();
              toast('✅ Work comment saved & updated in Google Sheet!', 'success');
              await loadData();
              render();
            } catch (e) {
              toast('Failed to save comment: ' + e.message, 'error');
            }
          },
        },
      ]
    );
  }

  // ── Modal: Edit Item / Work Note ──
  function openEditItemModal(proj, item, itemIdx) {
    const today = new Date().toISOString().split('T')[0];
    // Hand-added columns of THIS tab (auto-discovered from the sheet header) are
    // editable here too — they are written back to their own cells, so a custom
    // column never gets blanked by editing the row.
    const extras = proj.extraColumns || (proj.columns && proj.columns.extras) || [];
    const extraFieldsHtml = extras.length
      ? `<div class="form-group">
           <label class="form-label">Custom columns detected on this tab</label>
           <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px">
             ${extras.map(e => `
               <div>
                 <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">${esc(e.label || e.key)} ${e.kind ? `<span class="badge" style="font-size:9.5px">${esc(e.kind)}</span>` : ''}</div>
                 <input class="form-input ei-extra" data-key="${esc(e.key)}" value="${esc((item.extra || {})[e.key] || '')}">
               </div>`).join('')}
           </div>
         </div>`
      : '';
    const collectExtras = () => {
      const out = { ...(item.extra || {}) };
      mainEl.querySelectorAll('.ei-extra').forEach(inp => { out[inp.dataset.key] = inp.value ?? ''; });
      return out;
    };

    openModal('✏️ Edit Item / Work Record',
      `<div class="form-group">
         <label class="form-label">Page URL / Identifier</label>
         <input class="form-input" id="ei-url" value="${esc(item.url || '')}" placeholder="Optional URL">
       </div>
       <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px">
         <div class="form-group">
           <label class="form-label">Status</label>
           <select class="form-select" id="ei-status">
             ${['todo', 'in_progress', 'completed', 'review', 'blocked'].map(s => `
               <option value="${s}" ${(item.status || '').toLowerCase() === s.toLowerCase() ? 'selected' : ''}>
                 ${s}
               </option>`).join('')}
           </select>
         </div>
         <div class="form-group">
           <label class="form-label">Feedback Date (Col F)</label>
           <input class="form-input" id="ei-date" type="date" value="${item.date || today}">
         </div>
       </div>
       <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px">
         <div class="form-group">
           <label class="form-label">🛠 Development Date (Col C)</label>
           <input class="form-input" id="ei-dev-date" type="date" value="${item.devDate || ''}">
         </div>
         <div class="form-group">
           <label class="form-label">🛠 Development Notes (Col D)</label>
           <input class="form-input" id="ei-dev-notes" value="${esc(item.devNotes || '')}" placeholder="e.g. All the pages are completed">
         </div>
       </div>
       <div class="form-group">
         <label class="form-label">Feedback Doc / URL (Col E)</label>
         <input class="form-input" id="ei-fb" value="${esc(item.feedbackUrl || '')}" placeholder="Google Doc or feedback link">
       </div>
       <div class="form-group">
         <label class="form-label">Feedback Work Notes / Comment (Col G)</label>
         <textarea class="form-textarea" id="ei-notes" rows="4">${esc(item.notes || '')}</textarea>
       </div>
       ${extraFieldsHtml}
       <div style="font-size:11px;color:var(--text-muted)">
         Row in Google Sheet: <strong>Row ${item.rowNum || itemIdx + 2}</strong> in Tab "${esc(proj.project)}"
       </div>`,
      [
        { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
        {
          label: 'Save & Update Google Sheet',
          cls: 'btn btn-primary',
          onClick: async () => {
            try {
              toast('Updating Google Sheet row...', 'info');
              await PUT(`/api/master/dev-projects/${proj.id}/items/${itemIdx}`, {
                url: $('ei-url')?.value.trim() || item.url,
                status: $('ei-status')?.value || item.status,
                devDate: $('ei-dev-date')?.value ?? item.devDate ?? '',
                devNotes: $('ei-dev-notes')?.value ?? item.devNotes ?? '',
                date: $('ei-date')?.value || item.date,
                feedbackUrl: $('ei-fb')?.value.trim() || item.feedbackUrl,
                notes: $('ei-notes')?.value || '',
                extra: collectExtras(),
              });
              closeModal();
              toast('✅ Saved & updated Google Sheet!', 'success');
              await loadData();
              render();
            } catch (e) {
              toast('Error updating: ' + e.message, 'error');
            }
          },
        },
      ]
    );
  }

  // ── Modal: Add Single Page to Sitemap ──
  function openAddPageModal(proj) {
    openModal(`🌐 Add Page to "${proj.project}" Sitemap`,
      `<div class="form-group">
         <label class="form-label">Page URL *</label>
         <input class="form-input" id="ap-url" placeholder="https://example.com/services/">
       </div>
       <div class="form-group">
         <label class="form-label">Initial Status</label>
         <select class="form-select" id="ap-status">
           <option value="todo" selected>⚪ Todo</option>
           <option value="in_progress">🟡 In Progress</option>
           <option value="completed">🟢 Completed</option>
           <option value="review">🔵 Review</option>
         </select>
       </div>
       <div class="form-group">
         <label class="form-label">Notes / Description</label>
         <textarea class="form-textarea" id="ap-notes" rows="2" placeholder="Optional notes about this page..."></textarea>
       </div>`,
      [
        { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
        {
          label: 'Add Page & Sync to Sheet',
          cls: 'btn btn-primary',
          onClick: async () => {
            const url = $('ap-url')?.value.trim();
            if (!url) {
              toast('Page URL is required', 'warning');
              return;
            }
            try {
              toast('Appending page to Google Sheet...', 'info');
              await POST(`/api/master/dev-projects/${proj.id}/items`, {
                url,
                status: $('ap-status')?.value || 'todo',
                notes: $('ap-notes')?.value.trim() || '',
              });
              closeModal();
              toast(`✅ Page added to sitemap and Google Sheet!`, 'success');
              await loadData();
              activeSubTab = 'sitemap';
              render();
            } catch (e) {
              toast('Failed to add page: ' + e.message, 'error');
            }
          },
        },
      ]
    );
  }

  render();
}

// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: USER MANAGEMENT (Admin / Superadmin)
// ═══════════════════════════════════════════════════════════════════════════════
async function viewUserMgmt() {
  setPage('Team Members', 'Manage active team members and system access');
  let users = [], sites = [];
  try {
    const [uData, sData] = await Promise.all([
      GET('/api/master/users'),
      GET('/api/master/sites'),
    ]);
    users = uData.users || [];
    sites = sData.sites || [];
    S.users = users;
  } catch (e) { toast(e.message, 'error'); }

  let currentFilter = 'all';

  function render() {
    const activeCount = users.filter(u => u.active !== false).length;
    const deactCount = users.filter(u => u.active === false).length;

    const filteredUsers = users.filter(u => {
      if (currentFilter === 'active') return u.active !== false;
      if (currentFilter === 'inactive') return u.active === false;
      return true;
    });

    mainEl.innerHTML = `
      <div class="fade-in">
        <div class="stat-grid" style="grid-template-columns: repeat(3, 1fr); margin-bottom: 20px;">
          <div class="stat-card accent">
            <div class="stat-value">${users.length}</div>
            <div class="stat-label">Total Team Members</div>
          </div>
          <div class="stat-card success">
            <div class="stat-value">${activeCount}</div>
            <div class="stat-label">🟢 Active in Team Progress</div>
          </div>
          <div class="stat-card danger">
            <div class="stat-value">${deactCount}</div>
            <div class="stat-label">🔴 Deactivated (Hidden)</div>
          </div>
        </div>

        <div class="card">
          <div class="card-header" style="flex-wrap:wrap;gap:12px">
            <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
              <span class="card-title">⚙️ Team Members (${users.length})</span>
              <div style="display:flex;gap:6px">
                <button class="btn btn-sm ${currentFilter === 'all' ? 'btn-primary' : 'btn-secondary'} filter-chip-btn" data-filter="all">All (${users.length})</button>
                <button class="btn btn-sm ${currentFilter === 'active' ? 'btn-primary' : 'btn-secondary'} filter-chip-btn" data-filter="active">Active (${activeCount})</button>
                <button class="btn btn-sm ${currentFilter === 'inactive' ? 'btn-primary' : 'btn-secondary'} filter-chip-btn" data-filter="inactive">Deactivated (${deactCount})</button>
              </div>
            </div>
            <div style="display:flex;gap:8px">
              <button class="btn btn-secondary btn-sm" id="temp-assign-mgmt-btn" style="display:inline-flex;align-items:center;gap:6px">⚡ Temporary Assignment</button>
              <button class="btn btn-secondary btn-sm" id="merge-users-btn" style="display:inline-flex;align-items:center;gap:6px">🔀 Merge Profiles</button>
              <button class="btn btn-primary btn-sm" id="new-user-btn">+ Add User</button>
            </div>
          </div>
          <div class="table-wrap"><table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Role</th>
                <th>Status</th>
                <th>Email / Google Login</th>
                <th>Sites Assigned</th>
                <th>Created</th>
                <th style="text-align:right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${filteredUsers.length ? filteredUsers.map(u => {
      const isActive = u.active !== false;
      const userSites = sites.filter(s => s.assignedUsers?.includes(u.id));
      return `
                  <tr style="${!isActive ? 'opacity:0.65;background:rgba(244,63,94,0.03)' : ''}">
                    <td style="font-weight:600;display:flex;align-items:center;gap:8px">
                      <div class="user-avatar" style="width:26px;height:26px;font-size:11px;${!isActive ? 'filter:grayscale(1)' : ''}">${(u.name || 'U')[0].toUpperCase()}</div>
                      <div>
                        <div>${esc(u.name)}</div>
                        ${!isActive ? '<div style="font-size:10px;color:var(--danger);font-weight:500">Deactivated — excluded from Team Progress</div>' : ''}
                        ${u.tempAssignedTo && u.tempAssignedTo.length ? `
                          <div style="margin-top:3px;display:flex;align-items:center;gap:4px;flex-wrap:wrap">
                            <span class="badge" style="background:rgba(168,85,247,0.15);color:#c084fc;border:1px solid rgba(168,85,247,0.3);font-size:10px;padding:1px 6px">
                              ⚡ Assigned to: ${u.tempAssignedTo.map(a => esc(a.userName)).join(', ')}
                            </span>
                          </div>
                        ` : ''}
                        ${u.tempCoveringUsers && u.tempCoveringUsers.length ? `
                          <div style="margin-top:3px;display:flex;align-items:center;gap:4px;flex-wrap:wrap">
                            <span class="badge" style="background:rgba(59,130,246,0.15);color:#60a5fa;border:1px solid rgba(59,130,246,0.3);font-size:10px;padding:1px 6px">
                              🛡️ Covering: ${u.tempCoveringUsers.map(a => esc(a.userName)).join(', ')}
                            </span>
                          </div>
                        ` : ''}
                      </div>
                    </td>
                    <td><span class="badge badge-${u.role === 'superadmin' ? 'danger' : u.role === 'admin' ? 'warning' : 'info'}">${esc(u.role)}</span></td>
                    <td>
                      <span class="badge badge-${isActive ? 'success' : 'danger'}" style="font-size:11px;display:inline-flex;align-items:center;gap:4px">
                        ${isActive ? getSvg('check', 10) + ' Active' : getSvg('x', 10) + ' Deactivated'}
                      </span>
                    </td>
                    <td style="font-size:12px">
                      ${u.googleEmail ? `
                        <div style="display:flex;flex-direction:column;gap:3px">
                          <span style="display:inline-flex;align-items:center;gap:5px;background:rgba(66,133,244,0.12);color:#4285f4;border:1px solid rgba(66,133,244,0.25);border-radius:12px;padding:2px 8px;font-size:11px;font-weight:600;width:fit-content" title="Google Account Connected">
                            <svg width="11" height="11" viewBox="0 0 24 24"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/></svg>
                            ${esc(u.googleEmail)}
                          </span>
                          ${u.email && u.email.toLowerCase() !== u.googleEmail.toLowerCase() ? `<span style="color:var(--text-muted);font-size:11px">${esc(u.email)}</span>` : ''}
                        </div>
                      ` : u.email ? `
                        <div>
                          <div>${esc(u.email)}</div>
                          <div style="font-size:10px;color:var(--text-dim)">(No Google connected)</div>
                        </div>
                      ` : `
                        <div style="color:var(--text-dim);font-size:11px;font-style:italic">
                          Not connected
                        </div>
                      `}
                    </td>
                    <td style="font-size:12px;font-weight:600">${userSites.length} ${userSites.length === 1 ? 'site' : 'sites'}</td>
                    <td style="font-size:11px;color:var(--text-dim)">${u.createdAt ? new Date(u.createdAt).toLocaleDateString() : '—'}</td>
                    <td style="text-align:right">
                      <div style="display:flex;gap:6px;justify-content:flex-end;align-items:center">
                        <button class="btn btn-ghost btn-sm temp-assign-row-btn" data-id="${u.id}" data-name="${esc(u.name)}" title="Assign ${esc(u.name)}'s list to another team member" style="display:inline-flex;align-items:center;gap:5px;color:var(--text-secondary)">
                          ⚡ Assign
                        </button>
                        <button class="btn btn-ghost btn-sm connect-user-btn" data-id="${u.id}" title="Connect or Merge Google Account" style="display:inline-flex;align-items:center;gap:5px;color:var(--accent);font-weight:600">
                          🔗 Connect
                        </button>
                        <button class="btn btn-ghost btn-sm edit-user-btn" data-id="${u.id}" title="Edit User" style="display:inline-flex;align-items:center;gap:5px">${getSvg('edit', 12)} Edit</button>
                        <button class="btn btn-sm toggle-status-btn ${isActive ? 'btn-secondary' : 'btn-success'}" data-id="${u.id}" data-active="${!isActive}" title="${isActive ? 'Deactivate user (hide from Team Progress)' : 'Activate user (show in Team Progress)'}" style="display:inline-flex;align-items:center;gap:5px">
                          ${isActive ? getSvg('x', 12) + ' Deactivate' : getSvg('check', 12) + ' Activate'}
                        </button>
                        ${u.role !== 'superadmin' ? `<button class="btn btn-danger btn-sm del-user-btn" data-id="${u.id}" title="Delete User" style="display:inline-flex;align-items:center;justify-content:center">${getSvg('trash', 12)}</button>` : ''}
                      </div>
                    </td>
                  </tr>`;
    }).join('') : `<tr><td colspan="7" class="empty-state" style="text-align:center;padding:32px">No users found in this view</td></tr>`}
            </tbody>
          </table></div>
        </div>
      </div>`;

    // Filter chip listeners
    mainEl.querySelectorAll('.filter-chip-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        currentFilter = btn.dataset.filter;
        render();
      });
    });

    // Add User listener
    $('new-user-btn').addEventListener('click', () => {
      openModal('Add Team Member',
        `<div class="form-group"><label class="form-label">Full Name *</label><input class="form-input" id="nu-name" placeholder="e.g. John Doe"></div>
         <div class="form-group"><label class="form-label">Role</label>
           <select class="form-select" id="nu-role">
             <option value="user">User</option>
             <option value="admin">Admin</option>
             <option value="superadmin">Superadmin</option>
           </select></div>
         <div class="form-group"><label class="form-label">Email</label><input class="form-input" id="nu-email" type="email" placeholder="optional"></div>
         <div class="form-group"><label class="form-label">Status</label>
           <select class="form-select" id="nu-active">
             <option value="true">🟢 Active (Shown in Team Progress)</option>
             <option value="false">🔴 Deactivated (Hidden)</option>
           </select></div>`,
        [
          { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
          {
            label: 'Create', cls: 'btn btn-primary', onClick: async () => {
              const name = $('nu-name').value.trim();
              if (!name) { toast('Name required', 'error'); return; }
              try {
                const { user } = await POST('/api/master/users', {
                  name,
                  role: $('nu-role').value,
                  email: $('nu-email').value,
                  active: $('nu-active').value === 'true',
                });
                users.push(user);
                S.users = users;
                toast(`User "${name}" created`, 'success'); closeModal(); render();
              } catch (e) { toast(e.message, 'error'); }
            }
          },
        ]
      );
    });

    // Global Merge Profiles listener
    const globalMergeBtn = $('merge-users-btn');
    if (globalMergeBtn) {
      globalMergeBtn.addEventListener('click', () => {
        openModal('🔀 Merge Two User Profiles',
          `<div style="display:flex;flex-direction:column;gap:12px">
            <div style="font-size:12px;color:var(--text-muted)">
              Merge a duplicate or newly logged-in Google profile into a canonical team profile. All Google login credentials, tasks, and site assignments will be moved into the target profile, and the source profile will be deactivated.
            </div>
            <div class="form-group">
              <label class="form-label">Source Profile (to merge FROM — e.g. newly created Google login)</label>
              <select class="form-select" id="gmerge-source">
                <option value="">-- Select duplicate user --</option>
                ${users.map(u => {
                  const gText = u.googleEmail ? ` [Google: ${u.googleEmail}]` : (u.email ? ` [${u.email}]` : '');
                  return `<option value="${u.id}">${esc(u.name)} (${esc(u.role)})${esc(gText)}</option>`;
                }).join('')}
              </select>
            </div>
            <div class="form-group">
              <label class="form-label">Target Profile (to merge INTO — canonical team member to keep)</label>
              <select class="form-select" id="gmerge-target">
                <option value="">-- Select target member --</option>
                ${users.map(u => {
                  const gText = u.googleEmail ? ` [Google: ${u.googleEmail}]` : (u.email ? ` [${u.email}]` : '');
                  return `<option value="${u.id}">${esc(u.name)} (${esc(u.role)})${esc(gText)}</option>`;
                }).join('')}
              </select>
            </div>
          </div>`,
          [
            { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
            {
              label: '🔀 Merge Profiles', cls: 'btn btn-primary', onClick: async () => {
                const sId = $('gmerge-source').value;
                const tId = $('gmerge-target').value;
                if (!sId || !tId) { toast('Please select both source and target profiles', 'error'); return; }
                if (sId === tId) { toast('Source and target must be different profiles', 'error'); return; }
                const sUser = users.find(u => u.id === sId);
                const tUser = users.find(u => u.id === tId);
                if (!confirm(`Merge "${sUser?.name}" into "${tUser?.name}"?`)) return;
                try {
                  await POST('/api/master/users/merge', { sourceUserId: sId, targetUserId: tId });
                  toast(`Merged "${sUser?.name}" into "${tUser?.name}"!`, 'success');
                  closeModal();
                  const [uData, sData] = await Promise.all([GET('/api/master/users'), GET('/api/master/sites')]);
                  users = uData.users || []; sites = sData.sites || []; S.users = users;
                  render();
                } catch (e) {
                  toast(e.message, 'error');
                }
              }
            }
          ]
        );
      });
    }

    // Connect / Merge Google Account listener per row
    mainEl.querySelectorAll('.connect-user-btn').forEach(btn => {
      const user = users.find(u => u.id === btn.dataset.id);
      if (!user) return;
      btn.addEventListener('click', () => {
        const otherUsers = users.filter(u => u.id !== user.id);
        const isLinked = !!(user.googleEmail || user.googleSub);

        openModal(`Connect Google Account: ${user.name}`,
          `<div style="display:flex;flex-direction:column;gap:14px">
            <div style="padding:12px;background:var(--bg-subtle, rgba(255,255,255,0.03));border:1px solid var(--border);border-radius:8px">
              <div style="font-weight:600;font-size:13px;display:flex;align-items:center;justify-content:space-between">
                <span>Profile: <b>${esc(user.name)}</b> (${esc(user.role)})</span>
                <span class="badge badge-${user.active !== false ? 'success' : 'danger'}">${user.active !== false ? 'Active' : 'Deactivated'}</span>
              </div>
              <div style="margin-top:8px;font-size:12px">
                ${isLinked ? `
                  <div style="display:flex;align-items:center;justify-content:space-between;background:rgba(66,133,244,0.1);padding:8px 12px;border-radius:6px;border:1px solid rgba(66,133,244,0.25)">
                    <div>
                      <div style="color:#4285f4;font-weight:600">🟢 Connected Google Account</div>
                      <div style="font-weight:600;margin-top:2px">${esc(user.googleEmail || user.email)}</div>
                    </div>
                    <button class="btn btn-danger btn-sm" id="btn-do-unlink" style="font-size:11px">Unlink</button>
                  </div>
                ` : `
                  <div style="color:var(--warning);background:rgba(234,179,8,0.08);padding:8px 12px;border-radius:6px;border:1px solid rgba(234,179,8,0.2)">
                    ⚠️ Not currently connected to any Google account.
                  </div>
                `}
              </div>
            </div>

            <!-- Option A: Merge with an existing / duplicate Google login user -->
            <div style="background:var(--bg-subtle, rgba(255,255,255,0.02));border:1px solid var(--border);border-radius:8px;padding:12px">
              <div style="font-weight:600;font-size:13px;margin-bottom:4px">Option A: Merge from another user profile</div>
              <div style="font-size:12px;color:var(--text-muted);margin-bottom:10px">
                If <b>${esc(user.name)}</b> signed in with Google and a duplicate profile was created, select that profile below.
                Their Google login, permissions, and tasks will be merged into <b>${esc(user.name)}</b>, and the duplicate profile will be removed.
              </div>
              <div class="form-group" style="margin-bottom:10px">
                <select class="form-select" id="merge-source-select">
                  <option value="">-- Select duplicate user to merge from --</option>
                  ${otherUsers.map(o => {
                    const gText = o.googleEmail ? ` [Google: ${o.googleEmail}]` : (o.email ? ` [${o.email}]` : '');
                    return `<option value="${o.id}">${esc(o.name)} (${esc(o.role)})${esc(gText)}</option>`;
                  }).join('')}
                </select>
              </div>
              <button class="btn btn-primary btn-sm" id="btn-exec-merge" style="width:100%;display:inline-flex;align-items:center;justify-content:center;gap:6px">
                🔀 Merge Selected Profile into ${esc(user.name)}
              </button>
            </div>

            <!-- Option B: Connect Google email address directly -->
            <div style="background:var(--bg-subtle, rgba(255,255,255,0.02));border:1px solid var(--border);border-radius:8px;padding:12px">
              <div style="font-weight:600;font-size:13px;margin-bottom:4px">Option B: Connect Google Email directly</div>
              <div style="font-size:12px;color:var(--text-muted);margin-bottom:10px">
                Enter the team member's Gmail address. Next time they click <b>Sign in with Google</b>, they will automatically log into <b>${esc(user.name)}</b>.
              </div>
              <div class="form-group" style="margin-bottom:10px">
                <input class="form-input" id="link-direct-email" type="email" placeholder="e.g. sabbir@gmail.com" value="${esc(user.googleEmail || user.email || '')}">
              </div>
              <button class="btn btn-secondary btn-sm" id="btn-exec-link-email" style="width:100%;display:inline-flex;align-items:center;justify-content:center;gap:6px">
                💾 Save Google Email Link
              </button>
            </div>
          </div>`,
          [{ label: 'Close', cls: 'btn btn-secondary', onClick: closeModal }]
        );

        // Bind Option A: Merge
        const btnMerge = $('btn-exec-merge');
        if (btnMerge) {
          btnMerge.addEventListener('click', async () => {
            const sourceId = $('merge-source-select').value;
            if (!sourceId) { toast('Please select a profile to merge from', 'error'); return; }
            const sourceUser = users.find(u => u.id === sourceId);
            if (!confirm(`Merge "${sourceUser?.name}" into "${user.name}"? This will transfer Google credentials and tasks to ${user.name}.`)) return;
            btnMerge.disabled = true;
            try {
              await POST('/api/master/users/merge', { sourceUserId: sourceId, targetUserId: user.id });
              toast(`Successfully merged "${sourceUser?.name}" into "${user.name}"!`, 'success');
              closeModal();
              const [uData, sData] = await Promise.all([GET('/api/master/users'), GET('/api/master/sites')]);
              users = uData.users || []; sites = sData.sites || []; S.users = users;
              render();
            } catch (e) {
              toast(e.message, 'error');
              btnMerge.disabled = false;
            }
          });
        }

        // Bind Option B: Link Email
        const btnLinkEmail = $('btn-exec-link-email');
        if (btnLinkEmail) {
          btnLinkEmail.addEventListener('click', async () => {
            const email = $('link-direct-email').value.trim();
            if (!email || !email.includes('@')) { toast('Please enter a valid email address', 'error'); return; }
            btnLinkEmail.disabled = true;
            try {
              await POST(`/api/master/users/${user.id}/link-google`, { googleEmail: email });
              toast(`Linked ${email} to "${user.name}"!`, 'success');
              closeModal();
              const [uData, sData] = await Promise.all([GET('/api/master/users'), GET('/api/master/sites')]);
              users = uData.users || []; sites = sData.sites || []; S.users = users;
              render();
            } catch (e) {
              toast(e.message, 'error');
              btnLinkEmail.disabled = false;
            }
          });
        }

        // Bind Unlink
        const btnUnlink = $('btn-do-unlink');
        if (btnUnlink) {
          btnUnlink.addEventListener('click', async () => {
            if (!confirm(`Unlink Google account from "${user.name}"?`)) return;
            btnUnlink.disabled = true;
            try {
              await POST(`/api/master/users/${user.id}/unlink-google`, {});
              toast(`Unlinked Google account from "${user.name}"`, 'success');
              closeModal();
              const [uData, sData] = await Promise.all([GET('/api/master/users'), GET('/api/master/sites')]);
              users = uData.users || []; sites = sData.sites || []; S.users = users;
              render();
            } catch (e) {
              toast(e.message, 'error');
              btnUnlink.disabled = false;
            }
          });
        }
      });
    });

    // Toggle status listener
    mainEl.querySelectorAll('.toggle-status-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const targetActive = btn.dataset.active === 'true';
        const user = users.find(u => u.id === id);
        btn.disabled = true;
        try {
          const { user: updated } = await PUT(`/api/master/users/${id}`, { active: targetActive });
          const idx = users.findIndex(u => u.id === id);
          if (idx !== -1) users[idx] = updated;
          S.users = users;
          toast(`User "${user?.name || 'Member'}" ${targetActive ? 'activated' : 'deactivated'}`, targetActive ? 'success' : 'warning');
          render();
        } catch (e) {
          toast(e.message, 'error');
          btn.disabled = false;
        }
      });
    });

    // Edit user listener
    mainEl.querySelectorAll('.edit-user-btn').forEach(btn => {
      const user = users.find(u => u.id === btn.dataset.id);
      if (!user) return;
      btn.addEventListener('click', () => {
        const isActive = user.active !== false;
        openModal(`Edit: ${user.name}`,
          `<div class="form-group"><label class="form-label">Name</label><input class="form-input" id="eu-name" value="${esc(user.name)}"></div>
           <div class="form-group"><label class="form-label">Role</label>
             <select class="form-select" id="eu-role">
               <option value="user" ${user.role === 'user' ? 'selected' : ''}>User</option>
               <option value="admin" ${user.role === 'admin' ? 'selected' : ''}>Admin</option>
               <option value="superadmin" ${user.role === 'superadmin' ? 'selected' : ''}>Superadmin</option>
             </select></div>
           <div class="form-group"><label class="form-label">Status</label>
             <select class="form-select" id="eu-active">
               <option value="true" ${isActive ? 'selected' : ''}>🟢 Active (Shown in Team Progress)</option>
               <option value="false" ${!isActive ? 'selected' : ''}>🔴 Deactivated (Hidden from Team Progress)</option>
             </select></div>
           <div class="form-group"><label class="form-label">Email</label><input class="form-input" id="eu-email" type="email" value="${esc(user.email || '')}"></div>
           <div class="form-group"><label class="form-label">Google / Sign-In Email</label><input class="form-input" id="eu-gemail" type="email" placeholder="e.g. sabbir@gmail.com" value="${esc(user.googleEmail || '')}">
             <div style="font-size:11px;color:var(--text-dim);margin-top:3px">Allows this team member to log in via Google OAuth directly into this profile.</div>
           </div>`,
          [
            { label: 'Cancel', cls: 'btn btn-secondary', onClick: closeModal },
            {
              label: 'Save', cls: 'btn btn-primary', onClick: async () => {
                try {
                  const { user: updated } = await PUT(`/api/master/users/${user.id}`, {
                    name: $('eu-name').value,
                    role: $('eu-role').value,
                    active: $('eu-active').value === 'true',
                    email: $('eu-email').value,
                    googleEmail: $('eu-gemail').value.trim(),
                  });
                  const idx = users.findIndex(u => u.id === user.id);
                  if (idx !== -1) users[idx] = updated;
                  S.users = users;
                  toast('User updated', 'success'); closeModal(); render();
                } catch (e) { toast(e.message, 'error'); }
              }
            },
          ]
        );
      });
    });

    // Temporary assignment listeners
    // Temporary assignment listeners (instant optimistic updates)
    $('temp-assign-mgmt-btn')?.addEventListener('click', () => {
      openTempAssignModal(null, (updatedUsers) => {
        if (updatedUsers) {
          users = updatedUsers;
          S.users = updatedUsers;
          render();
        }
      });
    });

    mainEl.querySelectorAll('.temp-assign-row-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        openTempAssignModal(btn.dataset.id, (updatedUsers) => {
          if (updatedUsers) {
            users = updatedUsers;
            S.users = updatedUsers;
            render();
          }
        });
      });
    });

    // Delete user listener
    mainEl.querySelectorAll('.del-user-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const user = users.find(u => u.id === btn.dataset.id);
        if (!confirm(`Delete user "${user?.name}"?`)) return;
        try {
          await DELETE(`/api/master/users/${btn.dataset.id}`);
          users = users.filter(u => u.id !== btn.dataset.id);
          S.users = users;
          toast('User deleted', 'success'); render();
        } catch (e) { toast(e.message, 'error'); }
      });
    });
  }

  render();
}

// ═══════════════════════════════════════════════════════════════════════════════
// MODAL: TEMPORARY USER ASSIGNMENT (COVERAGE) - ULTRA-FAST OPTIMISTIC UPDATES
// ═══════════════════════════════════════════════════════════════════════════════
function openTempAssignModal(preselectedFromUserId = null, onSaved = null) {
  let users = (S.users && S.users.length) ? S.users : [];
  let sites = S.sites || [];

  const activeUsers = () => users.filter(u => u.active !== false);

  function renderModalBody() {
    const allDelegations = [];
    for (const u of users) {
      if (Array.isArray(u.tempAssignedTo) && u.tempAssignedTo.length > 0) {
        for (const assign of u.tempAssignedTo) {
          const target = users.find(x => x.id === assign.userId || (x.name && x.name.toLowerCase() === (assign.userName || '').toLowerCase()))
            || { id: assign.userId, name: assign.userName || 'User' };
          const uSites = sites.filter(s => (s.assignedUsers || []).includes(u.id));
          allDelegations.push({
            fromUser: u,
            toUser: target,
            assignment: assign,
            siteCount: uSites.length,
          });
        }
      }
    }

    const currentActives = activeUsers();
    const defaultFrom = preselectedFromUserId || (currentActives[0] ? currentActives[0].id : '');
    const defaultTo = currentActives.find(u => u.id !== defaultFrom) ? currentActives.find(u => u.id !== defaultFrom).id : '';

    return `
      <div style="display:flex;flex-direction:column;gap:16px">
        <div style="font-size:12.5px;color:var(--text-muted);line-height:1.5">
          Temporarily assign a team member's site checklist (e.g. <strong>Sabbir's list</strong>) to another user (e.g. <strong>Taion</strong> or <strong>Roich</strong>). The assigned user will see a dedicated <em>Assigned Workspace</em> section in their sidebar and can view, review, and maintain their checklist.
        </div>

        <!-- Active Delegations List -->
        <div style="background:var(--bg-surface-2);border:1px solid var(--border);border-radius:var(--radius);padding:12px">
          <div style="font-size:12px;font-weight:700;color:var(--text-primary);margin-bottom:8px;display:flex;align-items:center;justify-content:space-between">
            <span>Active Temporary Assignments</span>
            <span class="badge ${allDelegations.length ? 'badge-accent' : 'badge-secondary'}">${allDelegations.length} Active</span>
          </div>
          ${allDelegations.length ? `
            <div style="display:flex;flex-direction:column;gap:8px" id="ta-delegations-list">
              ${allDelegations.map(d => `
                <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 10px;background:var(--bg-surface);border:1px solid var(--border);border-radius:6px" class="temp-assign-row">
                  <div style="display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap">
                    <span style="font-weight:600;font-size:12.5px;color:var(--text-primary)">👤 ${esc(d.fromUser.name)}</span>
                    <span style="font-size:11px;color:var(--text-muted)">(${d.siteCount} sites)</span>
                    <span style="color:var(--accent);font-weight:700">➔</span>
                    <span style="font-weight:600;font-size:12.5px;color:var(--accent)">👤 ${esc(d.toUser.name)}</span>
                    ${d.assignment.note ? `<span style="font-size:11px;color:var(--text-dim);font-style:italic">"${esc(d.assignment.note)}"</span>` : ''}
                  </div>
                  <button type="button" class="btn btn-danger btn-xs revoke-assign-btn" data-from="${d.fromUser.id}" data-to="${d.toUser.id || d.assignment.userId}" title="Revoke assignment" style="font-size:11px;padding:3px 9px;cursor:pointer">
                    Revoke ✕
                  </button>
                </div>
              `).join('')}
            </div>
          ` : `
            <div style="font-size:12px;color:var(--text-dim);padding:8px 0;text-align:center">No active temporary assignments currently.</div>
          `}
        </div>

        <!-- New Assignment Form -->
        <div style="border-top:1px solid var(--border);padding-top:14px;display:flex;flex-direction:column;gap:12px">
          <div style="font-size:12.5px;font-weight:700;color:var(--text-primary)">+ Assign Site Checklist to Team Member</div>
          
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <div class="form-group" style="margin-bottom:0">
              <label class="form-label" style="font-size:11.5px;font-weight:600">Assign Sites From (Source User) *</label>
              <select class="form-select" id="ta-from-user" style="font-size:12.5px">
                ${currentActives.map(u => {
                  const uSites = sites.filter(s => (s.assignedUsers || []).includes(u.id));
                  return `<option value="${u.id}" ${u.id === defaultFrom ? 'selected' : ''}>${esc(u.name)} (${uSites.length} sites)</option>`;
                }).join('')}
              </select>
            </div>

            <div class="form-group" style="margin-bottom:0">
              <label class="form-label" style="font-size:11.5px;font-weight:600">Assign To (Coverage) *</label>
              <select class="form-select" id="ta-to-user" style="font-size:12.5px">
                ${currentActives.map(u => {
                  return `<option value="${u.id}" ${u.id === defaultTo ? 'selected' : ''}>${esc(u.name)} (${esc(u.role)})</option>`;
                }).join('')}
              </select>
            </div>
          </div>

          <div class="form-group" style="margin-bottom:0">
            <label class="form-label" style="font-size:11.5px;font-weight:600">Note / Reason (optional)</label>
            <input class="form-input" id="ta-note" placeholder="e.g. Vacation coverage, sick leave, backup support" style="font-size:12px">
          </div>
        </div>
      </div>
    `;
  }

  function attachListeners() {
    const modalBody = $('modal-body');
    if (!modalBody) return;

    modalBody.querySelectorAll('.revoke-assign-btn').forEach(btn => {
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();

        const fromUserId = btn.dataset.from;
        const toUserId = btn.dataset.to;

        // 1. Instant Optimistic in-memory update (0ms latency)
        const fromUser = users.find(u => u.id === fromUserId || u.name.toLowerCase() === String(fromUserId).toLowerCase());
        const toUser = users.find(u => u.id === toUserId || u.name.toLowerCase() === String(toUserId).toLowerCase());

        const realFromId = fromUser ? fromUser.id : fromUserId;
        const realFromName = fromUser ? fromUser.name.toLowerCase() : String(fromUserId).toLowerCase();
        const realToId = toUser ? toUser.id : toUserId;
        const realToName = toUser ? toUser.name.toLowerCase() : String(toUserId).toLowerCase();

        if (fromUser && Array.isArray(fromUser.tempAssignedTo)) {
          fromUser.tempAssignedTo = fromUser.tempAssignedTo.filter(a => {
            const aId = a.userId || '';
            const aName = (a.userName || '').toLowerCase();
            return aId !== realToId && aId !== toUserId && aName !== realToName;
          });
        }

        if (toUser && Array.isArray(toUser.tempCoveringUsers)) {
          toUser.tempCoveringUsers = toUser.tempCoveringUsers.filter(a => {
            const aId = a.userId || '';
            const aName = (a.userName || '').toLowerCase();
            return aId !== realFromId && aId !== fromUserId && aName !== realFromName;
          });
        }

        // Clean any other cross-references
        for (const u of users) {
          if (Array.isArray(u.tempAssignedTo)) {
            u.tempAssignedTo = u.tempAssignedTo.filter(a => {
              const matchTo = a.userId === realToId || a.userId === toUserId || (a.userName || '').toLowerCase() === realToName;
              const matchFrom = u.id === realFromId || u.id === fromUserId || (u.name || '').toLowerCase() === realFromName;
              return !(matchTo && matchFrom);
            });
          }
          if (Array.isArray(u.tempCoveringUsers)) {
            u.tempCoveringUsers = u.tempCoveringUsers.filter(a => {
              const matchFrom = a.userId === realFromId || a.userId === fromUserId || (a.userName || '').toLowerCase() === realFromName;
              const matchTo = u.id === realToId || u.id === toUserId || (u.name || '').toLowerCase() === realToName;
              return !(matchFrom && matchTo);
            });
          }
        }

        S.users = [...users];
        invalidateCache('/api/master/users');

        // 2. Instant UI re-render (0ms)
        const mb = $('modal-body');
        if (mb) {
          mb.innerHTML = renderModalBody();
          attachListeners();
        }
        buildAssignedSitesNav();
        if (onSaved) onSaved(users);
        toast('Temporary assignment revoked', 'info', 2000);

        // 3. Background server sync
        POST('/api/master/users/temp-unassign', { fromUserId: realFromId, toUserId: realToId })
          .then(res => {
            if (res && res.users) {
              users = res.users;
              S.users = res.users;
              buildAssignedSitesNav();
              if (onSaved) onSaved(users);
            }
          })
          .catch(err => {
            toast('Failed to revoke on server: ' + err.message, 'error');
            GET('/api/master/users').then(uRes => {
              if (uRes && uRes.users) {
                users = uRes.users;
                S.users = users;
                buildAssignedSitesNav();
                if (onSaved) onSaved(users);
                const mb2 = $('modal-body');
                if (mb2) { mb2.innerHTML = renderModalBody(); attachListeners(); }
              }
            });
          });
      };
    });
  }

  // Open modal immediately without waiting for any network roundtrips
  openModal('⚡ Temporary User List Assignment', renderModalBody(), [
    { label: 'Close', cls: 'btn btn-secondary', onClick: closeModal },
    {
      label: 'Assign Coverage',
      cls: 'btn btn-primary',
      onClick: () => {
        const fromUserId = $('ta-from-user')?.value;
        const toUserId = $('ta-to-user')?.value;
        const note = $('ta-note')?.value?.trim() || '';

        if (!fromUserId || !toUserId) {
          toast('Please select both users', 'error');
          return;
        }
        if (fromUserId === toUserId) {
          toast('Cannot assign user to themselves', 'error');
          return;
        }

        const fromUser = users.find(u => u.id === fromUserId);
        const toUser = users.find(u => u.id === toUserId);
        if (!fromUser || !toUser) {
          toast('Selected user not found', 'error');
          return;
        }

        // 1. Instant Optimistic in-memory update (0ms latency)
        const nowStr = new Date().toISOString();
        const actorName = (S.authUser && S.authUser.name) || 'Admin';

        const assignEntry = {
          userId: toUser.id,
          userName: toUser.name,
          assignedAt: nowStr,
          assignedBy: actorName,
          note,
        };
        const covEntry = {
          userId: fromUser.id,
          userName: fromUser.name,
          assignedAt: nowStr,
          assignedBy: actorName,
          note,
        };

        const fromList = Array.isArray(fromUser.tempAssignedTo) ? [...fromUser.tempAssignedTo] : [];
        const exFromIdx = fromList.findIndex(a => a.userId === toUser.id || (a.userName || '').toLowerCase() === toUser.name.toLowerCase());
        if (exFromIdx >= 0) fromList[exFromIdx] = assignEntry;
        else fromList.push(assignEntry);
        fromUser.tempAssignedTo = fromList;

        const toList = Array.isArray(toUser.tempCoveringUsers) ? [...toUser.tempCoveringUsers] : [];
        const exToIdx = toList.findIndex(a => a.userId === fromUser.id || (a.userName || '').toLowerCase() === fromUser.name.toLowerCase());
        if (exToIdx >= 0) toList[exToIdx] = covEntry;
        else toList.push(covEntry);
        toUser.tempCoveringUsers = toList;

        S.users = [...users];
        invalidateCache('/api/master/users');

        // 2. Instant UI update (0ms)
        const mb = $('modal-body');
        if (mb) {
          mb.innerHTML = renderModalBody();
          attachListeners();
          const noteEl = $('ta-note');
          if (noteEl) noteEl.value = '';
        }
        buildAssignedSitesNav();
        if (onSaved) onSaved(users);
        toast(`Assigned ${fromUser.name}'s sites to ${toUser.name}`, 'success', 2500);

        // 3. Background server sync
        POST('/api/master/users/temp-assign', { fromUserId, toUserId, note })
          .then(res => {
            if (res && res.users) {
              users = res.users;
              S.users = res.users;
              buildAssignedSitesNav();
              if (onSaved) onSaved(users);
            }
          })
          .catch(err => {
            toast('Failed to save assignment on server: ' + err.message, 'error');
            GET('/api/master/users').then(uRes => {
              if (uRes && uRes.users) {
                users = uRes.users;
                S.users = users;
                buildAssignedSitesNav();
                if (onSaved) onSaved(users);
                const mb2 = $('modal-body');
                if (mb2) { mb2.innerHTML = renderModalBody(); attachListeners(); }
              }
            });
          });
      }
    }
  ]);

  attachListeners();

  // If initial users or sites were missing from cache, fetch in background and refresh smoothly
  if (!users.length || !sites.length) {
    Promise.all([
      !users.length ? GET('/api/master/users') : Promise.resolve(null),
      !sites.length ? GET('/api/master/sites') : Promise.resolve(null),
    ]).then(([uRes, sRes]) => {
      let needsRerender = false;
      if (uRes && uRes.users) {
        users = uRes.users;
        S.users = users;
        needsRerender = true;
      }
      if (sRes && sRes.sites) {
        sites = sRes.sites;
        S.sites = sites;
        needsRerender = true;
      }
      if (needsRerender) {
        const mb = $('modal-body');
        if (mb) {
          mb.innerHTML = renderModalBody();
          attachListeners();
        }
      }
    }).catch(() => {});
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: SEND EMAILS
// ═══════════════════════════════════════════════════════════════════════════════
function viewSendEmails() {
  setPage('Send Emails', 'Maintenance report mailer & client dispatch');
  mainEl.innerHTML = `
    <div class="fade-in" style="display:flex;flex-direction:column;height:calc(100vh - 125px);gap:12px">

      <!-- ── Top bar ── -->
      <div style="display:flex;justify-content:space-between;align-items:center;background:var(--card-bg,#1a1f2c);padding:10px 18px;border-radius:10px;border:1px solid var(--border,#2d3748);flex-shrink:0">
        <div style="display:flex;align-items:center;gap:12px">
          <span style="font-size:20px">✉️</span>
          <div>
            <strong style="font-size:14px;color:var(--text,#fff);font-family:var(--font-heading,'Outfit',sans-serif)">Maintenance Mailer Console</strong>
            <span style="font-size:12px;color:var(--text-muted,#94a3b8);margin-left:8px">Preview reports, edit HTML, and send batch or single emails</span>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:10px">
          <button class="btn btn-secondary btn-sm" id="reload-mailer-frame" style="padding:6px 12px;font-size:12px">🔄 Reload</button>
          <a href="/mailer" target="_blank" class="btn btn-primary btn-sm" style="display:inline-flex;align-items:center;gap:6px;text-decoration:none;padding:7px 14px;font-size:12px;font-weight:600">
            <span>Open in Full Tab</span><span>↗</span>
          </a>
        </div>
      </div>

      <!-- ── Tools row: Start Server + Install Command + Tunnel ── -->
      <div style="display:grid;grid-template-columns:auto 1fr 1fr;gap:12px;flex-shrink:0">

        <!-- Start Server Card -->
        <div style="background:linear-gradient(135deg,rgba(16,185,129, 0.06),rgba(16,185,129, 0.02));border:1px solid rgba(16,185,129, 0.175);border-radius:10px;padding:14px 18px;display:flex;flex-direction:column;gap:8px;min-width:220px">
          <div style="display:flex;align-items:center;gap:10px">
            <span style="font-size:22px">⚡</span>
            <div style="flex:1">
              <div style="font-size:13px;font-weight:700;color:#10b981">Start Local Server</div>
              <div style="font-size:11px;color:var(--text-muted,#94a3b8)">Open terminal &amp; run START-HERE.bat</div>
            </div>
          </div>
          <div style="display:flex;gap:8px;align-items:center">
            <button id="btn-start-server" class="btn btn-sm" style="flex:1;font-size:12px;padding:7px 14px;background:linear-gradient(135deg,#10b981,#059669);border:none;color:#fff;font-weight:700;border-radius:8px;cursor:pointer;transition:all .2s;box-shadow:0 2px 8px rgba(16,185,129, 0.175)">
              🚀 Launch Server
            </button>
            <div id="server-status-dot" style="width:10px;height:10px;border-radius:50%;background:#6b7280;flex-shrink:0;transition:background .4s" title="Server status"></div>
          </div>
          <div id="server-launch-msg" style="display:none;font-size:11px;color:#10b981"></div>
        </div>

        <!-- Install Command Card -->
        <div style="background:var(--card-bg,#1a1f2c);border:1px solid var(--border,#2d3748);border-radius:10px;padding:14px 18px;display:flex;flex-direction:column;gap:10px">
          <div style="display:flex;align-items:center;gap:10px">
            <span style="font-size:20px">🖥️</span>
            <div style="flex:1">
              <div style="font-size:13px;font-weight:600;color:var(--text,#fff)">Run on Another PC</div>
              <div style="font-size:11px;color:var(--text-muted,#94a3b8)">Generate a one-click install command with all credentials baked in</div>
            </div>
            <button class="btn btn-secondary btn-sm" id="btn-gen-install-cmd" style="font-size:12px;padding:6px 14px;white-space:nowrap">
              📋 Generate Command
            </button>
          </div>
          <!-- Command output area (hidden until generated) -->
          <div id="install-cmd-area" style="display:none;flex-direction:column;gap:8px">
            <div style="font-size:11px;color:var(--text-muted,#94a3b8)">
              ⚠️ This command contains your SMTP passwords. Share only with trusted team members via secure channel (Signal, WhatsApp, etc.)
            </div>
            <div style="display:flex;gap:8px;align-items:stretch">
              <code id="install-cmd-text" style="flex:1;background:var(--bg,#0d1117);border:1px solid var(--border,#2d3748);border-radius:8px;padding:8px 12px;font-size:10px;font-family:'JetBrains Mono',monospace;color:#a5f3fc;word-break:break-all;line-height:1.6;display:block;overflow:hidden;max-height:56px"></code>
              <button class="btn btn-primary btn-sm" id="btn-copy-install-cmd" style="font-size:12px;padding:6px 12px;white-space:nowrap">📋 Copy</button>
            </div>
          </div>
        </div>

        <!-- Cloudflare Tunnel Card -->
        <div style="background:var(--card-bg,#1a1f2c);border:1px solid var(--border,#2d3748);border-radius:10px;padding:14px 18px;display:flex;flex-direction:column;gap:10px">
          <div style="display:flex;align-items:center;gap:10px">
            <span style="font-size:20px">🌐</span>
            <div style="flex:1">
              <div style="font-size:13px;font-weight:600;color:var(--text,#fff)">Quick Public URL</div>
              <div style="font-size:11px;color:var(--text-muted,#94a3b8)">Live tunnel to your local PC — auto-generated or paste your own</div>
            </div>
            <button class="btn btn-secondary btn-sm" id="btn-tunnel-toggle" style="font-size:12px;padding:6px 14px;white-space:nowrap">
              🚀 Start Tunnel
            </button>
          </div>
          <!-- Tunnel status -->
          <div id="tunnel-status-area" style="display:none;flex-direction:column;gap:8px">
            <div id="tunnel-status-msg" style="font-size:11px;color:var(--text-muted,#94a3b8)"></div>
            <div style="display:flex;gap:8px;align-items:center" id="tunnel-url-row">
              <a id="tunnel-url-link" href="#" target="_blank" style="flex:1;background:var(--bg,#0d1117);border:1px solid #10b981;border-radius:8px;padding:8px 12px;font-size:11px;font-family:'JetBrains Mono',monospace;color:#10b981;text-decoration:none;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></a>
              <button class="btn btn-primary btn-sm" id="btn-copy-tunnel-url" style="font-size:12px;padding:6px 12px;white-space:nowrap">📋 Copy</button>
            </div>
          </div>
          <!-- Manual URL input row -->
          <div style="display:flex;gap:8px;align-items:center">
            <input id="input-manual-tunnel-url" type="url" placeholder="Paste Cloudflare Tunnel URL (e.g. https://xxx.trycloudflare.com)" style="flex:1;background:var(--bg,#0d1117);border:1px solid var(--border,#2d3748);border-radius:8px;padding:8px 12px;font-size:11px;font-family:'JetBrains Mono',monospace;color:#fff;outline:none" />
            <button class="btn btn-primary btn-sm" id="btn-save-manual-tunnel" style="font-size:12px;padding:7px 14px;white-space:nowrap">🔗 Connect URL</button>
          </div>
          <div id="tunnel-loading" style="display:none;font-size:11px;color:var(--text-muted,#94a3b8)">
            <span style="animation:pulse 1.5s ease-in-out infinite;display:inline-block">⏳</span> Starting tunnel... downloading cloudflared if needed (first time only)...
          </div>
        </div>
      </div>

      <!-- ── Mailer iframe + overlay ── -->
      <div style="flex:1;position:relative;min-height:400px;border-radius:12px;overflow:hidden;border:1px solid var(--border,#2d3748);box-shadow:0 8px 30px rgba(0,0,0,0.25)">
        <iframe id="mailer-iframe" src="/mailer" style="width:100%;height:100%;border:none;display:block;background:#0d1117"></iframe>
        <!-- Offline overlay — shown when /mailer returns non-OK or times out -->
        <div id="mailer-offline-overlay" style="display:none;position:absolute;inset:0;background:rgba(13,17,23,0.97);backdrop-filter:blur(6px);display:none;flex-direction:column;align-items:center;justify-content:center;gap:18px;border-radius:12px">
          <div style="font-size:48px">🔌</div>
          <div style="text-align:center">
            <div style="font-size:18px;font-weight:700;color:#fff;margin-bottom:6px">Mailer Console Offline</div>
            <div style="font-size:13px;color:var(--text-muted,#94a3b8);max-width:360px;line-height:1.6">The local mailer server isn't responding. Click <strong style="color:#10b981">Launch Server</strong> in the card above, then reload this frame.</div>
          </div>
          <div style="display:flex;gap:10px;align-items:center">
            <button id="overlay-launch-btn" class="btn btn-sm" style="font-size:13px;padding:9px 22px;background:linear-gradient(135deg,#10b981,#059669);border:none;color:#fff;font-weight:700;border-radius:10px;cursor:pointer;box-shadow:0 3px 12px rgba(16,185,129, 0.2)">⚡ Launch Server</button>
            <button id="overlay-reload-btn" class="btn btn-secondary btn-sm" style="font-size:13px;padding:9px 16px">🔄 Reload Frame</button>
          </div>
          <div id="overlay-launch-msg" style="font-size:12px;color:#10b981;min-height:18px"></div>
        </div>
      </div>
    </div>`;

  // ── Server status dot + iframe health check ──
  async function checkMailerHealth() {
    const dot = $('server-status-dot');
    const overlay = $('mailer-offline-overlay');
    const frame = $('mailer-iframe');

    // 1. Try local server status
    try {
      const r = await fetch('/api/server/status', { cache: 'no-store' });
      if (r.ok) {
        if (dot) { dot.style.background = '#10b981'; dot.title = 'Server running locally'; }
        if (overlay) overlay.style.display = 'none';
        return true;
      }
    } catch { /* local server not reachable directly */ }

    // 2. Check if a Cloudflare Tunnel is connected from local PC
    try {
      const t = await fetch('/api/tunnel/status', { cache: 'no-store' });
      if (t.ok) {
        const td = await t.json();
        if (td.running && td.url) {
          if (dot) { dot.style.background = '#10b981'; dot.title = 'Connected via Cloudflare Tunnel: ' + td.url; }
          if (frame && (!frame.src || frame.src.endsWith('/mailer') || !frame.src.includes('trycloudflare.com'))) {
            frame.src = td.url + '/mailer';
          }
          if (overlay) overlay.style.display = 'none';
          refreshTunnelStatus();
          return true;
        }
      }
    } catch {}

    if (dot) { dot.style.background = '#ef4444'; dot.title = 'Server not reachable'; }
    if (overlay) { overlay.style.display = 'flex'; }
    return false;
  }
  checkMailerHealth();

  // ── Reload iframe ──
  $('reload-mailer-frame')?.addEventListener('click', () => {
    const frame = $('mailer-iframe');
    if (frame) { frame.src = '/mailer?t=' + Date.now(); toast('Reloading mailer...', 'info', 1500); }
    checkMailerHealth();
  });

  // ── Start Server button (shared handler) ──
  async function launchServer(msgEl) {
    try {
      if (msgEl) msgEl.textContent = '⏳ Opening terminal...';
      const r = await fetch('/api/server/open-terminal', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      if (msgEl) {
        msgEl.style.display = 'block';
        msgEl.textContent = '✅ Terminal opened! Wait ~3s then reload the frame.';
        setTimeout(() => { if (msgEl) msgEl.textContent = ''; }, 6000);
      }
      toast('✅ Terminal launched — wait a few seconds then reload the frame', 'success', 5000);
      // Auto-reload frame after 4s
      setTimeout(() => {
        const frame = $('mailer-iframe');
        if (frame) { frame.src = '/mailer?t=' + Date.now(); }
        setTimeout(checkMailerHealth, 500);
      }, 4000);
    } catch (e) {
      if (msgEl) { msgEl.style.display = 'block'; msgEl.textContent = '❌ ' + e.message; msgEl.style.color = '#f87171'; }
      toast('Launch failed: ' + e.message, 'error');
    }
  }

  $('btn-start-server')?.addEventListener('click', () => launchServer($('server-launch-msg')));
  $('overlay-launch-btn')?.addEventListener('click', () => {
    const msg = $('overlay-launch-msg');
    if (msg) msg.textContent = '⏳ Opening terminal...';
    launchServer(msg);
  });
  $('overlay-reload-btn')?.addEventListener('click', () => {
    const frame = $('mailer-iframe');
    if (frame) { frame.src = '/mailer?t=' + Date.now(); }
    setTimeout(checkMailerHealth, 800);
  });

  // ── Generate Install Command ──
  $('btn-gen-install-cmd')?.addEventListener('click', async () => {
    const btn = $('btn-gen-install-cmd');
    btn.disabled = true;
    btn.textContent = '⏳ Generating...';
    try {
      const data = await GET('/api/setup/generate-install-cmd');
      const area = $('install-cmd-area');
      area.style.display = 'flex';
      $('install-cmd-text').textContent = data.cmd;
      btn.textContent = '✅ Done';
      setTimeout(() => { btn.disabled = false; btn.textContent = '📋 Generate Command'; }, 3000);
    } catch (e) {
      toast('Failed to generate command: ' + e.message, 'error');
      btn.disabled = false;
      btn.textContent = '📋 Generate Command';
    }
  });

  $('btn-copy-install-cmd')?.addEventListener('click', () => {
    const cmd = $('install-cmd-text')?.textContent;
    if (!cmd) return;
    navigator.clipboard.writeText(cmd).then(() => {
      toast('✅ Install command copied! Share it securely with your team member.', 'success', 4000);
      const btn = $('btn-copy-install-cmd');
      btn.textContent = '✅ Copied!';
      setTimeout(() => { btn.textContent = '📋 Copy'; }, 3000);
    }).catch(() => toast('Copy failed — please select and copy manually', 'error'));
  });

  // ── Cloudflare Tunnel ──
  let tunnelRunning = false;

  async function refreshTunnelStatus() {
    try {
      const data = await GET('/api/tunnel/status');
      tunnelRunning = data.running;
      const toggleBtn = $('btn-tunnel-toggle');
      const statusArea = $('tunnel-status-area');
      const loadingEl  = $('tunnel-loading');
      if (!toggleBtn) return;
      if (data.running && data.url) {
        toggleBtn.textContent = '🛑 Stop Tunnel';
        toggleBtn.style.background = 'rgba(248,113,113,0.15)';
        toggleBtn.style.borderColor = '#f87171';
        toggleBtn.style.color = '#f87171';
        statusArea.style.display = 'flex';
        loadingEl.style.display = 'none';
        const link = $('tunnel-url-link');
        if (link) { link.href = data.url; link.textContent = data.url; }
        const inp = $('input-manual-tunnel-url');
        if (inp && !inp.value) inp.value = data.url;
        $('tunnel-status-msg').textContent = '🟢 Tunnel is live — share this URL with your team member';
        $('tunnel-status-msg').style.color = '#10b981';
        $('btn-copy-tunnel-url').style.display = '';
        $('tunnel-url-row').style.display = 'flex';
      } else {
        toggleBtn.textContent = '🚀 Start Tunnel';
        toggleBtn.style.background = '';
        toggleBtn.style.borderColor = '';
        toggleBtn.style.color = '';
        statusArea.style.display = 'none';
        loadingEl.style.display = 'none';
      }
    } catch (e) { /* ignore */ }
  }

  $('btn-tunnel-toggle')?.addEventListener('click', async () => {
    const btn = $('btn-tunnel-toggle');
    if (tunnelRunning) {
      btn.disabled = true;
      btn.textContent = '⏳ Stopping...';
      try {
        await POST('/api/tunnel/stop', {});
        tunnelRunning = false;
        await refreshTunnelStatus();
        toast('Tunnel stopped', 'info', 2000);
      } catch (e) { toast('Stop failed: ' + e.message, 'error'); }
      btn.disabled = false;
    } else {
      btn.disabled = true;
      $('tunnel-loading').style.display = 'block';
      btn.textContent = '⏳ Starting...';
      try {
        const data = await POST('/api/tunnel/start', {});
        await refreshTunnelStatus();
        toast(`🌐 Tunnel live at ${data.url}`, 'success', 5000);
        checkMailerHealth();
      } catch (e) {
        $('tunnel-loading').style.display = 'none';
        toast(e.message, 'info', 6000);
      }
      btn.disabled = false;
    }
  });

  $('btn-save-manual-tunnel')?.addEventListener('click', async () => {
    const inp = $('input-manual-tunnel-url');
    const url = (inp?.value || '').trim();
    if (!url) { toast('Please enter or paste a tunnel URL first', 'error'); return; }
    if (!url.startsWith('https://')) {
      toast('Tunnel URL must start with https://', 'error');
      return;
    }
    const btn = $('btn-save-manual-tunnel');
    btn.disabled = true;
    btn.textContent = '⏳ Connecting & Syncing...';
    try {
      const res = await POST('/api/tunnel/register', { url });
      if (!res?.synced) {
        throw new Error(res?.delivery?.error || 'The mailer did not confirm that it applied the settings');
      }

      await refreshTunnelStatus();
      checkMailerHealth();

      const frame = $('mailer-iframe');
      if (frame) {
        frame.src = url.replace(/\/+$/, '') + '/mailer?t=' + Date.now();
      }

      const sheetsCount = res?.stats?.sheetsUpdated ?? 'all';
      toast(`🌐 Connected and verified. Synced ${sheetsCount} sheet setting(s), ClickUp token & credentials to the Mailer.`, 'success', 5000);

      // Navigate to Sheet Manager so the user can see all synced sheet links & credential data
      setTimeout(() => viewSheetManager(), 800);
    } catch (e) {
      toast('Failed to connect: ' + e.message, 'error');
    }
    btn.disabled = false;
    btn.textContent = '🔗 Connect URL';
  });


  $('input-manual-tunnel-url')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('btn-save-manual-tunnel')?.click();
  });

  $('btn-copy-tunnel-url')?.addEventListener('click', () => {
    const url = $('tunnel-url-link')?.href;
    if (!url || url === '#') return;
    navigator.clipboard.writeText(url).then(() => {
      toast('🌐 Tunnel URL copied!', 'success', 2500);
      const btn = $('btn-copy-tunnel-url');
      btn.textContent = '✅ Copied!';
      setTimeout(() => { btn.textContent = '📋 Copy'; }, 2500);
    });
  });

  // Check if tunnel is already running
  refreshTunnelStatus();
}

// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: CHANGE HISTORY / AUDIT LOG (Admin + Superadmin)
// ═══════════════════════════════════════════════════════════════════════════════
async function viewAuditLog() {
  setPage('Change History', 'Who changed what, when, and from which source');
  if (S.role !== 'admin' && S.role !== 'superadmin') {
    mainEl.innerHTML = '<div class="empty-state"><p>Admin access required.</p></div>';
    return;
  }
  mainEl.innerHTML = `
    <div class="fade-in" style="display:flex;flex-direction:column;gap:12px;padding:4px 0">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <select id="audit-entity-filter" class="form-select" style="padding:6px 10px;font-size:13px;background:var(--bg-surface-2, #161b27);color:var(--text-primary, #e2e8f0);border:1px solid var(--border, #2d3748);border-radius:8px">
            <option value="">All entities</option>
            <option value="site">Sites</option>
            <option value="user">Users</option>
            <option value="daily-review">Daily Review</option>
          </select>
          <button class="btn btn-secondary btn-sm" id="btn-audit-refresh">🔄 Refresh</button>
          <span id="audit-count" style="font-size:12px;color:var(--text-muted, #94a3b8)"></span>
        </div>
      </div>
      <div id="audit-table-wrap" style="background:var(--card-bg, #1a1f2c);border:1px solid var(--border, #2d3748);border-radius:10px;overflow:hidden">
        <div style="padding:18px;text-align:center;color:var(--text-muted, #94a3b8);font-size:13px">
          <div class="loading-spinner" style="margin:0 auto 10px"></div>Loading change history…
        </div>
      </div>
      <div id="conflicts-wrap" style="background:var(--card-bg, #1a1f2c);border:1px solid var(--border, #2d3748);border-radius:10px;overflow:hidden">
        <div style="padding:18px;text-align:center;color:var(--text-muted, #94a3b8);font-size:13px">
          <div class="loading-spinner" style="margin:0 auto 10px"></div>Loading sync conflicts…
        </div>
      </div>
    </div>`;

  // Load flagged sheet-vs-DB conflicts (divergences the sync did NOT silently resolve).
  const loadConflicts = async () => {
    const wrap = $('conflicts-wrap');
    try {
      const q = new URLSearchParams({ role: S.role, limit: '500' });
      const data = await GET('/api/master/sync-conflicts?' + q.toString());
      const list = data.conflicts || [];
      const stats = data.stats || { open: 0, count: 0 };
      if (!list.length) {
        wrap.innerHTML = `<div style="padding:14px 18px;font-size:12.5px;color:var(--text-muted, #94a3b8);border-bottom:1px solid var(--border, #2d3748)">
          <strong style="color:var(--text-primary, #e2e8f0)">⚠ Sync conflicts</strong> — none recorded. Conflicts only appear when the sync finds a non-empty sheet value that disagrees with a previously stored non-empty value.
        </div>`;
        return;
      }
      const rows = list.map(c => `
        <tr>
          <td style="padding:8px 10px;white-space:nowrap">${new Date(c.at).toLocaleString()}</td>
          <td style="padding:8px 10px">${esc(c.entity)}</td>
          <td style="padding:8px 10px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(c.label)}">${esc(c.label)}</td>
          <td style="padding:8px 10px">${esc(c.field)}</td>
          <td style="padding:8px 10px;color:#fbbf24" title="Sheet value">${esc(c.sheetValue)}</td>
          <td style="padding:8px 10px" title="DB value">${esc(c.dbValue)}</td>
          <td style="padding:8px 10px;font-size:11px;color:var(--text-muted, #94a3b8)">${esc(c.sheetSource)}<br>→ ${esc(c.dbSource)}</td>
          <td style="padding:8px 10px">
            ${c.state === 'open'
              ? `<button class="btn btn-xs" data-ack="${c.id}" style="padding:3px 10px;font-size:11px">Acknowledge</button>`
              : `<span style="font-size:11px;color:var(--success, #10b981)">✓ acknowledged${c.acknowledgedBy ? ' by ' + esc(c.acknowledgedBy) : ''}</span>`}
          </td>
        </tr>`).join('');
      wrap.innerHTML = `<div style="padding:14px 18px;border-bottom:1px solid var(--border, #2d3748)">
          <strong style="color:var(--text-primary, #e2e8f0)">⚠ Sync conflicts</strong>
          <span style="font-size:12px;color:var(--text-muted, #94a3b8)"> — divergences the sync refused to silently resolve. Sheet value (amber) vs stored DB value. Policy keeps the sheet value during sync; acknowledge after review. </span>
          <span style="font-size:12px;color:#fbbf24;margin-left:8px">${stats.open} open / ${stats.count} total</span>
        </div>
        <div style="overflow:auto;max-height:340px"><table style="width:100%;border-collapse:collapse;font-size:12px;min-width:900px">
          <thead><tr style="background:var(--bg-surface-2, #161b27);text-align:left;color:var(--text-muted, #94a3b8);font-size:11px;text-transform:uppercase;letter-spacing:0.4px">
            <th style="padding:8px 10px">When</th><th style="padding:8px 10px">Entity</th><th style="padding:8px 10px">Item</th>
            <th style="padding:8px 10px">Field</th><th style="padding:8px 10px">Sheet → DB</th><th style="padding:8px 10px">Source</th><th style="padding:8px 10px">State</th>
          </tr></thead><tbody>${rows}</tbody></table></div>`;
      wrap.querySelectorAll('[data-ack]').forEach(btn => btn.addEventListener('click', async () => {
        const id = btn.dataset.ack;
        try {
          await POST(`/api/master/sync-conflicts/${id}/ack?role=${encodeURIComponent(S.role)}`, { actorName: S.userName, actorId: S.userId });
          toast('Conflict acknowledged', 'success', 2000);
          loadConflicts();
        } catch (e) { toast('Failed: ' + e.message, 'error'); }
      }));
    } catch (e) {
      wrap.innerHTML = `<div style="padding:18px;text-align:center;color:#f87171;font-size:13px">Failed to load sync conflicts: ${esc(e.message)}</div>`;
    }
  };

  const load = async () => {
    const entity = $('audit-entity-filter')?.value || '';
    try {
      const q = new URLSearchParams({ role: S.role, limit: '1000' });
      if (entity) q.set('entity', entity);
      const data = await GET('/api/master/audit-log?' + q.toString());
      const entries = data.entries || [];
      $('audit-count').textContent = `Showing latest ${entries.length} of ${data.total || entries.length} change(s)`;
      const wrap = $('audit-table-wrap');
      if (!entries.length) {
        wrap.innerHTML = `<div style="padding:22px;text-align:center;color:var(--text-muted, #94a3b8);font-size:13px">No changes recorded yet. Changes made in Team Progress, All Sites, Daily Review and User Management will appear here.</div>`;
        return;
      }
      wrap.innerHTML = `
        <div style="overflow:auto;max-height:calc(100vh - 210px)">
          <table style="width:100%;border-collapse:collapse;font-size:12.5px;min-width:900px">
            <thead>
              <tr style="background:var(--bg-surface-2, #161b27);text-align:left;color:var(--text-muted, #94a3b8);font-size:11px;text-transform:uppercase;letter-spacing:0.4px">
                <th style="padding:10px 14px">When</th>
                <th style="padding:10px 14px">Who</th>
                <th style="padding:10px 14px">Action</th>
                <th style="padding:10px 14px">Entity</th>
                <th style="padding:10px 14px">Field</th>
                <th style="padding:10px 14px">Old value</th>
                <th style="padding:10px 14px">New value</th>
                <th style="padding:10px 14px">Source</th>
              </tr>
            </thead>
            <tbody>
              ${entries.map(e => {
                const when = e.at ? new Date(e.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
                const actionBadge = e.action?.startsWith('assignment') ? 'warning' : e.action === 'delete' ? 'danger' : (e.action === 'create' ? 'success' : 'dim');
                const label = e.label ? `<div style="font-size:11px;color:var(--text-muted, #94a3b8);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(e.label)}</div>` : '';
                return `
                <tr style="border-top:1px solid var(--border, #242d3d)">
                  <td style="padding:10px 14px;white-space:nowrap;color:var(--text-muted, #94a3b8)">${esc(when)}</td>
                  <td style="padding:10px 14px;white-space:nowrap"><span style="font-weight:600">${esc(e.actor || '—')}</span></td>
                  <td style="padding:10px 14px;white-space:nowrap"><span class="badge badge-${actionBadge}">${esc(e.action || '—')}</span></td>
                  <td style="padding:10px 14px;white-space:nowrap">${esc(e.entity || '—')}${label}</td>
                  <td style="padding:10px 14px;white-space:nowrap"><code style="font-size:11px;background:var(--bg-surface-2, #161b27);padding:2px 6px;border-radius:5px">${esc(e.field || '—')}</code></td>
                  <td style="padding:10px 14px;max-width:220px;color:var(--text-muted, #94a3b8);font-size:12px"><div style="overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical">${esc(e.oldValue ?? '∅')}</div></td>
                  <td style="padding:10px 14px;max-width:220px;font-size:12px"><div style="overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical">${esc(e.newValue ?? '∅')}</div></td>
                  <td style="padding:10px 14px;white-space:nowrap;color:var(--text-muted, #94a3b8);font-size:11px">${esc(e.source || '—')}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>`;
    } catch (err) {
      $('audit-table-wrap').innerHTML = `<div style="padding:22px;text-align:center;color:#f87171;font-size:13px">Failed to load change history: ${esc(err.message)}</div>`;
    }
  };

  await load();
  await loadConflicts();
  $('audit-entity-filter')?.addEventListener('change', load);
  $('btn-audit-refresh')?.addEventListener('click', () => { load(); loadConflicts(); });
}

// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: SYNC FROM SHEETS (Superadmin)
// ═══════════════════════════════════════════════════════════════════════════════
async function viewSync() {
  setPage('Sync from Sheets', 'Import + merge all 6 Google Sheets');
  let status = {};
  try { status = await GET('/api/master/db-status'); } catch { }

  mainEl.innerHTML = `
    <div class="fade-in" style="max-width:660px;margin:0 auto">
      <div class="card">
        <div class="card-header"><span class="card-title">📊 Database Status</span></div>
        <div class="card-body">
          <div class="stat-grid" style="margin-bottom:0">
            <div class="stat-card ${status.initialised ? 'success' : 'warning'}">
              <div class="stat-value">${status.totalSites || 0}</div><div class="stat-label">Sites</div></div>
            <div class="stat-card info">
              <div class="stat-value">${status.totalDomains || 0}</div><div class="stat-label">Domains</div></div>
            <div class="stat-card accent">
              <div class="stat-value">${status.totalTasks || 0}</div><div class="stat-label">Tasks</div></div>
            <div class="stat-card purple">
              <div class="stat-value">${status.totalUsers || 0}</div><div class="stat-label">Users</div></div>
          </div>
          ${status.lastSync ? `<p style="margin-top:14px;font-size:12px;color:var(--text-muted)">Last synced: ${new Date(status.lastSync).toLocaleString()} (${status.syncDuration}s)</p>` : ''}
        </div>
      </div>

      <div class="card">
        <div class="card-header"><span class="card-title">🔄 Full Sync</span></div>
        <div class="card-body">
          <p style="color:var(--text-muted);font-size:13px;margin-bottom:20px;line-height:1.7">Imports from all 6 Google Sheets, <strong>merges relationships</strong> (sites &harr; users &harr; tasks &harr; domains), and saves them to the database. Runs as <strong>resumable chunks</strong>, so it works on the local server and on the Cloudflare Worker (whose single-request limit used to stop it a few percent in). Takes 2&ndash;4 minutes due to API rate limits. Use <strong>Dry Run</strong> first: it computes the exact diff (added / changed / removed) and <strong>writes nothing</strong> &mdash; the safety net before a real sync.</p>
          <div id="sync-progress-wrap" class="hidden" style="margin-bottom:20px">
            <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--text-muted);margin-bottom:6px">
              <span id="sync-step-text">Starting…</span>
              <span id="sync-pct-text">0%</span>
            </div>
            <div class="sync-progress-bar"><div class="sync-progress-fill" id="sync-pct-bar" style="width:0%"></div></div>
            <div class="sync-log" id="sync-log"></div>
          </div>
          <div id="sync-result" class="hidden"></div>
          <div style="display:flex;gap:10px;flex-wrap:wrap">
            <button class="btn btn-primary" id="sync-dry-btn" style="padding:12px 28px;font-size:15px">🔍 Dry Run (no writes)</button>
            <button class="btn btn-ghost" id="sync-btn" style="padding:12px 28px;font-size:15px">🔄 Start Full Sync</button>
          </div>
        </div>
      </div>
    </div>`;

  // Full Sync runs as a RESUMABLE CHUNK LOOP rather than one long request.
  //
  // A Cloudflare Worker invocation may only make ~50 subrequests, and the KV
  // warm alone spends ~24 of them, so a single full-sheet import always dies a
  // few percent in and the browser is left on "Syncing...". Instead the client
  // sends one bounded phase per request, the server hands back the accumulated
  // job state, the client waits a beat, then sends the next phase. Nothing
  // about the running job lives on the server between calls, so this works
  // identically on the local server and on the Worker.
  //
  // The state (all imported rows so far) can grow to a couple of MB; it is
  // carried in the request/response body, never in KV, so there is no
  // eventual-consistency window and no lock to leak if the tab is closed.
  const runSync = async (dry) => {
    const realBtn = $('sync-btn'), dryBtn = $('sync-dry-btn');
    for (const b of [realBtn, dryBtn]) { b.disabled = true; }
    dryBtn.textContent = dry ? 'Dry run...' : 'Dry Run (no writes)';
    realBtn.textContent = dry ? 'Start Full Sync' : 'Syncing...';
    $('sync-progress-wrap').classList.remove('hidden');
    $('sync-result').classList.add('hidden');
    const bar = $('sync-pct-bar'), step = $('sync-step-text'), pct = $('sync-pct-text'), log = $('sync-log');
    log.innerHTML = '';

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const logLine = (text) => { const e = document.createElement('div'); e.textContent = text; log.appendChild(e); log.scrollTop = log.scrollHeight; };
    const restoreButtons = (realLabel) => {
      realBtn.disabled = false; dryBtn.disabled = false;
      realBtn.textContent = realLabel; dryBtn.textContent = 'Dry Run (no writes)';
    };

    try {
      let state = null;
      let chunks = 0;
      while (chunks < 40) {
        chunks += 1;

        // Each phase is ONE bounded request. A Worker can fail a phase
        // transiently (a cold isolate being recycled, or a brief Google 401
        // before a fresh access token is minted) - that is a hiccup, not a
        // wrong answer. Retry the SAME phase a few times before giving up:
        // `state` is untouched by the failed attempt, so the retry resumes
        // exactly where it stopped and no work is repeated twice.
        let resp = null, msg = null, lastErr = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          msg = null; lastErr = null;
          try {
            resp = await fetch('/api/master/sync/chunk', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({ state, dryRun: dry }),
            });
            try { msg = await resp.json(); } catch { /* non-JSON error body */ }
          } catch (e) { lastErr = e; resp = null; }
          const retryable = !resp || resp.status >= 500;
          if (!retryable || attempt === 3) break;
          logLine(`Chunk did not go through (${resp ? `HTTP ${resp.status}` : 'network error'}) - retrying ${attempt}/2...`);
          await sleep(attempt * 1000);
        }
        if (!resp || !resp.ok || !msg || msg.error) {
          throw new Error((msg && msg.error) || (lastErr && lastErr.message)
            || `Sync chunk failed (HTTP ${resp ? resp.status : 'network error'})`);
        }
        state = msg.state || state;

        const p = Math.max(0, Math.min(100, Number(msg.pct) || 0));
        step.textContent = msg.step || 'Working...';
        pct.textContent = `${p}%`; bar.style.width = `${p}%`;
        logLine(`${p}% - ${msg.step || ''}`);

        if (msg.done) {
          bar.style.width = '100%'; pct.textContent = '100%';
          $('sync-result').classList.remove('hidden');
          const c = msg.counts || {};
          if (msg.dryRun) {
            // Dry-run: render the would-change diff (nothing was written).
            const diffRows = (msg.diff || []).map(d => `
              <tr>
                <td style="padding:6px 8px;text-align:left">${esc(d.collection)}</td>
                <td style="padding:6px 8px">${d.current}</td>
                <td style="padding:6px 8px">${d.wouldBe}</td>
                <td style="padding:6px 8px;color:var(--success, #10b981)">+${d.added}</td>
                <td style="padding:6px 8px">${d.updated}</td>
                <td style="padding:6px 8px;color:var(--danger, #f87171)">-${d.removed}</td>
              </tr>`).join('');
            const conflictNote = msg.conflictsCount > 0
              ? `<p style="margin-top:10px;font-size:12px;color:#fbbf24">${msg.conflictsCount} conflict(s) would be flagged (sheet vs DB disagree). See Change History - Sync Conflicts.</p>`
              : `<p style="margin-top:10px;font-size:12px;color:var(--text-muted, #94a3b8)">No sheet-vs-DB conflicts detected.</p>`;
            $('sync-result').innerHTML = `
              <div style="background:rgba(251,191,36,.08);border:1px solid rgba(251,191,36,.3);border-radius:8px;padding:16px;font-size:13px;color:#fbbf24">
                DRY RUN complete in ${msg.elapsed}s - <strong>nothing was written</strong>
                <span style="color:var(--text-muted, #94a3b8);font-size:12px">(${c.sites || 0} sites - ${c.dailyReviewRows || 0} daily rows - ${c.tasks || 0} tasks - ${c.properties || 0} properties - ${c.devProjects || 0} dev projects)</span>
                <table style="width:100%;margin-top:12px;border-collapse:collapse;text-align:center;font-size:12px;color:var(--text, #e2e8f0)">
                  <thead><tr style="color:var(--text-muted, #94a3b8)">
                    <th style="padding:6px 8px;text-align:left">Collection</th>
                    <th style="padding:6px 8px">Current</th>
                    <th style="padding:6px 8px">Would be</th>
                    <th style="padding:6px 8px">Added</th>
                    <th style="padding:6px 8px">Changed</th>
                    <th style="padding:6px 8px">Removed</th>
                  </tr></thead>
                  <tbody>${diffRows || '<tr><td colspan="6" style="padding:10px;color:var(--text-muted, #94a3b8)">No diff data</td></tr>'}</tbody>
                </table>
                ${conflictNote}
              </div>`;
            restoreButtons('Start Full Sync');
            logLine('DRY-RUN complete - nothing was written');
          } else {
            // Real sync: success summary.
            $('sync-result').innerHTML = `
              <div style="background:rgba(16,185,129, 0.05);border:1px solid rgba(16,185,129, 0.15);border-radius:8px;padding:16px;color:var(--success);font-size:13px">
                Sync complete in ${msg.elapsed}s<br>
                <span style="color:var(--text-muted);font-size:12px">
                  ${c.sites || 0} sites - ${c.dailyReviewRows || 0} daily rows - ${c.tasks || 0} tasks - ${c.properties || 0} properties - ${c.devProjects || 0} dev projects
                </span>
                ${msg.conflictsCount > 0 ? `<p style="margin-top:8px;font-size:12px;color:#fbbf24">${msg.conflictsCount} sheet-vs-DB conflict(s) flagged - review in Change History - Sync Conflicts.</p>` : ''}
              </div>`;
            restoreButtons('Sync Again');
            const st = $('sync-status');
            if (st) { st.classList.remove('hidden'); const stt = $('sync-status-text'); if (stt) stt.textContent = 'Synced just now'; }
            logLine(`Sync complete in ${msg.elapsed}s`);
          }
          return;
        }

        // "Send a limited request ... then wait ... then send again."
        const wait = Math.max(0, Math.min(5000, Number(msg.waitMs) || 700));
        if (wait) {
          step.textContent = `${msg.step || 'Working'} - next chunk in ${(wait / 1000).toFixed(1)}s...`;
          await sleep(wait);
        }
      }
      throw new Error('Sync did not finish after 40 chunks.');
    } catch (e) {
      $('sync-result').classList.remove('hidden');
      $('sync-result').innerHTML = `<div style="background:rgba(244,63,94,.1);border:1px solid rgba(244,63,94,.3);border-radius:8px;padding:16px;color:var(--danger)">${esc(e.message)}</div>`;
      restoreButtons('Retry Sync');
      toast(e.message, 'error');
    }
  };
  $('sync-dry-btn').addEventListener('click', () => runSync(true));
  $('sync-btn').addEventListener('click', () => runSync(false));
}

// ─── Linear Keyboard Shortcuts (C for Create, F for Filter, / for Search) ───
document.addEventListener('keydown', (e) => {
  // If user is currently typing in an input or textarea, ignore single-key triggers
  const tag = (e.target.tagName || '').toUpperCase();
  const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable;

  if (e.key === 'Escape') {
    closeModal();
    return;
  }

  if (isInput) return;

  if (e.key === 'c' || e.key === 'C') {
    const addSiteBtn = $('add-site-btn');
    if (addSiteBtn && !$('modal-overlay').classList.contains('hidden') === false) {
      e.preventDefault();
      addSiteBtn.click();
    }
  } else if (e.key === 'f' || e.key === 'F' || e.key === '/') {
    const searchInput = $('site-search') || $('cmd-input');
    if (searchInput) {
      e.preventDefault();
      searchInput.focus();
      searchInput.select?.();
    }
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// SHEET MANAGER — Dynamic Custom Google Sheets
// ═══════════════════════════════════════════════════════════════════════════════

// ─── Build Connected Sheets Sidebar Navigation Section ───────────────────────
async function buildCustomSheetNav() {
  if (!S.role) return;
  try {
    const params = new URLSearchParams({
      role: S.role,
      userId: S.userId || '',
      userName: S.userName || '',
    });
    const res = await GET(`/api/master/sheet-credentials?${params}`);
    const items = (res.credentials || res.sheets || []).filter(s => s.active !== false);

    // Clean up any previously injected custom sheet nav items and old sections
    sidebarNavEl.querySelectorAll('.nav-item-custom-sheet').forEach(el => el.remove());
    sidebarNavEl.querySelector('.nav-section-custom-sheets')?.remove();

    if (!items.length) return;

    // Read persisted minimize state
    let isCollapsed = false;
    try {
      isCollapsed = localStorage.getItem('officeos_connected_sheets_collapsed') === 'true';
    } catch { }

    // Build the dedicated Connected Sheets section
    const secEl = document.createElement('div');
    secEl.className = `nav-section nav-section-custom-sheets ${isCollapsed ? 'is-collapsed' : ''}`;
    secEl.innerHTML = `
      <div class="nav-section-title nav-section-title-custom-sheets" title="Click to ${isCollapsed ? 'expand' : 'minimize'} Connected Sheets" style="display:flex;align-items:center;justify-content:space-between">
        <div style="display:flex;align-items:center;gap:6px">
          <span class="nav-section-chevron" style="transform:${isCollapsed ? 'rotate(-90deg)' : 'rotate(0deg)'}">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
          </span>
          <span>Connected Sheets</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px">
          <span class="badge badge-accent" style="font-size:9.5px;padding:2px 7px;border-radius:10px;text-transform:none;letter-spacing:0;font-weight:700">${items.length} Live</span>
          <button type="button" class="nav-section-minimize-btn" title="${isCollapsed ? 'Expand Connected Sheets' : 'Minimize Connected Sheets'}" aria-label="${isCollapsed ? 'Expand Connected Sheets' : 'Minimize Connected Sheets'}">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
              ${isCollapsed
        ? '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>'
        : '<line x1="5" y1="12" x2="19" y2="12"/>'}
            </svg>
          </button>
        </div>
      </div>
      <div class="nav-section-items" style="${isCollapsed ? 'display:none;' : ''}"></div>
    `;
    const itemsContainer = secEl.querySelector('.nav-section-items');
    const headerTitleEl = secEl.querySelector('.nav-section-title-custom-sheets');
    const minBtn = secEl.querySelector('.nav-section-minimize-btn');
    const chevronEl = secEl.querySelector('.nav-section-chevron');

    function updateMinimizeState(collapsed) {
      isCollapsed = collapsed;
      secEl.classList.toggle('is-collapsed', isCollapsed);
      try {
        localStorage.setItem('officeos_connected_sheets_collapsed', isCollapsed);
      } catch { }

      if (isCollapsed) {
        itemsContainer.style.display = 'none';
        if (chevronEl) chevronEl.style.transform = 'rotate(-90deg)';
        if (minBtn) {
          minBtn.title = 'Expand Connected Sheets';
          minBtn.setAttribute('aria-label', 'Expand Connected Sheets');
          minBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>';
        }
        if (headerTitleEl) headerTitleEl.title = 'Click to expand Connected Sheets';
      } else {
        itemsContainer.style.display = '';
        if (chevronEl) chevronEl.style.transform = 'rotate(0deg)';
        if (minBtn) {
          minBtn.title = 'Minimize Connected Sheets';
          minBtn.setAttribute('aria-label', 'Minimize Connected Sheets');
          minBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>';
        }
        if (headerTitleEl) headerTitleEl.title = 'Click to minimize Connected Sheets';
      }
    }

    headerTitleEl.addEventListener('click', () => {
      updateMinimizeState(!secEl.classList.contains('is-collapsed'));
    });

    items.forEach(sh => {
      const itemEl = document.createElement('div');
      itemEl.className = `nav-item nav-item-custom-sheet ${S.view === 'custom-sheet-' + sh.id ? 'active' : ''}`;
      itemEl.dataset.view = `custom-sheet-${sh.id}`;
      itemEl.id = `nav-custom-sheet-${sh.id}`;
      itemEl.title = `${sh.title || sh.label} (Live Google Sheet)`;
      itemEl.innerHTML = `
        <span class="nav-icon" style="color:${esc(sh.color || '#38bdf8')}">${getNavSvg(sh.icon || 'custom-sheet')}</span>
        <span class="nav-label">${esc(sh.title || sh.label)}</span>
        <span class="nav-pill-badge" style="background:rgba(34,197,94,.15);color:#4ade80;font-size:9px">LIVE</span>
      `;
      itemEl.addEventListener('click', () => navigate(itemEl.dataset.view));
      itemsContainer.appendChild(itemEl);
    });

    if (S.role === 'superadmin' || S.role === 'admin') {
      const addSheetEl = document.createElement('div');
      addSheetEl.className = 'nav-item nav-item-custom-sheet nav-item-add-sheet';
      addSheetEl.title = 'Open Sheet Manager or connect a new Google Sheet';
      addSheetEl.style.opacity = '0.9';
      addSheetEl.innerHTML = `
        <span class="nav-icon" style="color:var(--accent)">${getSvg('plus', 13)}</span>
        <span class="nav-label" style="font-size:12px;color:var(--accent);font-weight:600">+ Connect Sheet</span>
      `;
      addSheetEl.addEventListener('click', () => {
        navigate('sheet-manager');
        setTimeout(() => $('btn-add-custom-sheet')?.click(), 150);
      });
      itemsContainer.appendChild(addSheetEl);
    }

    // Position Connected Sheets cleanly:
    // Place right after Operations or Workspace, before Administration or Team & Comms
    const sections = Array.from(sidebarNavEl.querySelectorAll('.nav-section'));
    const nextSec = sections.find(sec => {
      const t = sec.querySelector('.nav-section-title')?.textContent?.trim().toLowerCase() || '';
      return t.includes('admin') || t.includes('team');
    });

    if (nextSec) {
      sidebarNavEl.insertBefore(secEl, nextSec);
    } else {
      sidebarNavEl.appendChild(secEl);
    }
  } catch (err) {
    console.warn('[nav] failed to render connected sheets:', err);
  }
}

// ─── Sheet Manager & Credentials Hub (Superadmin) ─────────────────────────────
async function viewSheetManager() {
  if (S.role !== 'superadmin') {
    mainEl.innerHTML = '<div class="empty-state"><p>Access denied — Superadmin only</p></div>';
    return;
  }
  setPage('Sheet Manager', 'Google Sheets Integration & Operations Dashboard Manager');

  // Ensure S.users list is available for user assignment
  if (!S.users || !S.users.length) {
    try {
      const uRes = await GET('/api/master/users');
      S.users = uRes.users || [];
    } catch { }
  }

  let credsData = { credentials: [], serviceAccountEmail: null };
  try {
    credsData = await GET('/api/master/sheet-credentials?role=superadmin&manage=1');
  } catch (e1) {
    try {
      credsData = await GET('/api/master/custom-sheets?role=superadmin&manage=1');
    } catch (e2) {
      mainEl.innerHTML = `
        <div class="empty-state" style="padding:60px">
          ${getSvg('database', 36)}
          <h3 style="margin:16px 0 8px;font-size:16px">Failed to load sheet credentials</h3>
          <p style="color:var(--text-muted)">${esc(e2.message || e1.message)}</p>
          <button class="btn btn-primary btn-sm" id="retry-load-sheets-btn" style="margin-top:16px">Retry</button>
        </div>`;
      $('retry-load-sheets-btn')?.addEventListener('click', () => viewSheetManager());
      return;
    }
  }

  let credentials = credsData.credentials || [];
  const serviceAccountEmail = credsData.serviceAccountEmail;

  function render() {
    const totalCount = credentials.length;
    const activeCount = credentials.filter(c => c.active !== false).length;
    const reachableCount = credentials.filter(c => c.connectionStatus === 'ok').length;

    mainEl.innerHTML = `
      <div class="page-content" style="max-width:1200px">
        <!-- Hero Card -->
        <div class="sheet-manager-hero-card">
          <div class="sm-hero-header">
            <div class="sm-hero-title-group">
              <div class="sm-hero-icon-badge">${getSvg('database', 22)}</div>
              <div>
                <div class="sm-hero-title">Operations Sheet &amp; Credential Manager</div>
                <div class="sm-hero-subtitle">Connect Google Sheets directly into your <strong>OPERATIONS</strong> menu, assign team members, configure view/edit rights, and monitor live sync.</div>
              </div>
            </div>
            <div class="sm-hero-actions">
              <button class="btn btn-secondary btn-sm" id="sm-cloud-sync-btn" style="display:inline-flex;align-items:center;gap:6px;background:rgba(59,130,246,0.12);border:1px solid rgba(59,130,246,0.3);color:#60a5fa" title="Pull latest sheet links & mailer configs from Cloud">
                ☁️ Sync from Cloud
              </button>
              <button class="btn btn-secondary btn-sm" id="sm-test-all-btn" style="display:inline-flex;align-items:center;gap:6px">
                ${getSvg('network', 13)} Test All Connections
              </button>
              <button class="btn btn-primary btn-sm" id="sm-sync-all-btn" style="display:inline-flex;align-items:center;gap:6px">
                ${getSvg('refresh', 13)} Sync All Sheets
              </button>
              <button class="btn btn-primary btn-sm" id="sm-add-sheet-btn" style="display:inline-flex;align-items:center;gap:6px">
                ${getSvg('plus', 13)} Add New Operations Sheet
              </button>
            </div>
          </div>

          <!-- Quick Metrics Strip -->
          <div class="sm-metric-strip">
            <div class="sm-metric-item">
              <span class="sm-metric-val" id="sm-metric-total">${totalCount}</span>
              <span class="sm-metric-lbl">Total Configured</span>
            </div>
            <div class="sm-metric-item">
              <span class="sm-metric-val text-success" id="sm-metric-active">${activeCount}</span>
              <span class="sm-metric-lbl">Active &amp; Synced</span>
            </div>
            <div class="sm-metric-item">
              <span class="sm-metric-val" id="sm-metric-reachable">${reachableCount}</span>
              <span class="sm-metric-lbl">Verified Reachable</span>
            </div>
            <div class="sm-metric-item">
              <span class="sm-metric-val"><span class="badge badge-success" style="font-size:11px">Google API Ready</span></span>
              <span class="sm-metric-lbl">Auth Engine</span>
            </div>
          </div>

          <!-- Service Account Principal Callout -->
          ${serviceAccountEmail ? `
            <div class="sm-sa-callout">
              <div style="display:flex;align-items:center;gap:12px;flex:1;min-width:0">
                <div class="sm-sa-icon">${getSvg('shield', 18)}</div>
                <div class="sm-sa-info" style="min-width:0">
                  <div class="sm-sa-label">Google Service Account Principal</div>
                  <div class="sm-sa-email-row">
                    <code id="sa-email-text" style="word-break:break-all">${esc(serviceAccountEmail)}</code>
                    <button class="btn btn-ghost btn-xs" id="copy-sa-btn" title="Copy email address" style="display:inline-flex;align-items:center;gap:4px">
                      ${getSvg('copy', 11)} Copy
                    </button>
                  </div>
                </div>
              </div>
              <div class="sm-sa-tip">
                Share every Google Sheet with this email with <strong>Viewer</strong> or <strong>Editor</strong> permission.
              </div>
            </div>
          ` : ''}
        </div>

        <!-- Sync Progress Banner (Hidden by default) -->
        <div id="sm-sync-banner" class="hidden sm-sync-banner">
          <div class="sm-sync-banner-header">
            <div class="sm-sync-banner-title" id="sm-sync-status-text">Starting synchronization from Google Sheets…</div>
            <span class="sm-sync-pct" id="sm-sync-pct-text">0%</span>
          </div>
          <div class="sm-progress-bar-track">
            <div class="sm-progress-bar-fill" id="sm-sync-progress-fill" style="width:0%"></div>
          </div>
        </div>

        <!-- Section Header -->
        <div class="sm-section-header">
          <div class="sm-section-title">${getSvg('layers', 15)} Operational Spreadsheets &amp; User Assignments</div>
          <div class="sm-section-sub">Configure which sheets appear under Operations, assign team members who can work on them, set view/edit rights, and toggle sync status.</div>
        </div>

        <!-- Credential Box Cards Grid -->
        <div class="sheet-manager-grid" id="sheet-credential-grid">
          ${credentials.map(c => `
            <div class="sheet-manager-card ${c.active === false ? 'is-inactive' : ''}" id="card-${c.id}" data-id="${c.id}">
              <div class="smc-card-top">
                <div class="smc-title-area">
                  <span class="smc-cat-pill">${esc(c.navSection || c.category || 'Operations')}</span>
                  <input class="smc-title-input" id="title-${c.id}" value="${esc(c.title || '')}" title="Click to rename sheet" placeholder="Sheet Title" />
                </div>
                <div class="smc-top-controls">
                  <label class="sm-toggle-label" title="Toggle active status (disabling hides from sidebar and skips during sync)">
                    <input type="checkbox" class="sm-active-toggle" data-id="${c.id}" ${c.active !== false ? 'checked' : ''} />
                    <span class="sm-toggle-text" id="toggle-txt-${c.id}">${c.active !== false ? 'Active' : 'Inactive'}</span>
                  </label>
                  <div class="sm-status-pill ${c.active === false ? 'inactive' : (c.connectionStatus === 'ok' ? 'online' : (c.connectionStatus === 'error' ? 'error' : 'pending'))}" id="status-pill-${c.id}">
                    <span class="live-network-icon ${c.active === false ? 'offline' : (c.connectionStatus === 'ok' ? 'online' : (c.connectionStatus === 'error' ? 'offline' : 'pending'))}" id="net-icon-${c.id}">
                      ${getSvg('network', 11)}
                    </span>
                    <span id="status-lbl-${c.id}">${c.active === false ? 'Inactive' : (c.connectionStatus === 'ok' ? 'Connected' : (c.connectionStatus === 'error' ? 'Error' : 'Untested'))}</span>
                  </div>
                </div>
              </div>

              <div class="smc-card-body">
                <div class="sm-field-group">
                  <label class="sm-field-label">Spreadsheet ID</label>
                  <div class="sm-input-with-actions">
                    <input class="form-input sm-id-input font-mono" id="sid-${c.id}" value="${esc(c.spreadsheetId || '')}" placeholder="Google Spreadsheet ID" spellcheck="false" />
                    <button class="btn btn-ghost btn-sm sm-action-icon copy-sid-btn" data-id="${c.id}" title="Copy Spreadsheet ID">
                      ${getSvg('copy', 13)}
                    </button>
                    <a href="https://docs.google.com/spreadsheets/d/${esc(c.spreadsheetId || '')}/edit" target="_blank" rel="noreferrer" class="btn btn-ghost btn-sm sm-action-icon" title="Open spreadsheet in Google Sheets">
                      ${getSvg('external', 13)}
                    </a>
                  </div>
                </div>

                <div style="display:grid;grid-template-columns:2fr 1fr;gap:10px">
                  <div class="sm-field-group">
                    <label class="sm-field-label">Worksheet / Tab Name</label>
                    <input class="form-input sm-tab-input" id="tab-${c.id}" value="${esc(c.tabName || 'Sheet1')}" placeholder="e.g. Website List" />
                  </div>
                  <div class="sm-field-group">
                    <label class="sm-field-label">Header Row</label>
                    <input class="form-input font-mono" id="hrow-${c.id}" type="number" min="1" max="20" value="${c.headerRow || 1}" title="Row number containing column headers" />
                  </div>
                </div>

                <!-- Granular Role Permissions & User Assignment -->
                <div class="sm-role-box">
                  <div class="sm-role-box-title" style="justify-content:space-between">
                    <span style="display:inline-flex;align-items:center;gap:5px">${getSvg('shield', 11)} Access &amp; Assignment</span>
                    <span style="font-size:10.5px;color:var(--text-muted);text-transform:none">
                      Section: <strong>${esc(c.navSection || 'Operations')}</strong>
                    </span>
                  </div>

                  <div class="sm-role-row">
                    <span class="sm-role-label">Sidebar Section:</span>
                    <select class="form-select sm-sec-select" id="sec-${c.id}" data-id="${c.id}" style="font-size:11px;padding:2px 6px;height:24px;width:140px">
                      <option value="Operations" ${(c.navSection || 'Operations') === 'Operations' ? 'selected' : ''}>Operations (Default)</option>
                      <option value="Workspace" ${(c.navSection || 'Operations') === 'Workspace' ? 'selected' : ''}>Workspace</option>
                      <option value="Administration" ${(c.navSection || 'Operations') === 'Administration' ? 'selected' : ''}>Administration</option>
                    </select>
                  </div>

                  <div class="sm-role-row">
                    <span class="sm-role-label">Can View:</span>
                    <div class="sm-role-options">
                      ${['superadmin', 'admin', 'user'].map(r => `
                        <label class="sm-role-chk-label" title="Allow ${r} to see this sheet in the sidebar and view data">
                          <input type="checkbox" class="perm-chk perm-view-chk" data-id="${c.id}" data-role="${r}" value="${r}" ${(c.visibleTo || ['superadmin', 'admin', 'user']).includes(r) ? 'checked' : ''} />
                          <span>${r}</span>
                        </label>
                      `).join('')}
                    </div>
                  </div>

                  <div class="sm-role-row">
                    <span class="sm-role-label">Can Edit:</span>
                    <div class="sm-role-options">
                      ${['superadmin', 'admin', 'user'].map(r => `
                        <label class="sm-role-chk-label" title="Allow ${r} to edit cells, add rows, and add columns">
                          <input type="checkbox" class="perm-chk perm-edit-chk" data-id="${c.id}" data-role="${r}" value="${r}" ${(c.editableBy || ['superadmin', 'admin']).includes(r) ? 'checked' : ''} />
                          <span>${r}</span>
                        </label>
                      `).join('')}
                    </div>
                  </div>

                  <!-- Specific User Assignment -->
                  <div class="sm-role-row" style="padding-top:4px;border-top:1px solid rgba(255,255,255,0.03);margin-top:4px">
                    <span class="sm-role-label">Assigned Users:</span>
                    <div style="display:flex;align-items:center;gap:6px">
                      <span style="font-size:11.5px;color:var(--text-secondary)" id="assigned-lbl-${c.id}">
                        ${(c.assignedUsers && c.assignedUsers.length) ? `${c.assignedUsers.length} assigned member(s)` : 'All Permitted Users'}
                      </span>
                      <button class="btn btn-ghost btn-xs assign-users-btn" data-id="${c.id}" style="display:inline-flex;align-items:center;gap:4px">
                        ${getSvg('pencil', 10)} Assign Users
                      </button>
                    </div>
                  </div>
                </div>

                <div class="sm-card-desc">${esc(c.description || 'Operations Google Sheet')}</div>

                <div class="sm-diag-box ${c.connectionStatus === 'error' ? 'error' : (c.connectionStatus === 'ok' ? 'ok' : 'dim')}" id="diag-${c.id}">
                  <span class="sm-diag-msg" id="diag-msg-${c.id}">
                    ${c.lastError ? `⚠ ${esc(c.lastError)}` : (c.detectedTabs?.length ? `✓ Verified: ${c.detectedTabs.length} tab(s) found (${c.detectedTabs.slice(0, 3).map(esc).join(', ')}${c.detectedTabs.length > 3 ? '…' : ''})` : (c.lastChecked ? `✓ Reachable (tested ${new Date(c.lastChecked).toLocaleTimeString()})` : 'Click "Check Status" to verify Google API access.'))}
                  </span>
                </div>
              </div>

              <div class="smc-card-footer">
                <div class="smc-footer-left">
                  <button class="btn btn-ghost btn-sm check-sheet-btn" data-id="${c.id}" style="display:inline-flex;align-items:center;gap:5px">
                    ${getSvg('network', 12)} Check Status
                  </button>
                  <button class="btn btn-secondary btn-sm save-sheet-btn" data-id="${c.id}" style="display:inline-flex;align-items:center;gap:5px">
                    ${getSvg('check', 11)} Save Settings
                  </button>
                </div>
                <div class="smc-footer-right">
                  <button class="btn btn-primary btn-sm open-sheet-btn" data-id="${c.id}" title="Open smart interactive operations sheet view" style="display:inline-flex;align-items:center;gap:5px">
                    ${getSvg('table', 12)} Open Dashboard
                  </button>
                  ${!c.isSystem ? `
                    <button class="btn btn-ghost btn-sm del-sheet-btn" data-id="${c.id}" title="Remove custom sheet" style="color:var(--accent-danger);display:inline-flex;align-items:center;justify-content:center">
                      ${getSvg('trash', 12)}
                    </button>
                  ` : ''}
                </div>
              </div>
            </div>
          `).join('')}
        </div>
      </div>`;

    attachEvents();
  }

  function attachEvents() {
    // Copy service account email
    $('copy-sa-btn')?.addEventListener('click', () => {
      if (serviceAccountEmail) {
        navigator.clipboard.writeText(serviceAccountEmail).then(() => {
          toast('Service account email copied to clipboard!', 'success');
        }).catch(() => {
          toast(serviceAccountEmail, 'info', 6000);
        });
      }
    });

    // Copy Spreadsheet ID
    mainEl.querySelectorAll('.copy-sid-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        const inp = $(`sid-${id}`);
        if (inp && inp.value) {
          navigator.clipboard.writeText(inp.value).then(() => {
            toast('Spreadsheet ID copied!', 'success');
          });
        }
      });
    });

    // Toggle Active / Inactive
    mainEl.querySelectorAll('.sm-active-toggle').forEach(chk => {
      chk.addEventListener('change', async () => {
        const id = chk.dataset.id;
        const isActive = chk.checked;
        const target = credentials.find(c => c.id === id);
        const txt = $(`toggle-txt-${id}`);
        const pill = $(`status-pill-${id}`);
        const netIcon = $(`net-icon-${id}`);
        const statusLbl = $(`status-lbl-${id}`);
        const card = $(`card-${id}`);

        if (txt) txt.textContent = isActive ? 'Active' : 'Inactive';
        if (card) card.classList.toggle('is-inactive', !isActive);
        if (!isActive) {
          if (pill) pill.className = 'sm-status-pill inactive';
          if (netIcon) netIcon.className = 'live-network-icon offline';
          if (statusLbl) statusLbl.textContent = 'Inactive';
        }

        try {
          await PUT(`/api/master/sheet-credentials/${id}`, { active: isActive });
          if (target) target.active = isActive;
          const activeCount = credentials.filter(c => c.active !== false).length;
          const metricActive = $('sm-metric-active');
          if (metricActive) metricActive.textContent = activeCount;

          toast(`${target?.title || 'Sheet'} is now ${isActive ? 'Active (shows in Operations)' : 'Inactive (hidden from sidebar)'}`, 'info');
          buildCustomSheetNav();
        } catch (e) {
          chk.checked = !isActive;
          toast('Failed to update status: ' + e.message, 'error');
        }
      });
    });

    // Instant role permission checkbox toggles
    mainEl.querySelectorAll('.perm-chk').forEach(chk => {
      chk.addEventListener('change', async () => {
        const id = chk.dataset.id;
        const visibleTo = Array.from(mainEl.querySelectorAll(`.perm-view-chk[data-id="${id}"]:checked`)).map(el => el.value);
        const editableBy = Array.from(mainEl.querySelectorAll(`.perm-edit-chk[data-id="${id}"]:checked`)).map(el => el.value);

        try {
          await PUT(`/api/master/sheet-credentials/${id}`, { visibleTo, editableBy });
          const target = credentials.find(c => c.id === id);
          if (target) {
            target.visibleTo = visibleTo;
            target.editableBy = editableBy;
          }
          toast(`Updated permissions for "${target?.title || 'Sheet'}": View [${visibleTo.join(', ')}], Edit [${editableBy.join(', ')}]`, 'success', 2500);
          buildCustomSheetNav();
        } catch (e) {
          chk.checked = !chk.checked; // revert
          toast('Failed to update permissions: ' + e.message, 'error');
        }
      });
    });

    // Section Placement Dropdown
    mainEl.querySelectorAll('.sm-sec-select').forEach(sel => {
      sel.addEventListener('change', async () => {
        const id = sel.dataset.id;
        const navSection = sel.value;
        try {
          await PUT(`/api/master/sheet-credentials/${id}`, { navSection });
          const target = credentials.find(c => c.id === id);
          if (target) target.navSection = navSection;
          toast(`Updated sidebar section to "${navSection}"`, 'success');
          buildCustomSheetNav();
        } catch (e) {
          toast('Failed to update section: ' + e.message, 'error');
        }
      });
    });

    // Specific User Assignment Modal
    mainEl.querySelectorAll('.assign-users-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        const target = credentials.find(c => c.id === id);
        if (!target) return;

        const currentAssigned = Array.isArray(target.assignedUsers) ? target.assignedUsers : [];

        openModal(`Assign Team Members to "${target.title || 'Sheet'}"`, `
          <div style="font-size:12.5px;color:var(--text-secondary);margin-bottom:12px">
            Select team members who can work on this sheet under Operations. If no users are checked, all users permitted by role will see it.
          </div>
          <div style="display:grid;gap:8px;max-height:55vh;overflow-y:auto;padding-right:4px">
            ${(S.users || []).map(u => `
              <label style="display:flex;align-items:center;justify-content:space-between;padding:9px 14px;background:var(--bg-surface-2);border:1px solid var(--border);border-radius:8px;cursor:pointer">
                <div style="display:flex;align-items:center;gap:10px">
                  <span class="avatar-sm" style="width:26px;height:26px;border-radius:50%;background:rgba(52,211,153, 0.1);color:var(--text-primary);display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:700">
                    ${(u.name || 'U')[0].toUpperCase()}
                  </span>
                  <div>
                    <div style="font-size:13px;font-weight:600;color:#fff">${esc(u.name)}</div>
                    <div style="font-size:11px;color:var(--text-dim)">${esc(u.role)} · ${esc(u.email || '')}</div>
                  </div>
                </div>
                <input type="checkbox" class="user-assign-target-chk" value="${esc(u.id || u.name)}" ${currentAssigned.includes(u.id) || currentAssigned.includes(u.name) ? 'checked' : ''} style="width:16px;height:16px;accent-color:var(--accent)" />
              </label>
            `).join('')}
          </div>
        `, [
          { label: 'Cancel', cls: 'btn btn-ghost', onClick: closeModal },
          {
            label: 'Save User Assignments',
            cls: 'btn btn-primary',
            onClick: async () => {
              const assignedUsers = Array.from(document.querySelectorAll('.user-assign-target-chk:checked')).map(el => el.value);
              try {
                await PUT(`/api/master/sheet-credentials/${id}`, { assignedUsers });
                target.assignedUsers = assignedUsers;
                const lbl = $(`assigned-lbl-${id}`);
                if (lbl) lbl.textContent = assignedUsers.length ? `${assignedUsers.length} assigned member(s)` : 'All Permitted Users';
                closeModal();
                toast(`Updated user assignments for "${target.title}"!`, 'success');
                buildCustomSheetNav();
              } catch (e) {
                toast('Failed to save user assignments: ' + e.message, 'error');
              }
            }
          }
        ]);
      });
    });

    // Save ID & Settings buttons
    mainEl.querySelectorAll('.save-sheet-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const sidInput = $(`sid-${id}`);
        const tabInput = $(`tab-${id}`);
        const titleInput = $(`title-${id}`);
        const hrowInput = $(`hrow-${id}`);
        const secInput = $(`sec-${id}`);

        const spreadsheetId = (sidInput?.value || '').trim();
        const tabName = (tabInput?.value || '').trim();
        const title = (titleInput?.value || '').trim();
        const headerRow = parseInt(hrowInput?.value) || 1;
        const navSection = secInput?.value || 'Operations';

        if (!spreadsheetId) {
          toast('Spreadsheet ID cannot be empty', 'warning');
          return;
        }

        btn.disabled = true;
        btn.innerHTML = `${getSvg('refresh', 11)} Saving…`;

        const visibleTo = Array.from(mainEl.querySelectorAll(`.perm-view-chk[data-id="${id}"]:checked`)).map(el => el.value);
        const editableBy = Array.from(mainEl.querySelectorAll(`.perm-edit-chk[data-id="${id}"]:checked`)).map(el => el.value);

        const previousSpreadsheetId = credentials.find(c => c.id === id)?.spreadsheetId;

        try {
          await PUT(`/api/master/sheet-credentials/${id}`, {
            spreadsheetId,
            tabName: tabName || 'Sheet1',
            title: title || undefined,
            headerRow,
            navSection,
            visibleTo,
            editableBy,
          });

          const target = credentials.find(c => c.id === id);
          if (target) {
            target.spreadsheetId = spreadsheetId;
            target.tabName = tabName || 'Sheet1';
            if (title) target.title = title;
            target.headerRow = headerRow;
            target.navSection = navSection;
            target.visibleTo = visibleTo;
            target.editableBy = editableBy;
          }

          toast(`Saved settings for "${title || target?.title || 'Sheet'}"!`, 'success');
          buildCustomSheetNav();

          // Auto re-test connection when spreadsheet ID changed so status & data refresh immediately
          if (spreadsheetId && spreadsheetId !== previousSpreadsheetId) {
            const checkBtn = mainEl.querySelector(`.check-sheet-btn[data-id="${id}"]`);
            toast(`Spreadsheet ID changed — verifying new connection…`, 'info');
            await testSingleSheet(id, checkBtn);
          }
        } catch (e) {
          toast('Save failed: ' + e.message, 'error');
        } finally {
          btn.disabled = false;
          btn.innerHTML = `${getSvg('check', 11)} Save Settings`;
        }
      });
    });

    // Check Single Sheet Connection
    mainEl.querySelectorAll('.check-sheet-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        await testSingleSheet(id, btn);
      });
    });

    // Delete custom sheet
    mainEl.querySelectorAll('.del-sheet-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const target = credentials.find(c => c.id === id);
        if (!target) return;
        if (!confirm(`Are you sure you want to remove "${target.title}"?`)) return;
        try {
          await DELETE(`/api/master/sheet-credentials/${id}`);
          credentials = credentials.filter(c => c.id !== id);
          toast(`Removed "${target.title}"`, 'success');
          render();
          buildCustomSheetNav();
        } catch (e) {
          toast(e.message, 'error');
        }
      });
    });

    // Sync from Cloud
    $('sm-cloud-sync-btn')?.addEventListener('click', async () => {
      const btn = $('sm-cloud-sync-btn');
      if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ Syncing…';
      }
      toast('Pulling latest sheet links and mailer configs from Cloud…', 'info');
      try {
        const res = await POST('/api/cloud-sync/pull', {});
        if (res.ok) {
          toast(`✅ Synced with Cloud! Updated ${res.stats?.sheetsUpdated || 0} sheets and mailer settings.`, 'success');
          viewSheetManager();
        } else {
          toast(`Cloud sync: ${res.error || 'Failed'}`, 'error');
        }
      } catch (err) {
        toast(`Sync failed: ${err.message}`, 'error');
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = '☁️ Sync from Cloud';
        }
      }
    });

    // Test All Connections
    $('sm-test-all-btn')?.addEventListener('click', async () => {
      const btn = $('sm-test-all-btn');
      if (btn) {
        btn.disabled = true;
        btn.innerHTML = `${getSvg('refresh', 13)} Testing all…`;
      }
      toast('Testing all Google Sheet connections in parallel…', 'info');
      await Promise.allSettled(credentials.map(c => testSingleSheet(c.id)));
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `${getSvg('network', 13)} Test All Connections`;
      }
      toast('Connection check complete across all sheets!', 'success');
    });

    // Open sheet dashboard
    mainEl.querySelectorAll('.open-sheet-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        navigate('custom-sheet-' + btn.dataset.id);
      });
    });

    // Add New Operations Sheet Modal
    $('sm-add-sheet-btn')?.addEventListener('click', () => openAddSheetModal());
  }

  async function testSingleSheet(id, btnEl = null) {
    const diagMsg = $(`diag-msg-${id}`);
    const diagBox = $(`diag-${id}`);
    const pill = $(`status-pill-${id}`);
    const netIcon = $(`net-icon-${id}`);
    const statusLbl = $(`status-lbl-${id}`);

    if (btnEl) {
      btnEl.disabled = true;
      btnEl.innerHTML = `${getSvg('refresh', 11)} Checking…`;
    }
    if (diagMsg) diagMsg.textContent = 'Connecting to Google Sheets API…';
    if (diagBox) diagBox.className = 'sm-diag-box pending';
    if (pill) pill.className = 'sm-status-pill pending';
    if (netIcon) netIcon.className = 'live-network-icon pending';
    if (statusLbl) statusLbl.textContent = 'Testing…';

    try {
      const res = await POST(`/api/master/sheet-credentials/${id}/test`, {});
      const c = credentials.find(x => x.id === id);
      if (c) {
        c.connectionStatus = res.status;
        c.lastError = res.error || null;
        c.lastChecked = new Date().toISOString();
        if (res.tabs) c.detectedTabs = res.tabs;
      }

      if (res.status === 'ok') {
        if (pill) pill.className = 'sm-status-pill online';
        if (netIcon) netIcon.className = 'live-network-icon online';
        if (statusLbl) statusLbl.textContent = 'Connected';
        if (diagBox) diagBox.className = 'sm-diag-box ok';
        if (diagMsg) {
          diagMsg.textContent = `✓ Reachable! ${res.tabCount ?? (res.tabs || []).length} tab(s) found: (${(res.tabs || []).slice(0, 3).join(', ')}${(res.tabs || []).length > 3 ? '…' : ''}). Row sample: ${res.sampleRowCount ?? res.rowCount ?? 0} rows.`;
        }
        toast(`Connected to "${res.title || 'Sheet'}"!`, 'success');
      } else {
        if (pill) pill.className = 'sm-status-pill error';
        if (netIcon) netIcon.className = 'live-network-icon offline';
        if (statusLbl) statusLbl.textContent = 'Error';
        if (diagBox) diagBox.className = 'sm-diag-box error';
        if (diagMsg) diagMsg.textContent = `⚠ ${res.error || 'Connection failed'}`;
        toast(`Connection failed: ${res.error}`, 'error');
      }

      const reachableCount = credentials.filter(c => c.connectionStatus === 'ok').length;
      const metricReachable = $('sm-metric-reachable');
      if (metricReachable) metricReachable.textContent = reachableCount;
    } catch (e) {
      if (pill) pill.className = 'sm-status-pill error';
      if (netIcon) netIcon.className = 'live-network-icon offline';
      if (statusLbl) statusLbl.textContent = 'Error';
      if (diagBox) diagBox.className = 'sm-diag-box error';
      if (diagMsg) diagMsg.textContent = `⚠ ${e.message}`;
      toast(`Connection error: ${e.message}`, 'error');
    } finally {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.innerHTML = `${getSvg('network', 12)} Check Status`;
      }
    }
  }

  function openAddSheetModal() {
    openModal('Connect New Operations Google Sheet', `
      <div style="display:flex;flex-direction:column;gap:14px">
        <div class="form-group">
          <label class="form-label">Operations Sheet Title *</label>
          <input class="form-input" id="sm-modal-title" placeholder="e.g. Client Distribution or Maintenance Operations" />
        </div>
        <div class="form-group">
          <label class="form-label">Google Spreadsheet ID *</label>
          <input class="form-input font-mono" id="sm-modal-sid" placeholder="e.g. 1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms" />
          <div style="font-size:11.5px;color:var(--text-muted);margin-top:4px">
            Found in your Google Sheet URL between <code>/d/</code> and <code>/edit</code>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px">
          <div class="form-group">
            <label class="form-label">Default Tab Name</label>
            <input class="form-input" id="sm-modal-tab" value="Sheet1" placeholder="e.g. Sheet1" />
          </div>
          <div class="form-group">
            <label class="form-label">Header Row</label>
            <input class="form-input" id="sm-modal-hrow" type="number" value="1" min="1" max="20" />
          </div>
          <div class="form-group">
            <label class="form-label">Sidebar Section</label>
            <select class="form-select" id="sm-modal-nav-section">
              <option value="Operations" selected>Operations (Recommended)</option>
              <option value="Workspace">Workspace</option>
              <option value="Administration">Administration</option>
            </select>
          </div>
        </div>

        <!-- Role Permissions -->
        <div style="padding:10px 12px;background:rgba(255,255,255,0.02);border:1px solid var(--border-color);border-radius:8px">
          <div style="font-size:11px;font-weight:700;color:var(--text-muted);text-transform:uppercase;margin-bottom:8px">Role-Based Permissions</div>
          <div style="display:flex;flex-direction:column;gap:6px;font-size:12px">
            <div style="display:flex;align-items:center;justify-content:space-between">
              <span>Can View (Shows in Menu):</span>
              <div style="display:flex;gap:8px">
                <label style="display:flex;align-items:center;gap:3px;cursor:pointer"><input type="checkbox" id="m-v-super" checked disabled /> superadmin</label>
                <label style="display:flex;align-items:center;gap:3px;cursor:pointer"><input type="checkbox" id="m-v-admin" checked /> admin</label>
                <label style="display:flex;align-items:center;gap:3px;cursor:pointer"><input type="checkbox" id="m-v-user" checked /> user</label>
              </div>
            </div>
            <div style="display:flex;align-items:center;justify-content:space-between">
              <span>Can Edit &amp; Update Live:</span>
              <div style="display:flex;gap:8px">
                <label style="display:flex;align-items:center;gap:3px;cursor:pointer"><input type="checkbox" id="m-e-super" checked disabled /> superadmin</label>
                <label style="display:flex;align-items:center;gap:3px;cursor:pointer"><input type="checkbox" id="m-e-admin" checked /> admin</label>
                <label style="display:flex;align-items:center;gap:3px;cursor:pointer"><input type="checkbox" id="m-e-user" /> user</label>
              </div>
            </div>
          </div>
        </div>

        <!-- Team Member User Assignment -->
        <div class="form-group">
          <label class="form-label">Assign Team Members (Optional)</label>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:8px 12px;background:var(--bg-surface-2);border:1px solid var(--border);border-radius:6px;max-height:120px;overflow-y:auto">
            ${(S.users || []).map(u => `
              <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer">
                <input type="checkbox" class="modal-assigned-user-chk" value="${esc(u.id || u.name)}" />
                <span>${esc(u.name)} (${u.role})</span>
              </label>
            `).join('')}
          </div>
          <div style="font-size:11px;color:var(--text-muted);margin-top:4px">
            Leave unchecked to allow all users with view permissions to access this sheet.
          </div>
        </div>

        <div class="form-group">
          <label class="form-label">Description / Purpose</label>
          <input class="form-input" id="sm-modal-desc" placeholder="Brief note explaining what this sheet tracks" />
        </div>
        ${serviceAccountEmail ? `
          <div style="padding:10px 14px;background:rgba(52,211,153, 0.04);border:1px solid rgba(52,211,153, 0.11);border-radius:8px;font-size:12px;color:var(--text-secondary)">
            ${getSvg('shield', 12)} Remember to grant Viewer or Editor access to:<br/>
            <code style="font-size:11px;background:rgba(0,0,0,.25);padding:2px 6px;border-radius:4px;display:inline-block;margin-top:4px">${esc(serviceAccountEmail)}</code>
          </div>
        ` : ''}
      </div>
    `, [
      { label: 'Cancel', cls: 'btn btn-ghost', onClick: closeModal },
      {
        label: 'Add to Operations & Test',
        cls: 'btn btn-primary',
        id: 'sm-modal-submit-btn',
        onClick: async () => {
          const title = ($('sm-modal-title')?.value || '').trim();
          const spreadsheetId = ($('sm-modal-sid')?.value || '').trim();
          const tabName = ($('sm-modal-tab')?.value || '').trim() || 'Sheet1';
          const headerRow = parseInt($('sm-modal-hrow')?.value) || 1;
          const navSection = $('sm-modal-nav-section')?.value || 'Operations';
          const description = ($('sm-modal-desc')?.value || '').trim();

          const visibleTo = ['superadmin'];
          if ($('m-v-admin')?.checked) visibleTo.push('admin');
          if ($('m-v-user')?.checked) visibleTo.push('user');

          const editableBy = ['superadmin'];
          if ($('m-e-admin')?.checked) editableBy.push('admin');
          if ($('m-e-user')?.checked) editableBy.push('user');

          const assignedUsers = Array.from(document.querySelectorAll('.modal-assigned-user-chk:checked')).map(el => el.value);

          if (!title || !spreadsheetId) {
            return toast('Please enter both Title and Spreadsheet ID', 'warning');
          }

          const btn = $('sm-modal-submit-btn');
          if (btn) {
            btn.disabled = true;
            btn.textContent = 'Saving & Verifying…';
          }

          try {
            const res = await POST('/api/master/sheet-credentials', {
              title,
              spreadsheetId,
              tabName,
              headerRow,
              category: navSection,
              navSection,
              description,
              visibleTo,
              editableBy,
              assignedUsers,
              active: true,
              showInNav: true,
            });
            if (res.credential) {
              credentials.push(res.credential);
              closeModal();
              render();
              buildCustomSheetNav();
              toast(`Added "${title}" directly to ${navSection}! Testing connection…`, 'success');
              testSingleSheet(res.credential.id);
            }
          } catch (e) {
            toast('Failed to add sheet: ' + e.message, 'error');
            if (btn) {
              btn.disabled = false;
              btn.textContent = 'Add to Operations & Test';
            }
          }
        }
      }
    ]);
  }

  render();
}


// ─── Smart Sheet Workspace Dashboard (Live 2-Way Sync & Role-Based Access) ───
// ─── Smart Sheet Workspace Dashboard (Live 2-Way Sync & Role-Based Access) ───
// ─── Smart Sheet Workspace Dashboard (Live 2-Way Sync & Role-Based Access) ───
async function viewCustomSheet(sheetId) {
  setPage('Loading Smart Sheet…', '');

  let currentSearch = '';
  let currentPage = 1;
  let sortKey = '';
  let sortDir = 1;
  let selectedTab = '';
  let activeStatusFilter = '';
  let activeAssigneeFilter = '';
  let viewMode = 'cards';
  try { viewMode = localStorage.getItem('officeos_sheet_view_mode') || 'cards'; } catch { }
  let hideCompletedMonths = true;
  try { hideCompletedMonths = localStorage.getItem('officeos_sheet_hide_completed') !== '0'; } catch { }

  function setHideCompletedMonths(next) {
    hideCompletedMonths = !!next;
    try { localStorage.setItem('officeos_sheet_hide_completed', hideCompletedMonths ? '1' : '0'); } catch { }
    loadAndRender();
  }

  async function loadAndRender({ refresh = false } = {}) {
    mainEl.innerHTML = '<div class="empty-state"><div class="loading-spinner"></div><p>Connecting to Google Sheets…</p></div>';
    const params = new URLSearchParams({ page: currentPage, limit: 120, search: currentSearch, role: S.role });
    if (selectedTab) params.set('tab', selectedTab);
    // A manual Refresh must reach Google, not the 5-minute server cache, or a
    // tab/row just added in the sheet stays invisible.
    if (refresh) params.set('refresh', '1');

    let data;
    try {
      data = await GET(`/api/master/sheet-credentials/${sheetId}/data?${params}`);
    } catch (e) {
      mainEl.innerHTML = `
        <div class="empty-state" style="padding:60px">
          ${getSvg('database', 36)}
          <h3 style="margin:16px 0 8px;font-size:16px">Unable to load sheet</h3>
          <p style="color:var(--text-muted)">${esc(e.message)}</p>
          <div style="margin-top:16px;display:flex;gap:8px;justify-content:center">
            <button class="btn btn-primary btn-sm" id="cs-retry-load-btn">Retry Connection</button>
            ${S.role === 'superadmin' ? '<button class="btn btn-secondary btn-sm" onclick="navigate(\'sheet-manager\')">Sheet Manager</button>' : ''}
          </div>
        </div>`;
      $('cs-retry-load-btn')?.addEventListener('click', () => loadAndRender());
      return;
    }

    const {
      rows = [], total = 0, headers = [], pages = 1, canEdit = false, title = '', tabName = '', tabs = [], spreadsheetId = '',
      userSync = null,
      statusColKeys = [], assigneeColKeys = [], urlColKeys = [], titleColKeys = [],
      primaryStatusKey = null, primaryAssigneeKey = null, primaryUrlKey = null, primaryTitleKey = null,
      monthColKeys = [], completedMonthKeys = [], emptyMonthKeys = [], latestMonthKey = null,
      statusSummary = {}, assigneeSummary = {}, allStatuses = [], metrics = {}
    } = data;

    if (!selectedTab) selectedTab = tabName;
    const activeTab = selectedTab || tabName;
    setPage(title || 'Smart Sheet', `Live Google Sheet · ${activeTab} (${total.toLocaleString()} rows)`);

    // The server reconciles the Daily Review sheet's tab names into users as
    // part of this fetch. Surface what changed and drop the 5-minute user list
    // from the client cache so the switcher and pickers see the new teammates
    // on this very render instead of minutes later.
    if (userSync && userSync.ok && ((userSync.created || []).length || (userSync.aliased || []).length)) {
      invalidateCache('/api/master/users');
      GET('/api/master/users').then(u => { if (u && u.users) S.users = u.users; }).catch(() => { });
      const bits = [];
      if ((userSync.created || []).length) bits.push(`added ${userSync.created.map(c => c.name).join(', ')}`);
      if ((userSync.aliased || []).length) bits.push(`linked ${userSync.aliased.map(a => `${a.from} → ${a.to}`).join(', ')}`);
      toast(`Users synced from sheet — ${bits.join('; ')}`, 'success', 6000);
    } else if (userSync && userSync.ok === false && userSync.error) {
      console.warn('[userSync] sheet tab sync failed:', userSync.error);
    }

    // Client-side filtering by Status or Assignee
    let filtered = [...rows];
    if (activeStatusFilter && primaryStatusKey) {
      filtered = filtered.filter(r => String(r[primaryStatusKey] || '').toLowerCase() === activeStatusFilter.toLowerCase());
    }
    if (activeAssigneeFilter && primaryAssigneeKey) {
      filtered = filtered.filter(r => String(r[primaryAssigneeKey] || '').toLowerCase() === activeAssigneeFilter.toLowerCase());
    }

    // Client-side sorting
    if (sortKey) {
      filtered.sort((a, b) => {
        const av = String(a[sortKey] || ''), bv = String(b[sortKey] || '');
        const an = parseFloat(av), bn = parseFloat(bv);
        return (!isNaN(an) && !isNaN(bn) ? (an - bn) : av.localeCompare(bv)) * sortDir;
      });
    }

    // Month focus view: show ONLY the running month column. The running month is
    // the newest month column (the app's active month, e.g. "October 26"), and
    // every other month column — finished, N/A, report-link, or even one holding
    // a stray leftover "In Progress" — is collapsed so the running month is the
    // only month on screen. Detection is tolerant of header typos (the RM tab has
    // an "octobor" column). This is display only; the toggle / "Show all"
    // restores every column and the table still scrolls.
    const isMonthLikeLabel = (label) => {
      const word = String(label || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
      if (!word || word.includes(' ')) return false;
      const abbr = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
      const full = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
      if (abbr.includes(word) || full.includes(word)) return true;
      const lev = (a, b) => {
        const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
        for (let j = 0; j <= b.length; j++) dp[0][j] = j;
        for (let i = 1; i <= a.length; i++) {
          for (let j = 1; j <= b.length; j++) {
            dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
          }
        }
        return dp[a.length][b.length];
      };
      return [...full, ...abbr].some(m => lev(word, m) <= 1);
    };
    const monthKeySet = new Set(monthColKeys);
    const focusKeepKey = latestMonthKey || (monthColKeys.length ? monthColKeys[monthColKeys.length - 1] : null);
    const isMonthLikeHeader = (h) => monthKeySet.has(h.key) || isMonthLikeLabel(h.label);
    const hiddenMonthKeys = new Set();
    if (hideCompletedMonths && focusKeepKey) {
      for (const h of headers) {
        if (h.key === focusKeepKey) continue;
        if (isMonthLikeHeader(h)) hiddenMonthKeys.add(h.key);
      }
    }
    const visibleHeaders = headers.filter(h => !hiddenMonthKeys.has(h.key));
    const hiddenMonthCount = headers.length - visibleHeaders.length;
    const latestMonthLabel = (headers.find(h => h.key === focusKeepKey) || {}).label || '';
    const hasMonthFocus = !!focusKeepKey && headers.some(h => h.key !== focusKeepKey && isMonthLikeHeader(h));

    const totalCount = metrics.total || total || 0;
    const completedCount = metrics.completed || 0;
    const inProgressCount = metrics.inProgress || 0;
    const pendingCount = metrics.pending || 0;
    const completionPct = metrics.completionPct || 0;

    // Tabs dropdown HTML
    const tabsDropdownHtml = (tabs && tabs.length > 1) ? `
      <div style="display:inline-flex;align-items:center;gap:6px;padding:2px 8px;background:rgba(255,255,255,0.03);border:1px solid var(--border-color);border-radius:6px">
        <span style="font-size:11px;color:var(--text-secondary);font-weight:600">Tab:</span>
        <select id="cs-tab-select" class="cs-tab-select">
          ${tabs.map(t => `<option value="${esc(t)}" ${t === activeTab ? 'selected' : ''}>${esc(t)}</option>`).join('')}
        </select>
      </div>` : '';

    // Status KPI entries
    const statusEntries = Object.entries(statusSummary);

    // Assignee entries for quick-filter
    const assigneeEntries = Object.entries(assigneeSummary);

    mainEl.innerHTML = `
      <div class="page-content" style="max-width:100%">
        <!-- Hero Progress Card -->
        <div class="cs-hero-card">
          <div class="cs-hero-top">
            <div class="cs-hero-title-wrap">
              <span class="cs-hero-title">
                ${getSvg('database', 20)} ${esc(title || activeTab)}
              </span>
              ${tabsDropdownHtml}
              <span class="sm-status-pill online" style="font-size:11px">
                <span class="live-network-icon online">${getSvg('network', 10)}</span>
                Live 2-Way Sync
              </span>
              <span class="badge ${canEdit ? 'badge-success' : 'badge-dim'}" style="font-size:11px;display:inline-flex;align-items:center;gap:4px">
                ${canEdit ? getSvg('check', 10) + ' Full Edit Access' : getSvg('shield', 10) + ' View Only'}
              </span>
            </div>

            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              ${canEdit ? `
                <button id="cs-add-row-btn" class="btn btn-primary btn-sm" style="display:inline-flex;align-items:center;gap:5px">
                  ${getSvg('plus', 12)} Add Row
                </button>
                <button id="cs-add-col-btn" class="btn btn-secondary btn-sm" style="display:inline-flex;align-items:center;gap:5px">
                  ${getSvg('plus', 12)} Add Column
                </button>
              ` : ''}
              <button id="cs-refresh-btn" class="btn btn-ghost btn-sm" title="Refresh data from Google Sheets" style="display:inline-flex;align-items:center;gap:5px">
                ${getSvg('refresh', 12)} Refresh
              </button>
              <button id="cs-export-btn" class="btn btn-ghost btn-sm" title="Export to CSV" style="display:inline-flex;align-items:center;gap:5px">
                ${getSvg('download', 12)} Export CSV
              </button>
              <a href="https://docs.google.com/spreadsheets/d/${esc(spreadsheetId)}/edit" target="_blank" rel="noreferrer" class="btn btn-ghost btn-sm" title="Open in Google Sheets" style="display:inline-flex;align-items:center;gap:5px">
                ${getSvg('external', 12)} Google Sheets
              </a>
              ${(sheetId === 'daily-review' && S.role === 'superadmin') ? `
                <button id="cs-sync-users-btn" class="btn btn-ghost btn-sm" title="Create or link dashboard users from this sheet's tab names" style="display:inline-flex;align-items:center;gap:5px">
                  ${getSvg('all-users', 12)} Sync users
                </button>
              ` : ''}
              ${S.role === 'superadmin' ? `
                <button class="btn btn-ghost btn-sm" onclick="navigate('sheet-manager')" title="Manage sheet settings" style="display:inline-flex;align-items:center;gap:5px">
                  ${getSvg('settings', 12)} Manage
                </button>
              ` : ''}
            </div>
          </div>

          <!-- Progress Hero -->
          <div class="cs-progress-row">
            <div class="cs-progress-badge">
              <span class="cs-progress-number">${completionPct}%</span>
              <span class="cs-progress-label">Completed</span>
            </div>
            <div class="cs-bar-wrap">
              <div class="cs-bar-fill" style="width:${completionPct}%"></div>
            </div>
            <div class="cs-progress-details">
              ${completedCount} of ${totalCount} items completed · ${inProgressCount} in progress · ${pendingCount} pending
            </div>
          </div>
        </div>

        <!-- Dynamic KPI Stat Cards (Clickable Filters) -->
        <div class="cs-kpi-grid">
          <div class="cs-kpi-card theme-total ${!activeStatusFilter ? 'active' : ''}" data-filter="" title="Click to show all records">
            <div class="cs-kpi-top">
              <span class="cs-kpi-label">Total Records</span>
              ${getSvg('database', 12)}
            </div>
            <div class="cs-kpi-val">${totalCount.toLocaleString()}</div>
            <div class="cs-kpi-sub">${headers.length} columns detected</div>
          </div>

          ${completedCount > 0 || primaryStatusKey ? `
            <div class="cs-kpi-card theme-completed ${activeStatusFilter.toLowerCase() === 'completed' || activeStatusFilter.toLowerCase() === 'done' || activeStatusFilter.toLowerCase() === 'active' ? 'active' : ''}" data-filter="${completedCount > 0 ? (statusEntries.find(([k]) => /completed|done|active|live/i.test(k))?.[0] || 'Completed') : 'Completed'}" title="Click to filter completed">
              <div class="cs-kpi-top">
                <span class="cs-kpi-label">Completed</span>
                ${getSvg('check', 12)}
              </div>
              <div class="cs-kpi-val">${completedCount}</div>
              <div class="cs-kpi-sub">${completionPct}% completion rate</div>
            </div>
          ` : ''}

          ${inProgressCount > 0 || primaryStatusKey ? `
            <div class="cs-kpi-card theme-progress ${activeStatusFilter.toLowerCase().includes('progress') || activeStatusFilter.toLowerCase().includes('review') ? 'active' : ''}" data-filter="${statusEntries.find(([k]) => /progress|review|doing|wip/i.test(k))?.[0] || 'In Progress'}" title="Click to filter in-progress">
              <div class="cs-kpi-top">
                <span class="cs-kpi-label">In Progress</span>
                ${getSvg('zap', 12)}
              </div>
              <div class="cs-kpi-val">${inProgressCount}</div>
              <div class="cs-kpi-sub">Active workflow items</div>
            </div>
          ` : ''}

          ${pendingCount > 0 || primaryStatusKey ? `
            <div class="cs-kpi-card theme-pending ${activeStatusFilter.toLowerCase().includes('pending') || activeStatusFilter.toLowerCase().includes('todo') ? 'active' : ''}" data-filter="${statusEntries.find(([k]) => /pending|todo|backlog|open/i.test(k))?.[0] || 'Pending'}" title="Click to filter pending">
              <div class="cs-kpi-top">
                <span class="cs-kpi-label">Pending / To Do</span>
                ${getSvg('bell', 12)}
              </div>
              <div class="cs-kpi-val">${pendingCount}</div>
              <div class="cs-kpi-sub">Awaiting action</div>
            </div>
          ` : ''}

          ${statusEntries.filter(([st]) => !/^(completed|done|finished|active|live|in[ _-]progress|progress|review|pending|todo|open)$/i.test(st)).slice(0, 3).map(([st, cnt]) => `
            <div class="cs-kpi-card ${activeStatusFilter === st ? 'active' : ''}" data-filter="${esc(st)}" title="Click to filter by ${esc(st)}">
              <div class="cs-kpi-top">
                <span class="cs-kpi-label">${esc(st)}</span>
                ${getSvg('table', 12)}
              </div>
              <div class="cs-kpi-val">${cnt}</div>
              <div class="cs-kpi-sub">Custom Status</div>
            </div>
          `).join('')}
        </div>

        <!-- Toolbar: Search, View Switcher & Quick Filters -->
        <div class="card" style="margin-bottom:20px">
          <div class="toolbar" style="padding:14px 18px;gap:12px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap">
            <div style="display:flex;align-items:center;gap:12px;flex:1;max-width:540px;flex-wrap:wrap">
              <div class="search-wrap" style="flex:1;min-width:220px">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
                <input id="cs-search" class="search-input" placeholder="Search across all records…" value="${esc(currentSearch)}">
              </div>

              <!-- View Mode Switcher -->
              <div class="cs-view-mode-group">
                <button class="cs-view-btn ${viewMode === 'cards' ? 'active' : ''}" id="cs-view-cards-btn" title="Visual Cards View">
                  ${getSvg('columns', 13)} Cards
                </button>
                <button class="cs-view-btn ${viewMode === 'table' ? 'active' : ''}" id="cs-view-table-btn" title="Spreadsheet Table View">
                  ${getSvg('table', 13)} Table
                </button>
              </div>
            </div>

            <div style="display:flex;align-items:center;gap:10px;font-size:12px;color:var(--text-muted);flex-wrap:wrap">
              ${hasMonthFocus ? `
                <label class="cs-focus-toggle" title="Show only the running month (${esc(latestMonthLabel || 'current')}) and collapse every other month column. Turn this off or press “Show all” to see all months again.">
                  <input type="checkbox" id="cs-hide-completed" ${hideCompletedMonths ? 'checked' : ''}>
                  <span class="cs-focus-track" aria-hidden="true"><span class="cs-focus-thumb"></span></span>
                  <span>Only ${esc(latestMonthLabel || 'running month')}</span>
                  ${hideCompletedMonths && hiddenMonthCount ? `<span class="cs-focus-count">${hiddenMonthCount}</span>` : ''}
                </label>
              ` : ''}
              ${(activeStatusFilter || activeAssigneeFilter) ? `
                <div style="display:flex;align-items:center;gap:6px">
                  <span class="badge badge-accent" style="font-size:11px">
                    Filter: ${esc(activeStatusFilter || activeAssigneeFilter)}
                  </span>
                  <button class="btn btn-ghost btn-sm" id="cs-clear-filter-btn" style="padding:2px 6px;font-size:11px">✕ Clear</button>
                </div>
              ` : ''}
              <span>Showing <strong>${filtered.length}</strong> of ${total.toLocaleString()} rows</span>
            </div>
          </div>

          <!-- Assignee Filter Pills (if team column detected) -->
          ${assigneeEntries.length > 1 ? `
            <div style="padding:0 18px 12px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;border-top:1px solid rgba(255,255,255,0.03);padding-top:10px">
              <span style="font-size:11px;font-weight:700;color:var(--text-muted);text-transform:uppercase">Assignee:</span>
              <button class="badge ${!activeAssigneeFilter ? 'badge-accent' : 'badge-dim'} cs-assignee-pill" data-assignee="" style="cursor:pointer;border:none">
                All (${totalCount})
              </button>
              ${assigneeEntries.slice(0, 10).map(([person, cnt]) => `
                <button class="badge ${activeAssigneeFilter === person ? 'badge-accent' : 'badge-dim'} cs-assignee-pill" data-assignee="${esc(person)}" style="cursor:pointer;border:none">
                  ${esc(person)} (${cnt})
                </button>
              `).join('')}
            </div>
          ` : ''}

          <!-- Main Content Area: Cards View or Table View -->
          ${viewMode === 'cards' ? `
            <!-- CARDS GRID VIEW -->
            <div style="padding:0 18px 18px">
              ${filtered.length === 0 ? `
                <div class="empty-state" style="padding:40px">
                  <p>No matching records found${currentSearch ? ' for "' + esc(currentSearch) + '"' : ''}</p>
                  ${(activeStatusFilter || activeAssigneeFilter) ? '<button class="btn btn-secondary btn-sm" id="cs-reset-filters-btn" style="margin-top:8px">Reset Filters</button>' : ''}
                </div>
              ` : `
                <div class="cs-cards-grid">
                  ${filtered.map(r => {
      const titleVal = primaryTitleKey ? String(r[primaryTitleKey] || '').trim() : '';
      const displayTitle = titleVal || Object.values(r).find(v => typeof v === 'string' && v.trim() && !v.startsWith('http')) || `Row #${r._rowNumber}`;
      const rawUrlVal = primaryUrlKey ? String(r[primaryUrlKey] || '').trim() : Object.values(r).find(v => String(v).startsWith('http'));
      const urlVal = normalizeWebsiteUrl(rawUrlVal);
      const statusVal = primaryStatusKey ? String(r[primaryStatusKey] || '').trim() : '';
      const statusColObj = headers.find(h => h.key === primaryStatusKey);

      const metaHeaders = headers.filter(h => {
        const value = String(r[h.key] || '').trim();
        if (!value || h.key === primaryTitleKey || h.key === primaryUrlKey || h.key === primaryStatusKey) return false;
        if (hiddenMonthKeys.has(h.key)) return false;
        return true;
      });

      const stLower = statusVal.toLowerCase();
      const statusClass = (stLower.includes('completed') || stLower.includes('done') || stLower.includes('active'))
        ? 'status-completed'
        : ((stLower.includes('progress') || stLower.includes('review')) ? 'status-progress' : (statusVal ? 'status-pending' : ''));

      return `
                      <div class="cs-item-card ${statusClass}">
                        <div class="cs-item-card-top">
                          <span class="cs-item-row-num">#${r._rowNumber}</span>

                          ${primaryStatusKey ? (canEdit ? `
                            <select class="cs-card-status-select" data-row="${r._rowNumber}" data-col="${statusColObj?.index ?? 0}">
                              ${allStatuses.map(s => `
                                <option value="${esc(s)}" ${s.toLowerCase() === statusVal.toLowerCase() ? 'selected' : ''}>${esc(s)}</option>
                              `).join('')}
                            </select>
                          ` : `
                            <span class="badge ${statusClass === 'status-completed' ? 'badge-success' : (statusClass === 'status-progress' ? 'badge-info' : 'badge-warning')}">
                              ${esc(statusVal || 'Unset')}
                            </span>
                          `) : ''}
                        </div>

                        <div>
                          <div class="cs-item-card-title">${esc(displayTitle)}</div>
                          ${urlVal ? `
                            <div class="cs-url-row" style="margin-top:5px">
                              <a href="${esc(urlVal)}" target="_blank" rel="noopener noreferrer" class="cs-item-card-url" title="${esc(urlVal)}">
                                ${getSvg('external', 11)} ${esc(shortUrl(urlVal, 38))}
                              </a>
                              <button type="button" class="btn-copy-url cs-card-copy" data-url="${esc(urlVal)}" title="Copy website URL" aria-label="Copy website URL">
                                ${getSvg('copy', 11)}
                              </button>
                            </div>
                          ` : ''}
                        </div>

                        <!-- Metadata tags -->
                        <div class="cs-item-card-meta">
                          ${metaHeaders.slice(0, 4).map(h => `
                            <span class="cs-meta-tag" title="${esc(h.label)}: ${esc(r[h.key])}">
                              <strong>${esc(h.label)}:</strong> ${esc(shortUrl(String(r[h.key]), 24))}
                            </span>
                          `).join('')}
                        </div>

                        ${canEdit ? `
                          <div style="display:flex;justify-content:flex-end;border-top:1px solid rgba(255,255,255,0.04);padding-top:8px">
                            <button class="btn btn-ghost btn-sm cs-edit-row-btn" data-row="${r._rowNumber}" style="font-size:11px;padding:3px 8px;display:inline-flex;align-items:center;gap:4px">
                              ${getSvg('edit', 11)} Edit Details
                            </button>
                          </div>
                        ` : ''}
                      </div>
                    `;
    }).join('')}
                </div>
              `}
            </div>
          ` : `
            <!-- DATA TABLE VIEW -->
            <div class="cs-table-scroll-hint">
              <span>${getSvg('sort', 10)} ${hideCompletedMonths && hiddenMonthCount ? `${visibleHeaders.length} columns shown · only ${esc(latestMonthLabel || 'the running month')} kept (${hiddenMonthCount} other months hidden)` : `All ${headers.length} columns shown`} — swipe or scroll right to see more</span>
              ${hideCompletedMonths && hiddenMonthCount ? `<button type="button" class="cs-show-all-btn" id="cs-show-all-months">Show all</button>` : ''}
            </div>
            <div class="table-scroll-wrapper cs-table-scroll" style="overflow-x:auto" tabindex="0" role="region" aria-label="Sheet data table. Scroll horizontally to see more columns.">
              <table class="linear-table" style="min-width:${Math.max(750, visibleHeaders.length * 135 + 50)}px">
                <thead>
                  <tr>
                    <th style="width:50px;text-align:center">#</th>
                    ${visibleHeaders.map(h => `
                      <th class="cs-sort-th" data-key="${h.key}" style="cursor:pointer;white-space:nowrap;user-select:none">
                        <div style="display:flex;align-items:center;gap:5px">
                          ${esc(h.label)}
                          ${sortKey === h.key ? getSvg('sort', 10) : `<span style="opacity:0.25">${getSvg('sort', 10)}</span>`}
                        </div>
                      </th>`).join('')}
                  </tr>
                </thead>
                <tbody>
                  ${filtered.length === 0 ? `
                    <tr><td colspan="${visibleHeaders.length + 1}" class="empty-state" style="text-align:center;padding:40px">No matching records found${currentSearch ? ' for "' + esc(currentSearch) + '"' : ''}</td></tr>
                  ` : filtered.map(r => `
                    <tr data-row="${r._rowNumber}">
                      <td style="font-size:11px;color:var(--text-dim);text-align:center">${r._rowNumber}</td>
                      ${visibleHeaders.map(h => {
      const val = r[h.key];
      const isStatusCol = (statusColKeys || []).includes(h.key);
      const isMonthCol = monthKeySet.has(h.key);
      const isUrlCol = (urlColKeys || []).includes(h.key);
      const linkUrl = isUrlCol ? normalizeWebsiteUrl(val) : (/^https?:\/\//i.test(String(val).trim()) ? String(val).trim() : '');
      const canCopyUrl = h.key === primaryUrlKey || /website|site url|domain/i.test(String(h.label || ''));
      const hideFinishedCell = hideCompletedMonths && isMonthCol && h.key !== latestMonthKey && isCompletedSheetValue(val);
      const stStr = String(val).toLowerCase();
      return `
                          <td class="cs-cell ${canEdit ? 'cs-editable-cell' : ''}" data-row="${r._rowNumber}" data-col="${h.index}" data-key="${h.key}" style="max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(val || '')} ${canEdit ? '(Double-click to edit)' : ''}">
                            ${hideFinishedCell ? `
                              <span class="cs-completed-mark" title="Finished value hidden — turn off the month focus to show it" aria-label="Completed value hidden">${getSvg('check', 11)}</span>
                            ` : isStatusCol ? `
                              <span class="badge ${stStr.includes('active') || stStr.includes('done') || stStr.includes('completed') ? 'badge-success' : (stStr.includes('progress') || stStr.includes('review') ? 'badge-info' : 'badge-dim')}" style="cursor:${canEdit ? 'pointer' : 'default'}">
                                ${esc(val || '—')}
                              </span>
                            ` : (linkUrl ? `
                              <span class="cs-sheet-url-wrap">
                                <a href="${esc(linkUrl)}" target="_blank" rel="noopener noreferrer" class="cs-sheet-link" title="${esc(linkUrl)}">
                                  ${esc(shortUrl(linkUrl, 36))} ${getSvg('external', 10)}
                                </a>
                                ${canCopyUrl ? `<button type="button" class="btn-copy-url" data-url="${esc(linkUrl)}" title="Copy website URL" aria-label="Copy website URL">${getSvg('copy', 11)}</button>` : ''}
                              </span>
                            ` : (val ? esc(val) : '<span class="dim-dash">—</span>'))}
                          </td>`;
    }).join('')}
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          `}

          ${pages > 1 ? `
            <div style="display:flex;align-items:center;justify-content:space-between;padding:12px 18px;border-top:1px solid var(--border-color)">
              <button class="btn btn-ghost btn-sm" id="cs-prev-btn" ${currentPage <= 1 ? 'disabled' : ''}>← Previous</button>
              <span style="font-size:12px;color:var(--text-muted)">Page ${currentPage} of ${pages} (${total.toLocaleString()} total rows)</span>
              <button class="btn btn-ghost btn-sm" id="cs-next-btn" ${currentPage >= pages ? 'disabled' : ''}>Next →</button>
            </div>
          ` : ''}
        </div>
      </div>`;

    // ── EVENT LISTENERS ──

    // View Mode Toggle
    $('cs-view-cards-btn')?.addEventListener('click', () => {
      viewMode = 'cards';
      try { localStorage.setItem('officeos_sheet_view_mode', 'cards'); } catch { }
      loadAndRender();
    });

    $('cs-view-table-btn')?.addEventListener('click', () => {
      viewMode = 'table';
      try { localStorage.setItem('officeos_sheet_view_mode', 'table'); } catch { }
      loadAndRender();
    });

    // Completed-month focus toggle. This only changes what is displayed; the
    // sheet, its values and the export data are untouched.
    $('cs-hide-completed')?.addEventListener('change', e => {
      setHideCompletedMonths(e.target.checked);
    });
    $('cs-show-all-months')?.addEventListener('click', () => {
      setHideCompletedMonths(false);
    });

    // KPI Card Click Filter
    mainEl.querySelectorAll('.cs-kpi-card').forEach(card => {
      card.addEventListener('click', () => {
        const filterVal = card.dataset.filter || '';
        if (activeStatusFilter === filterVal) activeStatusFilter = '';
        else activeStatusFilter = filterVal;
        loadAndRender();
      });
    });

    // Assignee Pill Click Filter
    mainEl.querySelectorAll('.cs-assignee-pill').forEach(pill => {
      pill.addEventListener('click', () => {
        const person = pill.dataset.assignee || '';
        activeAssigneeFilter = (activeAssigneeFilter === person) ? '' : person;
        loadAndRender();
      });
    });

    // Clear Filter
    $('cs-clear-filter-btn')?.addEventListener('click', () => {
      activeStatusFilter = '';
      activeAssigneeFilter = '';
      loadAndRender();
    });
    $('cs-reset-filters-btn')?.addEventListener('click', () => {
      activeStatusFilter = '';
      activeAssigneeFilter = '';
      loadAndRender();
    });

    // Worksheet tab switcher
    $('cs-tab-select')?.addEventListener('change', e => {
      selectedTab = e.target.value;
      currentPage = 1;
      activeStatusFilter = '';
      activeAssigneeFilter = '';
      loadAndRender();
    });

    // Search input
    $('cs-search')?.addEventListener('input', e => {
      currentSearch = e.target.value;
      currentPage = 1;
      loadAndRender();
    });

    // Refresh button
    $('cs-refresh-btn')?.addEventListener('click', () => {
      loadAndRender({ refresh: true });
      toast('Refreshed from Google Sheets (data + tab list)', 'info');
    });

    // Sync users from this sheet's tab names (Daily Review only)
    $('cs-sync-users-btn')?.addEventListener('click', async () => {
      try {
        const r = await POST('/api/master/users/sync-from-sheet', {});
        invalidateCache('/api/master/users');
        const u = await GET('/api/master/users').catch(() => null);
        if (u && u.users) S.users = u.users;
        const bits = [];
        if ((r.created || []).length) bits.push(`added ${r.created.map(c => c.name).join(', ')}`);
        if ((r.aliased || []).length) bits.push(`linked ${r.aliased.map(a => `${a.from} → ${a.to}`).join(', ')}`);
        toast(bits.length ? `Users synced from sheet — ${bits.join('; ')}` : 'Users already in sync with the sheet', bits.length ? 'success' : 'info', 6000);
        loadAndRender();
      } catch (e) {
        toast(`User sync failed: ${e.message}`, 'error', 6000);
      }
    });

    // Sort column headers
    mainEl.querySelectorAll('.cs-sort-th').forEach(th => {
      th.addEventListener('click', () => {
        const key = th.dataset.key;
        if (sortKey === key) sortDir *= -1;
        else { sortKey = key; sortDir = 1; }
        loadAndRender();
      });
    });

    // Pagination
    $('cs-prev-btn')?.addEventListener('click', () => { currentPage--; loadAndRender(); });
    $('cs-next-btn')?.addEventListener('click', () => { currentPage++; loadAndRender(); });

    // Export CSV
    $('cs-export-btn')?.addEventListener('click', () => {
      const csvRows = [
        headers.map(h => `"${h.label}"`).join(','),
        ...filtered.map(r => headers.map(h => `"${String(r[h.key] || '').replace(/"/g, '""')}"`).join(',')),
      ];
      const blob = new Blob([csvRows.join('\n')], { type: 'text/csv' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${(title || tabName).replace(/\s+/g, '_')}_export.csv`;
      a.click();
      toast('CSV exported successfully', 'success');
    });

    // ── 2-WAY LIVE SYNC EDITING (if canEdit) ──
    if (canEdit) {
      // 1. Status Dropdown on Cards View (Instant 2-Way Sync)
      mainEl.querySelectorAll('.cs-card-status-select').forEach(sel => {
        sel.addEventListener('change', async () => {
          const rowNumber = parseInt(sel.dataset.row);
          const colIndex = parseInt(sel.dataset.col);
          const newVal = sel.value;
          sel.disabled = true;
          try {
            await POST(`/api/master/sheet-credentials/${sheetId}/cell`, {
              rowNumber, colIndex, value: newVal, tabName: activeTab
            });
            toast(`Updated status to "${newVal}" in Google Sheets!`, 'success', 3000);
            loadAndRender();
          } catch (err) {
            toast('Failed to update status: ' + err.message, 'error');
            sel.disabled = false;
          }
        });
      });

      // 2. Edit Row Details Modal
      mainEl.querySelectorAll('.cs-edit-row-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const rowNum = parseInt(btn.dataset.row);
          const rowData = rows.find(r => r._rowNumber === rowNum);
          if (!rowData) return;

          openModal(`Edit Record #${rowNum} in "${title || tabName}"`, `
            <div style="display:grid;gap:12px;max-height:60vh;overflow-y:auto;padding-right:6px">
              ${headers.map(h => `
                <div class="form-group">
                  <label class="form-label">${esc(h.label)}</label>
                  <input class="form-input" id="edit-row-col-${h.index}" value="${esc(rowData[h.key] || '')}" />
                </div>
              `).join('')}
            </div>
          `, [
            { label: 'Cancel', cls: 'btn btn-ghost', onClick: closeModal },
            {
              label: 'Save Changes to Google Sheet',
              cls: 'btn btn-primary',
              id: 'btn-save-row-changes',
              onClick: async () => {
                const saveBtn = $('btn-save-row-changes');
                if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }
                try {
                  for (const h of headers) {
                    const inp = $(`edit-row-col-${h.index}`);
                    const val = inp ? inp.value.trim() : '';
                    if (val !== (rowData[h.key] || '')) {
                      await POST(`/api/master/sheet-credentials/${sheetId}/cell`, {
                        rowNumber: rowNum,
                        colIndex: h.index,
                        value: val,
                        tabName: activeTab
                      });
                    }
                  }
                  closeModal();
                  toast(`Saved record #${rowNum} to Google Sheet!`, 'success', 3500);
                  loadAndRender();
                } catch (err) {
                  toast('Save failed: ' + err.message, 'error');
                  if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Changes to Google Sheet'; }
                }
              }
            }
          ]);
        });
      });

      // 3. Double-Click Inline Cell Editing on Table View
      mainEl.querySelectorAll('.cs-editable-cell').forEach(cell => {
        cell.addEventListener('dblclick', () => {
          if (cell.querySelector('input, select')) return;
          const currentVal = cell.getAttribute('title') ? cell.getAttribute('title').split(' (Double-click')[0] : cell.textContent.trim();
          const rowNumber = parseInt(cell.dataset.row);
          const colIndex = parseInt(cell.dataset.col);
          const isStatusCol = (statusColKeys || []).includes(cell.dataset.key);

          if (isStatusCol) {
            cell.innerHTML = `
              <select class="form-select" style="font-size:11px;padding:2px 4px;height:26px">
                ${allStatuses.map(opt => `
                  <option value="${esc(opt)}" ${opt.toLowerCase() === currentVal.toLowerCase() ? 'selected' : ''}>${esc(opt)}</option>
                `).join('')}
              </select>`;
            const sel = cell.querySelector('select');
            sel.focus();
            const commitChange = async () => {
              const newVal = sel.value;
              cell.innerHTML = '<span class="badge badge-info">Saving…</span>';
              try {
                await POST(`/api/master/sheet-credentials/${sheetId}/cell`, { rowNumber, colIndex, value: newVal, tabName: activeTab });
                toast(`Updated cell [row ${rowNumber}] to "${newVal}" in Google Sheets!`, 'success');
                loadAndRender();
              } catch (err) {
                toast('Update failed: ' + err.message, 'error');
                loadAndRender();
              }
            };
            sel.addEventListener('change', commitChange);
            sel.addEventListener('blur', () => loadAndRender());
          } else {
            cell.innerHTML = `<input class="form-input" style="font-size:12px;padding:3px 6px;height:26px" value="${esc(currentVal === '—' ? '' : currentVal)}" />`;
            const inp = cell.querySelector('input');
            inp.focus();
            inp.select();

            const commitTextChange = async () => {
              const newVal = inp.value.trim();
              cell.innerHTML = '<span style="color:var(--text-dim)">Saving…</span>';
              try {
                await POST(`/api/master/sheet-credentials/${sheetId}/cell`, { rowNumber, colIndex, value: newVal, tabName: activeTab });
                toast('Saved to Google Sheets!', 'success');
                loadAndRender();
              } catch (err) {
                toast('Update failed: ' + err.message, 'error');
                loadAndRender();
              }
            };

            inp.addEventListener('keydown', e => {
              if (e.key === 'Enter') commitTextChange();
              if (e.key === 'Escape') loadAndRender();
            });
            inp.addEventListener('blur', commitTextChange);
          }
        });
      });

      // 4. Add Row Button
      $('cs-add-row-btn')?.addEventListener('click', () => {
        openModal(`Add Row to "${title || tabName}"`, `
          <div style="display:grid;gap:12px;max-height:60vh;overflow-y:auto;padding-right:6px">
            ${headers.map(h => `
              <div class="form-group">
                <label class="form-label">${esc(h.label)}</label>
                <input class="form-input" id="new-row-col-${h.index}" placeholder="Enter ${esc(h.label)}" />
              </div>
            `).join('')}
          </div>
        `, [
          { label: 'Cancel', cls: 'btn btn-ghost', onClick: closeModal },
          {
            label: 'Append Row to Google Sheet',
            cls: 'btn btn-primary',
            id: 'btn-confirm-add-row',
            onClick: async () => {
              const rowValues = [];
              const maxIdx = Math.max(...headers.map(h => h.index));
              for (let i = 0; i <= maxIdx; i++) {
                const inp = $(`new-row-col-${i}`);
                rowValues.push(inp ? inp.value.trim() : '');
              }
              const btn = $('btn-confirm-add-row');
              if (btn) { btn.disabled = true; btn.textContent = 'Appending to Sheet…'; }
              try {
                await POST(`/api/master/sheet-credentials/${sheetId}/row`, { rowValues, tabName: activeTab });
                closeModal();
                toast('Row appended directly to Google Sheet!', 'success', 4000);
                loadAndRender();
              } catch (err) {
                toast('Failed to append row: ' + err.message, 'error');
                if (btn) { btn.disabled = false; btn.textContent = 'Append Row to Google Sheet'; }
              }
            }
          }
        ]);
      });

      // 5. Add Column Button
      $('cs-add-col-btn')?.addEventListener('click', () => {
        openModal('Add New Column', `
          <div style="display:grid;gap:12px">
            <div class="form-group">
              <label class="form-label">New Column Header Name *</label>
              <input class="form-input" id="new-col-name-input" placeholder="e.g. Status or Reviewer Note" />
            </div>
            <div style="font-size:12px;color:var(--text-muted)">
              This will create a new column header directly in the Google Sheet at the next available column letter.
            </div>
          </div>
        `, [
          { label: 'Cancel', cls: 'btn btn-ghost', onClick: closeModal },
          {
            label: 'Create Column in Google Sheet',
            cls: 'btn btn-primary',
            id: 'btn-confirm-add-col',
            onClick: async () => {
              const val = ($('new-col-name-input')?.value || '').trim();
              if (!val) return toast('Please enter a column header name', 'warning');
              const btn = $('btn-confirm-add-col');
              if (btn) { btn.disabled = true; btn.textContent = 'Creating Column…'; }
              try {
                const res = await POST(`/api/master/sheet-credentials/${sheetId}/column`, { columnName: val, tabName: activeTab });
                closeModal();
                toast(`Created column "${val}" (Column ${res.colLetter}) in Google Sheet!`, 'success', 5000);
                loadAndRender();
              } catch (err) {
                toast('Failed to add column: ' + err.message, 'error');
                if (btn) { btn.disabled = false; btn.textContent = 'Create Column in Google Sheet'; }
              }
            }
          }
        ]);
      });
    }
  }

  loadAndRender();
}


// ─── Bootstrap ────────────────────────────────────────────────────────────────
initLanding();

/* ═════════════════════════════════════════════════════════════════════════════
 * DEV ASSISTANT — Floating Chat Widget
 * Talks to GET/POST /api/master/dev-assistant (devAssistant.js engine).
 * ═════════════════════════════════════════════════════════════════════════════ */
(function initDevAssistant() {
  const launcher = document.getElementById('ai-chat-launcher');
  const panel = document.getElementById('ai-chat-panel');
  const closeBtn = document.getElementById('ai-chat-close');
  const form = document.getElementById('ai-chat-form');
  const input = document.getElementById('ai-chat-input');
  const sendBtn = document.getElementById('ai-chat-send');
  const msgBox = document.getElementById('ai-chat-messages');
  const chipBox = document.getElementById('ai-chat-chips');
  if (!launcher || !panel) return;

  let booted = false;   // greeting fetched once
  let busy = false;   // a question is in-flight

  const escHtml = (s) => String(s || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // markdown-lite renderer (esc FIRST, then transform). Beyond **bold** and
  // linkified URLs it now lays the answer out in arranged rows, so replies read
  // like a modern assistant instead of one long paragraph:
  //   "Label: value"      → aligned two-column stat row
  //   "• item"            → bullet row with a colored dot
  //   "**Heading**" alone → section heading
  //   "  indented"        → muted sub-line
  //   '"quoted work"'     → quoted block
  function renderRich(text) {
    let html = escHtml(text);
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/(^|\s)_([^_\n]+)_(?=\s|$|[.,!?)])/g, '$1<em class="ai-em">$2</em>');
    html = html.replace(/(https?:\/\/[^\s"'<>)\]]+)/g, (m) =>
      `<a href="${m}" target="_blank" rel="noopener" style="color:var(--accent-2);text-decoration:underline;word-break:break-all">${m.length > 46 ? m.slice(0, 44) + '…' : m}</a>`);

    return html.split('\n').map((line) => {
      if (!line.trim()) return '<div class="ai-gap"></div>';
      if (/^<strong>[^<]+<\/strong>$/.test(line)) return `<div class="ai-h">${line}</div>`;
      const stat = line.match(/^([A-Z][A-Za-z ]{1,16}):\s+(.+)$/);
      if (stat) return `<div class="ai-stat"><span class="ai-stat-k">${stat[1]}</span><span class="ai-stat-v">${stat[2]}</span></div>`;
      const li = line.match(/^\s*[•·\-]\s+(.+)$/);
      if (li) return `<div class="ai-li"><span class="ai-dot">•</span><span class="ai-li-t">${li[1]}</span></div>`;
      if (/^\s{2,}\S/.test(line)) return `<div class="ai-sub">${line.trim()}</div>`;
      if (/^["“]/.test(line.trim())) return `<div class="ai-quote">${line.trim()}</div>`;
      return `<div class="ai-line">${line}</div>`;
    }).join('');
  }

  function addMsg(text, who, meta) {
    const el = document.createElement('div');
    el.className = `ai-msg ai-msg-${who}`;
    el.innerHTML = who === 'user' ? escHtml(text) : renderRich(text);
    msgBox.appendChild(el);
    if (meta) {
      const m = document.createElement('div');
      m.className = 'ai-msg-meta';
      m.textContent = meta;
      msgBox.appendChild(m);
    }
    msgBox.scrollTop = msgBox.scrollHeight;
    return el;
  }

  function showTyping() {
    const el = document.createElement('div');
    el.className = 'ai-msg ai-msg-bot';
    el.innerHTML = '<div class="ai-typing"><span></span><span></span><span></span></div>';
    el.id = 'ai-typing-el';
    msgBox.appendChild(el);
    msgBox.scrollTop = msgBox.scrollHeight;
  }
  function hideTyping() { document.getElementById('ai-typing-el')?.remove(); }

  function setChips(chips) {
    chipBox.innerHTML = '';
    (chips || []).forEach((c) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ai-chip';
      b.textContent = c;
      b.addEventListener('click', () => ask(c));
      chipBox.appendChild(b);
    });
  }

  async function ask(question, fresh = false) {
    if (busy || !question.trim()) return;
    busy = true;
    sendBtn.disabled = true;
    input.value = '';
    addMsg(question, 'user');
    showTyping();
    try {
      const res = await POST('/api/master/dev-assistant', { question, fresh });
      hideTyping();
      addMsg(res.answer || '…', 'bot', res.engine === 'llm' ? '✦ AI-enhanced answer' : null);
      if (res.suggestions?.length) setChips(res.suggestions);
    } catch (e) {
      hideTyping();
      addMsg(`⚠️ ${e.message || 'Something went wrong.'}`, 'bot');
    } finally {
      busy = false;
      sendBtn.disabled = false;
      input.focus();
    }
  }

  async function boot() {
    if (booted) return;
    booted = true;
    showTyping();
    try {
      const meta = await GET('/api/master/dev-assistant');
      hideTyping();
      const t = meta.overview?.totals;
      const greet = [
        '👋 **Hi! I\'m your Dev Assistant.**',
        t ? `I\'m watching **${t.projects} projects** — ${t.completed}/${t.pages} sitemap pages done (${t.readiness}%), ${t.rounds} feedback rounds.` : 'Ask me anything about your Dev Tracker.',
        '',
        'Ask things like *"what\'s the update on Reitz Union?"*, *"what\'s pending?"* or *"latest updates"*.'
      ].join('\n');
      const aiNote = meta.aiAvailable
        ? '✦ AI mode active (RAG)' + (Array.isArray(meta.aiProviders) && meta.aiProviders.length ? ': ' + meta.aiProviders.join(' → ') : '') + ' — data-grounded answers'
        : '⚡ Deterministic engine — no AI keys configured';
      addMsg(greet, 'bot', aiNote);
      setChips(meta.suggestions);
      // Show the auto-discovered column layout if the server sent it.
      if (meta.schemaText && typeof meta.schemaText === 'string' && meta.schemaText.length) {
        setTimeout(() => {
          const el = document.createElement('div');
          el.className = 'ai-msg ai-msg-bot';
          el.innerHTML = `<div class="ai-schema-notice"><strong style="font-size:11px">📐 Columns the assistant can see:</strong><pre style="font-size:10.5px;margin-top:4px;color:var(--text-muted);white-space:pre-wrap;font-family:var(--mono,monospace)">${escHtml(meta.schemaText)}</pre></div>`;
          msgBox.appendChild(el);
          msgBox.scrollTop = msgBox.scrollHeight;
        }, 120);
      }
      if (meta.detectedColumns && Array.isArray(meta.detectedColumns) && meta.detectedColumns.length) {
        setTimeout(() => {
          const el = document.createElement('div');
          el.className = 'ai-msg ai-msg-bot';
          el.innerHTML = `<div class="ai-schema-notice" style="margin-top:6px"><strong style="font-size:11px">➕ Hand-added columns detected:</strong> ${escHtml(meta.detectedColumns.map(c => `${c.label}${c.project ? ' (' + escHtml(c.project) + ')' : ''}`).join(', '))}</div>`;
          msgBox.appendChild(el);
          msgBox.scrollTop = msgBox.scrollHeight;
        }, 140);
      }
    } catch (e) {
      hideTyping();
      addMsg('⚠️ Couldn\'t reach the Dev Assistant API — is the server running?', 'bot');
    }
  }

  function open() { panel.classList.remove('hidden'); setTimeout(() => input.focus(), 60); boot(); }
  function close() { panel.classList.add('hidden'); }
  function toggle() { panel.classList.contains('hidden') ? open() : close(); }

  launcher.addEventListener('click', toggle);
  closeBtn.addEventListener('click', close);
  form.addEventListener('submit', (e) => { e.preventDefault(); ask(input.value); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !panel.classList.contains('hidden')) close();
  });
})();

// ─── AI Settings (Superadmin) — Dev Assistant providers, tokens & RAG source ───
async function viewAiSettings() {
  if (S.role !== 'superadmin') {
    mainEl.innerHTML = '<div class="empty-state"><p>Access denied — Superadmin only</p></div>';
    return;
  }
  setPage('AI Settings', 'Dev Assistant — LLM providers, API tokens & RAG data source');
  let cfg;
  try {
    cfg = await GET('/api/master/assistant-config?role=superadmin');
  } catch (e) {
    mainEl.innerHTML = '<div class="empty-state" style="padding:60px">' + getSvg('ai-settings', 36) +
      '<h3 style="margin:16px 0 8px;font-size:16px">Failed to load AI configuration</h3>' +
      '<p style="color:var(--text-muted)">' + esc(e.message || '') + '</p>' +
      '<button class="btn btn-primary btn-sm" id="ai-retry-btn" style="margin-top:16px">Retry</button></div>';
    mainEl.querySelector('#ai-retry-btn')?.addEventListener('click', () => viewAiSettings());
    return;
  }

  const tabs = { perTab: null, totalRows: 0, error: '' };
  const selected = new Set((cfg.source?.tabs || []).slice());
  const BOX = 'border:1px solid var(--border,#2a2f3a);border-radius:10px;padding:14px 16px;background:var(--bg-card,transparent)';

  function keyBadge(p) {
    if (!p.hasKey) return '<span class="badge" style="font-size:10.5px;color:#f59e0b;border-color:rgba(245,158,11,.4)">No key</span>';
    const src = p.keySource === 'dashboard' ? 'Dashboard' : p.keySource === 'env' ? '.env' : 'None';
    const col = p.keySource === 'dashboard' ? '#22c55e' : '#60a5fa';
    return '<span class="badge" style="font-size:10.5px;color:' + col + ';border-color:' + col + '55" title="' + esc(p.keyMasked || '') + '">Key: ' + esc(src) + ' · ' + esc(p.keyMasked || '') + '</span>';
  }

  function kindBadge(k) {
    if (k === 'worker') return '<span class="badge" style="font-size:10.5px">WORKER</span>';
    if (k === 'gemini') return '<span class="badge" style="font-size:10.5px">GEMINI API</span>';
    return '<span class="badge" style="font-size:10.5px">OPENAI-COMPATIBLE</span>';
  }

  function cards() {
    return (cfg.providers || []).map((p) => {
      const pos = (cfg.order || []).indexOf(p.name) + 1;
      return `
      <div style="${BOX};margin-bottom:12px">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <span class="badge" style="font-size:10.5px">#${pos || '?'} in chain</span>
          <strong style="font-size:13.5px">${esc(p.label || p.name)}</strong>
          ${kindBadge(p.kind)}
          ${keyBadge(p)}
          <label style="margin-left:auto;display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer">
            <input type="checkbox" class="ai-en" data-name="${esc(p.name)}"${p.enabled !== false ? ' checked' : ''}> enabled
          </label>
        </div>
        ${p.skipReason ? '<div style="font-size:11.5px;color:var(--text-muted);margin-top:6px">ℹ ' + esc(p.skipReason) + '</div>' : ''}
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px;margin-top:10px">
          <div>
            <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">API token${p.hasKey ? ' — leave empty to keep the saved key' : ''}</div>
            <input type="password" class="ai-key" data-name="${esc(p.name)}" placeholder="${p.hasKey ? '••••• saved key active' : 'Paste API token (16+ chars)…'}" style="width:100%" autocomplete="off">
          </div>
          <div>
            <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">Models override (comma list; blank = defaults)</div>
            <input type="text" class="ai-models" data-name="${esc(p.name)}" value="${esc(p.modelsOverride || '')}" placeholder="${esc((p.defaultModels || []).join(', '))}" style="width:100%">
          </div>
          <div>
            <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">Base URL override</div>
            <input type="text" class="ai-base" data-name="${esc(p.name)}" value="${esc(p.baseUrl && p.baseUrl !== p.defaultBaseUrl ? p.baseUrl : '')}" placeholder="${esc(p.defaultBaseUrl || '')}" style="width:100%">
          </div>
        </div>
        <div style="display:flex;gap:8px;margin-top:10px;align-items:center;flex-wrap:wrap">
          <button class="btn btn-secondary btn-sm ai-test" data-name="${esc(p.name)}">⚡ Test key</button>
          <button class="btn btn-primary btn-sm ai-save-test" data-name="${esc(p.name)}">💾 Save &amp; Test</button>
          <span class="ai-res" data-name="${esc(p.name)}" style="font-size:12px"></span>
        </div>
      </div>`;
    }).join('');
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    try { return new Date(iso).toLocaleString(); } catch { return String(iso); }
  }

  // Which provider answers first. Every failure (bad key, retired model 404,
  // 429 quota, timeout, empty answer) rolls to the next one automatically.
  function orderEditor() {
    const provs = cfg.providers || [];
    return `
      <div style="${BOX};margin-bottom:14px">
        <div style="font-size:13px;font-weight:700;margin-bottom:4px">Provider chain order</div>
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:10px">
          Lower number = tried first. The builtin deterministic engine is always the final fallback.
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px">
          ${provs.map((p) => {
            const pos = (cfg.order || []).indexOf(p.name) + 1;
            return `<label style="display:flex;align-items:center;gap:8px;font-size:12.5px">
              <input type="number" class="ai-ord" data-name="${esc(p.name)}" min="1" max="${provs.length}" value="${pos || 1}" style="width:64px">
              ${esc(p.label || p.name)}
            </label>`;
          }).join('')}
        </div>
      </div>`;
  }
// Accuracy controls — these drive the RAG grounding guard on every answer.
  function ragBox(id, label, hint, on) {
    return `<label style="display:flex;gap:9px;align-items:flex-start;font-size:12.5px;cursor:pointer">
        <input type="checkbox" id="${id}" ${on ? 'checked' : ''} style="margin-top:2px">
        <span><strong>${label}</strong><br><span style="color:var(--text-muted);font-size:11.5px">${hint}</span></span>
      </label>`;
  }

  function ragEditor() {
    const r = cfg.rag || {};
    return `
      <div style="${BOX};margin-bottom:14px">
        <div style="font-size:13px;font-weight:700;margin-bottom:4px">RAG accuracy</div>
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:12px">
          Accuracy is the priority: the assistant answers only from retrieved tracker rows, and every number it returns is verified against them.
        </div>
        <div style="display:grid;gap:12px">
          ${ragBox('rag-strict', 'Strict grounding (recommended)', 'If an answer contains a number the retrieved rows do not support, discard it and answer deterministically instead of showing a wrong figure.', r.strictGrounding !== false)}
          ${ragBox('rag-verify', 'Verify numbers in every answer', 'Cross-checks page / completed / pending / round counts and dates against the exact context fed to the model.', r.verifyNumbers !== false)}
          ${ragBox('rag-urls', 'Include sitemap page URLs', 'Adds exact page URLs to the context so “which page is pending?” questions are answerable.', r.includePageUrls !== false)}
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px;margin-top:12px">
          <div>
            <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">Evidence rows retrieved per question (0 = auto)</div>
            <input type="number" id="rag-evidence" min="0" max="60" value="${Number(r.evidenceLimit) || 0}" style="width:100%">
          </div>
          <div>
            <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">Max context characters (2000–60000)</div>
            <input type="number" id="rag-chars" min="2000" max="60000" step="500" value="${Number(r.contextChars) || 20000}" style="width:100%">
          </div>
        </div>
      </div>`;
  }
  // A separate Worker owns the operations handbook index. OfficeOS only asks
  // its /chat endpoint for SOP/process questions; Sheet tracker questions keep
  // their live-Sheet route and no source data is written to the Worker.
  function handbookEditor() {
    const h = cfg.handbook || {};
    const state = h.configured ? 'CONNECTED' : 'NOT CONFIGURED';
    const colour = h.configured ? '#22c55e' : '#f59e0b';
    return `
      <div style="${BOX};margin-bottom:14px">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <div style="font-size:13px;font-weight:700">📚 Operations Handbook</div>
          <span class="badge" style="font-size:10.5px;color:${colour};border-color:${colour}66">${state}</span>
          <label style="margin-left:auto;display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer"><input type="checkbox" id="handbook-enabled" ${h.enabled !== false ? 'checked' : ''}> use handbook for SOP/process questions</label>
        </div>
        <div style="font-size:12px;color:var(--text-muted);margin:7px 0 11px">Connect the deployed <code>razib-operations-rag</code> Worker. The chatbot calls only <code>/chat</code>; this settings page tests only <code>/health</code>. It never sends Sheet contents or calls <code>/ingest</code>/<code>/admin</code>.</div>
        <div style="display:grid;grid-template-columns:minmax(260px,1fr) auto;gap:9px;align-items:end">
          <label style="font-size:11px;color:var(--text-muted)">Deployed Worker base URL
            <input id="handbook-url" value="${esc(h.workerUrl || '')}" placeholder="https://razib-operations-rag.<account>.workers.dev" style="width:100%;margin-top:4px;font-family:ui-monospace,monospace;font-size:11.5px">
          </label>
          <button class="btn btn-secondary btn-sm" id="handbook-test">🔍 Test connection</button>
        </div>
        <div id="handbook-res" style="font-size:12px;margin-top:9px;color:var(--text-muted)">${h.tokenConfigured ? 'Read-only worker token is present in server environment.' : 'No worker token configured (fine when the Worker /chat endpoint is public).'}</div>
      </div>`;
  }
  // Daily Report Feed — read-only bridge to the Report Automation Worker's
  // /api/report-log. The service token is stored server-side and masked like
  // provider keys; the button only ever calls the test endpoint.
  function reportFeedEditor() {
    const ra = cfg.reportAutomation || {};
    const state = ra.configured ? 'CONNECTED' : 'NOT CONFIGURED';
    const colour = ra.configured ? '#22c55e' : '#f59e0b';
    const mirrorTxt = ra.mirrorCount
      ? `mirror: ${ra.mirrorCount} report(s) · updated ${fmtDate(ra.mirrorUpdatedAt)}${ra.mirrorLatestDate ? ' · latest ' + esc(ra.mirrorLatestDate) : ''}`
      : 'no mirror synced yet — save, then ask the chat or run RAG sync';
    return `
      <div style="${BOX};margin-bottom:14px">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <div style="font-size:13px;font-weight:700">📋 Daily Report Feed</div>
          <span class="badge" style="font-size:10.5px;color:${colour};border-color:${colour}66">${state}</span>
          <label style="margin-left:auto;display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer"><input type="checkbox" id="ra-enabled" ${ra.enabled !== false ? 'checked' : ''}> feed the daily report log to the chat</label>
        </div>
        <div style="font-size:12px;color:var(--text-muted);margin:7px 0 11px">Lets the chat read the team’s submitted daily reports from the Report Automation Worker (<code>/api/report-log</code>). Questions like “who hasn’t submitted today”, “what did Taion report yesterday”, or “reports for 2026-08-30” are answered from this feed with the author + date cited. Read-only; the service token never leaves the server.</div>
        <div style="display:grid;grid-template-columns:minmax(260px,1fr) minmax(240px,.8fr) auto;gap:9px;align-items:end">
          <label style="font-size:11px;color:var(--text-muted)">Worker base URL
            <input id="ra-url" value="${esc(ra.baseUrl || '')}" placeholder="https://report-automation.<account>.workers.dev" style="width:100%;margin-top:4px;font-family:ui-monospace,monospace;font-size:11.5px">
          </label>
          <label style="font-size:11px;color:var(--text-muted)">API key (service token)
            <input type="password" id="ra-key" value="" placeholder="${ra.hasKey ? '••••••• ' + esc(ra.keyMasked || '') + ' — saved key active' : 'Paste service token…'}" style="width:100%;margin-top:4px;font-family:ui-monospace,monospace;font-size:11.5px" autocomplete="off">
          </label>
          <button class="btn btn-secondary btn-sm" id="ra-test">🔍 Test feed</button>
        </div>
        <div style="display:flex;gap:14px;align-items:center;margin-top:9px;flex-wrap:wrap;font-size:12px;color:var(--text-muted)">
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" id="ra-fresh" ${ra.freshOnAsk ? 'checked' : ''}> re-read the worker before every question</label>
          <span id="ra-res">${mirrorTxt}</span>
        </div>
      </div>`;
  }
// "Choose which Google Sheet the AI fetches" — superadmin only.
  function sourceEditor() {
    const s = cfg.source || {};
    const opts = cfg.sheetOptions || [];
    return `
      <div style="${BOX};margin-bottom:14px">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <div style="font-size:13px;font-weight:700">📊 RAG data source</div>
          <span class="badge" style="font-size:10.5px;color:#a78bfa;border-color:rgba(167,139,250,.4)">SUPERADMIN</span>
          <label style="margin-left:auto;display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer">
            <input type="checkbox" id="src-fresh" ${s.freshOnAsk ? 'checked' : ''}> re-read the sheet on every question
          </label>
        </div>
        <div style="font-size:12px;color:var(--text-muted);margin:6px 0 12px">
          The assistant answers only from this sheet. Pick a configured source, then choose which tabs (sitemap projects) it may read.
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px">
          <div>
            <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">Configured sheet source</div>
            <select id="src-cred" style="width:100%">
              <option value="">— use the spreadsheet ID below —</option>
              ${opts.map((o) => `<option value="${esc(o.id)}" data-spreadsheet="${esc(o.spreadsheetId || '')}" ${s.credentialId && s.credentialId === o.id ? 'selected' : ''}>${esc(o.title)}${o.isSystem ? ' (system)' : ''}${o.active ? '' : ' — inactive'}</option>`).join('')}
            </select>
          </div>
          <div>
            <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">Spreadsheet ID (auto-filled / editable)</div>
            <input type="text" id="src-sheet-id" value="${esc(s.spreadsheetId || '')}" placeholder="1AbC…" style="width:100%;font-family:ui-monospace,monospace;font-size:11.5px">
          </div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;margin-top:12px;flex-wrap:wrap">
          <button class="btn btn-secondary btn-sm" id="src-test">🔍 Test source &amp; load tabs</button>
          <span style="font-size:12px;color:var(--text-muted)" id="src-res">${selected.size ? selected.size + ' tab(s) selected' : 'no tabs selected → all tabs are used'}</span>
        </div>
        <div id="src-tabs-box" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:6px;margin-top:12px"></div>
      </div>`;
  }
function render() {
    const provs = cfg.providers || [];
    const withKey = provs.filter((p) => p.hasKey).length;
    const live = provs.filter((p) => p.configured && p.enabled !== false);
    mainEl.innerHTML = `
      <div class="page-content" style="max-width:1180px">
        <div style="${BOX};margin-bottom:14px">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <div style="font-size:15px;font-weight:700">🤖 Dev Assistant AI</div>
            <span class="badge" style="font-size:10.5px;color:${cfg.aiAvailable ? '#22c55e' : '#f59e0b'};border-color:${cfg.aiAvailable ? 'rgba(34,197,94,.4)' : 'rgba(245,158,11,.4)'}">${cfg.aiAvailable ? 'AI ACTIVE' : 'BUILTIN ONLY'}</span>
            <span style="font-size:12px;color:var(--text-muted)">engine: <code>${esc(cfg.engine || 'builtin')}</code></span>
            <span style="font-size:11.5px;color:var(--text-muted);margin-left:auto">updated ${esc(fmtDate(cfg.updatedAt))}</span>
          </div>
          <div class="sm-metric-strip" style="margin-top:12px">
            <div class="sm-metric-item"><span class="sm-metric-val">${provs.length}</span><span class="sm-metric-lbl">Providers</span></div>
            <div class="sm-metric-item"><span class="sm-metric-val text-success">${withKey}</span><span class="sm-metric-lbl">With API token</span></div>
            <div class="sm-metric-item"><span class="sm-metric-val">${live.length}</span><span class="sm-metric-lbl">Enabled &amp; usable</span></div>
            <div class="sm-metric-item"><span class="sm-metric-val">${selected.size || 'all'}</span><span class="sm-metric-lbl">Sheet tabs in RAG</span></div>
          </div>
          <div style="font-size:11.5px;color:var(--text-muted);margin-top:8px">
            Superadmin only · tokens are stored server-side and never sent back to the browser (masked previews only) ·
            chain: ${(cfg.order || []).map((n, i) => `${i + 1}. ${esc(n)}`).join(' → ')} → builtin
          </div>
        </div>

        ${sourceEditor()}
        ${handbookEditor()}
        ${reportFeedEditor()}
        ${orderEditor()}
        ${ragEditor()}

        <div style="display:flex;align-items:center;gap:10px;margin:4px 0 12px;flex-wrap:wrap">
          <div style="font-size:13px;font-weight:700">🔌 AI providers &amp; API tokens</div>
          <button class="btn btn-secondary btn-sm" id="ai-test-all" style="margin-left:auto">⚡ Test all keys</button>
        </div>
        <div id="ai-providers">${cards()}</div>
        <div id="ai-test-all-res" style="font-size:12px;margin-bottom:12px"></div>

        <div style="display:flex;gap:10px;align-items:center;position:sticky;bottom:0;background:var(--bg,#111);padding:12px 0;border-top:1px solid var(--border,#2a2f3a);flex-wrap:wrap">
          <button class="btn btn-primary" id="ai-save-all">💾 Save AI settings</button>
          <span style="font-size:12px;color:var(--text-muted)" id="ai-save-res"></span>
        </div>
      </div>`;
    wire();
  }
// ── wiring ──────────────────────────────────────────────────────────────────
  const pick = (cls, name) => Array.from(mainEl.querySelectorAll('.' + cls)).find((el) => el.dataset.name === name);
  const setRes = (name, msg, ok) => {
    const el = mainEl.querySelector('.ai-res[data-name="' + name + '"]');
    if (el) { el.textContent = msg; el.style.color = ok === true ? '#22c55e' : ok === false ? '#f87171' : 'var(--text-muted)'; }
  };

  // Only non-empty values are collected — an empty key field means "keep the
  // saved token" (the server would otherwise treat '' as an explicit clear).
  function collectProvider(name) {
    const d = {};
    const en = pick('ai-en', name); if (en) d.enabled = en.checked;
    const key = pick('ai-key', name); if (key && key.value.trim()) d.apiKey = key.value.trim();
    const models = pick('ai-models', name); if (models) d.models = models.value.trim();
    const base = pick('ai-base', name); if (base) d.baseUrl = base.value.trim();
    return d;
  }

  function collectOrder() {
    const rows = Array.from(mainEl.querySelectorAll('.ai-ord')).map((el) => ({ name: el.dataset.name, pos: Number(el.value) || 1 }));
    rows.sort((a, b) => a.pos - b.pos);
    return rows.map((r) => r.name);
  }

  function collectRag() {
    const val = (id, def) => {
      const el = $('' + id);
      return el ? el.checked : def;
    };
    return {
      strictGrounding: val('rag-strict', true),
      verifyNumbers: val('rag-verify', true),
      includePageUrls: val('rag-urls', true),
      evidenceLimit: Number($('rag-evidence')?.value) || 0,
      contextChars: Number($('rag-chars')?.value) || 20000,
    };
  }

  function collectHandbook() {
    return { enabled: $('handbook-enabled')?.checked !== false, workerUrl: ($('handbook-url')?.value || '').trim() };
  }

  function collectReportFeed() {
    const d = {};
    if ($('ra-enabled')) d.enabled = $('ra-enabled').checked !== false;
    const url = ($('ra-url')?.value || '').trim();
    if (url) d.baseUrl = url;
    const key = ($('ra-key')?.value || '').trim();
    if (key) d.apiKey = key;
    if ($('ra-fresh')) d.freshOnAsk = $('ra-fresh').checked === true;
    return d;
  }

  function renderTabs(allTabs, perTab) {
    const box = $('src-tabs-box');
    if (!box) return;
    const counts = {};
    (perTab || []).forEach((t) => { counts[t.tab] = t; });
    box.innerHTML = (allTabs || []).map((tab) => {
      const info = counts[tab];
      const label = info
        ? `<span style="font-size:11px;color:${info.error ? '#f87171' : 'var(--text-muted)'}">${info.error ? 'error' : info.rows + ' rows'}</span>`
        : '';
      return `<label style="display:flex;align-items:center;gap:7px;font-size:12.5px;cursor:pointer;padding:6px 8px;border:1px solid var(--border,#2a2f3a);border-radius:8px">
        <input type="checkbox" class="src-tab" value="${esc(tab)}" ${selected.has(tab) ? 'checked' : ''}>
        <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(tab)}</span>
        ${label}
      </label>`;
    }).join('') || '<div style="font-size:12px;color:var(--text-muted)">No tabs loaded yet — click “Test source &amp; load tabs”.</div>';
    box.querySelectorAll('.src-tab').forEach((cb) => cb.addEventListener('change', () => {
      if (cb.checked) selected.add(cb.value); else selected.delete(cb.value);
      const res = $('src-res');
      if (res) res.textContent = selected.size ? selected.size + ' tab(s) selected' : 'no tabs selected → all tabs are used';
    }));
  }

  async function testSource(loadTabs) {
    const btn = $('src-test'), res = $('src-res');
    const spreadsheetId = ($('src-sheet-id')?.value || '').trim();
    const wanted = loadTabs ? Array.from(selected) : Array.from(selected);
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Checking sheet…'; }
    if (res) { res.textContent = 'reading tabs…'; res.style.color = 'var(--text-muted)'; }
    try {
      const r = await POST('/api/master/assistant-config/test-source', {
        role: 'superadmin', spreadsheetId, tabs: wanted,
      });
      renderTabs(r.allTabs || [], r.perTab || []);
      tabs.perTab = r.perTab || []; tabs.totalRows = r.totalRows || 0; tabs.error = '';
      if (res) {
        res.textContent = '✓ ' + (r.tabsUsed || []).length + ' tab(s) read · ' + r.totalRows + ' data rows the AI would see';
        res.style.color = '#22c55e';
      }
      return r;
    } catch (e) {
      tabs.error = e.message || 'failed';
      if (res) { res.textContent = '✗ ' + tabs.error; res.style.color = '#f87171'; }
      return null;
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🔍 Test source & load tabs'; }
    }
  }
function wire() {
    $('src-cred')?.addEventListener('change', (e) => {
      const sid = e.target.selectedOptions?.[0]?.dataset?.spreadsheet || '';
      const idEl = $('src-sheet-id');
      if (sid && idEl) idEl.value = sid;
    });
    $('src-test')?.addEventListener('click', () => testSource(true));
    $('src-sheet-id')?.addEventListener('change', () => testSource(true));
    $('handbook-test')?.addEventListener('click', async () => {
      const btn = $('handbook-test'), res = $('handbook-res');
      if (btn) { btn.disabled = true; btn.textContent = '⏳ Testing…'; }
      if (res) { res.textContent = 'Checking the Worker health endpoint…'; res.style.color = 'var(--text-muted)'; }
      try {
        const r = await POST('/api/master/assistant-config/test-handbook', { role: 'superadmin', handbook: collectHandbook() });
        const result = r.result || {};
        if (res) { res.textContent = (result.ok ? '✓ ' : '✗ ') + (result.message || 'No response'); res.style.color = result.ok ? '#22c55e' : '#f87171'; }
      } catch (e) { if (res) { res.textContent = '✗ ' + (e.message || 'Test failed'); res.style.color = '#f87171'; } }
      finally { if (btn) { btn.disabled = false; btn.textContent = '🔍 Test connection'; } }
    });
    $('ra-test')?.addEventListener('click', async () => {
      const btn = $('ra-test'), res = $('ra-res');
      if (btn) { btn.disabled = true; btn.textContent = '⏳ Testing…'; }
      if (res) { res.textContent = 'Reading the Report Automation log…'; res.style.color = 'var(--text-muted)'; }
      try {
        const r = await POST('/api/master/assistant-config/test-report-feed', { role: 'superadmin', reportAutomation: collectReportFeed() });
        if (res) { res.textContent = (r.success ? '✓ ' : '✗ ') + (r.message || 'No response'); res.style.color = r.success ? '#22c55e' : '#f87171'; }
      } catch (e) { if (res) { res.textContent = '✗ ' + (e.message || 'Test failed'); res.style.color = '#f87171'; } }
      finally { if (btn) { btn.disabled = false; btn.textContent = '🔍 Test feed'; } }
    });

    Array.from(mainEl.querySelectorAll('.ai-test')).forEach((b) => b.addEventListener('click', () => runProvider(b.dataset.name, false)));
    Array.from(mainEl.querySelectorAll('.ai-save-test')).forEach((b) => b.addEventListener('click', () => runProvider(b.dataset.name, true)));

    $('ai-test-all')?.addEventListener('click', async () => {
      const btn = $('ai-test-all'), res = $('ai-test-all-res');
      if (btn) { btn.disabled = true; btn.textContent = '⏳ Testing all…'; }
      if (res) { res.textContent = 'probing every provider in the chain…'; res.style.color = 'var(--text-muted)'; }
      try {
        const r = await POST('/api/master/assistant-config/test', { role: 'superadmin', all: true });
        if (res) {
          res.innerHTML = (r.results || []).map((x) =>
            `<div style="padding:3px 0">${x.ok ? '✓' : '✗'} <strong>${esc(x.provider)}</strong> — ${esc(x.message || '')}${x.model ? ' · model ' + esc(x.model) : ''}</div>`
          ).join('') || 'no providers configured';
        }
      } catch (e) { if (res) { res.textContent = '✗ ' + e.message; res.style.color = '#f87171'; } }
      finally { if (btn) { btn.disabled = false; btn.textContent = '⚡ Test all keys'; } }
    });

    $('ai-save-all')?.addEventListener('click', saveAll);
  }

  // Test one provider (optionally saving the typed token first). The NOT-saved
  // key is still tested via `draft`, so you can verify a token before storing it.
  async function runProvider(name, saveFirst) {
    const b1 = pick('ai-test', name), b2 = pick('ai-save-test', name);
    if (b1) b1.disabled = true;
    if (b2) b2.disabled = true;
    setRes(name, saveFirst ? '⏳ saving & testing…' : '⏳ testing…', null);
    try {
      if (saveFirst) await PUT('/api/master/assistant-config', { role: 'superadmin', providers: { [name]: collectProvider(name) } });
      const r = await POST('/api/master/assistant-config/test', { role: 'superadmin', provider: name, draft: { [name]: collectProvider(name) } });
      const x = r.result || {};
      setRes(name, (x.ok ? '✓ ' : '✗ ') + (x.message || '') + (x.model ? ' · model ' + x.model : '') + (x.attempts?.length > 1 ? ' · ' + x.attempts.length + ' models tried' : ''), x.ok === true);
      if (saveFirst && x.ok) toast(name + ' key saved & verified', 'success');
    } catch (e) {
      setRes(name, '✗ ' + (e.message || 'failed'), false);
    } finally {
      if (b1) b1.disabled = false;
      if (b2) b2.disabled = false;
    }
  }

  async function saveAll() {
    const btn = $('ai-save-all');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Saving…'; }
    const providers = {};
    (cfg.providers || []).forEach((p) => { providers[p.name] = collectProvider(p.name); });
    const body = {
      role: 'superadmin',
      providers,
      order: collectOrder(),
      source: {
        credentialId: $('src-cred')?.value || '',
        spreadsheetId: ($('src-sheet-id')?.value || '').trim(),
        tabs: Array.from(selected),
        freshOnAsk: $('src-fresh')?.checked === true,
      },
      handbook: collectHandbook(),
      reportAutomation: collectReportFeed(),
      rag: collectRag(),
    };
    try {
      const r = await PUT('/api/master/assistant-config', body);
      cfg = await GET('/api/master/assistant-config?role=superadmin');
      render();
      const el = $('ai-save-res');
      const ignored = r.ignored || [];
      if (el) {
        el.textContent = '✓ Saved ' + fmtDate(r.updatedAt) + (ignored.length ? ' · ignored: ' + ignored.join(' · ') : '');
        el.style.color = ignored.length ? '#f59e0b' : '#22c55e';
      }
      toast('AI settings saved', 'success');
    } catch (e) {
      const el = $('ai-save-res');
      if (el) { el.textContent = '✗ ' + (e.message || 'save failed'); el.style.color = '#f87171'; }
      toast(e.message || 'Save failed', 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '💾 Save AI settings'; }
    }
  }

  render();
  // NOTE: the tab list is loaded on demand ("Test source & load tabs") rather
  // than on page open, so visiting this page never floods the Sheets API.
}

// Delegated copy URL button fallback
document.addEventListener("click", (e) => {
  const btn = e.target.closest(".btn-copy-url");
  if (!btn) return;
  e.stopPropagation();
  const u = btn.dataset.url;
  if (u) {
    navigator.clipboard.writeText(u).then(() => {
      btn.classList.add("copied");
      const origHtml = btn.innerHTML;
      btn.innerHTML = "<span style=\"font-size:10px;font-weight:700\">✓</span>";
      setTimeout(() => {
        btn.classList.remove("copied");
        btn.innerHTML = origHtml;
      }, 1500);
      toast("Copied " + u + " to clipboard", "info", 2000);
    }).catch(() => {
      toast(u, "info", 3000);
    });
  }
});

// ── Hold-and-slide horizontal panning for wide sheet tables ──────────────────
// Sheet Manager tables can be thousands of pixels wide and their scrollbar sits
// below every row, so grabbing the table and sliding left/right pans it. Mouse
// only: touch devices already swipe-scroll natively, and hijacking touch would
// break that.
(function enableSheetDragScroll() {
  let drag = null;

  const isInteractive = (el) => !!(el && el.closest && el.closest("a, button, input, select, textarea, label, [contenteditable='true']"));

  document.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "mouse" || e.button !== 0) return;
    const sc = e.target.closest && e.target.closest(".cs-table-scroll");
    if (!sc) return;
    if (isInteractive(e.target)) return;
    drag = { sc, startX: e.clientX, startLeft: sc.scrollLeft, moved: false, pointerId: e.pointerId };
    sc.classList.add("cs-dragging");
    try { sc.setPointerCapture(e.pointerId); } catch { }
  });

  document.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const dx = e.clientX - drag.startX;
    if (!drag.moved && Math.abs(dx) < 4) return;
    drag.moved = true;
    drag.sc.scrollLeft = drag.startLeft - dx;
    e.preventDefault();
  });

  const endDrag = (e) => {
    if (!drag) return;
    if (e && e.pointerId !== undefined && e.pointerId !== drag.pointerId) return;
    const { sc, moved, pointerId } = drag;
    drag = null;
    sc.classList.remove("cs-dragging");
    try { sc.releasePointerCapture(pointerId); } catch { }
    if (moved) {
      // A drag should not also trigger a link click or cell double-click.
      const swallow = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
      document.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => document.removeEventListener("click", swallow, true), 0);
    }
  };

  document.addEventListener("pointerup", endDrag);
  document.addEventListener("pointercancel", endDrag);
})();

// ═══════════════════════════════════════════════════════════════════════════════
// VIEW: MAILER SETTINGS
// ═══════════════════════════════════════════════════════════════════════════════
async function viewMailerSettings() {
  setPage('Mailer Settings', 'Credentials & configuration for email dispatch');
  if (S.role !== 'superadmin') {
    mainEl.innerHTML = '<div class="empty-state"><p>Superadmin access required.</p></div>';
    return;
  }

  mainEl.innerHTML = `
    <div class="fade-in" style="display:flex;flex-direction:column;gap:18px;max-width:900px;margin:0 auto;padding-bottom:40px">

      <!-- Header -->
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">
        <div>
          <div style="display:flex;align-items:center;gap:10px">
            <h2 style="font-size:20px;font-weight:700;color:var(--text,#fff);margin:0">⚙️ Mailer Settings</h2>
            <span id="ms-db-badge" style="font-size:11px;padding:3px 10px;border-radius:20px;font-weight:600;background:rgba(59,130,246,0.15);color:#60a5fa;border:1px solid rgba(59,130,246,0.3)">📦 Database: Connected</span>
          </div>
          <p style="font-size:12px;color:var(--text-muted,#94a3b8);margin:4px 0 0">Credentials are stored in the database (Cloudflare KV &amp; <code>.env</code>) and take effect immediately without server restart.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-secondary btn-sm" id="ms-sync-cloud-btn" style="font-size:12px" title="Push credentials directly into remote Cloudflare KV">☁️ Sync to Cloudflare</button>
          <button class="btn btn-secondary btn-sm" id="ms-reload-btn" style="font-size:12px">🔄 Reload</button>
          <button class="btn btn-primary" id="ms-save-btn" style="font-size:13px;padding:8px 22px;font-weight:700">💾 Save All Changes</button>
        </div>
      </div>

      <!-- Save status -->
      <div id="ms-status" style="display:none;padding:10px 16px;border-radius:8px;font-size:13px;font-weight:600"></div>

      <!-- Google Service Account -->
      <div class="ms-card" style="background:var(--card-bg,#1a1f2c);border:1px solid var(--border,#2d3748);border-radius:12px;padding:20px;display:flex;flex-direction:column;gap:14px">
        <div style="display:flex;align-items:center;gap:10px;border-bottom:1px solid var(--border,#2d3748);padding-bottom:12px">
          <span style="font-size:20px">🔑</span>
          <div>
            <div style="font-size:14px;font-weight:700;color:var(--text,#fff)">Google Service Account</div>
            <div style="font-size:11px;color:var(--text-muted,#94a3b8)">Grants access to Google Sheets</div>
          </div>
          <div id="ms-sa-badge" style="margin-left:auto;font-size:11px;padding:3px 10px;border-radius:20px;font-weight:600"></div>
        </div>
        <div style="font-size:12px;color:var(--text-muted,#94a3b8)">Current account: <code id="ms-sa-email" style="color:#a5f3fc">—</code></div>
        <div style="display:flex;flex-direction:column;gap:6px">
          <label style="font-size:12px;color:var(--text-muted,#94a3b8)">Paste new service-account.json to replace (leave blank to keep current)</label>
          <textarea id="ms-sa-json" rows="4" placeholder="Paste full JSON content here to update..." style="width:100%;background:var(--bg,#0d1117);border:1px solid var(--border,#2d3748);border-radius:8px;padding:10px;font-size:11px;font-family:'JetBrains Mono',monospace;color:#a5f3fc;resize:vertical;box-sizing:border-box"></textarea>
        </div>
      </div>

      <!-- CW SMTP -->
      <div class="ms-card" style="background:var(--card-bg,#1a1f2c);border:1px solid var(--border,#2d3748);border-radius:12px;padding:20px;display:flex;flex-direction:column;gap:14px">
        <div style="display:flex;align-items:center;gap:10px;border-bottom:1px solid var(--border,#2d3748);padding-bottom:12px">
          <span style="font-size:20px">📧</span>
          <div>
            <div style="font-size:14px;font-weight:700;color:var(--text,#fff)">CW Workspace — SMTP &amp; Sheets</div>
            <div style="font-size:11px;color:var(--text-muted,#94a3b8)">Cogwheel Marketing email account &amp; Google Sheet</div>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
          ${msField('CW_NAME','Display Name','text','CW Maintenance')}
          ${msField('CW_SPREADSHEET_ID','Google Spreadsheet ID','text','')}
          ${msField('CW_MASTER_TAB_NAME','Master Tab Name','text','Website List')}
          ${msField('CW_FROM_NAME','From Name','text','CW Maintenance Team')}
          ${msField('CW_FROM_EMAIL','From Email','email','')}
          ${msField('CW_BCC_EMAIL','BCC Email (optional)','email','')}
          ${msField('CW_SMTP_HOST','SMTP Host','text','smtp.titan.email')}
          ${msField('CW_SMTP_PORT','SMTP Port','number','587')}
          ${msField('CW_SMTP_USER','SMTP Username','text','')}
          ${msPassField('CW_SMTP_PASS','SMTP Password')}
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text-muted,#94a3b8);cursor:pointer">
          <input type="checkbox" id="ms-CW_SMTP_SECURE" style="width:14px;height:14px"> Use SSL/TLS (port 465)
        </label>
      </div>

      <!-- RM SMTP -->
      <div class="ms-card" style="background:var(--card-bg,#1a1f2c);border:1px solid var(--border,#2d3748);border-radius:12px;padding:20px;display:flex;flex-direction:column;gap:14px">
        <div style="display:flex;align-items:center;gap:10px;border-bottom:1px solid var(--border,#2d3748);padding-bottom:12px">
          <span style="font-size:20px">📨</span>
          <div>
            <div style="font-size:14px;font-weight:700;color:var(--text,#fff)">RM Workspace — SMTP &amp; Sheets</div>
            <div style="font-size:11px;color:var(--text-muted,#94a3b8)">Razib Marketing email account &amp; Google Sheet</div>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
          ${msField('RM_NAME','Display Name','text','RM Maintenance')}
          ${msField('RM_SPREADSHEET_ID','Google Spreadsheet ID','text','')}
          ${msField('RM_MASTER_TAB_NAME','Master Tab Name','text','Website List')}
          ${msField('RM_FROM_NAME','From Name','text','RM Maintenance Team')}
          ${msField('RM_FROM_EMAIL','From Email','email','')}
          ${msField('RM_BCC_EMAIL','BCC Email (optional)','email','')}
          ${msField('RM_SMTP_HOST','SMTP Host','text','smtp.titan.email')}
          ${msField('RM_SMTP_PORT','SMTP Port','number','587')}
          ${msField('RM_SMTP_USER','SMTP Username','text','')}
          ${msPassField('RM_SMTP_PASS','SMTP Password')}
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text-muted,#94a3b8);cursor:pointer">
          <input type="checkbox" id="ms-RM_SMTP_SECURE" style="width:14px;height:14px"> Use SSL/TLS (port 465)
        </label>
      </div>

      <!-- Email cap + ClickUp -->
      <div class="ms-card" style="background:var(--card-bg,#1a1f2c);border:1px solid var(--border,#2d3748);border-radius:12px;padding:20px;display:flex;flex-direction:column;gap:14px">
        <div style="display:flex;align-items:center;gap:10px;border-bottom:1px solid var(--border,#2d3748);padding-bottom:12px">
          <span style="font-size:20px">🔗</span>
          <div style="font-size:14px;font-weight:700;color:var(--text,#fff)">Integrations &amp; Limits</div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
          ${msField('MAX_EMAILS_PER_RUN','Max Emails per Run (0 = no cap)','number','0')}
          ${msPassField('CLICKUP_API_TOKEN','ClickUp API Token')}
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text-muted,#94a3b8);cursor:pointer">
          <input type="checkbox" id="ms-CLICKUP_AUTO_CLOSE_ENABLED" style="width:14px;height:14px"> Allow ClickUp auto-close / close-out (read-only preview works without this)
        </label>

        <div style="display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--border,#2d3748);padding-top:12px">
          <div style="font-size:12px;font-weight:700;color:var(--text,#fff)">Monthly ClickUp Close-out</div>
          <div style="font-size:11px;color:var(--text-muted,#94a3b8)">Closes &amp; notifies every time-track task currently "in progress" (account manager from the sheet + Ovi tag). Skips already-closed and to-do tasks. No emails, no sheet writes.</div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <button class="btn btn-secondary" id="ms-clickup-closeout-preview" style="font-size:12px;padding:6px 14px">🔍 Preview</button>
            <button class="btn" id="ms-clickup-closeout-run" style="font-size:12px;padding:6px 14px;background:rgba(248,113,113,0.12);border:1px solid rgba(248,113,113,0.4);color:#f87171">▶ Run close-out</button>
          </div>
          <div id="ms-clickup-closeout-status" style="font-size:11px;color:var(--text-muted,#94a3b8);white-space:pre-wrap"></div>
        </div>
      </div>

      <!-- AI Keys -->
      <div class="ms-card" style="background:var(--card-bg,#1a1f2c);border:1px solid var(--border,#2d3748);border-radius:12px;padding:20px;display:flex;flex-direction:column;gap:14px">
        <div style="display:flex;align-items:center;gap:10px;border-bottom:1px solid var(--border,#2d3748);padding-bottom:12px">
          <span style="font-size:20px">🤖</span>
          <div>
            <div style="font-size:14px;font-weight:700;color:var(--text,#fff)">AI Provider Keys</div>
            <div style="font-size:11px;color:var(--text-muted,#94a3b8)">All optional — the assistant falls back to a built-in engine if none are set</div>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
          ${msPassField('GEMINI_API_KEY','Google Gemini API Key')}
          ${msPassField('GROQ_API_KEY','Groq API Key')}
          ${msPassField('OPENROUTER_API_KEY','OpenRouter API Key')}
          ${msPassField('MISTRAL_API_KEY','Mistral API Key')}
          ${msField('CLOUDFLARE_WORKER_URL','Cloudflare Worker URL','url','')}
          ${msPassField('CLOUDFLARE_WORKER_TOKEN','Cloudflare Worker Token')}
        </div>
      </div>

      <!-- Bottom save -->
      <div style="display:flex;justify-content:flex-end;gap:10px">
        <button class="btn btn-secondary" id="ms-save-btn-2" style="font-size:13px;padding:8px 22px">💾 Save All Changes</button>
      </div>
    </div>`;

  // ── Helper renderers ──
  function msField(key, label, type, placeholder) {
    return `<div style="display:flex;flex-direction:column;gap:5px">
      <label style="font-size:11px;color:var(--text-muted,#94a3b8);font-weight:500">${esc(label)}</label>
      <input type="${type}" id="ms-${key}" data-key="${key}" placeholder="${esc(placeholder)}"
        style="background:var(--bg,#0d1117);border:1px solid var(--border,#2d3748);border-radius:8px;padding:8px 10px;font-size:12px;color:var(--text,#fff);width:100%;box-sizing:border-box">
    </div>`;
  }
  function msPassField(key, label) {
    return `<div style="display:flex;flex-direction:column;gap:5px">
      <label style="font-size:11px;color:var(--text-muted,#94a3b8);font-weight:500">${esc(label)}</label>
      <div style="display:flex;gap:6px">
        <input type="password" id="ms-${key}" data-key="${key}" placeholder="••••••••"
          style="flex:1;background:var(--bg,#0d1117);border:1px solid var(--border,#2d3748);border-radius:8px;padding:8px 10px;font-size:12px;color:var(--text,#fff);min-width:0">
        <button type="button" class="btn btn-xs ms-reveal-btn" data-target="ms-${key}"
          style="padding:4px 8px;font-size:11px;background:rgba(148,163,184,0.1);border:1px solid var(--border,#2d3748);border-radius:6px;cursor:pointer;color:var(--text-muted,#94a3b8);white-space:nowrap">👁</button>
      </div>
    </div>`;
  }

  // Rebuild msField/msPassField as actual DOM insertions now that innerHTML is set
  // (The template strings above already rendered into innerHTML — no action needed)

  // ── Load credentials from server ──
  async function loadCredentials() {
    try {
      const data = await GET('/api/settings/credentials');
      const creds = data.credentials || {};
      // Fill all fields
      for (const [k, v] of Object.entries(creds)) {
        const el = $(`ms-${k}`);
        if (!el) continue;
        if (el.type === 'checkbox') {
          el.checked = (v === 'true' || v === '1');
        } else {
          el.value = v;
        }
      }
      // Database status badge
      const dbBadge = $('ms-db-badge');
      if (dbBadge) {
        if (data.inDatabase) {
          dbBadge.textContent = '📦 Database: Synced (KV & Local)';
          dbBadge.style.cssText = 'font-size:11px;padding:3px 10px;border-radius:20px;font-weight:600;background:rgba(16,185,129, 0.075);color:#10b981;border:1px solid rgba(16,185,129, 0.15)';
          if (data.lastUpdated) {
            dbBadge.title = 'Last updated in database: ' + new Date(data.lastUpdated).toLocaleString();
          }
        } else {
          dbBadge.textContent = '📁 Local .env Only';
          dbBadge.style.cssText = 'font-size:11px;padding:3px 10px;border-radius:20px;font-weight:600;background:rgba(251,191,36,0.15);color:#fbbf24;border:1px solid rgba(251,191,36,0.3)';
        }
      }

      // Service account badge
      const saBadge = $('ms-sa-badge');
      const saEmail = $('ms-sa-email');
      if (saBadge) {
        if (data.saStatus === 'ok') {
          saBadge.textContent = '✅ Connected';
          saBadge.style.cssText = 'margin-left:auto;font-size:11px;padding:3px 10px;border-radius:20px;font-weight:600;background:rgba(16,185,129, 0.075);color:#10b981;border:1px solid rgba(16,185,129, 0.15)';
        } else if (data.saStatus === 'missing') {
          saBadge.textContent = '⚠️ Not configured';
          saBadge.style.cssText = 'margin-left:auto;font-size:11px;padding:3px 10px;border-radius:20px;font-weight:600;background:rgba(251,191,36,0.15);color:#fbbf24;border:1px solid rgba(251,191,36,0.3)';
        } else {
          saBadge.textContent = '❌ Invalid JSON';
          saBadge.style.cssText = 'margin-left:auto;font-size:11px;padding:3px 10px;border-radius:20px;font-weight:600;background:rgba(248,113,113,0.15);color:#f87171;border:1px solid rgba(248,113,113,0.3)';
        }
      }
      if (saEmail) saEmail.textContent = data.saEmail || '(none)';
    } catch (e) {
      toast('Failed to load credentials: ' + e.message, 'error');
    }
  }
  loadCredentials();

  // ── Reveal password toggles ──
  document.querySelectorAll('.ms-reveal-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const input = $(btn.dataset.target);
      if (!input) return;
      if (input.type === 'password') { input.type = 'text'; btn.textContent = '🙈'; }
      else { input.type = 'password'; btn.textContent = '👁'; }
    });
  });

  // ── Save handler ──
  async function saveCredentials() {
    const statusEl = $('ms-status');
    const saveBtns = [document.getElementById('ms-save-btn'), document.getElementById('ms-save-btn-2')];
    saveBtns.forEach(b => { if (b) { b.disabled = true; b.textContent = '⏳ Saving...'; } });

    try {
      const vars = {};
      // Collect all env fields
      document.querySelectorAll('[data-key]').forEach(el => {
        const k = el.dataset.key;
        if (!k) return;
        if (el.type === 'checkbox') vars[k] = el.checked ? 'true' : 'false';
        else if (el.value !== '') vars[k] = el.value;
      });

      const saJsonText = $('ms-sa-json')?.value?.trim() || '';
      const body = { vars };
      if (saJsonText) body.saJson = saJsonText;

      const result = await POST('/api/settings/credentials', body);
      if (statusEl) {
        statusEl.style.display = 'block';
        statusEl.style.cssText = 'display:block;padding:10px 16px;border-radius:8px;font-size:13px;font-weight:600;background:rgba(16,185,129, 0.06);color:#10b981;border:1px solid rgba(16,185,129, 0.15)';
        statusEl.textContent = `✅ Saved ${result.updated} credential(s)${result.saUpdated ? ' + service account' : ''} to database & environment.`;
        setTimeout(() => { if (statusEl) statusEl.style.display = 'none'; }, 6000);
      }
      toast('✅ Credentials saved to database!', 'success', 3000);
      if (Array.isArray(result.configuredAccounts)) {
        const missing = result.configuredAccounts.filter(a => !a.spreadsheetId).map(a => a.account);
        if (missing.length) toast(`⚠️ ${missing.join(' and ')} Spreadsheet ID is still empty. It cannot sync until you save it.`, 'warning', 5500);
      }
      // Clear SA JSON box after successful save
      if ($('ms-sa-json')) $('ms-sa-json').value = '';
      // Reload to show updated SA status & DB badge
      await loadCredentials();
    } catch (e) {
      if (statusEl) {
        statusEl.style.display = 'block';
        statusEl.style.cssText = 'display:block;padding:10px 16px;border-radius:8px;font-size:13px;font-weight:600;background:rgba(248,113,113,0.12);color:#f87171;border:1px solid rgba(248,113,113,0.3)';
        statusEl.textContent = '❌ Save failed: ' + e.message;
      }
      toast('Save failed: ' + e.message, 'error');
    }
    saveBtns.forEach(b => { if (b) { b.disabled = false; b.textContent = '💾 Save All Changes'; } });
  }

  // ── Sync to Cloudflare KV ──
  async function syncToCloudflare() {
    const btn = $('ms-sync-cloud-btn');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Syncing to Cloud...'; }
    toast('Pushing credentials to Cloudflare KV...', 'info', 3000);

    try {
      const res = await POST('/api/settings/credentials/sync-cloud', {});
      toast('☁️ Credentials synced to Cloudflare KV!', 'success', 3500);
      await loadCredentials();
    } catch (e) {
      toast('Cloudflare sync: ' + e.message, 'error', 4000);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '☁️ Sync to Cloudflare'; }
    }
  }

  $('ms-save-btn')?.addEventListener('click', saveCredentials);
  $('ms-save-btn-2')?.addEventListener('click', saveCredentials);
  $('ms-sync-cloud-btn')?.addEventListener('click', syncToCloudflare);
  $('ms-reload-btn')?.addEventListener('click', () => { loadCredentials(); toast('Reloaded credentials', 'info', 1500); });

  // ── Monthly ClickUp close-out ──
  async function runCloseOut(dryRun) {
    const statusEl = $('ms-clickup-closeout-status');
    const previewBtn = $('ms-clickup-closeout-preview');
    const runBtn = $('ms-clickup-closeout-run');
    const setStatus = (html, color) => {
      if (!statusEl) return;
      statusEl.innerHTML = html;
      if (color) statusEl.style.color = color;
      else statusEl.style.color = '';
    };
    const busy = (b) => {
      if (previewBtn) previewBtn.disabled = b;
      if (runBtn) runBtn.disabled = b;
    };
    if (!statusEl) return;
    busy(true);
    try {
      setStatus(dryRun ? '📖 Reading all ClickUp tasks (read-only)…' : '📝 Running close-out — only tasks currently "in progress" will be commented & closed…');
      const res = await POST('/api/clickup/closeout', { dryRun });
      if (!res.success) throw new Error(res.error || 'close-out failed');
      const c = res.counts || {};
      if (res.dryRun) {
        const row = (n, t) => `${n} <span style="color:var(--text-muted,#94a3b8)">${esc(t)}</span>`;
        setStatus(
          `<div style="line-height:1.8">
            <div style="font-weight:700;color:var(--text,#fff)">Plan — report month: ${esc(res.monthName || '?')}${res.autoCloseEnabled ? '' : ' <span style="color:#fbbf24">(auto-close is OFF — a live run will be refused until you enable &amp; save it)</span>'}</div>
            <div>🔴 ${row(c.inProgress ?? 0, 'will be closed + notified (in progress)')}</div>
            <div>⚪ ${row(c.skippedClosed ?? 0, 'already closed — skipped untouched')}</div>
            <div>⏸ ${row(c.skippedOther ?? 0, 'not in progress (to do / Open) — skipped untouched')}</div>
            <div>⚠️ ${row(c.errors ?? 0, 'lookup errors — skipped (never written blind)')}</div>
          </div>`);
      } else {
        const s = res.summary || {};
        setStatus(`<div style="line-height:1.8;font-weight:700;color:var(--text,#fff)">
          ✅ Closed + notified: ${s.closed ?? 0} &nbsp;·&nbsp; Skipped untouched: ${s.skipped ?? 0} &nbsp;·&nbsp; Errors: ${s.errors ?? 0}
        </div>`);
        toast(`ClickUp close-out: ${s.closed ?? 0} closed, ${s.skipped ?? 0} skipped, ${s.errors ?? 0} errors`, 'success', 5000);
      }
    } catch (e) {
      setStatus('❌ ' + esc(e.message), '#f87171');
      toast('Close-out failed: ' + e.message, 'error', 5000);
    } finally {
      busy(false);
    }
  }

  $('ms-clickup-closeout-preview')?.addEventListener('click', () => runCloseOut(true));
  $('ms-clickup-closeout-run')?.addEventListener('click', () => {
    const toggle = $('ms-CLICKUP_AUTO_CLOSE_ENABLED');
    if (toggle && !toggle.checked) {
      const statusEl = $('ms-clickup-closeout-status');
      if (statusEl) {
        statusEl.innerHTML = '⚠️ Enable "Allow ClickUp auto-close / close-out" and Save first — the live run is refused while it is off.';
        statusEl.style.color = '#fbbf24';
      }
      return;
    }
    if (!confirm('Close + notify every ClickUp task currently "in progress"?\n\nAlready-closed and to-do tasks are skipped untouched. No emails, no sheets.')) return;
    runCloseOut(false);
  });
}
/* ═══════════════════════════════════════════════════════════════════════════
   SMART CARD SYSTEM — design.md §2.2 / §2.3 / §4.4 / §4.5 / §7
   ---------------------------------------------------------------------------
   Progressive enhancement: every `.stat-card` in any view becomes a reference
   style KPI card:

       [ 40px circular icon chip ]        [ colour-coded status label ]
                     27
               ASSIGNED SITES
       ▏▏▏▏▏▏▏▏▏▏▏▏▏▏▏▏  (segmented tick meter, fills on load)

   Live value/label nodes are re-parented, never re-created, so views keep
   working with their ids (e.g. `#stat-completed`). Idempotent; re-runs after
   every render through a rAF-debounced MutationObserver.
   ═══════════════════════════════════════════════════════════════════════════ */
(function dsSmartCards() {
  var BUILD = '20261019_design_v5';
  var REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  try { document.documentElement.setAttribute('data-ds-build', BUILD); } catch (e) { /* noop */ }

  /* ── line icons, 1.6px stroke on a 24px grid (§7) ───────────────────── */
  var ICONS = {
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.6 3.9 5.6 3.9 9S14.5 18.4 12 21c-2.5-2.6-3.9-5.6-3.9-9S9.5 5.6 12 3z"/>',
    checkCircle: '<circle cx="12" cy="12" r="9"/><path d="m8.4 12.2 2.5 2.5 4.7-5"/>',
    pulse: '<path d="M3 12.5h3.6l2.2-6 3.6 11.5 2.3-5.5H21"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7.4v5.1l3.2 1.9"/>',
    alert: '<path d="M12 3.8 2.7 20h18.6L12 3.8z"/><path d="M12 9.8v4.1"/><path d="M12 17.3h.01"/>',
    shield: '<path d="M12 3.2l7.4 2.9v5.3c0 4.3-2.9 7.7-7.4 9.6-4.5-1.9-7.4-5.3-7.4-9.6V6.1z"/><path d="m9.2 12.2 2 2 3.6-4"/>',
    list: '<path d="M8.5 6.5h11.5M8.5 12h11.5M8.5 17.5h11.5"/><path d="M4.2 6.5h.01M4.2 12h.01M4.2 17.5h.01"/>',
    users: '<circle cx="9.2" cy="8.4" r="3.3"/><path d="M3.6 19.4c.6-3.1 2.8-4.9 5.6-4.9s5 1.8 5.6 4.9"/><path d="M16.2 6.1a3.1 3.1 0 0 1 0 5.8"/><path d="M17.6 15.2c1.7.7 2.8 2.1 3.2 4.2"/>',
    sync: '<path d="M20.4 4.6v5h-5"/><path d="M3.6 19.4v-5h5"/><path d="M20 9.4A8 8 0 0 0 6.3 6.7"/><path d="M4 14.6a8 8 0 0 0 13.7 2.7"/>',
    db: '<ellipse cx="12" cy="6.2" rx="7.8" ry="2.9"/><path d="M4.2 6.2v11.6c0 1.6 3.5 2.9 7.8 2.9s7.8-1.3 7.8-2.9V6.2"/><path d="M4.2 12c0 1.6 3.5 2.9 7.8 2.9s7.8-1.3 7.8-2.9"/>',
    grid: '<rect x="3.8" y="3.8" width="7" height="7" rx="1.8"/><rect x="13.2" y="3.8" width="7" height="7" rx="1.8"/><rect x="3.8" y="13.2" width="7" height="7" rx="1.8"/><rect x="13.2" y="13.2" width="7" height="7" rx="1.8"/>',
    server: '<rect x="3.4" y="4" width="17.2" height="6.6" rx="2"/><rect x="3.4" y="13.4" width="17.2" height="6.6" rx="2"/><path d="M7.2 7.3h.01M7.2 16.7h.01"/>'
  };

  var ICON_RULES = [
    [/offline|down|error|fail|critical|urgent|expir|overdue|deactivat|blocked|conflict/i, 'alert'],
    [/pending|review|awaiting|wait|stale|queue|idle/i, 'clock'],
    [/in[ -]?progress|active|live|running|syncing|monitor/i, 'pulse'],
    [/complet|done|healthy|online|synced|success|resolved/i, 'checkCircle'],
    [/domain|ssl|certificate|uptime|security|registr/i, 'shield'],
    [/task|row|record|item|column|field|entr/i, 'list'],
    [/user|member|team|people|staff|assignee|assign/i, 'users'],
    [/sheet|spreadsheet|source|connect|import|export/i, 'sync'],
    [/storage|size|mb|gb|data|volume|usage/i, 'db'],
    [/site|website|url|global|total/i, 'globe']
  ];

  /* variant → [tone, status word] (§4.4 colour-coded status label) */
  var STATUS = {
    accent: ['ok', 'Live'],
    success: ['ok', 'Healthy'],
    info: ['info', 'In progress'],
    warning: ['warn', 'Needs review'],
    danger: ['bad', 'Attention'],
    purple: ['purple', 'Tracked'],
    dim: ['neutral', 'Neutral']
  };

  var VARIANTS = ['accent', 'success', 'info', 'warning', 'danger', 'purple', 'dim'];

  var busy = 0;
  var queued = false;

  function icon(name, size) {
    var paths = ICONS[name] || ICONS.grid;
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
      paths + '</svg>';
  }

  function pickIcon(text) {
    var t = String(text || '');
    for (var i = 0; i < ICON_RULES.length; i++) {
      if (ICON_RULES[i][0].test(t)) return ICON_RULES[i][1];
    }
    return 'grid';
  }

  function variantOf(card) {
    for (var i = 0; i < VARIANTS.length; i++) {
      if (card.classList.contains(VARIANTS[i])) return VARIANTS[i];
    }
    return 'dim';
  }

  function numOf(text) {
    var m = String(text == null ? '' : text).replace(/,/g, '').match(/-?\d+(\.\d+)?/);
    return m ? parseFloat(m[0]) : null;
  }

  /* Tick meter length (§4.5 comparison semantics): % values use themselves,
     plain counts use their share of the largest value in the same grid. */
  function percentFor(card, valueEl) {
    var raw = (valueEl && valueEl.textContent) || '';
    var pct = raw.indexOf('%') !== -1 ? numOf(raw) : null;
    if (pct == null) {
      var grid = card.closest ? card.closest('.stat-grid') : null;
      var group = grid ? Array.prototype.slice.call(grid.querySelectorAll('.stat-card')) : [card];
      var vals = [];
      group.forEach(function (c) {
        var v = c.querySelector('.stat-value');
        var n = v ? numOf(v.textContent) : null;
        if (n != null) vals.push(Math.abs(n));
      });
      var own = numOf(raw);
      var max = vals.length ? Math.max.apply(null, vals) : 0;
      pct = (own != null && max > 0) ? (own / max) * 100 : 0;
    }
    pct = Math.max(0, Math.min(100, pct || 0));
    return pct <= 0 ? 0 : Math.max(6, pct);
  }

  function syncCard(card) {
    var valueEl = card.querySelector('.stat-value');
    var fill = card.querySelector('.ds-tickfill');
    if (!valueEl || !fill) return;
    var w = percentFor(card, valueEl) + '%';
    if (fill.style.width !== w) fill.style.width = w;
  }

  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(function () {
      queued = false;
      if (busy > 0) return;   /* count-ups own the DOM right now */
      scan();
    });
  }

  function countUp(el) {
    var raw = el.textContent || '';
    var target = numOf(raw);
    if (target == null || target === 0) return;
    if (REDUCED) return;
    var suffix = raw.replace(/[\d,.\s-]/g, '');
    var dot = raw.split('.')[1];
    var decimals = dot ? dot.replace(/\D/g, '').length : 0;
    var start = null;
    busy++;
    el.setAttribute('data-ds-anim', '1');
    function step(t) {
      if (start === null) start = t;
      var p = Math.min(1, (t - start) / 700);
      var eased = 1 - Math.pow(1 - p, 3);
      var v = target * eased;
      el.textContent = (decimals ? v.toFixed(decimals) : Math.round(v).toLocaleString()) + suffix;
      if (p < 1) requestAnimationFrame(step);
      else {
        el.textContent = raw;
        el.removeAttribute('data-ds-anim');
        busy = Math.max(0, busy - 1);
        schedule();
      }
    }
    requestAnimationFrame(step);
  }

  function enhance() {
    var cards = document.querySelectorAll('.stat-card:not([data-ds-smart])');
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var valueEl = card.querySelector('.stat-value');
      var labelEl = card.querySelector('.stat-label');
      if (!valueEl || !labelEl || card.querySelector('.ds-kpi-top')) continue;

      card.setAttribute('data-ds-smart', '1');
      card.style.setProperty('--ds-i', String(i % 8));

      var meta = STATUS[variantOf(card)] || STATUS.dim;
      var words = card.getAttribute('data-status') || meta[1];

      /* 1 · icon chip + colour-coded status label */
      var top = document.createElement('div');
      top.className = 'ds-kpi-top';
      var chip = document.createElement('span');
      chip.className = 'ds-chip ds-chip-' + meta[0];
      chip.innerHTML = icon(pickIcon((labelEl.textContent || '') + ' ' + (card.getAttribute('title') || '')), 19);
      var status = document.createElement('span');
      status.className = 'ds-kpi-status ds-st-' + meta[0];
      status.textContent = words;
      status.title = words;
      top.appendChild(chip);
      top.appendChild(status);
      card.insertBefore(top, card.firstChild);

      /* 2 · value + caption stack — moves the live nodes, keeps their ids */
      var body = document.createElement('div');
      body.className = 'ds-kpi-body';
      valueEl.parentNode.insertBefore(body, valueEl);
      body.appendChild(valueEl);
      body.appendChild(labelEl);

      /* 3 · segmented tick meter */
      var bar = document.createElement('div');
      bar.className = 'ds-tickbar';
      var fill = document.createElement('span');
      fill.className = 'ds-tickfill';
      bar.appendChild(fill);
      card.appendChild(bar);

      card.classList.add('ds-smart');
      syncCard(card);
      countUp(valueEl);
    }
  }

  function scan() {
    enhance();
    var smart = document.querySelectorAll('.stat-card[data-ds-smart]');
    for (var i = 0; i < smart.length; i++) syncCard(smart[i]);
  }

  function stamp() {
    var foot = document.querySelector('.sidebar-footer');
    if (!foot || foot.querySelector('.ds-build')) return;
    var el = document.createElement('div');
    el.className = 'ds-build';
    el.innerHTML = 'Design system &middot; <b>' + BUILD.split('_').pop() + '</b>';
    el.title = 'OfficeOS design build ' + BUILD;
    foot.appendChild(el);
  }

  function boot() {
    stamp();
    scan();
    if (typeof MutationObserver === 'undefined') return;
    new MutationObserver(schedule).observe(document.body, {
      childList: true, subtree: true, characterData: true
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();