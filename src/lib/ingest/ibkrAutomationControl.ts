// IBKR automation status, pause, resume and held-run resolution (broker
// ingestion step 4, Step 4; docs/BROKER-INGESTION-DESIGN.md §17).
//
// Server-side only. The caller (src/app/api/import-automation/route.ts) has
// verified the signed-in user with the auth server; every function here is
// scoped to that user id.
//
// Owner rule: automation information and controls exist only for the owner
// named in the job's status record (reportStore.ts readAutomationStatus).
// Anyone else gets exactly what they would get if no automation existed. Held
// runs are the user's own and are always shown to that user.
//
// No decision relies on an earlier result. A resume or a held-run resolution
// runs its verification NOW, on the current HoldingsHub data and the latest
// stored reports (re-verified by SHA-256), through the unchanged observe
// evaluation (read-only client), and records that evidence with the decision:
//
//   check     the projected reconciliation of the current data plus what an
//             import of the latest report would add, with the FINANCIAL gates
//             only (scope, reports, plan ready, no holds or review items,
//             engine self-check, projected reconciliation, data unchanged
//             during the check). The pause and held-run gates are what is
//             being released; the auto-mode-only gates (no adoption, no
//             security transfers) still apply to every automated import.
//   resume    the owner names the exact pause; the check must pass. When it
//             finds items needing approval, the owner must approve exactly
//             those items (by fingerprint, all of them) and the check must
//             then pass with them; approval and resume are one database row.
//   held run  re-verifies the run's cause: its rows read back exactly as
//             planned (only deleted transfer rows may be missing for a
//             transfer_row_deleted hold), no transfer record missing, and the
//             check above for portfolios in the automation's scope. Where a
//             financial check is needed but not available, resolution is
//             refused: a note alone never resolves a run.
//
// Nothing here imports, commits or confirms anything.

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { readAutomationStatus, readStoredReport, ReportStoreError, type AutomationStatus, type StoreOptions } from '@/lib/ingest/reportStore';
import { observeIbkr, type ObserveRecord, type Gate } from '@/lib/ingest/ibkrObserve';
import { readPauseState, recordPause, recordResume, recordHeldRunResolution, cleanNote, type Decision } from '@/lib/ingest/automationDecisions';
import { verifyRunReadBack, verifyRunTransfers } from '@/lib/ingest/commit';
import { reconciliationOverdue, ukDate } from '@/lib/ingest/automationCalendar';
import type { AppApprovedItem, IbkrReconciliationStart, IbkrApprovedItems } from '@/lib/ingest/adapters/ibkrReconcilingItems';

export type ControlContext = {
  supabase: SupabaseClient; userId: string; now: Date; store?: StoreOptions;
  /** Tests only: a synthetic starting point and reviewed items (default: the accepted production constants). */
  start?: IbkrReconciliationStart; approved?: IbkrApprovedItems;
};

// ---------------------------------------------------------------- the owner's status record

/** The job's status record if, and only if, it belongs to this user. Unsafe records are refused (logged) and treated as none. */
export async function ownerStatus(ctx: ControlContext): Promise<AutomationStatus | null> {
  let status: AutomationStatus | null;
  try { status = await readAutomationStatus(ctx.store); } catch (e) {
    if (!(e instanceof ReportStoreError)) throw e;
    console.error(`Automation status record refused (${e.code}): ${e.message}`);
    return null;
  }
  return status && status.ownerUserId === ctx.userId ? status : null;
}

// ---------------------------------------------------------------- binding reconciliations (run records)

/**
 * The latest BINDING reconciliation of the automation: an automated IBKR run
 * (complete or nothing new) whose record carries reconciliation.binding with
 * status 'ok' (written by auto mode, Step 5). Observe results never count.
 */
export async function lastBindingReconciliation(sb: SupabaseClient, userId: string): Promise<{ reconciliationDate: string; runId: string; atUtc: string } | null> {
  const { data, error } = await sb.from('import_runs').select('id, status, origin, broker, reconciliation, finished_at, created_at')
    .eq('user_id', userId).eq('broker', 'IBKR').eq('origin', 'automated').in('status', ['complete', 'nothing_new'])
    .order('created_at', { ascending: false }).limit(100);
  if (error || !Array.isArray(data)) throw new Error('The import runs could not be read.');
  let best: { reconciliationDate: string; runId: string; atUtc: string } | null = null;
  for (const r of data as { id: string; reconciliation: any; finished_at: string | null; created_at: string }[]) {
    const b = r.reconciliation?.binding;
    if (b?.status !== 'ok' || typeof b.reconciliationDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.reconciliationDate)) continue;
    if (!best || b.reconciliationDate > best.reconciliationDate) best = { reconciliationDate: b.reconciliationDate, runId: r.id, atUtc: r.finished_at ?? r.created_at };
  }
  return best;
}

// ---------------------------------------------------------------- held runs

export type HeldRunView = {
  id: string; broker: string; origin: string; portfolios: string[]; reasonCode: string | null; message: string | null; createdAt: string;
  details: { readbackProblems: string[]; transfersDeleted: number };
};

type RunRow = {
  id: string; user_id: string; broker: string; origin: string; status: string; portfolio_ids: string[]; error_code: string | null; error_message: string | null;
  reconciliation: any; transfer_transaction_ids: string[]; created_at: string;
};
const RUN_COLS = 'id, user_id, broker, origin, status, portfolio_ids, error_code, error_message, reconciliation, transfer_transaction_ids, created_at';

async function portfolioNames(sb: SupabaseClient, userId: string): Promise<Map<string, string>> {
  const { data, error } = await sb.from('portfolios').select('id, name').eq('user_id', userId);
  if (error || !Array.isArray(data)) throw new Error('The portfolios could not be read.');
  return new Map((data as { id: string; name: string }[]).map((p) => [p.id, p.name]));
}

export async function heldRuns(sb: SupabaseClient, userId: string): Promise<HeldRunView[]> {
  const { data, error } = await sb.from('import_runs').select(RUN_COLS).eq('user_id', userId).eq('status', 'held').order('created_at', { ascending: true });
  if (error || !Array.isArray(data)) throw new Error('The import runs could not be read.');
  if (data.length === 0) return [];
  const names = await portfolioNames(sb, userId);
  return (data as RunRow[]).map((r) => ({
    id: r.id, broker: r.broker, origin: r.origin, portfolios: (r.portfolio_ids ?? []).map((id) => names.get(id) ?? 'portfolio'),
    reasonCode: r.error_code, message: r.error_message, createdAt: r.created_at,
    details: {
      readbackProblems: Array.isArray(r.reconciliation?.readback?.problems) ? (r.reconciliation.readback.problems as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 20) : [],
      transfersDeleted: 0,
    },
  }));
}

// ---------------------------------------------------------------- overview and exceptions

export type ExceptionView = {
  kind: 'paused' | 'held_run' | 'attempt_failed' | 'overdue';
  tone: 'attention' | 'blocked';
  /** Machine-readable facts; the page words and formats them. */
  count?: number; since?: string; date?: string; reasonCode?: string;
};

export type PauseView = { id: string; actor: 'job' | 'owner'; reasonCode: string; note: string | null; at: string; details: Record<string, unknown> };

export type Overview = {
  automation: null | {
    mode: 'observe' | 'auto';
    portfolios: string[];
    paused: PauseView | null;
    /** The chain link the page saw: sent back with a pause. */
    headId: string | null;
    lastReconciled: { reconciliationDate: string; atUtc: string } | null;
    lastProjectionPassed: { reconciliationDate: string; atUtc: string } | null;
    lastAttempt: AutomationStatus['lastAttempt'];
    reportsReceivedAtUtc: string | null;
    overdue: { overdue: boolean; missed: number };
  };
  heldRuns: HeldRunView[];
  exceptions: ExceptionView[];
};

const SUCCESS_OUTCOMES = new Set(['would_import', 'would_record_nothing_new', 'imported', 'nothing_new']);
const SEPARATELY_SHOWN = new Set(['automation_not_paused', 'no_held_run']);

/** Whether the latest attempt is a failure to report: not a success, not only blocked by a pause or held run, and the day's attempts are over (or it needs the owner now: Step 5). */
export function attemptFailureToReport(a: AutomationStatus['lastAttempt'], now: Date): boolean {
  if (SUCCESS_OUTCOMES.has(a.outcome)) return false;
  if (a.reasons.length > 0 && a.reasons.every((r) => SEPARATELY_SHOWN.has(r))) return false;
  return a.finalOfDay || a.reportNow === true || ukDate(new Date(a.finishedAtUtc)) < ukDate(now);
}

const pauseView = (d: Decision): PauseView => ({ id: d.id, actor: d.actor, reasonCode: d.reason_code, note: d.note, at: d.created_at, details: d.details ?? {} });

export async function automationOverview(ctx: ControlContext): Promise<Overview> {
  const held = await heldRuns(ctx.supabase, ctx.userId);
  const exceptions: ExceptionView[] = [];
  const status = await ownerStatus(ctx);
  let automation: Overview['automation'] = null;
  if (status) {
    const pause = await readPauseState(ctx.supabase, ctx.userId, 'IBKR');
    const lastReconciled = await lastBindingReconciliation(ctx.supabase, ctx.userId);
    const overdue = status.mode === 'auto' ? reconciliationOverdue(lastReconciled?.reconciliationDate ?? null, ctx.now) : { overdue: false, missed: 0 };
    automation = {
      mode: status.mode, portfolios: status.scope.portfolios.map((p) => p.importName),
      paused: pause.paused ? pauseView(pause.paused) : null, headId: pause.head?.id ?? null,
      lastReconciled: lastReconciled ? { reconciliationDate: lastReconciled.reconciliationDate, atUtc: lastReconciled.atUtc } : null,
      lastProjectionPassed: status.lastProjectionPassed ? { reconciliationDate: status.lastProjectionPassed.reconciliationDate, atUtc: status.lastProjectionPassed.atUtc } : null,
      lastAttempt: status.lastAttempt, reportsReceivedAtUtc: status.reports?.receivedAtUtc ?? null, overdue,
    };
    if (pause.paused) exceptions.push({ kind: 'paused', tone: 'attention', since: pause.paused.created_at, reasonCode: pause.paused.reason_code });
    else if (attemptFailureToReport(status.lastAttempt, ctx.now)) exceptions.push({ kind: 'attempt_failed', tone: 'attention', since: status.lastAttempt.finishedAtUtc, reasonCode: status.lastAttempt.reasons[0] ?? status.lastAttempt.outcome });
    if (overdue.overdue) exceptions.push({ kind: 'overdue', tone: 'attention', date: lastReconciled?.reconciliationDate });
  }
  if (held.length > 0) exceptions.unshift({ kind: 'held_run', tone: 'blocked', count: held.length });
  return { automation, heldRuns: held, exceptions };
}

// ---------------------------------------------------------------- the check

export const FINANCIAL_GATES = ['scope', 'reports_prepared', 'plan_ready', 'no_holds_hard_stops_or_review_items', 'engine_self_check', 'projected_reconciliation', 'data_unchanged_during_attempt'] as const;

export type CheckResult = {
  passed: boolean;
  checkedAtUtc: string;
  reconciliationDate: string | null;
  reconciliationStatus: string | null;
  reports: { v2Sha256: string; controlSha256: string; receivedAtUtc: string };
  gates: Gate[];
  failures: { name: string; detail: string }[];
  newItems: AppApprovedItem[];
  /** Rows an import of the latest report would add (including rows that would be imported again). */
  newRows: number;
  newRowTypes: Record<string, number>;
  dataFingerprint: string | null;
};

export type CheckOutcome = { ok: true; check: CheckResult } | { ok: false; code: 'not_available' | 'no_reports' | 'report_unreadable'; message: string };

export function summariseCheck(r: ObserveRecord, reports: CheckResult['reports'], at: Date): CheckResult {
  const gates = r.gates.filter((g) => (FINANCIAL_GATES as readonly string[]).includes(g.name));
  const failures = gates.filter((g) => g.result !== 'pass').map((g) => ({ name: g.name, detail: g.detail }));
  if (r.stop?.code === 'attempt_error') failures.push({ name: 'attempt_error', detail: r.stop.message });
  const allPresent = FINANCIAL_GATES.every((n) => gates.some((g) => g.name === n));
  return {
    passed: allPresent && failures.length === 0 && r.reconciliation?.status === 'ok',
    checkedAtUtc: at.toISOString(), reconciliationDate: r.reconciliationDate, reconciliationStatus: r.reconciliation?.status ?? null,
    reports, gates: r.gates, failures, newItems: r.newItems,
    newRows: r.plan?.newRows ?? 0, newRowTypes: r.plan?.newRowTypes ?? {}, dataFingerprint: r.dataFingerprint.unchanged ? r.dataFingerprint.after : null,
  };
}

/** The live check (read-only): current data against the latest stored reports, with optional approvals under evaluation. */
export async function runCheck(ctx: ControlContext, opts: { evaluateApprovals?: AppApprovedItem[]; status?: AutomationStatus | null } = {}): Promise<CheckOutcome> {
  const status = opts.status !== undefined ? opts.status : await ownerStatus(ctx);
  if (!status) return { ok: false, code: 'not_available', message: 'No IBKR automation is set up for you.' };
  if (!status.reports) return { ok: false, code: 'no_reports', message: 'No retrieved reports are available to check against yet.' };
  let v2: Buffer; let control: Buffer;
  try {
    v2 = await readStoredReport({ sha256: status.reports.v2Sha256 }, ctx.store);
    control = await readStoredReport({ sha256: status.reports.controlSha256 }, ctx.store);
  } catch (e) {
    if (!(e instanceof ReportStoreError)) throw e;
    return { ok: false, code: 'report_unreadable', message: `The latest retrieved reports could not be read safely (${e.code}).` };
  }
  // Evaluated as at the retrieval: the broker's figures are as at its date D; HoldingsHub's are the current data.
  const record = await observeIbkr({
    supabase: ctx.supabase, scope: { ownerUserId: ctx.userId, portfolios: status.scope.portfolios },
    v2: { bytes: v2, sha256: status.reports.v2Sha256, source: 'file', fileName: null },
    control: { bytes: control, sha256: status.reports.controlSha256, source: 'file', fileName: null },
    now: new Date(status.reports.receivedAtUtc), attemptId: `check-${randomUUID()}`, evaluateApprovals: opts.evaluateApprovals,
    ...(ctx.start ? { start: ctx.start } : {}), ...(ctx.approved ? { approved: ctx.approved } : {}),
  });
  return { ok: true, check: summariseCheck(record, status.reports, ctx.now) };
}

const checkEvidence = (c: CheckResult) => ({
  checkedAtUtc: c.checkedAtUtc, reconciliationDate: c.reconciliationDate, reconciliationStatus: c.reconciliationStatus,
  reports: c.reports, dataFingerprint: c.dataFingerprint, gates: c.gates.map((g) => ({ name: g.name, result: g.result })),
});

// ---------------------------------------------------------------- pause and resume

export type ControlReply =
  | { ok: true; decisionId: string; check?: CheckResult }
  | { ok: false; code: string; message: string; check?: CheckResult; status: 400 | 404 | 409 | 422 | 500 };

const NOT_AVAILABLE: ControlReply = { ok: false, code: 'not_available', message: 'No IBKR automation is set up for you.', status: 404 };

/** The owner's manual pause. Takes effect for every later attempt; nothing else changes. */
export async function pauseAutomation(ctx: ControlContext, input: { note?: unknown; expectedHeadId: unknown }): Promise<ControlReply> {
  if (!(await ownerStatus(ctx))) return NOT_AVAILABLE;
  const expected = input.expectedHeadId === null ? null : typeof input.expectedHeadId === 'string' ? input.expectedHeadId : undefined;
  if (expected === undefined) return { ok: false, code: 'invalid', message: 'The automation state you reviewed is missing.', status: 400 };
  const note = cleanNote(input.note, false);
  if (note === undefined) return { ok: false, code: 'invalid', message: 'A note must be 1 to 1000 characters.', status: 400 };
  const w = await recordPause(ctx.supabase, { userId: ctx.userId, broker: 'IBKR', actor: 'owner', reasonCode: 'manual', note, details: { source: 'import page' }, expectedHeadId: expected });
  if (w.ok === false) return { ok: false, code: w.code, message: w.message, status: w.code === 'write_failed' ? 500 : w.code === 'invalid' ? 400 : 409 };
  return { ok: true, decisionId: w.decision.id };
}

/**
 * The owner's resume of exactly the pause they reviewed, verified NOW. With
 * items needing approval, `approve` must list exactly their fingerprints.
 */
export async function resumeAutomation(ctx: ControlContext, input: { pauseId: unknown; note: unknown; approve?: unknown }): Promise<ControlReply> {
  const status = await ownerStatus(ctx);
  if (!status) return NOT_AVAILABLE;
  if (typeof input.pauseId !== 'string') return { ok: false, code: 'invalid', message: 'The pause you reviewed is missing.', status: 400 };
  const note = cleanNote(input.note, true);
  if (!note) return { ok: false, code: 'invalid', message: 'A note of 1 to 1000 characters is required to resume.', status: 400 };
  const approve = input.approve === undefined ? [] : input.approve;
  if (!Array.isArray(approve) || !approve.every((x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x))) return { ok: false, code: 'invalid', message: 'Invalid item approvals.', status: 400 };
  const state = await readPauseState(ctx.supabase, ctx.userId, 'IBKR');
  if (!state.paused) return { ok: false, code: 'not_paused', message: 'Automation is not paused.', status: 409 };
  if (state.paused.id !== input.pauseId) return { ok: false, code: 'changed', message: 'The automation state changed meanwhile. Nothing was recorded; review it again.', status: 409 };

  const first = await runCheck(ctx, { status });
  if (first.ok === false) return { ok: false, code: first.code, message: `Resuming needs a check against the latest reports. ${first.message}`, status: 422 };
  let check = first.check;
  const found = check.newItems.map((i) => i.fingerprint).sort();
  const asked = [...new Set(approve as string[])].sort();
  if (found.length > 0 || asked.length > 0) {
    if (found.join(',') !== asked.join(',')) {
      return { ok: false, code: found.length === 0 ? 'nothing_to_approve' : 'approval_mismatch',
        message: found.length === 0 ? 'The check finds no item needing approval now. Nothing was recorded; review it again.'
          : 'The items needing approval are not exactly the ones you approved (they may have changed). Nothing was recorded; review them again.',
        check, status: 409 };
    }
    const second = await runCheck(ctx, { status, evaluateApprovals: check.newItems });
    if (second.ok === false) return { ok: false, code: second.code, message: second.message, status: 422 };
    if (second.check.reports.v2Sha256 !== check.reports.v2Sha256 || second.check.reports.controlSha256 !== check.reports.controlSha256) {
      return { ok: false, code: 'changed', message: 'Newer reports were retrieved during the check. Nothing was recorded; review it again.', status: 409 };
    }
    check = { ...second.check, newItems: check.newItems };
    if (!second.check.passed || second.check.newItems.length > 0) {
      return { ok: false, code: 'check_failed', message: 'Even with these items approved, the reconciliation does not pass. Automation stays paused.', check: second.check, status: 422 };
    }
  } else if (!check.passed) {
    return { ok: false, code: 'check_failed', message: 'The current data does not pass the reconciliation against the latest reports. Automation stays paused.', check, status: 422 };
  }
  const approvedItems = found.length > 0 ? first.check.newItems : undefined;
  const w = await recordResume(ctx.supabase, {
    userId: ctx.userId, broker: 'IBKR', pauseId: state.paused.id, reasonCode: approvedItems ? 'approved_items' : 'checked', note,
    details: { check: checkEvidence(check), ...(approvedItems ? { approvedItems } : {}) },
  });
  if (w.ok === false) return { ok: false, code: w.code, message: w.message, status: w.code === 'write_failed' ? 500 : 409 };
  return { ok: true, decisionId: w.decision.id, check };
}

// ---------------------------------------------------------------- held-run verification and resolution

export type VerificationItem = { name: 'run_state' | 'readback' | 'transfers' | 'reconciliation'; passed: boolean; detail: string };
export type HeldRunVerification =
  | { ok: true; runId: string; reasonCode: string | null; passed: boolean; items: VerificationItem[]; check: CheckResult | null; rowsToImportAgain: number }
  | { ok: false; code: 'not_found'; message: string; status: 404 };

const VERIFIABLE = new Set(['readback_mismatch', 'transfer_row_deleted']);

export async function verifyHeldRun(ctx: ControlContext, runId: unknown): Promise<HeldRunVerification> {
  const notFound = { ok: false as const, code: 'not_found' as const, message: 'No held import run with this id.', status: 404 as const };
  if (typeof runId !== 'string' || !/^[0-9a-f-]{36}$/i.test(runId)) return notFound;
  const { data, error } = await ctx.supabase.from('import_runs').select(RUN_COLS).eq('id', runId).eq('user_id', ctx.userId).maybeSingle();
  if (error) throw new Error('The import run could not be read.');
  const run = data as RunRow | null;
  if (!run || run.status !== 'held') return notFound;
  const items: VerificationItem[] = [];
  const reason = run.error_code;
  if (!reason || !VERIFIABLE.has(reason)) {
    items.push({ name: 'run_state', passed: false, detail: `A run held for "${reason ?? 'no reason'}" cannot be verified automatically, so it cannot be resolved here.` });
    return { ok: true, runId, reasonCode: reason, passed: false, items, check: null, rowsToImportAgain: 0 };
  }

  const transfers = await verifyRunTransfers(ctx.supabase, run);
  const rb = await verifyRunReadBack(ctx.supabase, run);
  if (!rb.available) {
    items.push({ name: 'readback', passed: false, detail: 'No expected rows were recorded for this run, so its rows cannot be re-verified.' });
  } else if (reason === 'readback_mismatch') {
    items.push({ name: 'readback', passed: rb.findings.length === 0,
      detail: rb.findings.length === 0 ? `All ${rb.expectedRows} rows now read back exactly as planned.`
        : `${rb.findings.length} of ${rb.expectedRows} rows still differ from the plan: ${rb.findings.slice(0, 5).map((f) => f.message).join(' ')}` });
  } else {
    const other = rb.findings.filter((f) => f.kind !== 'missing');
    const missing = rb.findings.length - other.length;
    const ok = other.length === 0 && missing <= transfers.deleted.length;
    items.push({ name: 'readback', passed: ok,
      detail: ok ? `Every other row reads back exactly as planned; ${missing} deleted transfer row(s) are missing.`
        : `${rb.findings.length} row(s) differ from the plan beyond the deleted transfer rows: ${rb.findings.slice(0, 5).map((f) => f.message).join(' ')}` });
  }
  items.push({ name: 'transfers', passed: transfers.unlinked.length === 0 && (reason === 'transfer_row_deleted' || transfers.deleted.length === 0),
    detail: transfers.unlinked.length > 0 ? `${transfers.unlinked.length} transfer row(s) still have no transfer record.`
      : reason !== 'transfer_row_deleted' && transfers.deleted.length > 0 ? `${transfers.deleted.length} transfer row(s) of this run were deleted.`
      : `Transfer rows: ${transfers.total - transfers.deleted.length} recorded, ${transfers.deleted.length} deleted.` });

  // Financial verification: available for the automation's own portfolios.
  const status = await ownerStatus(ctx);
  const scope = new Set(status?.scope.portfolios.map((p) => p.id) ?? []);
  const inScope = status !== null && run.portfolio_ids.length > 0 && run.portfolio_ids.every((id) => scope.has(id));
  let check: CheckResult | null = null;
  if (inScope) {
    const c = await runCheck(ctx, { status });
    if (c.ok === false) items.push({ name: 'reconciliation', passed: false, detail: c.message });
    else {
      check = c.check;
      items.push({ name: 'reconciliation', passed: c.check.passed,
        detail: c.check.passed ? `The current data, plus what the latest report would import, reconciles with IBKR as at ${c.check.reconciliationDate}.`
          : `The reconciliation against IBKR does not pass: ${c.check.failures.map((f) => `${f.name}: ${f.detail}`).join('; ') || c.check.reconciliationStatus}.` });
    }
  } else if (reason === 'transfer_row_deleted') {
    items.push({ name: 'reconciliation', passed: false, detail: 'The effect of the deleted rows can only be verified by a reconciliation with the broker, which is not available for these portfolios.' });
  }
  const passed = items.every((i) => i.passed);
  return { ok: true, runId, reasonCode: reason, passed, items, check, rowsToImportAgain: reason === 'transfer_row_deleted' ? transfers.deleted.length : 0 };
}

export async function resolveHeldRun(ctx: ControlContext, input: { runId: unknown; note: unknown }): Promise<ControlReply & { verification?: HeldRunVerification }> {
  const note = cleanNote(input.note, true);
  if (!note) return { ok: false, code: 'invalid', message: 'A note of 1 to 1000 characters is required.', status: 400 };
  const v = await verifyHeldRun(ctx, input.runId);
  if (v.ok === false) return { ok: false, code: v.code, message: v.message, status: 404 };
  if (!v.passed) return { ok: false, code: 'not_verified', message: 'The cause of this hold is not verified as corrected. Nothing was recorded.', verification: v, status: 422 };
  const w = await recordHeldRunResolution(ctx.supabase, {
    userId: ctx.userId, runId: v.runId, note,
    details: { verification: { items: v.items, check: v.check ? checkEvidence(v.check) : null, rowsToImportAgain: v.rowsToImportAgain } },
  });
  if (w.ok === false) return { ok: false, code: w.code, message: w.message, status: w.code === 'write_failed' ? 500 : w.code === 'invalid' ? 400 : 409 };
  return { ok: true, decisionId: w.decisionId, verification: v };
}
