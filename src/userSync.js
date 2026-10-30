/**
 * userSync.js
 *
 * Keeps the OfficeOS user list in step with the Daily Review sheet.
 *
 * The Daily Review spreadsheet ("Website Daily Review") is tab-per-person: the
 * TAB NAME *is* the teammate. So a person can be actively working in the sheet
 * and still be invisible in the dashboard, because nothing ever turned those
 * tab names into user records — the user list is otherwise hand-maintained.
 *
 * Two entry points:
 *
 *   reconcileUsersFromDailyReviewTabs()
 *     Link a tab to an existing user when it is clearly the same person
 *     ("Shakib" -> "Shakib Hasan", saved as an alias), otherwise create the
 *     user. Scoped to the Daily Review sheet ONLY — the CW/RM sheets have ~80
 *     tabs that are website URLs, which must never become users.
 *
 *   repairOrphanDailyReviewOwners()
 *     One-off data repair. Rows whose `userId` no longer resolves to a user
 *     (deleted / merged-away account) are re-pointed at the canonical user
 *     their `userName` resolves to, and the duplicate row it creates is
 *     dropped. Dry-run by default.
 */

import * as db from './db.js';

const compact = (n) => String(n || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const tokensOf = (n) => String(n || '').toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3);

// Tabs that are clearly not a person. The Daily Review sheet is all people
// today, but a "Format of Sheet" / URL tab appearing there must never be
// turned into a user account.
const NON_PERSON_TABS = new Set(['format of sheet', 'website list', 'update list template', 'sheet1', 'instructions']);
const PERSON_NAME_RE = /^[A-Za-z][A-Za-z .'\-]{1,40}$/;

function isPersonTab(title) {
  const t = String(title || '').trim();
  if (!t) return false;
  if (/^https?:\/\//i.test(t) || t.includes('://')) return false;
  if (NON_PERSON_TABS.has(t.toLowerCase())) return false;
  return true;
}

/**
 * "Rezwan/Shakib" is ONE tab shared by two people, so it must become two
 * identities — never a user literally named "Rezwan/Shakib".
 */
function splitPersonNames(title) {
  return String(title || '')
    .split(/\s*[\/&,]\s*|\s+and\s+/i)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Reconcile the user list against the Daily Review sheet's tab names.
 *
 * @param {object}  opts
 * @param {string[]} [opts.tabs]  Tab titles already fetched by the caller (skips
 *                                another Google round-trip).
 * @returns {Promise<{ok:boolean, error?:string, tabs?:string[], created:Array, aliased:Array, unmatched:Array}>}
 */
export async function reconcileUsersFromDailyReviewTabs({ tabs = null } = {}) {
  let sheetId = null;
  try {
    const { getDailyReviewSheetId } = await import('./userTabWriteBack.js');
    sheetId = getDailyReviewSheetId().id;
  } catch (e) {
    return { ok: false, error: e.message, created: [], aliased: [], unmatched: [] };
  }

  let titles = Array.isArray(tabs) ? tabs : null;
  if (!titles) {
    try {
      const { listTabTitles } = await import('./sheets.js');
      titles = await listTabTitles(sheetId);
    } catch (e) {
      return { ok: false, error: e.message, created: [], aliased: [], unmatched: [] };
    }
  }
  titles = (titles || []).filter(isPersonTab);

  const created = [];
  const aliased = [];
  const unmatched = [];

  const aliases = { ...db.getUserAliases() };
  let aliasesDirty = false;

  // Match against EVERY profile (active, inactive, merged) so a deactivated
  // teammate's tab is never "unknown" and a merged-away name is never
  // re-created as a duplicate.
  const allUsers = db.getUsers({ includeMerged: true });
  const findExisting = (name) => {
    const c = compact(name);
    if (!c) return null;
    return allUsers.find((u) => compact(u.name) === c) || null;
  };

  for (const title of titles) {
    for (const name of splitPersonNames(title)) {
      if (!isPersonTab(name) || !PERSON_NAME_RE.test(name)) continue;

      // 1. Exact existing profile (even if deactivated or merged) — leave it be.
      if (findExisting(name)) continue;

      // 2. Same person under a different name → record an explicit alias.
      const resolved = db.resolveUserByName(name);
      if (resolved && resolved.user) {
        const canon = resolved.user.name;
        const list = Array.isArray(aliases[canon]) ? aliases[canon] : [];
        if (!list.some((a) => compact(a) === compact(name))) {
          aliases[canon] = [...list, name];
          aliasesDirty = true;
          aliased.push({ from: name, to: canon, matchedBy: resolved.matchedBy });
        }
        continue;
      }

      // 3. Nobody matches → this teammate exists only in the sheet; add them.
      try {
        const user = db.createUser({ name, role: 'user', active: true });
        allUsers.push(user);
        created.push({ id: user.id, name: user.name });
      } catch (e) {
        unmatched.push({ name, error: e.message });
      }
    }
  }

  if (aliasesDirty) db.setUserAliases(aliases);

  return { ok: true, tabs: titles, created, aliased, unmatched };
}

/**
 * One-off repair: re-point Daily Review rows whose `userId` is an orphan
 * (deleted / merged-away account) at the canonical user their `userName`
 * resolves to, and drop the duplicate row that creates.
 *
 * @param {object}  opts
 * @param {boolean} [opts.dryRun=true]  When true, nothing is written.
 */
export function repairOrphanDailyReviewOwners({ dryRun = true } = {}) {
  const rows = db.getDailyReview();
  const allUsers = db.getUsers({ includeMerged: true });
  const byId = new Map(allUsers.map((u) => [u.id, u]));

  const changes = [];
  let unresolved = 0;
  const repointed = [];

  for (const row of rows) {
    let target = byId.get(row.userId) || null;
    if (target && target.mergedInto) target = byId.get(target.mergedInto) || null;

    if (!target) {
      const resolved = db.resolveUserByName(row.userName);
      target = resolved && resolved.user ? (byId.get(resolved.user.id) || resolved.user) : null;
    }

    if (!target) { unresolved++; repointed.push(row); continue; }
    if (row.userId === target.id && row.userName === target.name) { repointed.push(row); continue; }

    changes.push({
      id: row.id,
      from: { userId: row.userId, userName: row.userName },
      to: { userId: target.id, userName: target.name },
    });
    repointed.push({ ...row, userId: target.id, userName: target.name });
  }

  // Dedupe rows that now collide (same owner + same site). A PRE-EXISTING
  // canonical row must always win: the repointed duplicate is the one to drop,
  // never the row that already pointed at the real user. Original row order is
  // preserved.
  const repointedIds = new Set(changes.map((c) => c.id));
  const keyOf = (row) => `${row.userId}::${row.siteId || String(row.siteUrl || '').toLowerCase()}`;
  const keepByKey = new Map();
  for (const row of repointed) {
    const key = keyOf(row);
    const cur = keepByKey.get(key);
    if (!cur) { keepByKey.set(key, row); continue; }
    // The later row replaces the earlier one only when it is canonical and the
    // earlier one was repointed.
    if (repointedIds.has(cur.id) && !repointedIds.has(row.id)) keepByKey.set(key, row);
  }
  const keepIds = new Set([...keepByKey.values()].map((r) => r.id));
  const deduped = repointed.filter((r) => keepIds.has(r.id));
  const droppedIds = repointed.filter((r) => !keepIds.has(r.id)).map((r) => r.id);

  if (!dryRun && (changes.length || droppedIds.length)) {
    db.setDailyReview(deduped);
  }

  return {
    ok: true,
    dryRun,
    totalRows: rows.length,
    repointed: changes.length,
    dropped: droppedIds.length,
    unresolved,
    changes: changes.slice(0, 50),
    droppedIds: droppedIds.slice(0, 50),
  };
}
