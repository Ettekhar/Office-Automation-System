/**
 * STATUS PROPAGATION — one status edit must reach every place the site lives.
 *
 * The same website can be listed in several Daily Review tabs at once:
 *   - a personal tab ("Tarikul"),
 *   - a shared tab ("Rezwan/Shakib") whose rows belong to two people.
 * Before this module the write-back only touched the edited row's own tab, so
 * the other tabs kept the old value and the next full sync reverted the edit.
 * That also left the dashboard's other member views disagreeing with the sheet.
 *
 * This module:
 *   1. finds every ACTIVE member's row for the same site,
 *   2. mirrors the status fields into those rows (so the app agrees),
 *   3. writes each distinct physical sheet row ONCE (shared tabs have one row
 *      for several members), and
 *   4. writes the CW/RM Website List month column per account.
 *
 * Inactive accounts are skipped: their tabs are stale by design (see
 * userTabWriteBack), so writing them would resurrect old rows.
 */
import * as db from './db.js';

const STATUS_FIELDS = [
  'maintenanceStatus',
  'maintenanceRaw',
  'reportSentStatus',
  'reportSentRaw',
  'ga4',
];

export function pickStatusUpdates(source = {}) {
  const out = {};
  for (const f of STATUS_FIELDS) {
    if (source[f] !== undefined) out[f] = source[f];
  }
  return out;
}

export async function propagateDailyReviewStatus({ rows = [], updates = {} } = {}) {
  const statusUpdates = pickStatusUpdates(updates);
  if (!rows.length || !Object.keys(statusUpdates).length) return [];

  const siteKeys = new Set(
    rows.map(r => db.cleanDomainUrl(r.siteUrl)).filter(Boolean)
  );
  if (!siteKeys.size) return [];

  const activeIds = new Set(
    (db.getUsers() || []).filter(u => u.active !== false).map(u => u.id)
  );

  // Every active member's row for the same site(s).
  const all = db.getDailyReview() || [];
  const affectedIds = new Set();
  for (const r of all) {
    if (!r || !r.id) continue;
    if (!siteKeys.has(db.cleanDomainUrl(r.siteUrl))) continue;
    if (r.userId && !activeIds.has(r.userId)) continue;
    affectedIds.add(r.id);
  }
  if (!affectedIds.size) return [];

  // Mirror into the sibling rows first: the response and the next read must
  // already show the new value, even if a sheet write fails.
  db.updateDailyReviewBatch([...affectedIds], statusUpdates);

  const updatedRows = (db.getDailyReview() || []).filter(r => affectedIds.has(r.id));
  const { syncStatusToDailyReviewSheet, syncSiteStatusToSheet } = await import('./sheets.js');
  const jobs = [];
  const seenTargets = new Set();

  // One write per DISTINCT physical row. A shared tab lists the site once for
  // two members, and both DB rows point at the same (tab, row).
  for (const r of updatedRows) {
    const tab = String(r.sourceTab || r.userName || '').trim();
    const rowIndex = Number(r.rowIndex) || 0;
    if (!tab || rowIndex < 2) continue;
    const key = `${tab.toLowerCase()}::${rowIndex}`;
    if (seenTargets.has(key)) continue;
    seenTargets.add(key);
    jobs.push({
      target: `Daily Review — ${tab} · row ${rowIndex}`,
      promise: syncStatusToDailyReviewSheet({
        userName: r.userName,
        tabName: tab,
        siteUrl: r.siteUrl,
        rowIndex,
        ...statusUpdates,
      }),
    });
  }

  // CW/RM Website List month column, once per account the site belongs to.
  if (statusUpdates.maintenanceStatus || statusUpdates.maintenanceRaw) {
    const month = db.getActiveMonth();
    const accounts = new Map();
    for (const r of updatedRows) {
      const account = String(r.company || 'CW').trim() || 'CW';
      const key = `${account}::${db.cleanDomainUrl(r.siteUrl)}`;
      if (!accounts.has(key)) accounts.set(key, { account, siteUrl: r.siteUrl });
    }
    for (const a of accounts.values()) {
      jobs.push({
        target: `${a.account} Maintenance (${month})`,
        promise: syncSiteStatusToSheet({
          account: a.account,
          siteUrl: a.siteUrl,
          month,
          status: statusUpdates.maintenanceRaw || statusUpdates.maintenanceStatus,
        }),
      });
    }
  }

  const settled = await Promise.allSettled(jobs.map(j => j.promise));
  return settled.map((s, i) => {
    const okResult = s.status === 'fulfilled' && !!(s.value && s.value.success !== false);
    const error = s.status === 'rejected'
      ? (s.reason && s.reason.message ? s.reason.message : String(s.reason))
      : (s.value && s.value.error ? s.value.error : null);
    if (!okResult) console.warn(`[sheet-writeback] ${jobs[i].target} failed: ${error}`);
    return { target: jobs[i].target, ok: okResult, error };
  });
}
