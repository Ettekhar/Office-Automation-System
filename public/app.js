// Maintenance Mailer Dashboard Frontend Logic

let currentOverview = null;
let allAccountConfigs = []; // fetched from /api/accounts
let generatedPreviews = new Map(); // websiteUrl -> { websiteUrl, contacts, matchedTab, subject, html, hasAdditionalIssues, hasPremiumPlugins, isCustomEdited, account, accountName, fromEmail }
let currentPreviewSite = null;
let currentFilter = 'all';
let selectedAccount = 'all';
let searchQuery = '';
let selectedSites = new Set(); // Set of websiteUrls selected via checkboxes
let sentHistory = []; // Array of { time, account, websiteUrl, to, subject, status, details, isDryRun }
let activeEditorTab = 'visual'; // 'visual' | 'html'
// Global send mode: 'email+clickup' | 'email' | 'clickup'
let globalSendMode = 'email+clickup';

// --- Shared live view -------------------------------------------------------
// See src/mailerShared.js. The generated previews, per-site send status and the
// activity feed live on the SERVER, so a colleague opening the same link sees
// this session instead of an empty dashboard. `?view=1` is the reviewer link:
// same visibility, send buttons disabled (a guard-rail, not a login).
let READ_ONLY = new URLSearchParams(location.search).get('view') === '1';
let sharedState = { previews: {}, status: {}, activity: [], monthMeta: {}, viewers: 0, activeMonth: null };
let sharedES = null;
let sharedConnection = 'connecting'; // connecting | live | reconnecting | offline | unsupported
let sharedRenderTimer = null;
let sharedRefreshTimer = null;
// When the shared state was last pulled successfully. Drives the "updated Xs
// ago" line, and lets the bar say "Auto-refreshing" when the SSE stream is down
// but the poll is still keeping this browser current.
let sharedLastUpdate = 0;
// Per-tab guards. The broadcast of a browser's OWN action comes back on the same
// stream as everyone else's changes, and must not be treated as one of them —
// otherwise saving an edit would immediately discard it, and running "Generate
// All Previews" would throw away the previews it just built.
let localEditEcho = { site: null, until: 0 };
let localGenerateEcho = 0;
// Stops "you have unsaved edits here" from re-firing on every poll for the same
// stale revision.
let lastStaleWarn = '';

// Stamped on every change to this file.
//
// A dashboard left open for days keeps running the code it loaded: the server
// serves the new script, but the page never asks for it again. That makes a
// shipped fix look like it did nothing — the bug is gone from the file and still
// on screen. checkForNewBuild() spots the mismatch and reloads on its own.
const APP_BUILD = 'build-2026-12-13-app-pw-status-7';
let buildCheckedAt = 0;
let buildReloading = false;

/** Is the operator mid-way through something a reload would throw away? */
function workInProgress() {
  const modalOpen = previewModal && !previewModal.classList.contains('hidden');
  const batchRunning = batchProgressView && !batchProgressView.classList.contains('hidden');
  const typedOpen = typedConfirmModal && !typedConfirmModal.classList.contains('hidden');
  return (modalOpen && previewEditorIsDirty()) || batchRunning || typedOpen || refreshInProgress;
}

/**
 * Reload once if this tab is running older code than the server now serves.
 * Waits for a quiet moment rather than yanking an unsaved edit or a send away.
 */
async function checkForNewBuild() {
  if (buildReloading) return;
  if (Date.now() - buildCheckedAt < 60_000) return;
  buildCheckedAt = Date.now();
  try {
    const res = await fetch('/app.js', { cache: 'no-store' });
    if (!res.ok) return;
    const served = await res.text();
    if (served.includes(APP_BUILD)) return; // this tab is current
    if (workInProgress()) {
      buildCheckedAt = Date.now() - 45_000; // busy: look again in ~15s
      return;
    }
    buildReloading = true;
    showToast('This dashboard was updated — reloading to the new version…');
    setTimeout(() => location.reload(), 1200);
  } catch {
    // Offline, or the file could not be read: just try again on the next tick.
  }
}

const OPERATOR_KEY = READ_ONLY ? 'mailer.reviewer' : 'mailer.operator';

function operatorName() {
  try {
    return (localStorage.getItem(OPERATOR_KEY) || '').trim() || (READ_ONLY ? 'Reviewer' : 'Operator');
  } catch {
    return READ_ONLY ? 'Reviewer' : 'Operator';
  }
}

function setOperatorName(name) {
  const clean = String(name || '').replace(/[<>"]/g, '').trim().slice(0, 40) || (READ_ONLY ? 'Reviewer' : 'Operator');
  try { localStorage.setItem(OPERATOR_KEY, clean); } catch {}
  return clean;
}

// Every request says who is driving this browser, and whether it is the
// read-only link. One patch instead of threading the value through every
// fetch() call in this file. The server writes these into the shared feed.
const nativeFetch = window.fetch.bind(window);
window.fetch = function sharedFetch(input, init) {
  const opts = init ? { ...init } : {};
  try {
    const headers = new Headers(opts.headers || {});
    headers.set('X-Operator', encodeURIComponent(operatorName()));
    if (READ_ONLY) headers.set('X-Viewer', '1');
    opts.headers = headers;
  } catch {}
  return nativeFetch(input, opts);
};

const sharedUrlKey = (u) => String(u || '').trim().toLowerCase().replace(/\/+$/, '');

function sharedMonthName() {
  if (currentOverview && currentOverview.selectedMonth && currentOverview.selectedMonth.name) {
    return currentOverview.selectedMonth.name;
  }
  return sharedState.activeMonth || null;
}

/** "September 26" for a raw sheet month header, when the server told us. */
function monthLabelFor(name) {
  const opts = (currentOverview && currentOverview.availableMonthOptions) || [];
  const hit = opts.find((o) => o.name === name);
  return (hit && hit.label) || name;
}

/**
 * Tell the other browsers which sheet column is being reported on.
 *
 * The month is a shared choice: the reviewer link follows it, so the two people
 * never sit on different months without noticing. The option value is the raw
 * header, which is also what every API resolves a month by.
 */
function publishSharedMonth(month) {
  if (READ_ONLY || !month) return;
  // Already the recorded choice — nothing to tell anyone.
  if (sharedState.activeMonth === month && sharedState.activeMonthChosen) return;
  fetch('/api/mailer/month', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ month }),
  })
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
    .then((out) => {
      if (!out || !out.ok) return;
      sharedState.activeMonth = out.month;
      sharedState.activeMonthChosen = true;
    })
    .catch((err) => console.warn('[shared] month switch not shared:', err.message));
}

/**
 * Put this browser on the shared reporting month. Runs once after the first
 * load — so a colleague opening the link lands on the operator's month instead
 * of the rightmost sheet column — and again each time the operator changes it.
 */
function followSharedMonth(month, announce = false) {
  if (!month) return;
  const current = monthSelect ? monthSelect.value : '';
  if (current === month) return;
  generatedPreviews.clear();
  selectedSites.clear();
  if (batchStatusBanner) batchStatusBanner.classList.add('hidden');
  updateActionButtons();
  if (announce) showToast(`Reporting month changed to ${monthLabelFor(month)}.`);
  loadOverview(month, selectedAccount);
}

// The shared month is adopted once, on the first load that has both the store's
// answer and a rendered overview. After that the viewer is free to look at
// another month locally until the operator moves again.
let sharedMonthAdopted = false;
function adoptSharedMonth() {
  if (sharedMonthAdopted || !currentOverview) return;
  // Nothing from the shared store yet — the next refresh tries again.
  if (sharedState.activeMonthChosen === undefined) return;
  sharedMonthAdopted = true;
  // No pick has ever been made, so the dashboard stays on the newest column in
  // the sheet (the server's default) instead of an old month with a bucket.
  if (!sharedState.activeMonthChosen) return;
  followSharedMonth(sharedState.activeMonth, false);
}

function sharedStatusFor(websiteUrl) {
  const m = sharedMonthName();
  const key = sharedUrlKey(websiteUrl);
  if (!m || !sharedState.status[m]) return null;
  return sharedState.status[m][key] || null;
}

function sharedPreviewFor(websiteUrl) {
  const m = sharedMonthName();
  const key = sharedUrlKey(websiteUrl);
  if (!m || !sharedState.previews[m]) return null;
  return sharedState.previews[m][key] || null;
}

/** Per-site badge for what the OTHER browser is doing right now. */
function sharedBadgeFor(websiteUrl) {
  const s = sharedStatusFor(websiteUrl);
  if (!s || !s.state) return '';
  const who = escapeHtml(s.by || 'Someone');
  const detail = escapeHtml(s.detail || '');
  if (s.state === 'sending') {
    return `<span class="badge badge-sharing" title="${detail}"><span class="shared-pulse"></span>Sending${s.by ? ` by ${who}` : ''}</span>`;
  }
  if (s.state === 'sent') {
    return `<span class="badge badge-shared-sent" title="${detail}">Sent${s.by ? ` by ${who}` : ''}</span>`;
  }
  if (s.state === 'skipped') {
    return `<span class="badge badge-shared-skip" title="${detail}">Skipped</span>`;
  }
  if (s.state === 'failed') {
    return `<span class="badge badge-shared-fail" title="${detail}">Failed</span>`;
  }
  if (s.state === 'dryrun') {
    return `<span class="badge badge-shared-dry" title="${detail}">Dry run</span>`;
  }
  return '';
}

/** True on the reviewer link: refuse a mutating action before it reaches the server. */
function blockIfReadOnly() {
  if (!READ_ONLY) return false;
  showToast('This is a read-only viewer link — sending is disabled.', 'error');
  return true;
}

/** Pull this site's HTML from the shared store (the reviewer often has none locally). */
async function fetchSharedPreview(websiteUrl) {
  const m = sharedMonthName();
  if (!m) return null;
  const meta = sharedPreviewFor(websiteUrl);
  if (!meta || !meta.hasHtml) return null;
  try {
    const res = await fetch(`/api/mailer/preview?month=${encodeURIComponent(m)}&websiteUrl=${encodeURIComponent(websiteUrl)}`);
    if (!res.ok) return null;
    const preview = await res.json();
    if (!preview.baseHtml) preview.baseHtml = preview.html;
    // Remember which revision of the shared copy this is, so a later broadcast
    // can tell whether the report on screen is out of date.
    preview.__sharedUpdatedAt = meta.updatedAt || null;
    generatedPreviews.set(websiteUrl, preview);
    return preview;
  } catch {
    return null;
  }
}

/** Has this browser typed anything into the open report that is not saved yet? */
function previewEditorIsDirty() {
  if (!currentPreviewSite) return false;
  const toText = (v) => (Array.isArray(v) ? v.join(', ') : (v || '')).trim();
  const htmlNow = ((rawHtmlTextarea && rawHtmlTextarea.value) || '').trim();
  const visualNow = (typeof visualEdited !== 'undefined' && visualEdited) ? (getVisualHtml() || '').trim() : '';
  return toText(editToInput && editToInput.value) !== toText(currentPreviewSite.contacts)
    || ((editSubjectInput && editSubjectInput.value) || '').trim() !== (currentPreviewSite.subject || '').trim()
    || (htmlNow !== '' && htmlNow !== (currentPreviewSite.html || '').trim())
    || (visualNow !== '' && visualNow !== (currentPreviewSite.html || '').trim());
}

/** Paint a preview object into the already-open modal, without reopening it. */
function applyPreviewToModal(preview) {
  currentPreviewSite = preview;
  // A fresh revision is being applied, so any pending live edit is superseded.
  if (typeof visualEdited !== 'undefined') visualEdited = false;
  if (editSubjectInput) editSubjectInput.value = preview.subject || '';
  if (editToInput) editToInput.value = Array.isArray(preview.contacts) ? preview.contacts.join(', ') : (preview.contacts || '');
  if (rawHtmlTextarea) rawHtmlTextarea.value = preview.html || '';
  if (previewIframe) previewIframe.srcdoc = preview.html || '';
  if (modalEditedTag) modalEditedTag.classList.toggle('hidden', !preview.isCustomEdited);
}

/**
 * Keep the open report in step with the shared copy.
 *
 * Whoever else changed this report — a colleague on the viewer link, or the
 * operator in their other browser — the body on screen should follow, rather
 * than making them close and reopen it. Never fires for this browser's own save,
 * and never overwrites typing that has not been saved yet.
 */
async function refreshOpenPreviewFromShared() {
  if (!currentPreviewSite || !currentPreviewSite.websiteUrl) return;

  const url = currentPreviewSite.websiteUrl;
  const meta = sharedPreviewFor(url);
  if (!meta || !meta.hasHtml) return;
  // Only act when the shared copy provably moved on. A preview written by an
  // older build carries no revision stamp; with nothing to compare, a refresh
  // could claim a change that never happened.
  if (!meta.updatedAt) return;
  if (currentPreviewSite.__sharedUpdatedAt === meta.updatedAt) return;

  // This browser's own save, seen again through a poll. Adopt the new revision
  // stamp and leave the object — and the merge bookkeeping it carries — alone.
  if (localEditEcho.site === sharedUrlKey(url) && Date.now() < localEditEcho.until) {
    currentPreviewSite.__sharedUpdatedAt = meta.updatedAt;
    return;
  }

  if (previewEditorIsDirty()) {
    const warnKey = `${sharedUrlKey(url)}:${meta.updatedAt}`;
    if (lastStaleWarn !== warnKey) {
      lastStaleWarn = warnKey;
      showToast(`Someone updated ${url}, and you have unsaved edits here — reopen it to see theirs.`, 'error');
    }
    return;
  }
  lastStaleWarn = '';

  const fresh = await fetchSharedPreview(url);
  if (!fresh) return;
  const toText = (v) => (Array.isArray(v) ? v.join(', ') : (v || '')).trim();
  const changed = toText(fresh.contacts) !== toText(currentPreviewSite.contacts)
    || (fresh.subject || '') !== (currentPreviewSite.subject || '')
    || (fresh.html || '') !== (currentPreviewSite.html || '');
  applyPreviewToModal(fresh);
  // A newer revision stamp with an identical body is not news. Announce nothing
  // rather than claim an update that would be invisible on screen.
  if (!changed) return;
  const who = meta.generatedBy && meta.generatedBy !== operatorName() ? `${meta.generatedBy} ` : 'Someone ';
  showToast(`${who}updated this report — showing the latest version.`);
}

/**
 * Make sure what actually goes out is what everyone last approved.
 *
 * A colleague on the viewer link can edit a report, and this browser would
 * otherwise still hold its own earlier copy — so the send would quietly go out
 * with the old body. Pull the shared copy whenever it is newer.
 */
async function hydratePreviewsFromShared(previews) {
  for (const item of Array.isArray(previews) ? previews : []) {
    if (!item || !item.websiteUrl) continue;
    const meta = sharedPreviewFor(item.websiteUrl);
    if (!meta || !meta.hasHtml || !meta.updatedAt) continue;
    if (item.__sharedUpdatedAt === meta.updatedAt) continue;
    const fresh = await fetchSharedPreview(item.websiteUrl);
    if (!fresh) continue;
    item.subject = fresh.subject;
    item.contacts = fresh.contacts;
    item.html = fresh.html;
    item.__sharedUpdatedAt = fresh.__sharedUpdatedAt;
  }
}

/**
 * Fill the "share this link" field with the current public read-only address.
 *
 * The tunnel URL changes on every restart, including a watchdog restart, so
 * this is refreshed on a timer instead of captured once at boot. With no public
 * address the field stays visibly empty rather than offering a localhost link
 * that would point a colleague at their own machine.
 */
async function refreshViewerLink() {
  const input = document.getElementById('viewerLinkInput');
  if (!input) return null;

  const copyBtn = document.getElementById('sharedCopyLinkBtn');
  const openBtn = document.getElementById('sharedOpenLinkBtn');
  // If this page is already being served on the public host, that origin works.
  const publicOrigin = /^https?:$/.test(location.protocol)
    && !/^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname);

  let base = null;
  try {
    const res = await fetch('/api/tunnel/status', { cache: 'no-store' });
    const data = await res.json();
    const url = data && data.url ? String(data.url) : '';
    // Never hand out the API host: that is the address the tunnel asks, not the
    // one it serves.
    if (url && !/^https?:\/\/api\./i.test(url)) base = url.replace(/\/+$/, '');
  } catch {
    // Fall through to the page's own origin.
  }
  if (!base && publicOrigin) base = location.origin.replace(/\/+$/, '');

  const link = base ? `${base}/index.html?view=1` : '';
  if (input.value !== link) input.value = link;
  input.classList.toggle('is-missing', !link);
  input.placeholder = link ? 'Read-only link for your colleague' : 'No public link yet — the tunnel is down';
  if (copyBtn) copyBtn.disabled = !link;
  if (openBtn) openBtn.disabled = !link;
  return link || null;
}

function timeAgoShort(iso) {
  const t = Date.parse(iso);
  if (!t) return '';
  const secs = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (secs < 10) return 'just now';
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Date(t).toLocaleDateString();
}

function sharedActivityLine(item) {
  if (!item) return '';
  const who = item.by ? `${item.by} ` : '';
  switch (item.kind) {
    case 'send-start': return `${who}is sending ${item.site || 'a site'}`;
    case 'send-ok': return `${item.site || 'a site'} sent`;
    case 'send-skip': return `${item.site || 'a site'} skipped`;
    case 'send-fail': return `${item.site || 'a site'} failed`;
    case 'send-dry': return `${item.site || 'a site'} dry run`;
    case 'previews': return `${who}generated ${item.count || 0} previews`;
    case 'preview-edit': return `${who}edited the preview for ${item.site || 'a site'}`;
    default: return item.detail || '';
  }
}

function renderSharedFeed() {
  const feed = document.getElementById('sharedFeed');
  if (!feed) return;
  const items = (sharedState.activity || []).slice(0, 40);
  if (!items.length) {
    feed.innerHTML = '<div class="shared-feed-empty">Nothing has happened yet. Generate previews or send a report and it will appear here.</div>';
    return;
  }
  feed.innerHTML = items.map((a) => `
    <div class="shared-feed-row shared-feed-${escapeHtml(a.kind || 'info')}">
      <span class="shared-feed-time">${escapeHtml(timeAgoShort(a.at))}</span>
      <span class="shared-feed-text">${escapeHtml(sharedActivityLine(a))}</span>
    </div>
  `).join('');
}

function renderSharedBar() {
  const dot = document.getElementById('sharedDot');
  const label = document.getElementById('sharedLabel');
  const viewers = document.getElementById('sharedViewers');
  const lastEl = document.getElementById('sharedLastActivity');
  if (!label) return;

  const map = {
    live: ['live', 'Live shared view'],
    polling: ['connecting', 'Auto-refreshing'],
    connecting: ['connecting', 'Connecting to shared view...'],
    reconnecting: ['connecting', 'Reconnecting...'],
    offline: ['offline', 'Shared view offline'],
    unsupported: ['offline', 'Auto-refreshing (live stream unsupported)'],
  };
  // A dead SSE stream does not mean stale data: the 15s poll still lands. Say
  // so, otherwise a red dot next to obviously-fresh content reads as broken.
  const freshHttp = sharedLastUpdate && Date.now() - sharedLastUpdate < 45_000;
  let connKey = sharedConnection;
  if (connKey !== 'live' && freshHttp) connKey = 'polling';
  if (connKey === 'unsupported' && freshHttp) connKey = 'polling';
  const state = map[connKey] || map.connecting;
  if (dot) dot.className = `shared-dot ${state[0]}`;
  label.textContent = state[1];

  const updated = document.getElementById('sharedUpdated');
  if (updated) {
    if (!sharedLastUpdate) {
      updated.textContent = '';
    } else {
      const ago = Math.max(0, Math.round((Date.now() - sharedLastUpdate) / 1000));
      updated.textContent = `updated ${ago < 10 ? 'just now' : `${timeAgoShort(new Date(sharedLastUpdate).toISOString())}`}`;
      updated.classList.toggle('stale', ago > 60);
      updated.title = `Shared view last refreshed at ${new Date(sharedLastUpdate).toLocaleTimeString()}`
        + (connKey === 'live' ? ' (live stream)' : ' (auto-refresh every 15s)');
    }
  }

  if (viewers) {
    const n = Number(sharedState.viewers) || 0;
    viewers.textContent = n > 1 ? `${n} watching` : (n === 1 ? '1 watching' : '');
  }

  const last = (sharedState.activity || [])[0];
  if (lastEl) {
    lastEl.textContent = last ? `${timeAgoShort(last.at)} — ${sharedActivityLine(last)}` : 'No activity yet';
    lastEl.title = last ? (last.detail || '') : '';
  }

  const feed = document.getElementById('sharedFeed');
  if (feed && !feed.classList.contains('hidden')) renderSharedFeed();
}

// Live SMTP App-Password health for the sending accounts (CW / RM), shown next
// to the shared-view status. Uses /api/mailer/health — a non-sending login check.
let smtpHealthState = null;
async function refreshSmtpHealth() {
  const badge = document.getElementById('smtpHealthBadge');
  if (!badge) return;
  try {
    const res = await fetch('/api/mailer/health', { cache: 'no-store' });
    const data = await res.json();
    smtpHealthState = data;
    renderSmtpHealthBadge();
  } catch {
    badge.className = 'shared-health';
    badge.textContent = 'App password: ?';
    badge.title = 'Could not reach the SMTP health check.';
  }
}
function renderSmtpHealthBadge() {
  const badge = document.getElementById('smtpHealthBadge');
  if (!badge || !smtpHealthState) return;
  const entries = Object.entries(smtpHealthState.accounts || {});
  const bad = entries.filter(([, a]) => !a || a.ok !== true);
  if (smtpHealthState.ok && !bad.length) {
    badge.className = 'shared-health ok';
    badge.textContent = 'App password: live';
    badge.title = entries.map(([k, a]) => `${k}: ${a.user || ''} — login OK`).join('\n')
      + '\n\nClick to open Mailer Settings.';
  } else {
    badge.className = 'shared-health bad';
    badge.textContent = 'App password: invalid';
    badge.title = (bad.map(([k, a]) => `${k}: ${(a && a.error) || 'login failed'}`).join('\n')
      || 'An SMTP App Password was rejected.') + '\n\nClick to open Mailer Settings and paste a new one.';
  }
}

function scheduleSharedRender() {
  clearTimeout(sharedRenderTimer);
  sharedRenderTimer = setTimeout(() => {
    renderSharedBar();
    if (currentOverview) {
      renderSitesTable();
      renderStats();
    }
  }, 120);
}

function scheduleSharedRefresh() {
  clearTimeout(sharedRefreshTimer);
  sharedRefreshTimer = setTimeout(refreshSharedState, 250);
}

let _sharedRefreshing = false;
async function refreshSharedState() {
  if (_sharedRefreshing) return;
  _sharedRefreshing = true;
  try {
    const res = await fetch('/api/mailer/state', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const prevSeq = sharedState.seq;
    // Only re-render the (heavy) table when something actually changed, so the
    // faster poll below does not flicker or reset scroll on every tick.
    const seqChanged = data.seq === undefined || data.seq !== prevSeq;
    sharedState = {
      ...sharedState,
      ...data,
      previews: data.previews || {},
      status: data.status || {},
      activity: data.activity || [],
    };
    sharedLastUpdate = Date.now();
    if (sharedConnection !== 'live' && sharedES && sharedES.readyState === EventSource.OPEN) {
      sharedConnection = 'live';
    }
    renderSharedBar();
    if (currentOverview && seqChanged) {
      renderSitesTable();
      renderStats();
    }
    // Deliberately last: the open report can only be brought in line with the
    // shared copy once the new revision stamp has actually been fetched. Doing
    // it earlier means comparing against the stale stamp and giving up.
    refreshOpenPreviewFromShared();
    // A browser that started with no sheet data yet still has to land on the
    // month the operator is reporting on.
    adoptSharedMonth();
    // Also confirm this tab is still running the current build.
    checkForNewBuild();
  } catch (err) {
    console.warn('[shared] state load failed:', err.message);
    if (sharedConnection === 'live') sharedConnection = 'reconnecting';
    renderSharedBar();
  } finally {
    _sharedRefreshing = false;
  }
}

function handleSharedEvent(msg) {
  if (!msg || !msg.type) return;

  if (msg.type === 'hello') {
    sharedConnection = 'live';
    if (typeof msg.viewers === 'number') sharedState.viewers = msg.viewers;
    renderSharedBar();
    return;
  }

  if (msg.type === 'viewers') {
    sharedState.viewers = Number(msg.viewers) || 0;
    if (Array.isArray(msg.people)) sharedState.people = msg.people;
    renderSharedBar();
    return;
  }

  if (msg.type === 'send' && msg.month && msg.websiteUrl) {
    if (!sharedState.status[msg.month]) sharedState.status[msg.month] = {};
    sharedState.status[msg.month][sharedUrlKey(msg.websiteUrl)] = msg.status;
    if (msg.activity) {
      sharedState.activity = [msg.activity, ...(sharedState.activity || []).filter((a) => a.id !== msg.activity.id)].slice(0, 80);
    }
    scheduleSharedRender();
    return;
  }

  if (msg.type === 'status-cleared' && msg.month && msg.websiteUrl) {
    if (sharedState.status[msg.month]) delete sharedState.status[msg.month][sharedUrlKey(msg.websiteUrl)];
    scheduleSharedRender();
    return;
  }

  if (msg.type === 'reset') {
    scheduleSharedRefresh();
    return;
  }

  if (msg.type === 'month' && msg.month) {
    // The operator moved the shared reporting month; everyone follows. A change
    // this browser made itself is already on screen, and followSharedMonth()
    // ignores it because the select already holds that value.
    sharedState.activeMonth = msg.month;
    followSharedMonth(msg.month, true);
    return;
  }

  if (msg.type === 'previews') {
    // Someone regenerated the month. Every cached copy this browser holds is now
    // potentially out of date, and the open report must follow too. Skipped for
    // the tab that just ran the generate: its cache IS the freshly built set,
    // and clearing it would leave nothing to send.
    if (Date.now() > localGenerateEcho) generatedPreviews.clear();
    refreshSharedState();
    return;
  }

  if (msg.type === 'preview') {
    const key = sharedUrlKey(msg.websiteUrl);
    // This browser's own save echoes back on the same stream. Ignore it, or the
    // preview that was just saved would be thrown away a moment later.
    if (localEditEcho.site && localEditEcho.site === key && Date.now() < localEditEcho.until) {
      localEditEcho = { site: null, until: 0 };
      return;
    }
    // Drop the cached copy for EVERY browser, not just the one with the modal
    // open. This per-browser cache is what openPreviewModal reads first, which
    // is exactly why the "Edited" badge appeared instantly while reopening the
    // report still showed the old body. refreshSharedState() then re-fetches the
    // metadata and, as its final step, pulls any open report onto the new
    // revision — the metadata has to arrive before that comparison can be made.
    generatedPreviews.delete(msg.websiteUrl);
    refreshSharedState();
    return;
  }
}

function connectSharedEvents() {
  if (!window.EventSource) {
    sharedConnection = 'unsupported';
    renderSharedBar();
    return;
  }
  try { if (sharedES) sharedES.close(); } catch {}
  const qs = new URLSearchParams({ name: operatorName() });
  if (READ_ONLY) qs.set('viewer', '1');
  const es = new EventSource(`/api/mailer/events?${qs.toString()}`);
  sharedES = es;
  sharedConnection = 'connecting';
  renderSharedBar();

  es.onopen = () => {
    sharedConnection = 'live';
    renderSharedBar();
    // Catch anything that happened between the initial fetch and this connect.
    scheduleSharedRefresh();
  };
  es.onmessage = (ev) => {
    let msg = null;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleSharedEvent(msg);
  };
  es.onerror = () => {
    sharedConnection = es.readyState === EventSource.CLOSED ? 'offline' : 'reconnecting';
    renderSharedBar();
    // EventSource auto-reconnects on transient errors; this rescues a fully
    // CLOSED stream (e.g. a proxy dropped it) in seconds, not a minute.
    if (es.readyState === EventSource.CLOSED) {
      setTimeout(() => { if (sharedES === es) connectSharedEvents(); }, 4_000);
    }
  };
}

function applyReadOnlyMode() {
  if (!READ_ONLY) return;
  document.body.classList.add('read-only');
  const banner = document.getElementById('readOnlyBanner');
  if (banner) banner.classList.remove('hidden');
  const label = document.getElementById('operatorLabel');
  if (label) label.textContent = 'You are:';
  // The send buttons are gone, so "Ready to send" would be a lie.
  const status = document.getElementById('modalStatusText');
  if (status) status.textContent = 'Editing only — the operator sends';
}

function bootSharedView() {
  applyReadOnlyMode();

  const input = document.getElementById('operatorNameInput');
  if (input) {
    input.value = operatorName();
    const save = () => {
      const name = setOperatorName(input.value);
      input.value = name;
      showToast(`You are "${name}" in the shared view.`);
      connectSharedEvents();
    };
    input.addEventListener('change', save);
    input.addEventListener('blur', () => { if (input.value.trim() !== operatorName()) save(); });
  }

  const toggle = document.getElementById('sharedFeedToggle');
  const feed = document.getElementById('sharedFeed');
  if (toggle && feed) {
    toggle.addEventListener('click', () => {
      const willShow = feed.classList.contains('hidden');
      feed.classList.toggle('hidden', !willShow);
      toggle.textContent = willShow ? 'Hide activity' : 'Activity';
      if (willShow) renderSharedFeed();
    });
  }

  const copyBtn = document.getElementById('sharedCopyLinkBtn');
  const openBtn = document.getElementById('sharedOpenLinkBtn');
  const viewerLinkInput = document.getElementById('viewerLinkInput');

  if (!READ_ONLY) {
    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        const link = viewerLinkInput ? viewerLinkInput.value.trim() : '';
        if (!link) {
          showToast('No public link yet — the tunnel is down. Copy again once it is back.', 'error');
          return;
        }
        const restore = () => { copyBtn.textContent = 'Copy link'; };
        try {
          await navigator.clipboard.writeText(link);
          copyBtn.textContent = 'Copied!';
          setTimeout(restore, 2500);
          showToast('Viewer link copied — send it to your colleague.');
        } catch {
          // Clipboard blocked (insecure origin or denied permission): the field
          // is selectable, so hand the link over instead of losing it.
          if (viewerLinkInput) { viewerLinkInput.focus(); viewerLinkInput.select(); }
          window.prompt('Send this read-only link to your colleague:', link);
        }
      });
    }

    if (openBtn) {
      openBtn.addEventListener('click', () => {
        const link = viewerLinkInput ? viewerLinkInput.value.trim() : '';
        if (!link) {
          showToast('No public link yet — the tunnel is down.', 'error');
          return;
        }
        window.open(link, '_blank', 'noopener');
      });
    }

    refreshViewerLink();
    // The tunnel URL changes on every restart, so keep the field honest.
    setInterval(refreshViewerLink, 30_000);
  }

  refreshSharedState();
  connectSharedEvents();
  refreshSmtpHealth();
  setInterval(refreshSmtpHealth, 60_000);
  // Clicking the App-password badge opens Mailer Settings in the dashboard, where
  // the SMTP App Password can be replaced.
  const smtpBadge = document.getElementById('smtpHealthBadge');
  if (smtpBadge) smtpBadge.addEventListener('click', () => {
    window.open('/master', '_blank', 'noopener');
    showToast('Opened the dashboard — go to Administration → Mailer Settings to update the SMTP App Password.');
  });

  // EventSource reconnects by itself; this only rescues a permanently CLOSED
  // stream (e.g. the server was down when the tab opened).
  setInterval(() => {
    if (sharedES && sharedES.readyState === EventSource.CLOSED) connectSharedEvents();
  }, 15_000);

  // The SSE stream is the fast path, but a tunnel/buffering proxy can silently
  // hold or drop it. This poll is the guarantee of freshness: short enough that
  // the other person's edit lands within a few seconds even with a dead stream.
  // Table re-renders are gated on a seq change, so polling this often is cheap.
  setInterval(() => {
    if (document.hidden) return;
    refreshSharedState();
  }, 5_000);

  // While a report editor is open, follow the shared copy even faster so a
  // colleague's edit appears in the open modal without closing and reopening it.
  setInterval(() => {
    if (document.hidden || !currentPreviewSite) return;
    refreshSharedState();
  }, 3_000);

  // Coming back to the tab (focus / page show / visibility) refreshes instantly
  // instead of waiting for the next tick.
  const refreshOnReturn = () => { if (!document.hidden) { refreshSharedState(); refreshSmtpHealth(); } };
  document.addEventListener('visibilitychange', refreshOnReturn);
  window.addEventListener('focus', refreshOnReturn);
  window.addEventListener('pageshow', refreshOnReturn);

  // Keeps "updated just now / 2m ago" honest between refreshes.
  setInterval(renderSharedBar, 5_000);
}


// --- Single-flight send latch -------------------------------------------
// One bulk send at a time, whichever button started it. The server refuses
// repeats as well; this stops the UI from even starting a second run while the
// first is still working, and disables the send buttons while it does.
let sendLock = false;
let sendLockSafety = null;

function acquireSendLock() {
  if (sendLock) {
    showToast('A send is already running — finish or cancel it first.', 'error');
    return false;
  }
  sendLock = true;
  // Safety net: never leave the button wedged if a handler throws.
  clearTimeout(sendLockSafety);
  sendLockSafety = setTimeout(() => { sendLock = false; }, 30 * 60 * 1000);
  return true;
}

function releaseSendLock() {
  sendLock = false;
  clearTimeout(sendLockSafety);
}


// DOM Elements
const workspaceSelect = document.getElementById('workspaceSelect');
const monthSelect = document.getElementById('monthSelect');
const refreshBtn = document.getElementById('refreshBtn');
const generateAllBtn = document.getElementById('generateAllBtn');
const sendRemainingBtn = document.getElementById('sendRemainingBtn');
const sendSelectedBtn = document.getElementById('sendSelectedBtn');
const selectedCountText = document.getElementById('selectedCountText');

// Stat Elements
const statTotalSites = document.getElementById('statTotalSites');
const statActive = document.getElementById('statActive');
const statReady = document.getElementById('statReady');
const statInProgress = document.getElementById('statInProgress');
const statGenerated = document.getElementById('statGenerated');
const statSent = document.getElementById('statSent');

// Counts
const countAll = document.getElementById('countAll');
const countReady = document.getElementById('countReady');
const countUnsent = document.getElementById('countUnsent');
const countSent = document.getElementById('countSent');
const countInProgress = document.getElementById('countInProgress');
const countInactive = document.getElementById('countInactive');

// Table & Search
const sitesTableBody = document.getElementById('sitesTableBody');
const searchInput = document.getElementById('searchInput');
const filterTabs = document.querySelectorAll('.filter-tab');
const selectAllCheckbox = document.getElementById('selectAllCheckbox');
const selectionBar = document.getElementById('selectionBar');
const selectionText = document.getElementById('selectionText');
const selectUnsentBtn = document.getElementById('selectUnsentBtn');
const clearSelectionBtn = document.getElementById('clearSelectionBtn');

// Banner
const batchStatusBanner = document.getElementById('batchStatusBanner');
const bannerSendBtn = document.getElementById('bannerSendBtn');
const bannerReadyCount = document.getElementById('bannerReadyCount');

// History Table
const historyTableBody = document.getElementById('historyTableBody');
const historyCountBadge = document.getElementById('historyCountBadge');

// Preview Modal Elements
const previewModal = document.getElementById('previewModal');
const closeModalBtn = document.getElementById('closeModalBtn');
const modalSiteTitle = document.getElementById('modalSiteTitle');
const modalAccountTag = document.getElementById('modalAccountTag');
const modalTabTag = document.getElementById('modalTabTag');
const modalPremiumTag = document.getElementById('modalPremiumTag');
const modalIssuesTag = document.getElementById('modalIssuesTag');
const modalEditedTag = document.getElementById('modalEditedTag');
const modalNoTableTag = document.getElementById('modalNoTableTag');
const editToInput = document.getElementById('editToInput');
const editSubjectInput = document.getElementById('editSubjectInput');
const tabVisualPreview = document.getElementById('tabVisualPreview');
const tabHtmlEditor = document.getElementById('tabHtmlEditor');
const applyHtmlBtn = document.getElementById('applyHtmlBtn');
const previewFrameContainer = document.getElementById('previewFrameContainer');
const htmlEditorContainer = document.getElementById('htmlEditorContainer');
const previewIframe = document.getElementById('previewIframe');
const rawHtmlTextarea = document.getElementById('rawHtmlTextarea');
const modalSaveCustomBtn = document.getElementById('modalSaveCustomBtn');
const modalSendSingleBtn = document.getElementById('modalSendSingleBtn');
const modalSendConfirmBar = document.getElementById('modalSendConfirmBar');
const modalSendConfirmLabel = document.getElementById('modalSendConfirmLabel');
const modalSendConfirmInput = document.getElementById('modalSendConfirmInput');
const modalSendConfirmGoBtn = document.getElementById('modalSendConfirmGoBtn');
const modalSendCancelBtn = document.getElementById('modalSendCancelBtn');
const typedConfirmModal = document.getElementById('typedConfirmModal');
const typedConfirmTitle = document.getElementById('typedConfirmTitle');
const typedConfirmMessage = document.getElementById('typedConfirmMessage');
const typedConfirmList = document.getElementById('typedConfirmList');
const typedConfirmInput = document.getElementById('typedConfirmInput');
const typedConfirmGoBtn = document.getElementById('typedConfirmGoBtn');
const typedConfirmCancelBtn = document.getElementById('typedConfirmCancelBtn');
const closeTypedConfirmBtn = document.getElementById('closeTypedConfirmBtn');
/** Validated single-send payload waiting for the typed confirmation. */
let pendingSingleSend = null;

// Batch Modal Elements
const batchModal = document.getElementById('batchModal');
const batchModalTitle = document.getElementById('batchModalTitle');
const closeBatchModalBtn = document.getElementById('closeBatchModalBtn');
const cancelBatchBtn = document.getElementById('cancelBatchBtn');
const confirmBatchSendBtn = document.getElementById('confirmBatchSendBtn');
const batchConfirmView = document.getElementById('batchConfirmView');
const batchProgressView = document.getElementById('batchProgressView');
const batchCountConfirm = document.getElementById('batchCountConfirm');
const batchMonthConfirm = document.getElementById('batchMonthConfirm');
const batchAccountBreakdown = document.getElementById('batchAccountBreakdown');
const batchDryRunCheckbox = document.getElementById('batchDryRunCheckbox');
const batchConfirmInput = document.getElementById('batchConfirmInput');
const batchProgressBar = document.getElementById('batchProgressBar');
const batchProgressText = document.getElementById('batchProgressText');
const batchProgressPercent = document.getElementById('batchProgressPercent');
const batchLogBox = document.getElementById('batchLogBox');

const toast = document.getElementById('toast');

// SMTP Info Bar
const smtpInfoAccounts = document.getElementById('smtpInfoAccounts');

// From selector (in preview modal)
const editFromSelect = document.getElementById('editFromSelect');
const editFromDetails = document.getElementById('editFromDetails');

// ClickUp Sync Elements
const clickupSyncPanel = document.getElementById('clickupSyncPanel');
const clickupTaskStatusBadge = document.getElementById('clickupTaskStatusBadge');
const viewAllAmsBtn = document.getElementById('viewAllAmsBtn');
const refreshClickUpBtn = document.getElementById('refreshClickUpBtn');
const cuTaskId = document.getElementById('cuTaskId');
const cuTaskExternalLink = document.getElementById('cuTaskExternalLink');
const cuLiveStatusPill = document.getElementById('cuLiveStatusPill');
const cuTargetStatusPill = document.getElementById('cuTargetStatusPill');
const cuStatusArrow = document.getElementById('cuStatusArrow');
const cuAmName = document.getElementById('cuAmName');
const cuAmResolvedBadge = document.getElementById('cuAmResolvedBadge');
const cuSafetyGuardBadge = document.getElementById('cuSafetyGuardBadge');
const cuCommentPreviewText = document.getElementById('cuCommentPreviewText');
const cuLiveFeedbackBanner = document.getElementById('cuLiveFeedbackBanner');
const optSendEmail = document.getElementById('optSendEmail');
const optSyncClickUp = document.getElementById('optSyncClickUp');
const modalSendBtnLabel = document.getElementById('modalSendBtnLabel');
const modalSyncClickUpOnlyBtn = document.getElementById('modalSyncClickUpOnlyBtn');

// AM Directory Modal Elements
const amDirectoryModal = document.getElementById('amDirectoryModal');
const closeAmModalBtn = document.getElementById('closeAmModalBtn');
const closeAmModalBottomBtn = document.getElementById('closeAmModalBottomBtn');
const amSearchInput = document.getElementById('amSearchInput');
const amDirectoryTableBody = document.getElementById('amDirectoryTableBody');
const amCountBadge = document.getElementById('amCountBadge');
let cachedAccountManagers = null;
let currentClickUpPreview = null;

// ClickUp Bulk Bar Elements
const cuBulkBar = document.getElementById('cuBulkBar');
const cuBulkTaskCount = document.getElementById('cuBulkTaskCount');
const cuLoadPreviewBtn = document.getElementById('cuLoadPreviewBtn');
const cuPreviewReadyBadge = document.getElementById('cuPreviewReadyBadge');
const cuSendAllClickUpBtn = document.getElementById('cuSendAllClickUpBtn');
const cuSendSelectedClickUpBtn = document.getElementById('cuSendSelectedClickUpBtn');
const cuSyncSelectedCount = document.getElementById('cuSyncSelectedCount');

// Two orphaned handler blocks near the end of this file still reference these
// names, but the buttons they describe no longer exist: "Send All to ClickUp"
// and "Send Selected" are both wired through cuSendAllClickUpBtn /
// cuSendSelectedClickUpBtn above (they open the preview modal). Without these
// declarations the script dies at that point with a ReferenceError, which
// silently killed EVERY handler defined after it — including bootSharedView().
const cuSyncSelectedBtn = null;
const cuSyncAllBtn = null;
const cuModeBtns = document.querySelectorAll('.cu-mode-btn');
// ClickUp Bulk Preview Modal Elements
const cuBulkPreviewModal = document.getElementById('cuBulkPreviewModal');
const closeCuBulkModalBtn = document.getElementById('closeCuBulkModalBtn');
const cuBulkCancelBtn = document.getElementById('cuBulkCancelBtn');
const cuBulkSendBtn = document.getElementById('cuBulkSendBtn');
const cuBulkSendBtnLabel = document.getElementById('cuBulkSendBtnLabel');
const cuBulkPreviewLoading = document.getElementById('cuBulkPreviewLoading');
const cuBulkPreviewTable = document.getElementById('cuBulkPreviewTable');
const cuBulkPreviewTableBody = document.getElementById('cuBulkPreviewTableBody');
const cuBulkPreviewCount = document.getElementById('cuBulkPreviewCount');
const cuBulkReadyCount = document.getElementById('cuBulkReadyCount');
const cuBulkWarningCount = document.getElementById('cuBulkWarningCount');
const cuBulkNoTaskCount = document.getElementById('cuBulkNoTaskCount');
const cuBulkSkippedCount = document.getElementById('cuBulkSkippedCount');
const cuBulkSelectAll = document.getElementById('cuBulkSelectAll');
const cuBulkSendModeTag = document.getElementById('cuBulkSendModeTag');
const cuBulkDryRunTag = document.getElementById('cuBulkDryRunTag');
const cuBulkLoadingLabel = document.getElementById('cuBulkLoadingLabel');
// Store previewed ClickUp data for the send step
let cuBulkPreviewData = []; // Array of { site, previewResult, selected }

// --- Fetch All Account Configs (SMTP sender info) ---
async function fetchAccounts() {
  try {
    const res = await fetch('/api/accounts');
    if (!res.ok) return;
    const data = await res.json();
    allAccountConfigs = data.accounts || [];
    renderSmtpInfoBar();
    populateFromSelect();
  } catch (e) {
    console.warn('Could not load account configs:', e);
  }
}

function renderSmtpInfoBar() {
  if (!smtpInfoAccounts || allAccountConfigs.length === 0) return;

  // "All" pill first
  const allActive = !selectedAccount || selectedAccount === 'all';
  let html = `
    <button class="smtp-account-pill smtp-filter-pill pill-all ${allActive ? 'pill-active' : ''}" data-filter-account="all" title="Show all workspaces">
      <span class="pill-name">All</span>
      <span class="pill-email">Both workspaces</span>
    </button>
    <span class="smtp-info-divider" style="height:16px;"></span>
  `;

  html += allAccountConfigs.map((a) => {
    const cls = a.key.toLowerCase();
    const isActive = selectedAccount === a.key;
    return `
      <button class="smtp-account-pill smtp-filter-pill pill-${cls} ${isActive ? 'pill-active' : ''}" data-filter-account="${escapeHtml(a.key)}" title="Filter to ${escapeHtml(a.name)} only">
        <span class="pill-name">${escapeHtml(a.key)}</span>
        <span class="smtp-info-divider"></span>
        <span class="pill-email">${escapeHtml(a.fromName)} &lt;${escapeHtml(a.fromEmail)}&gt;</span>
        <span class="smtp-info-divider"></span>
        <span class="pill-host">${escapeHtml(a.smtpHost)}:${a.smtpPort}</span>
      </button>
    `;
  }).join('');

  smtpInfoAccounts.innerHTML = html;

  // Wire up click handlers
  smtpInfoAccounts.querySelectorAll('.smtp-filter-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      const filterKey = btn.getAttribute('data-filter-account');
      selectedAccount = filterKey;
      if (workspaceSelect) workspaceSelect.value = filterKey;
      generatedPreviews.clear();
      selectedSites.clear();
      batchStatusBanner.classList.add('hidden');
      updateActionButtons();
      updateSmtpInfoBarActive();
      loadOverview(monthSelect ? monthSelect.value : null, selectedAccount);
    });
  });
}

function updateSmtpInfoBarActive() {
  if (!smtpInfoAccounts) return;
  smtpInfoAccounts.querySelectorAll('.smtp-filter-pill').forEach((btn) => {
    const key = btn.getAttribute('data-filter-account');
    const isActive = key === selectedAccount || (key === 'all' && (!selectedAccount || selectedAccount === 'all'));
    btn.classList.toggle('pill-active', isActive);
  });
}

function populateFromSelect(preferredKey = null) {
  if (!editFromSelect || allAccountConfigs.length === 0) return;
  const prev = preferredKey || editFromSelect.value;
  editFromSelect.innerHTML = allAccountConfigs.map((a) =>
    `<option value="${escapeHtml(a.key)}">${escapeHtml(a.key)} — ${escapeHtml(a.fromName)} &lt;${escapeHtml(a.fromEmail)}&gt;</option>`
  ).join('');
  if (prev && allAccountConfigs.some((a) => a.key === prev)) {
    editFromSelect.value = prev;
  }
  updateFromDetails();
}

function updateFromDetails() {
  if (!editFromSelect || !editFromDetails) return;
  const selectedKey = editFromSelect.value;
  const acct = allAccountConfigs.find((a) => a.key === selectedKey);
  if (!acct) { editFromDetails.innerHTML = ''; return; }
  const cls = acct.key.toLowerCase();
  editFromDetails.className = `from-details-pill pill-${cls}`;
  editFromDetails.innerHTML = `
    <span class="pill-from-name">${escapeHtml(acct.fromName)}</span>
    <span class="pill-from-email">&lt;${escapeHtml(acct.fromEmail)}&gt;</span>
  `;
}

if (editFromSelect) {
  editFromSelect.addEventListener('change', updateFromDetails);
}

// --- Helper Toast Notification ---
function showToast(message, type = 'success') {
  toast.textContent = message;
  toast.className = `toast toast-${type}`;
  setTimeout(() => {
    toast.className = 'toast hidden';
  }, 4000);
}

// --- Button busy state -------------------------------------------------------
//
// Generating, sending and ClickUp syncs wait on the network for seconds to
// minutes. A button that just stops responding reads as broken, so every
// handler that waits runs through busyClick(): the label becomes a spinner
// until the handler settles, then the original markup comes back.

const buttonIdleState = new WeakMap();

/** Show a spinner (and optional label) on a button. Returns a restore function. */
function setButtonBusy(btn, label) {
  if (!btn) return () => {};
  if (!buttonIdleState.has(btn)) {
    buttonIdleState.set(btn, { html: btn.innerHTML, disabled: btn.disabled });
  }
  btn.classList.add('is-busy');
  btn.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  const text = label ? ` <span class="btn-busy-text">${escapeHtml(label)}</span>` : '';
  btn.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span>${text}`;
  return function restoreButtonBusy() {
    const idle = buttonIdleState.get(btn);
    if (!idle) return;
    buttonIdleState.delete(btn);
    btn.classList.remove('is-busy');
    btn.removeAttribute('aria-busy');
    btn.innerHTML = idle.html;
    btn.disabled = idle.disabled;
    // Send buttons work out their enabled state from what is generated and
    // sent, so let that logic win over the snapshot restored above.
    try {
      if (typeof updateActionButtons === 'function') updateActionButtons();
    } catch (_) { /* ignore */ }
  };
}

/**
 * Register a click handler that keeps the button busy until it settles.
 * Pass an empty label for icon-only buttons so just the spinner shows.
 */
function busyClick(btn, label, handler) {
  if (!btn) return;
  btn.addEventListener('click', async (event) => {
    if (btn.dataset.busyClick === '1') return; // ignore clicks while running
    btn.dataset.busyClick = '1';
    const restore = setButtonBusy(btn, label);
    try {
      await handler(event);
    } catch (err) {
      console.error('[busyClick]', err);
      showToast('Action failed: ' + ((err && err.message) || err), 'error');
    } finally {
      delete btn.dataset.busyClick;
      restore();
    }
  });
}

// --- Fetch Overview Data ---
async function loadOverview(month = null, account = null) {
  try {
    sitesTableBody.innerHTML = `
      <tr>
        <td colspan="11" class="table-loading">
          <div class="spinner"></div>
          <p>Loading spreadsheet data...</p>
        </td>
      </tr>
    `;

    const targetMonth = month || (monthSelect ? monthSelect.value : null);
    const targetAccount = account || selectedAccount || 'all';

    const params = new URLSearchParams();
    if (targetMonth) params.set('month', targetMonth);
    if (targetAccount && targetAccount !== 'all') params.set('account', targetAccount);

    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await fetch(`/api/overview${qs}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Failed to fetch overview (HTTP ${res.status})`);
    }

    currentOverview = await res.json().catch(() => null);
    if (!currentOverview) throw new Error('The overview response was not usable data. Try again in a few seconds.');
    // The sheet changed: the operator directory ("View All AMs") must follow, so
    // next time it opens it refetches from the freshly-read master tabs.
    cachedAccountManagers = null;
    populateWorkspaceSelect();
    populateMonthSelect();
    updateActionButtons();
    renderStats();
    renderSitesTable();
    // The dropdown now exists, so this browser can take the operator's month.
    adoptSharedMonth();
  } catch (err) {
    console.error('Error loading overview:', err);
    showToast(`Error loading data: ${err.message}`, 'error');
    sitesTableBody.innerHTML = `
      <tr>
        <td colspan="11" style="text-align: center; color: #ef4444; padding: 32px;">
          Failed to load data: ${err.message}
        </td>
      </tr>
    `;
  }
}

// --- Populate Workspace Dropdown ---
function populateWorkspaceSelect() {
  if (!currentOverview || !workspaceSelect) return;
  if (currentOverview.accounts && currentOverview.accounts.length > 0) {
    const currentVal = selectedAccount;
    workspaceSelect.innerHTML = `<option value="all">All Workspaces (CW &amp; RM)</option>`;
    for (const a of currentOverview.accounts) {
      const opt = document.createElement('option');
      opt.value = a.key;
      const icon = a.key === 'CW' ? '🔷' : '🔶';
      opt.textContent = `${icon} ${a.name} (${a.key})`;
      if (a.key === currentVal) opt.selected = true;
      workspaceSelect.appendChild(opt);
    }
    workspaceSelect.value = currentVal;
  }
}

// --- Populate Month Dropdown ---
function populateMonthSelect() {
  if (!currentOverview) return;
  monthSelect.innerHTML = '';

  // Labels come from the server (month + year, "September 26"). The option's
  // value stays the raw sheet header, because that is what the API resolves a
  // month by — this master tab holds two September columns a year apart, and
  // the dropdown has to be able to tell them apart as well.
  const labelled = Array.isArray(currentOverview.availableMonthOptions)
    ? currentOverview.availableMonthOptions
    : [];
  const months = labelled.length
    ? labelled
    : (currentOverview.availableMonths || []).map((m) => ({ name: m, label: m }));

  const labelCounts = {};
  for (const m of months) labelCounts[m.label] = (labelCounts[m.label] || 0) + 1;

  const selected = (currentOverview.selectedMonth && currentOverview.selectedMonth.name) || '';
  for (const m of months) {
    const opt = document.createElement('option');
    opt.value = m.name;
    // Two workspaces can hold the same month under different headers ("July 16"
    // in one, "July 24" in the other). Say which is which only when it matters.
    opt.textContent = labelCounts[m.label] > 1 && m.account
      ? `${m.label} — ${m.account}`
      : m.label;
    opt.title = m.name;
    opt.selected = (m.name === selected);
    monthSelect.appendChild(opt);
  }
  if (selected) monthSelect.value = selected;
}

function getSentCount() {
  return sentHistory.filter(h => h.status === 'sent').length;
}

function isSiteSent(websiteUrl) {
  if (sentHistory.some(h => h.websiteUrl.toLowerCase() === websiteUrl.toLowerCase() && h.status === 'sent')) return true;
  // A send from the other browser is recorded server-side. Without this check a
  // colleague would still see the site as unsent and try to send it again —
  // the server would refuse it, but the list would be lying to them.
  const shared = sharedStatusFor(websiteUrl);
  return Boolean(shared && shared.state === 'sent');
}

function getUnsentReadyCount() {
  if (!currentOverview) return 0;
  return currentOverview.sites.filter(s => s.status === 'ready' && !isSiteSent(s.websiteUrl)).length;
}

// --- Update Top Action Buttons ---
function updateActionButtons() {
  const unsentCount = getUnsentReadyCount();
  const hasGenerated = generatedPreviews.size > 0;

  if (hasGenerated && unsentCount > 0) {
    sendRemainingBtn.disabled = false;
    sendRemainingBtn.classList.remove('disabled');
    sendRemainingBtn.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <line x1="22" y1="2" x2="11" y2="13"></line>
        <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
      </svg>
      2. Send Ready Reports (${unsentCount})
    `;
    bannerReadyCount.textContent = unsentCount;
    batchStatusBanner.classList.remove('hidden');
  } else if (hasGenerated && unsentCount === 0) {
    sendRemainingBtn.disabled = true;
    sendRemainingBtn.classList.add('disabled');
    sendRemainingBtn.textContent = 'All Ready Reports Sent ✓';
    batchStatusBanner.classList.add('hidden');
  } else {
    sendRemainingBtn.disabled = true;
    sendRemainingBtn.classList.add('disabled');
    sendRemainingBtn.textContent = '2. Send All Ready Reports';
    batchStatusBanner.classList.add('hidden');
  }

  // Selection + ClickUp Sync Selected Buttons
  if (selectedSites.size > 0) {
    sendSelectedBtn.classList.remove('hidden');
    selectionBar.classList.remove('hidden');
    selectedCountText.textContent = selectedSites.size;
    selectionText.textContent = `${selectedSites.size} website${selectedSites.size > 1 ? 's' : ''} selected`;
    if (cuSyncSelectedCount) cuSyncSelectedCount.textContent = selectedSites.size;
    if (cuSendSelectedClickUpBtn) cuSendSelectedClickUpBtn.classList.remove('hidden');
  } else {
    sendSelectedBtn.classList.add('hidden');
    selectionBar.classList.add('hidden');
    if (cuSendSelectedClickUpBtn) cuSendSelectedClickUpBtn.classList.add('hidden');
  }
}

// --- Render Overview Stats ---
function renderStats() {
  if (!currentOverview) return;
  const { stats, sites } = currentOverview;
  const sentCount = getSentCount();
  const unsentReadyCount = getUnsentReadyCount();

  statTotalSites.textContent = stats.totalSites;
  statActive.textContent = stats.totalActive;
  statReady.textContent = stats.totalReady;
  statInProgress.textContent = stats.totalInProgress;
  statGenerated.textContent = generatedPreviews.size;
  statSent.textContent = sentCount;

  countAll.textContent = sites.length;
  countReady.textContent = stats.totalReady;
  countUnsent.textContent = unsentReadyCount;
  countSent.textContent = sentCount;
  countInProgress.textContent = stats.totalInProgress;
  countInactive.textContent = stats.totalInactive;

  renderHistoryTable();
  // Keep ClickUp bulk bar count fresh
  updateCuBulkCount();
}

// --- Render Table Rows ---
function renderSitesTable() {
  if (!currentOverview) return;

  const filteredSites = currentOverview.sites.filter((site) => {
    const isSent = isSiteSent(site.websiteUrl);

    if (currentFilter === 'ready' && site.status !== 'ready') return false;
    if (currentFilter === 'unsent' && (site.status !== 'ready' || isSent)) return false;
    if (currentFilter === 'sent' && !isSent) return false;
    if (currentFilter === 'in_progress' && (site.status !== 'in_progress' && site.status !== 'pending')) return false;
    if (currentFilter === 'inactive' && site.status !== 'inactive') return false;

    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      const matchUrl = site.websiteUrl.toLowerCase().includes(q);
      const matchContacts = site.contacts.some((c) => c.toLowerCase().includes(q));
      const matchCompany = site.company.toLowerCase().includes(q);
      const matchAm = site.accountManager.toLowerCase().includes(q);
      const matchAcct = (site.account || '').toLowerCase().includes(q) || (site.accountName || '').toLowerCase().includes(q);
      // Placeholder promises "sheet" search: the report tab name and the sheet
      // URL are both matches.
      const matchSheet = (site.matchedTab || '').toLowerCase().includes(q) || (site.reportUrl || '').toLowerCase().includes(q);
      if (!matchUrl && !matchContacts && !matchCompany && !matchAm && !matchAcct && !matchSheet) return false;
    }
    return true;
  });

  if (filteredSites.length === 0) {
    sitesTableBody.innerHTML = `
      <tr>
        <td colspan="11" style="text-align:center; padding: 40px; color: var(--text-muted);">
          No websites found matching your criteria.
        </td>
      </tr>
    `;
    selectAllCheckbox.checked = false;
    return;
  }

  const allVisibleSelected = filteredSites.every(s => selectedSites.has(s.websiteUrl));
  selectAllCheckbox.checked = allVisibleSelected;

  sitesTableBody.innerHTML = filteredSites
    .map((site) => {
      const isSent = isSiteSent(site.websiteUrl);
      const preview = generatedPreviews.get(site.websiteUrl);
      const sharedPreview = sharedPreviewFor(site.websiteUrl);
      const sharedBadge = sharedBadgeFor(site.websiteUrl);
      const isSelected = selectedSites.has(site.websiteUrl);

      let statusBadge = `<span class="badge badge-inactive">Inactive</span>`;
      if (isSent) {
        statusBadge = `<span class="badge badge-sent">✓ Sent</span>`;
      } else if (site.status === 'ready') {
        statusBadge = `<span class="badge badge-ready">Ready to Send</span>`;
      } else if (site.status === 'in_progress') {
        statusBadge = `<span class="badge badge-in_progress">In Progress</span>`;
      } else if (site.status === 'pending') {
        statusBadge = `<span class="badge badge-in_progress">Pending</span>`;
      } else if (site.status === 'no_contact') {
        statusBadge = `<span class="badge badge-no_contact">No Contact</span>`;
      } else if (site.status === 'no_tab') {
        statusBadge = `<span class="badge badge-no_tab">No Tab</span>`;
      }

      const editedBadge = (preview && preview.isCustomEdited) || (sharedPreview && sharedPreview.isCustomEdited)
        ? `<span class="tag tag-edited" title="Custom edits saved">✏️ Edited</span>`
        : '';

      // Operator-only: this site's report tab has no section band, so rows were
      // dropped from its email. Only known once a preview has been generated.
      const noTableInfo = preview && preview.missingSectionRows;
      const noTableBadge = noTableInfo && noTableInfo.count > 0
        ? `<span class="tag" style="background:#b91c1c;color:#fff;" title="No section band on this tab — ${escapeHtml(String(noTableInfo.count))} row(s) will not appear in the email. First: &quot;${escapeHtml(noTableInfo.first || '')}&quot;">⚠ Missing Table (${escapeHtml(String(noTableInfo.count))})</span>`
        : '';

      const monthStatusDisplay = site.monthCell
        ? `<strong>${escapeHtml(site.monthCell)}</strong>`
        : '<span style="color:var(--text-subtle);">&mdash;</span>';

      const acctClass = (site.account || 'cw').toLowerCase();
      const acctBadge = `<span class="badge-account badge-${acctClass}" title="${escapeHtml(site.accountName)} (from: ${escapeHtml(site.fromEmail)})">${escapeHtml(site.account || 'CW')}</span>`;

      // A blank cell stays visibly blank. It is not a guess and not a link to
      // the wrong column, which is the failure a hardcoded index would give on
      // the sheet that carries this column somewhere else.
      const timeTrackHref = safeExternalUrl(site.timeTrackUrl);
      const timeTrackCell = timeTrackHref
        ? `<a href="${escapeHtml(timeTrackHref)}" target="_blank" rel="noopener noreferrer"
              class="btn btn-secondary btn-sm" title="${escapeHtml(timeTrackHref)}">Time Track</a>`
        : (site.timeTrackUrl
          ? `<span style="color:var(--text-subtle); font-size:11px;" title="Not a usable http(s) link">Not a link</span>`
          : '<span style="color:var(--text-subtle);">&mdash;</span>');

      // The exact Google Sheet tab this report is built from (CW and RM alike).
      // A blank stays visibly blank rather than guessing at a wrong link.
      const sheetHref = safeExternalUrl(site.reportUrl);
      const sheetCell = sheetHref
        ? `<a href="${escapeHtml(sheetHref)}" target="_blank" rel="noopener noreferrer"
              class="btn btn-secondary btn-sm" title="${escapeHtml(site.reportUrl)}">Sheet &#8599;</a>`
        : '<span style="color:var(--text-subtle);">&mdash;</span>';

      return `
        <tr>
          <td class="col-checkbox">
            <input type="checkbox" class="site-checkbox" data-url="${escapeHtml(site.websiteUrl)}" ${isSelected ? 'checked' : ''}>
          </td>
          <td class="col-account">${acctBadge}</td>
          <td class="col-website">
            <div style="font-weight: 600; color: #ffffff; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              <span class="site-domain">${escapeHtml(site.websiteUrl)}</span>
              ${editedBadge}
              ${noTableBadge}
            </div>
            ${site.company ? `<div class="site-company">${escapeHtml(site.company)}</div>` : ''}
          </td>
          <td class="col-status">${statusBadge}${sharedBadge ? `<div class="shared-badge-row">${sharedBadge}</div>` : ''}</td>
          <td class="col-month">${monthStatusDisplay}</td>
          <td class="col-contacts">
            <div class="contacts-wrapper">
              ${site.contacts.length > 0
          ? site.contacts.map(c => `<div class="contact-email">${escapeHtml(c)}</div>`).join('')
          : '<span style="color:var(--text-subtle); font-size:11px;">(None)</span>'}
            </div>
          </td>
          <td class="col-tab">
            ${site.matchedTab
          ? `<span class="tag tag-tab" title="${escapeHtml(site.matchedTab)}">${escapeHtml(site.matchedTab.slice(0, 24))}${site.matchedTab.length > 24 ? '...' : ''}</span>`
          : '<span style="color:var(--text-subtle); font-size:11px;">(No tab)</span>'}
          </td>
          <td class="col-sheet">
            ${sheetCell}
          </td>
          <td class="col-timetrack">
            ${timeTrackCell}
          </td>
          <td class="col-meta">
            <div style="font-size:12px;">${escapeHtml(site.cms || '&mdash;')}</div>
            <div style="font-size:11px; color:var(--text-muted);">${escapeHtml(site.accountManager || '')}</div>
          </td>
          <td class="col-action" style="text-align: right;">
            <button class="btn btn-secondary btn-sm preview-btn" data-url="${escapeHtml(site.websiteUrl)}" data-account="${escapeHtml(site.account || 'CW')}">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
                <circle cx="12" cy="12" r="3"></circle>
              </svg>
              ${(preview || sharedPreview) ? 'Review' : 'Preview'}
            </button>
          </td>
        </tr>
      `;
    })
    .join('');

  // Row Checkbox Listeners
  document.querySelectorAll('.site-checkbox').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const url = cb.getAttribute('data-url');
      if (e.target.checked) selectedSites.add(url);
      else selectedSites.delete(url);
      updateActionButtons();
    });
  });

  // Preview Button Listeners
  document.querySelectorAll('.preview-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.getAttribute('data-url');
      const acct = btn.getAttribute('data-account') || 'CW';
      openPreviewModal(url, acct);
    });
  });
}

// --- Select All Visible Checkbox ---
selectAllCheckbox.addEventListener('change', (e) => {
  const checkboxes = document.querySelectorAll('.site-checkbox');
  checkboxes.forEach((cb) => {
    const url = cb.getAttribute('data-url');
    cb.checked = e.target.checked;
    if (e.target.checked) selectedSites.add(url);
    else selectedSites.delete(url);
  });
  updateActionButtons();
});

// Selection actions
selectUnsentBtn.addEventListener('click', () => {
  if (!currentOverview) return;
  currentOverview.sites.forEach((site) => {
    if (site.status === 'ready' && !isSiteSent(site.websiteUrl)) {
      selectedSites.add(site.websiteUrl);
    }
  });
  renderSitesTable();
  updateActionButtons();
});

clearSelectionBtn.addEventListener('click', () => {
  selectedSites.clear();
  renderSitesTable();
  updateActionButtons();
});

// --- Open Single Preview & Editor Modal ---
async function openPreviewModal(websiteUrl, account = null) {
  try {
    currentPreviewSite = null;
    // A half-typed confirmation from the previous site must not survive.
    disarmSingleSend();
    modalSiteTitle.textContent = `Loading Preview for ${websiteUrl}...`;
    modalTabTag.textContent = 'Matching tab...';
    modalPremiumTag.classList.add('hidden');
    modalIssuesTag.classList.add('hidden');
    modalEditedTag.classList.add('hidden');
    modalNoTableTag.classList.add('hidden');
    editToInput.value = '';
    editSubjectInput.value = '';
    rawHtmlTextarea.value = '';
    previewIframe.srcdoc = '<p style="font-family:sans-serif;padding:20px;color:#666;">Rendering live email preview from Google Sheet...</p>';

    switchEditorTab('visual');
    previewModal.classList.remove('hidden');

    let previewData = generatedPreviews.get(websiteUrl);

    // The reviewer link never generated anything itself: take the operator's
    // published preview (including any hand edit) before falling back to Sheets.
    if (!previewData) {
      previewData = await fetchSharedPreview(websiteUrl);
    }

    if (!previewData) {
      const acctParam = account ? `&account=${encodeURIComponent(account)}` : '';
      const monthName = (currentOverview && currentOverview.selectedMonth && currentOverview.selectedMonth.name)
        || sharedMonthName() || '';
      const res = await fetch(`/api/preview?websiteUrl=${encodeURIComponent(websiteUrl)}&month=${encodeURIComponent(monthName)}${acctParam}`);
      if (!res.ok) {
        // The tunnel answers with an HTML error page (502/504) while the server
        // restarts, so res.json() would throw "Unexpected token '<'" and hide
        // the real cause behind a JSON parse message.
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Could not load this preview (HTTP ${res.status}). If the dashboard was just restarted, wait a few seconds and try again.`);
      }
      previewData = await res.json().catch(() => null);
      if (!previewData || typeof previewData !== 'object') {
        throw new Error('The preview response was not usable data. Try again in a few seconds.');
      }
      previewData.isCustomEdited = false;
      previewData.baseHtml = previewData.html; // store original for smart merge on refresh
      generatedPreviews.set(websiteUrl, previewData);
    }

    currentPreviewSite = previewData;
    modalSiteTitle.textContent = `Report: ${previewData.websiteUrl}`;

    const acctKey = previewData.account || 'CW';
    modalAccountTag.textContent = `${acctKey} (${previewData.fromEmail || 'SMTP'})`;
    modalAccountTag.className = `tag tag-account ${acctKey.toLowerCase()}`;

    // Set From selector to the site's account by default
    populateFromSelect(acctKey);

    modalTabTag.textContent = previewData.matchedTab ? `Tab: "${previewData.matchedTab}"` : 'No Tab Found';

    if (previewData.hasPremiumPlugins) modalPremiumTag.classList.remove('hidden');
    if (previewData.hasAdditionalIssues) modalIssuesTag.classList.remove('hidden');
    if (previewData.isCustomEdited) modalEditedTag.classList.remove('hidden');
    if (previewData.missingSectionRows && previewData.missingSectionRows.count > 0) {
      // Operator-only notice. This tag lives in the console header, never in the
      // email body, so it cannot reach a client.
      modalNoTableTag.textContent = `⚠ Missing Table (${previewData.missingSectionRows.count} row${previewData.missingSectionRows.count === 1 ? '' : 's'} dropped)`;
      modalNoTableTag.title = `No section band on this tab. First dropped row: "${previewData.missingSectionRows.first || ''}"`;
      modalNoTableTag.classList.remove('hidden');
    }

    editToInput.value = Array.isArray(previewData.contacts) ? previewData.contacts.join(', ') : previewData.contacts;
    editSubjectInput.value = previewData.subject;
    rawHtmlTextarea.value = previewData.html;
    previewIframe.srcdoc = previewData.html;

    // Resolve Account Manager & Time Track from overview if missing in preview
    const overviewSite = currentOverview?.sites?.find((s) => {
      const cleanS = (s.websiteUrl || '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
      const cleanW = websiteUrl.toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
      return cleanS === cleanW || cleanS.includes(cleanW) || cleanW.includes(cleanS);
    });

    previewData.accountManager = previewData.accountManager || overviewSite?.accountManager || '';
    previewData.timeTrackUrl = previewData.timeTrackUrl || overviewSite?.timeTrackUrl || '';

    // Reset ClickUp UI & feedback
    if (cuLiveFeedbackBanner) {
      cuLiveFeedbackBanner.className = 'cu-feedback-banner hidden';
      cuLiveFeedbackBanner.textContent = '';
    }
    // Sync checkboxes to the current global send mode (set via the bulk bar)
    syncModalCheckboxesToMode();

    // Load ClickUp Task Preview
    loadClickUpTaskPreview({
      timeTrackUrl: previewData.timeTrackUrl,
      websiteUrl: previewData.websiteUrl,
      accountManager: previewData.accountManager,
      month: currentOverview?.selectedMonth?.name || '',
    });
  } catch (err) {
    console.error('Preview error:', err);
    showToast(`Error: ${err.message}`, 'error');
    previewIframe.srcdoc = `<div style="font-family:sans-serif;padding:20px;color:#ef4444;"><h3>Preview Failed</h3><p>${escapeHtml(err.message)}</p></div>`;
  }
}

// --- Editor Tabs (Visual vs Raw HTML) ---
function switchEditorTab(tab) {
  activeEditorTab = tab;
  if (tab === 'visual') {
    tabVisualPreview.classList.add('active');
    tabHtmlEditor.classList.remove('active');
    previewFrameContainer.classList.remove('hidden');
    htmlEditorContainer.classList.add('hidden');
    applyHtmlBtn.classList.add('hidden');
    if (rawHtmlTextarea.value) {
      previewIframe.srcdoc = rawHtmlTextarea.value;
    }
    if (visualEditOn) bindVisualEditing();
  } else {
    // Carry any live (visual) edits into the code view so both stay in sync.
    if (visualEditOn || visualEdited) {
      const h = getVisualHtml();
      if (h) rawHtmlTextarea.value = h;
    }
    tabVisualPreview.classList.remove('active');
    tabHtmlEditor.classList.add('active');
    previewFrameContainer.classList.add('hidden');
    htmlEditorContainer.classList.remove('hidden');
    applyHtmlBtn.classList.remove('hidden');
  }
}

tabVisualPreview.addEventListener('click', () => switchEditorTab('visual'));
tabHtmlEditor.addEventListener('click', () => switchEditorTab('html'));

applyHtmlBtn.addEventListener('click', () => {
  previewIframe.srcdoc = rawHtmlTextarea.value;
  showToast('Visual preview updated from HTML code!');
  switchEditorTab('visual');
});

// --- Live (visual) editing on the preview iframe -----------------------------
// The Visual tab used to be read-only, so the only way to change the body was
// to edit raw HTML. "Live Edit" flips the preview iframe into edit mode so the
// operator (or the colleague) can click into the rendered email and type
// directly; the change is captured back to HTML and saved with the report.
let visualEditOn = false;
let visualEdited = false;
const visualEditToggle = document.getElementById('visualEditToggle');

function iframeDoc() {
  try { return previewIframe.contentDocument || previewIframe.contentWindow.document; } catch { return null; }
}
function getVisualHtml() {
  const doc = iframeDoc();
  if (!doc || !doc.documentElement) return '';
  const dt = doc.doctype ? `<!DOCTYPE ${doc.doctype.name}>\n` : '';
  return dt + doc.documentElement.outerHTML;
}
function enableIframeEditing(on) {
  const doc = iframeDoc();
  if (!doc) return;
  try {
    doc.designMode = on ? 'on' : 'off';
    if (doc.documentElement) doc.documentElement.style.outline = 'none';
  } catch {}
}
function markVisualEdited() {
  visualEdited = true;
  if (modalEditedTag) modalEditedTag.classList.remove('hidden');
  const h = getVisualHtml();
  if (h) rawHtmlTextarea.value = h;
}
function bindVisualEditing() {
  const doc = iframeDoc();
  if (!doc) return;
  enableIframeEditing(true);
  if (!doc.__mailerEditBound) {
    doc.__mailerEditBound = true;
    doc.addEventListener('input', markVisualEdited);
    doc.addEventListener('keyup', markVisualEdited);
  }
}
function setVisualEdit(on) {
  visualEditOn = Boolean(on);
  if (visualEditToggle) visualEditToggle.classList.toggle('active', visualEditOn);
  if (visualEditOn) {
    switchEditorTab('visual');
    bindVisualEditing();
    showToast('Live editing ON — click into the email and type. Use "Save Custom Changes" to keep it.');
  } else {
    enableIframeEditing(false);
    showToast('Live editing OFF.');
  }
}
if (visualEditToggle) visualEditToggle.addEventListener('click', () => setVisualEdit(!visualEditOn));
previewIframe.addEventListener('load', () => { if (visualEditOn) bindVisualEditing(); });

// --- Save Custom Changes to In-Memory Preview ---
modalSaveCustomBtn.addEventListener('click', () => {
  if (!currentPreviewSite) return;

  const toRecipients = editToInput.value.split(',').map((e) => e.trim()).filter(Boolean);
  const subject = editSubjectInput.value.trim();
  // Prefer a live (visual) edit made directly on the preview.
  const html = ((visualEditOn || visualEdited) ? getVisualHtml() : '').trim()
    || rawHtmlTextarea.value.trim() || currentPreviewSite.html;
  visualEdited = false;

  // Extract what was added/changed vs the original sheet HTML so we can
  // re-apply it automatically after a refresh (smart merge).
  const injection = extractCustomInjection(
    currentPreviewSite.baseHtml || currentPreviewSite.html,
    html
  );

  currentPreviewSite.contacts = toRecipients;
  currentPreviewSite.subject = subject;
  currentPreviewSite.html = html;
  currentPreviewSite.isCustomEdited = true;
  if (injection) {
    currentPreviewSite.customInjection = injection.injectedHtml;
    currentPreviewSite.injectionAnchor = injection.anchor;
  }

  generatedPreviews.set(currentPreviewSite.websiteUrl, currentPreviewSite);
  // Repaint the preview with what was just saved. Without this the pane keeps
  // showing the pre-save body until the user switches tabs or hits Apply HTML,
  // which reads as "my edit was not saved".
  if (previewIframe) previewIframe.srcdoc = html;
  modalEditedTag.classList.remove('hidden');
  if (READ_ONLY) {
    showToast('Changes saved and shared with the operator. Sending stays with the operator.');
  } else {
    showToast('Custom changes saved! Will be re-applied automatically after refresh.');
  }
  renderSitesTable();

  // Publish the edit so everyone sees the same body: the operator's other
  // browser, and the colleague on the viewer link. The shared store keeps the
  // latest edited copy per site; the save is attributed to whoever made it.
  // The viewer link may save an edit too — it just may not send mail.
  const editMonth = (currentOverview && currentOverview.selectedMonth && currentOverview.selectedMonth.name)
    || sharedMonthName() || null;
  // Mark the echo so this browser ignores the broadcast of its own save.
  localEditEcho = { site: sharedUrlKey(currentPreviewSite.websiteUrl), until: Date.now() + 15_000 };
  fetch('/api/mailer/previews', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ month: editMonth, preview: currentPreviewSite }),
  }).then(async (res) => {
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
  }).catch((err) => {
    // A silent warning here would mean "saved" with nothing shared: say so.
    console.warn('[shared] preview publish failed:', err.message);
    showToast(`Saved locally, but the edit was NOT shared: ${err.message}`, 'error');
  });
});

// --- Send Single Email from Modal ---
//
// TWO-STEP SEND. Clicking "Send Email + ClickUp" only validates and ARMS the
// send: it opens the confirmation strip below the footer and stops there.
// Nothing leaves the browser until the operator types SEND (which unlocks
// "Confirm & Send") and presses it.
//
// The old browser window.confirm() popup is gone: a stray Enter could dismiss
// it, and browsers that block repeated dialogs suppress it entirely — neither
// is an acceptable gate in front of an email to a real client.
const SEND_CONFIRM_WORD = 'SEND';

function updateSingleConfirmGate() {
  const typedOk = modalSendConfirmInput
    ? modalSendConfirmInput.value.trim().toUpperCase() === SEND_CONFIRM_WORD
    : false;
  if (modalSendConfirmGoBtn) modalSendConfirmGoBtn.disabled = !typedOk;
}

function disarmSingleSend() {
  pendingSingleSend = null;
  if (modalSendConfirmInput) modalSendConfirmInput.value = '';
  if (modalSendConfirmGoBtn) modalSendConfirmGoBtn.disabled = true;
  if (modalSendConfirmBar) modalSendConfirmBar.classList.add('hidden');
}

modalSendSingleBtn.addEventListener('click', () => {
  if (blockIfReadOnly()) return;
  if (!currentPreviewSite) return;

  const toRecipients = editToInput.value.split(',').map((e) => e.trim()).filter(Boolean);
  const subject = editSubjectInput.value.trim();
  // Prefer a live (visual) edit made directly on the preview.
  const html = ((visualEditOn || visualEdited) ? getVisualHtml() : '').trim()
    || rawHtmlTextarea.value.trim() || currentPreviewSite.html;
  // Use selected From account (may differ from original site account)
  const acct = (editFromSelect ? editFromSelect.value : null) || currentPreviewSite.account || 'CW';
  const fromAcctConfig = allAccountConfigs.find((a) => a.key === acct);
  const fromEmailDisplay = fromAcctConfig ? fromAcctConfig.fromEmail : currentPreviewSite.fromEmail;

  if (toRecipients.length === 0) {
    alert('Please enter at least one valid recipient email.');
    return;
  }

  // --- ClickUp Send Options & Action Logic ---
  const doEmail = optSendEmail ? optSendEmail.checked : true;
  const doClickUp = optSyncClickUp ? optSyncClickUp.checked : false;

  if (!doEmail && doClickUp) {
    executeSyncClickUpAlone();
    return;
  }

  // Arm, do not send. The payload is held until the word is typed.
  pendingSingleSend = { toRecipients, subject, html, acct, fromEmailDisplay, doClickUp };

  if (modalSendConfirmInput) modalSendConfirmInput.value = '';
  if (modalSendConfirmGoBtn) modalSendConfirmGoBtn.disabled = true;
  if (modalSendConfirmLabel) {
    modalSendConfirmLabel.innerHTML =
      `Type <strong>${SEND_CONFIRM_WORD}</strong> to confirm — ` +
      (doClickUp ? 'emails the client and closes the ClickUp task' : 'emails the client') +
      ` via <strong>${escapeHtml(acct)}</strong> to <strong>${escapeHtml(toRecipients.join(', '))}</strong>`;
  }
  if (modalSendConfirmBar) {
    modalSendConfirmBar.classList.remove('hidden');
    if (modalSendConfirmInput) modalSendConfirmInput.focus();
  }
});

if (modalSendConfirmInput) {
  modalSendConfirmInput.addEventListener('input', updateSingleConfirmGate);
  modalSendConfirmInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && modalSendConfirmGoBtn && !modalSendConfirmGoBtn.disabled) {
      e.preventDefault();
      modalSendConfirmGoBtn.click();
    } else if (e.key === 'Escape') {
      disarmSingleSend();
    }
  });
}

if (modalSendCancelBtn) modalSendCancelBtn.addEventListener('click', disarmSingleSend);

if (modalSendConfirmGoBtn) {
  modalSendConfirmGoBtn.addEventListener('click', async () => {
    const job = pendingSingleSend;
    if (!job) return;
    disarmSingleSend();
    await performSingleSend(job);
  });
}

/** The real send, reached only after the typed confirmation. */
async function performSingleSend({ toRecipients, subject, html, acct, fromEmailDisplay, doClickUp }) {
  if (blockIfReadOnly()) return;
  modalSendSingleBtn.disabled = true;
  if (modalSendBtnLabel) modalSendBtnLabel.textContent = 'Processing...';
  if (modalSyncClickUpOnlyBtn) modalSyncClickUpOnlyBtn.disabled = true;

  if (cuLiveFeedbackBanner) {
    cuLiveFeedbackBanner.className = 'cu-feedback-banner banner-info';
    cuLiveFeedbackBanner.innerHTML = `⏳ Sending email via ${acct}... ${doClickUp ? 'and updating ClickUp task...' : ''}`;
  }

  try {
    const res = await fetch('/api/send-single', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: toRecipients,
        subject,
        html,
        account: acct,
        dryRun: false,
        syncClickUp: doClickUp,
        websiteUrl: currentPreviewSite.websiteUrl,
        timeTrackUrl: currentPreviewSite.timeTrackUrl,
        accountManager: currentPreviewSite.accountManager,
        monthName: currentOverview?.selectedMonth?.name || '',
      }),
    });

    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error || 'Failed to send email');
    }

    const data = await res.json();
    let cuMsg = '';
    if (data.clickup) {
      if (data.clickup.dryRun) {
        cuMsg = ` | ClickUp (Dry Run): Task #${data.clickup.taskId} simulated as Closed`;
      } else if (data.clickup.success) {
        cuMsg = ` | ClickUp: Task #${data.clickup.taskId} Closed`;
      } else if (data.clickup.error) {
        cuMsg = ` | ClickUp Error: ${data.clickup.error}`;
      }
    }

    recordDelivery({
      time: new Date().toLocaleTimeString(),
      account: acct,
      websiteUrl: currentPreviewSite.websiteUrl,
      to: toRecipients.join(', '),
      subject,
      status: 'sent',
      details: `Sent via ${acct} SMTP (${fromEmailDisplay})${cuMsg}`,
      isDryRun: false,
    });

    if (data.clickup && data.clickup.dryRun) {
      showToast(`✅ Email sent to ${toRecipients.join(', ')}! (ClickUp dry-run simulated for task #${data.clickup.taskId})`);
    } else if (data.clickup && data.clickup.success) {
      showToast(`✅ Email sent and ClickUp task #${data.clickup.taskId} closed!`);
    } else if (data.clickup && data.clickup.error) {
      // The email went out but ClickUp did NOT close - say so instead of a
      // green "sent" toast that hides it.
      showToast(`⚠️ Email sent, but ClickUp was NOT closed: ${data.clickup.error}`, 'error');
    } else if (data.clickup && data.clickup.skipped) {
      showToast(`✅ Email sent. ClickUp left alone: ${data.clickup.reason || 'not in progress'}`, 'error');
    } else {
      showToast(`✅ Email successfully sent via ${acct} to ${toRecipients.join(', ')}!`);
    }

    previewModal.classList.add('hidden');
    updateActionButtons();
    renderStats();
    renderSitesTable();
  } catch (err) {
    console.error('Send error:', err);
    if (cuLiveFeedbackBanner) {
      cuLiveFeedbackBanner.className = 'cu-feedback-banner banner-error';
      cuLiveFeedbackBanner.innerHTML = `❌ <strong>Send Failed:</strong> ${escapeHtml(err.message)}`;
    }
    recordDelivery({
      time: new Date().toLocaleTimeString(),
      account: acct,
      websiteUrl: currentPreviewSite.websiteUrl,
      to: toRecipients.join(', '),
      subject,
      status: 'failed',
      details: err.message,
      isDryRun: false,
    });
    showToast(`Failed to send: ${err.message}`, 'error');
  } finally {
    modalSendSingleBtn.disabled = false;
    if (modalSyncClickUpOnlyBtn) modalSyncClickUpOnlyBtn.disabled = false;
    updateSendActionButtons();
  }
}

// --- ClickUp Task Preview Loader ---
async function loadClickUpTaskPreview({ timeTrackUrl, websiteUrl, accountManager, month }) {
  // Guard: if the sync panel doesn't exist (different page), bail silently
  if (!clickupSyncPanel) return;

  // Helper to safely set text or html on an element
  const safeText = (el, val) => { if (el) el.textContent = val; };
  const safeHtml  = (el, val) => { if (el) el.innerHTML = val; };
  const safeClass = (el, cls) => { if (el) el.className = cls; };

  // Reset UI to loading state
  safeClass(clickupTaskStatusBadge, 'cu-badge cu-badge-pending');
  safeText(clickupTaskStatusBadge, 'Checking Status...');
  safeText(cuTaskId, timeTrackUrl ? 'Resolving ID...' : 'No Task URL in Sheet');
  if (cuTaskExternalLink) cuTaskExternalLink.classList.add('hidden');
  safeClass(cuLiveStatusPill, 'cu-status-pill');
  safeText(cuLiveStatusPill, 'Checking...');
  safeText(cuAmName, accountManager || 'None in sheet');
  safeHtml(cuAmResolvedBadge, '<span class="cu-user-mention">Resolving...</span>');
  safeText(cuCommentPreviewText, 'Generating notification preview...');

  // Disable sync button while loading
  if (modalSyncClickUpOnlyBtn) modalSyncClickUpOnlyBtn.disabled = true;

  try {
    const params = new URLSearchParams({
      timeTrackUrl: timeTrackUrl || '',
      websiteUrl:   websiteUrl   || '',
      accountManager: accountManager || '',
      month: month || '',
    });

    const res = await fetch(`/api/clickup/preview-task?${params.toString()}`);
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Server returned HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
    const data = await res.json();
    currentClickUpPreview = data;

    // --- 1. Task ID & External Link ---
    if (data.taskId) {
      safeText(cuTaskId, `#${data.taskId}`);
      if (cuTaskExternalLink && data.timeTrackUrl) {
        cuTaskExternalLink.href = data.timeTrackUrl;
        cuTaskExternalLink.classList.remove('hidden');
      }
    } else {
      safeText(cuTaskId, 'No Task URL in Sheet');
      if (cuTaskExternalLink) cuTaskExternalLink.classList.add('hidden');
    }

    // --- 2. Status Badge (header) ---
    if (!data.taskId) {
      safeClass(clickupTaskStatusBadge, 'cu-badge cu-badge-no-task');
      safeText(clickupTaskStatusBadge, 'No Task URL');
    } else if (data.statusBadge === 'already_closed') {
      safeClass(clickupTaskStatusBadge, 'cu-badge cu-badge-closed');
      safeText(clickupTaskStatusBadge, 'Already Closed');
    } else if (data.statusBadge === 'warning') {
      safeClass(clickupTaskStatusBadge, 'cu-badge cu-badge-pending');
      safeText(clickupTaskStatusBadge, '⚠ Token / API Warning');
    } else if (data.statusBadge === 'not_in_progress') {
      // Not "in progress" => the sync will skip it. Never advertise "Ready".
      safeClass(clickupTaskStatusBadge, 'cu-badge cu-badge-pending');
      safeText(clickupTaskStatusBadge, '⏭ Will Be Left Alone');
    } else if (data.autoCloseEnabled) {
      safeClass(clickupTaskStatusBadge, 'cu-badge cu-badge-ready');
      safeText(clickupTaskStatusBadge, '● Ready (Live)');
    } else {
      safeClass(clickupTaskStatusBadge, 'cu-badge cu-badge-ready');
      safeText(clickupTaskStatusBadge, '● Ready (Dry-Run Safe)');
    }

    // --- 3. Live Status Pill ---
    const liveStatus = data.currentStatus || 'Unknown';
    safeText(cuLiveStatusPill, liveStatus);
    if (liveStatus.toLowerCase() === 'closed') {
      safeClass(cuLiveStatusPill, 'cu-status-pill cu-status-pill-closed');
    } else if (liveStatus === 'lookup-error' || liveStatus === 'none') {
      safeClass(cuLiveStatusPill, 'cu-status-pill');
      if (cuLiveStatusPill) cuLiveStatusPill.style.opacity = '0.6';
    } else {
      safeClass(cuLiveStatusPill, 'cu-status-pill');
      if (cuLiveStatusPill) cuLiveStatusPill.style.opacity = '1';
    }

    // Target pill: only ever show "→ Closed" when the task is actually going to
    // be closed ("in progress"). Anything else must read "No change", so the
    // panel can never promise a close the app will refuse to make.
    if (cuTargetStatusPill) {
      if (data.willClose) {
        safeText(cuTargetStatusPill, 'Closed');
        safeClass(cuTargetStatusPill, 'cu-status-pill cu-status-pill-closed');
        if (cuStatusArrow) cuStatusArrow.style.visibility = 'visible';
      } else {
        safeText(cuTargetStatusPill, 'No change');
        safeClass(cuTargetStatusPill, 'cu-status-pill');
        cuTargetStatusPill.style.opacity = '0.6';
        if (cuStatusArrow) cuStatusArrow.style.visibility = 'hidden';
      }
    }

    // --- 4. Account Manager Display ---
    safeText(cuAmName, data.accountManager?.raw || accountManager || 'None (Support Team)');

    if (data.accountManager?.isNonPerson) {
      safeHtml(cuAmResolvedBadge, '<span class="cu-user-mention" style="background:rgba(100,116,139,0.2);color:#94a3b8;border-color:rgba(100,116,139,0.3);">Support Team — no mention</span>');
    } else if (data.accountManager?.matchedUsers?.length > 0) {
      const badges = data.accountManager.matchedUsers.map((u) =>
        `<span class="cu-user-mention" title="ClickUp ID: ${u.id} | Email: ${escapeHtml(u.email || '')}">@${u.id} <em style="font-style:normal;opacity:.7">(${escapeHtml(u.name)})</em></span>`
      );
      if (data.accountManager.unmatchedNames?.length > 0) {
        data.accountManager.unmatchedNames.forEach((n) => {
          badges.push(`<span class="cu-user-mention" style="background:rgba(245,158,11,0.15);color:#fbbf24;border-color:rgba(245,158,11,0.3);">AM: ${escapeHtml(n)} <em style="font-style:normal;opacity:.6">(plaintext)</em></span>`);
        });
      }
      safeHtml(cuAmResolvedBadge, badges.join(' '));
    } else if (data.accountManager?.unmatchedNames?.length > 0) {
      const badges = data.accountManager.unmatchedNames.map((n) =>
        `<span class="cu-user-mention" style="background:rgba(245,158,11,0.15);color:#fbbf24;border-color:rgba(245,158,11,0.3);">AM: ${escapeHtml(n)} <em style="font-style:normal;opacity:.6">(plaintext fallback)</em></span>`
      );
      safeHtml(cuAmResolvedBadge, badges.join(' '));
    } else {
      safeHtml(cuAmResolvedBadge, '<span style="color:var(--text-muted);font-size:12px;">— (no AM in sheet)</span>');
    }

    // --- 5. Safety Guard Badge ---
    if (cuSafetyGuardBadge) {
      if (!data.hasToken) {
        cuSafetyGuardBadge.textContent = '⚠ No API Token (comment preview only)';
        cuSafetyGuardBadge.style.cssText = 'color:#fbbf24;background:rgba(245,158,11,0.12);border-color:rgba(245,158,11,0.3)';
      } else if (data.autoCloseEnabled) {
        cuSafetyGuardBadge.textContent = '⚡ Live Mutations Active';
        cuSafetyGuardBadge.style.cssText = 'color:#34d399;background:rgba(16,185,129,0.12);border-color:rgba(16,185,129,0.3)';
      } else {
        cuSafetyGuardBadge.textContent = '🛡️ Dry-Run Safe (Guarded)';
        cuSafetyGuardBadge.style.cssText = 'color:#38bdf8;background:rgba(56,189,248,0.12);border-color:rgba(56,189,248,0.25)';
      }
    }

    // --- 6. Comment Preview (with @mention highlighting) ---
    const rawComment = data.commentText || '';
    if (rawComment) {
      const highlighted = escapeHtml(rawComment).replace(/(@\d+)/g, '<mark class="cu-hl-mention">$1</mark>');
      safeHtml(cuCommentPreviewText, highlighted);
    } else {
      safeText(cuCommentPreviewText, '(No comment will be posted — no task URL or AM found)');
    }

    // --- 7. Show task warning below comment if lookup failed ---
    if (data.taskError && cuLiveFeedbackBanner) {
      cuLiveFeedbackBanner.className = 'cu-feedback-banner banner-warning';
      cuLiveFeedbackBanner.innerHTML = `⚠️ <strong>Task Status Lookup:</strong> ${escapeHtml(data.taskError)}. Comment preview is accurate — close/notify will still work when you send.`;
    }

    // --- 8. Enable sync button ---
    if (modalSyncClickUpOnlyBtn) {
      modalSyncClickUpOnlyBtn.disabled = !data.taskId;
      modalSyncClickUpOnlyBtn.title = data.taskId
        ? 'Update ClickUp task & post comment without sending client email'
        : 'No ClickUp time-track URL found in the Google Sheet for this site';
    }

  } catch (err) {
    console.warn('[ClickUp Preview] Failed to load preview:', err.message);
    // Show graceful degraded state — never crash the whole modal
    safeClass(clickupTaskStatusBadge, 'cu-badge cu-badge-no-task');
    safeText(clickupTaskStatusBadge, '⚠ Preview Unavailable');
    safeText(cuTaskId, 'Could not fetch');
    if (cuTaskExternalLink) cuTaskExternalLink.classList.add('hidden');
    safeText(cuLiveStatusPill, 'Unknown');
    safeHtml(cuAmResolvedBadge, `<span style="color:#94a3b8;font-size:12px;">${escapeHtml(accountManager || '—')}</span>`);

    // Still show the comment preview — it's built purely from local data
    if (accountManager && websiteUrl) {
      // Build the comment client-side as fallback (no API needed for this)
      const cleanUrl = websiteUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      safeText(cuCommentPreviewText, `(AM mention) We have completed Maintenance for the month of ${month || 'the current month'} and sent email to clients for ${cleanUrl}. FYI @49039188`);
    } else {
      safeText(cuCommentPreviewText, '(Preview unavailable — could not reach the ClickUp status API)');
    }

    if (cuLiveFeedbackBanner) {
      cuLiveFeedbackBanner.className = 'cu-feedback-banner banner-warning';
      cuLiveFeedbackBanner.innerHTML = `⚠️ <strong>ClickUp status check failed:</strong> ${escapeHtml(err.message)}<br><small>You can still send email and ClickUp sync will proceed independently with safety guards active.</small>`;
    }

    // Keep sync button usable if we at least have a URL
    if (modalSyncClickUpOnlyBtn) {
      modalSyncClickUpOnlyBtn.disabled = !timeTrackUrl;
      currentClickUpPreview = currentClickUpPreview || { taskId: null, commentText: null };
    }
  }
}

// --- Dynamic Button Label updater based on Send Checkboxes ---
function updateSendActionButtons() {
  if (!optSendEmail || !optSyncClickUp || !modalSendBtnLabel) return;
  const doEmail = optSendEmail.checked;
  const doClickUp = optSyncClickUp.checked;

  if (doEmail && doClickUp) {
    modalSendBtnLabel.textContent = 'Send Email + ClickUp';
    modalSendSingleBtn.disabled = false;
    modalSendSingleBtn.className = 'btn btn-success';
  } else if (doEmail && !doClickUp) {
    modalSendBtnLabel.textContent = 'Send Email Only';
    modalSendSingleBtn.disabled = false;
    modalSendSingleBtn.className = 'btn btn-success';
  } else if (!doEmail && doClickUp) {
    modalSendBtnLabel.textContent = 'Sync ClickUp Alone';
    modalSendSingleBtn.disabled = false;
    modalSendSingleBtn.className = 'btn btn-purple';
  } else {
    modalSendBtnLabel.textContent = 'Select Send Option';
    modalSendSingleBtn.disabled = true;
    modalSendSingleBtn.className = 'btn btn-secondary';
  }
}

if (optSendEmail) optSendEmail.addEventListener('change', updateSendActionButtons);
if (optSyncClickUp) optSyncClickUp.addEventListener('change', updateSendActionButtons);

// --- Sync ClickUp Alone (Without Email) ---
async function executeSyncClickUpAlone() {
  if (!currentPreviewSite) return;
  const taskId = currentClickUpPreview?.taskId;
  if (!taskId) {
    alert('No ClickUp task ID found for this site in the spreadsheet.');
    return;
  }

  if (!confirm(`Are you sure you want to complete ClickUp task #${taskId} and post the notification comment WITHOUT sending an email to the client?`)) {
    return;
  }

  if (modalSyncClickUpOnlyBtn) modalSyncClickUpOnlyBtn.disabled = true;
  modalSendSingleBtn.disabled = true;

  if (cuLiveFeedbackBanner) {
    cuLiveFeedbackBanner.className = 'cu-feedback-banner banner-info';
    cuLiveFeedbackBanner.innerHTML = `⏳ Updating ClickUp task #${taskId} status to Closed and posting comment...`;
  }

  try {
    const res = await fetch('/api/clickup/sync-task', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        timeTrackUrl: currentPreviewSite.timeTrackUrl,
        websiteUrl: currentPreviewSite.websiteUrl,
        accountManager: currentPreviewSite.accountManager,
        monthName: currentOverview?.selectedMonth?.name || '',
        dryRun: false,
      }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'ClickUp sync failed');
    }

    const data = await res.json();
    const result = data.result || {};

    if (result.dryRun) {
      if (cuLiveFeedbackBanner) {
        cuLiveFeedbackBanner.className = 'cu-feedback-banner banner-warning';
        cuLiveFeedbackBanner.innerHTML = `🛡️ <strong>Dry-Run Simulated:</strong> Task #${result.taskId} would be marked Closed with AM mention.<br><small class="opacity-75">Notice: ${result.reason}</small>`;
      }
      showToast(`ClickUp dry-run completed for task #${result.taskId}!`);
    } else {
      if (cuLiveFeedbackBanner) {
        cuLiveFeedbackBanner.className = 'cu-feedback-banner banner-success';
        cuLiveFeedbackBanner.innerHTML = `✅ <strong>Success!</strong> Task #${result.taskId} marked as Closed and notification comment posted.`;
      }
      showToast(`✅ ClickUp task #${result.taskId} closed successfully!`);
    }

    // Refresh live badge in preview
    if (cuLiveStatusPill) {
      cuLiveStatusPill.textContent = 'Closed';
      cuLiveStatusPill.className = 'cu-status-pill cu-status-pill-closed';
    }
    if (clickupTaskStatusBadge) {
      clickupTaskStatusBadge.className = 'cu-badge cu-badge-closed';
      clickupTaskStatusBadge.textContent = 'Closed';
    }
  } catch (err) {
    console.error('ClickUp sync alone error:', err);
    if (cuLiveFeedbackBanner) {
      cuLiveFeedbackBanner.className = 'cu-feedback-banner banner-error';
      cuLiveFeedbackBanner.innerHTML = `❌ <strong>ClickUp Failed:</strong> ${escapeHtml(err.message)}`;
    }
    showToast(`ClickUp error: ${err.message}`, 'error');
  } finally {
    if (modalSyncClickUpOnlyBtn) modalSyncClickUpOnlyBtn.disabled = false;
    modalSendSingleBtn.disabled = false;
  }
}

if (modalSyncClickUpOnlyBtn) {
  busyClick(modalSyncClickUpOnlyBtn, 'Updating ClickUp...', executeSyncClickUpAlone);
}

if (refreshClickUpBtn) {
  // Icon-only button: the busy state is just the spinner replacing the glyph.
  busyClick(refreshClickUpBtn, '', async () => {
    if (!currentPreviewSite) return;
    await loadClickUpTaskPreview({
      timeTrackUrl: currentPreviewSite.timeTrackUrl,
      websiteUrl: currentPreviewSite.websiteUrl,
      accountManager: currentPreviewSite.accountManager,
      month: currentOverview?.selectedMonth?.name || '',
    });
  });
}

// --- Account Manager Directory Modal ---
function applyAccountManagerMeta(data) {
  const list = data.accountManagers || [];
  if (amCountBadge) {
    amCountBadge.textContent =
      `${list.length} Account Managers — ${data.linked ?? 0} linked · ${data.suggested ?? 0} suggested · ${data.notLinked ?? 0} not linked`;
  }
  if (viewAllAmsBtn) {
    viewAllAmsBtn.textContent = `👥 View All AMs (${list.length})`;
  }
}

async function openAmDirectoryModal() {
  if (!amDirectoryModal) return;
  amDirectoryModal.classList.remove('hidden');
  if (amSearchInput) amSearchInput.value = '';

  if (cachedAccountManagers) {
    renderAmDirectoryTable(cachedAccountManagers);
    return;
  }

  if (amDirectoryTableBody) {
    amDirectoryTableBody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--text-muted);">Loading Account Managers from the sheet &amp; matching ClickUp members...</td></tr>';
  }

  try {
    const res = await fetch('/api/clickup/account-managers');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    cachedAccountManagers = data.accountManagers || [];
    applyAccountManagerMeta(data);
    renderAmDirectoryTable(cachedAccountManagers);
  } catch (err) {
    if (amDirectoryTableBody) {
      amDirectoryTableBody.innerHTML = `<tr><td colspan="5" style="text-align:center;padding:20px;color:#ef4444;">Failed to load account managers: ${escapeHtml(err.message)}</td></tr>`;
    }
  }
}

function amStatusTag(m) {
  if (m.status === 'linked') {
    const src = m.source === 'promoted' ? 'promoted by operator (runtime data)' : 'AM_DIRECTORY';
    return `<span class="tag" style="background:rgba(16,185,129,0.12);color:#34d399;border:1px solid rgba(16,185,129,0.3);" title="Has a verified ClickUp @mention id (${src}).">✓ Linked</span>`;
  }
  if (m.status === 'suggested') {
    const why = m.confidence === 'email' ? 'matched by email'
      : m.confidence === 'exact' ? 'exact username match'
        : m.confidence === 'full' ? 'full name match'
          : m.confidence === 'first' ? 'first-name-only match (weak)'
            : 'roster match';
    return `<span class="tag" style="background:rgba(245,158,11,0.14);color:#fbbf24;border:1px solid rgba(245,158,11,0.35);" title="Matched against the live ClickUp roster (${why}). UNVERIFIED — press ✅ Link to promote it to a verified @mention (stored at runtime, not in source code).">~ Suggested</span>`;
  }
  return '<span class="tag" style="background:rgba(239,68,68,0.12);color:#f87171;border:1px solid rgba(239,68,68,0.3);" title="In the sheet, but no ClickUp user was found for this name — check the exact spelling in the sheet.">⚠ Not Linked</span>';
}

function renderAmDirectoryTable(list, query = '') {
  if (!amDirectoryTableBody) return;
  const q = query.trim().toLowerCase();
  const filtered = q
    ? list.filter((m) => (m.name || '').toLowerCase().includes(q) || (m.email || '').toLowerCase().includes(q) || String(m.id || '').includes(q))
    : list;

  if (filtered.length === 0) {
    amDirectoryTableBody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:20px;color:#94a3b8;">No matching account managers found.</td></tr>';
    return;
  }

  amDirectoryTableBody.innerHTML = filtered.map((m) => `
    <tr>
      <td><strong>${escapeHtml(m.name)}</strong></td>
      <td>${m.id != null ? `<code class="am-id-code">@${m.id}</code>` : '<span style="color:#64748b;">—</span>'}</td>
      <td>${m.email ? `<span class="am-email-text">${escapeHtml(m.email)}</span>` : '<span style="color:#64748b;">—</span>'}</td>
      <td>${amStatusTag(m)}</td>
      <td>${amActionCell(m)}</td>
    </tr>
  `).join('');
}

// Single-click "Link" promotes a suggested roster match to a verified @mention
// pair — persisted at runtime (data/am-promoted.json), never by editing source.
// "Unlink" removes that pairing. Member ids are cross-checked server-side
// against the live roster before they are accepted.
function amActionCell(m) {
  const token = encodeURIComponent(m.token || '');
  const id = m.id != null ? m.id : '';
  if (m.status === 'suggested' && id !== '' && token) {
    return `<button class="btn" style="padding:2px 10px;font-size:12px;" data-am-promote data-token="${token}" data-id="${id}" title="Confirm: the sheet name &quot;${escapeHtml(m.token || m.name)}&quot; will @mention this ClickUp user in completion comments from now on.">✅ Link</button>`;
  }
  if (m.status === 'linked' && m.source === 'promoted' && token) {
    return `<button class="btn" style="padding:2px 10px;font-size:12px;" data-am-unlink data-token="${token}" title="Remove this promoted pairing; the name returns to suggested / not linked.">↩︎ Unlink</button>`;
  }
  return '';
}

if (viewAllAmsBtn) viewAllAmsBtn.addEventListener('click', openAmDirectoryModal);
if (closeAmModalBtn) closeAmModalBtn.addEventListener('click', () => amDirectoryModal.classList.add('hidden'));
if (closeAmModalBottomBtn) closeAmModalBottomBtn.addEventListener('click', () => amDirectoryModal.classList.add('hidden'));
if (amSearchInput) {
  amSearchInput.addEventListener('input', (e) => {
    if (cachedAccountManagers) renderAmDirectoryTable(cachedAccountManagers, e.target.value);
  });
}

// Promote / unlink actions inside the AM directory table.
if (amDirectoryTableBody) {
  amDirectoryTableBody.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-am-promote], [data-am-unlink]');
    if (!btn) return;
    const token = decodeURIComponent(btn.getAttribute('data-token') || '');
    const memberId = btn.getAttribute('data-id') || '';
    const isUnlink = btn.hasAttribute('data-am-unlink');
    btn.disabled = true;
    try {
      const res = await fetch('/api/clickup/account-managers/promote', {
        method: isUnlink ? 'DELETE' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, memberId }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update pairing');
      cachedAccountManagers = data.accountManagers || [];
      applyAccountManagerMeta(data);
      renderAmDirectoryTable(cachedAccountManagers, amSearchInput ? amSearchInput.value : '');
      showToast(isUnlink ? `Unlinked "${token}"` : `Linked "${token}" — will be @mentioned in completion comments.`);
    } catch (err) {
      showToast(`Error: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

// --- Generate All Previews Flow ---
//
// Extracted so the Refresh button can rebuild the same way. Returns the server's
// result; throws on failure. Callers own their own button state and toasts.
async function runGenerateAll() {
  // This tab is the author of the set about to be published, so its own
  // "previews" broadcast must not clear the cache it is filling in below.
  localGenerateEcho = Date.now() + 60_000;
  const res = await fetch('/api/generate-all', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      month: currentOverview.selectedMonth.name,
      account: selectedAccount,
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    localGenerateEcho = 0;
    throw new Error(err.error || 'Failed to generate previews');
  }

  const data = await res.json();

  for (const p of data.previews) {
    const existing = generatedPreviews.get(p.websiteUrl);
    if (existing && existing.isCustomEdited) {
      // preserve edited fields
    } else {
      p.isCustomEdited = false;
      generatedPreviews.set(p.websiteUrl, p);
    }
  }

  // Previews were rebuilt from the current sheet: same for the AM directory.
  cachedAccountManagers = null;
  updateActionButtons();
  renderStats();
  renderSitesTable();
  return data;
}

busyClick(generateAllBtn, 'Generating Previews...', async () => {
  if (blockIfReadOnly()) return;

  try {
    const data = await runGenerateAll();
    let genMsg = `Generated ${data.generatedCount} email previews for review!`;
    if (data.missingSectionCount > 0) {
      genMsg += ` ⚠ ${data.missingSectionCount} report(s) have no section band — see the red "Missing Table" badge (rows were dropped).`;
    }
    showToast(genMsg, data.missingSectionCount > 0 ? 'error' : undefined);
  } catch (err) {
    console.error('Generate all error:', err);
    localGenerateEcho = 0;
    showToast(`Error: ${err.message}`, 'error');
  }
});

// --- Open Batch Modal ---
function openBatchModal(targetEmails, titleText) {
  if (targetEmails.length === 0) {
    alert('No unsent ready reports available to send.');
    return;
  }

  batchModalTitle.textContent = titleText;
  batchCountConfirm.textContent = targetEmails.length;
  batchMonthConfirm.textContent = monthLabelFor(currentOverview.selectedMonth.name);

  // Compute breakdown by account with smtp info
  const accountCounts = {};
  targetEmails.forEach((item) => {
    const acct = item.account || 'CW';
    accountCounts[acct] = (accountCounts[acct] || 0) + 1;
  });

  if (batchAccountBreakdown) {
    batchAccountBreakdown.innerHTML = Object.entries(accountCounts)
      .map(([acct, count]) => {
        const cfg = allAccountConfigs.find((a) => a.key === acct);
        const smtpInfo = cfg ? `${cfg.fromName} &lt;${escapeHtml(cfg.fromEmail)}&gt;` : acct;
        return `
          <div class="batch-smtp-row smtp-${acct.toLowerCase()}">
            <span class="badge-account badge-${acct.toLowerCase()}" style="flex-shrink:0;">${acct}</span>
            <span class="batch-smtp-count">${count}</span>
            <span class="batch-smtp-label">report${count !== 1 ? 's' : ''}</span>
            <span class="batch-smtp-via">via ${smtpInfo}</span>
          </div>
        `;
      })
      .join('');
  }

  batchConfirmView.classList.remove('hidden');
  batchProgressView.classList.add('hidden');
  confirmBatchSendBtn.classList.remove('hidden');
  cancelBatchBtn.textContent = 'Cancel';
  batchModal.classList.remove('hidden');

  batchModal._targetEmails = targetEmails;

  // Every opening starts locked again, so an unlock from a previous batch can
  // never carry over into this one.
  resetBatchConfirmGate();
}

// --- Typed confirmation for the batch send ---
//
// The batch button starts DISABLED. It unlocks only when the operator types
// SEND, or when Dry Run Mode is on (a dry run emails nobody, so it needs no
// typing). This is what stops a single stray click from emailing every client.
function updateBatchConfirmGate() {
  const isDryRun = batchDryRunCheckbox ? batchDryRunCheckbox.checked : false;
  const typedOk = batchConfirmInput
    ? batchConfirmInput.value.trim().toUpperCase() === SEND_CONFIRM_WORD
    : false;
  if (confirmBatchSendBtn) confirmBatchSendBtn.disabled = !(typedOk || isDryRun);
}

function resetBatchConfirmGate() {
  if (batchConfirmInput) batchConfirmInput.value = '';
  updateBatchConfirmGate();
}

if (batchConfirmInput) {
  batchConfirmInput.addEventListener('input', updateBatchConfirmGate);
  batchConfirmInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && confirmBatchSendBtn && !confirmBatchSendBtn.disabled) {
      e.preventDefault();
      confirmBatchSendBtn.click();
    }
  });
}

// Unchecking Dry Run re-locks the button until SEND is typed.
if (batchDryRunCheckbox) batchDryRunCheckbox.addEventListener('change', updateBatchConfirmGate);

// --- Reusable typed confirmation dialog ---
//
// Used by the bulk buttons in the ClickUp panel (Send to ClickUp, Sync Selected,
// Sync All) — every one of them can email a whole list of clients. It resolves
// true ONLY when the operator has typed SEND and pressed the confirm button, and
// it fails CLOSED: if the dialog is missing, the answer is "no".
let typedConfirmResolve = null;

function closeTypedConfirm(value) {
  const resolve = typedConfirmResolve;
  typedConfirmResolve = null;
  if (typedConfirmModal) typedConfirmModal.classList.add('hidden');
  if (typedConfirmInput) typedConfirmInput.value = '';
  if (typedConfirmGoBtn) typedConfirmGoBtn.disabled = true;
  if (resolve) resolve(value);
}

function updateTypedConfirmGate() {
  if (typedConfirmGoBtn) {
    typedConfirmGoBtn.disabled =
      !typedConfirmInput || typedConfirmInput.value.trim().toUpperCase() !== SEND_CONFIRM_WORD;
  }
}

function confirmTypedSend({ title, message, details = [], confirmLabel = 'Confirm & Send' }) {
  if (!typedConfirmModal || !typedConfirmGoBtn) {
    console.error('[confirm] typed confirmation dialog is unavailable — refusing to send');
    return Promise.resolve(false);
  }
  // If a confirmation is already open, it is superseded (answered "no").
  if (typedConfirmResolve) closeTypedConfirm(false);

  if (typedConfirmTitle) typedConfirmTitle.textContent = title || 'Confirm send';
  if (typedConfirmMessage) typedConfirmMessage.textContent = message || '';
  if (typedConfirmList) {
    typedConfirmList.innerHTML = (details || []).map((d) => `<li>${escapeHtml(d)}</li>`).join('');
    typedConfirmList.style.display = details && details.length ? '' : 'none';
  }
  typedConfirmGoBtn.textContent = confirmLabel;
  if (typedConfirmInput) typedConfirmInput.value = '';
  typedConfirmGoBtn.disabled = true;
  typedConfirmModal.classList.remove('hidden');
  if (typedConfirmInput) typedConfirmInput.focus();

  return new Promise((resolve) => {
    typedConfirmResolve = resolve;
  });
}

if (typedConfirmInput) typedConfirmInput.addEventListener('input', updateTypedConfirmGate);
if (typedConfirmInput) {
  typedConfirmInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && typedConfirmGoBtn && !typedConfirmGoBtn.disabled) {
      e.preventDefault();
      closeTypedConfirm(true);
    } else if (e.key === 'Escape') {
      closeTypedConfirm(false);
    }
  });
}
if (typedConfirmGoBtn) typedConfirmGoBtn.addEventListener('click', () => closeTypedConfirm(true));
if (typedConfirmCancelBtn) typedConfirmCancelBtn.addEventListener('click', () => closeTypedConfirm(false));
if (closeTypedConfirmBtn) closeTypedConfirmBtn.addEventListener('click', () => closeTypedConfirm(false));
if (typedConfirmModal) {
  typedConfirmModal.addEventListener('click', (e) => {
    if (e.target === typedConfirmModal) closeTypedConfirm(false);
  });
}

// Send All Ready / Unsent
sendRemainingBtn.addEventListener('click', () => {
  if (blockIfReadOnly()) return;
  const unsentReadyPreviews = [];
  currentOverview.sites.forEach((site) => {
    if (site.status === 'ready' && !isSiteSent(site.websiteUrl)) {
      const preview = generatedPreviews.get(site.websiteUrl);
      if (preview) unsentReadyPreviews.push(preview);
    }
  });

  openBatchModal(unsentReadyPreviews, `Send Ready Reports (${unsentReadyPreviews.length})`);
});

bannerSendBtn.addEventListener('click', () => {
  sendRemainingBtn.click();
});

// Send Selected
busyClick(sendSelectedBtn, 'Preparing...', async () => {
  if (blockIfReadOnly()) return;
  const selectedPreviews = [];
  for (const url of selectedSites) {
    let preview = generatedPreviews.get(url);
    if (!preview) {
      try {
        const siteObj = currentOverview.sites.find(s => s.websiteUrl === url);
        const acct = siteObj ? siteObj.account : 'CW';
        const res = await fetch(`/api/preview?websiteUrl=${encodeURIComponent(url)}&month=${encodeURIComponent(currentOverview.selectedMonth.name)}&account=${encodeURIComponent(acct)}`);
        if (res.ok) {
          preview = await res.json();
          preview.isCustomEdited = false;
          generatedPreviews.set(url, preview);
        }
      } catch (e) { }
    }
    if (preview) selectedPreviews.push(preview);
  }

  openBatchModal(selectedPreviews, `Send Selected Reports (${selectedPreviews.length})`);
});

// --- Execute Batch Send ---
busyClick(confirmBatchSendBtn, 'Sending...', async () => {
  if (blockIfReadOnly()) return;
  const isDryRun = batchDryRunCheckbox.checked;
  const emailsToSend = batchModal._targetEmails || [];

  if (emailsToSend.length === 0) return;

  if (!acquireSendLock()) return;

  // Send the latest approved revision, not this browser's cached copy: a
  // colleague may have edited one of these reports after it was generated.
  await hydratePreviewsFromShared(emailsToSend);

  batchConfirmView.classList.add('hidden');
  batchProgressView.classList.remove('hidden');
  confirmBatchSendBtn.classList.add('hidden');
  cancelBatchBtn.disabled = true;

  batchLogBox.innerHTML = '';
  batchProgressBar.style.width = '0%';

  let successCount = 0;
  let failCount = 0;
  let skippedCount = 0;

  for (let i = 0; i < emailsToSend.length; i++) {
    const item = emailsToSend[i];
    const acct = item.account || 'CW';
    batchProgressText.textContent = `[${acct}] Processing ${i + 1} of ${emailsToSend.length}: ${item.websiteUrl}...`;
    const percent = Math.round(((i + 1) / emailsToSend.length) * 100);
    batchProgressBar.style.width = `${percent}%`;
    batchProgressPercent.textContent = `${percent}%`;

    const toRecipients = Array.isArray(item.contacts) ? item.contacts : [item.contacts];

    try {
      const resp = await fetch('/api/send-single', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: toRecipients,
          subject: item.subject,
          html: item.html,
          account: acct,
          dryRun: isDryRun,
          // Carried explicitly: without these the shared board cannot key the
          // per-site badge (recordSend ignores a site-less send) and the ClickUp
          // lookup falls back to guessing the site from the subject line.
          websiteUrl: item.websiteUrl,
          timeTrackUrl: item.timeTrackUrl || item.clickupTimeTrackUrl,
          accountManager: item.accountManager || item.am,
          monthName: (currentOverview && currentOverview.selectedMonth && currentOverview.selectedMonth.name) || '',
        }),
      });
      const payload = await resp.json().catch(() => ({}));

      // The server refuses a second delivery of the same site+month. Report that
      // honestly instead of counting it as a fresh send.
      if (payload && payload.skipped) {
        skippedCount++;
        const skipItem = document.createElement('div');
        skipItem.className = 'log-item log-fail';
        skipItem.textContent = `⏭ [Skipped] [${acct}]: ${item.websiteUrl} — already sent this month (${payload.reason || 'duplicate'})`;
        batchLogBox.appendChild(skipItem);
        batchLogBox.scrollTop = batchLogBox.scrollHeight;
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }

      successCount++;
      // Report what actually happened in ClickUp too - a green "sent" line must
      // never hide a ClickUp task that stayed open.
      const cu = payload && payload.clickup;
      let cuNote = '';
      if (cu && cu.success) cuNote = ` | ClickUp #${cu.taskId} closed`;
      else if (cu && cu.dryRun) cuNote = ' | ClickUp dry-run';
      else if (cu && cu.error) cuNote = ` | ClickUp NOT closed: ${cu.error}`;
      else if (cu && cu.skipped) cuNote = ` | ClickUp skipped: ${cu.reason || 'not in progress'}`;

      recordDelivery({
        time: new Date().toLocaleTimeString(),
        account: acct,
        websiteUrl: item.websiteUrl,
        to: toRecipients.join(', '),
        subject: item.subject,
        status: 'sent',
        details:
          (isDryRun ? `[${acct}] Dry-run preview generated` : `[${acct}] Sent via SMTP (${item.fromEmail || ''})`) + cuNote,
        isDryRun,
      });

      const logItem = document.createElement('div');
      logItem.className = 'log-item log-success';
      logItem.textContent = `${isDryRun ? '📝 [Dry Run]' : '✅ [Sent]'} [${acct}]: ${item.websiteUrl} -> ${toRecipients.join(', ')}${cuNote}`;
      batchLogBox.appendChild(logItem);
    } catch (err) {
      failCount++;
      recordDelivery({
        time: new Date().toLocaleTimeString(),
        account: acct,
        websiteUrl: item.websiteUrl,
        to: toRecipients.join(', '),
        subject: item.subject,
        status: 'failed',
        details: `[${acct}] ${err.message}`,
        isDryRun,
      });

      const logItem = document.createElement('div');
      logItem.className = 'log-item log-fail';
      logItem.textContent = `❌ [${acct}] Failed: ${item.websiteUrl} - ${err.message}`;
      batchLogBox.appendChild(logItem);
    }

    batchLogBox.scrollTop = batchLogBox.scrollHeight;
    await new Promise((r) => setTimeout(r, 250));
  }

  cancelBatchBtn.disabled = false;
  cancelBatchBtn.textContent = 'Done';
  batchProgressText.textContent = `Completed: ${successCount} sent, ${skippedCount} skipped (already sent), ${failCount} failed.`;
  showToast(
    `Batch finished: ${successCount} sent` +
      (skippedCount ? `, ${skippedCount} skipped` : '') +
      (failCount ? `, ${failCount} failed` : '') +
      '.'
  );
  updateActionButtons();
  renderStats();
  renderSitesTable();
  releaseSendLock();
});

// --- Delivery Records Management ---
function recordDelivery(record) {
  sentHistory.unshift(record);
  renderHistoryTable();
}

function renderHistoryTable() {
  historyCountBadge.textContent = `${sentHistory.length} record${sentHistory.length !== 1 ? 's' : ''}`;

  if (sentHistory.length === 0) {
    historyTableBody.innerHTML = `
      <tr>
        <td colspan="7" class="history-empty">No emails sent yet in this session.</td>
      </tr>
    `;
    return;
  }

  historyTableBody.innerHTML = sentHistory
    .map((item) => {
      const badge = item.status === 'sent'
        ? (item.isDryRun ? '<span class="badge badge-in_progress">📝 Dry Run</span>' : '<span class="badge badge-sent">✅ Delivered</span>')
        : '<span class="badge badge-failed">❌ Failed</span>';

      const acctClass = (item.account || 'cw').toLowerCase();
      const acctBadge = `<span class="badge-account badge-${acctClass}">${escapeHtml(item.account || 'CW')}</span>`;

      return `
        <tr>
          <td style="color:var(--text-subtle);font-family:var(--font-mono);font-size:11px;">${item.time}</td>
          <td>${acctBadge}</td>
          <td><strong>${escapeHtml(item.websiteUrl)}</strong></td>
          <td style="font-family:var(--font-mono);font-size:11px;">${escapeHtml(item.to)}</td>
          <td style="font-size:11px;color:var(--text-muted);">${escapeHtml(item.subject)}</td>
          <td>${badge}</td>
          <td style="font-size:11px;color:var(--text-muted);">${escapeHtml(item.details)}</td>
        </tr>
      `;
    })
    .join('');
}

// --- Filter Tab Listeners ---
filterTabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    filterTabs.forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    currentFilter = tab.getAttribute('data-filter');
    renderSitesTable();
  });
});

// --- Search Listener ---
searchInput.addEventListener('input', (e) => {
  searchQuery = e.target.value.trim();
  renderSitesTable();
});

// --- Workspace Change Listener ---
if (workspaceSelect) {
  workspaceSelect.addEventListener('change', () => {
    selectedAccount = workspaceSelect.value;
    generatedPreviews.clear();
    selectedSites.clear();
    batchStatusBanner.classList.add('hidden');
    updateActionButtons();
    updateSmtpInfoBarActive();
    loadOverview(monthSelect.value || null, selectedAccount);
  });
}

// --- Month Change Listener ---
monthSelect.addEventListener('change', () => {
  const selected = monthSelect.value;
  generatedPreviews.clear();
  selectedSites.clear();
  batchStatusBanner.classList.add('hidden');
  updateActionButtons();
  loadOverview(selected, selectedAccount);
  // The colleague on the viewer link works on the same sheet column, so the
  // choice is published rather than kept to this browser.
  publishSharedMonth(selected);
});

// --- Refresh Modal Elements ---
const refreshConfirmModal = document.getElementById('refreshConfirmModal');
const confirmRefreshBtn = document.getElementById('confirmRefreshBtn');
const cancelRefreshBtn = document.getElementById('cancelRefreshBtn');
const refreshEditedCount = document.getElementById('refreshEditedCount');
const refreshEditedNotice = document.getElementById('refreshEditedNotice');
const refreshNoEditsNotice = document.getElementById('refreshNoEditsNotice');
const refreshModalDesc = document.getElementById('refreshModalDesc');

const REFRESH_BTN_DEFAULT_HTML = `
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <polyline points="23 4 23 10 17 10"></polyline>
    <polyline points="1 20 1 14 7 14"></polyline>
    <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
  </svg>
  Refresh`;

const REFRESH_BTN_LOADING_HTML = `
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="animation:spin 1s linear infinite">
    <polyline points="23 4 23 10 17 10"></polyline>
    <polyline points="1 20 1 14 7 14"></polyline>
    <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
  </svg>
  Refreshing...`;

// Guard: prevent stacking multiple refresh cycles from rapid button clicks
let refreshInProgress = false;

// ─── Smart merge helpers ──────────────────────────────────────────────────────

// Find the LAST match of a global regex in a string. Returns {index, match} or null.
// Used instead of String#search() (which only ever returns the FIRST match) so
// that when a user's own added paragraph happens to contain the phrase
// "Best regards" (e.g. they typed a personal sign-off), we still anchor on the
// real template signature line rather than the one buried in their edit.
function lastMatch(str, globalRe) {
  let m, last = null;
  const re = new RegExp(globalRe.source, globalRe.flags.includes('g') ? globalRe.flags : globalRe.flags + 'g');
  while ((m = re.exec(str)) !== null) {
    last = { index: m.index, match: m[0] };
    if (m.index === re.lastIndex) re.lastIndex++; // avoid infinite loop on zero-length match
  }
  return last;
}

// Collapse two (or more) sign-offs that end up adjacent to each other, e.g.
// "...here.\n\nBest Regards,\n\nBest Regards," -> "...here.\n\nBest Regards,"
// This is a defensive last line of protection inside reapplyInjection() so
// that even in an edge case we haven't anticipated, a duplicated "Best
// Regards," can never survive into the merged HTML.
function dedupeSignoff(html) {
  const dupeRe = /((?:<[^>]*>)?\s*Best\s+[Rr]egards,?\s*)(?:\s|<br\s*\/?>|<\/?p>)*\1/i;
  let out = html;
  for (let i = 0; i < 3 && dupeRe.test(out); i++) {
    out = out.replace(dupeRe, '$1');
  }
  return out;
}

/**
 * Find what the user ADDED between the original and edited HTML.
 *
 * EMAIL STRUCTURE:
 *   [Header/intro]
 *   [Dynamic plugin table — fetched from Google Sheets]
 *   <<< custom injection goes here >>>
 *   [Functionality Checks paragraph]   ← static footer starts here
 *   [Responsiveness paragraph]
 *   [Forms paragraph]
 *   [Everything is running smoothly paragraph]
 *   [Best Regards]
 *
 * PRIMARY strategy — "Functionality Checks" anchor:
 *   The static footer always starts with "Functionality Checks".
 *   We compare what sits BEFORE it in both the original and edited HTML.
 *   Whatever the user added between the dynamic table and that line = the
 *   custom injection. The table itself is excluded from comparison entirely.
 *
 * FALLBACK — "Best Regards" anchor (lastMatch):
 *   Used when "Functionality Checks" isn't found.
 *
 * Returns { injectedHtml, anchor } or null.
 */
function extractCustomInjection(originalHtml, editedHtml) {
  if (!originalHtml || !editedHtml) return null;

  const norm = (s) => s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const orig = norm(originalHtml);
  const edit = norm(editedHtml);
  if (orig === edit) return null;

  // ── Primary: "Functionality Checks" is the split point ──────────────────
  // This text is static and always comes right after the dynamic table,
  // so it's the cleanest boundary between "sheet data" and "user edits".
  const fcRe = /Functionality\s+Checks/i;
  const origFcIdx = orig.search(fcRe);
  const editFcIdx = edit.search(fcRe);

  if (origFcIdx > 0 && editFcIdx > 0) {
    // Grab everything BEFORE the footer in each version
    const origBeforeFc = orig.slice(0, origFcIdx);
    const editBeforeFc = edit.slice(0, editFcIdx);

    // Common prefix = shared header + table (identical in both)
    let pre = 0;
    const minLen = Math.min(origBeforeFc.length, editBeforeFc.length);
    while (pre < minLen && origBeforeFc[pre] === editBeforeFc[pre]) pre++;

    const injectedHtml = editBeforeFc.slice(pre).trim();

    if (injectedHtml && injectedHtml.length < orig.length * 0.5) {
      // Anchor = the opening tag + "Functionality Checks" from the original
      // (used to find the re-injection point in fresh HTML)
      const anchorMatch = orig.slice(origFcIdx - 10, origFcIdx + 60).match(/<[^>]*>\s*Functionality/);
      const anchor = anchorMatch
        ? orig.slice(origFcIdx - 10 + anchorMatch.index, origFcIdx + 60)
        : orig.slice(origFcIdx, origFcIdx + 60);
      return { injectedHtml, anchor };
    }
    return null; // nothing was added (or something went wrong)
  }

  // ── Fallback: LAST "Best Regards" as split-point ────────────────────────
  const brRe = /(<[^>]*>)?\s*Best\s+[Rr]egards/gi;
  const origBr = lastMatch(orig, brRe);
  const editBr = lastMatch(edit, brRe);

  if (origBr && editBr) {
    const origBeforeBr = orig.slice(0, origBr.index);
    const editBeforeBr = edit.slice(0, editBr.index);

    let pre = 0;
    const minLen = Math.min(origBeforeBr.length, editBeforeBr.length);
    while (pre < minLen && origBeforeBr[pre] === editBeforeBr[pre]) pre++;

    let injectedHtml = editBeforeBr.slice(pre).trim();
    // Strip any accidental trailing sign-off from the captured injection
    injectedHtml = injectedHtml.replace(/(<[^>]*>)?\s*Best\s+[Rr]egards,?\s*$/i, '').trim();

    if (injectedHtml && injectedHtml.length < orig.length * 0.6) {
      return { injectedHtml, anchor: origBr.match };
    }
    return null;
  }

  return null;
}

/**
 * Re-insert injectedHtml into freshHtml at the right position.
 *
 * Injection order (first match wins):
 *   1. Exact stored anchor text
 *   2. Before "Functionality Checks" paragraph (primary injection point)
 *   3. Before last "Best Regards"
 *   4. Before </body>, or append
 *
 * dedupeSignoff() runs as a final safety net.
 */
function reapplyInjection(freshHtml, injectedHtml, anchor) {
  if (!freshHtml || !injectedHtml) return freshHtml;

  const norm = (s) => s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const fresh = norm(freshHtml);
  const inj   = injectedHtml.trim();

  let merged = null;

  // 1. Exact anchor match (fastest, most precise)
  if (anchor) {
    const idx = fresh.indexOf(anchor);
    if (idx !== -1) {
      merged = fresh.slice(0, idx) + '\n' + inj + '\n' + fresh.slice(idx);
    }
  }

  // 2. "Functionality Checks" — inject right before the static footer
  if (!merged) {
    const fcIdx = fresh.search(/Functionality\s+Checks/i);
    if (fcIdx !== -1) {
      // Step back to the opening tag that wraps "Functionality Checks"
      const tagStart = fresh.lastIndexOf('<', fcIdx);
      const pos = tagStart !== -1 ? tagStart : fcIdx;
      merged = fresh.slice(0, pos) + '\n' + inj + '\n' + fresh.slice(pos);
    }
  }

  // 3. Last "Best Regards" fallback
  if (!merged) {
    const brMatch = lastMatch(fresh, /(<[^>]*>)?\s*Best\s+[Rr]egards/gi);
    if (brMatch) {
      merged = fresh.slice(0, brMatch.index) + '\n' + inj + '\n' + fresh.slice(brMatch.index);
    }
  }

  // 4. Last resort
  if (!merged) {
    const bodyClose = fresh.lastIndexOf('</body>');
    merged = bodyClose !== -1
      ? fresh.slice(0, bodyClose) + '\n' + inj + '\n' + fresh.slice(bodyClose)
      : fresh + '\n' + inj;
  }

  // Defensive: collapse any duplicate sign-offs
  return dedupeSignoff(merged);
}




/**
 * Core refresh logic.
 * 'keep'  → re-fetch fresh email HTML from Sheets for each customized site,
 *           then re-inject the stored custom block at the same position.
 *           Latest sheet data + your edits = merged result.
 * 'reset' → full refresh: discard the custom edits — here and in the shared
 *           store every other browser reads — then rebuild from the sheet.
 * 'plain' → nothing is customized in this browser: just re-read the sheet.
 */
async function doRefresh(mode = 'keep') {
  // Callers historically passed a boolean; both spellings work.
  const keepEdits = mode === true || mode === 'keep';
  const plain = mode === 'plain';

  if (refreshInProgress) return;
  refreshInProgress = true;
  try {
    refreshBtn.disabled = true;
    refreshBtn.innerHTML = REFRESH_BTN_LOADING_HTML;

    // Close the dialog the moment the work starts. It used to stay open for the
    // whole 10-45 s with nothing moving, which reads as "nothing happened"; the
    // toolbar button now carries the spinner for the entire run.
    if (refreshConfirmModal) refreshConfirmModal.classList.add('hidden');

    // Always invalidate the server-side Sheets cache so fresh data comes from Google
    await fetch('/api/cache/invalidate', { method: 'POST' }).catch(() => { });

    if (plain) {
      // Nothing here was customized, so there is nothing to protect and nothing
      // to throw away. Refresh the sheet data and leave the previews untouched.
      await loadOverview(monthSelect.value || null, selectedAccount);
      showToast('Data refreshed from Google Sheets!', 'success');
    } else if (keepEdits) {
      // Collect customized previews before clearing
      const customized = [];
      for (const [url, preview] of generatedPreviews.entries()) {
        if (preview.isCustomEdited) {
          customized.push({ url, preview });
        }
        generatedPreviews.delete(url); // clear all; will re-populate below
      }

      // Reload the overview (fresh data from Sheets)
      await loadOverview(monthSelect.value || null, selectedAccount);

      // Re-fetch fresh email HTML for each customized site and re-inject edits
      let mergedCount = 0;
      for (const { url, preview } of customized) {
        try {
          const month = currentOverview?.selectedMonth?.name || monthSelect?.value || '';
          const acctParam = preview.account ? `&account=${encodeURIComponent(preview.account)}` : '';
          const res = await fetch(
            `/api/preview?websiteUrl=${encodeURIComponent(url)}&month=${encodeURIComponent(month)}${acctParam}`
          );
          if (!res.ok) throw new Error('fetch failed');
          const freshData = await res.json();

          // Re-apply the stored custom injection into fresh HTML
          let mergedHtml = freshData.html;
          if (preview.customInjection) {
            mergedHtml = reapplyInjection(freshData.html, preview.customInjection, preview.injectionAnchor);
          } else {
            // No structured injection stored → keep the old custom HTML as-is
            mergedHtml = preview.html;
          }

          freshData.html = mergedHtml;
          freshData.baseHtml = freshData.html; // update base to new sheet content
          freshData.isCustomEdited = true;
          freshData.customInjection = preview.customInjection;
          freshData.injectionAnchor = preview.injectionAnchor;

          // Preserve custom subject / recipients if they were user-modified
          if (preview.subject && preview.subject !== freshData.subject) {
            freshData.subject = preview.subject;
          }
          const origContacts = Array.isArray(preview.contacts) ? preview.contacts.join(',') : preview.contacts;
          const freshContacts = Array.isArray(freshData.contacts) ? freshData.contacts.join(',') : freshData.contacts;
          if (origContacts !== freshContacts && preview.contacts?.length) {
            freshData.contacts = preview.contacts;
          }

          generatedPreviews.set(url, freshData);
          mergedCount++;
        } catch (_) {
          // If re-fetch fails, fall back to keeping the old custom version
          generatedPreviews.set(url, preview);
          mergedCount++;
        }
      }

      // The merged bodies are what this browser will send, so publish them too.
      // Otherwise the colleague keeps seeing the pre-refresh edit, and the send
      // path (which pulls the latest shared revision) would fetch that older
      // copy back over the merge.
      const merged = customized.map(({ url }) => generatedPreviews.get(url)).filter(Boolean);
      if (merged.length) {
        // Suppress the echo of this publish: on the same stream it looks like
        // someone else regenerating, which would clear the merge just built.
        localGenerateEcho = Date.now() + 30_000;
        fetch('/api/mailer/previews', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            month: (currentOverview && currentOverview.selectedMonth && currentOverview.selectedMonth.name) || null,
            previews: merged,
          }),
        }).catch(() => { });
      }

      showToast(
        mergedCount > 0
          ? `Refreshed with latest sheet data. ${mergedCount} custom edit(s) re-applied.`
          : 'Data refreshed from Google Sheets!',
        'success'
      );
    } else {
      // Full reset: discard the custom edits AND rebuild from the sheet, which is
      // exactly what the dialog promises. Clearing this browser's cache alone was
      // not enough — the shared store is what the "Edited" badge and the edited
      // body are drawn from, so the edit simply reappeared here and for everyone
      // else. Sent status is deliberately untouched: this discards report
      // content, not the record of what has already gone out.
      const month = (currentOverview && currentOverview.selectedMonth && currentOverview.selectedMonth.name)
        || monthSelect.value || '';

      await fetch('/api/mailer/previews/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ month }),
      }).catch(() => { });

      generatedPreviews.clear();
      selectedSites.clear();
      batchStatusBanner.classList.add('hidden');
      updateActionButtons();
      await loadOverview(monthSelect.value || null, selectedAccount);

      let rebuilt = 0;
      try {
        const data = await runGenerateAll();
        rebuilt = data.generatedCount || 0;
      } catch (err) {
        console.warn('[refresh] rebuild after reset failed:', err.message);
      }

      showToast(
        rebuilt > 0
          ? `Full refresh complete — ${rebuilt} previews rebuilt from the sheet, custom edits discarded.`
          : 'Custom edits discarded. Press "Generate All Previews" to rebuild from the sheet.',
        rebuilt > 0 ? 'success' : 'error'
      );
    }
  } catch (err) {
    showToast(`Refresh failed: ${err.message}`, 'error');
  } finally {
    refreshInProgress = false;
    refreshBtn.disabled = false;
    refreshBtn.innerHTML = REFRESH_BTN_DEFAULT_HTML;
    if (refreshConfirmModal) refreshConfirmModal.classList.add('hidden');
  }
}

// --- Refresh Button click --- always asks which kind of refresh ---

/**
 * How many reports carry custom edits, counting BOTH layers the way the
 * "Edited" badge in the sites table does: this browser's own copy OR the shared
 * store every dashboard reads.
 *
 * The shared half is what matters after a reload. Then the local cache is empty
 * while the badge is still on screen, so a local-only count said "no edits",
 * skipped the dialog and quietly ran the harmless re-read -- which is why
 * pressing Refresh looked like it did nothing.
 */
function customEditedPreviewCount() {
  const urls = new Set();
  for (const [url, preview] of generatedPreviews.entries()) {
    if (preview && preview.isCustomEdited) urls.add(sharedUrlKey(url));
  }
  const month = sharedMonthName();
  const bucket = (month && sharedState.previews && sharedState.previews[month]) || {};
  for (const [key, preview] of Object.entries(bucket)) {
    if (preview && preview.isCustomEdited) urls.add(key);
  }
  return urls.size;
}

/** Open the refresh dialog. Called on every Refresh click, no exceptions. */
function showRefreshDialog() {
  // Older markup without the dialog: fall back to the safe, non-destructive read.
  if (!refreshConfirmModal) {
    doRefresh('plain');
    return;
  }

  const edited = customEditedPreviewCount();
  if (refreshEditedCount) refreshEditedCount.textContent = edited;
  if (refreshEditedNotice) refreshEditedNotice.classList.toggle('hidden', edited === 0);
  if (refreshNoEditsNotice) refreshNoEditsNotice.classList.toggle('hidden', edited > 0);
  if (refreshModalDesc) {
    refreshModalDesc.textContent = edited > 0
      ? 'What would you like to do with your custom edits?'
      : 'Both options re-read the latest data from Google Sheets.';
  }

  // Always start on the option that cannot throw work away.
  const keepRadio = refreshConfirmModal.querySelector('input[value="keep"]');
  if (keepRadio) keepRadio.checked = true;

  refreshConfirmModal.classList.remove('hidden');
  if (confirmRefreshBtn) confirmRefreshBtn.focus();
}

refreshBtn.addEventListener('click', () => {
  // Refreshing re-reads Sheets and can discard previews: operator's job. The
  // colleague's dashboard keeps itself current over the live stream instead.
  if (READ_ONLY) return;
  // Block if a refresh is already running
  if (refreshInProgress) return;
  showRefreshDialog();
});

// --- Confirm Refresh Modal handlers ---
if (confirmRefreshBtn) {
  confirmRefreshBtn.addEventListener('click', () => {
    const selected = refreshConfirmModal.querySelector('input[name="refreshMode"]:checked');
    doRefresh(selected && selected.value === 'reset' ? 'reset' : 'keep');
  });
}

if (cancelRefreshBtn) {
  cancelRefreshBtn.addEventListener('click', () => {
    refreshConfirmModal.classList.add('hidden');
  });
}

// Close refresh modal on backdrop click
if (refreshConfirmModal) {
  refreshConfirmModal.addEventListener('click', (e) => {
    if (e.target === refreshConfirmModal) refreshConfirmModal.classList.add('hidden');
  });
}

// --- Close Modals ---
closeModalBtn.addEventListener('click', () => {
  disarmSingleSend();
  previewModal.classList.add('hidden');
});
closeBatchModalBtn.addEventListener('click', () => batchModal.classList.add('hidden'));
cancelBatchBtn.addEventListener('click', () => batchModal.classList.add('hidden'));

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// escapeHtml() alone does not make a value safe in an href: a cell reading
// "javascript:alert(1)" is perfectly escapable and still executes on click.
// This is the same rule as safeExternalUrl() in src/reportUtils.js, kept in
// step deliberately — a link is either an http(s) URL or it is not shown.
function safeExternalUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  return parsed.toString();
}

// ─── Conditional Email Notes ────────────────────────────────────────────────
// A registered condition (e.g. "a11y") is matched against each site's report tab
// as a cell shaped "<condition>:<link>"; when it matches, the stored message is
// added to that site's email above "Best Regards," with the link taken from the
// cell. The server owns the matching rules (src/reportUtils.js); this only manages
// the registry and never edits a spreadsheet.
const condNotesTableBody = document.getElementById('condNotesTableBody');
const condNotesCountBadge = document.getElementById('condNotesCountBadge');
const condNoteConditionInput = document.getElementById('condNoteConditionInput');
const condNoteMessageInput = document.getElementById('condNoteMessageInput');
const condNoteAddBtn = document.getElementById('condNoteAddBtn');
const condSheetsBothBtn = document.getElementById('condSheetsBothBtn');
// One checkbox per sheet. The set of ticked boxes is what an add or an edit
// applies to, so a note can cover both sheets in a single action.
const condSheetInputs = ['CW', 'RM']
  .map((k) => document.getElementById(`condSheet${k}`))
  .filter(Boolean);

const COND_SHEET_LABEL = { CW: '◯ CW', RM: '● RM' };
const condSheetOrder = (a, b) => Object.keys(COND_SHEET_LABEL).indexOf(a) - Object.keys(COND_SHEET_LABEL).indexOf(b);

function condSelectedSheets() {
  return condSheetInputs.filter((el) => el.checked).map((el) => el.value);
}

function condSetSheets(sheets) {
  const want = new Set((sheets || []).map((s) => String(s).toUpperCase()));
  condSheetInputs.forEach((el) => { el.checked = want.has(el.value); });
}

let condNotesEditing = null;   // { condition, accounts:[...] }

async function loadConditionalNotes() {
  if (!condNotesTableBody) return;
  try {
    // No account filter: the table shows every sheet at once, which is the only
    // way "this note is on both sheets" can be visible rather than inferred.
    const res = await fetch('/api/conditional-notes');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    renderConditionalNotes(data.notes || []);
  } catch (e) {
    condNotesTableBody.innerHTML =
      `<tr><td colspan="5" class="history-empty">Could not load notes: ${escapeHtml(e.message)}</td></tr>`;
    if (condNotesCountBadge) condNotesCountBadge.textContent = 'unavailable';
  }
}

// Notes are stored one record per sheet, so a condition on both sheets is two
// records. They are shown as one row, because that is how the operator thinks
// of it. If the two messages have drifted apart the row says so rather than
// quietly showing one of them.
function condGroupNotes(notes) {
  const byCondition = new Map();
  for (const n of notes) {
    const key = String(n.condition || '').toLowerCase();
    if (!byCondition.has(key)) byCondition.set(key, []);
    byCondition.get(key).push(n);
  }
  return [...byCondition.entries()].map(([condition, group]) => {
    const sorted = [...group].sort((a, b) => condSheetOrder(a.account, b.account));
    const messages = [...new Set(sorted.map((n) => String(n.message || '').trim()))];
    return {
      condition,
      notes: sorted,
      accounts: sorted.map((n) => n.account),
      message: messages[0] || '',
      diverged: messages.length > 1,
      enabled: sorted.every((n) => n.enabled !== false),
    };
  }).sort((a, b) => a.condition.localeCompare(b.condition));
}

function renderConditionalNotes(notes) {
  const groups = condGroupNotes(notes);
  if (condNotesCountBadge) {
    condNotesCountBadge.textContent = `${groups.length} condition${groups.length === 1 ? '' : 's'}`;
  }
  if (!groups.length) {
    condNotesTableBody.innerHTML =
      '<tr><td colspan="5" class="history-empty">No conditions registered. '
      + 'Add one above, then write <code>condition:link</code> in a site\'s report tab.</td></tr>';
    return;
  }

  condNotesTableBody.innerHTML = groups.map((g) => {
    const on = g.enabled;
    const preview = String(g.message).replace(/\s+/g, ' ').trim();
    const shown = preview.length > 140 ? `${preview.slice(0, 140)}…` : preview;
    const badges = g.accounts.map((a) =>
      `<span class="cond-sheet-badge">${escapeHtml(COND_SHEET_LABEL[a] || a)}</span>`).join(' ');
    const ids = g.notes.map((n) => n.id).join(',');
    return `<tr>
      <td><code class="code-chip">${escapeHtml(g.condition)}</code></td>
      <td>${badges}${g.diverged
    ? '<div style="color:#b45309; font-size:11px; margin-top:4px;" title="These sheets have different messages for this condition. Edit to make them the same.">&#9888; messages differ</div>'
    : ''}</td>
      <td title="${escapeHtml(preview)}">${escapeHtml(shown)}</td>
      <td>${on
    ? '<span style="color:var(--success,#16a34a); font-weight:600;">On</span>'
    : '<span style="color:var(--text-muted,#6b7280);">Off</span>'}</td>
      <td style="white-space:nowrap;">
        <button class="btn btn-secondary btn-sm" data-cond-toggle="${escapeHtml(ids)}">${on ? 'Disable' : 'Enable'}</button>
        <button class="btn btn-secondary btn-sm" data-cond-edit="${escapeHtml(ids)}">Edit</button>
        <button class="btn btn-secondary btn-sm" data-cond-del="${escapeHtml(ids)}">Remove</button>
      </td>
    </tr>`;
  }).join('');

  condNotesTableBody.querySelectorAll('[data-cond-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => updateConditionalNotes(btn.dataset.condToggle.split(','), null));
  });
  condNotesTableBody.querySelectorAll('[data-cond-edit]').forEach((btn) => {
    btn.addEventListener('click', () => startEditingConditionalNote(btn.dataset.condEdit.split(',')));
  });
  condNotesTableBody.querySelectorAll('[data-cond-del]').forEach((btn) => {
    btn.addEventListener('click', () => deleteConditionalNotes(btn.dataset.condDel.split(',')));
  });
}

function startEditingConditionalNote(ids) {
  loadConditionalNotes().then(async () => {
    try {
      const res = await fetch('/api/conditional-notes');
      const data = await res.json();
      const rows = (data.notes || []).filter((n) => ids.includes(n.id));
      if (!rows.length) return;
      condNotesEditing = {
        condition: rows[0].condition,
        accounts: rows.map((n) => n.account),
        ids: rows.map((n) => n.id),
      };
      condNoteConditionInput.value = rows[0].condition;
      condNoteMessageInput.value = rows[0].message;
      // Pre-tick exactly the sheets this condition is already on, so saving
      // without touching the boxes cannot silently drop a sheet.
      condSetSheets(rows.map((n) => n.account));
      condNoteAddBtn.textContent = `Update ${rows.length > 1 ? 'both sheets' : 'Note'}`;
      condNoteMessageInput.focus();
    } catch (_) { /* leave the list as it is */ }
  });
}

function resetConditionalNoteForm() {
  condNotesEditing = null;
  condNoteConditionInput.value = '';
  condNoteMessageInput.value = '';
  condNoteAddBtn.textContent = 'Add Note';
}

async function updateConditionalNotes(ids, patch) {
  try {
    for (const id of ids) {
      const res = await fetch('/api/conditional-notes/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...(patch || {}) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    }
    showToast(ids.length > 1 ? `Note updated on ${ids.length} sheets.` : 'Note updated.');
    await loadConditionalNotes();
  } catch (e) {
    showToast(`Could not update note: ${e.message}`, 'error');
  }
}

async function deleteConditionalNotes(ids) {
  const sheets = ids.length === 1 ? 'this sheet' : `these ${ids.length} sheets`;
  if (!confirm(`Remove this condition from ${sheets}? Emails for sites that match it will stop showing the message. `
    + 'This removes it from the ticked sheets only.')) return;
  try {
    for (const id of ids) {
      const res = await fetch('/api/conditional-notes/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    }
    showToast('Note removed.');
    if (condNotesEditing && condNotesEditing.ids.some((id) => ids.includes(id))) resetConditionalNoteForm();
    await loadConditionalNotes();
  } catch (e) {
    showToast(`Could not remove note: ${e.message}`, 'error');
  }
}

if (condSheetsBothBtn) {
  condSheetsBothBtn.addEventListener('click', () => {
    const allTicked = condSheetInputs.every((el) => el.checked);
    condSheetInputs.forEach((el) => { el.checked = !allTicked; });
  });
}

if (condNoteAddBtn) {
  busyClick(condNoteAddBtn, 'Saving...', async () => {
    const accounts = condSelectedSheets();
    const condition = condNoteConditionInput.value.trim();
    const message = condNoteMessageInput.value.trim();
    if (!accounts.length) {
      showToast('Tick at least one sheet.', 'error');
      return;
    }
    if (!condition || !message) {
      showToast('Both a condition and a message are required.', 'error');
      return;
    }
    // One action covers every ticked sheet. Adding posts the whole set at once.
    // Editing is two steps because it is genuinely two different operations: the
    // sheets that already have this condition are updated in place (which is what
    // makes a condition RENAME work — creating a new record instead would leave
    // the old one orphaned and firing), and a newly ticked sheet gets its own
    // record.
    const editing = condNotesEditing;
    const post = async (url, body) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    };
    try {
      if (editing) {
        for (const id of editing.ids) {
          await post('/api/conditional-notes/update', { id, condition, message });
        }
        for (const sheet of accounts) {
          if (editing.accounts.includes(sheet)) continue;
          // create-or-update for this one sheet: if it already had this
          // condition, its message is brought into line rather than rejected.
          await post('/api/conditional-notes', { accounts: [sheet], condition, message });
        }
      } else {
        await post('/api/conditional-notes', { accounts, condition, message });
      }
      showToast(editing
        ? `Note saved on ${accounts.length} sheet${accounts.length === 1 ? '' : 's'}.`
        : `Note added to ${accounts.length} sheet${accounts.length === 1 ? '' : 's'}.`);
      resetConditionalNoteForm();
      await loadConditionalNotes();
    } catch (e) {
      showToast(`Could not save note: ${e.message}`, 'error');
    }
  });
}

// Initial Load
fetchAccounts();
// The reporting month is shared, so ask the store for it before the first sheet
// read rather than rendering one month and reloading into another a moment
// later. If that fetch fails, adoptSharedMonth() still catches up once the
// overview is on screen.
fetch('/api/mailer/state', { cache: 'no-store' })
  .then((res) => (res.ok ? res.json() : null))
  .then((data) => {
    if (data && data.activeMonth) sharedState = { ...sharedState, ...data };
  })
  .catch(() => {})
  .finally(() => loadOverview(
    sharedState.activeMonthChosen ? sharedState.activeMonth : null,
    selectedAccount,
  ));
loadConditionalNotes();

// ============================================================
// ClickUp Bulk Actions Bar  — two-step: Load & Preview → Send
// ============================================================

/**
 * Updates the task-count badge to show how many loaded sites
 * have a ClickUp time-track URL.
 */
function updateCuBulkCount() {
  if (!cuBulkTaskCount || !currentOverview) return;
  const withTask = (currentOverview.sites || []).filter(
    (s) => s.timeTrackUrl && s.timeTrackUrl.includes('clickup.com')
  ).length;
  cuBulkTaskCount.textContent = `${withTask} sites with task URLs`;
}

/**
 * Syncs the preview-modal checkboxes with globalSendMode.
 */
function syncModalCheckboxesToMode() {
  if (!optSendEmail || !optSyncClickUp) return;
  if (globalSendMode === 'email+clickup') {
    optSendEmail.checked   = true;
    optSyncClickUp.checked = true;
  } else if (globalSendMode === 'email') {
    optSendEmail.checked   = true;
    optSyncClickUp.checked = false;
  } else if (globalSendMode === 'clickup') {
    optSendEmail.checked   = false;
    optSyncClickUp.checked = true;
  }
  updateSendActionButtons();
}

// --- Mode Segmented Control (right side of bulk bar) ---
cuModeBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    const newMode = btn.dataset.mode;
    if (!newMode) return;
    globalSendMode = newMode;
    cuModeBtns.forEach((b) => b.classList.toggle('active', b.dataset.mode === newMode));
    syncModalCheckboxesToMode();
    showToast(
      newMode === 'email+clickup'
        ? '✉ + ClickUp — email will also be sent'
        : '🔄 ClickUp only — no email to clients',
      'info'
    );
  });
});

// --- Modal close helpers ---
function closeCuBulkModal() {
  if (cuBulkPreviewModal) cuBulkPreviewModal.classList.add('hidden');
}
closeCuBulkModalBtn?.addEventListener('click', closeCuBulkModal);
cuBulkCancelBtn?.addEventListener('click', closeCuBulkModal);
cuBulkPreviewModal?.addEventListener('click', (e) => {
  if (e.target === cuBulkPreviewModal) closeCuBulkModal();
});

// --- Step 1: Load & Preview ClickUp ---
busyClick(cuLoadPreviewBtn, 'Loading...', async () => {
  if (!currentOverview) {
    showToast('Data not loaded yet — please refresh first.', 'error');
    return;
  }

  // The raw sheet header for the chosen month — option labels are display-only.
  const monthName = monthSelect?.value || '';
  const doEmail   = globalSendMode !== 'clickup';

  // Gather ALL sites that have a task URL (not just unsent)
  const candidates = (currentOverview.sites || []).filter(
    (s) => s.timeTrackUrl?.includes('clickup.com')
  );

  if (candidates.length === 0) {
    showToast('No sites with ClickUp task URLs found in the sheet.', 'error');
    return;
  }

  // Open modal in loading state
  cuBulkPreviewModal.classList.remove('hidden');
  cuBulkPreviewLoading.classList.remove('hidden');
  cuBulkPreviewTable.classList.add('hidden');
  cuBulkSendBtn.disabled = true;
  cuBulkPreviewData = [];

  // Update mode tag in footer
  if (cuBulkSendModeTag) {
    cuBulkSendModeTag.textContent = doEmail ? '✉ + ClickUp mode' : '🔄 ClickUp only mode';
  }

  // Fetch previews one by one (respects 5-min cache — no API flooding)
  let ready = 0, warnings = 0, noTask = 0, skipped = 0;
  const rows = [];

  for (let i = 0; i < candidates.length; i++) {
    const site = candidates[i];
    if (cuBulkLoadingLabel) {
      cuBulkLoadingLabel.textContent =
        `Loading ${i + 1} of ${candidates.length}: ${site.websiteUrl}…`;
    }

    let preview = null;
    try {
      const params = new URLSearchParams({
        timeTrackUrl:   site.timeTrackUrl || '',
        websiteUrl:     site.websiteUrl  || '',
        accountManager: site.accountManager || '',
        month:          monthName,
      });
      const res = await fetch(`/api/clickup/preview-task?${params}`);
      if (res.ok) preview = await res.json();
    } catch (e) {
      console.warn('[CU Bulk Load]', site.websiteUrl, e.message);
    }

    const hasTask = Boolean(preview?.taskId);
    const isWarn  = preview?.statusBadge === 'warning';
    const isClosed = preview?.currentStatus?.toLowerCase() === 'closed';
    // Only a task CURRENTLY "in progress" will be closed. Everything else is
    // listed, labelled, and left unticked - never silently promised a close.
    const willClose = preview?.willClose === true;
    const willSkip = hasTask && !isClosed && !isWarn && !willClose;

    if (!hasTask)      noTask++;
    else if (isWarn)   warnings++;
    else if (willSkip) skipped++;
    else               ready++;

    cuBulkPreviewData.push({ site, preview, selected: hasTask && !isClosed && !willSkip });
    rows.push({ site, preview, hasTask, isWarn, isClosed, willSkip });
  }

  // Build table rows
  if (cuBulkPreviewTableBody) {
    cuBulkPreviewTableBody.innerHTML = rows.map((r, idx) => {
      const { site, preview, hasTask, isWarn, isClosed, willSkip } = r;
      const isSelected = hasTask && !isClosed && !willSkip;
      const amLabel = preview?.accountManager?.matchedUsers?.length > 0
        ? preview.accountManager.matchedUsers.map((u) => `@${u.id} (${escapeHtml(u.name)})`).join(', ')
        : escapeHtml(site.accountManager || '—');
      const statusBadge = !hasTask
        ? '<span class="cu-badge cu-badge-no-task" style="font-size:10px">No Task URL</span>'
        : isClosed
          ? '<span class="cu-badge cu-badge-closed" style="font-size:10px">Already Closed</span>'
          : isWarn
            ? `<span class="cu-badge cu-badge-pending" style="font-size:10px">⚠ ${escapeHtml(preview?.currentStatus || 'Warning')}</span>`
            : willSkip
              ? `<span class="cu-badge cu-badge-pending" style="font-size:10px">⏭ ${escapeHtml(preview?.currentStatus || 'not in progress')} — left alone</span>`
              : `<span class="cu-badge cu-badge-ready" style="font-size:10px">${escapeHtml(preview?.currentStatus || 'active')}</span>`;
      const comment = preview?.commentText
        ? escapeHtml(preview.commentText).replace(/(@\d+)/g, '<mark class="cu-hl-mention">$1</mark>')
        : '<span style="color:var(--text-muted)">—</span>';
      return `
        <tr data-cu-idx="${idx}" class="${!hasTask || isClosed || willSkip ? 'row-muted' : ''}">
          <td><input type="checkbox" class="cu-row-check" data-idx="${idx}" ${isSelected ? 'checked' : ''} ${!hasTask || isClosed || willSkip ? 'disabled' : ''}></td>
          <td style="font-size:12px;font-weight:600">${escapeHtml(site.websiteUrl)}</td>
          <td style="font-size:11px">${amLabel}</td>
          <td style="font-size:11px;font-family:var(--font-mono)">${preview?.taskId ? '#' + preview.taskId : '—'}</td>
          <td>${statusBadge}</td>
          <td style="font-size:11px;max-width:280px;line-height:1.5">${comment}</td>
        </tr>`;
    }).join('');
  }

  // Update counts
  if (cuBulkReadyCount)   { cuBulkReadyCount.textContent   = `${ready} Ready`;    cuBulkReadyCount.style.display   = ready   > 0 ? '' : 'none'; }
  if (cuBulkWarningCount) { cuBulkWarningCount.textContent = `${warnings} ⚠`;    cuBulkWarningCount.style.display = warnings > 0 ? '' : 'none'; }
  if (cuBulkNoTaskCount)  { cuBulkNoTaskCount.textContent  = `${noTask} No URL`; cuBulkNoTaskCount.style.display  = noTask  > 0 ? '' : 'none'; }
  if (cuBulkSkippedCount) { cuBulkSkippedCount.textContent = `${skipped} Not In Progress`; cuBulkSkippedCount.style.display = skipped > 0 ? '' : 'none'; }
  if (cuBulkPreviewCount) cuBulkPreviewCount.textContent = `${candidates.length} sites`;

  // Switch loading → table
  cuBulkPreviewLoading.classList.add('hidden');
  cuBulkPreviewTable.classList.remove('hidden');

  // Enable send button only if there's something to send
  const sendable = cuBulkPreviewData.filter((d) => d.selected).length;
  cuBulkSendBtn.disabled = sendable === 0;
  if (cuBulkSendBtnLabel) {
    cuBulkSendBtnLabel.textContent = `Send to ClickUp (${sendable})`;
  }

  // Mark the bar as loaded
  if (cuPreviewReadyBadge) cuPreviewReadyBadge.classList.remove('hidden');
  if (cuSendAllClickUpBtn) {
    cuSendAllClickUpBtn.disabled = false;
    cuSendAllClickUpBtn.classList.remove('disabled');
  }

  // Dry-run tag
  if (cuBulkDryRunTag) {
    const isDryRun = !preview?.autoCloseEnabled; // use last preview result
    // Check any result for autoCloseEnabled
    const anyLive = cuBulkPreviewData.some((d) => d.preview?.autoCloseEnabled);
    cuBulkDryRunTag.textContent = anyLive ? '⚡ Live Mode' : '🛡️ Dry-Run Safe';
    cuBulkDryRunTag.className = anyLive
      ? 'cu-badge cu-badge-ready'
      : 'cu-badge cu-badge-pending';
    cuBulkDryRunTag.style.fontSize = '10px';
  }

  // Row-level checkbox wiring
  cuBulkPreviewTableBody?.querySelectorAll('.cu-row-check').forEach((cb) => {
    cb.addEventListener('change', () => {
      const idx = Number(cb.dataset.idx);
      if (cuBulkPreviewData[idx]) cuBulkPreviewData[idx].selected = cb.checked;
      const count = cuBulkPreviewData.filter((d) => d.selected).length;
      cuBulkSendBtn.disabled = count === 0;
      if (cuBulkSendBtnLabel) cuBulkSendBtnLabel.textContent = `Send to ClickUp (${count})`;
    });
  });

  // Select-all checkbox
  cuBulkSelectAll?.addEventListener('change', () => {
    const checked = cuBulkSelectAll.checked;
    cuBulkPreviewTableBody?.querySelectorAll('.cu-row-check:not(:disabled)').forEach((cb) => {
      cb.checked = checked;
      const idx = Number(cb.dataset.idx);
      if (cuBulkPreviewData[idx]) cuBulkPreviewData[idx].selected = checked;
    });
    const count = cuBulkPreviewData.filter((d) => d.selected).length;
    cuBulkSendBtn.disabled = count === 0;
    if (cuBulkSendBtnLabel) cuBulkSendBtnLabel.textContent = `Send to ClickUp (${count})`;
  });
});

// "Send All to ClickUp" bar button → just open the modal (same as load)
cuSendAllClickUpBtn?.addEventListener('click', () => {
  if (cuBulkPreviewData.length === 0) {
    // Haven't loaded yet — trigger load
    cuLoadPreviewBtn?.click();
  } else {
    cuBulkPreviewModal?.classList.remove('hidden');
  }
});

// --- Step 2: Send from modal ---
cuBulkSendBtn?.addEventListener('click', async () => {
  if (blockIfReadOnly()) return;
  const toSend = cuBulkPreviewData.filter((d) => d.selected && d.preview?.taskId);
  if (toSend.length === 0) {
    showToast('Nothing selected to send.', 'error');
    return;
  }

  // The raw sheet header for the chosen month — option labels are display-only.
  const monthName = monthSelect?.value || '';
  const doEmail   = globalSendMode !== 'clickup';
  const doClickUp = true; // always true here — this button is specifically for ClickUp

  if (doEmail) {
    const missingPreviews = toSend.filter((d) => !generatedPreviews.has(d.site.websiteUrl));
    if (missingPreviews.length > 0) {
      showToast(
        `⚠ ${missingPreviews.length} site${missingPreviews.length !== 1 ? 's' : ''} need email previews generated first (Step 1 on the main page).`,
        'error'
      );
      return;
    }
  }

  // Typed confirmation BEFORE the send lock, so cancelling can never leave the
  // lock held. (The lock used to be taken before the preview check above, whose
  // early return never released it — wedging every later send until a reload.)
  const confirmed = await confirmTypedSend({
    title: `${doEmail ? 'Send to' : 'Post to'} ${toSend.length} site${toSend.length !== 1 ? 's' : ''}`,
    message: doEmail
      ? 'This emails each client and posts its ClickUp comment.'
      : 'This posts a ClickUp comment for each site. No email is sent.',
    details: toSend.map((d) => d.site.websiteUrl),
    confirmLabel: doEmail ? 'Confirm & Send' : 'Confirm & Post',
  });
  if (!confirmed) return;

  if (!acquireSendLock()) return;

  cuBulkSendBtn.disabled = true;
  if (cuBulkSendBtnLabel) cuBulkSendBtnLabel.textContent = 'Sending…';

  let done = 0, errors = 0;
  for (const { site, preview } of toSend) {
    try {
      const emailPreview = generatedPreviews.get(site.websiteUrl);
      const res = await fetch('/api/clickup/sync-task', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          timeTrackUrl:   site.timeTrackUrl,
          websiteUrl:     site.websiteUrl,
          accountManager: site.accountManager,
          monthName,
          sendEmail:   doEmail,
          sendClickUp: doClickUp,
          ...(doEmail && emailPreview ? {
            to:      emailPreview.contacts,
            subject: emailPreview.subject,
            html:    emailPreview.html,
            account: emailPreview.account,
          } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
      recordDelivery({
        time:       new Date().toLocaleTimeString(),
        account:    site.account || '—',
        websiteUrl: site.websiteUrl,
        to:         (site.contacts || []).join(', '),
        subject:    emailPreview?.subject || '—',
        status:     'sent',
        details:    `ClickUp: ${data.clickup?.dryRun ? 'Dry-run' : 'Done'}${doEmail ? ' + Email sent' : ''}`,
        isDryRun:   data.clickup?.dryRun || false,
      });
      done++;
    } catch (err) {
      console.error(`[CU Bulk Send] ${site.websiteUrl}:`, err.message);
      errors++;
    }
    if (cuBulkSendBtnLabel) cuBulkSendBtnLabel.textContent = `Sending… ${done + errors}/${toSend.length}`;
  }

  closeCuBulkModal();
  cuBulkPreviewData = [];
  if (cuPreviewReadyBadge) cuPreviewReadyBadge.classList.add('hidden');
  if (cuSendAllClickUpBtn) {
    cuSendAllClickUpBtn.disabled = true;
    cuSendAllClickUpBtn.classList.add('disabled');
  }
  if (cuBulkSendBtnLabel) cuBulkSendBtnLabel.textContent = 'Send to ClickUp';

  showToast(
    errors === 0
      ? `✅ ClickUp messages sent for ${done} site${done !== 1 ? 's' : ''}!`
      : `⚠ ${done} sent, ${errors} failed — check console.`,
    errors > 0 ? 'error' : 'success'
  );
  updateActionButtons();
  renderStats();
  renderSitesTable();
  releaseSendLock();
});

// --- Send Selected from bulk bar (quick path for checked rows) ---
cuSendSelectedClickUpBtn?.addEventListener('click', () => {
  // Just trigger the load step — it will pre-select checked rows
  cuLoadPreviewBtn?.click();
});

// Keep 'Sync Selected' count updated from row checkboxes
function updateCuSelectedCount() {
  const count = selectedSites.size;
  if (cuSyncSelectedCount) cuSyncSelectedCount.textContent = count;
  if (cuSendSelectedClickUpBtn) {
    count > 0
      ? cuSendSelectedClickUpBtn.classList.remove('hidden')
      : cuSendSelectedClickUpBtn.classList.add('hidden');
  }
}

/**
 * Updates the task-count badge in the bulk bar to show how many
 * currently loaded sites have a ClickUp time-track URL in the sheet.
 */
function updateCuBulkCount() {
  if (!cuBulkTaskCount || !currentOverview) return;
  const withTask = (currentOverview.sites || []).filter(
    (s) => s.timeTrackUrl && s.timeTrackUrl.includes('clickup.com')
  ).length;
  cuBulkTaskCount.textContent = `${withTask} with task URLs`;
}

/**
 * Syncs the preview-modal checkboxes (optSendEmail / optSyncClickUp)
 * with the current globalSendMode so both controls are always in agreement.
 */
function syncModalCheckboxesToMode() {
  if (!optSendEmail || !optSyncClickUp) return;
  if (globalSendMode === 'email+clickup') {
    optSendEmail.checked  = true;
    optSyncClickUp.checked = true;
  } else if (globalSendMode === 'email') {
    optSendEmail.checked  = true;
    optSyncClickUp.checked = false;
  } else if (globalSendMode === 'clickup') {
    optSendEmail.checked  = false;
    optSyncClickUp.checked = true;
  }
  updateSendActionButtons();
}

// --- Mode Segmented Control ---
cuModeBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    const newMode = btn.dataset.mode;
    if (!newMode) return;
    globalSendMode = newMode;
    // Update active class
    cuModeBtns.forEach((b) => b.classList.toggle('active', b.dataset.mode === newMode));
    // Sync the per-preview checkboxes if the modal happens to be open
    syncModalCheckboxesToMode();
    showToast(
      newMode === 'email+clickup' ? '✉ + ClickUp — both will run when you send'
      : newMode === 'email'       ? '✉ Email only — ClickUp sync skipped'
                                  : '🔄 ClickUp only — no email will be sent to clients',
      'info'
    );
  });
});

// --- Sync Selected (ClickUp for checked rows) ---
busyClick(cuSyncSelectedBtn, 'Sending...', async () => {
  if (blockIfReadOnly()) return;
  if (selectedSites.size === 0) {
    showToast('No rows selected — tick some checkboxes first.', 'error');
    return;
  }

  const sites = (currentOverview?.sites || []).filter((s) => selectedSites.has(s.websiteUrl));
  const withTask = sites.filter((s) => s.timeTrackUrl?.includes('clickup.com'));

  if (withTask.length === 0) {
    showToast('None of the selected sites have a ClickUp task URL in the sheet.', 'error');
    return;
  }

  // The raw sheet header for the chosen month — option labels are display-only.
  const monthName = monthSelect?.value || '';
  const doEmail   = globalSendMode !== 'clickup';
  const doClickUp = globalSendMode !== 'email';

  const confirmed = await confirmTypedSend({
    title: `${doEmail ? 'Send emails to' : 'Sync ClickUp for'} ${withTask.length} selected site${withTask.length !== 1 ? 's' : ''}`,
    message: doEmail && doClickUp ? 'Emails each client and closes its ClickUp task.'
      : doClickUp ? 'Posts a ClickUp comment and closes the task. No email is sent.'
      : 'Emails each client. ClickUp is left alone.',
    details: withTask.map((s) => s.websiteUrl),
    confirmLabel: doEmail ? 'Confirm & Send' : 'Confirm & Post',
  });
  if (!confirmed) return;

  cuSyncSelectedBtn.disabled = true;
  let done = 0, errors = 0;
  for (const site of withTask) {
    try {
      const preview = generatedPreviews.get(site.websiteUrl);
      const res = await fetch('/api/clickup/sync-task', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          timeTrackUrl: site.timeTrackUrl,
          websiteUrl: site.websiteUrl,
          accountManager: site.accountManager,
          monthName,
          sendEmail: doEmail,
          sendClickUp: doClickUp,
          // Pass email payload if we're also emailing
          ...(doEmail && preview ? {
            to: preview.contacts,
            subject: preview.subject,
            html: preview.html,
            account: preview.account,
          } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
      recordDelivery({
        time: new Date().toLocaleTimeString(),
        account: site.account || '—',
        websiteUrl: site.websiteUrl,
        to: (site.contacts || []).join(', '),
        subject: preview?.subject || '—',
        status: 'sent',
        details: doClickUp ? `ClickUp sync: ${data.clickup?.dryRun ? 'Dry-run' : 'Done'}` : 'Email sent (no ClickUp)',
        isDryRun: data.clickup?.dryRun || false,
      });
      done++;
    } catch (err) {
      console.error(`[Bulk Sync] ${site.websiteUrl}:`, err.message);
      errors++;
    }
  }
  cuSyncSelectedBtn.disabled = false;
  showToast(
    errors === 0
      ? `✅ Synced ${done} site${done !== 1 ? 's' : ''} successfully!`
      : `⚠ ${done} synced, ${errors} failed — check console for details.`,
    errors > 0 ? 'error' : 'success'
  );
  renderStats();
  renderSitesTable();
});

// --- Sync All Ready (ClickUp for all unsent ready sites with task URL) ---
busyClick(cuSyncAllBtn, 'Sending...', async () => {
  if (blockIfReadOnly()) return;
  if (!currentOverview) {
    showToast('Data not loaded yet — please wait.', 'error');
    return;
  }

  // The raw sheet header for the chosen month — option labels are display-only.
  const monthName = monthSelect?.value || '';
  const doEmail   = globalSendMode !== 'clickup';
  const doClickUp = globalSendMode !== 'email';

  // Gather ready+unsent sites that have a ClickUp task URL
  const targets = (currentOverview.sites || []).filter((s) => {
    const ready = s.status === 'ready';
    const unsent = !isSiteSent(s.websiteUrl);
    const hasTask = s.timeTrackUrl?.includes('clickup.com');
    return ready && unsent && hasTask;
  });

  if (targets.length === 0) {
    showToast('No unsent ready sites with ClickUp task URLs found.', 'error');
    return;
  }

  // If email mode: require previews to be generated first
  if (doEmail) {
    const missing = targets.filter((s) => !generatedPreviews.has(s.websiteUrl));
    if (missing.length > 0) {
      showToast(`⚠ Generate previews first — ${missing.length} site${missing.length !== 1 ? 's' : ''} not yet previewed.`, 'error');
      return;
    }
  }

  const modeLabel = doEmail && doClickUp ? 'Send Emails + Sync ClickUp'
                    : doClickUp           ? 'Sync ClickUp only (no email)'
                                          : 'Send Emails only (no ClickUp)';

  const confirmed = await confirmTypedSend({
    title: `${modeLabel} - ${targets.length} ready site${targets.length !== 1 ? 's' : ''}`,
    message: doEmail && doClickUp ? 'Emails each client and closes its ClickUp task.'
      : doClickUp ? 'Posts a ClickUp comment and closes the task. No email is sent.'
      : 'Emails each client. ClickUp is left alone.',
    details: targets.map((s) => s.websiteUrl),
    confirmLabel: doEmail ? 'Confirm & Send' : 'Confirm & Post',
  });
  if (!confirmed) return;

  // Inject a live progress indicator into the bulk bar's right side
  cuSyncAllBtn.disabled = true;
  const progressContainer = document.createElement('div');
  progressContainer.className = 'cu-bulk-progress';
  progressContainer.innerHTML = `
    <span id="cuBulkProgressLabel">0 / ${targets.length}</span>
    <div class="cu-bulk-progress-bar"><div class="cu-bulk-progress-fill" id="cuBulkProgressFill" style="width:0%"></div></div>
  `;
  cuSyncAllBtn.parentElement?.appendChild(progressContainer);

  let done = 0, errors = 0;
  for (const site of targets) {
    try {
      const preview = generatedPreviews.get(site.websiteUrl);
      const res = await fetch('/api/clickup/sync-task', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          timeTrackUrl: site.timeTrackUrl,
          websiteUrl: site.websiteUrl,
          accountManager: site.accountManager,
          monthName,
          sendEmail: doEmail,
          sendClickUp: doClickUp,
          ...(doEmail && preview ? {
            to: preview.contacts,
            subject: preview.subject,
            html: preview.html,
            account: preview.account,
          } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
      recordDelivery({
        time: new Date().toLocaleTimeString(),
        account: site.account || '—',
        websiteUrl: site.websiteUrl,
        to: (site.contacts || []).join(', '),
        subject: preview?.subject || '—',
        status: 'sent',
        details: doClickUp ? `ClickUp sync: ${data.clickup?.dryRun ? 'Dry-run' : 'Done'}` : 'Email sent',
        isDryRun: data.clickup?.dryRun || false,
      });
      done++;
    } catch (err) {
      console.error(`[Sync All] ${site.websiteUrl}:`, err.message);
      errors++;
    }
    // Update progress
    const pct = Math.round(((done + errors) / targets.length) * 100);
    const fillEl = document.getElementById('cuBulkProgressFill');
    const labelEl = document.getElementById('cuBulkProgressLabel');
    if (fillEl) fillEl.style.width = `${pct}%`;
    if (labelEl) labelEl.textContent = `${done + errors} / ${targets.length}`;
  }

  progressContainer.remove();
  cuSyncAllBtn.disabled = false;
  showToast(
    errors === 0
      ? `✅ All ${done} site${done !== 1 ? 's' : ''} synced!`
      : `⚠ ${done} synced, ${errors} failed — check console.`,
    errors > 0 ? 'error' : 'success'
  );
  updateActionButtons();
  renderStats();
  renderSitesTable();
});

// Sync the bulk count whenever new data loads
const _origLoadOverview = window._origLoadOverview || null;
// We hook into renderStats since that's called after every data refresh
const _origRenderStats = renderStats;
// Patch renderStats to also update the ClickUp count
// (We can't easily monkey-patch since it's a function declaration, but we call it explicitly)
// Instead call updateCuBulkCount() in the load flow below.

// Start the shared live view (state fetch + SSE). Deliberately last: every
// helper it uses is defined above, and bootSharedView() must not run before
// the DOM elements it reads exist.
bootSharedView();