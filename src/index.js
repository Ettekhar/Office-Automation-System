import { config, getAllAccountConfigs, getAccountConfig, DONE_MARKER } from './config.js';
import { listTabTitles, getTabValues } from './sheets.js';
import {
  findHeaderRow,
  detectColumns,
  findMatchingTab,
  resolveMonthColumn,
  isActive,
  isMarkedDone,
  isValidWebsiteUrl,
  parseContacts,
  rowsToHtmlTable,
  resolveConditionalNotes,
  missingSectionInfo,
} from './reportUtils.js';
import { buildEmail, sendReportEmail } from './mailer.js';
import { getConditionalNotes } from './db.js';
import { completeClickUpMaintenanceTask } from './clickup.js';
import { claimReportSend, confirmReportSend, releaseReportSend } from './sendGuard.js';


const SEND = process.argv.includes('--send');

// Optional explicit month via CLI: --month=August or --month August
let requestedMonth = null;
const monthArgIndex = process.argv.findIndex((arg) => arg.startsWith('--month'));
if (monthArgIndex !== -1) {
  const arg = process.argv[monthArgIndex];
  if (arg.includes('=')) {
    requestedMonth = arg.split('=')[1];
  } else if (process.argv[monthArgIndex + 1] && !process.argv[monthArgIndex + 1].startsWith('--')) {
    requestedMonth = process.argv[monthArgIndex + 1];
  }
}

// Optional explicit account via CLI: --account=CW or --account=RM
let targetAccount = null;
const accountArgIndex = process.argv.findIndex((arg) => arg.startsWith('--account'));
if (accountArgIndex !== -1) {
  const arg = process.argv[accountArgIndex];
  if (arg.includes('=')) {
    targetAccount = arg.split('=')[1];
  } else if (process.argv[accountArgIndex + 1] && !process.argv[accountArgIndex + 1].startsWith('--')) {
    targetAccount = process.argv[accountArgIndex + 1];
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function processAccount(acct) {
  console.log(`\n========================================`);
  console.log(`Processing Workspace: ${acct.name} (${acct.key})`);
  console.log(`Spreadsheet ID: ${acct.spreadsheetId}`);
  console.log(`Sender: "${acct.fromName}" <${acct.fromEmail}>`);
  console.log(`========================================`);

  const [tabTitles, masterRows] = await Promise.all([
    listTabTitles(acct.spreadsheetId),
    getTabValues(acct.masterTabName, 'A1:ZZ2000', acct.spreadsheetId),
  ]);

  if (masterRows.length === 0) {
    console.error(`No rows found on tab "${acct.masterTabName}" for ${acct.name}.`);
    return { sent: 0, errors: 0, skipped: 0 };
  }

  const { headerRow, headerRowIndex } = findHeaderRow(masterRows);
  const cols = detectColumns(headerRow);
  const reportMonth = resolveMonthColumn(headerRow, cols.FIRST_MONTH_COL, requestedMonth);
  if (!reportMonth) {
    console.error(
      requestedMonth
        ? `Could not find column "${requestedMonth}" in ${acct.name}.`
        : `Could not find any month column in ${acct.name}.`
    );
    return { sent: 0, errors: 0, skipped: 0 };
  }

  const monthCol = reportMonth.columnIndex;
  console.log(`Target Month Column: "${reportMonth.monthName}"`);
  console.log(`Email Subject Tag: "(${reportMonth.monthLower}-${reportMonth.year})"\n`);

  const dataRows = masterRows.slice(headerRowIndex + 1);

  let sent = 0;
  let skippedInactive = 0;
  let skippedNotDone = 0;
  let skippedNoContact = 0;
  let skippedNoTab = 0;
  let errors = 0;
  const missingTables = [];

  for (const row of dataRows) {
    const status = row[cols.STATUS];
    const websiteUrl = (row[cols.WEBSITE_URL] || '').trim();
    const contactCell = row[cols.CONTACT];
    const monthCell = row[monthCol];

    if (!websiteUrl || !isValidWebsiteUrl(websiteUrl)) continue;

    if (!isActive(status)) {
      skippedInactive++;
      continue;
    }

    if (!isMarkedDone(monthCell, DONE_MARKER)) {
      skippedNotDone++;
      continue;
    }

    const contacts = parseContacts(contactCell);
    if (contacts.length === 0) {
      console.warn(`⚠ Skipping ${websiteUrl} — no valid contact email.`);
      skippedNoContact++;
      continue;
    }

    const matchedTab = findMatchingTab(tabTitles, websiteUrl, acct.masterTabName);
    if (!matchedTab) {
      console.warn(`⚠ Skipping ${websiteUrl} — no matching report tab found.`);
      skippedNoTab++;
      continue;
    }

    try {
      const reportRows = await getTabValues(matchedTab, 'A1:Z300', acct.spreadsheetId);
      const { reportHtml, hasAdditionalIssues, hasPremiumPlugins, unsectionedRows } = rowsToHtmlTable(reportRows);
      const conditionalNotes = resolveConditionalNotes(
        reportRows,
        getConditionalNotes({ account: acct.key, enabledOnly: true }),
      );
      const { subject, html } = buildEmail({
        websiteUrl,
        reportMonth,
        reportHtml,
        hasAdditionalIssues,
        hasPremiumPlugins,
        conditionalNotes,
        accountKey: acct.key,
      });

      if (config.maxEmailsPerRun > 0 && sent >= config.maxEmailsPerRun) {
        console.log(`Reached MAX_EMAILS_PER_RUN (${config.maxEmailsPerRun}) — stopping.`);
        break;
      }

      // Never deliver the same report twice, even across separate CLI runs.
      // A dry run is a preview and is never recorded.
      const emailClaim = SEND
        ? claimReportSend({
            channel: 'email',
            account: acct.key,
            websiteUrl,
            monthName: reportMonth ? `${reportMonth.monthName} ${reportMonth.year}` : null,
          })
        : { ok: true, key: null };

      if (!emailClaim.ok) {
        console.log(`   skip (already sent this month): ${websiteUrl} [${emailClaim.reason}]`);
        continue;
      }

      try {
        await sendReportEmail({
          to: contacts,
          subject,
          html,
          dryRun: !SEND,
          accountKey: acct.key,
        });
      } catch (sendErr) {
        releaseReportSend(emailClaim.key);
        throw sendErr;
      }

      confirmReportSend(emailClaim.key, {
        channel: 'email',
        account: acct.key,
        websiteUrl,
        month: reportMonth ? `${reportMonth.monthName} ${reportMonth.year}` : null,
        subject,
        to: contacts.join(', '),
      });
      console.log(`${SEND ? '✅ Sent' : '📝 Would send'} [${acct.key}]: ${websiteUrl} -> ${contacts.join(', ')} (tab: "${matchedTab}")`);

      // Operator-only: remember any report whose tab had no section band, so the
      // run ends with one list of emails that went out missing a table. This
      // never touches the email that was just built.
      const missing = missingSectionInfo(unsectionedRows);
      if (missing) {
        missingTables.push({ websiteUrl, account: acct.key, ...missing });
      }

      if (row[cols.TIME_TRACK_URL]) {
        try {
          await completeClickUpMaintenanceTask({
            timeTrackUrl: row[cols.TIME_TRACK_URL],
            websiteUrl,
            accountManager: row[cols.AM],
            monthName: reportMonth ? `${reportMonth.month} ${reportMonth.year}` : null,
            dryRun: !SEND,
          });
        } catch (cuErr) {
          console.warn(`[ClickUp] Notice for ${websiteUrl}:`, cuErr.message);
        }
      }

      sent++;

      await sleep(300);
    } catch (err) {
      console.error(`❌ Error processing ${websiteUrl}:`, err.message);
      errors++;
    }
  }

  console.log(`\n--- ${acct.name} Summary ---`);
  console.log(`${SEND ? 'Sent' : 'Would send'}: ${sent}`);
  console.log(`Skipped: ${skippedInactive + skippedNotDone + skippedNoContact + skippedNoTab}`);
  console.log(`Errors: ${errors}`);
  if (missingTables.length > 0) {
    console.warn(`⚠ Reports missing a section band: ${missingTables.length}`);
    for (const m of missingTables) {
      console.warn(`   - ${m.websiteUrl} — ${m.count} row(s) dropped (first: "${m.first}")`);
    }
  }

  return { sent, errors, missingTables };
}

async function main() {
  console.log(`\n========================================`);
  console.log(`Mode: ${SEND ? 'SEND (LIVE EMAILS WILL GO OUT)' : 'DRY RUN (preview mode)'}`);
  console.log(`========================================`);

  const accountsToProcess = targetAccount
    ? [getAccountConfig(targetAccount)]
    : getAllAccountConfigs();

  const allMissingTables = [];
  for (const acct of accountsToProcess) {
    const result = await processAccount(acct);
    if (result && Array.isArray(result.missingTables)) allMissingTables.push(...result.missingTables);
  }

  // The block to look for at the end of a run: every email that went out (or
  // would go out) without its table, because the tab had no section band.
  // Operator-only - nothing here is part of any email.
  if (allMissingTables.length > 0) {
    console.warn('\n========================================');
    console.warn(`⚠ ${allMissingTables.length} report(s) are MISSING THEIR TABLE (no section band on the tab):`);
    for (const m of allMissingTables) {
      console.warn(`   - [${m.account}] ${m.websiteUrl} (${m.count} row(s) dropped, first: "${m.first}")`);
    }
    console.warn('========================================');
  }

  if (!SEND) {
    console.log('\nThis was a dry run. Check `dry-run-previews/` folder to preview rendered emails.');
    console.log('Run with `npm run send` (or `node src/index.js --send`) to send live.');
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});

