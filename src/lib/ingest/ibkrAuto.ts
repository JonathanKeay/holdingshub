// IBKR automation, AUTO mode (broker ingestion step 4, Step 5;
// docs/BROKER-INGESTION-DESIGN.md §17). DEV only until separately approved.
//
// Not a second pipeline: an automatic attempt is the Step 3 observe attempt
// (scope, held runs, pause, ledger fingerprint, the unchanged projected
// reconciliation, every gate) followed, only when it would import or record
// nothing new, by the SAME confirm as a manual import (confirmIbkrAutomated →
// confirmIngest → ingest_commit, read-back) and a BINDING reconciliation of
// the stored data. The accounting engine, planner, reconciliation rules and
// commit checks are unchanged.
//
// Safeguards (user refinements, 2026-12-22):
//   - Atomic pause and data guard: ingest_commit refuses, under the owner
//     lock, if automation is paused, if a pause/resume was recorded after the
//     check, or if the ledger fingerprint differs from the one the projection
//     used (migration 20261222090000). So the projection is still valid at
//     the moment of commit, including changes that would not alter the plan.
//   - Binding only on the data exactly as committed: the ledger fingerprint
//     must equal the commit's recorded "after" value, before and after the
//     binding read. If the data changed in between, the run stays UNBOUND
//     (no binding, no "last reconciled" date, no further automatic import).
//   - Recovery first (preflight): every unbound automated run is finished and
//     reconciled against ITS OWN stored reports, as at its own attempt time,
//     before anything else. If its data has changed since the commit, its
//     rows must still read back exactly as committed and the whole ledger must
//     reconcile with those reports (the projection comparison then does not
//     apply and is recorded as such). Until a recovery succeeds, no attempt
//     imports anything.
//   - Skip rule: an OK binding for the expected completed reporting date or
//     later, on a control report generated today, and an unchanged ledger
//     fingerprint.
//   - Notifications: conditions that need the owner at once; retryable ones
//     only after the day's final attempt (the caller sends; see automationRuns).
//
// Writes (service-role client): the automated run (via confirmIngest), its
// binding (write-once), failed-attempt runs, and job pauses
// (automation_decisions). Everything else is read through the read-only client.

import type { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import { readOnlyClient, confirmIbkrAutomated } from '@/lib/ingest/ibkrImport';
import { observeIbkr, maskAccountNumbers, reportHeader, type ObserveScope, type ObserveReportInput, type ObserveRecord, type PreviousObserve } from '@/lib/ingest/ibkrObserve';
import { bindingIbkrReconciliation } from '@/lib/ingest/ibkrReconciliation';
import { dataFingerprint, type LedgerFigures } from '@/lib/ingest/ledgerProjection';
import { readPauseState, readApprovedItems, recordPause } from '@/lib/ingest/automationDecisions';
import { expireAbandonedRuns, resumeTransfers, verifyRunReadBack, type RunRecord, type RunOutcome } from '@/lib/ingest/commit';
import { readStoredReport, type StoreOptions } from '@/lib/ingest/reportStore';
import { ibkrToday } from '@/lib/ingest/adapters/ibkrTime';
import {
  IBKR_RECONCILIATION_START, IBKR_APPROVED_ITEMS, withAppApprovals, parseAppApprovedItem,
  type IbkrReconciliationStart, type IbkrApprovedItems,
} from '@/lib/ingest/adapters/ibkrReconcilingItems';
import {
  recordBinding, recordFailedAttempt, unboundAutomatedRuns, startedAutomatedRuns, latestOkBinding, skipDecision,
  notificationFor, readLedger, SUCCESS_RUN_STATUSES,
  type BindingRecord, type Notification, type SkipDecision,
} from '@/lib/ingest/automationRuns';

const RUN_COLUMNS = 'id, user_id, broker, origin, portfolio_ids, status, report_sha256, coverage_from, coverage_to, complete_through, coverage_source, plan_fingerprint, counts, transfer_transaction_ids, reconciliation, error_code, error_message, created_at, finished_at';

export type AutoOutcome = 'proceed' | 'skipped' | 'imported' | 'nothing_new' | 'paused' | 'stopped';

/** What the job records about the automatic stage of an attempt (one file per attempt). No account numbers. */
export type AutoRecord = {
  kind: 'ibkr_auto_run'; version: 1; mode: 'auto'; stage: 'preflight' | 'attempt';
  attemptId: string; startedAtUtc: string; finishedAtUtc: string;
  outcome: AutoOutcome; reasons: string[]; summary: string;
  reconciliationDate: string | null;
  recovery: RecoveryResult[];
  skip: SkipDecision | null;
  observe: ObserveRecord | null;
  commit: { runId: string; status: string; code: string | null; message: string | null; counts?: Record<string, unknown> } | null;
  /** The binding reconciliation written by this attempt (on its own run). */
  binding: BindingRecord | null;
  /** Why no binding was written although the run committed (the run stays unbound until recovered). */
  bindingDeferred: string | null;
  failedRunId: string | null;
  pause: { requested: string; recorded: boolean; decisionId: string | null; result: string } | null;
  notification: Notification | null;
  /** The run id written to the job's in-flight file before the commit (null: no commit attempted). */
  inflightRunId: string | null;
  /** Step 6: new transactions held for the owner's review before the first genuine automatic insertion (nothing imported). */
  hold: InsertionHold | null;
};

/**
 * Step 6 one-time hold (approved 2026-12-22): until the first genuine automatic
 * insertion has been watched, an attempt that would insert rows imports nothing
 * and records exactly which report and plan it found. The owner reviews that
 * report's preview (SHA-256 and plan fingerprint shown under Technical); a
 * release attempt then uses exactly those stored reports and must re-plan to
 * exactly the approved fingerprint, or nothing is imported.
 */
export type InsertionHold = {
  v2Sha256: string; controlSha256: string; planFingerprint: string; newRows: number; newRowTypes: Record<string, number>;
  reconciliationDate: string; requestedUtc: { v2: string | null; control: string | null }; receivedUtc: { v2: string | null; control: string | null };
};
export type InsertionHoldMode = { mode: 'hold' } | { mode: 'release'; planFingerprint: string };

export type RecoveryResult = {
  runId: string; statusBefore: string; statusAfter: string | null;
  result: 'bound' | 'stopped'; code: string | null; message: string | null;
  binding: BindingRecord | null; pause: AutoRecord['pause'];
};

type Common = {
  supabase: SupabaseClient; scope: ObserveScope; now: Date; attemptId: string;
  start?: IbkrReconciliationStart; approved?: IbkrApprovedItems; store?: StoreOptions;
};

// ---------------------------------------------------------------- helpers

function newRecord(stage: AutoRecord['stage'], c: Common): AutoRecord {
  return {
    kind: 'ibkr_auto_run', version: 1, mode: 'auto', stage, attemptId: c.attemptId, startedAtUtc: c.now.toISOString(), finishedAtUtc: '',
    outcome: 'stopped', reasons: [], summary: '', reconciliationDate: null, recovery: [], skip: null, observe: null, commit: null,
    binding: null, bindingDeferred: null, failedRunId: null, pause: null, notification: null, inflightRunId: null, hold: null,
  };
}
function finish(r: AutoRecord): AutoRecord {
  r.finishedAtUtc = new Date().toISOString();
  return maskAccountNumbers(r);
}
const errText = (e: unknown) => String((e as Error)?.message ?? e);

function anchorFor(scope: ObserveScope, start: IbkrReconciliationStart) {
  const missing = scope.portfolios.filter((p) => !start.balances[p.importName]);
  if (missing.length > 0) throw new Error(`the starting point has no balances for ${missing.map((p) => p.importName).join(', ')}`);
  return { date: start.date, source: start.source, balances: Object.fromEntries(scope.portfolios.map((p) => [p.id, start.balances[p.importName]])) };
}

/** The reviewed approved items plus the owner's recorded approvals: exactly what the observe attempt uses. */
async function approvedFor(ro: SupabaseClient, ownerUserId: string, base: IbkrApprovedItems): Promise<IbkrApprovedItems> {
  const stored = (await readApprovedItems(ro, ownerUserId, 'IBKR')).map((x) => {
    const item = parseAppApprovedItem(x.item);
    if (!item) throw new Error('a stored reconciling-item approval is not valid');
    return { approvedAt: x.approvedAt, item };
  });
  return withAppApprovals(base, stored);
}

async function readRunRecord(sb: SupabaseClient, userId: string, runId: string): Promise<RunRecord | null> {
  const { data, error } = await sb.from('import_runs').select(RUN_COLUMNS).eq('id', runId).eq('user_id', userId).maybeSingle();
  if (error) throw new Error('The run could not be read.');
  return (data as RunRecord | null) ?? null;
}

/** A job pause, following exactly the decision the attempt saw. Never throws. */
async function jobPause(sb: SupabaseClient, ownerUserId: string, expectedHeadId: string | null, reasonCode: string, details: Record<string, unknown>): Promise<NonNullable<AutoRecord['pause']>> {
  try {
    const w = await recordPause(sb, { userId: ownerUserId, broker: 'IBKR', actor: 'job', reasonCode, details: maskAccountNumbers(details), expectedHeadId });
    if (w.ok === true) return { requested: reasonCode, recorded: true, decisionId: w.decision.id, result: 'recorded' };
    return { requested: reasonCode, recorded: false, decisionId: null, result: w.code === 'already_paused' ? 'already_paused' : `${w.code}: ${w.message}` };
  } catch (e) {
    return { requested: reasonCode, recorded: false, decisionId: null, result: `write_failed: ${errText(e)}` };
  }
}

type AutomationPayload = {
  kind: 'ibkr-automation'; version: 1; attemptId: string; attemptAtUtc: string;
  v2Sha256: string; controlSha256: string; reconciliationDate: string; controlGeneratedDate: string;
  planFingerprint: string; ledgerFingerprintChecked: string; decisionHeadId: string | null;
  start: { date: string; source: string }; projected: LedgerFigures;
};

function readPayload(run: RunRecord): AutomationPayload | null {
  const a = (run.reconciliation as { report?: { automation?: Record<string, unknown> } } | null)?.report?.automation;
  if (!a || a.kind !== 'ibkr-automation' || a.version !== 1) return null;
  for (const k of ['attemptId', 'attemptAtUtc', 'v2Sha256', 'controlSha256', 'reconciliationDate', 'controlGeneratedDate', 'planFingerprint']) {
    if (typeof a[k] !== 'string') return null;
  }
  const st = a.start as { date?: unknown } | undefined;
  if (!a.projected || typeof a.projected !== 'object' || !st || typeof st.date !== 'string') return null;
  return a as unknown as AutomationPayload;
}

// ---------------------------------------------------------------- binding

type BindResult =
  | { kind: 'bound'; binding: BindingRecord }
  | { kind: 'deferred'; code: string; message: string }
  | { kind: 'failed'; code: string; message: string };

/**
 * The binding reconciliation of one automated run (§17 step 9). The ledger
 * fingerprint is read before and after the reconciliation read and must be
 * identical. When it equals the run's committed "after" value the stored
 * figures must also equal the projection. When it does not:
 *   - in the attempt that committed: deferred (the run stays unbound);
 *   - in recovery: the run's rows must read back exactly as committed, and the
 *     reconciliation is made of the data as it now is (no projection comparison).
 * Only ok / mismatch / new_item are recorded (write-once).
 */
async function bindRun(a: {
  sb: SupabaseClient; scope: ObserveScope; run: RunRecord; payload: AutomationPayload; v2Bytes: Uint8Array; controlBytes: Uint8Array;
  attemptId: string; start: IbkrReconciliationStart; approvedBase: IbkrApprovedItems; recovered: boolean;
}): Promise<BindResult> {
  const ro = readOnlyClient(a.sb);
  const owner = a.scope.ownerUserId;
  const ids = a.scope.portfolios.map((p) => p.id);
  const ledger = readLedger(a.run);
  if (!ledger) return { kind: 'failed', code: 'recovery_failed', message: 'The run has no recorded ledger fingerprint, so it cannot be reconciled bindingly.' };
  if ([...a.run.portfolio_ids].sort().join(',') !== [...ids].sort().join(',')) {
    return { kind: 'failed', code: 'recovery_failed', message: 'The run\'s portfolios are not the configured portfolios.' };
  }
  const fp1 = await dataFingerprint(ro, owner, ids);
  const asCommitted = fp1.sha256 === ledger.after;
  let readBack: BindingRecord['readBack'] = null;
  if (!asCommitted) {
    if (!a.recovered) return { kind: 'deferred', code: 'data_changed_after_import', message: 'The data changed between the commit and the binding reconciliation; the run stays unreconciled until recovery.' };
    const rb = await verifyRunReadBack(a.sb, a.run);
    readBack = { ok: rb.available && rb.findings.length === 0, expectedRows: rb.expectedRows, findings: rb.findings.length };
    if (!readBack.ok) {
      return { kind: 'failed', code: 'recovery_failed',
        message: rb.available ? `The run's rows no longer read back exactly as committed (${rb.findings.length} finding(s)).` : 'The run\'s expected rows are not recorded, so it cannot be verified.' };
    }
  }
  const approved = await approvedFor(ro, owner, a.approvedBase);
  const b = await bindingIbkrReconciliation({
    supabase: a.sb, userId: owner, now: new Date(a.payload.attemptAtUtc), v2Bytes: a.v2Bytes, controlBytes: a.controlBytes,
    anchor: anchorFor(a.scope, a.start), approved, projected: asCommitted ? a.payload.projected : undefined,
  });
  const fp2 = await dataFingerprint(ro, owner, ids);
  if (fp2.sha256 !== fp1.sha256) {
    return { kind: 'deferred', code: a.recovered ? 'data_changed_during_recovery' : 'data_changed_after_import', message: 'The data changed during the binding reconciliation; the run stays unreconciled until recovery.' };
  }
  const status = b.status;
  if (!b.reconciliation || (status !== 'ok' && status !== 'mismatch' && status !== 'new_item')) {
    return { kind: 'failed', code: 'recovery_failed', message: `The binding reconciliation could not be completed (${b.stop?.code ?? status}${b.stop ? `: ${b.stop.message}` : ''}).` };
  }
  if (b.reconciliation.date !== a.payload.reconciliationDate) {
    return { kind: 'failed', code: 'recovery_failed', message: `The binding reconciliation date ${b.reconciliation.date} differs from the projection's ${a.payload.reconciliationDate}.` };
  }
  const residuals: Record<string, Record<string, string>> = {};
  const nameOf = new Map(a.scope.portfolios.map((p) => [p.id, p.importName]));
  for (const acc of b.reconciliation.accounts) {
    if (acc.part2) (residuals[nameOf.get(acc.portfolioId) ?? acc.portfolio] ??= {})[acc.part2.currency] = acc.part2.residual;
  }
  const binding: BindingRecord = maskAccountNumbers({
    version: 1, status, reconciliationDate: b.reconciliation.date, atUtc: new Date().toISOString(), attemptId: a.attemptId,
    recovered: a.recovered, ledgerFingerprint: fp1.sha256, dataAsCommitted: asCommitted,
    equalsProjection: asCommitted ? (b.bindingEqualsProjection ?? { ok: false, differences: ['no projection comparison was made'] }) : null,
    readBack, controlGeneratedDate: a.payload.controlGeneratedDate,
    reports: { v2Sha256: a.payload.v2Sha256, controlSha256: a.payload.controlSha256 },
    issues: b.reconciliation.issues.map((i) => ({ severity: i.severity, code: i.code, portfolio: i.portfolio })),
    residuals,
  });
  if (asCommitted && binding.equalsProjection && !binding.equalsProjection.ok && binding.status === 'ok') binding.status = 'mismatch'; // defence in depth
  const written = await recordBinding(a.sb, owner, a.run.id, binding);
  if (!written) return { kind: 'failed', code: 'recovery_failed', message: 'The binding reconciliation could not be recorded (the run changed or already has one).' };
  return { kind: 'bound', binding };
}

/** A job pause for a binding that did not reconcile. */
const pauseReasonFor = (status: string) => (status === 'new_item' ? 'new_reconciling_item' : 'reconciliation_mismatch');

// ---------------------------------------------------------------- preflight: recovery, then the skip rule

async function recoverRun(c: Common, run: RunRecord, headId: string | null): Promise<RecoveryResult> {
  const sb = c.supabase;
  const owner = c.scope.ownerUserId;
  const out: RecoveryResult = { runId: run.id, statusBefore: run.status, statusAfter: null, result: 'stopped', code: null, message: null, binding: null, pause: null };
  let current: RunRecord | null = run;
  if (run.status === 'committed' || run.status === 'transfers_pending') {
    const r: RunOutcome = await resumeTransfers({ supabase: sb, userId: owner, runId: run.id, reportSha256: run.report_sha256 ?? '', planFingerprint: run.plan_fingerprint ?? '' });
    current = await readRunRecord(sb, owner, run.id);
    out.statusAfter = current?.status ?? null;
    if (current?.status === 'held') return { ...out, code: 'held_run', message: 'The run was held when it was finished (read-back or transfer check).' };
    if (!current || (current.status !== 'complete' && current.status !== 'nothing_new')) {
      return { ...out, code: 'recovery_incomplete', message: `The run could not be finished yet (${r.code ?? r.status}).` };
    }
  }
  out.statusAfter = current.status;
  const payload = readPayload(current);
  if (!payload) return { ...out, code: 'recovery_failed', message: 'The run has no automation record (reports, attempt time, projection).' };
  let v2: Uint8Array; let control: Uint8Array;
  try {
    v2 = new Uint8Array(await readStoredReport({ sha256: payload.v2Sha256 }, c.store));
    control = new Uint8Array(await readStoredReport({ sha256: payload.controlSha256 }, c.store));
  } catch (e) {
    return { ...out, code: 'recovery_failed', message: `The run's stored reports could not be read (${errText(e)}).` };
  }
  const start = c.start ?? IBKR_RECONCILIATION_START;
  if (payload.start.date !== start.date) return { ...out, code: 'recovery_failed', message: 'The run was reconciled from a different starting point.' };
  const b = await bindRun({ sb, scope: c.scope, run: current, payload, v2Bytes: v2, controlBytes: control, attemptId: c.attemptId,
    start, approvedBase: c.approved ?? IBKR_APPROVED_ITEMS, recovered: true });
  if (b.kind !== 'bound') return { ...out, code: b.code, message: b.message };
  out.binding = b.binding;
  if (b.binding.status !== 'ok') {
    out.pause = await jobPause(sb, owner, headId, pauseReasonFor(b.binding.status),
      { attemptId: c.attemptId, runId: run.id, reconciliationDate: b.binding.reconciliationDate, recovered: true, issues: b.binding.issues.map((i) => i.code) });
    return { ...out, result: 'bound', code: pauseReasonFor(b.binding.status), message: `The run was reconciled on recovery: ${b.binding.status}. Automation is paused.` };
  }
  return { ...out, result: 'bound', code: null, message: `Reconciled on recovery as at ${b.binding.reconciliationDate}${b.binding.dataAsCommitted ? '' : ' (data changed since the commit; rows verified, no projection comparison)'}.` };
}

/**
 * Before retrieving anything: finish and reconcile every unbound automated
 * run (oldest first), then apply the skip rule. Outcome 'proceed' means: go
 * on to retrieve and attempt. Any recovery that does not succeed stops here
 * (nothing is imported until it does).
 */
export async function ibkrAutoPreflight(c: Common): Promise<AutoRecord> {
  const rec = newRecord('preflight', c);
  const sb = c.supabase;
  const ro = readOnlyClient(sb);
  const owner = c.scope.ownerUserId;
  const ids = c.scope.portfolios.map((p) => p.id);
  try {
    await expireAbandonedRuns(sb, owner, c.now.getTime());
    const started = await startedAutomatedRuns(ro, owner, 'IBKR');
    if (started.length > 0) {
      rec.reasons = ['run_in_progress'];
      rec.summary = `An automated run is still in progress (${started.map((r) => r.id).join(', ')}); nothing was attempted.`;
      rec.notification = notificationFor(rec.reasons);
      return finish(rec);
    }
    const pause = await readPauseState(ro, owner, 'IBKR');
    let headId = pause.head?.id ?? null;
    for (const run of await unboundAutomatedRuns(ro, owner, 'IBKR')) {
      const r = await recoverRun(c, run, headId);
      rec.recovery.push(r);
      if (r.pause?.decisionId) headId = r.pause.decisionId;
      if (r.result !== 'bound' || r.binding?.status !== 'ok') {
        rec.outcome = r.pause?.recorded || r.pause?.result === 'already_paused' ? 'paused' : 'stopped';
        rec.reasons = [r.code ?? 'recovery_failed'];
        rec.summary = `Recovery of automated run ${run.id}: ${r.message ?? r.code}. Nothing further was attempted.`;
        rec.reconciliationDate = r.binding?.reconciliationDate ?? null;
        rec.notification = notificationFor(rec.reasons);
        if (rec.notification === null && rec.outcome === 'stopped') rec.notification = { event: 'recovery_failed', timing: 'prompt' };
        try {
          rec.failedRunId = await recordFailedAttempt(sb, { userId: owner, broker: 'IBKR', portfolioIds: ids, code: rec.reasons[0], message: rec.summary,
            details: maskAccountNumbers({ attemptId: c.attemptId, stage: 'preflight', recoveredRun: run.id, reasons: rec.reasons }), now: c.now });
        } catch { /* recorded in the job's own record */ }
        return finish(rec);
      }
    }
    const latest = await latestOkBinding(ro, owner, 'IBKR');
    const fp = await dataFingerprint(ro, owner, ids);
    rec.skip = skipDecision(latest?.binding ?? null, ibkrToday(c.now), fp.sha256);
    rec.outcome = rec.skip.skip ? 'skipped' : 'proceed';
    rec.reconciliationDate = latest?.binding.reconciliationDate ?? null;
    rec.summary = rec.skip.skip ? `Skipped: ${rec.skip.reason}.` : `Proceed: ${rec.skip.reason}.`;
    return finish(rec);
  } catch (e) {
    rec.outcome = 'stopped';
    rec.reasons = ['attempt_error'];
    rec.summary = `The preflight failed: ${errText(e)}. Nothing was imported.`;
    rec.notification = notificationFor(rec.reasons);
    return finish(rec);
  }
}

// ---------------------------------------------------------------- the attempt

/**
 * One automatic attempt with the retrieved reports. `beforeCommit` must
 * durably record the run id (the job's in-flight file) before the commit;
 * if it throws, nothing is committed.
 */
export async function ibkrAutoAttempt(c: Common & {
  v2: ObserveReportInput; control: ObserveReportInput; previous?: PreviousObserve | null;
  beforeCommit: (info: { runId: string; attemptId: string; v2Sha256: string; controlSha256: string; planFingerprint: string }) => Promise<void> | void;
  /** Step 6: hold new rows for review, or release exactly the approved plan. Absent: neither. */
  insertionHold?: InsertionHoldMode;
}): Promise<AutoRecord> {
  const rec = newRecord('attempt', c);
  const sb = c.supabase;
  const ro = readOnlyClient(sb);
  const owner = c.scope.ownerUserId;
  const ids = c.scope.portfolios.map((p) => p.id);
  const start = c.start ?? IBKR_RECONCILIATION_START;
  const fail = async (reasons: string[], summary: string, reportSha256: string | null) => {
    rec.reasons = reasons; rec.summary = summary;
    try {
      rec.failedRunId = await recordFailedAttempt(sb, { userId: owner, broker: 'IBKR', portfolioIds: ids, reportSha256, code: reasons[0] ?? 'stopped', message: summary,
        details: maskAccountNumbers({ attemptId: c.attemptId, reasons, reconciliationDate: rec.reconciliationDate, v2Sha256: c.v2.sha256, controlSha256: c.control.sha256 }), now: c.now });
    } catch (e) { rec.summary += ` (The failed run could not be recorded: ${errText(e)}.)`; }
  };
  try {
    const pause = await readPauseState(ro, owner, 'IBKR');
    const headId = pause.head?.id ?? null;
    const lastOk = await latestOkBinding(ro, owner, 'IBKR');
    const obs = await observeIbkr({ supabase: sb, scope: c.scope, v2: c.v2, control: c.control, now: c.now, attemptId: c.attemptId,
      start, approved: c.approved, previous: c.previous ?? null, pauseState: pause, includeFigures: true });
    const figures = (obs as ObserveRecord & { figures?: LedgerFigures }).figures;
    delete (obs as { figures?: unknown }).figures;
    rec.observe = obs;
    rec.reconciliationDate = obs.reconciliationDate;
    const code = obs.proposedOutcome.code;
    const reasons = 'reasons' in obs.proposedOutcome ? [...obs.proposedOutcome.reasons] : [];
    // Specific causes behind the generic plan gate, for the notification.
    for (const h of [...(obs.plan?.holds ?? []), ...(obs.plan?.hardStops ?? [])]) if (h.startsWith('coverage_')) reasons.unshift(h);

    // While paused: retrieve and project, never commit; the pause itself was notified when recorded.
    if (obs.pause?.paused) {
      rec.outcome = 'paused';
      await fail(['automation_not_paused', ...reasons.filter((r) => r !== 'automation_not_paused')], 'Automation is paused: checked, nothing imported.', c.v2.sha256);
      rec.notification = null;
      return finish(rec);
    }
    if (code === 'would_pause' || reasons.includes('reconciliation_mismatch')) {
      const reason = code === 'would_pause' ? 'new_reconciling_item' : 'reconciliation_mismatch';
      await fail([reason, ...reasons.filter((r) => r !== reason)], `The pre-import reconciliation ${reason === 'new_reconciling_item' ? 'found a new reconciling item' : 'did not match'}: automation paused, nothing imported.`, c.v2.sha256);
      rec.pause = await jobPause(sb, owner, headId, reason, { attemptId: c.attemptId, stage: 'projection', reconciliationDate: obs.reconciliationDate, newItems: obs.newItems.map((i) => i.fingerprint) });
      rec.outcome = 'paused';
      rec.notification = notificationFor([reason]);
      return finish(rec);
    }
    if (code === 'would_stop') {
      rec.outcome = 'stopped';
      await fail(reasons, `Stopped before importing: ${reasons.join(', ')}. Nothing imported.`, c.v2.sha256);
      rec.notification = notificationFor(reasons);
      return finish(rec);
    }
    // §17: the reconciliation date never goes back before the last binding reconciliation.
    if (lastOk && obs.reconciliationDate && obs.reconciliationDate < lastOk.binding.reconciliationDate) {
      rec.outcome = 'stopped';
      await fail(['reports_not_aligned'], `The control report's date ${obs.reconciliationDate} is before the last binding reconciliation (${lastOk.binding.reconciliationDate}). Nothing imported.`, c.v2.sha256);
      rec.notification = notificationFor(rec.reasons);
      return finish(rec);
    }
    const fpChecked = obs.dataFingerprint.before;
    const header = reportHeader(c.control.bytes);
    if (!obs.plan || !figures || !obs.reconciliationDate || !fpChecked || obs.dataFingerprint.unchanged !== true || !header) {
      rec.outcome = 'stopped';
      await fail(['attempt_error'], 'The pre-import check did not produce a complete result. Nothing imported.', c.v2.sha256);
      rec.notification = notificationFor(rec.reasons);
      return finish(rec);
    }

    // ---- Step 6 one-time hold: nothing is imported until the owner has approved exactly this report and plan.
    if (c.insertionHold?.mode === 'hold' && obs.plan.newRows > 0) {
      rec.hold = {
        v2Sha256: c.v2.sha256, controlSha256: c.control.sha256, planFingerprint: obs.plan.fingerprint, newRows: obs.plan.newRows,
        newRowTypes: { ...obs.plan.newRowTypes }, reconciliationDate: obs.reconciliationDate,
        requestedUtc: { v2: c.v2.requestedUtc ?? null, control: c.control.requestedUtc ?? null },
        receivedUtc: { v2: c.v2.receivedUtc ?? null, control: c.control.receivedUtc ?? null },
      };
      rec.outcome = 'stopped';
      await fail(['insertion_hold'], `${obs.plan.newRows} new transaction(s) found and held for your review before the first automatic insertion. Nothing imported.`, c.v2.sha256);
      rec.notification = notificationFor(rec.reasons);
      return finish(rec);
    }
    if (c.insertionHold?.mode === 'release' && obs.plan.fingerprint !== c.insertionHold.planFingerprint) {
      rec.outcome = 'stopped';
      await fail(['hold_plan_changed'], 'The plan is no longer exactly the one approved (the data or the report changed). Nothing imported.', c.v2.sha256);
      rec.notification = notificationFor(rec.reasons);
      return finish(rec);
    }

    // ---- commit (§17 step 8): the in-flight record first, then the guarded confirm.
    const runId = randomUUID();
    await c.beforeCommit({ runId, attemptId: c.attemptId, v2Sha256: c.v2.sha256, controlSha256: c.control.sha256, planFingerprint: obs.plan.fingerprint });
    rec.inflightRunId = runId;
    const payload: AutomationPayload = {
      kind: 'ibkr-automation', version: 1, attemptId: c.attemptId, attemptAtUtc: c.now.toISOString(),
      v2Sha256: c.v2.sha256, controlSha256: c.control.sha256, reconciliationDate: obs.reconciliationDate, controlGeneratedDate: header.generated.slice(0, 10),
      planFingerprint: obs.plan.fingerprint, ledgerFingerprintChecked: fpChecked, decisionHeadId: headId,
      start: { date: start.date, source: start.source }, projected: figures,
    };
    const out = await confirmIbkrAutomated({ supabase: sb, userId: owner, now: c.now, runId, reportSha256: c.v2.sha256,
      approvedFingerprint: obs.plan.fingerprint, guard: { decisionHeadId: headId, ledgerFingerprint: fpChecked }, automation: payload as unknown as Record<string, unknown>, store: c.store });
    rec.commit = { runId, status: out.status, code: out.code, message: out.message, counts: out.counts };

    if (out.status === 'held') {
      rec.outcome = 'stopped'; rec.reasons = [out.code ?? 'readback_mismatch'];
      rec.summary = `The import was held (${out.code}): ${out.message}`;
      rec.notification = { event: 'held_run', timing: 'prompt' };
      return finish(rec);
    }
    if (out.status === 'refused') {
      rec.outcome = 'stopped';
      await fail([out.code ?? 'refused'], `The confirm was refused (${out.code}): ${out.message}`, c.v2.sha256);
      rec.notification = notificationFor(rec.reasons);
      return finish(rec);
    }
    if (out.status === 'failed') {
      rec.outcome = out.code === 'automation_paused' ? 'paused' : 'stopped';
      rec.reasons = [out.code ?? 'failed'];
      rec.summary = `Nothing was imported (${out.code}): ${out.message}`;
      rec.failedRunId = runId;
      rec.notification = notificationFor(rec.reasons);
      return finish(rec);
    }
    if (out.status !== 'complete' && out.status !== 'nothing_new') {
      // committed / transfers_pending / unknown / in_progress: recovered by the next attempt (same run id).
      rec.outcome = 'stopped'; rec.reasons = [out.status === 'unknown' ? 'status_unverified' : out.status === 'in_progress' ? 'in_progress' : 'recovery_incomplete'];
      rec.summary = `The run is ${out.status} (${out.code ?? ''}); the next attempt finishes and reconciles it before anything else.`;
      rec.notification = notificationFor(rec.reasons);
      return finish(rec);
    }

    // ---- binding reconciliation (§17 step 9) of the data exactly as committed.
    const run = await readRunRecord(sb, owner, runId);
    if (!run || !(SUCCESS_RUN_STATUSES as readonly string[]).includes(run.status)) {
      rec.outcome = 'stopped'; rec.reasons = ['status_unverified']; rec.summary = 'The committed run could not be read back for its binding reconciliation; the next attempt recovers it.';
      rec.notification = notificationFor(rec.reasons);
      return finish(rec);
    }
    const b = await bindRun({ sb, scope: c.scope, run, payload, v2Bytes: c.v2.bytes, controlBytes: c.control.bytes, attemptId: c.attemptId,
      start, approvedBase: c.approved ?? IBKR_APPROVED_ITEMS, recovered: false });
    if (b.kind === 'deferred') {
      rec.outcome = 'stopped'; rec.reasons = [b.code]; rec.bindingDeferred = b.message;
      rec.summary = `${out.status === 'complete' ? `Imported ${out.counts?.inserted ?? '?'} row(s)` : 'Recorded nothing new'}, but ${b.message.charAt(0).toLowerCase()}${b.message.slice(1)}`;
      rec.notification = notificationFor(rec.reasons);
      return finish(rec);
    }
    if (b.kind === 'failed') {
      rec.outcome = 'stopped'; rec.reasons = [b.code]; rec.bindingDeferred = b.message;
      rec.summary = `The binding reconciliation could not be recorded: ${b.message} The run stays unreconciled; automatic imports stop until it is recovered.`;
      rec.notification = notificationFor(rec.reasons);
      return finish(rec);
    }
    rec.binding = b.binding;
    if (b.binding.status !== 'ok') {
      const reason = pauseReasonFor(b.binding.status);
      rec.pause = await jobPause(sb, owner, headId, reason, { attemptId: c.attemptId, stage: 'binding', runId, reconciliationDate: b.binding.reconciliationDate, issues: b.binding.issues.map((i) => i.code) });
      rec.outcome = 'paused'; rec.reasons = [reason];
      rec.summary = `Imported, but the binding reconciliation is ${b.binding.status}: automation paused.`;
      rec.notification = notificationFor([reason]);
      return finish(rec);
    }
    rec.outcome = out.status === 'complete' ? 'imported' : 'nothing_new';
    rec.summary = out.status === 'complete'
      ? `Imported ${out.counts?.inserted ?? 0} row(s); reconciled as at ${b.binding.reconciliationDate} (equal to the projection).`
      : `No new transactions; reconciled as at ${b.binding.reconciliationDate}.`;
    rec.notification = { event: 'daily_success', timing: 'final' };
    return finish(rec);
  } catch (e) {
    rec.outcome = 'stopped';
    if (rec.inflightRunId) {
      rec.reasons = ['status_unverified'];
      rec.summary = `The attempt failed after the in-flight record (${errText(e)}); the next attempt recovers run ${rec.inflightRunId} before anything else.`;
    } else {
      await fail(['attempt_error'], `The attempt failed: ${errText(e)}. Nothing was imported.`, c.v2.sha256);
    }
    rec.notification = notificationFor(rec.reasons);
    return finish(rec);
  }
}
