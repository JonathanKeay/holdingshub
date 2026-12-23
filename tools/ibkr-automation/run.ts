// IBKR automation, AUTO mode job (broker ingestion step 4, Steps 5 and 6;
// docs/BROKER-INGESTION-DESIGN.md §17). DEV, or PROD with an explicit PROD configuration. Scheduled by the systemd
// user units in tools/ibkr-automation/systemd/ (enabled only with approval).
//
// One attempt:
//   1. the job lock (kernel lock, one attempt at a time; released on exit or crash);
//   2. preflight (src/lib/ingest/ibkrAuto.ts): finish and reconcile every
//      automated run that has no binding reconciliation yet; then the skip
//      rule. Anything not recovered stops the attempt (nothing is imported);
//   3. retrieval of the v2 and control reports (the accepted fetcher), stored
//      in the protected report store; the v2 report becomes the "latest
//      retrieved report" for the import page, as in observe mode;
//   4. the automatic attempt: the observe checks, then (only if they pass) the
//      guarded confirm, then the binding reconciliation; the run id is written
//      to the in-flight file BEFORE the commit;
//   5. the status record for the import page, the attempt record and log line,
//      and at most one notification (see below).
//
// Auto mode needs BOTH --auto and "autoConfirm": true in the owner-only
// configuration; without them the job refuses (use observe.ts instead).
//
// Notifications (tools/notify/pushover_notify.py; no amounts or identifiers):
// a condition that needs the owner is sent at once; a retryable failure only
// with --final-attempt; the daily success message only when "dailySuccess" is
// true. At most one message per event per UK day (job state file).
// --dry-notify prints instead of sending.
//
// Step 6 one-time hold ("holdNewRows": true): an attempt that would insert new
// transactions imports nothing and records the exact report and plan; later
// attempts stop until the owner decides. After reviewing that report's preview
// (SHA-256 and plan fingerprint under Technical), the owner approves a release:
//   --release-hold V2_SHA256 --plan PLAN_FINGERPRINT
// uses exactly the held stored reports (no new retrieval) and imports only if
// the plan is still exactly the approved one. --clear-hold discards a hold.
//
// Usage:
//   npx tsx tools/ibkr-automation/run.ts --auto [--scheduled | --final-attempt] [--dry-notify] [--config FILE] [--state-dir DIR]
//   npx tsx tools/ibkr-automation/run.ts --auto --release-hold V2_SHA256 --plan PLAN_FINGERPRINT [--dry-notify]
//   npx tsx tools/ibkr-automation/run.ts --auto --clear-hold
// --scheduled: the day's final attempt is decided from UK time (from 19:30).
//
// Exit codes: 0 imported / nothing new / skipped; 3 paused; 4 stopped
// (including failed retrieval and a hold); 5 another attempt holds the lock;
// 2 refused (configuration, folders, DEV check, auto mode not enabled);
// 1 crashed (unexpected error). systemd treats 0, 3, 4 and 5 as normal.

/* eslint-disable @typescript-eslint/no-explicit-any -- a command-line tool reading JSON configuration, fetcher results and its own records */
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import type { InsertionHold } from '../../src/lib/ingest/ibkrAuto';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  EXIT, DEFAULT_CONFIG, REPO, arg, refuse, ownerOnlyDir, loadConfig, targetEnv, sha256, writeOnce, appendLine, fetchRole, previousObserve, stamp,
  takeJobLock, readOwnerJson, writeOwnerJson,
} from './common';

const NOTIFIER = path.join(REPO, 'tools/notify/pushover_notify.py');
const RUN_TIMEOUT_MS = 10 * 60 * 1000;
const EXIT_CRASH = 1;
const SHA_RE = /^[0-9a-f]{64}$/;

type Inflight = { runId: string; attemptId: string; writtenAtUtc: string; v2Sha256: string; controlSha256: string; planFingerprint: string };
type PendingHold = InsertionHold & { heldAtUtc: string; attemptId: string };
type JobState = { kind: 'ibkr-automation-job-state'; version: 1; inflight: Inflight | null; notified: Record<string, string[]>; history: { atUtc: string; event: string }[];
  hold?: PendingHold | null };

async function main() {
  if (!process.argv.includes('--auto')) refuse('auto mode needs --auto (observe mode is tools/ibkr-automation/observe.ts).');
  if (arg('v2') || arg('control')) refuse('auto mode retrieves its own reports; replayed files are for observe mode and tests only.');
  const config = loadConfig(arg('config') ?? DEFAULT_CONFIG);
  if (!config.autoConfirm) refuse('auto mode is not enabled: the configuration does not set "autoConfirm": true.');
  const stateDir = arg('state-dir') ?? config.stateDir;
  ownerOnlyDir(stateDir, 'The state folder');
  takeJobLock(stateDir);
  const recordsDir = path.join(stateDir, 'auto');
  if (!existsSync(recordsDir)) mkdirSync(recordsDir, { mode: 0o700 });
  ownerOnlyDir(recordsDir, 'The auto records folder');
  const logFile = path.join(stateDir, 'auto-log.jsonl');
  const stateFile = path.join(stateDir, 'auto-state.json');
  const dryNotify = process.argv.includes('--dry-notify');
  const releaseSha = arg('release-hold');
  const releasePlan = arg('plan');
  const clearHold = process.argv.includes('--clear-hold');
  if ((releaseSha !== undefined || releasePlan !== undefined) && !(SHA_RE.test(releaseSha ?? '') && SHA_RE.test(releasePlan ?? ''))) {
    refuse('--release-hold needs the held v2 report SHA-256 and --plan the approved plan fingerprint (64 hex characters each).');
  }
  if (clearHold && releaseSha) refuse('--clear-hold and --release-hold cannot be combined.');
  const releasing = releaseSha !== undefined;

  const env = targetEnv(config);
  if (!env.store) refuse(`HOLDINGSHUB_REPORT_STORE is not set in ${env.envFile}.`);
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://placeholder.invalid';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'placeholder';
  process.env.SUPABASE_URL = 'http://placeholder.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'placeholder';
  const { createClient } = await import('@supabase/supabase-js');
  const { ibkrAutoPreflight, ibkrAutoAttempt } = await import('../../src/lib/ingest/ibkrAuto');
  const { maskAccountNumbers } = await import('../../src/lib/ingest/ibkrObserve');
  const { recordFailedAttempt, notificationFor, readBinding } = await import('../../src/lib/ingest/automationRuns');
  const { storeReport, readStoredReport, writeLatestRetrieved, readAutomationStatus, writeAutomationStatus } = await import('../../src/lib/ingest/reportStore');
  const { isFinalAttempt, notifyDecision, recordNotified, ukDate, holdBlocksAttempt, releaseMatchesHold } = await import('../../src/lib/ingest/automationSchedule');
  const finalAttempt = process.argv.includes('--final-attempt') || (process.argv.includes('--scheduled') && isFinalAttempt(new Date()));
  const storeOpts = { root: env.store };
  const sb = createClient(env.url, env.key, { auth: { persistSession: false } });
  const scope = { ownerUserId: config.ownerUserId, portfolios: config.portfolios };

  const raw = readOwnerJson(stateFile);
  const state: JobState = raw && raw.kind === 'ibkr-automation-job-state' && raw.version === 1
    ? { ...raw, notified: raw.notified ?? {}, history: Array.isArray(raw.history) ? raw.history : [], hold: raw.hold ?? null }
    : { kind: 'ibkr-automation-job-state', version: 1, inflight: null, notified: {}, history: [], hold: null };
  if (raw && raw.kind !== 'ibkr-automation-job-state') refuse(`the job state file ${stateFile} is not a job state record.`);
  const saveState = () => writeOwnerJson(stateFile, state);

  const attemptId = randomUUID();
  const startedAt = new Date();
  const out: string[] = [`=== IBKR automation: AUTO MODE attempt ${attemptId} ===`];

  /** The in-flight run is kept until it is bound, or is known to be final without a binding (failed, held, resolved), or was never recorded. */
  async function settleInflight(): Promise<string> {
    const f = state.inflight;
    if (!f) return 'none';
    const { data, error } = await sb.from('import_runs').select('id, status, reconciliation').eq('id', f.runId).eq('user_id', config.ownerUserId).maybeSingle();
    if (error) return `kept (run could not be read: ${error.message})`;
    const run = data as any;
    let why: string | null = null;
    if (!run) why = Date.now() - Date.parse(f.writtenAtUtc) > RUN_TIMEOUT_MS ? 'never recorded (no run in the database after the run timeout)' : null;
    else if (readBinding(run)) why = `bound (${readBinding(run)!.status})`;
    else if (['failed', 'held', 'resolved'].includes(run.status)) why = `final without binding (${run.status})`;
    if (!why) return `kept (run ${f.runId} is ${run?.status ?? 'not yet recorded'})`;
    state.history.push({ atUtc: new Date().toISOString(), event: `in-flight run ${f.runId} cleared: ${why}` });
    state.history = state.history.slice(-50);
    state.inflight = null;
    saveState();
    return `cleared: ${why}`;
  }

  /** At most one message per event per UK day; final-attempt events only on the final attempt; success only if configured (automationSchedule.notifyDecision). */
  function notify(n: { event: string; timing: 'prompt' | 'final' } | null, date: string | null): string {
    if (!n) return 'none';
    const day = ukDate(new Date());
    const d = notifyDecision(state.notified, n.event, n.timing, { day, finalAttempt, dailySuccess: config.dailySuccess });
    if (!d.send) return `not sent (${d.reason})`;
    const args = ['-I', NOTIFIER, n.event, '--broker', 'IBKR', ...(n.event === 'daily_success' && date ? ['--date', date] : []), '--env', config.environment, '--json', ...(dryNotify ? ['--dry-run'] : [])];
    const r = spawnSync('python3', args, { encoding: 'utf8', timeout: 120_000 });
    const last = (r.stdout ?? '').trim().split('\n').pop() ?? '';
    let ok = false;
    try { ok = JSON.parse(last)?.ok === true; } catch { ok = false; }
    if (ok && !dryNotify) {
      state.notified = recordNotified(state.notified, day, n.event);
      saveState();
    }
    return ok ? `${dryNotify ? 'dry run (not sent)' : 'sent'}: ${n.event}` : `FAILED to send ${n.event} (exit ${r.status})`;
  }

  function writeRecord(rec: any, extra: Record<string, unknown>): string {
    const file = path.join(recordsDir, `${stamp(startedAt)}-${attemptId.slice(0, 8)}-${rec.stage ?? 'retrieval'}.json`);
    writeOnce(file, JSON.stringify(maskAccountNumbers({ ...rec, ...extra }), null, 1) + '\n');
    return file;
  }
  function logLine(o: Record<string, unknown>) { appendLine(logFile, JSON.stringify(maskAccountNumbers(o)), 'the auto log'); }

  async function writeStatus(outcome: string, reasons: string[], reconciliationDate: string | null, projectionPassed: boolean,
    reports: { v2Sha256: string; controlSha256: string; receivedAtUtc: string } | null, reportNow: boolean) {
    let previous: any = null;
    try { previous = await readAutomationStatus(storeOpts); } catch { previous = null; }
    if (previous && previous.ownerUserId !== config.ownerUserId) previous = null;
    const finished = new Date().toISOString().replace(/\.\d{1,3}Z$/, 'Z');
    await writeAutomationStatus({
      kind: 'ibkr-automation-status', version: 1, ownerUserId: config.ownerUserId, mode: 'auto', scope: { portfolios: config.portfolios },
      lastAttempt: { attemptId, finishedAtUtc: finished, outcome,
        reasons: reasons.map((x) => String(x).toLowerCase().replace(/[^a-z0-9_.]/g, '_').slice(0, 64)).filter((x) => /^[a-z]/.test(x)).slice(0, 20),
        reconciliationDate, projectionPassed, finalOfDay: finalAttempt, ...(reportNow ? { reportNow: true } : {}) },
      lastProjectionPassed: projectionPassed && reconciliationDate ? { reconciliationDate, atUtc: finished, attemptId } : previous?.lastProjectionPassed ?? null,
      reports: reports ?? previous?.reports ?? null,
    }, storeOpts);
  }

  const exitFor = (o: string) => (['imported', 'nothing_new', 'skipped'].includes(o) ? EXIT.passed : o === 'paused' ? EXIT.pause : EXIT.stop);

  // ---- Step 6: discarding a hold (owner decision; nothing else is done).
  if (clearHold) {
    if (!state.hold) { console.log(`${out[0]}\nNo hold is pending; nothing changed.`); process.exit(EXIT.passed); }
    state.history.push({ atUtc: new Date().toISOString(), event: `hold of plan ${state.hold.planFingerprint.slice(0, 12)} (v2 ${state.hold.v2Sha256.slice(0, 12)}) cleared by the owner` });
    state.history = state.history.slice(-50);
    state.hold = null;
    saveState();
    logLine({ attemptId, finishedAtUtc: new Date().toISOString(), mode: 'auto', stage: 'clear_hold', outcome: 'cleared' });
    console.log(`${out[0]}\nThe pending hold was cleared. The next attempt retrieves fresh reports (and holds again if new transactions are found while "holdNewRows" is true).`);
    process.exit(EXIT.passed);
  }
  if (releasing) {
    const h = state.hold;
    const m = releaseMatchesHold(h, releaseSha!, releasePlan!);
    if (!m.ok || !h) refuse(`${m.reason}${h ? ` (held v2 ${h.v2Sha256.slice(0, 12)}…, plan ${h.planFingerprint.slice(0, 12)}…)` : ''}. Nothing was done.`);
    out.push(`Release of the held report v2 ${h.v2Sha256.slice(0, 12)} with the approved plan ${h.planFingerprint.slice(0, 12)} (held ${h.heldAtUtc}).`);
  }

  // ---- 2. preflight
  const pre = await ibkrAutoPreflight({ supabase: sb as any, scope, now: new Date(), attemptId, store: storeOpts });
  const inflightPre = await settleInflight();
  out.push(`Preflight: ${pre.outcome} — ${pre.summary}`);
  for (const r of pre.recovery) out.push(`  recovery of run ${r.runId} (${r.statusBefore} -> ${r.statusAfter ?? '?'}): ${r.result}${r.code ? ` (${r.code})` : ''} — ${r.message ?? ''}`);
  out.push(`In-flight record: ${inflightPre}`);
  if (holdBlocksAttempt(!!state.hold, releasing, pre.outcome) && state.hold) {
    pre.outcome = 'stopped'; pre.reasons = ['insertion_hold_pending'];
    pre.summary = `New transactions found at ${state.hold.heldAtUtc} await your review (held v2 ${state.hold.v2Sha256.slice(0, 12)}, plan ${state.hold.planFingerprint.slice(0, 12)}); nothing was attempted.`;
    pre.notification = notificationFor(pre.reasons);
  }
  // A release goes ahead after a successful recovery even if the skip rule would skip.
  if (releasing && pre.outcome === 'skipped') { pre.outcome = 'proceed'; pre.summary += ' (release: proceeding with the approved report)'; }
  if (pre.outcome === 'proceed' && state.inflight) {
    // An earlier attempt's run is neither bound nor final yet (e.g. not yet visible): never start another commit.
    pre.outcome = 'stopped'; pre.reasons = ['run_in_progress'];
    pre.summary = `The in-flight run ${state.inflight.runId} from an earlier attempt is not settled yet; nothing was attempted.`;
    pre.notification = notificationFor(pre.reasons);
  }
  if (pre.outcome !== 'proceed') {
    const sentPre = notify(pre.notification, pre.reconciliationDate);
    const recordFile = writeRecord(pre, { inflight: inflightPre, notificationResult: sentPre });
    if (pre.outcome !== 'skipped') await writeStatus(pre.outcome, pre.reasons, pre.reconciliationDate, false, null, pre.notification?.timing === 'prompt');
    logLine({ attemptId, finishedAtUtc: pre.finishedAtUtc, mode: 'auto', stage: 'preflight', outcome: pre.outcome, reasons: pre.reasons,
      reconciliationDate: pre.reconciliationDate, recovered: pre.recovery.map((r) => ({ runId: r.runId, result: r.result, code: r.code })), notification: sentPre, record: path.basename(recordFile) });
    out.push(`Notification: ${sentPre}`, `Record: ${recordFile}`);
    console.log(out.join('\n'));
    process.exit(exitFor(pre.outcome));
  }

  // ---- 3. retrieval (a release uses exactly the held stored reports instead)
  type In = { bytes: Uint8Array; sha256: string; source: 'fetched'; requestedUtc: string; receivedUtc: string; alreadyStored: boolean };
  const reports: Partial<Record<'v2' | 'control', In>> = {};
  let retrievalFailure: { role: string; kind: string; code: string; message: string } | null = null;
  if (releasing) {
    const h = state.hold!;
    for (const role of ['v2', 'control'] as const) {
      const want = role === 'v2' ? h.v2Sha256 : h.controlSha256;
      const bytes = new Uint8Array(await readStoredReport({ sha256: want }, storeOpts));
      if (sha256(bytes) !== want) refuse(`the stored ${role} report does not match the held SHA-256.`);
      reports[role] = { bytes, sha256: want, source: 'fetched', requestedUtc: h.requestedUtc[role] ?? h.heldAtUtc, receivedUtc: h.receivedUtc[role] ?? h.heldAtUtc, alreadyStored: true };
    }
  }
  for (const role of (releasing ? [] : ['v2', 'control'] as const)) {
    const r = fetchRole(role, config.fetchDir);
    if (r.ok === false) { retrievalFailure = { role, kind: r.kind, code: r.code, message: r.message }; break; }
    const bytes = new Uint8Array(readFileSync(r.path));
    if (sha256(bytes) !== r.sha256) { retrievalFailure = { role, kind: 'permanent', code: 'fetched_file_changed', message: 'The saved report does not match the fetcher\'s SHA-256.' }; break; }
    const stored = await storeReport(bytes, storeOpts);
    reports[role] = { bytes, sha256: r.sha256, source: 'fetched', requestedUtc: r.requested_utc, receivedUtc: r.received_utc, alreadyStored: stored.alreadyStored };
  }
  if (retrievalFailure) {
    const reason = retrievalFailure.kind === 'temporary' ? 'retrieval_temporary' : 'retrieval_permanent';
    let failedRunId: string | null = null;
    try {
      failedRunId = await recordFailedAttempt(sb as any, { userId: config.ownerUserId, broker: 'IBKR', portfolioIds: config.portfolios.map((p) => p.id),
        reportSha256: reports.v2?.sha256 ?? null, code: reason, message: `The ${retrievalFailure.role} report could not be retrieved (${retrievalFailure.code}).`,
        details: { attemptId, retrievalFailure: { role: retrievalFailure.role, kind: retrievalFailure.kind, code: retrievalFailure.code } }, now: new Date() });
    } catch (e) { out.push(`(The failed attempt could not be recorded: ${(e as Error).message})`); }
    const n = notificationFor([reason]);
    const sent = notify(n, null);
    const rec = { kind: 'ibkr_auto_run', version: 1, mode: 'auto', stage: 'retrieval', attemptId, startedAtUtc: startedAt.toISOString(), finishedAtUtc: new Date().toISOString(),
      outcome: 'stopped', reasons: [reason], retrievalFailure, failedRunId, notification: n, preflight: { outcome: pre.outcome, summary: pre.summary } };
    const recordFile = writeRecord(rec, { notificationResult: sent });
    await writeStatus('retrieval_failed', [reason], null, false, null, n?.timing === 'prompt');
    logLine({ attemptId, finishedAtUtc: rec.finishedAtUtc, mode: 'auto', stage: 'retrieval', outcome: 'stopped', reasons: [reason], notification: sent, record: path.basename(recordFile) });
    out.push(`Retrieval failed: ${retrievalFailure.role} ${retrievalFailure.kind} ${retrievalFailure.code}: ${retrievalFailure.message}`, `Notification: ${sent}`, `Record: ${recordFile}`);
    console.log(out.join('\n'));
    process.exit(EXIT.stop);
  }

  // ---- 4. the attempt
  const rec = await ibkrAutoAttempt({
    supabase: sb as any, scope, now: new Date(), attemptId, store: storeOpts,
    v2: reports.v2!, control: reports.control!, previous: previousObserve(path.join(stateDir, 'observe-log.jsonl')),
    beforeCommit: (info) => {
      if (state.inflight) throw new Error(`an earlier in-flight run (${state.inflight.runId}) is not settled`);
      state.inflight = { ...info, writtenAtUtc: new Date().toISOString() };
      saveState();
    },
    insertionHold: releasing ? { mode: 'release', planFingerprint: releasePlan! } : config.holdNewRows ? { mode: 'hold' } : undefined,
  });
  // Step 6 hold bookkeeping: record a new hold; clear it once the approved release imported (or found nothing new).
  if (rec.hold) {
    state.hold = { ...rec.hold, heldAtUtc: new Date().toISOString(), attemptId };
    state.history.push({ atUtc: state.hold.heldAtUtc, event: `held ${rec.hold.newRows} new row(s): v2 ${rec.hold.v2Sha256.slice(0, 12)}, plan ${rec.hold.planFingerprint.slice(0, 12)}` });
    state.history = state.history.slice(-50);
    saveState();
  } else if (releasing && (rec.outcome === 'imported' || rec.outcome === 'nothing_new')) {
    state.history.push({ atUtc: new Date().toISOString(), event: `hold released: run ${rec.commit?.runId}, ${rec.outcome}` });
    state.history = state.history.slice(-50);
    state.hold = null;
    saveState();
  }
  // The import page's "Preview latest retrieved report" (as in observe mode; a release re-uses the held report, already the latest).
  const v2r = rec.observe?.reports?.v2;
  if (!releasing && v2r?.from && v2r.to && v2r.generated) {
    await writeLatestRetrieved({
      kind: 'ibkr-v2', sha256: reports.v2!.sha256, receivedAtUtc: reports.v2!.receivedUtc,
      retrieval: v2r.retrieval === 'fresh' || v2r.retrieval === 're_served' ? v2r.retrieval : 'unknown',
      generated: v2r.generated, period: { from: v2r.from, to: v2r.to }, attemptId, ownerUserId: config.ownerUserId,
    }, storeOpts);
  }
  const inflightAfter = await settleInflight();
  const projectionPassed = rec.observe?.reconciliation?.status === 'ok' && !!rec.reconciliationDate;
  await writeStatus(rec.outcome, rec.reasons, rec.reconciliationDate, projectionPassed,
    { v2Sha256: reports.v2!.sha256, controlSha256: reports.control!.sha256, receivedAtUtc: reports.control!.receivedUtc.replace(/\.\d{1,3}Z$/, 'Z') },
    rec.notification?.timing === 'prompt' && rec.outcome !== 'imported' && rec.outcome !== 'nothing_new');
  const sent = notify(rec.notification, rec.binding?.reconciliationDate ?? null);
  const recordFile = writeRecord(rec, { preflight: { outcome: pre.outcome, summary: pre.summary, recovery: pre.recovery, skip: pre.skip }, inflight: inflightAfter, notificationResult: sent });
  const residuals: Record<string, Record<string, string>> = {};
  for (const r of rec.observe?.residuals ?? []) (residuals[r.portfolio] ??= {})[r.currency] = r.residual;
  logLine({ attemptId, finishedAtUtc: rec.finishedAtUtc, mode: 'auto', stage: 'attempt', outcome: rec.outcome, reasons: rec.reasons,
    reconciliationDate: rec.reconciliationDate, runId: rec.commit?.runId ?? null, commit: rec.commit ? { status: rec.commit.status, code: rec.commit.code, counts: rec.commit.counts } : null,
    binding: rec.binding ? { status: rec.binding.status, reconciliationDate: rec.binding.reconciliationDate, equalsProjection: rec.binding.equalsProjection?.ok ?? null } : null,
    bindingDeferred: rec.bindingDeferred, pause: rec.pause, failedRunId: rec.failedRunId, residuals,
    v2: { sha256: reports.v2!.sha256, retrieval: v2r?.retrieval ?? null }, control: { sha256: reports.control!.sha256, retrieval: rec.observe?.reports?.control?.retrieval ?? null },
    inflight: inflightAfter, notification: sent, record: path.basename(recordFile) });

  out.push(`Reports: v2 ${reports.v2!.sha256.slice(0, 12)} (${v2r?.retrieval ?? '?'}), control ${reports.control!.sha256.slice(0, 12)} (${rec.observe?.reports?.control?.retrieval ?? '?'})`);
  if (rec.reconciliationDate) out.push(`Reconciliation date D: ${rec.reconciliationDate}`);
  for (const g of rec.observe?.gates ?? []) out.push(`  [${g.result === 'pass' ? 'PASS' : g.result === 'fail' ? 'FAIL' : ' -- '}] ${g.name}: ${g.detail}`);
  if (rec.commit) out.push(`Commit: run ${rec.commit.runId}: ${rec.commit.status}${rec.commit.code ? ` (${rec.commit.code})` : ''}${rec.commit.counts ? ` ${JSON.stringify(rec.commit.counts)}` : ''}`);
  if (rec.binding) out.push(`Binding reconciliation: ${rec.binding.status} as at ${rec.binding.reconciliationDate}; equal to projection: ${rec.binding.equalsProjection?.ok ?? 'n/a'}`);
  if (rec.bindingDeferred) out.push(`No binding reconciliation: ${rec.bindingDeferred}`);
  if (rec.pause) out.push(`Pause: ${rec.pause.requested}: ${rec.pause.result}`);
  if (rec.hold) out.push(`HELD for review: ${rec.hold.newRows} new row(s) ${JSON.stringify(rec.hold.newRowTypes)}; v2 SHA-256 ${rec.hold.v2Sha256}; plan fingerprint ${rec.hold.planFingerprint}`);
  out.push(`OUTCOME: ${rec.outcome} — ${rec.summary}`, `In-flight record: ${inflightAfter}`, `Notification: ${sent}`, `Record: ${recordFile}`);
  console.log(out.join('\n'));
  process.exit(exitFor(rec.outcome));
}

main().catch((e) => { console.error(`AUTO RUN CRASHED: ${String((e as Error)?.message ?? e)}`); process.exit(EXIT_CRASH); });
