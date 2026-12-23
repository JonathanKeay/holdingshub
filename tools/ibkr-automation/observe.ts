// IBKR automation, OBSERVE mode runner (broker ingestion step 4, Step 3;
// docs/BROKER-INGESTION-DESIGN.md §17). DEV, or PROD with an explicit PROD configuration. Makes NO database change.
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
// $HOLDINGSHUB_CONFIG_DIR/ibkr-automation.json, folder default ~/.config/holdingshub-dev):
//   { "ownerUserId": "<uuid>", "portfolios": [{ "id": "<uuid>", "importName": "IBKR ISA STK" }, ...],
//     "stateDir": "/absolute/owner-only/folder" }
// plus, for production only, "environment": "PROD", "envFile" and
// "expectedDbHost" (environment.ts). Connection and report store:
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY and HOLDINGSHUB_REPORT_STORE from
// .env.local (DEV: the local DEV stack only) or the named env file (PROD:
// exactly the expected host). Values are never printed.
//
// --final-attempt marks the day's last scheduled attempt (a failure is then
// shown in the app at once; otherwise only once the UK day has passed).
//
// Exit codes: 0 observe passed (auto mode would import or record nothing
// new); 3 auto mode would pause; 4 auto mode would stop (including failed
// retrieval); 2 the tool refused to run (configuration, folders, DEV check).

/* eslint-disable @typescript-eslint/no-explicit-any -- a command-line tool reading JSON configuration, fetcher results and its own records */
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  EXIT, DEFAULT_CONFIG, arg, refuse, ownerOnlyDir, loadConfig, targetEnv, sha256, writeOnce, appendLine, fetchRole, previousObserve, stamp,
} from './common';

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
  const env = targetEnv(config);
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://placeholder.invalid';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'placeholder';
  process.env.SUPABASE_URL = 'http://placeholder.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'placeholder';
  const { createClient } = await import('@supabase/supabase-js');
  const { observeIbkr, maskAccountNumbers, OBSERVE_NOTICE } = await import('../../src/lib/ingest/ibkrObserve');
  const { storeReport, writeLatestRetrieved, readAutomationStatus, writeAutomationStatus } = await import('../../src/lib/ingest/reportStore');
  const storeOpts = { root: env.store };
  if (!replay && !env.store) refuse(`HOLDINGSHUB_REPORT_STORE is not set in ${env.envFile}.`);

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
      const r = fetchRole(role, config.fetchDir);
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
  for (const q of record.fxQuantity ?? []) out.push(`FX Balances quantity item ${q.portfolio} ${q.currency}: ${q.discrepancy} (effect ${q.effect}; ${q.material === false ? 'under half a penny, recorded only' : q.changed ? 'CHANGED' : 'unchanged'})`);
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
