// IBKR automation, OBSERVE mode runner (broker ingestion step 4, Step 3;
// docs/BROKER-INGESTION-DESIGN.md §17). DEV only. Makes NO database change.
//
// One attempt:
//   live:   retrieves the v2 and the control report with the accepted fetcher
//           (tools/broker-retrieval/ibkr_flex_fetch.py --role v2|control),
//           stores both in the protected report store, records the v2 report
//           as the "latest retrieved report" for the import page, then
//           observes (src/lib/ingest/ibkrObserve.ts).
//   replay: --v2 FILE --control FILE observes existing files. Nothing is
//           stored and the latest-retrieved record is not touched; the record
//           says the reports were replayed files (never retrieval evidence).
//
// Writes only: the report store (live), the latest-retrieved record (live),
// the automation status record for the import page and banner (live; Step 4),
// and the observe record + log in the state folder. Database access only
// through the read-only client. No import, no run record, no notification,
// no schedule (later steps).
//
// Usage:
//   npx tsx tools/ibkr-automation/observe.ts [--config FILE] [--state-dir DIR] [--final-attempt]
//   npx tsx tools/ibkr-automation/observe.ts --v2 FILE --control FILE [--config FILE] [--state-dir DIR]
//
// Configuration (owner-only file outside Git, default
// ~/.config/holdingshub-dev/ibkr-automation.json):
//   { "ownerUserId": "<uuid>", "portfolios": [{ "id": "<uuid>", "importName": "IBKR ISA STK" }, ...],
//     "stateDir": "/absolute/owner-only/folder" }
// Connection and report store: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY and
// HOLDINGSHUB_REPORT_STORE from .env.local; the host must be the local DEV
// stack. Values are never printed.
//
// --final-attempt marks the day's last scheduled attempt (a failure is then
// shown in the app at once; otherwise only once the UK day has passed).
//
// Exit codes: 0 observe passed (auto mode would import or record nothing
// new); 3 auto mode would pause; 4 auto mode would stop (including failed
// retrieval); 2 the tool refused to run (configuration, folders, DEV check).

/* eslint-disable @typescript-eslint/no-explicit-any -- a command-line tool reading JSON configuration, fetcher results and its own records */
import { readFileSync, lstatSync, openSync, writeSync, closeSync, fsyncSync, mkdirSync, chmodSync, constants as fsc, existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const FETCHER = path.join(REPO, 'tools/broker-retrieval/ibkr_flex_fetch.py');
const DEV_HOSTS = new Set(['127.0.0.1', 'localhost', '172.16.20.223']);
const DEFAULT_CONFIG = path.join(os.homedir(), '.config/holdingshub-dev/ibkr-automation.json');
const FETCH_TIMEOUT_MS = 15 * 60 * 1000;

const EXIT = { passed: 0, refused: 2, pause: 3, stop: 4 } as const;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
function refuse(msg: string): never { console.error(`REFUSED: ${msg}`); process.exit(EXIT.refused); }

/** A real folder (not a link) owned by us and closed to everyone else. */
function ownerOnlyDir(dir: string, what: string): void {
  if (!path.isAbsolute(dir)) refuse(`${what} must be an absolute path.`);
  let st;
  try { st = lstatSync(dir); } catch { refuse(`${what} ${dir} does not exist (create it with permissions 700).`); }
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0) {
    refuse(`${what} ${dir} must be a real folder owned by you with permissions 700.`);
  }
}
function ownerOnlyFile(file: string, what: string): string {
  let st;
  try { st = lstatSync(file); } catch { refuse(`${what} ${file} does not exist.`); }
  if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0) {
    refuse(`${what} ${file} must be a plain file owned by you with permissions 600.`);
  }
  return readFileSync(file, 'utf8');
}

type Config = { ownerUserId: string; portfolios: { id: string; importName: string }[]; stateDir: string };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function loadConfig(file: string): Config {
  let c: any;
  try { c = JSON.parse(ownerOnlyFile(file, 'The configuration file')); } catch (e) { refuse(`the configuration file is not valid JSON (${(e as Error).message}).`); }
  if (!c || typeof c !== 'object' || !UUID_RE.test(String(c.ownerUserId ?? ''))) refuse('the configuration needs ownerUserId (a user id).');
  if (!Array.isArray(c.portfolios) || c.portfolios.length === 0
    || !c.portfolios.every((p: any) => p && UUID_RE.test(String(p.id ?? '')) && typeof p.importName === 'string' && p.importName.trim())) {
    refuse('the configuration needs portfolios: [{ id, importName }, ...].');
  }
  if (typeof c.stateDir !== 'string') refuse('the configuration needs stateDir (an absolute owner-only folder).');
  return { ownerUserId: c.ownerUserId, portfolios: c.portfolios.map((p: any) => ({ id: p.id, importName: p.importName })), stateDir: c.stateDir };
}

function devEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of readFileSync(path.join(REPO, '.env.local'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  const url = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
  if (!url || !env.SUPABASE_SERVICE_ROLE_KEY) refuse('.env.local has no SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.');
  let host = '';
  try { host = new URL(url).hostname; } catch { refuse('the database URL in .env.local is not a URL.'); }
  if (!DEV_HOSTS.has(host)) refuse('the database in .env.local is not the local DEV stack.');
  return { url, key: env.SUPABASE_SERVICE_ROLE_KEY, store: env.HOLDINGSHUB_REPORT_STORE ?? '' };
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Exclusive create, fsync, then read-only. Never overwrites. */
function writeOnce(file: string, text: string): void {
  const fd = openSync(file, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  chmodSync(file, 0o400);
}
function appendLine(file: string, line: string): void {
  if (existsSync(file)) {
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0) refuse(`the observe log ${file} must be a plain owner-only file.`);
  }
  const fd = openSync(file, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_APPEND | fsc.O_NOFOLLOW, 0o600);
  try { writeSync(fd, line + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
}

type FetchResult =
  | { ok: true; path: string; sha256: string; requested_utc: string; received_utc: string }
  | { ok: false; kind: string; code: string; message: string };

/** The accepted fetcher, one role. Its last stdout line is a JSON result (no secrets, no report content). */
function fetchRole(role: 'v2' | 'control'): FetchResult {
  const r = spawnSync('python3', ['-I', FETCHER, '--role', role, '--json'], { encoding: 'utf8', timeout: FETCH_TIMEOUT_MS });
  const last = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  try {
    const j = JSON.parse(last);
    if (j && typeof j === 'object' && typeof j.ok === 'boolean') return j;
  } catch { /* fall through */ }
  return { ok: false, kind: r.status === 75 ? 'temporary' : 'permanent', code: r.error ? 'fetch_not_run' : 'fetch_no_result',
    message: r.error ? String(r.error.message) : `The fetcher gave no result (exit ${r.status}).` };
}

function previousObserve(logFile: string): any | null {
  if (!existsSync(logFile)) return null;
  const lines = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const j = JSON.parse(lines[i]);
      if (j && j.residuals && Object.keys(j.residuals).length > 0) {
        return { attemptId: j.attemptId, finishedAtUtc: j.finishedAtUtc, reconciliationDate: j.reconciliationDate ?? null, residuals: j.residuals };
      }
    } catch { /* a damaged line is skipped */ }
  }
  return null;
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

async function main() {
  const v2File = arg('v2'); const controlFile = arg('control');
  if (!!v2File !== !!controlFile) refuse('--v2 and --control are given together (replay) or not at all (live retrieval).');
  const replay = !!v2File;
  const config = loadConfig(arg('config') ?? DEFAULT_CONFIG);
  const stateDir = arg('state-dir') ?? config.stateDir;
  ownerOnlyDir(stateDir, 'The state folder');
  const recordsDir = path.join(stateDir, 'observe');
  if (!existsSync(recordsDir)) mkdirSync(recordsDir, { mode: 0o700 });
  ownerOnlyDir(recordsDir, 'The observe records folder');
  const logFile = path.join(stateDir, 'observe-log.jsonl');

  // Module-level clients elsewhere in the app get unusable placeholders: the
  // only database access is the read-only client inside the library.
  const env = devEnv();
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://placeholder.invalid';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'placeholder';
  process.env.SUPABASE_URL = 'http://placeholder.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'placeholder';
  const { createClient } = await import('@supabase/supabase-js');
  const { observeIbkr, maskAccountNumbers, OBSERVE_NOTICE } = await import('../../src/lib/ingest/ibkrObserve');
  const { storeReport, writeLatestRetrieved, readAutomationStatus, writeAutomationStatus } = await import('../../src/lib/ingest/reportStore');
  const storeOpts = { root: env.store };
  if (!replay && !env.store) refuse('HOLDINGSHUB_REPORT_STORE is not set in .env.local.');

  const attemptId = randomUUID();
  const startedAt = new Date();
  let exitCode: number = EXIT.stop;
  let record: any;

  type In = { bytes: Uint8Array; sha256: string; source: 'fetched' | 'file'; requestedUtc?: string; receivedUtc?: string; alreadyStored?: boolean; fileName?: string };
  const reports: Partial<Record<'v2' | 'control', In>> = {};
  let retrievalFailure: { role: string; kind: string; code: string; message: string } | null = null;

  if (replay) {
    for (const [role, f] of [['v2', v2File!], ['control', controlFile!]] as const) {
      const bytes = new Uint8Array(readFileSync(f));
      reports[role] = { bytes, sha256: sha256(bytes), source: 'file', fileName: path.basename(f) };
    }
  } else {
    for (const role of ['v2', 'control'] as const) {
      const r = fetchRole(role);
      if (r.ok === false) { retrievalFailure = { role, kind: r.kind, code: r.code, message: r.message }; break; }
      const bytes = new Uint8Array(readFileSync(r.path));
      if (sha256(bytes) !== r.sha256) { retrievalFailure = { role, kind: 'permanent', code: 'fetched_file_changed', message: 'The saved report does not match the fetcher\'s SHA-256.' }; break; }
      const stored = await storeReport(bytes, storeOpts);
      reports[role] = { bytes, sha256: r.sha256, source: 'fetched', requestedUtc: r.requested_utc, receivedUtc: r.received_utc, alreadyStored: stored.alreadyStored };
    }
  }

  if (retrievalFailure) {
    record = maskAccountNumbers({
      kind: 'ibkr_observe_run', version: 2, mode: 'observe', binding: false, imported: 0, importRunId: null, notice: OBSERVE_NOTICE,
      attemptId, startedAtUtc: startedAt.toISOString(), finishedAtUtc: new Date().toISOString(),
      retrievalFailure,
      reports: Object.fromEntries(Object.entries(reports).map(([k, v]) => [k, { sha256: v!.sha256, bytes: v!.bytes.length, source: v!.source }])),
      proposedOutcome: { code: 'would_stop', reasons: [`retrieval_${retrievalFailure.kind}`],
        summary: `Auto mode would STOP (a failed run): the ${retrievalFailure.role} report could not be retrieved (${retrievalFailure.code}). Nothing would be imported.` },
    });
  } else {
    const sb = createClient(env.url, env.key, { auth: { persistSession: false } });
    record = await observeIbkr({
      supabase: sb as any, scope: { ownerUserId: config.ownerUserId, portfolios: config.portfolios },
      v2: reports.v2!, control: reports.control!, now: new Date(), attemptId, previous: previousObserve(logFile),
    });
    // The import page's "Preview latest retrieved report": only a report this attempt fetched and stored.
    if (!replay && record.reports.v2.from && record.reports.v2.to && record.reports.v2.generated) {
      await writeLatestRetrieved({
        kind: 'ibkr-v2', sha256: reports.v2!.sha256, receivedAtUtc: reports.v2!.receivedUtc!,
        retrieval: record.reports.v2.retrieval === 'fresh' || record.reports.v2.retrieval === 're_served' ? record.reports.v2.retrieval : 'unknown',
        generated: record.reports.v2.generated, period: { from: record.reports.v2.from, to: record.reports.v2.to }, attemptId,
        ownerUserId: config.ownerUserId, // only this user may preview it
      }, storeOpts);
      record.latestRetrievedRecorded = true;
    }
  }

  const code = record.proposedOutcome.code;
  // Step 4: the automation status for the import page and the banner (live attempts only; a replay is not an attempt).
  if (!replay) {
    let previousStatus: any = null;
    try { previousStatus = await readAutomationStatus(storeOpts); } catch { previousStatus = null; } // an unsafe record is replaced
    if (previousStatus && previousStatus.ownerUserId !== config.ownerUserId) previousStatus = null;
    const passed = record.reconciliation?.status === 'ok' && !!record.reconciliationDate;
    const finished = record.finishedAtUtc.replace(/\.\d{1,3}Z$/, 'Z');
    const bothStored = !retrievalFailure && reports.v2 && reports.control;
    await writeAutomationStatus({
      kind: 'ibkr-automation-status', version: 1, ownerUserId: config.ownerUserId, mode: 'observe',
      scope: { portfolios: config.portfolios },
      lastAttempt: { attemptId, finishedAtUtc: finished, outcome: code,
        reasons: (record.proposedOutcome.reasons ?? []).map((x: string) => String(x).toLowerCase().replace(/[^a-z0-9_.]/g, '_').slice(0, 64)).filter((x: string) => /^[a-z]/.test(x)).slice(0, 20),
        reconciliationDate: record.reconciliationDate ?? null, projectionPassed: passed, finalOfDay: process.argv.includes('--final-attempt') },
      lastProjectionPassed: passed ? { reconciliationDate: record.reconciliationDate, atUtc: finished, attemptId } : previousStatus?.lastProjectionPassed ?? null,
      reports: bothStored ? { v2Sha256: reports.v2!.sha256, controlSha256: reports.control!.sha256, receivedAtUtc: reports.control!.receivedUtc!.replace(/\.\d{1,3}Z$/, 'Z') }
        : previousStatus?.reports ?? null,
    }, storeOpts);
    record.automationStatusRecorded = true;
  }
  exitCode = code === 'would_import' || code === 'would_record_nothing_new' ? EXIT.passed : code === 'would_pause' ? EXIT.pause : EXIT.stop;
  const recordFile = path.join(recordsDir, `${stamp(startedAt)}-${attemptId.slice(0, 8)}.json`);
  writeOnce(recordFile, JSON.stringify(record, null, 1) + '\n');
  const residuals: Record<string, Record<string, string>> = {};
  for (const r of record.residuals ?? []) (residuals[r.portfolio] ??= {})[r.currency] = r.residual;
  appendLine(logFile, JSON.stringify({
    attemptId, finishedAtUtc: record.finishedAtUtc, mode: 'observe', binding: false, imported: 0,
    outcome: code, reasons: record.proposedOutcome.reasons ?? [], reconciliationDate: record.reconciliationDate ?? null,
    reconciliationStatus: record.reconciliation?.status ?? null,
    v2: record.reports?.v2 ? { sha256: record.reports.v2.sha256, source: record.reports.v2.source, retrieval: record.reports.v2.retrieval ?? null } : null,
    control: record.reports?.control ? { sha256: record.reports.control.sha256, source: record.reports.control.source, retrieval: record.reports.control.retrieval ?? null } : null,
    residuals, dataUnchanged: record.dataFingerprint?.unchanged ?? null, record: path.basename(recordFile),
  }));

  // ---- summary (no account numbers; record file has the detail)
  const out: string[] = [];
  out.push('=== IBKR automation: OBSERVE MODE (no database changes; nothing imported; no binding reconciliation) ===');
  out.push(`Attempt ${attemptId} (${replay ? 'replay of existing files' : 'live retrieval'})`);
  if (record.retrievalFailure) out.push(`Retrieval failed: ${record.retrievalFailure.role} ${record.retrievalFailure.kind} ${record.retrievalFailure.code}: ${record.retrievalFailure.message}`);
  for (const role of ['v2', 'control'] as const) {
    const r = record.reports?.[role];
    if (!r || !r.queryName) { if (r) out.push(`${role}: ${r.sha256.slice(0, 12)}`); continue; }
    out.push(`${role}: ${r.sha256.slice(0, 12)} "${r.queryName}" ${r.from}..${r.to}, generated ${r.generated} ET; ${r.retrieval}${r.generationToReceiptSeconds !== null ? ` (generated ${r.generationToReceiptSeconds}s before receipt)` : ''}`);
  }
  if (record.reconciliationDate) out.push(`Reconciliation date D: ${record.reconciliationDate}; starting point ${record.start.date}`);
  if (record.plan) out.push(`Plan: ${record.plan.status}; ${Object.entries(record.plan.counts).filter(([, v]) => (v as number) > 0).map(([k, v]) => `${k} ${v}`).join(', ') || 'no rows'}`);
  for (const g of record.gates ?? []) out.push(`  [${g.result === 'pass' ? 'PASS' : g.result === 'fail' ? 'FAIL' : ' -- '}] ${g.name}: ${g.detail}`);
  for (const r of record.residuals ?? []) {
    out.push(`Residual ${r.portfolio} ${r.currency}: ${r.residual} (HoldingsHub ${r.holdingsHubExact} = ${r.holdingsHubPenny})`
      + `${r.sinceAccepted ? `; change since accepted ${r.sinceAccepted.reconciliationDate}: ${r.sinceAccepted.change}` : ''}`
      + `${r.sincePreviousObserve ? `; since previous observe: ${r.sincePreviousObserve.change}` : ''}`);
  }
  for (const q of record.fxQuantity ?? []) out.push(`FX Balances quantity item ${q.portfolio} ${q.currency}: ${q.discrepancy} (effect ${q.effect}; ${q.changed ? 'CHANGED' : 'unchanged'})`);
  for (const i of record.reconciliation?.issues ?? []) out.push(`  issue ${i.severity} ${i.code}${i.portfolio ? ` (${i.portfolio})` : ''}: ${i.message}`);
  if (record.stop) out.push(`Stop: ${record.stop.code}: ${record.stop.message}`);
  if (record.dataFingerprint) out.push(`Data fingerprint: ${record.dataFingerprint.unchanged === true ? 'unchanged during the attempt' : record.dataFingerprint.unchanged === false ? 'CHANGED during the attempt' : 'not taken'}`);
  out.push(`PROPOSED OUTCOME (observe only): ${record.proposedOutcome.code} — ${record.proposedOutcome.summary}`);
  if (record.latestRetrievedRecorded) out.push('The v2 report is now the "latest retrieved report" for the import page preview.');
  if (record.automationStatusRecorded) out.push('The automation status for the import page was updated.');
  if (record.pause?.paused) out.push(`Automation is PAUSED (${record.pause.reasonCode}): auto mode would not import until the owner resumes it.`);
  for (const i of record.newItems ?? []) out.push(`Item needing approval: ${i.kind} ${i.portfolio} ${i.kind === 'fx_quantity' ? `${i.currency} ${i.previous} -> ${i.discrepancy}` : `${i.date} ${i.amount}`} (fingerprint ${i.fingerprint.slice(0, 12)})`);
  out.push(`Record: ${recordFile}`);
  console.log(out.join('\n'));
  process.exit(exitCode);
}

main().catch((e) => { console.error(`OBSERVE RUN CRASHED: ${String((e as Error)?.message ?? e)}`); process.exit(EXIT.stop); });
