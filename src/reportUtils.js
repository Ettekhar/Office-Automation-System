import { resolveColumns, detectHeaderRow } from './tabSchema.js';

/** Strip protocol, "www.", trailing slash, and any path/query so we get just the domain. */
export function normalizeUrl(url) {
  if (!url) return '';
  return url
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
}

/** Extract just the base domain from a URL (strips paths, query strings). */
function baseDomain(url) {
  if (!url) return '';
  const norm = normalizeUrl(url);
  // Take everything before the first / (path separator)
  return norm.split('/')[0].split('?')[0];
}

/**
 * Find the tab whose title best matches a given website URL.
 * Matching priority:
 *  1. Exact normalized match (full URL)
 *  2. Base-domain exact match (both sides stripped to domain only)
 *  3. One side is a clean prefix/suffix of the other (min 6 chars) — strict partial
 * Rejects loose substring matches that can cause preview cross-contamination.
 */
export function findMatchingTab(tabTitles, websiteUrl, masterTabName) {
  if (!isValidWebsiteUrl(websiteUrl)) return null;
  const target = normalizeUrl(websiteUrl);
  const targetDomain = baseDomain(websiteUrl);
  if (!target) return null;

  // Tier 1: full normalized equality
  for (const title of tabTitles) {
    if (title === masterTabName) continue;
    if (normalizeUrl(title) === target) return title;
  }

  // Tier 2: base domain equality (e.g. "morrisonhouse.com" vs "morrisonhouse.com/page")
  if (targetDomain.length >= 4) {
    for (const title of tabTitles) {
      if (title === masterTabName) continue;
      if (baseDomain(title) === targetDomain) return title;
    }
  }

  // Tier 3: strict partial — only if the SHORTER value is at least 6 chars
  // and is a genuine substring of the other (not a coincidental substring)
  for (const title of tabTitles) {
    if (title === masterTabName) continue;
    const normTitle = normalizeUrl(title);
    const normDomain = baseDomain(title);
    if (!normTitle || normTitle.length < 6) continue;
    // Ensure target domain includes tab's domain or vice-versa (domain-anchored)
    if (
      (targetDomain.length >= 6 && normDomain.length >= 6) &&
      (targetDomain.includes(normDomain) || normDomain.includes(targetDomain))
    ) {
      return title;
    }
  }

  return null;
}


/**
 * Find the actual table header row in the master sheet (skipping any top
 * banner/note rows).
 *
 * A header row is identified by how many maintenance fields it explains (see
 * tabSchema.js), so a sheet whose columns were renamed or reordered is still
 * understood. When no row scores well enough we fall back to the original
 * "does any of the first 10 rows mention Website URL / CMS" scan.
 */
export function findHeaderRow(rows) {
  if (!rows || rows.length === 0) return { headerRow: [], headerRowIndex: 0 };

  const detected = detectHeaderRow(rows, { profile: 'maintenance', maxScan: 10, minScore: 4 });
  if (detected.score >= 4) {
    return { headerRow: detected.headerRow, headerRowIndex: detected.headerRowIndex, profile: detected.profile };
  }

  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const row = rows[i] || [];
    const hasWebsite = row.some((c) =>
      String(c ?? "")
        .trim()
        .toLowerCase()
        .includes("website url"),
    );
    const hasCMS = row.some((c) =>
      String(c ?? "")
        .trim()
        .toLowerCase()
        .includes("cms"),
    );
    if (hasWebsite || hasCMS) {
      return { headerRow: row, headerRowIndex: i, profile: 'maintenance' };
    }
  }
  return { headerRow: rows[0] || [], headerRowIndex: 0, profile: 'maintenance' };
}


/**
 * Detect column indices dynamically based on header row text.
 * Adapts seamlessly between CW, RM, and any sheet with different column layouts.
 *
 * Delegates to the shared, profile-driven resolver in tabSchema.js: the header
 * row decides every index, so inserting a column in the middle of the sheet (a
 * new "Backup Date", a second contact column, anything) shifts every field
 * correctly instead of silently mis-mapping them.
 *
 * Any column the profile does not recognise is returned in `EXTRAS`
 * ({ key, label, index, kind }) and every month column in `MONTHS`, so the
 * dashboard, the DB import and the chatbot can carry new columns as data.
 *
 * Optional columns (NOTE, CLICKUP_URL, REPORT_URL, BACKUP_URL) stay -1 when the
 * sheet has no such column (the RM sheet has none of them) so they never
 * pollute the FIRST_MONTH_COL calculation.
 */
export function detectColumns(headerRow) {
  const cols = resolveColumns(headerRow, { profile: 'maintenance' });
  const at = (key, fallback) => {
    const idx = cols[key];
    return typeof idx === 'number' && idx >= 0 ? idx : fallback;
  };

  const out = {
    // `profile` is informational; STATUS…BACKUP_URL are the canonical indexes.
    PROFILE: cols.profile,
    STATUS: at('status', 0),        // column A by convention (Active/Deactive)
    CMS: at('cms', 1),
    COMPANY: at('company', 2),
    CONTACT: at('contact', 3),
    AM: at('accountManager', 4),
    NOTE: at('note', -1),
    WEBSITE_URL: at('websiteUrl', 6),
    CLICKUP_URL: at('clickupUrl', -1),
    TIME_TRACK_URL: at('clickupTimeTrackUrl', -1),
    REPORT_URL: at('reportUrl', -1),
    BACKUP_URL: at('backupUrl', -1),
    FIRST_MONTH_COL: -1, // resolved below
    // Everything else the sheet carries, kept as first-class data.
    EXTRAS: cols.extras,
    MONTHS: cols.months,
    DOMAIN_EXPIRY: at('domainExpiry', -1),
    BACKUP_DATE: at('backupDate', -1),
  };

  // PRIMARY: the first actual month-name header decides where months start.
  const firstMonth = (cols.months || [])[0];
  if (firstMonth && firstMonth.index > 0) {
    out.FIRST_MONTH_COL = firstMonth.index;
  } else {
    // FALLBACK: max of only the explicitly detected columns + 1
    const detectedOnly = [
      out.STATUS, out.CMS, out.COMPANY, out.CONTACT, out.AM, out.WEBSITE_URL,
      out.CLICKUP_URL >= 0 ? out.CLICKUP_URL : null,
      out.TIME_TRACK_URL >= 0 ? out.TIME_TRACK_URL : null,
      out.NOTE >= 0 ? out.NOTE : null,
      out.REPORT_URL >= 0 ? out.REPORT_URL : null,
      out.BACKUP_URL >= 0 ? out.BACKUP_URL : null,
    ].filter((idx) => idx !== null && idx !== undefined && idx >= 0);
    const maxDetected = detectedOnly.length > 0 ? Math.max(...detectedOnly) : 9;
    out.FIRST_MONTH_COL = maxDetected + 1;
  }

  return out;
}

/**
 * Check whether a raw cell value looks like a real website URL / domain.
 * Filters out garbage like "Note:https://...", empty strings, ClickUp-only rows, etc.
 */
export function isValidWebsiteUrl(raw) {
  if (!raw) return false;
  const url = String(raw).trim();
  if (!url) return false;
  // Reject note-prefixed values (common bad data pattern in CW sheet)
  if (/^note[:\s]/i.test(url)) return false;
  // Reject values that are just numbers or very short
  if (url.length < 4) return false;
  // Must contain a dot (domain) or start with http
  return url.includes('.') || url.startsWith('http');
}


/**
 * Find the latest (rightmost) month column from the master sheet header row,
 * or find a specific requested month if provided.
 */
/**
 * Month name normalizer.
 *
 * Accepts any raw sheet column header and extracts:
 *   - A proper-cased full month name  ("September")
 *   - A lowercase version             ("september")
 *   - A 4-digit year if present       (2026), else current year
 *
 * Handles every format seen in practice:
 *   "september-26"  "September 26"  "sept-2026"  "sep 26"
 *   "September2026" "september_26"  "SEPT-26"    "September-26-2026"
 *   "2026-09"       "09-2026"       "sep"        "September"
 *
 * Returns { monthName, monthLower, year } or null if no month detected.
 */
export function normalizeMonthName(raw) {
  if (!raw) return null;
  const str = String(raw).trim();

  const MONTHS = [
    ['january',   'jan'],
    ['february',  'feb'],
    ['march',     'mar'],
    ['april',     'apr'],
    ['may',       'may'],
    ['june',      'jun'],
    ['july',      'jul'],
    ['august',    'aug'],
    ['september', 'sep', 'sept'],
    ['october',   'oct'],
    ['november',  'nov'],
    ['december',  'dec'],
  ];

  const lower = str.toLowerCase();

  // 1. Try to extract a 4-digit year from anywhere in the string
  const yearMatch = str.match(/\b(20\d{2})\b/);
  let year = yearMatch ? parseInt(yearMatch[1], 10) : new Date().getFullYear();

  // 2-digit year suffix handling: "september-26" → could be year 2026 or day 26
  // We treat a 2-digit number ≥ 24 as a year suffix (2024+) and < 24 as a day/irrelevant
  if (!yearMatch) {
    const twoDigit = str.match(/[-_\s\/](\d{2})$/);
    if (twoDigit) {
      const n = parseInt(twoDigit[1], 10);
      if (n >= 24) year = 2000 + n;
      // if n < 24 it's ambiguous — leave year as current year
    }
  }

  // 3. Find the month name in the string
  for (const [full, ...abbrevs] of MONTHS) {
    const allVariants = [full, ...abbrevs];
    if (allVariants.some((v) => {
      // match the variant as a whole word or at start/end of the string
      const re = new RegExp(`(?:^|[^a-z])${v}(?:[^a-z]|$)`);
      return re.test(lower);
    })) {
      const monthName = full.charAt(0).toUpperCase() + full.slice(1); // "September"
      return {
        monthName,
        monthLower: full,
        year,
      };
    }
  }

  // 4. Numeric month fallback: "2026-09" or "09-2026"
  const numericMonth = str.match(/\b(0?[1-9]|1[0-2])\b/);
  if (numericMonth) {
    const idx = parseInt(numericMonth[1], 10) - 1;
    const full = MONTHS[idx][0];
    const monthName = full.charAt(0).toUpperCase() + full.slice(1);
    return { monthName, monthLower: full, year };
  }

  return null;
}

export function resolveMonthColumn(
  headerRow,
  firstMonthCol = 10,
  targetMonthName = null,
) {
  if (!headerRow || headerRow.length === 0) return null;

  if (targetMonthName) {
    // Search from right-to-left to pick the latest instance of this month name
    for (let i = headerRow.length - 1; i >= firstMonthCol; i--) {
      const colName = (headerRow[i] || "").trim();
      if (colName.toLowerCase() === targetMonthName.trim().toLowerCase()) {
        const normalized = normalizeMonthName(colName);
        return {
          columnIndex: i,
          monthName: normalized?.monthName || colName,
          monthLower: normalized?.monthLower || colName.toLowerCase(),
          year: normalized?.year || new Date().getFullYear(),
        };
      }
    }

    // Fallback: callers pass the normalized month ("October") while some sheets
    // label the column with a year suffix ("October 26"). Match on the
    // normalized month name so that column still resolves. Exact matches above
    // keep taking precedence, so nothing else changes.
    const wantLower =
      normalizeMonthName(targetMonthName)?.monthLower ||
      targetMonthName.trim().toLowerCase();
    for (let i = headerRow.length - 1; i >= firstMonthCol; i--) {
      const colName = (headerRow[i] || "").trim();
      if (!colName) continue;
      const normalized = normalizeMonthName(colName);
      if (normalized && normalized.monthLower === wantLower) {
        return {
          columnIndex: i,
          monthName: normalized.monthName,
          monthLower: normalized.monthLower,
          year: normalized.year,
        };
      }
    }

    return null;
  }

  // Find the rightmost non-empty column in the header row starting from firstMonthCol
  for (let i = headerRow.length - 1; i >= firstMonthCol; i--) {
    const colName = (headerRow[i] || "").trim();
    if (colName) {
      const normalized = normalizeMonthName(colName);
      return {
        columnIndex: i,
        monthName: normalized?.monthName || colName,
        monthLower: normalized?.monthLower || colName.toLowerCase(),
        year: normalized?.year || new Date().getFullYear(),
      };
    }
  }

  return null;
}


// --- Month column labels ("September 26") ---------------------------------

const MONTH_LABEL_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const MONTH_LABEL_ABBRS = MONTH_LABEL_NAMES.map((m) => m.slice(0, 3).toLowerCase());

/**
 * Month index (0-11) for a word that may be a full name, an abbreviation or a
 * plain misspelling the sheets actually contain ("Augus", "octobor").
 */
function monthIndexFromWord(word) {
  const s = String(word || '').trim().toLowerCase();
  if (!s) return -1;
  const full = MONTH_LABEL_NAMES.findIndex((m) => m.toLowerCase() === s);
  if (full !== -1) return full;
  if (s.length < 3) return -1;
  const idx = MONTH_LABEL_ABBRS.indexOf(s.slice(0, 3));
  if (idx === -1) return -1;
  // Reject a longer word that only starts like a month's abbreviation, so a
  // header such as "Marketing" is never read as March.
  if (s.length > 3) {
    const keep = Math.min(s.length, 4);
    if (MONTH_LABEL_NAMES[idx].slice(0, keep).toLowerCase() !== s.slice(0, keep)) return -1;
  }
  return idx;
}

/** Year of the month column that follows `prev` in the same master tab. */
function nextMonthYear(prev, monthIndex) {
  if (!prev) return null;
  if (monthIndex === prev.monthIndex) return prev.year;
  if (monthIndex === prev.monthIndex + 1) return prev.year;
  if (prev.monthIndex === 11 && monthIndex === 0) return prev.year + 1;
  return monthIndex > prev.monthIndex ? prev.year : prev.year + 1;
}

/**
 * Display options for one master tab's month columns, in sheet order.
 *
 * A month column is appended every month, so its position is chronological and
 * carries the year even when the header does not spell one out ("September",
 * "Jun", "August"). The trailing number in a header is ambiguous — "February24"
 * is a year, "August 12" is the day that column was added — so a 2-digit number
 * is only read as a year when it agrees with the year the sequence implies.
 *
 * Returns [{ name, label }]: `name` is the raw header (the key used everywhere
 * else) and `label` is the human name, e.g. "September 26".
 */
export function buildMonthOptions(headerRow = [], firstMonthCol = 0, options = {}) {
  const currentYear = Number(options.currentYear) || new Date().getFullYear();
  const out = [];
  let prev = null;

  for (let i = Math.max(0, firstMonthCol | 0); i < headerRow.length; i++) {
    const raw = String(headerRow[i] || '').trim();
    if (!raw) continue;

    const match = raw.match(/^([A-Za-z]+)\.?\s*-?\s*(\d{1,4})?$/);
    if (!match) continue;
    const monthIndex = monthIndexFromWord(match[1]);
    if (monthIndex === -1) continue;

    const digits = match[2] || '';
    const inferred = nextMonthYear(prev, monthIndex);
    let year;

    if (digits.length === 4) {
      year = Number(digits);
    } else if (digits.length === 2) {
      const asYear = 2000 + Number(digits);
      // Trust the number only when it fits the month sequence; otherwise it is
      // a day ("July 16" sits between June 24 and August 12).
      year = inferred == null || Math.abs(asYear - inferred) <= 1 ? asYear : inferred;
    } else {
      year = inferred == null ? currentYear : inferred;
    }

    prev = { monthIndex, year };
    out.push({
      name: raw,
      label: `${MONTH_LABEL_NAMES[monthIndex]} ${String(year % 100).padStart(2, '0')}`,
    });
  }

  return out;
}

export function isActive(statusCell) {
  return String(statusCell ?? "")
    .trim()
    .toLowerCase()
    .startsWith("active");
}

export function isMarkedDone(cell, doneMarker = "updated & backup") {
  const text = String(cell ?? "")
    .trim()
    .toLowerCase();
  if (!text) return false;
  return (
    text.includes("updated & backup") ||
    text.includes("update & backup") ||
    text.includes("updated and backup") ||
    text.includes("update and backup") ||
    (doneMarker && text.includes(doneMarker.toLowerCase()))
  );
}

export function parseContacts(contactCell) {
  if (!contactCell) return [];
  return contactCell
    .split(/[,;]/)
    .map((e) => e.trim())
    .filter((e) => /\S+@\S+\.\S+/.test(e));
}

const FONT = "font-family:Arial, Helvetica, sans-serif;";
const WRAP = "overflow-wrap:break-word;word-break:break-word;";
const TABLE_MAX_WIDTH = "650px";

const bandStyle = `padding:8px 12px;border:1px solid #e0a800;background:#f7b900;color:#1a1a1a;font-weight:bold;font-size:14px;${WRAP}${FONT}`;
const subHeaderStyle = `padding:8px 12px;border:1px solid #ddd;background:#fbe8ab;color:#1a1a1a;font-weight:bold;font-size:14px;vertical-align:middle;${WRAP}${FONT}`;
const cellStyle = `padding:8px 12px;border:1px solid #ddd;font-size:14px;vertical-align:middle;color:#222;background:#ffffff;${WRAP}${FONT}`;
const firstColStyle = cellStyle + "font-weight:600;";

export function getSectionHeaderType(row) {
  if (!row || row.length === 0) return null;
  const filled = row.filter((c) => String(c ?? "").trim() !== "");
  if (filled.length !== 1) return null;
  const firstText = String(row[0] ?? "")
    .trim()
    .toLowerCase();
  if (!firstText) return null;

  if (
    firstText.startsWith("plugin update") ||
    firstText.startsWith("plugins update")
  ) {
    return "plugin_updated";
  }
  if (firstText === "other") {
    return "other";
  }
  if (firstText.startsWith("deactivat")) {
    return "deactivated";
  }
  if (firstText.startsWith("premium plugin")) {
    return "premium_plugin";
  }
  if (firstText.startsWith("additional issue")) {
    return "additional_issue";
  }
  return null;
}

export function isIssueSubHeader(row) {
  if (!row || row.length === 0) return false;
  const lowerCells = row.map((c) =>
    String(c ?? "")
      .trim()
      .toLowerCase(),
  );
  return lowerCells.includes("title") || lowerCells.includes("note");
}

/**
 * Only http(s) links are ever put into an href. The value comes from a cell a
 * human typed into a spreadsheet, so it is untrusted input as far as the email
 * client is concerned — a `javascript:` URL here would be a stored-injection
 * vector into every recipient's mail client.
 */
export function safeExternalUrl(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  return parsed.toString();
}

/**
 * Find which registered conditions a report tab actually mentions.
 *
 * The operator writes ONE cell, shaped "<condition>:<link>", e.g.
 *
 *     a11y:https://docs.google.com/document/d/…#heading=h.xxxxx
 *
 * and the paired message is added to that site's email before "Best Regards,".
 * The whole grid is scanned, not just the parsed sections: a note written under
 * "Additional Issue Fixed" but separated by a blank row is orphaned by
 * parseReportSections' two-blank-row rule and would otherwise never be seen.
 *
 * Matching is deliberately narrow, because over-eager detection is how this
 * project ended up with 44 false alarms in one pass. A cell matches only when it
 * is, in full, either "<condition>:<link>" or the bare "<condition>". So a
 * registered condition of "Update" cannot fire on the ordinary
 * "Update | Theme | To Version" row, and "a11y review done" is prose, not a
 * trigger.
 *
 * @param {Array<Array<string>>} rawRows the report grid as fetched (A:D).
 * @param {Array<{condition:string,message:string,enabled?:boolean}>} notes
 * @returns {Array<{condition:string, message:string, url:string, sourceRow:number, sourceCell:string}>}
 */
export function resolveConditionalNotes(rawRows, notes) {
  // `enabled` is checked here as well as by the caller's enabledOnly filter, so
  // switching a condition off cannot be defeated by a caller that forgot it.
  const registry = (Array.isArray(notes) ? notes : []).filter(
    (n) => n
      && n.enabled !== false
      && String(n.condition ?? "").trim()
      && String(n.message ?? "").trim(),
  );
  if (!registry.length) return [];

  // Longest condition first so a more specific key is not shadowed by a shorter
  // one that happens to share its prefix. Ties keep registry order (stable sort),
  // so two equal-length keys still render in the order they were registered.
  const byKey = registry
    .map((n, i) => ({
      note: n,
      key: normaliseConditionKey(n.condition),
      i,
    }))
    .sort((a, b) => (b.key.length - a.key.length) || (a.i - b.i));

  const found = new Map();

  for (let r = 0; r < (rawRows || []).length; r++) {
    const row = rawRows[r] || [];
    // A bare "<key>" carries no colon to narrow it, and single words collide with
    // real sheet content: "Update" is the first cell of an ordinary Other-section
    // row, and a plugin may genuinely be named "a11y". A bare mention is
    // therefore only trusted when the cell stands alone in its row — which is
    // what writing a note in a single cell actually looks like.
    const filledInRow = row.reduce(
      (n, c) => (String(c ?? "").trim() ? n + 1 : n),
      0,
    );

    for (let c = 0; c < row.length; c++) {
      const cell = String(row[c] ?? "").trim();
      if (!cell) continue;

      for (const { note, key } of byKey) {
        if (found.has(key)) continue; // first mention wins, scanning order
        // Two accepted shapes, both anchored at the start of the cell:
        //   "<key>:<url>"  → link present
        //   "<key>"        → condition present, no link (still renders)
        // Anything else — "a11y review done", "we fixed a11y:…" — must NOT match,
        // which is what keeps a registered condition from firing on prose.
        const m = cell.match(new RegExp(`^${escapeRegExp(key)}(?:\\s*:\\s*(.*))?$`, "i"));
        if (!m) continue;
        if (m[1] === undefined && filledInRow > 1) continue; // bare, but not alone
        found.set(key, {
          condition: key,
          message: String(note.message).trim(),
          // No URL after the colon is legitimate: the message still renders, the
          // link is just left off rather than promised and left dead.
          url: m[1] === undefined ? "" : safeExternalUrl(m[1]),
          sourceRow: r + 1,
          sourceCell: String.fromCharCode(65 + c) + String(r + 1),
        });
      }
    }
  }

  // Output in REGISTRY order, not scan order, so the same set of conditions
  // always reads the same way in the email regardless of key length.
  return byKey
    .filter(({ key }) => found.has(key))
    .sort((a, b) => a.i - b.i)
    .map(({ key }) => found.get(key));
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * How a condition keyword is reduced to the key that gets matched.
 *
 * This deliberately repeats normaliseNoteCondition() in db.js rather than
 * importing it: db.js owns the collection, and reportUtils is the pure layer
 * that everything imports. In the real pipeline notes always arrive from
 * getConditionalNotes(), which has already normalised them, so this is
 * belt-and-braces for a caller that hands the resolver a raw registry entry —
 * without it, "  G112:  " would normalise to "g112:" here and silently match
 * nothing. The two must agree, and the suite asserts that they do.
 */
function normaliseConditionKey(condition) {
  return String(condition ?? '').trim().replace(/\s*:+\s*$/, '').toLowerCase();
}

export function parseReportSections(rawRows) {
  const sections = [];
  let currentSec = null;
  let consecutiveEmpty = 0;

  for (const row of rawRows) {
    const isEmpty = !row || !row.some((c) => String(c ?? "").trim() !== "");
    if (isEmpty) {
      consecutiveEmpty++;
      continue;
    }

    const secType = getSectionHeaderType(row);
    if (secType) {
      currentSec = { type: secType, headerText: row[0], rows: [] };
      sections.push(currentSec);
      consecutiveEmpty = 0;
      continue;
    }

    if (currentSec) {
      if (currentSec.type === "additional_issue") {
        if (isIssueSubHeader(row)) {
          consecutiveEmpty = 0;
          continue;
        }
        // Only accept data rows directly under subheader; stop on consecutive blank rows
        if (consecutiveEmpty < 2) {
          currentSec.rows.push(row);
        }
      } else {
        if (consecutiveEmpty < 2) {
          currentSec.rows.push(row);
        }
      }
      consecutiveEmpty = 0;
    }
  }

  return sections;
}

/**
 * Leading rows that parseReportSections() is about to drop silently.
 *
 * parseReportSections() keeps every non-empty row in the section it is currently
 * inside, and it only enters a section when it sees a band (getSectionHeaderType).
 * A row that arrives BEFORE the first band therefore has nowhere to go and is
 * discarded. Normally the first row is the band, so nothing is lost.
 *
 * It is lost when the band text is gone. On 2026-10-09 woodcliffhotelspa.com had
 * A1 = " " (one space) instead of "Plugin Updated": the ten plugin rows below it
 * were dropped, the email still looked complete, and nothing reported it. This
 * function is the detector for that - it returns the rows that would vanish.
 *
 * Read-only, and deliberately never throws: a broken warning must not be able to
 * fail a send. Returns [] when the grid is empty or starts with a band.
 *
 * Reads the table's own columns (REPORT_BODY_COLS), so it reports what the email
 * a caller is about to build will actually lose - feeding it the raw A1:Z grid
 * must not make the band look missing here when rowsToHtmlTable would find it.
 */
export function findUnsectionedRows(rawRows) {
  try {
    const out = [];
    for (const row of rawRows || []) {
      if (!Array.isArray(row)) continue;
      const body = row.slice(0, REPORT_BODY_COLS);
      if (!body.some((c) => String(c ?? "").trim() !== "")) continue;
      if (getSectionHeaderType(body)) break; // first band: every later row has a home
      out.push(body);
    }
    return out;
  } catch {
    return [];
  }
}

/** The first bit of text an operator can search for in the sheet (name, else col A). */
export function describeRow(row) {
  const text = String(row?.[1] ?? "").trim() || String(row?.[0] ?? "").trim();
  return text.slice(0, 60);
}

/**
 * Reduce the rows findUnsectionedRows() returned to a small, serialisable shape
 * for operator surfaces (the end-of-run CLI summary and the dashboard notice):
 * how many rows were dropped, and the text of the first one so an operator can
 * find it in the sheet. Returns null when nothing was dropped.
 *
 * Operator-only and purely informational - this value is never used to build an
 * email, and it is never sent to a client. Never throws.
 */
export function missingSectionInfo(unsectionedRows) {
  if (!Array.isArray(unsectionedRows) || unsectionedRows.length === 0) return null;
  return { count: unsectionedRows.length, first: describeRow(unsectionedRows[0]) };
}

/**
 * The report table's own columns (A:D).
 *
 * The grid is fetched as A1:Z300 so resolveConditionalNotes() can see notes
 * written into E..Z, but nothing right of D is ever table content. Those
 * columns hold an unrelated scaffold that shares row 1 with the section band —
 *
 *     A1 "Plugin Updated"   F1 "Domain Expire Date"  G1 "GA4 Check"
 *                           H1 "GTM Check"  I1 "GSC Check"  J1 "Speed Test"
 *
 * — or a conditional note such as "a11y:<link>". Handing them to
 * getSectionHeaderType() pushes its "exactly one filled cell" test past 1, the
 * header reads as null, and parseReportSections() then discards every row of
 * that section because currentSec is still null. The grid is therefore narrowed
 * back to A:D here, which is the contract parseReportSections documents.
 */
const REPORT_BODY_COLS = 4;

/**
 * Turn a per-site report tab's raw grid into an HTML table.
 * - Rows are narrowed to A:D first (REPORT_BODY_COLS); a fetch wider than that
 *   must not change what is rendered.
 * - Only sections with rows are rendered (empty bands like empty "Deactivated" or "Premium Plugin" are omitted).
 * - Additional Issue Fixed is rendered only if it contains active issue rows.
 * - Returns { reportHtml, hasAdditionalIssues, hasPremiumPlugins, unsectionedRows }.
 *   unsectionedRows is advisory only - it names the rows that were dropped for
 *   want of a section band, so a caller can warn (it never affects reportHtml).
 */
export function rowsToHtmlTable(rawRows) {
  // Detection and parsing must see the SAME grid, or the warning could disagree
  // with what actually rendered. Narrow once, use for both.
  const bodyRows = (rawRows || []).map((row) => (row || []).slice(0, REPORT_BODY_COLS));

  // Rows above the first band are dropped by parseReportSections(). Say so once
  // per render, before the result scrolls past, and never let it throw: the
  // warning is worth strictly less than the email it is describing.
  const unsectionedRows = findUnsectionedRows(bodyRows);
  if (unsectionedRows.length > 0) {
    try {
      console.warn(
        `⚠ [report] ${unsectionedRows.length} row(s) sit above the first section band and will NOT appear in the email ` +
        `— is a band row blank on this tab? (e.g. "Plugin Updated" in A1; first dropped: "${describeRow(unsectionedRows[0])}")`,
      );
    } catch { /* a warning must never break a render */ }
  }

  const sections = parseReportSections(bodyRows);

  const mainSections = sections.filter(
    (s) => s.type !== "additional_issue" && s.rows.length > 0,
  );
  const issueSection = sections.find((s) => s.type === "additional_issue");
  const premiumSection = sections.find((s) => s.type === "premium_plugin");

  const hasAdditionalIssues = Boolean(
    issueSection && issueSection.rows.length > 0,
  );
  const hasPremiumPlugins = Boolean(
    premiumSection && premiumSection.rows.length > 0,
  );

  let maxCols = 4;
  for (const sec of mainSections) {
    for (const r of sec.rows) {
      if (r.length > maxCols) maxCols = r.length;
    }
  }
  const pad = (row) => Array.from({ length: maxCols }, (_, i) => row[i] ?? "");

  const mainTable = renderMainSectionsTable(mainSections, maxCols, pad);
  const issueTable = hasAdditionalIssues
    ? renderIssueSectionTable(issueSection, pad)
    : "";

  const reportHtml =
    mainSections.length === 0 && !hasAdditionalIssues
      ? "<p><em>(No report content found on this tab.)</em></p>"
      : `${mainTable}${issueTable}`;

  return { reportHtml, hasAdditionalIssues, hasPremiumPlugins, unsectionedRows };
}

function renderMainSectionsTable(sections, numCols, pad) {
  if (sections.length === 0) return "";

  const colgroup =
    numCols === 4
      ? '<colgroup><col style="width:16%"><col style="width:48%"><col style="width:20%"><col style="width:16%"></colgroup>'
      : "";

  const renderedRows = [];

  for (const sec of sections) {
    // Render section band header
    renderedRows.push(
      `<tr><td colspan="${numCols}" style="${bandStyle}">${escapeHtml(sec.headerText)}</td></tr>`,
    );

    // Render data rows in this section
    for (const rawRow of sec.rows) {
      const row = pad(rawRow);
      let lastFilled = -1;
      for (let i = row.length - 1; i >= 0; i--) {
        if (String(row[i] ?? "").trim() !== "") {
          lastFilled = i;
          break;
        }
      }
      const trailingEmpty = numCols - 1 - lastFilled;

      const cells = row
        .slice(0, lastFilled + 1)
        .map((cell, i) => {
          const style = i === 0 ? firstColStyle : cellStyle;
          const isLast = i === lastFilled && trailingEmpty > 0;
          const colspanAttr = isLast ? ` colspan="${trailingEmpty + 1}"` : "";
          return `<td style="${style}"${colspanAttr}>${escapeHtml(cell)}</td>`;
        })
        .join("");

      renderedRows.push(`<tr>${cells}</tr>`);
    }
  }

  return `<table style="border-collapse:collapse;width:100%;max-width:${TABLE_MAX_WIDTH};margin:12px 0;table-layout:fixed;">${colgroup}${renderedRows.join("\n")}</table>`;
}

function renderIssueSectionTable(issueSection, pad) {
  const colgroup =
    '<colgroup><col style="width:28%"><col style="width:72%"></colgroup>';

  const issueLabelStyle =
    cellStyle.replace("vertical-align:middle;", "vertical-align:top;") +
    "font-weight:600;";
  const issueNoteStyle = cellStyle.replace(
    "vertical-align:middle;",
    "vertical-align:top;",
  );

  const headerBand = `<tr><td colspan="2" style="${bandStyle}">${escapeHtml(issueSection.headerText)}</td></tr>`;
  const subHeader = `<tr><td style="${subHeaderStyle}vertical-align:top;">Title</td><td style="${subHeaderStyle}vertical-align:top;">Note</td></tr>`;

  const rows = issueSection.rows
    .map((rawRow) => {
      const row = pad(rawRow);
      const filled = row
        .map((c, i) => ({ i, v: String(c ?? "").trim() }))
        .filter((c) => c.v !== "");
      const label = filled[0] ? filled[0].v : "";
      const note = filled[1] ? filled[1].v : "";

      return `<tr><td style="${issueLabelStyle}">${escapeHtml(label)}</td><td style="${issueNoteStyle}">${escapeHtml(note)}</td></tr>`;
    })
    .join("\n");

  return `<table style="border-collapse:collapse;width:100%;max-width:${TABLE_MAX_WIDTH};margin:0;table-layout:fixed;">${colgroup}${headerBand}\n${subHeader}\n${rows}</table>`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
