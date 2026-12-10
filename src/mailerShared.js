/**
 * mailerShared.js — shared, server-side state for the Maintenance Mailer
 * dashboard.
 *
 * Why this exists
 * ---------------
 * A Cloudflare quick tunnel shares the SERVER, not the screen. Everything the
 * operator actually looks at — the "Generate All Previews" results, the
 * per-site send state, the activity log — used to live in one browser tab's
 * memory (`generatedPreviews`, `sentHistory`), so a colleague opening the same
 * link saw an empty, unrelated dashboard.
 *
 * This module moves those three things onto the server and pushes every change
 * to all connected browsers over Server-Sent Events, so a reviewer sees the
 * operator's preview list and watches a site turn "sending" → "sent" live.
 *
 * Deliberately unauthenticated, matching the rest of the dashboard (the
 * operator's explicit choice). The read-only reviewer link (?view=1) is a
 * guard-rail against accidental clicks, not a security boundary.
 *
 * Size discipline: full email HTML is stored so a reviewer does not have to
 * re-fetch Google Sheets to open a preview, but `/api/mailer/state` never
 * returns it — only metadata. HTML is fetched one site at a time from
 * `/api/mailer/preview`.
 */

import * as db from './db.js';

const STORE = 'mailer-shared';
const MAX_ACTIVITY = 80;
const MAX_MONTHS = 3;

// SSE subscribers: Map<id, { id, res, name, viewer, at }>
const clients = new Map();
let heartbeat = null;

const nowIso = () => new Date().toISOString();

// ─── store ──────────────────────────────────────────────────────────────────

let cache = null;
let saveTimer = null;

function emptyState() {
  return {
    version: 1,
    activeMonth: null,
    // True only when someone actually picked the month from the dropdown.
    // Without a pick the dashboard follows the newest column in the sheet, so
    // it never sits on an old month just because that is where a bucket exists.
    activeMonthChosen: false,
    previews: {},   // month -> { urlKey -> preview (includes html) }
    status: {},     // month -> { urlKey -> { state, at, by, account, detail, channel } }
    monthMeta: {},  // month -> { updatedAt, generatedBy, count, bytes }
    activity: [],   // newest first
    seq: 0,
    updatedAt: null,
  };
}

function load() {
  if (cache) return cache;
  let raw = null;
  try { raw = db.dbRead(STORE); } catch { raw = null; }
  if (!raw || typeof raw !== 'object') {
    cache = emptyState();
    return cache;
  }
  cache = {
    version: 1,
    activeMonth: raw.activeMonth || null,
    activeMonthChosen: raw.activeMonthChosen === true,
    previews: raw.previews && typeof raw.previews === 'object' ? raw.previews : {},
    status: raw.status && typeof raw.status === 'object' ? raw.status : {},
    monthMeta: raw.monthMeta && typeof raw.monthMeta === 'object' ? raw.monthMeta : {},
    activity: Array.isArray(raw.activity) ? raw.activity : [],
    seq: Number(raw.seq) || 0,
    updatedAt: raw.updatedAt || null,
  };
  // A month whose bucket has been dropped must not stay "active". This pointer
  // is the fallback a browser uses when it has no sheet data yet, so a dangling
  // name would make it look up a preview that no longer exists.
  //
  // Buckets are keyed by the plain month word ("September") while this pointer
  // keeps the raw sheet header the operator picked ("September 26"). Testing the
  // raw name against the bucket keys directly would therefore rewrite the
  // pointer to the bucket key on every boot, and a browser opening the link
  // afterwards would land on the older, year-less column of the same name. Ask
  // canonicalMonth which bucket the pointer means instead.
  if (cache.activeMonth && !cache.previews[canonicalMonth(cache, cache.activeMonth)]) {
    cache.activeMonth = Object.keys(cache.previews).sort().pop() || null;
  }
  return cache;
}

function save(state) {
  state.updatedAt = nowIso();
  cache = state;
  try {
    db.dbWrite(STORE, state);
  } catch (err) {
    console.warn('[mailer-shared] write failed:', err.message);
  }
}

/**
 * Status changes arrive in pairs (sending → sent) for every site in a batch,
 * and the file also carries the preview HTML. Writing it twice per site would
 * mean hundreds of multi-MB synchronous writes during one bulk send, so status
 * changes are coalesced. The in-memory state and the SSE broadcast are still
 * immediate; only the disk copy lags by <1s, and the authoritative
 * never-send-twice record lives in send-guard.json, not here.
 */
function saveSoon(state) {
  state.updatedAt = nowIso();
  cache = state;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    save(state);
  }, 500);
  if (typeof saveTimer.unref === 'function') saveTimer.unref();
}

if (typeof process !== 'undefined' && typeof process.on === 'function') {
  process.on('exit', () => {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    try { save(cache); } catch {}
  });
}

/** Keep the file bounded: the active month plus the two most recent others. */
function prune(state) {
  const months = new Set([
    ...Object.keys(state.previews || {}),
    ...Object.keys(state.status || {}),
  ]);
  if (months.size > MAX_MONTHS) {
    const stamp = (m) => {
      const meta = state.monthMeta[m]?.updatedAt
        || Object.values(state.status[m] || {}).map((s) => s.at).sort().pop()
        || '';
      return String(meta);
    };
    const keep = new Set(
      [...months].sort((a, b) => stamp(b).localeCompare(stamp(a))).slice(0, MAX_MONTHS)
    );
    if (state.activeMonth) keep.add(state.activeMonth);
    for (const m of months) {
      if (keep.has(m)) continue;
      delete state.previews[m];
      delete state.status[m];
      delete state.monthMeta[m];
    }
  }
  if (state.activity.length > MAX_ACTIVITY) state.activity.length = MAX_ACTIVITY;
}

// ─── helpers ────────────────────────────────────────────────────────────────

const urlKey = (u) => String(u || '').trim().toLowerCase().replace(/\/+$/, '');

/**
 * One bucket per month, whatever spelling the caller used.
 *
 * The dashboard keys status by its selected month ("September"), while a send's
 * month can come back from the subject line as "September 2026". Recording those
 * as two buckets put the per-site badge somewhere the client never looks, so the
 * row showed nothing. Prefer an existing preview bucket that matches either way.
 */
function canonicalMonth(state, month) {
  const raw = String(month || '').trim();
  const buckets = Object.keys(state.previews || {});
  if (raw && buckets.includes(raw)) return raw;
  if (raw) {
    const hit = buckets.find((b) => b && (raw.startsWith(b) || b.startsWith(raw)));
    if (hit) return hit;
  }
  return raw || String(state.activeMonth || 'unknown');
}

export function cleanOperator(name) {
  return String(name || '')
    .replace(/[\u0000-\u001f<>"]/g, '')
    .trim()
    .slice(0, 40) || 'Someone';
}

function slimPreview(p, by) {
  return {
    websiteUrl: p.websiteUrl,
    account: p.account || 'CW',
    accountName: p.accountName || '',
    fromEmail: p.fromEmail || '',
    matchedTab: p.matchedTab || '',
    contacts: Array.isArray(p.contacts) ? p.contacts : [],
    subject: p.subject || '',
    html: p.html || '',
    hasAdditionalIssues: Boolean(p.hasAdditionalIssues),
    hasPremiumPlugins: Boolean(p.hasPremiumPlugins),
    missingSectionRows: p.missingSectionRows || null,
    isCustomEdited: Boolean(p.isCustomEdited),
    customInjection: p.customInjection || null,
    injectionAnchor: p.injectionAnchor || null,
    generatedAt: p.generatedAt || nowIso(),
    // When the shared store last wrote this copy — which is what a viewer
    // compares against to notice that the operator changed the report they
    // currently have open (generatedAt survives an edit and cannot be used).
    updatedAt: nowIso(),
    generatedBy: by || 'Someone',
  };
}

/** Metadata only — never the HTML. */
function metaOf(p) {
  const { html, customInjection, baseHtml, ...rest } = p;
  return {
    ...rest,
    hasHtml: Boolean(html),
    hasCustomInjection: Boolean(customInjection),
  };
}

function pushActivity(state, entry) {
  state.seq += 1;
  const item = { id: state.seq, at: nowIso(), ...entry };
  state.activity.unshift(item);
  if (state.activity.length > MAX_ACTIVITY) state.activity.length = MAX_ACTIVITY;
  return item;
}

// ─── SSE ────────────────────────────────────────────────────────────────────

function writeToClient(client, payload) {
  try {
    client.res.write(`data: ${JSON.stringify(payload)}\n\n`);
    return true;
  } catch {
    clients.delete(client.id);
    return false;
  }
}

export function broadcast(payload) {
  for (const client of clients.values()) writeToClient(client, payload);
}

export function viewerCount() {
  return clients.size;
}

export function viewerList() {
  return [...clients.values()].map((c) => ({
    id: c.id,
    name: c.name,
    viewer: c.viewer,
    connectedAt: new Date(c.at).toISOString(),
  }));
}

export function addClient(res, { name, viewer } = {}) {
  const id = `sse_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Cloudflare (and nginx) buffer text/event-stream unless told not to, which
    // would hold every event until the response ends — i.e. never.
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });

  // EventSource reconnect delay + a first frame so the client knows it is live.
  res.write('retry: 3000\n\n');
  res.write(`data: ${JSON.stringify({
    type: 'hello',
    clientId: id,
    viewers: clients.size + 1,
    seq: load().seq,
  })}\n\n`);

  const client = { id, res, name: cleanOperator(name), viewer: Boolean(viewer), at: Date.now() };
  clients.set(id, client);

  if (!heartbeat) {
    heartbeat = setInterval(() => {
      for (const c of clients.values()) {
        try { c.res.write(': ping\n\n'); } catch { clients.delete(c.id); }
      }
    }, 25_000);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();
  }

  broadcast({ type: 'viewers', viewers: clients.size, people: viewerList() });
  console.log(`[mailer-shared] SSE client connected (${clients.size} viewer${clients.size === 1 ? '' : 's'})`);

  const cleanup = () => {
    if (!clients.has(id)) return;
    clients.delete(id);
    broadcast({ type: 'viewers', viewers: clients.size, people: viewerList() });
    console.log(`[mailer-shared] SSE client left (${clients.size} viewer${clients.size === 1 ? '' : 's'})`);
    if (!clients.size && heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };

  res.on('close', cleanup);
  res.on('error', cleanup);
  return id;
}

// ─── public state API ───────────────────────────────────────────────────────

/** Metadata for every month, newest activity first. Never includes HTML. */
export function getState() {
  const state = load();
  const previews = {};
  for (const [month, items] of Object.entries(state.previews || {})) {
    previews[month] = {};
    for (const [key, p] of Object.entries(items || {})) previews[month][key] = metaOf(p);
  }
  return {
    activeMonth: state.activeMonth,
    activeMonthChosen: state.activeMonthChosen === true,
    months: [...new Set([...Object.keys(state.previews || {}), ...Object.keys(state.status || {})])],
    previews,
    status: state.status || {},
    monthMeta: state.monthMeta || {},
    activity: state.activity || [],
    seq: state.seq,
    viewers: clients.size,
    viewerList: viewerList(),
    serverTime: nowIso(),
  };
}

/** One full preview (with HTML), or null. */
export function getPreview(month, websiteUrl) {
  const state = load();
  const m = month || state.activeMonth;
  if (!m) return null;
  const key = urlKey(websiteUrl);
  return state.previews[m]?.[key] || null;
}

/**
 * Publish a "Generate All Previews" batch for one month.
 * Custom-edited previews survive a regenerate, mirroring the client's own rule
 * (it refuses to overwrite an edited preview with a fresh one).
 */
export function publishPreviews({ month, previews, by } = {}) {
  const state = load();
  const m = String(month || state.activeMonth || 'unknown');
  const previous = state.previews[m] || {};
  const next = { ...previous };
  let added = 0;

  for (const p of Array.isArray(previews) ? previews : []) {
    if (!p || !p.websiteUrl) continue;
    const key = urlKey(p.websiteUrl);
    const old = previous[key];
    if (old && old.isCustomEdited && !p.isCustomEdited) continue; // keep the operator's edit
    next[key] = slimPreview(p, by);
    added += 1;
  }

  state.previews[m] = next;
  state.activeMonth = m;
  state.monthMeta[m] = {
    updatedAt: nowIso(),
    generatedBy: cleanOperator(by),
    count: Object.keys(next).length,
    bytes: Object.values(next).reduce((n, p) => n + (p.html || '').length, 0),
  };

  prune(state);
  pushActivity(state, {
    kind: 'previews',
    month: m,
    by: cleanOperator(by),
    count: added,
    detail: `generated ${added} preview${added === 1 ? '' : 's'}`,
  });
  save(state);
  broadcast({
    type: 'previews',
    seq: state.seq,
    month: m,
    count: added,
    total: Object.keys(next).length,
    by: cleanOperator(by),
    at: nowIso(),
  });
  return { month: m, count: added, total: Object.keys(next).length };
}

/**
 * Move the reporting month this dashboard is working on.
 *
 * The month is shared state on purpose: the operator picks it, the colleague on
 * the viewer link follows along, and both are always looking at the same sheet
 * column. Keeping the raw header (not a normalized name) matters — a master tab
 * can hold "September" and "September 26", which are a year apart.
 */
export function setActiveMonth({ month, by } = {}) {
  const state = load();
  const m = String(month || '').trim();
  if (!m) return { ok: false, month: state.activeMonth };
  // Picking the same month again is not a change, but it still counts as a
  // choice (it locks the dashboard to that column instead of "newest wins").
  if (state.activeMonth === m && state.activeMonthChosen) {
    return { ok: true, month: m, unchanged: true };
  }

  state.activeMonth = m;
  state.activeMonthChosen = true;
  pushActivity(state, {
    kind: 'month',
    month: m,
    by: cleanOperator(by),
    detail: `switched the reporting month to ${m}`,
  });
  save(state);
  broadcast({
    type: 'month',
    seq: state.seq,
    month: m,
    by: cleanOperator(by),
    at: nowIso(),
  });
  return { ok: true, month: m };
}

/** Publish a single preview (the operator's "Save Custom Changes"). */
export function publishPreview({ month, preview, by } = {}) {
  if (!preview || !preview.websiteUrl) throw new Error('preview.websiteUrl required');
  const state = load();
  const m = String(month || state.activeMonth || 'unknown');
  const key = urlKey(preview.websiteUrl);

  if (!state.previews[m]) state.previews[m] = {};
  state.previews[m][key] = slimPreview({ ...preview, isCustomEdited: true }, by);
  state.activeMonth = m;
  state.monthMeta[m] = {
    updatedAt: nowIso(),
    generatedBy: cleanOperator(by),
    count: Object.keys(state.previews[m]).length,
    bytes: Object.values(state.previews[m]).reduce((n, p) => n + (p.html || '').length, 0),
  };

  prune(state);
  pushActivity(state, {
    kind: 'preview-edit',
    month: m,
    by: cleanOperator(by),
    site: preview.websiteUrl,
    detail: `edited the preview for ${preview.websiteUrl}`,
  });
  save(state);
  broadcast({
    type: 'preview',
    seq: state.seq,
    month: m,
    websiteUrl: preview.websiteUrl,
    by: cleanOperator(by),
    at: nowIso(),
  });
  return { month: m, websiteUrl: preview.websiteUrl };
}

/**
 * Drop a month's previews — the content only.
 *
 * "Full refresh" promises that custom edits are lost. Clearing the browser's own
 * copy was not enough: the shared store is what every browser draws the "Edited"
 * badge and the edited body from, so the edit came straight back. This is the
 * one place that actually drops them.
 *
 * Sent status is deliberately NOT touched. It is the record of which reports
 * have already gone out, and clearing it would invite a duplicate send.
 */
export function clearPreviews({ month = null, by } = {}) {
  const s = load();
  const m = String(month || s.activeMonth || 'unknown');
  const all = Object.values(s.previews[m] || {});
  const removed = all.length;
  const dropped = all.filter((p) => p && p.isCustomEdited).length;

  delete s.previews[m];
  delete s.monthMeta[m];
  if (s.activeMonth === m) {
    s.activeMonth = Object.keys(s.previews).sort().pop() || null;
  }

  pushActivity(s, {
    kind: 'previews-cleared',
    month: m,
    by: cleanOperator(by),
    count: dropped,
    detail: `cleared ${removed} preview${removed === 1 ? '' : 's'}${dropped ? `, discarding ${dropped} custom edit${dropped === 1 ? '' : 's'}` : ''}`,
  });
  save(s);
  broadcast({
    type: 'previews',
    seq: s.seq,
    month: m,
    count: 0,
    total: 0,
    cleared: true,
    by: cleanOperator(by),
    at: nowIso(),
  });
  return { month: m, removed, dropped };
}

const SEND_STATES = new Set(['sending', 'sent', 'skipped', 'failed', 'dryrun']);

function activityFor(sendState, site, by, account, detail) {
  const who = cleanOperator(by);
  const acct = account ? ` (${account})` : '';
  if (sendState === 'sending') {
    return { kind: 'send-start', site, detail: `${who} is sending ${site}${acct}` };
  }
  if (sendState === 'sent') {
    return { kind: 'send-ok', site, detail: `✓ ${site} sent${acct}` };
  }
  if (sendState === 'skipped') {
    return { kind: 'send-skip', site, detail: `⏭ ${site} skipped — ${detail || 'already sent this month'}` };
  }
  if (sendState === 'dryrun') {
    return { kind: 'send-dry', site, detail: `🧪 ${site} dry run — no email sent` };
  }
  return { kind: 'send-fail', site, detail: `✗ ${site} failed${detail ? ` — ${detail}` : ''}` };
}

/** Record a per-site send transition and push it to every browser. */
export function recordSend({ month, websiteUrl, state: sendState, by, account, detail, channel } = {}) {
  if (!websiteUrl) return null;
  const next = SEND_STATES.has(sendState) ? sendState : 'failed';
  const s = load();
  const m = canonicalMonth(s, month);
  const key = urlKey(websiteUrl);

  if (!s.status[m]) s.status[m] = {};
  s.status[m][key] = {
    state: next,
    at: nowIso(),
    by: cleanOperator(by),
    account: account || '',
    detail: detail || '',
    channel: channel || 'email',
  };
  s.activeMonth = m;

  const act = activityFor(next, websiteUrl, by, account, detail);
  pushActivity(s, { month: m, by: cleanOperator(by), ...act });
  prune(s);
  saveSoon(s);

  const status = s.status[m][key];
  broadcast({ type: 'send', seq: s.seq, month: m, websiteUrl, status, activity: s.activity[0] });
  return status;
}

/** Clear one site's shared send status (operator retry after a failure). */
export function clearStatus({ month, websiteUrl } = {}) {
  const s = load();
  const m = canonicalMonth(s, month);
  const key = urlKey(websiteUrl);
  if (!s.status[m] || !s.status[m][key]) return false;
  delete s.status[m][key];
  saveSoon(s);
  broadcast({ type: 'status-cleared', month: m, websiteUrl });
  return true;
}

/**
 * Clear the shared board: every per-site status and the activity feed.
 * Previews are kept by default — this is "start a fresh run", not "throw away
 * the generated reports". `keepPreviews: false` also drops the HTML, which is
 * the only way to reclaim the space a large month uses.
 */
export function resetShared({ month = null, keepPreviews = true } = {}) {
  const s = load();
  if (month) {
    delete s.status[month];
    s.activity = s.activity.filter((a) => a.month !== month);
    if (!keepPreviews) {
      delete s.previews[month];
      delete s.monthMeta[month];
      if (s.activeMonth === month) {
        s.activeMonth = Object.keys(s.previews).sort().pop() || null;
      }
    }
  } else {
    s.status = {};
    s.activity = [];
    if (!keepPreviews) {
      s.previews = {};
      s.monthMeta = {};
      s.activeMonth = null;
    }
  }
  s.seq += 1;
  saveSoon(s);
  broadcast({ type: 'reset', seq: s.seq, month: month || null });
  return true;
}
