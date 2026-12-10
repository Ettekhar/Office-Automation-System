/**
 * sheets.js
 *
 * All Google Sheets API calls are funnelled through two protective layers:
 *
 *  1. Cache  — serves results from memory; zero API calls on a cache hit.
 *              (5-minute TTL by default, configurable via SHEETS_CACHE_TTL_MS)
 *
 *  2. Queue  — on a cache miss, the actual HTTP request is placed in a FIFO
 *              serial queue.  The queue processes one request at a time with a
 *              minimum 1 400 ms gap between calls, capping real throughput at
 *              ~43 requests / minute (well under Google's 60 req/min limit).
 *
 *              Because the queue is SERIAL, even if the browser fires 100
 *              concurrent preview requests they will not burst the API — each
 *              one waits its turn.  Requests that arrive for the same cache key
 *              while a fetch is already in-flight are DEDUPLICATED (only one
 *              HTTP call is made; all waiters receive the same result).
 *
 *  3. Retry  — if a 429 still slips through (e.g. other processes using the
 *              same service account), the call is retried with exponential
 *              back-off: 3 s → 6 s → 12 s → 24 s → 48 s (max 5 retries).
 *
 * ─── CHANGELOG (month-column fixes) ─────────────────────────────────────────
 *  - Older revisions of this file tried string/word-only month matching,
 *    which broke on multi-year sheets (see the timeline-based approach
 *    below for the real fix — it supersedes everything in this note).
 *
 * ─── CHANGELOG (year-aware timeline — the real fix) ─────────────────────────
 *  - The sheet spans MULTIPLE YEARS ("October 2022", "October 2024", bare
 *    "October" all coexist). Matching by month-word only (ignoring year)
 *    caused every October ever to be flagged as a "duplicate" of each other.
 *  - buildMonthTimeline() now walks the header row left→right and resolves
 *    every column to a real (monthIndex, year): explicit years anchor it,
 *    and a BARE month name inherits its year from the column immediately
 *    before it (inferYearFromSequence) — NEVER from the system clock. A
 *    bare "September" right after "August 25" resolves to September 2025,
 *    not "whatever year it is today," which is what was causing new columns
 *    to jump straight to the current real-world year and leave a trail of
 *    blank filler columns behind.
 *  - appendMonthColumn and syncSiteStatusToSheet both match against this
 *    year-resolved timeline, so same-name-different-year columns are never
 *    confused, and genuine same-month-same-year duplicates are still
 *    auto-merged (keeping whichever copy has data).
 *  - Added removeEmptyTrailingMonthColumns(): a one-off cleanup utility to
 *    strip trailing columns that have a header but no data in any row, or
 *    no header at all.
 *  - Removed dead code (an unused re-read of headers in appendMonthColumn).
 *
 * ─── CHANGELOG (Dev Tracker: TWO column layouts — header-driven resolution) ──
 *  - Supersedes the "Dev Tracker 7-column fix" note below: assuming the 7-column
 *    A:G layout for EVERY tab was still wrong, because only some tabs were
 *    migrated. Verified live on 2026-09-15:
 *      OLD 5-col → AnsAngel coalition, Nines Hotel, Sara Paris Booth,
 *                  Bunting& Murray Construction
 *                  A=URL B=Status C=Feedbacks URL D=Date E=Note/Updates
 *      NEW 7-col → The House, Reitz Union
 *                  A=URL B=Status C=Development-Date D=Development-Updates
 *                  E=Feedbacks URL F=Feedback-Date G=Feedback-Note/Updates
 *    Fixed-position reads therefore put an OLD tab's Feedback URL into
 *    devDate, its Date into devNotes, and never read its real Note/Updates
 *    column; fixed-position writes (always A:G) shifted an OLD tab's C/D/E
 *    values two columns to the right on every dashboard edit.
 *  - Added resolveDevTrackerColumns() / resolveDevTrackerLayout() /
 *    devTrackerRowWidth(): every dev-tracker read AND write now maps fields
 *    through the tab's OWN header row, sized to that tab's width. Falls back
 *    to the 7-column default only when a header row can't be understood.
 *  - fetchDevTrackerSheetData() now reads A1:Z500 (instead of A1:G500) and
 *    reports the resolved `columns` per project for debugging.
 *  - New tabs created via createNewProjectTabWithSitemapInSheet() still get the
 *    7-column NEW layout (unchanged).
 *
 * ─── CHANGELOG (Dev Tracker 7-column fix) ───────────────────────────────────
 *  - The Dev Tracker sheet grew two new columns (Development-Date,
 *    Development-Updates) inserted at C/D, which pushed the original
 *    Feedback URL/Date/Notes from C/D/E to E/F/G. All Dev Tracker read AND
 *    write functions were still hardcoded to a 5-column A:E layout, so:
 *      - fetchDevTrackerSheetData was reading Development-Date into
 *        feedbackUrl, Development-Updates into date, Feedback URL into
 *        notes — and never even fetching the real Feedback-Date /
 *        Feedback-Notes columns (F/G) at all.
 *      - Every write function (updateDevTrackerRowInSheet,
 *        appendDevTrackerRowInSheet, createNewFeedbackRoundInSheet,
 *        bulkAppendSitemapUrlsInSheet, createNewProjectTabWithSitemapInSheet)
 *        wrote A:E in the old order, so anything the app wrote back would
 *        also land in the wrong columns and clobber the new C/D fields.
 *  - Fixed: all Dev Tracker functions now read/write the full A:G range with
 *    the real 7-column layout: A=URL, B=Status, C=Development-Date,
 *    D=Development-Updates, E=Feedback URL, F=Feedback-Date, G=Feedback-Notes.
 *  - fetchDevTrackerSheetData now surfaces devDate/devNotes alongside the
 *    existing feedbackUrl/date/notes fields per item, so a single row can
 *    contribute two distinct dated work entries (a dev entry and a feedback
 *    entry) instead of one blended/garbled one.
 */

import { google } from 'googleapis';
import { JWT } from 'google-auth-library';
import fs from 'fs';
import { config } from './config.js';
// getSheetCredentials is the single source of truth for which spreadsheet each
// tab lives in. It was referenced bare in syncDailyReviewToSheet() and
// batchUpdateDailyReview(), but never imported, so every Daily Review write died
// on "getSheetCredentials is not defined" and the reconcile pass logged the
// failure per user while appearing to continue.
import { getSheetCredentials } from './db.js';
import {
  resolveColumns,
  rowWidth,
  writeFields,
  inferColumnKind,
  headerKey,
} from './tabSchema.js';
import { resolveUserTabUrlColumn, getUserTabFallbackUrlColumn } from './columnMap.js';
import {
  cacheGet,
  cacheSet,
  cacheDelete,
  peekStale,
  observeStaleServe,
  observeRefresh,
  swrEnabled,
  maxStaleMs,
  tabTitlesCacheKey,
  tabMetaCacheKey,
  tabValuesCacheKey,
  invalidateCache,
  invalidateCacheForSpreadsheet,
} from './sheetsCache.js';

// ─── Minimum ms between consecutive real API calls ──────────────────────────
// 60 000 ms / 43 = ~1 395 ms  → keeps us at ≤43 req/min (quota is 60).
const QUEUE_INTERVAL_MS = Number(process.env.SHEETS_QUEUE_INTERVAL_MS || 1400);

// A single Google call (or its 429 retry loop) must never wedge the serial
// queue forever. Without this watchdog one hung request blocks every later
// read in the isolate — that is what made Sheet Manager hang until the Worker
// timed out while the top-bar month endpoint kept serving stale cache data.
const QUEUE_TASK_TIMEOUT_MS = Number(process.env.SHEETS_QUEUE_TASK_TIMEOUT_MS || 45000);

/**
 * Keep a background promise alive for the lifetime of a Cloudflare Worker
 * invocation. In Node this is a no-op; the Worker sets the hook from
 * ctx.waitUntil() in dashboard-worker.js.
 *
 * This is REQUIRED for stale-while-revalidate: the response is sent
 * immediately, and without waitUntil the runtime cancels the refresh that was
 * supposed to cache the new sheet column. The stale value then survives until
 * eviction, which is exactly how a newly added month stayed invisible.
 */
function keepAlive(promise) {
  const waitUntil = globalThis.__OFFICEOS_WAIT_UNTIL__;
  if (typeof waitUntil === 'function') {
    try { waitUntil(promise); } catch {}
  }
}

function withTaskTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)),
      ms,
    );
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// ─── Shared API client ───────────────────────────────────────────────────────
let sheetsClient = null;

export async function getSheetsClient() {
  if (sheetsClient) return sheetsClient;

  const keyFile = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_JSON
    ? JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_KEY_JSON)
    : JSON.parse(fs.readFileSync(config.serviceAccountKeyPath, 'utf8'));

  const auth = new JWT({
    email: keyFile.client_email,
    key: keyFile.private_key,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  await auth.authorize();

  sheetsClient = google.sheets({ version: 'v4', auth });
  return sheetsClient;
}

export function resetSheetsClient() {
  sheetsClient = null;
}

// ─── Serial Request Queue ────────────────────────────────────────────────────
/**
 * A simple FIFO async queue.
 * - One task executes at a time.
 * - A mandatory pause of QUEUE_INTERVAL_MS follows each completion.
 * - In-flight deduplication: multiple callers waiting for the same cacheKey
 *   share a single pending Promise (only one HTTP request is issued).
 */
const queue = [];
let queueRunning = false;
// Heartbeat for the watchdog below: the timestamp of the last time the loop
// made progress (started a task or finished its cool-down).
let queueBeatAt = 0;
const inFlight = new Map(); // cacheKey → { promise, startedAt }

// On Cloudflare a Worker cancels pending timers and I/O the moment the request
// that created them finishes unless they are registered with ctx.waitUntil().
// The queue loop is NOT owned by any single request, so it could be cancelled
// mid-await and leave queueRunning === true with an empty queue: every later
// read then queued and never ran, and all reads on that isolate timed out until
// it was recycled. That is the "Sheet data read timed out after 25s" error.
// Two guards keep that from wedging anything:
//   * this watchdog restarts the loop if it has not advanced in a long time;
//   * keepAlive() on each task (and the cool-down) stops the cancellation.
const QUEUE_WEDGE_SLACK_MS = Number(process.env.SHEETS_QUEUE_WEDGE_SLACK_MS || 15000);
const QUEUE_WEDGE_MS = QUEUE_TASK_TIMEOUT_MS + QUEUE_WEDGE_SLACK_MS;
const INFLIGHT_MAX_MS = QUEUE_TASK_TIMEOUT_MS + QUEUE_WEDGE_SLACK_MS;

/** True when the loop has not advanced for so long that it must be dead. */
export function isQueueWedged(now = Date.now()) {
  return queueRunning && now - queueBeatAt > QUEUE_WEDGE_MS;
}

/** Diagnostic snapshot of the serial queue (also asserted by the test suite). */
export function getQueueHealth() {
  return { running: queueRunning, msSinceBeat: queueBeatAt ? Date.now() - queueBeatAt : null, queued: queue.length, inFlight: inFlight.size };
}

async function processQueue() {
  if (queueRunning) return;
  queueRunning = true;
  queueBeatAt = Date.now();

  try {
    while (queue.length > 0) {
      const { fn, resolve, reject } = queue.shift();
      const task = Promise.resolve().then(fn);
      keepAlive(task.catch(() => {}));
      try {
        resolve(await withTaskTimeout(task, QUEUE_TASK_TIMEOUT_MS, 'Sheets API call'));
      } catch (err) {
        reject(err);
      }
      queueBeatAt = Date.now();
      // Mandatory cool-down between real API calls
      if (queue.length > 0) {
        const sleep = new Promise((r) => setTimeout(r, QUEUE_INTERVAL_MS));
        keepAlive(sleep);
        await sleep;
        queueBeatAt = Date.now();
      }
    }
  } finally {
    queueRunning = false;
    // A task can add work while the loop is unwinding (or a timeout can let
    // the loop finish with a late arrival). Never strand it.
    if (queue.length > 0) processQueue();
  }
}

/**
 * Enqueue an API call.  Returns the same Promise for duplicate in-flight keys.
 */
function enqueue(cacheKey, fn) {
  const now = Date.now();

  // Deduplicate: if the same key is already being fetched, join that Promise.
  // But never join a corpse — an entry older than the task timeout belongs to a
  // request that was cancelled, so drop it and start a fresh attempt.
  const existing = inFlight.get(cacheKey);
  if (existing && now - existing.startedAt < INFLIGHT_MAX_MS) {
    return existing.promise;
  }
  if (existing) inFlight.delete(cacheKey);

  // Self-heal a loop that was cancelled by an ended Worker event.
  if (isQueueWedged(now)) {
    console.warn('[sheets] queue watchdog: restarting a stalled sheets queue');
    queueRunning = false;
  }

  const promise = new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    processQueue();
  }).finally(() => {
    const cur = inFlight.get(cacheKey);
    if (cur && cur.promise === promise) inFlight.delete(cacheKey);
  });

  inFlight.set(cacheKey, { promise, startedAt: now });
  return promise;
}

// ─── Retry with exponential back-off ─────────────────────────────────────────
async function withRetry(fn, maxRetries = 5, baseDelayMs = 3000) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const is429 =
        err?.status === 429 ||
        err?.code === 429 ||
        (err?.errors && err.errors.some((e) => e.reason === 'rateLimitExceeded')) ||
        String(err?.message || '').toLowerCase().includes('quota');

      if (!is429 || attempt === maxRetries) throw err;

      const delay = baseDelayMs * Math.pow(2, attempt);
      console.warn(
        `[sheets] 429 hit — retry ${attempt + 1}/${maxRetries} in ${delay / 1000}s`
      );
      await new Promise((r) => setTimeout(r, delay));
      lastError = err;
    }
  }
  throw lastError;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Read through the cache with STALE-WHILE-REVALIDATE.
 *
 *   fresh      → return it; no API call
 *   stale      → return it NOW, refresh in the background through the same
 *                rate-limited queue, so nobody waits on Google for a value the
 *                server has already seen once
 *   absent/old → fetch synchronously (first ever read of this tab, or the copy
 *                is past the stale window)
 *
 * The background refresh goes through enqueue(), which is keyed by cacheKey:
 * repeated requests for the same tab cannot stack duplicate refreshes, and the
 * 1.4 s quota spacing still applies because it is the same queue.
 *
 * Exported so scratch/verify-cache-layer.mjs can assert the fresh/stale/miss
 * decision without going near the real Sheets API.
 */
export function readThrough(cacheKey, fetcher) {
  const fresh = cacheGet(cacheKey);
  if (fresh !== undefined) return Promise.resolve(fresh);

  if (swrEnabled) {
    const stale = peekStale(cacheKey, { maxAgeMs: maxStaleMs });
    if (stale) {
      observeStaleServe(cacheKey, stale.ageMs);
      const refresh = enqueue(cacheKey, async () => {
        const value = await fetcher();
        observeRefresh(cacheKey);
        return value;
      }).catch((e) => console.warn(`[sheets] background refresh failed for ${cacheKey}: ${e?.message || e}`));
      // On Workers the response can finish before this promise does; without
      // waitUntil the runtime kills the refresh and the cache never heals.
      keepAlive(refresh);
      return Promise.resolve(stale.value);
    }
  }

  return enqueue(cacheKey, async () => {
    const value = await fetcher();
    observeRefresh(cacheKey);
    return value;
  });
}

/**
 * Returns an array of every tab title in the spreadsheet.
 *
 * `force` drops the cached title list first so a tab that was just added or
 * renamed in Google Sheets shows up on the very next fetch instead of waiting
 * out the 5-minute TTL. Used by the sheet "Refresh" button and by the Daily
 * Review user reconciliation, where a stale tab list is exactly what made a
 * newly added teammate invisible.
 */
export async function listTabTitles(spreadsheetId = null, { force = false } = {}) {
  const targetId = spreadsheetId || config.spreadsheetId;
  const cacheKey = tabTitlesCacheKey(targetId);

  if (force) cacheDelete(cacheKey);

  return readThrough(cacheKey, async () => {
    // Double-check cache (another request may have filled it while we waited)
    const fresh = cacheGet(cacheKey);
    if (fresh !== undefined) return fresh;

    const sheets = await getSheetsClient();
    const meta = await withRetry(() =>
      sheets.spreadsheets.get({ spreadsheetId: targetId })
    );
    const titles = meta.data.sheets.map((s) => s.properties.title);
    cacheSet(cacheKey, titles);
    console.log(`[sheets] fetched tab titles for ${targetId} (${titles.length} tabs)`);
    return titles;
  });
}

/**
 * Returns [{ title, sheetId (gid) }] for every tab so callers can build
 * deep links like ...edit#gid={gid}. Cached with its own key, same 5-min TTL.
 */
export async function listTabMeta(spreadsheetId = null) {
  const targetId = spreadsheetId || config.spreadsheetId;
  const cacheKey = tabMetaCacheKey(targetId);

  return readThrough(cacheKey, async () => {
    const fresh = cacheGet(cacheKey);
    if (fresh !== undefined) return fresh;

    const sheets = await getSheetsClient();
    const meta = await withRetry(() =>
      sheets.spreadsheets.get({ spreadsheetId: targetId })
    );
    const tabs = meta.data.sheets.map((s) => ({
      title: s.properties.title,
      gid: s.properties.sheetId,
    }));
    cacheSet(cacheKey, tabs);
    console.log(`[sheets] fetched tab meta for ${targetId} (${tabs.length} tabs)`);
    return tabs;
  });
}

/**
 * Returns the full 2D array of values for a given tab.
 *
 * opts.force bypasses the cached copy for this read. Use it only when the
 * caller has a reason to believe the sheet changed (a new month column, a
 * manual refresh) — normal reads should keep the cache.
 */
export async function getTabValues(tabName, range = 'A1:ZZ2000', spreadsheetId = null, opts = {}) {
  const targetId = spreadsheetId || config.spreadsheetId;
  const cacheKey = tabValuesCacheKey(targetId, tabName, range);

  if (opts && opts.force) cacheDelete(cacheKey);

  return readThrough(cacheKey, async () => {
    // Double-check cache
    const fresh = cacheGet(cacheKey);
    if (fresh !== undefined) return fresh;

    const sheets = await getSheetsClient();
    const res = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: targetId,
        range: `'${tabName}'!${range}`,
        valueRenderOption: 'FORMATTED_VALUE',
      })
    );
    const values = res.data.values || [];
    cacheSet(cacheKey, values);
    console.log(`[sheets] fetched "${tabName}" (${values.length} rows)`);
    return values;
  });
}

/**
 * Read a tab WITHOUT the cache read-through and WITHOUT the serial queue.
 *
 * Use only as a last resort when the queued read has already timed out: the
 * queue can be momentarily busy or stalled, and a direct read is what turns
 * "Unable to load sheet" into a working page. It still refreshes the cache so
 * the next normal read is a hit.
 */
export async function getTabValuesDirect(tabName, range = 'A1:ZZ2000', spreadsheetId = null) {
  const targetId = spreadsheetId || config.spreadsheetId;
  const sheets = await getSheetsClient();
  const res = await withRetry(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId: targetId,
      range: `'${tabName}'!${range}`,
      valueRenderOption: 'FORMATTED_VALUE',
    })
  );
  const values = res.data.values || [];
  cacheSet(tabValuesCacheKey(targetId, tabName, range), values);
  console.log(`[sheets] fetched "${tabName}" directly (${values.length} rows)`);
  return values;
}

/** Converts a 0-indexed column number to spreadsheet column letter (0->A, 25->Z, 26->AA, 63->BL) */
export function colIndexToA1(colIndex) {
  let temp = colIndex;
  let letter = '';
  while (temp >= 0) {
    letter = String.fromCharCode((temp % 26) + 65) + letter;
    temp = Math.floor(temp / 26) - 1;
  }
  return letter;
}

/**
 * Resolve a tab NAME to the NUMERIC sheet id that batchUpdate requests need.
 *
 * repeatCell ranges take sheets[].properties.sheetId — a small integer, not the
 * spreadsheet id and not the tab name. Passing the spreadsheet id here produces
 * a request the API accepts and silently applies to the wrong place, or to
 * nothing, so this lookup is deliberately explicit and returns null rather than
 * guessing when the tab is not found.
 */
export async function getTabSheetId(spreadsheetId, tabName) {
  const targetId = spreadsheetId || config.spreadsheetId;
  const sheets = await getSheetsClient();
  const res = await withRetry(() =>
    sheets.spreadsheets.get({
      spreadsheetId: targetId,
      fields: 'sheets(properties(sheetId,title))',
    })
  );
  const hit = (res?.data?.sheets || []).find((s) => (s.properties || {}).title === tabName);
  const id = hit?.properties?.sheetId;
  return Number.isInteger(id) ? id : null;
}

/**
 * Apply pre-planned background-format requests in ONE batchUpdate call.
 *
 * Takes the output of rowHighlight.planRowHighlightRequests() verbatim rather
 * than rebuilding ranges here, so the dry run and the real write cannot diverge.
 * Throws on API failure — the caller decides whether that is fatal, because a
 * colour that failed to apply must be reported rather than swallowed.
 */
export async function applyRowBackgrounds(spreadsheetId, requests) {
  if (!Array.isArray(requests) || requests.length === 0) {
    return { success: true, applied: 0, skipped: 'no-requests' };
  }
  const targetId = spreadsheetId || config.spreadsheetId;
  const sheets = await getSheetsClient();
  const res = await withRetry(() =>
    sheets.spreadsheets.batchUpdate({
      spreadsheetId: targetId,
      requestBody: { requests },
    })
  );
  invalidateCacheForSpreadsheet(targetId);
  return {
    success: true,
    applied: requests.length,
    replies: Array.isArray(res?.data?.replies) ? res.data.replies.length : null,
  };
}

/**
 * Read the effective background colour of every cell in an A1 range.
 *
 * Returns { rowIndex: { colIndex: '#RRGGBB' } } — 1-based row, 0-based column —
 * with only the cells that actually carry a fill. Used to make the row-highlight
 * repair pass idempotent, so it does not re-paint rows that are already correct.
 *
 * Two API quirks are baked in here because both fail silently otherwise:
 *   - `includeGridData` with no `fields` returns formatting but NO values, so a
 *     mask is mandatory.
 *   - the same unbounded read is rejected outright; a `ranges` scope is
 *     mandatory. Verified 2026-09-26 against the live workbook.
 */
export async function getRangeBackgroundColors(spreadsheetId, tabName, a1Range) {
  const targetId = spreadsheetId || config.spreadsheetId;
  const sheets = await getSheetsClient();
  const res = await withRetry(() =>
    sheets.spreadsheets.get({
      spreadsheetId: targetId,
      includeGridData: true,
      ranges: [`'${tabName}'!${a1Range}`],
      fields: 'sheets(data(rowData(values(userEnteredFormat.backgroundColor))))',
    })
  );
  const rowData = res?.data?.sheets?.[0]?.data?.[0]?.rowData || [];
  const out = {};
  rowData.forEach((rd, r) => {
    (rd.values || []).forEach((c, col) => {
      const bg = c?.userEnteredFormat?.backgroundColor;
      if (!bg) return;
      const hex = [bg.red || 0, bg.green || 0, bg.blue || 0]
        .map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0'))
        .join('');
      if (!out[r + 1]) out[r + 1] = {};
      out[r + 1][col] = `#${hex}`.toUpperCase();
    });
  });
  return out;
}

/** Updates a single cell or range in a given sheet tab */
export async function updateSheetCell(spreadsheetId, tabName, a1Notation, value) {
  const targetId = spreadsheetId || config.spreadsheetId;
  const sheets = await getSheetsClient();
  invalidateCacheForSpreadsheet(targetId);
  return withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId: targetId,
      range: `'${tabName}'!${a1Notation}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [[value]],
      },
    })
  );
}

/** Appends a row of values to the end of a sheet tab */
export async function appendSheetRow(spreadsheetId, tabName, rowValues) {
  const targetId = spreadsheetId || config.spreadsheetId;
  const sheets = await getSheetsClient();
  invalidateCacheForSpreadsheet(targetId);
  return withRetry(() =>
    sheets.spreadsheets.values.append({
      spreadsheetId: targetId,
      range: `'${tabName}'!A:ZZ`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: {
        values: [rowValues],
      },
    })
  );
}

/** Appends a new column header to a sheet tab */
export async function appendSheetColumn(spreadsheetId, tabName, headerName, headerRowNum = 1) {
  const targetId = spreadsheetId || config.spreadsheetId;
  const sheets = await getSheetsClient();
  const headerRes = await withRetry(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId: targetId,
      range: `'${tabName}'!A${headerRowNum}:ZZ${headerRowNum}`,
      valueRenderOption: 'FORMATTED_VALUE',
    })
  );
  const headers = (headerRes.data.values || [[]])[0] || [];
  const nextColIdx = headers.length;
  const colLetter = colIndexToA1(nextColIdx);
  const cellA1 = `${colLetter}${headerRowNum}`;

  invalidateCacheForSpreadsheet(targetId);
  await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId: targetId,
      range: `'${tabName}'!${cellA1}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [[headerName]],
      },
    })
  );
  return { colIndex: nextColIdx, colLetter, cellA1, headerName };
}


/**
 * Deletes all columns after `keepUpToIndex` (0-indexed, inclusive).
 * Used to remove rogue/phantom columns that were created by a previous insertDimension.
 * Returns the number of columns deleted.
 */
async function deleteColumnsAfter(sheets, spreadsheetId, sheetId, keepUpToIndex, totalHeaderCols) {
  const deleteFrom = keepUpToIndex + 1;
  if (deleteFrom >= totalHeaderCols) return 0;

  const count = totalHeaderCols - deleteFrom;
  console.log(`[sheets] Removing ${count} rogue column(s) after index ${keepUpToIndex} (cols ${deleteFrom}–${totalHeaderCols - 1})`);

  await withRetry(() =>
    sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            deleteDimension: {
              range: {
                sheetId,
                dimension: 'COLUMNS',
                startIndex: deleteFrom,
                endIndex: totalHeaderCols,
              },
            },
          },
        ],
      },
    })
  );

  return count;
}

// ─── Month parsing / canonicalization ────────────────────────────────────────

const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];
const MONTH_ABBR = MONTH_NAMES.map((m) => m.slice(0, 3));

function capitalize(word) {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * Parses a header/month string into { monthIndex (0-11), year (4-digit) | null }.
 * Accepts: "September", "September 26", "September 2026", "Sep 26", "sept26".
 * Returns null if the string doesn't look like a month at all (so unrelated
 * headers — e.g. "Website URL" — are safely ignored).
 */
function parseMonthHeader(str) {
  const s = (str || '').trim().toLowerCase();
  if (!s) return null;

  const m = s.match(/^([a-z]+)\.?\s*'?(\d{2,4})?$/);
  if (!m) return null;

  const word = m[1];
  const yearRaw = m[2];

  let monthIndex = MONTH_NAMES.indexOf(word);
  if (monthIndex === -1) monthIndex = MONTH_ABBR.indexOf(word.slice(0, 3));
  if (monthIndex === -1 || (word.length < 3)) return null;

  let year = null;
  if (yearRaw) {
    year = yearRaw.length === 2 ? 2000 + parseInt(yearRaw, 10) : parseInt(yearRaw, 10);
  }

  return { monthIndex, year };
}

/**
 * Produces the canonical "MonthName YY" form for a {monthIndex, year} pair.
 */
function formatCanonical(monthIndex, year) {
  return `${capitalize(MONTH_NAMES[monthIndex])} ${String(year).slice(-2)}`;
}

/**
 * Given the last KNOWN (monthIndex, year) in the sheet's timeline, infers the
 * year for the next header of `monthIndex` when no explicit year was given.
 *  - Same month as last known           → same year (re-append/duplicate case)
 *  - Next month after last known        → same year, or +1 if wrapping Dec→Jan
 *  - Anything else (a gap/backward jump) → best-effort based on ordering
 * This NEVER looks at the system clock — it only reasons from the sheet's
 * own chronological sequence, which is what actually matters: a sheet that's
 * only filled in through August 2025 should get "September 25" next, not
 * "September 26" just because today happens to be in 2026.
 */
function inferYearFromSequence(lastKnown, monthIndex) {
  if (monthIndex === lastKnown.monthIndex) return lastKnown.year;
  if (monthIndex === (lastKnown.monthIndex + 1) % 12) {
    return lastKnown.monthIndex === 11 ? lastKnown.year + 1 : lastKnown.year;
  }
  return monthIndex > lastKnown.monthIndex ? lastKnown.year : lastKnown.year + 1;
}

/**
 * Walks the ENTIRE header row left→right and assigns every parseable month
 * header an "effective year" — either its own explicit year, or one inferred
 * from the column immediately before it via inferYearFromSequence(). This is
 * what lets two columns both named "October" (one from 2022, one from 2025)
 * be correctly told apart, instead of being treated as "the same month" the
 * way plain string/month-word matching would.
 *
 * Returns:
 *  - timeline: [{ index, monthIndex, year }] for every column that could be
 *    resolved to a real (monthIndex, year) — non-month headers are skipped.
 *  - lastKnown: the (monthIndex, year) of the rightmost resolvable column,
 *    used as the anchor for inferring a brand-new target month's year.
 */
function buildMonthTimeline(headers) {
  const timeline = [];
  let lastKnown = null;

  for (let i = 0; i < headers.length; i++) {
    const parsed = parseMonthHeader(headers[i]);
    if (!parsed) continue;

    let year;
    if (parsed.year != null) {
      year = parsed.year;
    } else if (lastKnown) {
      year = inferYearFromSequence(lastKnown, parsed.monthIndex);
    } else {
      // First-ever header has no year and there's no prior context to infer
      // from — leave it unresolved rather than guess. It simply won't
      // participate in duplicate-matching, which is the safe behavior.
      continue;
    }

    lastKnown = { monthIndex: parsed.monthIndex, year };
    timeline.push({ index: i, monthIndex: parsed.monthIndex, year });
  }

  return { timeline, lastKnown };
}

/** Deletes a single column by index. Small helper used by the auto-merge path. */
async function deleteSingleColumn(sheets, spreadsheetId, sheetId, colIndex) {
  await withRetry(() =>
    sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            deleteDimension: {
              range: {
                sheetId,
                dimension: 'COLUMNS',
                startIndex: colIndex,
                endIndex: colIndex + 1,
              },
            },
          },
        ],
      },
    })
  );
}

/** True if any data row (row 3 onward) has a non-empty value in this column. */
function columnHasData(rows, colIndex) {
  return rows.slice(2).some((row) => (row[colIndex] || '').toString().trim() !== '');
}

/**
 * Appends a new month column to the rightmost edge of the Website List tab —
 * or, if a column for that exact (month, year) already exists, reuses it
 * instead of creating a duplicate.
 *
 * Strategy:
 *  1. Read all headers and build the sheet's own month timeline (see
 *     buildMonthTimeline) — this assigns every column a real (monthIndex,
 *     year), inferring missing years from sequence position, NEVER from the
 *     system clock.
 *  2. Resolve `monthName` to a target (monthIndex, year): use its explicit
 *     year if given, otherwise infer it the same way, anchored to the
 *     sheet's own last known column.
 *  3. Find every existing column whose resolved (monthIndex, year) exactly
 *     matches the target. Because years are now resolved (not ignored),
 *     October 2022 and October 2025 are correctly treated as different
 *     months — only genuine same-month-same-year duplicates match.
 *       - 0 matches  → append a brand-new column, header = canonical form.
 *       - 1 match    → reuse it, standardizing its header text if needed.
 *       - 2+ matches → phantom-duplicate case. Keep whichever column
 *                       actually has data, rename its header to canonical,
 *                       delete the empty duplicate(s). If more than one
 *                       duplicate has data (a real conflict), REFUSE and
 *                       report it instead of guessing and risking data loss.
 */
export async function appendMonthColumn(spreadsheetId, tabName = 'Website List', monthName) {
  const targetId = spreadsheetId || config.spreadsheetId;
  const sheets = await getSheetsClient();

  const meta = await withRetry(() => sheets.spreadsheets.get({ spreadsheetId: targetId }));
  const sheetObj = meta.data.sheets.find((s) => s.properties.title === tabName);
  if (!sheetObj) throw new Error(`Tab "${tabName}" not found in spreadsheet`);
  const sheetId = sheetObj.properties.sheetId;

  const headerRes = await withRetry(() =>
    sheets.spreadsheets.values.get({ spreadsheetId: targetId, range: `'${tabName}'!A2:ZZ2` })
  );
  const headers = headerRes.data.values?.[0] || [];

  const parsedTarget = parseMonthHeader(monthName);
  if (!parsedTarget) {
    throw new Error(`"${monthName}" doesn't parse as a month name — check the input.`);
  }

  const { timeline, lastKnown } = buildMonthTimeline(headers);

  let targetYear = parsedTarget.year;
  if (targetYear == null) {
    // No explicit year — infer from the sheet's own sequence, anchored to
    // its last known column. Only if the sheet has ZERO resolvable history
    // do we fall back to the system clock (nothing else to anchor to).
    targetYear = lastKnown
      ? inferYearFromSequence(lastKnown, parsedTarget.monthIndex)
      : new Date().getFullYear();
  }
  const canonical = formatCanonical(parsedTarget.monthIndex, targetYear);

  const matches = timeline.filter(
    (t) => t.monthIndex === parsedTarget.monthIndex && t.year === targetYear
  );

  // ── Case A: no existing column for this (month, year) → append fresh ─────
  if (matches.length === 0) {
    await withRetry(() =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId: targetId,
        requestBody: {
          requests: [{ appendDimension: { sheetId, dimension: 'COLUMNS', length: 1 } }],
        },
      })
    );
    const newColIndex = headers.length;
    const newColLetter = colIndexToA1(newColIndex);
    await updateSheetCell(targetId, tabName, `${newColLetter}2`, canonical);
    invalidateCache();
    return {
      created: true,
      column: newColLetter,
      colIndex: newColIndex,
      monthName: canonical,
      deletedTrailingCols: 0,
    };
  }

  // ── Case B: exactly one existing column → reuse it ────────────────────────
  if (matches.length === 1) {
    const { index } = matches[0];
    const header = headers[index];
    const deletedCount = await deleteColumnsAfter(sheets, targetId, sheetId, index, headers.length);
    if (header !== canonical) {
      await updateSheetCell(targetId, tabName, `${colIndexToA1(index)}2`, canonical);
    }
    invalidateCache();
    return {
      created: false,
      column: colIndexToA1(index),
      colIndex: index,
      deletedTrailingCols: deletedCount,
      standardized: header !== canonical,
      message:
        `Column for "${canonical}" already exists at ${colIndexToA1(index)}` +
        (header !== canonical ? ` — standardized header from "${header}" to "${canonical}"` : '') +
        (deletedCount > 0 ? ` — removed ${deletedCount} rogue column(s) after it` : ''),
    };
  }

  // ── Case C: 2+ columns resolve to the same (month, year) → auto-merge ────
  const rowsRes = await withRetry(() =>
    sheets.spreadsheets.values.get({ spreadsheetId: targetId, range: `'${tabName}'!A1:ZZ2000` })
  );
  const rows = rowsRes.data.values || [];

  const withData = matches.filter((m) => columnHasData(rows, m.index));

  if (withData.length !== 1) {
    const desc = matches
      .map((m) => `${colIndexToA1(m.index)}="${headers[m.index]}" (${columnHasData(rows, m.index) ? 'has data' : 'empty'})`)
      .join(', ');
    const msg =
      `[sheets] Refusing to auto-merge duplicate columns for "${canonical}" — ` +
      `found ${matches.length} matching columns and ${withData.length} of them have data: ${desc}. ` +
      `Can't safely pick a canonical column without risking data loss — resolve manually.`;
    console.warn(msg);
    return { created: false, error: 'AMBIGUOUS_DUPLICATE_MERGE', matches, message: msg };
  }

  const canonicalMatch = withData[0];
  const emptyDuplicates = matches
    .filter((m) => m.index !== canonicalMatch.index)
    .sort((a, b) => b.index - a.index); // right-to-left so earlier indices stay valid

  for (const dup of emptyDuplicates) {
    await deleteSingleColumn(sheets, targetId, sheetId, dup.index);
  }

  const finalIndex = canonicalMatch.index;
  if (headers[finalIndex] !== canonical) {
    await updateSheetCell(targetId, tabName, `${colIndexToA1(finalIndex)}2`, canonical);
  }

  invalidateCache();
  return {
    created: false,
    merged: true,
    column: colIndexToA1(finalIndex),
    colIndex: finalIndex,
    removedDuplicates: emptyDuplicates.map((d) => ({ column: colIndexToA1(d.index), header: headers[d.index] })),
    message: `Merged ${emptyDuplicates.length} empty duplicate column(s) for "${canonical}" into ${colIndexToA1(finalIndex)}`,
  };
}

/**
 * One-off cleanup: removes trailing columns (from the right edge inward) that
 * are effectively empty — i.e. have no header text AND no data in any data
 * row — or that have a header but zero data rows filled in. Stops at the
 * first column (scanning right-to-left) that has either a non-empty header
 * with at least one data value, or is not at the trailing edge.
 *
 * This is meant to clean up the phantom columns already created by the
 * format-mismatch bug (e.g. an empty "September 26" or "October 26" column
 * that has a header but zero status values written into it yet).
 *
 * Pass `requireEmptyData: false` if you only want to remove columns that have
 * NO header at all (safer, more conservative).
 */
export async function removeEmptyTrailingMonthColumns(
  spreadsheetId,
  tabName = 'Website List',
  { requireEmptyData = true } = {}
) {
  const targetId = spreadsheetId || config.spreadsheetId;
  const sheets = await getSheetsClient();

  const meta = await withRetry(() => sheets.spreadsheets.get({ spreadsheetId: targetId }));
  const sheetObj = meta.data.sheets.find((s) => s.properties.title === tabName);
  if (!sheetObj) throw new Error(`Tab "${tabName}" not found in spreadsheet`);
  const sheetId = sheetObj.properties.sheetId;

  const rowsRes = await withRetry(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId: targetId,
      range: `'${tabName}'!A1:ZZ2000`,
    })
  );
  const rows = rowsRes.data.values || [];
  if (rows.length < 2) return { removed: 0, message: 'Not enough rows to inspect' };

  const headers = rows[1] || [];
  let lastCol = headers.length - 1;
  let removedCount = 0;

  // Scan from the right edge inward.
  while (lastCol >= 0) {
    const headerText = (headers[lastCol] || '').trim();
    const hasData = rows.slice(2).some((row) => (row[lastCol] || '').toString().trim() !== '');

    const isEmptyHeader = headerText === '';
    const isEmptyDataCol = requireEmptyData && headerText !== '' && !hasData;

    if (isEmptyHeader || isEmptyDataCol) {
      lastCol--; // mark for deletion, keep scanning left
      removedCount++;
    } else {
      break; // hit a real, populated column — stop
    }
  }

  const deleteFrom = lastCol + 1;
  if (removedCount === 0) {
    return { removed: 0, message: 'No empty trailing columns found' };
  }

  console.log(
    `[sheets] Cleanup: removing ${removedCount} empty trailing column(s) starting at ${colIndexToA1(deleteFrom)}`
  );

  await withRetry(() =>
    sheets.spreadsheets.batchUpdate({
      spreadsheetId: targetId,
      requestBody: {
        requests: [
          {
            deleteDimension: {
              range: {
                sheetId,
                dimension: 'COLUMNS',
                startIndex: deleteFrom,
                endIndex: headers.length,
              },
            },
          },
        ],
      },
    })
  );

  invalidateCache();

  return {
    removed: removedCount,
    fromColumn: colIndexToA1(deleteFrom),
    message: `Removed ${removedCount} empty trailing column(s) from ${colIndexToA1(deleteFrom)} onward`,
  };
}

/**
 * Synchronizes a site's maintenance status into the appropriate Google Sheet cell.
 * Maps status: "Completed" / "completed" -> "Updated & Backup", "in_progress" -> "In Progress", etc.
 */
export async function syncSiteStatusToSheet({ account, siteUrl, month, status }) {
  const acct = (account || 'CW').toUpperCase();
  const targetSpreadsheetId =
    acct === 'RM'
      ? process.env.RM_SPREADSHEET_ID || '1Fbb-SY2fU0HXFdnJ_OQoHb_AwlFzdk39jWOo3kFMcjY'
      : process.env.CW_SPREADSHEET_ID || '19aIBNOb0C4_Fx47bsZ2mUMVAxogX7j_tly8tSg-bldE';

  const tabName = 'Website List';
  const sheets = await getSheetsClient();

  // Fetch all rows from Website List
  const rowsRes = await withRetry(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId: targetSpreadsheetId,
      range: `'${tabName}'!A1:ZZ2000`,
    })
  );
  const rows = rowsRes.data.values || [];
  if (rows.length < 2) throw new Error(`Not enough rows in ${acct} Website List tab`);

  const headers = rows[1] || []; // Row 2 has headers (index 1)

  // Find Website URL column
  const urlColIdx = headers.findIndex(
    (h) => typeof h === 'string' && /website\s*url/i.test(h.trim())
  );
  if (urlColIdx === -1) throw new Error(`Website URL column not found in ${acct} sheet`);

  // Determine target month column.
  let monthColIdx;

  if (month) {
    // An explicit month was requested. We resolve it against the sheet's own
    // month timeline (year-aware — see buildMonthTimeline), so "September"
    // right after "August 25" resolves to September 2025, not to whatever
    // the system clock's current year happens to be, and "October 2024" vs
    // "October 26" are correctly treated as different columns rather than
    // colliding. We no longer silently fall back to "rightmost column" on a
    // miss — that fallback was the root cause of statuses landing in the
    // wrong month's cell — so a genuine miss throws instead of guessing.
    const parsedTarget = parseMonthHeader(month);
    if (!parsedTarget) {
      throw new Error(`Month "${month}" doesn't parse as a month name — check the input.`);
    }
    const { timeline, lastKnown } = buildMonthTimeline(headers);
    const targetYear =
      parsedTarget.year != null
        ? parsedTarget.year
        : lastKnown
          ? inferYearFromSequence(lastKnown, parsedTarget.monthIndex)
          : null;

    const monthMatches = timeline.filter(
      (t) => t.monthIndex === parsedTarget.monthIndex && (targetYear == null || t.year === targetYear)
    );

    if (monthMatches.length === 0) {
      throw new Error(
        `Month "${month}" (resolved as ${formatCanonical(parsedTarget.monthIndex, targetYear)}) ` +
        `not found in ${acct} sheet headers — check the month string being passed in.`
      );
    }
    if (monthMatches.length > 1) {
      const desc = monthMatches.map((m) => `${colIndexToA1(m.index)}="${headers[m.index]}"`).join(', ');
      throw new Error(
        `Month "${month}" matches multiple columns in ${acct} sheet: ${desc}. ` +
        `Run the duplicate-column cleanup before syncing statuses, so this is unambiguous.`
      );
    }
    monthColIdx = monthMatches[0].index;
  } else {
    // No month specified — use the rightmost NON-EMPTY header column.
    monthColIdx = headers.length - 1;
    while (monthColIdx > 0 && !(headers[monthColIdx] || '').trim()) {
      monthColIdx--;
    }
  }

  // Normalize search URL
  const normSearchUrl = (siteUrl || '')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '')
    .trim();

  // Find the site's row (rows are 0-indexed in array, so spreadsheet row is i + 1)
  let siteRowNumber = -1;
  for (let i = 2; i < rows.length; i++) {
    const rawUrl = (rows[i][urlColIdx] || '')
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .replace(/\/+$/, '')
      .trim();

    if (
      rawUrl &&
      (rawUrl === normSearchUrl || rawUrl.includes(normSearchUrl) || normSearchUrl.includes(rawUrl))
    ) {
      siteRowNumber = i + 1; // 1-indexed for spreadsheet
      break;
    }
  }

  if (siteRowNumber === -1) {
    console.warn(`[sheets] Site "${siteUrl}" not found in ${acct} sheet Website List`);
    return { success: false, error: `Site "${siteUrl}" not found in ${acct} sheet` };
  }

  // Status mapping
  let sheetStatusValue = status;
  const sLow = (status || '').toLowerCase().trim();
  if (
    sLow === 'completed' ||
    sLow === 'updated & backup' ||
    sLow === 'updated and backup' ||
    sLow === 'done'
  ) {
    sheetStatusValue = 'Updated & Backup';
  } else if (sLow === 'in_progress' || sLow === 'in progress') {
    sheetStatusValue = 'In Progress';
  } else if (sLow === 'todo' || sLow === 'to do') {
    sheetStatusValue = 'To Do';
  } else if (sLow === 'pending') {
    sheetStatusValue = 'Pending';
  } else if (!status) {
    sheetStatusValue = '';
  }

  const colLetter = colIndexToA1(monthColIdx);
  const a1Notation = `${colLetter}${siteRowNumber}`;

  await updateSheetCell(targetSpreadsheetId, tabName, a1Notation, sheetStatusValue);
  console.log(
    `[sheets] ✅ Synced ${acct} sheet: "${siteUrl}" [${headers[monthColIdx]}] cell ${a1Notation} = "${sheetStatusValue}"`
  );

  return {
    success: true,
    account: acct,
    cell: a1Notation,
    month: headers[monthColIdx],
    status: sheetStatusValue,
  };
}

/**
 * dailyReviewMaintenanceCellValue — the canonical "what text goes in a Daily
 * Review Maintenance cell" mapping, extracted so the assignment write-back and
 * the batch sync cannot drift apart.
 *
 * The DB stores a normalized enum (todo | in_progress | completed | pending)
 * alongside the human text it was parsed from (maintenanceRaw). The enum is an
 * internal token: writing it verbatim would put "todo" into a column where every
 * existing row reads "To Do" / "In Progress" / "Completed". So prefer the human
 * raw text when we have it, and only fall back to the enum's label otherwise.
 *
 * Note this intentionally differs from the ACCOUNT-sheet mapper above, which
 * renders `completed` as "Updated & Backup" for the month columns. The two
 * sheets do use different wording for the month columns, but inside a Daily
 * Review tab the team treats "Updated & Backup" and "Completed" as the same
 * state and prefers "Completed" (confirmed 2026-09-26), so the tab mapper folds
 * the account phrasing onto "Completed" rather than writing both.
 */
/**
 * The maintenance-state vocabulary now lives in ./maintenanceStatus.js, which has
 * no dependencies. It is IMPORTED (not merely re-exported) because this file's own
 * mappers below call normalizeMaintenanceStatusText and read
 * MAINTENANCE_DONE_WORDS. A bare `export { x } from '...'` creates no local
 * binding, so the mappers would throw ReferenceError at call time - which is
 * exactly the failure mode that once killed every Daily Review write.
 *
 * The local duplicate of MAINTENANCE_DONE_WORDS that used to sit above this
 * comment has been deleted, so there is one definition of "done", not two that
 * can drift apart.
 *
 * The move exists because server.js needs the rank guard for the reconcile path
 * and cannot import this file statically (googleapis is loaded at the top of it,
 * and server.js reaches this module through a dynamic import).
 *
 * See ./maintenanceStatus.js for normalizeMaintenanceStatusText,
 * maintenanceStatusRank, findMonthlyHistoryEntry and shouldWriteReconciledStatus.
 */
import { normalizeMaintenanceStatusText, maintenanceStatusRank, MAINTENANCE_DONE_WORDS } from './maintenanceStatus.js';

export { normalizeMaintenanceStatusText, maintenanceStatusRank, MAINTENANCE_DONE_WORDS };

export function dailyReviewMaintenanceCellValue(rec = {}) {
  const raw = rec.maintenanceRaw !== undefined && rec.maintenanceRaw !== null ? String(rec.maintenanceRaw).trim() : '';
  if (raw) return normalizeMaintenanceStatusText(raw);
  const s = String(rec.maintenanceStatus || '').toLowerCase().trim();
  if (MAINTENANCE_DONE_WORDS.has(s)) return 'Completed';
  if (s === 'in_progress' || s === 'in progress') return 'In Progress';
  if (s === 'todo' || s === 'to do') return 'To Do';
  if (s === 'pending') return 'Pending';
  return '';
}

/**
 * dailyReviewReportSentCellValue — the same contract for the
 * "Maintenance Report Sent" column: prefer the human text (reportSentRaw),
 * otherwise collapse the enum to the two states these tabs actually use.
 *
 * The enum carries more states than the column does (no | todo | pending | yes).
 * Writing the token would put "pending" in a column whose existing rows read
 * "No" / "To Do" / "Yes", so the fallback collapses to the verified binary.
 *
 * The affirmative token is accepted as BOTH "yes" and "sent": the live DB stores
 * "yes" (measured 2026-09-26: no|pending|todo|yes, zero "sent"), while the
 * pre-existing check here only compared against "sent" and so rendered every
 * "yes" row as "No". Anything else falls back to "No".
 *
 * Contract: when NEITHER field is supplied the result is null — the caller must
 * not touch the cell. (Before 2026-10-20 this returned '', and a maintenance-only
 * sync therefore cleared the Report Sent cell.) An explicitly supplied empty
 * string is a real clear and still returns ''.
 */
export function dailyReviewReportSentCellValue({ reportSentRaw, reportSentStatus } = {}) {
  const hasRaw = reportSentRaw !== undefined && reportSentRaw !== null;
  const hasStatus = reportSentStatus !== undefined && reportSentStatus !== null;
  if (!hasRaw && !hasStatus) return null;
  if (hasRaw) {
    const raw = String(reportSentRaw).trim();
    if (raw) return raw;
  }
  if (hasStatus && String(reportSentStatus).trim() !== '') {
    const s = String(reportSentStatus).toLowerCase().trim();
    return (s === 'yes' || s === 'sent') ? 'Yes' : 'No';
  }
  return '';
}

/**
 * True when a Sheets read failed because the TAB does not exist.
 *
 * Google answers 400 "Unable to parse range: 'Taion'!A1:ZZ500" when the tab has
 * been renamed or removed — or when a member simply has no tab (Taion, Sabbir,
 * Medul). That is not a write failure: the DB row is already saved and there is
 * no cell to update, so the write-back skips it instead of surfacing
 * "Google Sheet write failed". Real errors (403, 429, 5xx) keep throwing.
 */
function isMissingTabError(e) {
  const msg = String((e && e.message) || e || '');
  return /Unable to parse range/i.test(msg);
}

/**
 * batchUpdateDailyReviewTab()
 *
 * Efficiently writes multiple maintenance status updates to a single user tab
 * in the Daily Review Google Sheet using ONE batchUpdate API call.
 */
export async function batchUpdateDailyReviewTab({ userName, updates }) {
  if (!userName || !updates || updates.length === 0) return { success: true, written: 0 };

  // Skip inactive users
  try {
    const { getUsers } = await import('./db.js');
    const u = (getUsers ? getUsers() : []).find(x => (x.name || '').toLowerCase() === (userName || '').toLowerCase());
    if (u && u.active === false) {
      console.log(`[batch-sync] Skipping "${userName}" (inactive user)`);
      return { success: true, written: 0, skipped: true };
    }
  } catch {}

  // Sheet manager is the single source of truth for which spreadsheet this is.
  // No hardcoded fallback: a missing credential must fail loudly rather than
  // silently write to a stale/wrong sheet.
  const creds = getSheetCredentials();
  const item = creds.find(c => c.key === 'DAILY_REVIEW' || c.id === 'daily-review');
  if (!item || !item.spreadsheetId) {
    throw new Error(
      '[batch-sync] DAILY_REVIEW sheet is not configured in the sheet manager. ' +
      'Add the Daily Review spreadsheet in Sheet Manager before writing.'
    );
  }
  const sheetId = item.spreadsheetId;

  const sheets = await getSheetsClient();
  let tabRows;
  try {
    const res = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: sheetId,
        range: `'${userName}'!A1:ZZ500`,
      })
    );
    tabRows = res.data.values || [];
  } catch (e) {
    if (isMissingTabError(e)) {
      console.log(`[batch-sync] Skipping "${userName}" (no such tab in Daily Review sheet)`);
      return { success: true, written: 0, skipped: true, reason: `no "${userName}" tab` };
    }
    throw new Error(`[batch-sync] Could not read tab "${userName}": ${e.message}`);
  }

  if (tabRows.length < 1) return { success: false, error: `Tab "${userName}" empty` };

  const h = tabRows[0];

  // Canonical website-column resolution — the SAME resolver the assignment
  // write-back uses, so the two paths can never disagree about which column
  // holds the website. This replaces the per-user hardcodes (medul -> 1,
  // sabbir/taion -> 0) after verifying on 2026-09-25 that the resolver returns
  // the identical column for all 8 live tabs while also closing two traps the
  // old header fallback walked into: on Sabbir the column titled "Website"
  // holds account labels ("CW"), and on Taion "Booking / Reservstion Link"
  // classifies as a url. Never guesses: an unresolved column is a loud failure.
  const urlResolution = resolveUserTabUrlColumn({
    headers: h,
    rows: tabRows.slice(1),
    fallbackIndex: getUserTabFallbackUrlColumn(userName),
  });
  if (urlResolution.col == null) {
    return {
      success: false,
      error: `Tab "${userName}" website column could not be resolved (${urlResolution.via}) — refusing to guess`,
    };
  }
  const urlCol = urlResolution.col;

  const maintCol = (() => {
    const exact = h.findIndex(x => x && x.trim().toLowerCase() === 'maintenance');
    if (exact !== -1) return exact;
    return h.findIndex(x => x && x.toLowerCase().includes('maintenance'));
  })();

  if (maintCol === -1) {
    console.warn(`[batch-sync] "${userName}" tab has no Maintenance column`);
    return { success: false, error: 'No Maintenance column found' };
  }

  const normUrl = u => (u || '').toLowerCase()
    .replace(/^https?:\/\//g, '').replace(/^www\./g, '').replace(/\/+$/g, '').trim();

  const urlToRow = new Map();
  for (let i = 1; i < tabRows.length; i++) {
    const raw = normUrl(tabRows[i][urlCol] || '');
    if (raw) urlToRow.set(raw, i + 1);
  }

  const batchData = [];
  for (const upd of updates) {
    let sheetRow = (upd.rowIndex && upd.rowIndex >= 2) ? upd.rowIndex : null;
    if (!sheetRow) {
      const normSite = normUrl(upd.siteUrl || '');
      if (normSite) {
        sheetRow = urlToRow.get(normSite);
        if (!sheetRow) {
          for (const [k, v] of urlToRow) {
            if (k.includes(normSite) || normSite.includes(k)) { sheetRow = v; break; }
          }
        }
      }
    }

    if (!sheetRow) {
      console.warn(`[batch-sync] "${upd.siteUrl}" not found in ${userName} tab — skipping`);
      continue;
    }

    let cellVal = dailyReviewMaintenanceCellValue(upd);

    const colLetter = colIndexToA1(maintCol);
    batchData.push({
      range: `'${userName}'!${colLetter}${sheetRow}`,
      values: [[cellVal]],
    });
  }

  if (batchData.length === 0) return { success: true, written: 0 };

  invalidateCacheForSpreadsheet(sheetId);
  await withRetry(() =>
    sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: {
        valueInputOption: 'USER_ENTERED',
        data: batchData,
      },
    })
  );

  console.log(`[batch-sync] ✅ ${userName} tab: wrote ${batchData.length} cell(s) in 1 API call`);
  return { success: true, written: batchData.length };
}

/**
 * syncStatusToDailyReviewSheet()
 *
 * Writes a maintenance and/or report-sent status update back to the
 * user's tab in the Daily Review Google Sheet.
 */
export async function syncStatusToDailyReviewSheet({
  userName,
  tabName: tabNameOverride,
  siteUrl,
  rowIndex,
  maintenanceStatus,
  maintenanceRaw,
  reportSentStatus,
  reportSentRaw,
  ga4,
}) {
  if (!userName || (!maintenanceStatus && !maintenanceRaw && !reportSentStatus && !reportSentRaw && ga4 === undefined)) {
    return { success: false, error: 'userName and at least one status field are required' };
  }

  // Skip inactive users
  try {
    const { getUsers } = await import('./db.js');
    const u = (getUsers ? getUsers() : []).find(x => (x.name || '').toLowerCase() === (userName || '').toLowerCase());
    if (u && u.active === false) {
      console.log(`[daily-review-sync] Skipping "${userName}" (inactive user)`);
      return { success: true, skipped: true };
    }
  } catch {}

  // Sheet manager is the single source of truth (no hardcoded fallback).
  const creds = getSheetCredentials();
  const item = creds.find(c => c.key === 'DAILY_REVIEW' || c.id === 'daily-review');
  if (!item || !item.spreadsheetId) {
    throw new Error(
      '[daily-review-sync] DAILY_REVIEW sheet is not configured in the sheet manager. ' +
      'Add the Daily Review spreadsheet in Sheet Manager before writing.'
    );
  }
  const dailyReviewSheetId = item.spreadsheetId;

  const sheets = await getSheetsClient();
  // The physical tab is normally the user's own tab, but a site can live in a
  // SHARED tab ("Rezwan/Shakib") whose name is not the user's. Callers pass the
  // row's sourceTab so the write lands on the row the app actually imported.
  const tabName = String(tabNameOverride || userName || '').trim();

  let tabRows;
  try {
    const res = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: dailyReviewSheetId,
        range: `'${tabName}'!A1:ZZ500`,
      })
    );
    tabRows = res.data.values || [];
  } catch (e) {
    if (isMissingTabError(e)) {
      console.log(`[daily-review-sync] Skipping "${tabName}" (no such tab in Daily Review sheet)`);
      return { success: true, skipped: true, reason: `no "${tabName}" tab` };
    }
    throw new Error(`[daily-review-sync] Could not read tab "${tabName}": ${e.message}`);
  }

  if (tabRows.length < 1) {
    return { success: false, error: `Tab "${tabName}" is empty in Daily Review sheet` };
  }

  const h = tabRows[0];

  // Same canonical website-column resolution as batchUpdateDailyReviewTab and
  // the assignment write-back (see columnMap.resolveUserTabUrlColumn). Replaces
  // the duplicated per-user hardcodes; verified identical on all 8 live tabs.
  const urlResolution = resolveUserTabUrlColumn({
    headers: h,
    rows: tabRows.slice(1),
    fallbackIndex: getUserTabFallbackUrlColumn(userName),
  });
  if (urlResolution.col == null) {
    return {
      success: false,
      error: `Tab "${tabName}" website column could not be resolved (${urlResolution.via}) — refusing to guess`,
    };
  }
  const urlCol = urlResolution.col;

  const maintCol = (() => {
    const exact = h.findIndex(x => x && x.trim().toLowerCase() === 'maintenance');
    if (exact !== -1) return exact;
    return h.findIndex(x => x && x.toLowerCase().includes('maintenance'));
  })();

  const sentCol = (() => {
    for (const c of ['maintenance report sent', 'report sent', 'sent']) {
      const i = h.findIndex(x => x && x.toLowerCase().includes(c));
      if (i !== -1) return i;
    }
    return -1;
  })();

  // GA4 is imported from this same tab by syncFromSheets (hi(h, 'ga4')), so
  // writing it here closes the loop: a dashboard edit survives the next sync
  // instead of being reverted to the stale sheet value.
  const ga4Col = (() => {
    for (const c of ['ga4 report', 'ga4', 'google analytics']) {
      const i = h.findIndex(x => x && x.toLowerCase().includes(c));
      if (i !== -1) return i;
    }
    return -1;
  })();

  // Locate the physical row. A URL match is preferred over a stored rowIndex,
  // because rows move when someone sorts/inserts in the sheet; rowIndex is only
  // trusted when the cell there is blank or actually belongs to this site. This
  // is what makes writing to a SHARED tab ("Rezwan/Shakib") safe, and it also
  // refuses a stale index that now points at a different site.
  const stripUrl = (u) => String(u || '')
    .toLowerCase()
    .replace(/^https?:\/\//g, '')
    .replace(/^www\./g, '')
    .replace(/\/+$/g, '')
    .trim();
  const nameKey = (v) => String(v || '')
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]/g, '');
  const normSearch = stripUrl(siteUrl);
  const hostSearch = normSearch.split('/')[0];
  const nameSearch = nameKey(hostSearch.split('.').slice(0, -1).join('.') || hostSearch);
  const rowMatches = (cell) => {
    const c = stripUrl(cell);
    if (!c) return false;
    if (c === normSearch || c.includes(normSearch) || normSearch.includes(c)) return true;
    const cHost = c.split('/')[0];
    const cName = nameKey(cHost.split('.').slice(0, -1).join('.') || cHost);
    return !!cName && cName === nameSearch;
  };

  const matches = [];
  for (let i = 1; i < tabRows.length; i++) {
    if (rowMatches(tabRows[i][urlCol])) matches.push(i + 1);
  }

  let sheetRow = null;
  if (matches.length) {
    sheetRow = (rowIndex && matches.includes(rowIndex)) ? rowIndex : matches[0];
  } else if (rowIndex && rowIndex >= 2) {
    const cell = (tabRows[rowIndex - 1] || [])[urlCol];
    if (!String(cell || '').trim() || rowMatches(cell)) {
      sheetRow = rowIndex;
    } else {
      console.warn(
        `[daily-review-sync] Stored row ${rowIndex} in "${tabName}" now holds "${cell}" — refusing to overwrite it for "${siteUrl}"`
      );
    }
  }

  if (!sheetRow) {
    console.warn(`[daily-review-sync] Site "${siteUrl}" not found in tab "${tabName}"`);
    return { success: false, error: `Site "${siteUrl}" not found in ${tabName} tab` };
  }

  let sheetMaintValue = null;
  if (maintenanceRaw !== undefined && maintenanceRaw !== '') {
    sheetMaintValue = maintenanceRaw;
  } else if (maintenanceStatus) {
    const s = maintenanceStatus.toLowerCase();
    if (s === 'completed') sheetMaintValue = 'Completed';
    else if (s === 'in_progress') sheetMaintValue = 'In Progress';
    else if (s === 'todo' || s === 'to do') sheetMaintValue = 'To Do';
    else if (s === 'pending') sheetMaintValue = 'Pending';
    else sheetMaintValue = maintenanceStatus;
  }

  let sheetSentValue = dailyReviewReportSentCellValue({ reportSentRaw, reportSentStatus });

  let sheetGa4Value = null;
  if (ga4 !== undefined && ga4 !== null) sheetGa4Value = String(ga4);

  const updates = [];
  if (sheetMaintValue !== null && maintCol !== -1) {
    updates.push({ cell: `${colIndexToA1(maintCol)}${sheetRow}`, value: sheetMaintValue });
  }
  if (sheetSentValue !== null && sentCol !== -1) {
    updates.push({ cell: `${colIndexToA1(sentCol)}${sheetRow}`, value: sheetSentValue });
  }
  if (sheetGa4Value !== null && ga4Col !== -1) {
    updates.push({ cell: `${colIndexToA1(ga4Col)}${sheetRow}`, value: sheetGa4Value });
  }

  if (updates.length === 0) {
    return { success: false, error: 'No writable columns found' };
  }

  invalidateCacheForSpreadsheet(dailyReviewSheetId);
  const written = [];
  for (const u of updates) {
    await updateSheetCell(dailyReviewSheetId, tabName, u.cell, u.value);
    written.push(u.cell);
    console.log(`[daily-review-sync] ✅ ${tabName} tab: "${siteUrl}" cell ${u.cell} = "${u.value}"`);
  }

  return { success: true, tab: tabName, row: sheetRow, cells: written };
}

export const DEV_TRACKER_SPREADSHEET_ID = '14PXRHUkFG-gf0DwbGVqeyPA7aQ4LyhDMjAeTVatOI78';

// ─── Dev Tracker column layout (A:G) ─────────────────────────────────────────
// The sheet grew from 5 to 7 columns: Development-Date and Development-Updates
// were inserted at C/D, pushing the original Feedback URL/Date/Notes to E/F/G.
//   A = URL
//   B = Status
//   C = Development-Date   (devDate)
//   D = Development-Updates (devNotes)
//   E = Feedback URL       (feedbackUrl)
//   F = Feedback-Date      (date)
//   G = Feedback-Notes     (notes)
const DEV_TRACKER_RANGE = 'A:G';

/** Builds a 7-column row array in the fixed A:G order, defaulting missing fields to ''. */
function buildDevTrackerRow({ url, status, devDate, devNotes, feedbackUrl, date, notes }) {
  return [
    url ?? '',
    status ?? '',
    devDate ?? '',
    devNotes ?? '',
    feedbackUrl ?? '',
    date ?? '',
    notes ?? '',
  ];
}

// ─── Per-tab column resolution (the two layouts that coexist) ────────────────
// NOT every tab in this spreadsheet uses the same columns. Verified live:
//
//   OLD 5-column tabs (AnsAngel coalition, Nines Hotel, Sara Paris Booth,
//   Bunting& Murray Construction):
//     A=URL  B=Status  C=Feedbacks URL  D=Date  E=Note/Updates
//
//   NEW 7-column tabs (The House, Reitz Union — the ones the Development
//   columns were added to):
//     A=URL  B=Status  C=Development-Date  D=Development-Updates
//     E=Feedbacks URL  F=Feedback-Date  G=Feedback-Note/Updates
//
// Reading/writing FIXED positions silently corrupted the old tabs: their
// Feedback URL was parsed as devDate, their Date as devNotes, and their real
// Notes column was never read at all (and every dashboard write shifted the
// row's values two columns to the right). Everything below therefore resolves
// the columns from the tab's own HEADER ROW, and only falls back to the 7-column
// default when the header row is unreadable/unrecognised.
export const DEV_TRACKER_DEFAULT_HEADERS = [
  'URL', 'Status', 'Development-Date', 'Development-Updates', 'Feedback URL', 'Feedback-Date', 'Feedback-Notes',
];

const DEV_TRACKER_DEFAULT_COLS = Object.freeze({
  // `profile` + `extras` are part of a resolved layout: they tell the shared
  // row mapper (tabSchema.writeFields) which field keys exist and that this
  // fallback has no hand-added columns.
  profile: 'devTracker',
  url: 0, status: 1, devDate: 2, devNotes: 3, feedbackUrl: 4, date: 5, notes: 6,
  extras: [],
});

/**
 * Resolves { url, status, devDate, devNotes, feedbackUrl, date, notes } →
 * 0-based column indexes from a header row. Returns null when the header row
 * can't be understood (caller then uses DEV_TRACKER_DEFAULT_COLS).
 *
 * Delegates to the shared header-driven resolver in tabSchema.js (profile
 * 'devTracker'), which is the single place every sheet type is understood:
 *   - 'development date' / 'dev date'                          → devDate
 *   - 'development updates|notes' / 'dev updates|notes'        → devNotes
 *   - 'feedback url|link' (also 'feedbacks url')               → feedbackUrl
 *   - 'feedback date' (fallback: a header that is just "Date") → date
 *   - 'feedback note|update' (fallback: "Note/Updates")        → notes
 * The look-alike fields are matched BEFORE their generic fallbacks, so
 * "development date" can never be mistaken for the feedback "Date" column.
 *
 * Every other header is kept in `cols.extras` (key + label + kind + index), so
 * a column someone adds by hand tomorrow — "QA Check", "SEO Notes" — is read,
 * written, displayed and answerable without touching any code.
 */
export function resolveDevTrackerColumns(headerRow = []) {
  const cols = resolveColumns(headerRow, { profile: 'devTracker' });
  // Give up if the header row doesn't look like a dev-tracker tab at all.
  if (cols.url === -1 && cols.status === -1) return null;
  return cols;
}

/** Widest resolved column + 1 — i.e. how many cells a full row must span. */
export function devTrackerRowWidth(cols) {
  return rowWidth(cols);
}

/**
 * Builds a row array sized to the tab's own layout, dropping unmapped fields.
 *
 * `fields.extra` (an object keyed by the extra column keys) is written back to
 * its own columns, so an interleaved hand-added column keeps its value instead
 * of being blanked when another field is edited.
 */
export function buildDevTrackerRowForLayout(cols, fields = {}) {
  const { extra, ...known } = fields || {};
  return writeFields(cols, {
    fields: known,
    extra: extra && typeof extra === 'object' ? extra : {},
  });
}

/** Extracts { key: value } for every extra column of a parsed row. */
export function extractExtraFields(cols, row = []) {
  const out = {};
  ((cols && cols.extras) || []).forEach((col) => {
    const v = Array.isArray(row) ? row[col.index] : '';
    out[col.key] = v === undefined || v === null ? '' : String(v).trim();
  });
  return out;
}

/**
 * Reads a tab's header row and returns its column layout (cached with the tab,
 * so this costs no extra API call on repeated writes in the same TTL window).
 */
export async function resolveDevTrackerLayout(tabName) {
  const cleanTab = String(tabName || '').trim();
  try {
    const rows = await getTabValues(cleanTab, 'A1:Z1', DEV_TRACKER_SPREADSHEET_ID);
    const headers = (rows && rows[0]) || [];
    const cols = resolveDevTrackerColumns(headers);
    if (cols) return { tabName: cleanTab, cols, headers, source: 'header' };
  } catch (e) {
    console.warn(`[sheets] Could not read header row of "${cleanTab}" (${e.message}) — using default A:G layout`);
  }
  return { tabName: cleanTab, cols: { ...DEV_TRACKER_DEFAULT_COLS }, headers: DEV_TRACKER_DEFAULT_HEADERS, source: 'default' };
}

/**
 * Updates a specific row in the Dev Tracker Google Sheet.
 *
 * The row is written into the tab's OWN resolved columns (see
 * resolveDevTrackerColumns) and only spans as far right as that layout goes —
 * so editing an OLD 5-column tab (A=URL…E=Note/Updates) no longer shifts its
 * Feedback URL/Date/Notes two columns to the right, and the Development
 * columns of a NEW 7-column tab are written to the correct cells.
 */
export async function updateDevTrackerRowInSheet({ tabName, rowNum, url, status, devDate, devNotes, feedbackUrl, date, notes, extra }) {
  if (!tabName || !rowNum) throw new Error('tabName and rowNum are required');
  const sheets = await getSheetsClient();
  const cleanTab = tabName.trim();
  const layout = await resolveDevTrackerLayout(cleanTab);
  const endCol = colIndexToA1(devTrackerRowWidth(layout.cols) - 1);
  const range = `'${cleanTab}'!A${rowNum}:${endCol}${rowNum}`;
  const values = [buildDevTrackerRowForLayout(layout.cols, { url, status, devDate, devNotes, feedbackUrl, date, notes, extra })];

  const res = await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId: DEV_TRACKER_SPREADSHEET_ID,
      range,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values },
    })
  );
  invalidateCache();
  return { success: true, updatedRange: range, updatedCells: res.data.updatedCells, layout: layout.source, columns: layout.cols };
}

/**
 * Appends a new row to a tab in the Dev Tracker Google Sheet.
 */
export async function appendDevTrackerRowInSheet({ tabName, url, status, devDate, devNotes, feedbackUrl, date, notes, extra }) {
  if (!tabName) throw new Error('tabName is required');
  const sheets = await getSheetsClient();
  const cleanTab = tabName.trim();
  const layout = await resolveDevTrackerLayout(cleanTab);
  const endCol = colIndexToA1(devTrackerRowWidth(layout.cols) - 1);
  const range = `'${cleanTab}'!A:${endCol}`;
  const values = [buildDevTrackerRowForLayout(layout.cols, { url, status, devDate, devNotes, feedbackUrl, date, notes, extra })];

  const res = await withRetry(() =>
    sheets.spreadsheets.values.append({
      spreadsheetId: DEV_TRACKER_SPREADSHEET_ID,
      range,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values },
    })
  );
  invalidateCache();
  return { success: true, tableRange: res.data.updates?.updatedRange, layout: layout.source };
}

/**
 * Creates a new feedback round section in the Google Sheet:
 * Inserts the section header (e.g. "Feedback-4 URL" in the tab's Feedback URL
 * column) and the first comment/work row with the doc link, date, status, notes
 * — plus the Development-Date / Development-Updates values when the tab has
 * those columns (7-column layout).
 */
export async function createNewFeedbackRoundInSheet({ tabName, feedbackGroup, feedbackUrl, date, notes, status, url, devDate, devNotes, extra }) {
  if (!tabName) throw new Error('tabName is required');
  const sheets = await getSheetsClient();
  const cleanTab = tabName.trim();
  const layout = await resolveDevTrackerLayout(cleanTab);
  const marker = `${(feedbackGroup || 'Feedback').replace(/\s+/g, '-')} URL`;

  const values = [
    buildDevTrackerRowForLayout(layout.cols, { url: '', status: '', devDate: '', devNotes: '', feedbackUrl: marker, date: '', notes: '' }),
    buildDevTrackerRowForLayout(layout.cols, {
      url: url || '',
      status: status || 'In Progress',
      devDate: devDate || '',
      devNotes: devNotes || '',
      feedbackUrl: feedbackUrl || '',
      date: date || '',
      notes: notes || '',
      extra: extra && typeof extra === 'object' ? extra : {},
    }),
  ];

  const res = await withRetry(() =>
    sheets.spreadsheets.values.append({
      spreadsheetId: DEV_TRACKER_SPREADSHEET_ID,
      range: `'${cleanTab}'!A:${colIndexToA1(devTrackerRowWidth(layout.cols) - 1)}`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values },
    })
  );
  invalidateCache();
  return { success: true, tableRange: res.data.updates?.updatedRange, layout: layout.source };
}

/**
 * Bulk appends sitemap URLs to an existing project tab in Google Sheets.
 */
export async function bulkAppendSitemapUrlsInSheet({ tabName, urls, status }) {
  if (!tabName) throw new Error('tabName is required');
  if (!Array.isArray(urls) || urls.length === 0) return { count: 0 };
  const sheets = await getSheetsClient();
  const cleanTab = tabName.trim();
  const layout = await resolveDevTrackerLayout(cleanTab);
  const range = `'${cleanTab}'!A:${colIndexToA1(devTrackerRowWidth(layout.cols) - 1)}`;

  const values = urls.map((u) =>
    buildDevTrackerRowForLayout(layout.cols, { url: u.trim(), status: status || 'todo', devDate: '', devNotes: '', feedbackUrl: '', date: '', notes: '' })
  );

  const res = await withRetry(() =>
    sheets.spreadsheets.values.append({
      spreadsheetId: DEV_TRACKER_SPREADSHEET_ID,
      range,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values },
    })
  );
  invalidateCache();
  return { success: true, count: urls.length, tableRange: res.data.updates?.updatedRange };
}

/**
 * Creates a brand new project tab in the Google Sheet with its sitemap URLs and initial feedback milestone.
 */
export async function createNewProjectTabWithSitemapInSheet({ projectName, urls = [], feedbackUrl = '', date = '', notes = '', status = 'todo' }) {
  if (!projectName) throw new Error('projectName is required');
  const sheets = await getSheetsClient();
  const cleanTab = projectName.trim();

  // Check if tab already exists
  const existingTabs = await listTabTitles(DEV_TRACKER_SPREADSHEET_ID);
  if (!existingTabs.includes(cleanTab)) {
    await withRetry(() =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId: DEV_TRACKER_SPREADSHEET_ID,
        requestBody: {
          requests: [
            {
              addSheet: {
                properties: {
                  title: cleanTab,
                },
              },
            },
          ],
        },
      })
    );
  }

  // Header row (A:G)
  const rows = [
    ['URL', 'Status', 'Development-Date', 'Development-Updates', 'Feedback URL', 'Feedback-Date', 'Feedback-Notes'],
  ];

  // Add sitemap URLs
  urls.forEach((u) => {
    if (u && u.trim()) {
      rows.push(buildDevTrackerRow({ url: u.trim(), status: status || 'todo', devDate: '', devNotes: '', feedbackUrl: '', date: '', notes: '' }));
    }
  });

  // Add initial Feedback 1 marker and work row
  rows.push(buildDevTrackerRow({ url: '', status: '', devDate: '', devNotes: '', feedbackUrl: 'Feedback-1 URL', date: '', notes: '' }));
  if (feedbackUrl || notes || date) {
    rows.push(
      buildDevTrackerRow({
        url: '',
        status: status || 'in_progress',
        devDate: '',
        devNotes: '',
        feedbackUrl: feedbackUrl || '',
        date: date || new Date().toISOString().slice(0, 10),
        notes: notes || 'Initial setup and tasks',
      })
    );
  }

  // Write all rows to the tab
  await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId: DEV_TRACKER_SPREADSHEET_ID,
      range: `'${cleanTab}'!A1:G${rows.length}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: rows },
    })
  );

  invalidateCache();
  return { success: true, tab: cleanTab, totalRows: rows.length };
}

/**
 * Fetches and parses all dev project tabs and feedback items from Dev Tracker sheet.
 *
 * Column positions are resolved PER TAB from that tab's header row, because the
 * spreadsheet currently holds two layouts side by side:
 *
 *   OLD 5-col (AnsAngel coalition, Nines Hotel, Sara Paris Booth,
 *              Bunting& Murray Construction)
 *     A=URL  B=Status  C=Feedbacks URL  D=Date  E=Note/Updates
 *
 *   NEW 7-col (The House, Reitz Union — the tabs the Development-Date /
 *              Development-Updates columns were added to)
 *     A=URL  B=Status  C=Development-Date  D=Development-Updates
 *     E=Feedbacks URL  F=Feedback-Date  G=Feedback-Note/Updates
 *
 * Reading fixed C/D/E/F/G positions used to mis-read every OLD tab: its
 * Feedback URL landed in devDate, its Date in devNotes, and its real
 * Note/Updates column was never fetched at all — which is exactly why the
 * Development columns "weren't showing" while other tabs looked broken too.
 * When a tab's header row can't be understood we fall back to the 7-col default.
 */
export async function fetchDevTrackerSheetData({ forceRefresh = false } = {}) {
  if (forceRefresh) {
    // A caller that asks for a live read has to actually get one. Until now this
    // argument did not exist: the dev-assistant passed { forceRefresh: true },
    // it was silently dropped, and up-to-5-minute-old cached rows were presented
    // in the UI as a "live read from the sheet". Dropping this spreadsheet's
    // entries first makes the reads below hit the API for real.
    invalidateCacheForSpreadsheet(DEV_TRACKER_SPREADSHEET_ID);
  }
  const tabs = await listTabTitles(DEV_TRACKER_SPREADSHEET_ID);
  const projects = [];

  for (const tab of tabs) {
    try {
      const rows = await getTabValues(tab, 'A1:Z500', DEV_TRACKER_SPREADSHEET_ID);
      if (!rows || rows.length < 2) continue;

      const headerRow = rows[0] || [];
      const cols = resolveDevTrackerColumns(headerRow) || { ...DEV_TRACKER_DEFAULT_COLS };
      // Hand-added columns of THIS tab (anything the profile did not map), so a
      // column someone types in tomorrow is parsed, stored and shown as data.
      const extras = cols.extras || [];

      // Reads a cell at the column resolved for `field` ('' when the tab has no
      // such column at all, e.g. devDate on a 5-column tab).
      const cell = (row, field) => {
        const idx = cols[field];
        return idx >= 0 ? String(row[idx] || '').trim() : '';
      };

      let currentFeedbackGroup = 'Feedback 1';
      const items = [];
      let itemSeq = 0;

      rows.slice(1).forEach((r, idx) => {
        const rowNum = idx + 2; // 1-indexed sheet row number
        const url = cell(r, 'url');
        const status = cell(r, 'status');
        const devDate = cell(r, 'devDate');
        const devNotes = cell(r, 'devNotes');
        const feedbackUrl = cell(r, 'feedbackUrl');
        const date = cell(r, 'date');
        const notes = cell(r, 'notes');
        const extra = extractExtraFields(cols, r);
        const hasExtraValue = Object.values(extra).some((v) => String(v ?? '').trim() !== '');

        // Check if entire row is blank (a hand-added column counts as data)
        if (!url && !status && !devDate && !devNotes && !feedbackUrl && !date && !notes && !hasExtraValue) return;

        // Detect feedback group marker e.g. "Feedback-1 URL", "Feedback-2 URL"
        const isHeaderMarker = !url && feedbackUrl && /feedback[- ]*(\d+)/i.test(feedbackUrl);
        if (isHeaderMarker || /feedback[- ]*(\d+)/i.test(feedbackUrl)) {
          const m = feedbackUrl.match(/feedback[- ]*(\d+)/i);
          if (m) currentFeedbackGroup = `Feedback ${m[1]}`;
        }

        items.push({
          idx: itemSeq++,
          rowNum,
          feedbackGroup: currentFeedbackGroup,
          url,
          status: status || (isHeaderMarker ? 'Header' : 'Pending'),
          devDate,
          devNotes,
          feedbackUrl,
          date,
          notes,
          extra,
          isHeader: isHeaderMarker,
          updatedAt: new Date().toISOString(),
        });
      });

      if (items.length) {
        projects.push({
          id: Buffer.from(tab).toString('base64').replace(/=/g, ''),
          project: tab,
          items,
          columns: cols,
          profile: cols.profile || 'devTracker',
          extraColumns: extras,
          updatedAt: new Date().toISOString(),
        });
      }
    } catch (e) {
      console.warn(`[sheets] Error parsing dev project tab "${tab}":`, e.message);
    }
  }

  return projects;
}

/**
 * Updates Column A (Status / Note column) of a site in CW or RM Website List.
 * status: 'Active' or 'Deactive'
 */
export async function updateSiteStatusInSheet({ account, siteUrl, status }) {
  const acct = (account || 'CW').toUpperCase();
  const targetSpreadsheetId =
    acct === 'RM'
      ? process.env.RM_SPREADSHEET_ID || '1Fbb-SY2fU0HXFdnJ_OQoHb_AwlFzdk39jWOo3kFMcjY'
      : process.env.CW_SPREADSHEET_ID || '19aIBNOb0C4_Fx47bsZ2mUMVAxogX7j_tly8tSg-bldE';

  const tabName = 'Website List';
  const sheets = await getSheetsClient();

  const rowsRes = await withRetry(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId: targetSpreadsheetId,
      range: `'${tabName}'!A1:ZZ2000`,
    })
  );
  const rows = rowsRes.data.values || [];
  if (rows.length < 2) throw new Error(`Not enough rows in ${acct} Website List tab`);

  const headers = rows[1] || [];
  const urlColIdx = headers.findIndex(
    (h) => typeof h === 'string' && /website\s*url/i.test(h.trim())
  );
  if (urlColIdx === -1) throw new Error(`Website URL column not found in ${acct} sheet`);

  const normSearchUrl = (siteUrl || '')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '')
    .trim();

  let siteRowNumber = -1;
  for (let i = 2; i < rows.length; i++) {
    const rawUrl = (rows[i][urlColIdx] || '')
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .replace(/\/+$/, '')
      .trim();

    if (rawUrl && (rawUrl === normSearchUrl || rawUrl.includes(normSearchUrl) || normSearchUrl.includes(rawUrl))) {
      siteRowNumber = i + 1; // 1-indexed
      break;
    }
  }

  if (siteRowNumber === -1) {
    console.warn(`[sheets] Site "${siteUrl}" not found in ${acct} sheet to update status`);
    return { success: false, error: `Site "${siteUrl}" not found in ${acct} sheet` };
  }

  // Column A is index 0 -> Cell A{siteRowNumber}
  const cellA1 = `'${tabName}'!A${siteRowNumber}`;
  const statusVal = (status || '').toLowerCase().includes('deactiv') ? 'Deactive' : 'Active';

  await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId: targetSpreadsheetId,
      range: cellA1,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [[statusVal]] },
    })
  );

  console.log(`[sheets] Updated ${acct} site "${siteUrl}" status to "${statusVal}" at ${cellA1}`);
  return { success: true, cell: cellA1, status: statusVal };
}

/**
 * Appends a brand-new website row to CW or RM "Website List" tab.
 */
export async function appendNewSiteToSheet({ account, siteUrl, company = '', cms = '', accountManager = '', status = 'Active', note = '' }) {
  const acct = (account || 'CW').toUpperCase();
  const targetSpreadsheetId =
    acct === 'RM'
      ? process.env.RM_SPREADSHEET_ID || '1Fbb-SY2fU0HXFdnJ_OQoHb_AwlFzdk39jWOo3kFMcjY'
      : process.env.CW_SPREADSHEET_ID || '19aIBNOb0C4_Fx47bsZ2mUMVAxogX7j_tly8tSg-bldE';

  const tabName = 'Website List';
  const sheets = await getSheetsClient();

  const headerRes = await withRetry(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId: targetSpreadsheetId,
      range: `'${tabName}'!A2:ZZ2`,
    })
  );
  const headers = (headerRes.data.values && headerRes.data.values[0]) || [];
  if (!headers.length) throw new Error(`Could not read headers in ${acct} Website List`);

  const urlColIdx = headers.findIndex(h => typeof h === 'string' && /website\s*url/i.test(h.trim()));
  const cmsColIdx = headers.findIndex(h => typeof h === 'string' && /^cms$/i.test(h.trim()));
  const compColIdx = headers.findIndex(h => typeof h === 'string' && /^company$/i.test(h.trim()));
  const acmColIdx = headers.findIndex(h => typeof h === 'string' && /a\/c\s*manager|account\s*manager/i.test(h.trim()));
  const noteColIdx = headers.findIndex(h => typeof h === 'string' && /^note$/i.test(h.trim()));

  const statusVal = (status || '').toLowerCase().includes('deactiv') ? 'Deactive' : 'Active';
  const row = new Array(headers.length).fill('');
  row[0] = statusVal; // Column A: status
  if (urlColIdx !== -1) row[urlColIdx] = siteUrl;
  if (cmsColIdx !== -1) row[cmsColIdx] = cms;
  if (compColIdx !== -1) row[compColIdx] = company || acct;
  if (acmColIdx !== -1) row[acmColIdx] = accountManager;
  if (noteColIdx !== -1) row[noteColIdx] = note || (statusVal === 'Deactive' ? 'Deactive' : '');

  await withRetry(() =>
    sheets.spreadsheets.values.append({
      spreadsheetId: targetSpreadsheetId,
      range: `'${tabName}'!A3:Z`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [row] },
    })
  );

  console.log(`[sheets] Appended new site "${siteUrl}" to ${acct} Website List`);
  return { success: true, row };
}
// ── Broad RAG: fetch summary from ALL connected sheets ───────────────────────
// Reads a compact summary from every sheet the app is configured to read
// (all entries in getSheetCredentials()), so the chatbot can reason across
// CW Maintenance, RM Maintenance, Dev Tracker, Daily Review, etc. in one turn.
export async function fetchAllSheetsSummary() {
  const { getSheetCredentials } = await import('./db.js');
  const creds = getSheetCredentials();
  const results = [];

  for (const cred of creds) {
    if (cred.active === false) continue;
    try {
      const rows = await getTabValues(cred.tabName || 'Sheet1', 'A1:ZZ2000', cred.spreadsheetId);
      if (!rows || rows.length < (cred.headerRow || 1)) continue;

      const headerRow = rows[cred.headerRow - 1] || [];
      const columns = [];
      const usedKeys = new Set();

      // Known column name → key mappings for maintenance sheets (CW, RM, etc.)
      // so the LLM sees meaningful keys like "status", "reportUrl", "backupUrl"
      // instead of col_0, col_1, … — making SECTION 6 readable and queriable.
      const maintenanceFieldMap = {
        'status': 'status', 'state': 'status', 'active': 'status',
        'website url': 'websiteUrl', 'site url': 'websiteUrl', 'url': 'websiteUrl',
        'maintenance task clickup': 'taskClickUpUrl', 'maintenance task clickup url': 'taskClickUpUrl',
        'task clickup': 'taskClickUpUrl', 'clickup': 'taskClickUpUrl',
        'maintenance report url': 'reportUrl', 'maintenance report': 'reportUrl',
        'report url': 'reportUrl',
        'backup url': 'backupUrl', 'backup': 'backupUrl',
        'cms': 'cms', 'company': 'company', 'contact': 'contact',
        'a/c manager': 'accountManager', 'account manager': 'accountManager',
        'note': 'note', 'notes': 'note',
        'march 22': 'march22', 'april 22': 'april22',
      };

      for (let i = 0; i < headerRow.length; i++) {
        const h = String(headerRow[i] || '').trim();
        if (!h) continue;
        const hk = headerKey(h);
        let key = `col_${i}`;

        // Dev Tracker: use known field names
        if (cred.id === 'dev-tracker' || cred.category === 'Development Tracker') {
          const m = matchDevTrackerField(h);
          if (m) key = m;
        } else {
          // Maintenance / generic sheets: match known field patterns
          for (const [pattern, field] of Object.entries(maintenanceFieldMap)) {
            if (hk === pattern || hk.endsWith(pattern)) { key = field; break; }
          }
        }

        let fk = key;
        while (usedKeys.has(fk)) fk = `${key}_${i}`;
        usedKeys.add(fk);
        columns.push({ key: fk, label: h, index: i, kind: inferColumnKind(h) });
      }

      const dataRows = rows.slice(cred.headerRow || 1);
      const sheetRows = [];
      const statusCount = {};

      // Post-process: detect the real status column from data values.
      // Some sheets (CW Maintenance) have a wrong/blank header for the status
      // column — the data says "Active"/"Deactive" but the header says "Note:".
      // We fix the column key by looking at which column has status-like values.
      const STATUS_VALS = new Set([
        'active', 'deactive', 'completed', 'done', 'pending', 'todo',
        'in progress', 'progress', 'review', 'approved', 'rejected',
        'open', 'closed', 'hold', 'draft', 'new', 'testing', 'live',
        'yes', 'no', 'updated & backup', 'updated and backup',
      ]);
      let statusColIdx = -1;
      const valCounts = {};
      for (const r of dataRows.slice(0, 200)) {
        for (let ci = 0; ci < (r?.length || 0); ci++) {
          const v = String(r[ci] || '').trim().toLowerCase();
          if (!v) continue;
          valCounts[ci] = valCounts[ci] || 0;
          if (STATUS_VALS.has(v) || /^(active|deactive|completed|pending|todo|in progress|review|approved|rejected|open|closed| Hold|Hold|hold)$/i.test(v)) {
            valCounts[ci]++;
            if (valCounts[ci] > (valCounts[statusColIdx] || 0)) statusColIdx = ci;
          }
        }
      }
      // Also check: column 0 is very often the status column in these sheets
      if (statusColIdx < 0 && dataRows.length > 0) {
        const col0Vals = dataRows.slice(0, 50).map(r => String(r[0] || '').trim().toLowerCase()).filter(Boolean);
        const statusLike = col0Vals.filter(v => STATUS_VALS.has(v) || /^(active|deactive|completed|pending|todo)$/i.test(v));
        if (statusLike.length > col0Vals.length * 0.3) statusColIdx = 0;
      }

      for (let ri = 0; ri < dataRows.length; ri++) {
        const r = dataRows[ri];
        if (!r || !r.some(v => v !== '' && v !== null && v !== undefined)) continue;
        const obj = { _rowNumber: (cred.headerRow || 1) + ri + 1 };
        columns.forEach(col => { obj[col.key] = r[col.index] ?? ''; });
        // Use detected status column if auto-detected
        let sv = obj.status || obj.State || obj.Phase || obj.Progress || '';
        if (!sv && statusColIdx >= 0) {
          sv = String(r[statusColIdx] || '').trim();
          // Attach to obj with a proper key if not already set
          if (!obj.status && statusColIdx >= 0) {
            const sc = columns.find(c => c.index === statusColIdx);
            if (sc) { obj.status = sv; }
          }
        }
        if (sv) {
          const k = String(sv).trim();
          if (k) statusCount[k] = (statusCount[k] || 0) + 1;
        }
        sheetRows.push(obj);
      }

      results.push({
        id: cred.id, title: cred.title || cred.key || cred.id,
        spreadsheetId: cred.spreadsheetId, tabName: cred.tabName || 'Sheet1',
        category: cred.category || '', headerRow: cred.headerRow || 1,
        columns, rows: sheetRows, totalRows: sheetRows.length,
        statusCount, lastFetched: new Date().toISOString(),
      });
    } catch (e) {
      console.warn(`[sheets] Could not read sheet "${cred.title || cred.id}": ${e.message}`);
    }
  }
  return results;
}

function matchDevTrackerField(h) {
  const map = {
    'url':'url','website url':'url','site url':'url',
    'status':'status','state':'status',
    'development-date':'devDate','development date':'devDate','dev-date':'devDate',
    'development-updates':'devNotes','development updates':'devNotes','dev-updates':'devNotes',
    'feedbacks url':'feedbackUrl','feedback url':'feedbackUrl',
    'feedback-date':'date','feedback date':'date',
    'feedback-note':'notes','feedback notes':'notes','note':'notes',
  };
  return map[h] || null;
}
