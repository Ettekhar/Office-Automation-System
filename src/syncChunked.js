/**
 * syncChunked.js — the same full sync as syncFromSheets.syncAll(), split into
 * BOUNDED phases so it can run on a Cloudflare Worker.
 *
 * WHY
 * ---
 * A Worker invocation may only make ~50 subrequests (the KV warm alone spends
 * ~24 on a cold isolate). syncAll() imports all six spreadsheets in one shot —
 * ~21 sheet reads plus ~67 KV writes — so on a Worker it dies a few percent in
 * and the browser waits on a stream that never finishes. The Worker therefore
 * refuses /api/master/sync outright.
 *
 * WHAT THIS DOES
 * --------------
 * The caller drives the job. Each POST /api/master/sync/chunk call runs exactly
 * ONE phase, returns the accumulated job state as JSON, and the caller sends
 * that state back for the next phase. Nothing about the job lives on the
 * server between calls, so there is no KV eventual-consistency window and no
 * lock to leak: if the browser closes, the job is simply dropped.
 *
 *   seed     0 sheet reads
 *   sites    3 sheet reads   (CW + RM master tabs, RM per-site tab meta)
 *   domains  1 sheet read
 *   daily    8 sheet reads   (one per teammate tab)
 *   tasks    1 sheet read
 *   props    1 sheet read
 *   dev      7 sheet reads   (dev tracker tabs)
 *   finalize writes every collection + conflicts + audit + meta
 *
 * Worst phase = 8 sheet reads + warm ≈ 33 subrequests, comfortably inside 50.
 * The real work is NOT reimplemented here: every phase calls the exact same
 * import function syncAll() calls. Only the scheduling is new.
 *
 * DRY RUN
 * -------
 * Pass dryRun:true and finalize computes the diff and writes nothing. During
 * every phase the context is created with dryRun:true so the import functions
 * never touch the DB; conflicts are collected in the state instead.
 */

import {
  makeCtx, seedUsers, importSites, mergeDomains, importDailyReview,
  importTasks, importProperties, importDevProjects, diffCollection,
} from './syncFromSheets.js';
import {
  dbRead, dbWrite, setUsers, setSites, setDailyReview, setTasks,
  setProperties, setDevProjects, setMeta, getUsers, uuid,
} from './db.js';
import { runDataQualityChecks, formatDataQualityReport } from './dataQuality.js';

// Mirrors db.js SYNC_CONFLICT_MAX so a chunked sync bounds the collection the
// same way recordSyncConflict() does.
const SYNC_CONFLICT_MAX = 5000;

const PHASE_STEP = {
  seed:      { step: 'Seeding users…',                    pct: 2  },
  sites:     { step: 'Importing sites from CW + RM…',      pct: 20 },
  domains:   { step: 'Merging domain expiry…',             pct: 22 },
  daily:     { step: 'Importing daily review…',            pct: 50 },
  tasks:     { step: 'Importing tasks…',                   pct: 60 },
  properties:{ step: 'Importing properties…',              pct: 72 },
  dev:       { step: 'Importing dev projects…',            pct: 90 },
  finalize:  { step: 'Saving to local database…',          pct: 95 },
};

export function createSyncState({ dryRun = false } = {}) {
  return {
    v: 1,
    dryRun: !!dryRun,
    phase: 'seed',
    startedAt: Date.now(),
    userMap: {},
    sites: [],
    drRows: [],
    tasks: [],
    props: [],
    devProjects: [],
    conflicts: [],
    dataQuality: null,
  };
}

function isValidState(s) {
  return s && typeof s === 'object' && s.v === 1 && typeof s.phase === 'string';
}

/** Move conflicts discovered by this phase into the caller-owned state. */
function flushConflicts(ctx, state) {
  if (ctx.conflicts && ctx.conflicts.length) {
    state.conflicts.push(...ctx.conflicts);
    ctx.conflicts.length = 0;
  }
}

function countsOf(s) {
  return {
    users: Object.keys(s.userMap || {}).length,
    sites: (s.sites || []).length,
    dailyReviewRows: (s.drRows || []).length,
    tasks: (s.tasks || []).length,
    properties: (s.props || []).length,
    devProjects: (s.devProjects || []).length,
  };
}

/**
 * Persist every conflict collected during the compute phases in ONE KV write,
 * and append the first-sighting audit entries in ONE more. recordSyncConflict()
 * would do one write per conflict (30 conflicts = 30 subrequests) which is fine
 * on a laptop and fatal in a Worker's finalize phase.
 */
function persistConflicts(entries) {
  if (!entries || !entries.length) return 0;
  const list = Array.isArray(dbRead('sync-conflicts')) ? dbRead('sync-conflicts').slice() : [];
  const byKey = new Map(list.map(c => [c.key, c]));
  const auditNew = [];

  for (const e of entries) {
    if (!e || !e.entityId) continue;
    const key = `${e.entity}::${e.entityId}::${e.field}`;
    const prev = byKey.get(key);
    const item = {
      id: prev ? prev.id : uuid(),
      key,
      at: new Date().toISOString(),
      entity: String(e.entity || 'unknown').slice(0, 60),
      entityId: String(e.entityId || '').slice(0, 200),
      label: String(e.label || '').slice(0, 300),
      field: String(e.field || 'unknown').slice(0, 60),
      sheetValue: e.sheetValue == null ? '' : String(e.sheetValue).slice(0, 2000),
      dbValue: e.dbValue == null ? '' : String(e.dbValue).slice(0, 2000),
      sheetSource: String(e.sheetSource || 'sheet').slice(0, 100),
      dbSource: String(e.dbSource || 'db').slice(0, 100),
      policy: String(e.policy || 'keep-sheet').slice(0, 40),
      state: 'open',
      acknowledgedAt: null,
      acknowledgedBy: null,
      occurrences: prev ? (prev.occurrences || 0) + 1 : 1,
    };
    byKey.set(key, item);
    if (!prev) auditNew.push(item);
  }

  dbWrite('sync-conflicts', [...byKey.values()].slice(-SYNC_CONFLICT_MAX));

  if (auditNew.length) {
    const log = Array.isArray(dbRead('audit-log')) ? dbRead('audit-log').slice() : [];
    for (const c of auditNew) {
      log.push({
        id: uuid(),
        at: c.at,
        actor: 'sync',
        actorId: '',
        action: 'conflict',
        entity: c.entity,
        entityId: c.entityId,
        label: c.label,
        field: c.field,
        oldValue: c.dbValue,
        newValue: c.sheetValue,
        source: 'Sheets Sync',
        reason: `Sheet and DB disagree on ${c.field} — flagged, ${c.policy} applied`,
      });
    }
    dbWrite('audit-log', log.slice(-10000));
  }

  return entries.length;
}

/**
 * Run the next bounded phase. The caller owns `state` and passes it back in.
 * Returns:
 *   { state, done:false, step, pct, waitMs }               → call again
 *   { state, done:true, dryRun, elapsed, counts, ... }     → finished
 *   { state, done:false, error, step, pct }                → phase failed
 */
export async function runSyncChunk(inputState, opts = {}) {
  const dryRun = opts.dryRun === true || (inputState && inputState.dryRun === true);
  const state = isValidState(inputState) ? inputState : createSyncState({ dryRun });
  state.dryRun = dryRun;

  // Compute phases ALWAYS run with dryRun:true so the untouched import
  // functions cannot write to the DB mid-job. finalize performs the writes.
  const ctx = makeCtx({ dryRun: true });
  const meta = PHASE_STEP[state.phase] || { step: state.phase, pct: 0 };
  const next = (step, pct) => ({ state, done: false, dryRun, step, pct, waitMs: opts.waitMs || 900 });
  const done = (extra) => ({ state, done: true, dryRun, ...extra });

  try {
    switch (state.phase) {
      case 'seed': {
        state.userMap = seedUsers(ctx);
        flushConflicts(ctx, state);
        state.phase = 'sites';
        return next('Seeded users', 2);
      }

      case 'sites': {
        state.sites = await importSites(ctx);
        flushConflicts(ctx, state);
        state.phase = 'domains';
        return next(`Imported sites from CW + RM (${state.sites.length})`, 20);
      }

      case 'domains': {
        await mergeDomains(state.sites, ctx);
        flushConflicts(ctx, state);
        state.phase = 'daily';
        return next('Merged domain expiry', 22);
      }

      case 'daily': {
        state.drRows = await importDailyReview(state.sites, state.userMap, ctx);
        flushConflicts(ctx, state);
        state.phase = 'tasks';
        return next(`Imported daily review (${state.drRows.length} rows)`, 50);
      }

      case 'tasks': {
        state.tasks = await importTasks(state.sites, state.userMap, ctx);
        flushConflicts(ctx, state);
        state.phase = 'properties';
        return next(`Imported tasks (${state.tasks.length})`, 60);
      }

      case 'properties': {
        state.props = await importProperties(state.userMap, ctx);
        flushConflicts(ctx, state);
        state.phase = 'dev';
        return next(`Imported properties (${state.props.length})`, 72);
      }

      case 'dev': {
        state.devProjects = await importDevProjects();
        flushConflicts(ctx, state);
        state.phase = 'finalize';
        return next(`Imported dev projects (${state.devProjects.length})`, 90);
      }

      case 'finalize': {
        const elapsed = Math.round((Date.now() - state.startedAt) / 1000);
        const counts = countsOf(state);

        // Advisory only — never blocks, never writes (mirrors syncAll step 4b).
        try {
          const dqUsers = Object.fromEntries((getUsers() || []).map(u => [u.id, u]));
          state.dataQuality = runDataQualityChecks(state.drRows, state.sites, dqUsers);
          console.log(formatDataQualityReport(state.dataQuality));
        } catch (e) {
          console.log(`[sync-chunk] data-quality check skipped: ${e && e.message}`);
        }

        if (dryRun) {
          const diff = [
            diffCollection('sites', dbRead('sites') || [], state.sites),
            diffCollection('daily-review', dbRead('daily-review') || [], state.drRows),
            diffCollection('tasks', dbRead('tasks') || [], state.tasks),
            diffCollection('properties', dbRead('properties') || [], state.props),
            diffCollection('dev-projects', dbRead('dev-projects') || [], state.devProjects),
          ];
          state.phase = 'done';
          return done({
            elapsed, counts, diff,
            conflicts: state.conflicts,
            conflictsCount: state.conflicts.length,
            dataQuality: state.dataQuality,
            note: 'Dry-run: no files were written. diff[].added/updated/removed shows what a real sync would change.',
          });
        }

        // Real sync — each collection is only written when the import produced
        // records, so a failed import can never wipe the DB (same rule as syncAll).
        if (state.sites.length) setSites(state.sites);
        else console.warn('[sync-chunk] sites import was empty — keeping existing sites.');
        if (state.drRows.length) setDailyReview(state.drRows);
        else console.warn('[sync-chunk] daily review import was empty — keeping existing rows.');
        if (state.tasks.length) setTasks(state.tasks);
        else console.warn('[sync-chunk] tasks import was empty — keeping existing tasks.');
        if (state.props.length) setProperties(state.props);
        else console.warn('[sync-chunk] properties import was empty — keeping existing properties.');
        if (state.devProjects.length) setDevProjects(state.devProjects);
        else console.warn('[sync-chunk] dev tracker import was empty — keeping existing projects.');

        const mergedUsers = Object.values(state.userMap || {}).filter(Boolean);
        if (mergedUsers.length) setUsers(mergedUsers);

        const conflictsWritten = persistConflicts(state.conflicts);
        setMeta({ lastSync: new Date().toISOString(), syncDuration: elapsed });

        state.phase = 'done';
        return done({ elapsed, counts, conflictsCount: state.conflicts.length, conflictsWritten, dataQuality: state.dataQuality });
      }

      case 'done':
        return done({ elapsed: 0, counts: countsOf(state), conflictsCount: state.conflicts.length, dataQuality: state.dataQuality });

      default:
        return { state, done: false, error: `Unknown sync phase: ${state.phase}`, step: state.phase, pct: 0 };
    }
  } catch (e) {
    console.error(`[sync-chunk] phase '${state.phase}' failed:`, e && (e.stack || e.message));
    return { state, done: false, error: (e && e.message) || String(e), step: meta.step, pct: meta.pct };
  }
}
