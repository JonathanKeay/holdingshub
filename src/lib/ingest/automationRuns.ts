// Automated ingestion: run records, recovery, the skip rule and notification
// rules (broker ingestion step 4, Step 5; docs/BROKER-INGESTION-DESIGN.md §17).
// Broker-neutral: nothing here knows IBKR's reports (the IBKR attempt is
// src/lib/ingest/ibkrAuto.ts); Trading 212 will reuse it.
//
// Records, all on import_runs (no new table):
//   - an automated import is a normal run (origin 'automated'), committed by
//     confirmIngest with the automation guard; ingest_commit records the
//     ledger fingerprint before and after the commit (reconciliation.ledger);
//   - its BINDING reconciliation is written once, afterwards, as
//     reconciliation.binding (write-once: only while none is recorded);
//   - an automated attempt that stops before committing is a 'failed' run
//     with a reason code (no report needed).
// A run that committed but has no binding is UNBOUND: no further automated
// import is allowed until it has been recovered (ibkrAuto.ts). Only an 'ok'
// binding is a successful reconciliation (it alone moves the "last
// reconciled" date the import page and the overdue warning use).

import type { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import { nextBusinessDay } from '@/lib/ingest/plan';
import type { RunRecord } from '@/lib/ingest/commit';

export type AutomationBrokerCode = 'IBKR' | 'T212';
export const SUCCESS_RUN_STATUSES = ['committed', 'transfers_pending', 'complete', 'nothing_new'] as const;
const RUN_COLUMNS = 'id, user_id, broker, origin, portfolio_ids, status, report_sha256, coverage_from, coverage_to, complete_through, coverage_source, plan_fingerprint, counts, transfer_transaction_ids, reconciliation, error_code, error_message, created_at, finished_at';

// ---------------------------------------------------------------- dates

function addDays(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/**
 * The newest reporting date a report generated today can be complete for:
 * the last business day strictly before `today` (the broker's date), by the
 * calendar the planner and the overdue warning use (weekends, UK and US
 * market holidays excluded). Pure.
 */
export function expectedReportingDate(today: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error('expectedReportingDate: invalid date');
  let d = addDays(today, -15);
  for (let next = nextBusinessDay(d); next < today; next = nextBusinessDay(d)) d = next;
  return d;
}

// ---------------------------------------------------------------- binding record

export type BindingStatus = 'ok' | 'mismatch' | 'new_item';

/** What is written once on a run as reconciliation.binding. No account numbers. */
export type BindingRecord = {
  version: 1;
  status: BindingStatus;
  /** The reconciliation date D (the control report's date). */
  reconciliationDate: string;
  atUtc: string;
  attemptId: string;
  /** True when written by recovery (a later attempt), not by the attempt that committed. */
  recovered: boolean;
  /** The ledger fingerprint of the data reconciled (identical before and after the reconciliation read). */
  ledgerFingerprint: string;
  /** The data reconciled is exactly as the commit left it (ledger.after). */
  dataAsCommitted: boolean;
  /** Stored figures compared with the projection: only when dataAsCommitted (null otherwise: not applicable). */
  equalsProjection: { ok: boolean; differences: string[] } | null;
  /** Recovery of a run whose data has changed since: its rows must still read back exactly as committed. */
  readBack: { ok: boolean; expectedRows: number; findings: number } | null;
  /** The control report's generation date in the broker's time zone (the skip rule needs today's). */
  controlGeneratedDate: string;
  reports: { v2Sha256: string; controlSha256: string };
  issues: { severity: string; code: string; portfolio: string | null }[];
  /** Part 2 residuals (full, unrounded), per portfolio and currency. */
  residuals: Record<string, Record<string, string>>;
};

export function readBinding(run: { reconciliation?: unknown }): BindingRecord | null {
  const b = (run.reconciliation as { binding?: unknown } | null)?.binding;
  return b && typeof b === 'object' ? (b as BindingRecord) : null;
}
export function readLedger(run: { reconciliation?: unknown }): { before: string; after: string } | null {
  const l = (run.reconciliation as { ledger?: { before?: unknown; after?: unknown } } | null)?.ledger;
  return l && typeof l.before === 'string' && typeof l.after === 'string' ? { before: l.before, after: l.after } : null;
}

/**
 * Writes the binding reconciliation on an automated run, ONCE: only while the
 * run is in a successful status and has no binding yet. Returns false (and
 * writes nothing) otherwise. Single writer: the automation job, under its lock.
 */
export async function recordBinding(sb: SupabaseClient, userId: string, runId: string, binding: BindingRecord): Promise<boolean> {
  const { data: run, error } = await sb.from('import_runs').select(RUN_COLUMNS).eq('id', runId).eq('user_id', userId).maybeSingle();
  if (error || !run) throw new Error('The run could not be read to record its binding reconciliation.');
  const r = run as RunRecord;
  if (r.origin !== 'automated' || !(SUCCESS_RUN_STATUSES as readonly string[]).includes(r.status) || readBinding(r)) return false;
  const { data, error: e2 } = await sb.from('import_runs')
    .update({ reconciliation: { ...(r.reconciliation ?? {}), binding } })
    .eq('id', runId).eq('user_id', userId).eq('origin', 'automated').in('status', [...SUCCESS_RUN_STATUSES])
    .is('reconciliation->binding', null)
    .select('id');
  if (e2) throw new Error(`The binding reconciliation could not be recorded (${e2.message}).`);
  return (data ?? []).length === 1;
}

// ---------------------------------------------------------------- run queries

/** Automated runs of this owner and broker that committed (or recorded nothing new) and have no binding yet: oldest first. */
export async function unboundAutomatedRuns(sb: SupabaseClient, userId: string, broker: AutomationBrokerCode): Promise<RunRecord[]> {
  const { data, error } = await sb.from('import_runs').select(RUN_COLUMNS)
    .eq('user_id', userId).eq('broker', broker).eq('origin', 'automated').in('status', [...SUCCESS_RUN_STATUSES])
    .is('reconciliation->binding', null)
    .order('created_at', { ascending: true }).limit(50);
  if (error || !Array.isArray(data)) throw new Error('The automated runs could not be read.');
  // Defence in depth: the filter above must have done its job.
  return (data as RunRecord[]).filter((r) => !readBinding(r));
}

/** Automated runs of this owner and broker still 'started' (an attempt in progress, or interrupted before its commit). */
export async function startedAutomatedRuns(sb: SupabaseClient, userId: string, broker: AutomationBrokerCode): Promise<RunRecord[]> {
  const { data, error } = await sb.from('import_runs').select(RUN_COLUMNS)
    .eq('user_id', userId).eq('broker', broker).eq('origin', 'automated').eq('status', 'started');
  if (error || !Array.isArray(data)) throw new Error('The automated runs could not be read.');
  return data as RunRecord[];
}

/** The newest 'ok' binding of this owner and broker (by reconciliation date, then time), with its run. */
export async function latestOkBinding(sb: SupabaseClient, userId: string, broker: AutomationBrokerCode): Promise<{ runId: string; binding: BindingRecord } | null> {
  const { data, error } = await sb.from('import_runs').select('id, reconciliation, created_at')
    .eq('user_id', userId).eq('broker', broker).eq('origin', 'automated').in('status', ['complete', 'nothing_new'])
    .order('created_at', { ascending: false }).limit(100);
  if (error || !Array.isArray(data)) throw new Error('The automated runs could not be read.');
  let best: { runId: string; binding: BindingRecord } | null = null;
  for (const r of data as { id: string; reconciliation: { binding?: BindingRecord } | null }[]) {
    const b = r.reconciliation?.binding;
    if (b?.status !== 'ok' || typeof b.reconciliationDate !== 'string') continue;
    if (!best || b.reconciliationDate > best.binding.reconciliationDate
      || (b.reconciliationDate === best.binding.reconciliationDate && b.atUtc > best.binding.atUtc)) best = { runId: r.id, binding: b };
  }
  return best;
}

// ---------------------------------------------------------------- failed attempts

/** Records an automated attempt that stopped before (or instead of) committing, as a failed run. */
export async function recordFailedAttempt(sb: SupabaseClient, input: {
  userId: string; broker: AutomationBrokerCode; portfolioIds: string[]; reportSha256?: string | null;
  code: string; message: string; details: Record<string, unknown>; now: Date;
}): Promise<string> {
  const id = randomUUID();
  const { error } = await sb.from('import_runs').insert({
    id, user_id: input.userId, broker: input.broker, origin: 'automated', portfolio_ids: [...new Set(input.portfolioIds)].sort(),
    status: 'failed', report_sha256: input.reportSha256 ?? null,
    error_code: input.code.slice(0, 64), error_message: input.message.slice(0, 2000),
    reconciliation: { attempt: input.details }, finished_at: input.now.toISOString(),
  });
  if (error) throw new Error(`The failed attempt could not be recorded (${error.message}).`);
  return id;
}

// ---------------------------------------------------------------- skip rule

export type SkipDecision = { skip: boolean; reason: string; expectedDate: string };

/**
 * §17 step 3 (refined 2026-12-22): today is done, and an attempt is skipped,
 * only if the newest OK binding reconciliation
 *   - is for the expected completed reporting date or later,
 *   - rests on a control report generated today (broker's date), and
 *   - the current ledger fingerprint equals the one it reconciled.
 * Anything else: attempt. Pure.
 */
export function skipDecision(latest: BindingRecord | null, today: string, currentFingerprint: string): SkipDecision {
  const expectedDate = expectedReportingDate(today);
  if (!latest) return { skip: false, reason: 'no successful binding reconciliation yet', expectedDate };
  if (latest.status !== 'ok') return { skip: false, reason: 'the latest binding reconciliation is not OK', expectedDate };
  if (latest.reconciliationDate < expectedDate) return { skip: false, reason: `the latest binding reconciliation is for ${latest.reconciliationDate}, before the expected ${expectedDate}`, expectedDate };
  if (latest.controlGeneratedDate !== today) return { skip: false, reason: `the latest binding reconciliation rests on a control report generated on ${latest.controlGeneratedDate}, not today`, expectedDate };
  if (latest.ledgerFingerprint !== currentFingerprint) return { skip: false, reason: 'the data has changed since the latest binding reconciliation', expectedDate };
  return { skip: true, reason: `reconciled as at ${latest.reconciliationDate} today and the data is unchanged since`, expectedDate };
}

// ---------------------------------------------------------------- notifications

/** Events of tools/notify/pushover_notify.py's catalogue. */
export type NotifyEvent =
  | 'action_new_asset' | 'action_review' | 'action_transfer' | 'retrieval_failed' | 'access_rejected' | 'report_refused'
  | 'reports_not_aligned' | 'coverage_gap' | 'reconciliation_mismatch' | 'new_reconciling_item' | 'held_run'
  | 'attempt_failed' | 'recovery_failed' | 'daily_success';
/** prompt: needs the owner, sent at once. final: retryable, sent only after the day's final attempt. */
export type NotifyTiming = 'prompt' | 'final';
export type Notification = { event: NotifyEvent; timing: NotifyTiming };

/** Retryable conditions: a later attempt can succeed without the owner doing anything. */
const FINAL: Record<string, NotifyEvent> = {
  retrieval_temporary: 'retrieval_failed',
  reports_not_aligned: 'reports_not_aligned',
  data_unchanged_during_attempt: 'attempt_failed',
  data_changed_after_import: 'attempt_failed',
  data_changed_during_recovery: 'attempt_failed',
  ledger_changed: 'attempt_failed',
  automation_state_changed: 'attempt_failed',
  stale_plan: 'attempt_failed',
  run_in_progress: 'attempt_failed',
  recovery_incomplete: 'attempt_failed',
  attempt_error: 'attempt_failed',
  status_unverified: 'attempt_failed',
  in_progress: 'attempt_failed',
  readback_failed: 'attempt_failed',
  // PostgreSQL deadlock / serialisation failure: the database rolled the commit back; a later attempt retries.
  '40P01': 'attempt_failed',
  '40001': 'attempt_failed',
};
/** Conditions that need the owner: sent at once. */
const PROMPT: Record<string, NotifyEvent> = {
  retrieval_permanent: 'access_rejected',
  reconciliation_mismatch: 'reconciliation_mismatch',
  new_reconciling_item: 'new_reconciling_item',
  reconciliation_invalid: 'report_refused',
  report_refused: 'report_refused',
  no_held_run: 'held_run',
  held_run: 'held_run',
  readback_mismatch: 'held_run',
  transfer_row_deleted: 'held_run',
  portfolio_held: 'held_run',
  needs_assets: 'action_new_asset',
  no_security_transfers: 'action_transfer',
  coverage_gap: 'coverage_gap',
  no_holds_hard_stops_or_review_items: 'action_review',
  only_already_imported_new_or_deferred: 'action_review',
  plan_ready: 'action_review',
  plan_not_ready: 'action_review',
  scope: 'attempt_failed',
  engine_self_check: 'attempt_failed',
  self_check_failed: 'attempt_failed',
  recovery_failed: 'recovery_failed',
  // Step 6 one-time hold: new transactions await the owner's review (reminded once a day while pending).
  insertion_hold: 'action_review',
  insertion_hold_pending: 'action_review',
  hold_plan_changed: 'action_review',
};
/** Already notified when the pause was recorded (or shown as the pause itself): no message. */
const SILENT = new Set(['automation_paused', 'automation_not_paused']);

/**
 * The notification for an attempt that did not succeed, from its reason codes
 * (the first that maps wins; a prompt condition outranks a retryable one).
 * Unknown codes are treated as needing the owner. Pure.
 */
export function notificationFor(reasons: string[]): Notification | null {
  const rs = reasons.filter((r) => !SILENT.has(r));
  if (rs.length === 0) return null;
  for (const r of rs) {
    const key = r.startsWith('IBKR.') || r.startsWith('T212.') ? 'report_refused' : r.startsWith('coverage_') ? 'coverage_gap' : r;
    if (PROMPT[key]) return { event: PROMPT[key], timing: 'prompt' };
  }
  for (const r of rs) if (FINAL[r]) return { event: FINAL[r], timing: 'final' };
  return { event: 'attempt_failed', timing: 'prompt' };
}
