import { config, accounts, getAccountConfig, getAllAccountConfigs, DONE_MARKER } from './config.js';
import { listTabTitles, getTabValues } from './sheets.js';
import { getTabMetaCached } from './tabMetaCache.js';
import {
  findHeaderRow,
  detectColumns,
  findMatchingTab,
  resolveMonthColumn,
  buildMonthOptions,
  isActive,
  isMarkedDone,
  isValidWebsiteUrl,
  parseContacts,
  rowsToHtmlTable,
  resolveConditionalNotes,
  missingSectionInfo,
} from './reportUtils.js';
import { buildEmail, sendReportEmail } from './mailer.js';
import { getConditionalNotes, getSites } from './db.js';
import { completeClickUpMaintenanceTask } from './clickup.js';
import { claimReportSend, confirmReportSend, releaseReportSend } from './sendGuard.js';

/**
 * Distinct Account Manager strings currently present in the master tab's AM
 * column of every account (CW + RM). Read fresh on every call so the operator
 * directory follows the sheet - new names appear, removed names disappear.
 *
 * Read-only and never fatal: an account whose master tab cannot be read is
 * skipped with a warning instead of failing the directory.
 */
export async function getAllSheetAccountManagers() {
  const rawCells = [];
  for (const acct of getAllAccountConfigs()) {
    try {
      const masterRows = await getTabValues(acct.masterTabName, 'A1:ZZ2000', acct.spreadsheetId);
      const { headerRow, headerRowIndex } = findHeaderRow(masterRows || []);
      if (!headerRow) continue;
      const cols = detectColumns(headerRow);
      const dataRows = (masterRows || []).slice((headerRowIndex ?? -1) + 1);
      for (const row of dataRows) {
        const raw = String(row[cols.AM] ?? '').trim();
        if (raw) rawCells.push(raw);
      }
    } catch (err) {
      console.warn(`[clickup] could not read the AM column for ${acct.name}: ${err.message}`);
    }
  }
  return rawCells;
}

/**
 * Fetch overview data for a single account.
 */
async function getAccountOverviewData(acct, requestedMonth = null) {
  const [tabTitles, masterRows] = await Promise.all([
    listTabTitles(acct.spreadsheetId),
    getTabValues(acct.masterTabName, 'A1:ZZ2000', acct.spreadsheetId),
  ]);

  if (!masterRows || masterRows.length === 0) {
    throw new Error(`No data found on master tab "${acct.masterTabName}" for account ${acct.name}.`);
  }

  const { headerRow, headerRowIndex } = findHeaderRow(masterRows);
  const cols = detectColumns(headerRow);

  const availableMonths = [];
  for (let i = cols.FIRST_MONTH_COL; i < headerRow.length; i++) {
    const val = (headerRow[i] || '').trim();
    if (val && !availableMonths.includes(val)) {
      availableMonths.push(val);
    }
  }

  // Human labels for those columns ("September 26"). The raw header stays the
  // value used everywhere else — this tab really does hold two September
  // columns and they are a year apart — so the label is presentation only.
  // Anything the label builder cannot read falls back to its own header.
  // A header name can be reused by two columns a year apart ("July" in 2025 and
  // again in 2026). The dropdown carries one value per header, and that value
  // resolves to the RIGHT-MOST match, so the option has to wear the label of the
  // column it actually loads — and sit where that column sits, not where the
  // older namesake was. Keeping the last occurrence does exactly that.
  const optionByName = new Map();
  for (const opt of buildMonthOptions(headerRow, cols.FIRST_MONTH_COL)) {
    if (optionByName.has(opt.name)) optionByName.delete(opt.name);
    optionByName.set(opt.name, { name: opt.name, label: opt.label, account: acct.key });
  }
  const availableMonthOptions = [...optionByName.values()];
  for (const name of availableMonths) {
    if (!optionByName.has(name)) {
      optionByName.set(name, { name, label: name, account: acct.key });
      availableMonthOptions.push({ name, label: name, account: acct.key });
    }
  }

  const reportMonth = resolveMonthColumn(headerRow, cols.FIRST_MONTH_COL, requestedMonth);
  if (!reportMonth) {
    throw new Error(
      requestedMonth
        ? `Could not find month column "${requestedMonth}" in ${acct.name}.`
        : `Could not find any month column in header row for ${acct.name}.`
    );
  }

  const monthCol = reportMonth.columnIndex;
  const dataRows = masterRows.slice(headerRowIndex + 1);

  // Per-site sheet link, so the mailer console can show exactly which tab a
  // report is built from. Sourced in order of directness:
  //   1. the master sheet's own URL cell (CW's "Maintenance Report URL"),
  //   2. the site registry (RM's "Website List" has no URL column, so its links
  //      were resolved during a previous sync),
  //   3. a deep link built from the report tab's gid.
  // Advisory only and never fatal: a site with no link shows a dash, and a
  // Sheets hiccup must not stop the overview loading.
  const registry = (() => { try { return getSites({}) || []; } catch { return []; } })();
  const normUrl = (u) => String(u || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
  const registryByUrl = new Map(registry.map((s) => [normUrl(s.url), s]));

  async function sheetUrlFor(masterCell, matchedTab, websiteUrl) {
    const direct = String(masterCell ?? '').trim();
    if (/^https?:\/\//i.test(direct)) return direct;

    const stored = String(registryByUrl.get(normUrl(websiteUrl))?.reportUrl ?? '').trim();
    if (/^https?:\/\//i.test(stored)) return stored;

    if (!matchedTab) return '';
    // One bounded, module-wide lookup per spreadsheet (tabMetaCache.js). This
    // used to call listTabMeta() straight from the row loop with no timeout and
    // no shared cache, so on the worker (slow Sheets API) the whole overview
    // waited on it once per account, per request.
    const meta = await getTabMetaCached(acct.spreadsheetId);
    const gid = meta ? meta.gidByTitle.get(matchedTab) : undefined;
    return gid !== undefined && gid !== null && gid !== ''
      ? `https://docs.google.com/spreadsheets/d/${acct.spreadsheetId}/edit#gid=${gid}`
      : '';
  }

  const sites = [];
  let totalActive = 0;
  let totalReady = 0;
  let totalInProgress = 0;
  let totalInactive = 0;
  let totalNoContact = 0;
  let totalNoTab = 0;

  for (let index = 0; index < dataRows.length; index++) {
    const row = dataRows[index];
    const websiteUrl = (row[cols.WEBSITE_URL] || '').trim();
    // Skip blank or note-prefixed junk rows
    if (!websiteUrl || !isValidWebsiteUrl(websiteUrl)) continue;

    const cms = (row[cols.CMS] || '').trim();
    const company = (row[cols.COMPANY] || '').trim();
    const accountManager = (row[cols.AM] || '').trim();
    const clientNote = (row[cols.NOTE] || '').trim();
    // "Maintenance time tracking ClickUp URL". The header name is resolved, not
    // the position: CW carries it at column H and RM at column G, so a fixed
    // index would show RM the wrong cell.
    // A sheet with no such column resolves to -1, and row[-1] is already
    // undefined, so the cell reads blank without a special case.
    const timeTrackUrl = String(row[cols.TIME_TRACK_URL] ?? '').trim();
    const statusCell = row[cols.STATUS] || '';
    const monthCell = (row[monthCol] || '').trim();
    const active = isActive(statusCell);
    const ready = isMarkedDone(monthCell, DONE_MARKER);
    const contacts = parseContacts(row[cols.CONTACT]);
    const matchedTab = findMatchingTab(tabTitles, websiteUrl, acct.masterTabName);

    // Anything the shared resolver did not map (a column someone added by hand)
    // is surfaced as data instead of being dropped.
    const extra = {};
    (cols.EXTRAS || []).forEach(({ key, index }) => {
      extra[key] = String(row[index] ?? '').trim();
    });

    if (active) totalActive++;
    else totalInactive++;

    let status = 'inactive';
    if (active) {
      if (ready) {
        if (contacts.length === 0) {
          status = 'no_contact';
          totalNoContact++;
        } else if (!matchedTab) {
          status = 'no_tab';
          totalNoTab++;
        } else {
          status = 'ready';
          totalReady++;
        }
      } else {
        status = monthCell ? 'in_progress' : 'pending';
        totalInProgress++;
      }
    }

    const reportUrl = await sheetUrlFor(row[cols.REPORT_URL], matchedTab, websiteUrl);
    sites.push({
      id: `${acct.key.toLowerCase()}-site-${index + 1}`,
      account: acct.key,
      accountName: acct.name,
      fromEmail: acct.fromEmail,
      fromName: acct.fromName,
      rowIndex: headerRowIndex + 1 + index + 1,
      websiteUrl,
      cms,
      company,
      accountManager,
      clientNote,
      timeTrackUrl,
      statusCell,
      monthCell,
      isActive: active,
      isReady: ready,
      contacts,
      matchedTab,
      reportUrl,
      status,
      extra,
    });
  }

  return {
    account: acct.key,
    accountName: acct.name,
    masterTabName: acct.masterTabName,
    availableMonths,
    availableMonthOptions,
    // The detected layout of this master tab: field indexes, hand-added columns
    // (`extraColumns`) and month columns. Any new column is visible here.
    columns: {
      profile: cols.PROFILE,
      headerRowNumber: headerRowIndex + 1,
      fields: {
        status: cols.STATUS,
        cms: cols.CMS,
        company: cols.COMPANY,
        contact: cols.CONTACT,
        accountManager: cols.AM,
        note: cols.NOTE,
        websiteUrl: cols.WEBSITE_URL,
        clickupUrl: cols.CLICKUP_URL,
        reportUrl: cols.REPORT_URL,
        backupUrl: cols.BACKUP_URL,
        domainExpiry: cols.DOMAIN_EXPIRY,
        backupDate: cols.BACKUP_DATE,
      },
      extraColumns: (cols.EXTRAS || []).map(({ key, label, index, kind }) => ({ key, label, index, kind })),
      monthColumns: (cols.MONTHS || []).map((m) => ({ label: m.label, index: m.index })),
    },
    selectedMonth: {
      // The RAW header, not the normalized month name: this master tab holds
      // both "September" and "September 26" (a year apart), and every caller
      // that keys state or fetches a month must keep the two apart.
      // `displayName` is the human spelling for emails and comments.
      name: (headerRow[monthCol] || '').trim() || reportMonth.monthName,
      displayName: reportMonth.monthName,
      label:
        (availableMonthOptions.find((o) => o.name === (headerRow[monthCol] || '').trim()) || {}).label ||
        reportMonth.monthName,
      lower: reportMonth.monthLower,
      year: reportMonth.year,
      columnIndex: monthCol,
    },
    stats: {
      totalSites: sites.length,
      totalActive,
      totalInactive,
      totalReady,
      totalInProgress,
      totalNoContact,
      totalNoTab,
    },
    sites,
  };
}

/**
 * Get full overview data: can be for all accounts ('all') or a single account ('CW', 'RM').
 */
export async function getOverviewData(requestedMonth = null, accountKey = 'all') {
  const allConfigs = getAllAccountConfigs();
  const accountsMeta = allConfigs.map((a) => ({
    key: a.key,
    name: a.name,
    spreadsheetId: a.spreadsheetId,
    fromEmail: a.fromEmail,
    fromName: a.fromName,
  }));

  if (accountKey && accountKey !== 'all') {
    const acct = getAccountConfig(accountKey);
    const data = await getAccountOverviewData(acct, requestedMonth);
    return {
      ...data,
      currentAccount: acct.key,
      accounts: accountsMeta,
    };
  }

  // Aggregate across all accounts
  const accountResults = await Promise.all(
    allConfigs.map((acct) =>
      getAccountOverviewData(acct, requestedMonth).catch((err) => {
        console.error(`Error loading account ${acct.name}:`, err.message);
        return null;
      })
    )
  );

  const validResults = accountResults.filter(Boolean);
  if (validResults.length === 0) {
    throw new Error('Failed to load data for any workspace account.');
  }

  // Combine available months (ordered union)
  const availableMonths = [];
  for (const res of validResults) {
    for (const m of res.availableMonths) {
      if (!availableMonths.includes(m)) {
        availableMonths.push(m);
      }
    }
  }

  const availableMonthOptions = [];
  for (const res of validResults) {
    for (const opt of res.availableMonthOptions || []) {
      if (!availableMonthOptions.some((o) => o.name === opt.name)) {
        availableMonthOptions.push(opt);
      }
    }
  }
  for (const name of availableMonths) {
    if (!availableMonthOptions.some((o) => o.name === name)) {
      availableMonthOptions.push({ name, label: name });
    }
  }

  const selectedMonth = validResults[0].selectedMonth;
  const sites = [];
  const stats = {
    totalSites: 0,
    totalActive: 0,
    totalInactive: 0,
    totalReady: 0,
    totalInProgress: 0,
    totalNoContact: 0,
    totalNoTab: 0,
  };

  const accountBreakdowns = {};

  for (const res of validResults) {
    sites.push(...res.sites);
    stats.totalSites += res.stats.totalSites;
    stats.totalActive += res.stats.totalActive;
    stats.totalInactive += res.stats.totalInactive;
    stats.totalReady += res.stats.totalReady;
    stats.totalInProgress += res.stats.totalInProgress;
    stats.totalNoContact += res.stats.totalNoContact;
    stats.totalNoTab += res.stats.totalNoTab;
    accountBreakdowns[res.account] = res.stats;
  }

  return {
    currentAccount: 'all',
    accounts: accountsMeta,
    accountBreakdowns,
    availableMonths,
    availableMonthOptions,
    selectedMonth,
    stats,
    sites,
  };
}

/**
 * Generate preview email for a specific website within an account.
 */
export async function getSitePreview(websiteUrl, requestedMonth = null, accountKey = null) {
  let targetAcct = null;
  if (accountKey && accounts[accountKey.toUpperCase()]) {
    targetAcct = getAccountConfig(accountKey);
  } else {
    // Search across accounts for the websiteUrl
    const allConfigs = getAllAccountConfigs();
    for (const acct of allConfigs) {
      try {
        const rows = await getTabValues(acct.masterTabName, 'A1:ZZ2000', acct.spreadsheetId);
        const { headerRow } = findHeaderRow(rows);
        const cols = detectColumns(headerRow);
        if (
          rows.some(
            (r) => (r[cols.WEBSITE_URL] || '').trim().toLowerCase() === websiteUrl.trim().toLowerCase()
          )
        ) {
          targetAcct = acct;
          break;
        }
      } catch (_) {}
    }
    if (!targetAcct) {
      targetAcct = getAccountConfig('CW');
    }
  }

  const [tabTitles, masterRows] = await Promise.all([
    listTabTitles(targetAcct.spreadsheetId),
    getTabValues(targetAcct.masterTabName, 'A1:ZZ2000', targetAcct.spreadsheetId),
  ]);

  const { headerRow } = findHeaderRow(masterRows);
  const cols = detectColumns(headerRow);
  const reportMonth = resolveMonthColumn(headerRow, cols.FIRST_MONTH_COL, requestedMonth);
  if (!reportMonth) {
    throw new Error('Month column not found.');
  }

  const matchedTab = findMatchingTab(tabTitles, websiteUrl, targetAcct.masterTabName);
  let reportHtml = '<p><em>(No matching report tab found in spreadsheet for this site.)</em></p>';
  let hasAdditionalIssues = false;
  let hasPremiumPlugins = false;
  let conditionalNotes = [];
  let missingSectionRows = null;

  if (matchedTab) {
    const reportRows = await getTabValues(matchedTab, 'A1:Z300', targetAcct.spreadsheetId);
    const tableRes = rowsToHtmlTable(reportRows);
    reportHtml = tableRes.reportHtml;
    hasAdditionalIssues = tableRes.hasAdditionalIssues;
    hasPremiumPlugins = tableRes.hasPremiumPlugins;
    missingSectionRows = missingSectionInfo(tableRes.unsectionedRows);
    conditionalNotes = resolveConditionalNotes(
      reportRows,
      getConditionalNotes({ account: targetAcct.key, enabledOnly: true }),
    );
  }

  let contacts = [];
  let accountManager = '';
  let timeTrackUrl = '';
  for (const row of masterRows.slice(1)) {
    if ((row[cols.WEBSITE_URL] || '').trim().toLowerCase() === websiteUrl.trim().toLowerCase()) {
      contacts = parseContacts(row[cols.CONTACT]);
      accountManager = String(row[cols.AM] || '').trim();
      timeTrackUrl = String(row[cols.TIME_TRACK_URL] || '').trim();
      break;
    }
  }

  const { subject, html } = buildEmail({
    websiteUrl,
    reportMonth,
    reportHtml,
    hasAdditionalIssues,
    hasPremiumPlugins,
    conditionalNotes,
    accountKey: targetAcct.key,
  });

  return {
    websiteUrl,
    account: targetAcct.key,
    accountName: targetAcct.name,
    fromEmail: targetAcct.fromEmail,
    fromName: targetAcct.fromName,
    matchedTab: matchedTab || null,
    contacts,
    accountManager,
    timeTrackUrl,
    reportMonth: `${reportMonth.monthName} ${reportMonth.year}`,
    subject,
    html,
    hasAdditionalIssues,
    hasPremiumPlugins,
    // Operator-only: non-null when the tab has no section band and rows were
    // dropped from the email. Shown as a console notice, never sent.
    missingSectionRows,
    // Which conditions fired, and which cell each link came from. Surfaced so
    // the dashboard can show the operator why a paragraph appeared.
    conditionalNotes: conditionalNotes.map((n) => ({
      condition: n.condition,
      url: n.url,
      sourceCell: n.sourceCell,
    })),
  };
}

/**
 * Generate previews for all ready sites in one call.
 *
 * On the first run (cold cache) each site's report tab is fetched from
 * Google Sheets sequentially with a small pacing delay so we never burst
 * more than ~3 requests/second (well under the 60 req/min quota).
 * On subsequent runs within the cache TTL every read is served from
 * memory — no API calls are made and generation is near-instant.
 */
export async function generateAllPreviews(requestedMonth = null, accountKey = 'all') {
  const overview = await getOverviewData(requestedMonth, accountKey);
  const readySites = overview.sites.filter((s) => s.status === 'ready');
  const previews = [];
  const errors = [];
  const missingSectionSites = [];

  for (let i = 0; i < readySites.length; i++) {
    const site = readySites[i];
    try {
      const siteAcct = getAccountConfig(site.account);
      const reportRows = await getTabValues(site.matchedTab, 'A1:Z300', siteAcct.spreadsheetId);
      const { reportHtml, hasAdditionalIssues, hasPremiumPlugins, unsectionedRows } = rowsToHtmlTable(reportRows);
      const missingSectionRows = missingSectionInfo(unsectionedRows);
      const conditionalNotes = resolveConditionalNotes(
        reportRows,
        getConditionalNotes({ account: site.account, enabledOnly: true }),
      );
      const { subject, html } = buildEmail({
        websiteUrl: site.websiteUrl,
        reportMonth: {
          monthName: overview.selectedMonth.displayName || overview.selectedMonth.name,
          monthLower: overview.selectedMonth.lower,
          year: overview.selectedMonth.year,
        },
        reportHtml,
        hasAdditionalIssues,
        hasPremiumPlugins,
        conditionalNotes,
        accountKey: site.account,
      });

      previews.push({
        websiteUrl: site.websiteUrl,
        account: site.account,
        accountName: site.accountName,
        fromEmail: site.fromEmail,
        fromName: site.fromName,
        contacts: site.contacts,
        accountManager: site.accountManager || '',
        timeTrackUrl: site.timeTrackUrl || '',
        matchedTab: site.matchedTab,
        subject,
        html,
        hasAdditionalIssues,
        hasPremiumPlugins,
        missingSectionRows,
        conditionalNotes: conditionalNotes.map((n) => ({
          condition: n.condition,
          url: n.url,
          sourceCell: n.sourceCell,
        })),
      });

      if (missingSectionRows) {
        missingSectionSites.push({
          websiteUrl: site.websiteUrl,
          account: site.account,
          ...missingSectionRows,
        });
      }
    } catch (err) {
      errors.push({
        websiteUrl: site.websiteUrl,
        account: site.account,
        error: err.message,
      });
    }
  }

  return {
    selectedMonth: overview.selectedMonth,
    totalReady: readySites.length,
    generatedCount: previews.length,
    errorCount: errors.length,
    missingSectionCount: missingSectionSites.length,
    missingSectionSites,
    previews,
    errors,
  };
}


/**
 * Send an email for a single site (with optional recipient/subject/html override and accountKey).
 */
export async function sendSingleEmail({
  to,
  subject,
  html,
  dryRun = false,
  accountKey = 'CW',
  websiteUrl = null,
  timeTrackUrl = null,
  accountManager = null,
  monthName = null,
  syncClickUp = true,
}) {
  if (!to || to.length === 0) {
    throw new Error('Recipient email is required.');
  }
  if (!subject) {
    throw new Error('Email subject is required.');
  }
  if (!html) {
    throw new Error('Email HTML body is required.');
  }

  // --- Never send the same report twice -----------------------------------
  // Batch callers only pass to/subject/html, so the site and the month are
  // recovered from the subject line the preview itself generated:
  //   "Website Maintenance Report for nhghotels.com (October 2026)"
  // The claim happens BEFORE the SMTP call and is synchronous, so a double
  // click, two different send buttons, or two browser tabs can only win once.
  let reportSite = websiteUrl;
  if (!reportSite && subject) {
    const siteMatch = subject.match(/Website Maintenance Report for ([^\s(]+)/i);
    if (siteMatch) reportSite = siteMatch[1];
  }
  let reportMonth = monthName;
  if (!reportMonth && subject) {
    const monthMatch = subject.match(/\(([^)]+)\)\s*$/);
    if (monthMatch) reportMonth = monthMatch[1];
  }

  let emailClaim = { ok: true, key: null };
  if (!dryRun && reportSite && reportMonth) {
    emailClaim = claimReportSend({
      channel: 'email',
      account: accountKey,
      websiteUrl: reportSite,
      monthName: reportMonth,
    });
    if (!emailClaim.ok) {
      console.warn(
        `[send-guard] Refused duplicate email for ${reportSite} (${reportMonth}): ${emailClaim.reason}`
      );
      return {
        success: false,
        skipped: true,
        duplicate: true,
        reason: emailClaim.reason,
        websiteUrl: reportSite,
        month: reportMonth,
        account: accountKey,
        to: Array.isArray(to) ? to : [to],
        subject,
        clickup: null,
      };
    }
  }

  let result;
  try {
    result = await sendReportEmail({
      to: Array.isArray(to) ? to : [to],
      subject,
      html,
      dryRun,
      accountKey,
    });
  } catch (err) {
    // Delivery failed: hand the claim back so a genuine retry is still allowed.
    releaseReportSend(emailClaim.key);
    throw err;
  }

  confirmReportSend(emailClaim.key, {
    channel: 'email',
    account: accountKey,
    websiteUrl: reportSite,
    month: reportMonth,
    subject,
    to: Array.isArray(to) ? to.join(', ') : String(to),
  });

  // Optional ClickUp task completion and AM mention notification
  let clickupResult = null;
  if (syncClickUp) {
    try {
      let targetSiteUrl = websiteUrl;
      let targetTimeTrack = timeTrackUrl;
      let targetAm = accountManager;

      if (!targetSiteUrl && subject) {
        const match = subject.match(/Website Maintenance Report for ([^\s(]+)/i);
        if (match) targetSiteUrl = match[1];
      }

      if (targetSiteUrl && (!targetTimeTrack || !targetAm)) {
        const cleanTarget = targetSiteUrl.toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
        const site = (getSites ? getSites({}) : []).find((s) => {
          const sUrl = (s.url || '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
          return sUrl === cleanTarget || sUrl.includes(cleanTarget) || cleanTarget.includes(sUrl);
        });
        if (site) {
          targetTimeTrack = targetTimeTrack || site.clickupTimeTrackUrl || site.timeTrackUrl;
          targetAm = targetAm || site.accountManager;
        }
      }

      if (targetTimeTrack) {
        let detectedMonth = monthName;
        if (!detectedMonth && subject) {
          const mMatch = subject.match(/\(([^)]+)\)$/);
          if (mMatch) detectedMonth = mMatch[1];
        }

        // ClickUp posts get their own latch, so the legit "email first, then
        // finish ClickUp" flow still works while a repeated comment/close-out
        // for the same site+month is refused.
        const cuKeySite = targetSiteUrl || 'website';
        let cuClaim = { ok: true, key: null };
        if (!dryRun) {
          cuClaim = claimReportSend({
            channel: 'clickup',
            account: accountKey,
            websiteUrl: cuKeySite,
            monthName: detectedMonth,
          });
        }

        if (!cuClaim.ok) {
          console.warn(
            `[send-guard] Refused duplicate ClickUp post for ${cuKeySite} (${detectedMonth}): ${cuClaim.reason}`
          );
          clickupResult = { skipped: true, reason: cuClaim.reason };
        } else {
          try {
            clickupResult = await completeClickUpMaintenanceTask({
              timeTrackUrl: targetTimeTrack,
              websiteUrl: cuKeySite,
              accountManager: targetAm,
              monthName: detectedMonth,
              dryRun,
            });
            if (clickupResult && clickupResult.closed === false) {
              // Nothing was closed, so nothing was delivered: hand the latch
              // back rather than recording a close-up that never happened.
              releaseReportSend(cuClaim.key);
            } else {
              confirmReportSend(cuClaim.key, {
                channel: 'clickup',
                account: accountKey,
                websiteUrl: cuKeySite,
                month: detectedMonth,
              });
            }
          } catch (cuErr) {
            releaseReportSend(cuClaim.key);
            throw cuErr;
          }
        }
      }
    } catch (cuErr) {
      console.warn('[ClickUp] Auto-close task notice:', cuErr.message);
      clickupResult = { error: cuErr.message };
    }
  }

  return {
    success: true,
    to: Array.isArray(to) ? to : [to],
    subject,
    account: accountKey,
    // Reported back so callers can key the shared per-site board and logs even
    // when they only passed to/subject/html (the batch path did exactly that,
    // which is why a batch send showed no badge and no activity for anyone).
    websiteUrl: reportSite || websiteUrl || '',
    month: reportMonth || monthName || '',
    dryRun,
    result,
    clickup: clickupResult,
  };
}


