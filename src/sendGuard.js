/**
 * sendGuard.js - "never deliver the same report twice" latch.
 *
 * WHY
 * ---
 * The dashboard has several send buttons (Send All Ready Reports, Send All
 * Unsent, Send Selected, Send All to ClickUp). The only thing that stopped a
 * second delivery was `sentHistory` in the browser tab: an in-memory array that
 * two buttons (or two tabs, or a double click) can both race past, because both
 * requests are already in flight before either one records anything. A real
 * incident: one report went out twice by email and the ClickUp task got a
 * second comment.
 *
 * So the guard lives on the SERVER, where it cannot be raced:
 *
 *   1. claim()  - reserves a key BEFORE any network call is made. The
 *                 check-and-set is synchronous, and Node runs one handler at a
 *                 time, so two concurrent requests can only ever claim a key
 *                 once. The loser gets { ok:false } and is told to stand down.
 *   2. confirm() - once the delivery actually happened, the key is written to
 *                 data/send-guard.json so the block survives restarts.
 *   3. release() - on a delivery error the reservation is dropped, so a genuine
 *                 retry after a failure is still allowed.
 *
 * Keys are `channel|ACCOUNT|site|YYYY-month`. Two channels are tracked
 * separately:
 *
 *   email   - one client email per site per month.
 *   clickup - one ClickUp comment/close-out per site per month. Separate so the
 *             legit "email first, then finish ClickUp" flow still works, while a
 *             repeated ClickUp post is refused.
 *
 * A key that cannot be built (no site URL or no month) is left UNGUARDED rather
 * than guessed at, so ad-hoc emails keep working.
 */

import { dbRead, dbWrite } from './db.js';

const STORE = 'send-guard';

/** Keys reserved by a request that has not finished yet (this process). */
const inflight = new Set();

/** Parsed data/send-guard.json, loaded once and kept in step by confirm(). */
let cache = null;

function load() {
  if (cache) return cache;
  try {
    const raw = dbRead(STORE);
    cache = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    cache = {};
  }
  return cache;
}

function save() {
  try {
    dbWrite(STORE, cache);
  } catch (e) {
    console.warn('[send-guard] Could not persist send registry:', e.message);
  }
}

const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

const ABBREV = {
  jan: 'january', feb: 'february', mar: 'march', apr: 'april', jun: 'june',
  jul: 'july', aug: 'august', sep: 'september', sept: 'september',
  oct: 'october', nov: 'november', dec: 'december',
};

/** `https://www.Foo.com/` -> `foo.com` */
export function normalizeSiteUrl(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
}

/**
 * Any month spelling used across the app ("October", "October 26",
 * "October 2026", "2026-10") becomes one stable `YYYY-month` key, so the same
 * report is recognised no matter which button or which screen sent it.
 */
export function normalizeMonthKey(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';

  let month = '';
  for (const m of MONTHS) {
    if (new RegExp(`(^|[^a-z])${m}`).test(s)) { month = m; break; }
  }
  if (!month) {
    for (const [abbr, full] of Object.entries(ABBREV)) {
      if (new RegExp(`(^|[^a-z])${abbr}([^a-z]|$)`).test(s)) { month = full; break; }
    }
  }
  if (!month) return '';

  let year = new Date().getFullYear();
  const y4 = s.match(/\b(20\d{2})\b/);
  if (y4) {
    year = Number(y4[1]);
  } else {
    // "september-26" style 2-digit suffix: >= 24 is a year, below that is a day
    const y2 = s.match(/[-_\s/](\d{2})\s*$/);
    if (y2 && Number(y2[1]) >= 24) year = 2000 + Number(y2[1]);
  }
  return `${year}-${month}`;
}

/**
 * `email|nhghotels.com|2026-october`, or null when unidentifiable.
 *
 * The account is deliberately NOT part of the key: the same report can be
 * started from screens that name different accounts (the batch path sends the
 * site's own account, the preview modal sends the currently selected "Send Via"
 * SMTP account). Including it would let those two disagree and wave a duplicate
 * through. A site belongs to one client, so site+month+channel is the identity
 * that matters. The account is still recorded as metadata.
 */
export function reportSendKey({ channel, account, websiteUrl, monthName }) {
  if (!channel) return null;
  const site = normalizeSiteUrl(websiteUrl);
  const month = normalizeMonthKey(monthName);
  if (!site || !month) return null;
  return `${channel}|${site}|${month}`;
}

/**
 * Reserve the right to deliver. MUST be called before any send happens.
 * @returns {{ ok: boolean, key: string|null, reason?: string, existing?: object }}
 */
export function claimReportSend(args) {
  const key = reportSendKey(args);
  if (!key) return { ok: true, key: null }; // unidentifiable -> unguarded

  if (inflight.has(key)) {
    return { ok: false, key, reason: 'in_flight' };
  }
  const existing = load()[key];
  if (existing) {
    return { ok: false, key, reason: 'already_sent', existing };
  }
  inflight.add(key);
  return { ok: true, key };
}

/** Mark a claimed delivery as done and persist it across restarts. */
export function confirmReportSend(key, meta = {}) {
  if (!key) return;
  inflight.delete(key);
  const store = load();
  store[key] = { at: new Date().toISOString(), ...meta };
  save();
}

/** Give a claim back after a failure so the operator can retry. */
export function releaseReportSend(key) {
  if (key) inflight.delete(key);
}

/** Read-only check, for status endpoints and the UI. */
export function isReportSent(args) {
  const key = reportSendKey(args);
  if (!key) return false;
  return inflight.has(key) || Boolean(load()[key]);
}

/** Whole registry, newest first. */
export function listSentReports() {
  const store = load();
  return Object.entries(store)
    .map(([key, value]) => ({ key, ...value }))
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
}
