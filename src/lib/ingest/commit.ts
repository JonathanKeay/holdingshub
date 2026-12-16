// Broker ingestion: commit and run handling (Phase 1, batch 3b;
// docs/BROKER-INGESTION-DESIGN.md §5, §6, §15).
//
// Server-side only (service-role client). Executes an approved plan from the
// 3a planner (src/lib/ingest/plan.ts) through the database's ingest_commit,
// and keeps the import_runs record of each attempt:
//
//   confirmIngest    record the run -> rework the plan from current data and
//                    check it against the approved fingerprint -> ingest_commit
//                    -> transfer records -> complete | transfers_pending | held
//                    (held: a transfer row was deleted before its record was made)
//   resumeTransfers  only the transfer records still missing; never commits again
//   importPositions  latest complete-through date, from successful runs only
//
// Safety rules (each pinned by tests):
//   - A run id is bound to its owner, broker, origin, portfolios, report
//     SHA-256, covered period and approved plan fingerprint. A repeated
//     confirm with the same id acts on that run and never starts a second
//     one; a confirm or resume whose binding differs is refused untouched.
//   - Nothing is written unless the reworked plan is 'ready' and has exactly
//     the approved fingerprint.
//   - When ingest_commit's reply is lost or is an error, the run is marked
//     failed only if it is still 'started' (ingest_commit locks the run first,
//     so an in-flight commit either finishes before this or is then refused).
//     The persisted status is then READ BACK and is the only thing acted on.
//   - A run is never completed while one of its transfer rows has been
//     deleted: it is held for review, and confirms for its portfolios are
//     refused until that is resolved (no silent re-import).
//   - Only 'complete' and 'nothing_new' runs with a recorded, consistent
//     covered period move the import position (the database also refuses a
//     successful status without one).
//
// Reused unchanged: planIngest, ingest_commit, processImportedTransfers and
// filterAlreadyLinkedTransactionIds. The financial values written are the
// plan's own; this module adds only created_at (the CSV import's rule: 1 ms
// apart, in plan order) and the row-level duplicate counts that ingest_commit
// re-checks under its lock.

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  planIngest, canonicalNumber, isIsoDate, addDays, BROKERS,
  type Broker, type Coverage, type ExistingTransaction, type IngestPlan, type NewRow,
  type PortfolioContext, type ReportRow,
} from '@/lib/ingest/plan';
import {
  processImportedTransfers, filterAlreadyLinkedTransactionIds, type InsertedTxnForTransfer,
} from '@/lib/transferImportIntegration';

// ---------------------------------------------------------------- types

export const RUN_STATUSES = ['started', 'held', 'failed', 'committed', 'transfers_pending', 'complete', 'nothing_new'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export type CoverageSource = 'broker_request' | 'report_metadata' | 'file_name' | 'user_stated';
export type Origin = 'manual' | 'automated';

/** A run left 'started' longer than this is treated as abandoned and marked failed. */
export const RUN_TIMEOUT_MS = 10 * 60 * 1000;

/** Statuses after which the commit has happened (transactions are in the database). */
const COMMITTED_STATUSES: RunStatus[] = ['committed', 'transfers_pending', 'complete', 'nothing_new'];
/** The only statuses that move the successful import position. */
const POSITION_STATUSES: RunStatus[] = ['complete', 'nothing_new'];

export type RunRecord = {
  id: string;
  user_id: string;
  broker: string;
  origin: string;
  portfolio_ids: string[];
  status: RunStatus;
  report_sha256: string | null;
  coverage_from: string | null;
  coverage_to: string | null;
  complete_through: string | null;
  coverage_source: string | null;
  plan_fingerprint: string | null;
  counts: Record<string, unknown>;
  transfer_transaction_ids: string[];
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  finished_at: string | null;
};

export type ConfirmInput = {
  supabase: SupabaseClient;
  /** The authenticated user. */
  userId: string;
  /** Issued at preview and sent back with confirm: the idempotency handle. */
  runId: string;
  /** The fingerprint of the plan the user approved at preview. */
  approvedFingerprint: string;
  origin: Origin;
  broker: Broker;
  coverage: Coverage;
  coverageSource: CoverageSource;
  /** Every portfolio of the run (the same list the preview planned with). */
  portfolioIds: string[];
  /** The adapter's rows, exactly as at preview. */
  rows: ReportRow[];
  report: { sha256: string; filename?: string | null; path?: string | null };
  /** Clock, for tests. */
  now?: () => number;
};

export type ResumeInput = {
  supabase: SupabaseClient;
  userId: string;
  runId: string;
  reportSha256: string;
  planFingerprint: string;
};

export type RunOutcome = {
  runId: string;
  /**
   * The run's persisted status, as read back from the database. Also:
   * 'refused'     nothing was done (invalid request, or the run id belongs to a different owner, report or plan);
   * 'in_progress' another request is working on this run;
   * 'unknown'     the database could not be read; nothing further was done. Retry with the same run id.
   */
  status: RunStatus | 'refused' | 'in_progress' | 'unknown';
  code: string | null;
  message: string | null;
  counts?: Record<string, unknown>;
  /** Security TIN/TOT rows of the run still without a transfer record. */
  transfersMissing?: string[];
  /** Security TIN/TOT rows of the run deleted before their transfer record was created (the run is then held). */
  transfersDeleted?: string[];
  transferErrors?: { transactionId: string; error: string }[];
};

export class IngestError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'IngestError';
  }
}

// ---------------------------------------------------------------- small helpers

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const PAGE = 1000;
const IN_CHUNK = 200;
const RUN_COLUMNS = 'id, user_id, broker, origin, portfolio_ids, status, report_sha256, coverage_from, coverage_to, complete_through, coverage_source, plan_fingerprint, counts, transfer_transaction_ids, error_code, error_message, created_at, finished_at';
const TX_COLUMNS = 'id, portfolio_id, asset_id, type, date, created_at, quantity, price, fee, cash_value, cash_ccy, settle_value, settle_ccy, cash_fx_to_portfolio, split_factor, notes, source_key';

const sortedUnique = (xs: string[]) => [...new Set(xs)].sort();
const sameSet = (a: string[], b: string[]) => {
  const x = sortedUnique(a); const y = sortedUnique(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
};
function chunks<T>(xs: T[], n = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}
const outcome = (runId: string, status: RunOutcome['status'], code: string | null, message: string | null): RunOutcome =>
  ({ runId, status, code, message });
const fromRun = (run: RunRecord, extra: Partial<RunOutcome> = {}): RunOutcome =>
  ({ runId: run.id, status: run.status, code: run.error_code, message: run.error_message, counts: run.counts, ...extra });

/** A stored transaction date (timestamptz at UTC midnight) as the planner's plain date. Anything else is passed through, and the planner stops on it. */
export function toPlainDate(v: string | null): string {
  if (v === null) return v as unknown as string;
  if (isIsoDate(v)) return v;
  const m = /^(\d{4}-\d{2}-\d{2})[T ]00:00:00(?:\.0+)?(?:Z|\+00(?::?00)?)$/.exec(v);
  return m ? m[1] : v;
}

/** Every row of a query, page by page (PostgREST returns at most 1000 at a time). */
export async function selectAll<T>(build: () => any): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().order('id').range(from, from + PAGE - 1);
    if (error) throw new IngestError('read_failed', error.message);
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < PAGE) return out;
  }
}

async function readRun(sb: SupabaseClient, runId: string): Promise<RunRecord | null> {
  const { data, error } = await sb.from('import_runs').select(RUN_COLUMNS).eq('id', runId).maybeSingle();
  if (error) throw new IngestError('read_failed', error.message);
  return (data as RunRecord | null) ?? null;
}

// ---------------------------------------------------------------- plan context

/**
 * Everything the planner needs about the run's portfolios, read from the
 * database. Refuses (IngestError 'foreign_portfolio') unless every portfolio
 * exists and belongs to the user.
 */
export async function loadPlanContext(
  sb: SupabaseClient, userId: string, portfolioIds: string[],
): Promise<{ portfolios: PortfolioContext[]; keysInOtherPortfolios: { portfolio_id: string; source_key: string }[] }> {
  const pids = sortedUnique(portfolioIds);
  const { data: owned, error } = await sb.from('portfolios').select('id, user_id, ingest_baseline').eq('user_id', userId);
  if (error) throw new IngestError('read_failed', error.message);
  const ownedById = new Map((owned ?? []).map((p: any) => [p.id as string, p]));
  if (pids.length === 0 || pids.some((id) => !ownedById.has(id))) {
    throw new IngestError('foreign_portfolio', 'A portfolio of this run does not exist or does not belong to this user.');
  }

  const existing = await selectAll<any>(() => sb.from('transactions').select(TX_COLUMNS).in('portfolio_id', pids));
  const totIds = existing.filter((t) => String(t.type).toUpperCase() === 'TOT').map((t) => t.id as string);
  const totWithTransfer = new Set<string>();
  for (const part of chunks(totIds)) {
    const { data, error: e } = await sb.from('transfers').select('out_transaction_id').in('out_transaction_id', part);
    if (e) throw new IngestError('read_failed', e.message);
    for (const r of data ?? []) totWithTransfer.add((r as any).out_transaction_id);
  }
  const acks = await selectAll<any>(() => sb.from('import_acknowledgements').select('id, portfolio_id, source_key').in('portfolio_id', pids));
  const positions = await importPositions(sb, userId, pids);

  const others = [...ownedById.keys()].filter((id) => !pids.includes(id));
  const keysInOtherPortfolios = others.length === 0 ? [] : (await selectAll<any>(() =>
    sb.from('transactions').select('id, portfolio_id, source_key').in('portfolio_id', others).not('source_key', 'is', null)))
    .map((r) => ({ portfolio_id: r.portfolio_id as string, source_key: r.source_key as string }));

  const portfolios: PortfolioContext[] = pids.map((pid) => ({
    portfolioId: pid,
    baseline: (ownedById.get(pid) as any).ingest_baseline ?? null,
    lastCompleteThrough: positions[pid] ?? null,
    acknowledgedKeys: acks.filter((a) => a.portfolio_id === pid).map((a) => a.source_key as string),
    existing: existing.filter((t) => t.portfolio_id === pid).map((t): ExistingTransaction => ({
      id: t.id, portfolio_id: t.portfolio_id, asset_id: t.asset_id, type: t.type, date: toPlainDate(t.date),
      quantity: t.quantity, price: t.price, fee: t.fee, cash_value: t.cash_value, cash_ccy: t.cash_ccy,
      settle_value: t.settle_value, settle_ccy: t.settle_ccy, cash_fx_to_portfolio: t.cash_fx_to_portfolio,
      split_factor: t.split_factor, notes: t.notes, source_key: t.source_key, created_at: t.created_at,
      hasTransferRecord: totWithTransfer.has(t.id),
    })),
  }));
  return { portfolios, keysInOtherPortfolios };
}

// ---------------------------------------------------------------- import position

/** True when a run's recorded covered period is complete and consistent (the same rule as the database check). */
export function hasValidCoverage(r: Pick<RunRecord, 'coverage_from' | 'coverage_to' | 'complete_through' | 'coverage_source' | 'plan_fingerprint'>): boolean {
  return isIsoDate(r.coverage_from) && isIsoDate(r.coverage_to) && isIsoDate(r.complete_through) &&
    !!r.coverage_source && !!r.plan_fingerprint &&
    r.coverage_from! <= r.coverage_to! && r.complete_through! <= r.coverage_to! &&
    r.complete_through! >= addDays(r.coverage_from!, -1);
}

/**
 * The successful import position of each portfolio: the latest complete-through
 * date of this user's 'complete' or 'nothing_new' runs that include it and have
 * a valid covered period. Failed, started, held, committed and
 * transfers-pending runs never count. null when there is none.
 */
export async function importPositions(sb: SupabaseClient, userId: string, portfolioIds: string[]): Promise<Record<string, string | null>> {
  const pids = sortedUnique(portfolioIds);
  const out: Record<string, string | null> = Object.fromEntries(pids.map((p) => [p, null]));
  if (pids.length === 0) return out;
  const runs = await selectAll<RunRecord>(() => sb.from('import_runs').select(RUN_COLUMNS)
    .eq('user_id', userId).in('status', POSITION_STATUSES).overlaps('portfolio_ids', pids));
  for (const r of runs) {
    if (r.user_id !== userId || !POSITION_STATUSES.includes(r.status) || !hasValidCoverage(r)) continue;
    for (const pid of r.portfolio_ids ?? []) {
      if (pid in out && (out[pid] === null || r.complete_through! > out[pid]!)) out[pid] = r.complete_through;
    }
  }
  return out;
}

// ---------------------------------------------------------------- run status changes

/**
 * Marks this user's runs left 'started' for longer than RUN_TIMEOUT_MS as
 * failed ('abandoned'). Safe at any time: an in-flight commit holds its run's
 * row lock, so this waits for it and then no longer matches it.
 */
export async function expireAbandonedRuns(sb: SupabaseClient, userId: string, nowMs: number = Date.now()): Promise<number> {
  const cutoff = new Date(nowMs - RUN_TIMEOUT_MS).toISOString();
  const { data, error } = await sb.from('import_runs')
    .update({ status: 'failed', error_code: 'abandoned', error_message: 'The run did not finish and was marked failed. Nothing was written by it.', finished_at: new Date(nowMs).toISOString() })
    .eq('user_id', userId).eq('status', 'started').lt('created_at', cutoff)
    .select('id');
  if (error) throw new IngestError('write_failed', error.message);
  return (data ?? []).length;
}

/** started -> failed, only if still started. Never assumed to have worked: callers read the status back. */
async function markFailedIfStarted(sb: SupabaseClient, userId: string, runId: string, code: string, message: string): Promise<void> {
  await sb.from('import_runs')
    .update({ status: 'failed', error_code: code, error_message: message.slice(0, 2000), finished_at: new Date().toISOString() })
    .eq('id', runId).eq('user_id', userId).eq('status', 'started');
}

/** Fails a run that has not committed, then reports its persisted status. */
async function failRun(sb: SupabaseClient, userId: string, runId: string, code: string, message: string): Promise<RunOutcome> {
  try {
    await markFailedIfStarted(sb, userId, runId, code, message);
    const run = await readRun(sb, runId);
    if (!run || run.user_id !== userId) return outcome(runId, 'unknown', 'status_unverified', 'The run could not be read back.');
    return fromRun(run);
  } catch (e) {
    return outcome(runId, 'unknown', 'status_unverified', String((e as Error).message ?? e));
  }
}

// ---------------------------------------------------------------- binding

type Binding = {
  userId: string; broker: string; origin: string; portfolioIds: string[]; reportSha256: string;
  planFingerprint: string; coverage: Coverage; coverageSource: string;
};

function bindingMatches(run: RunRecord, b: Binding): boolean {
  return run.user_id === b.userId && run.broker === b.broker && run.origin === b.origin &&
    sameSet(run.portfolio_ids ?? [], b.portfolioIds) && run.report_sha256 === b.reportSha256 &&
    run.plan_fingerprint === b.planFingerprint && run.coverage_from === b.coverage.from &&
    run.coverage_to === b.coverage.to && run.complete_through === b.coverage.completeThrough &&
    run.coverage_source === b.coverageSource;
}

const REFUSED_MISMATCH = (runId: string) => outcome(runId, 'refused', 'run_mismatch',
  'This run id belongs to a different owner, report or plan. Nothing was done.');

// ---------------------------------------------------------------- commit rows

/** ingest_commit's p_rows: the plan's new rows in plan order, each with its own created_at (1 ms apart, as the CSV import does). */
export function buildCommitRows(newRows: NewRow[], baseTimeMs: number) {
  return newRows.map((r, i) => ({
    portfolio_id: r.portfolio_id, asset_id: r.asset_id, type: r.type, date: r.date,
    created_at: new Date(baseTimeMs + i).toISOString(),
    quantity: r.quantity, price: r.price, fee: r.fee, cash_value: r.cash_value, cash_ccy: r.cash_ccy,
    settle_value: r.settle_value, settle_ccy: r.settle_ccy, cash_fx_to_portfolio: r.cash_fx_to_portfolio,
    notes: r.notes, split_factor: r.split_factor, source_key: r.source_key,
  }));
}

/**
 * ingest_commit's p_expected_identical: for each new row, how many stored
 * transactions of its portfolio have the same asset, type, date, quantity,
 * price, fee and cash value (ingest_commit's comparison). Re-counted under the
 * lock; any change since the context was read refuses the commit.
 */
export function expectedIdenticalCounts(newRows: NewRow[], portfolios: PortfolioContext[]): number[] {
  const sig = (t: { asset_id: string | null; type: string; date: string; quantity: any; price: any; fee: any; cash_value: any }) =>
    JSON.stringify([t.asset_id ?? null, t.type, t.date, canonicalNumber(t.quantity), canonicalNumber(t.price),
      canonicalNumber(t.fee), canonicalNumber(t.cash_value)]);
  const counts = new Map<string, number>();
  for (const p of portfolios) for (const t of p.existing) {
    const k = `${p.portfolioId}\u0000${sig(t)}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return newRows.map((r) => counts.get(`${r.portfolio_id}\u0000${sig(r)}`) ?? 0);
}

// ---------------------------------------------------------------- confirm

function invalidConfirm(i: ConfirmInput): string | null {
  if (!UUID_RE.test(i.userId ?? '')) return 'user id';
  if (!UUID_RE.test(i.runId ?? '')) return 'run id';
  if (!i.approvedFingerprint) return 'approved fingerprint';
  if (!(BROKERS as readonly string[]).includes(i.broker)) return 'broker';
  if (i.origin !== 'manual' && i.origin !== 'automated') return 'origin';
  if (!['broker_request', 'report_metadata', 'file_name', 'user_stated'].includes(i.coverageSource)) return 'coverage source';
  if (!i.coverage || !isIsoDate(i.coverage.from) || !isIsoDate(i.coverage.to) || !isIsoDate(i.coverage.completeThrough)) return 'covered period';
  if (!Array.isArray(i.portfolioIds) || i.portfolioIds.length === 0 || i.portfolioIds.some((p) => !UUID_RE.test(p))) return 'portfolios';
  if (!SHA256_RE.test(i.report?.sha256 ?? '')) return 'report SHA-256';
  if (!Array.isArray(i.rows)) return 'rows';
  return null;
}

/**
 * Executes an approved plan. Returns the run's persisted outcome; never throws
 * for database problems (they become the run's failure, or 'unknown').
 */
export async function confirmIngest(input: ConfirmInput): Promise<RunOutcome> {
  const sb = input.supabase;
  const bad = invalidConfirm(input);
  if (bad) return outcome(input.runId, 'refused', 'invalid_request', `Invalid ${bad}. Nothing was done.`);
  const nowMs = (input.now ?? Date.now)();
  const binding: Binding = {
    userId: input.userId, broker: input.broker, origin: input.origin, portfolioIds: input.portfolioIds,
    reportSha256: input.report.sha256, planFingerprint: input.approvedFingerprint,
    coverage: input.coverage, coverageSource: input.coverageSource,
  };

  try {
    await expireAbandonedRuns(sb, input.userId, nowMs);
  } catch (e) {
    return outcome(input.runId, 'unknown', 'status_unverified', String((e as Error).message ?? e));
  }

  // 1. Record the run (or find it again: the run id is the idempotency handle).
  const { error: insertError } = await sb.from('import_runs').insert({
    id: input.runId, user_id: input.userId, broker: input.broker, origin: input.origin,
    portfolio_ids: sortedUnique(input.portfolioIds), status: 'started',
    report_sha256: input.report.sha256, report_filename: input.report.filename ?? null, report_path: input.report.path ?? null,
    coverage_from: input.coverage.from, coverage_to: input.coverage.to, complete_through: input.coverage.completeThrough,
    coverage_source: input.coverageSource, plan_fingerprint: input.approvedFingerprint,
  });
  if (insertError) {
    // Already recorded (a repeat), or the reply was lost: act on what is stored.
    let run: RunRecord | null;
    try { run = await readRun(sb, input.runId); } catch (e) {
      return outcome(input.runId, 'unknown', 'status_unverified', String((e as Error).message ?? e));
    }
    if (!run) return outcome(input.runId, 'refused', 'run_not_recorded', `The run could not be recorded: ${insertError.message}`);
    if (!bindingMatches(run, binding)) return REFUSED_MISMATCH(input.runId);
    if (insertError.code !== '23505') {
      // Our own insert landed although its reply said otherwise: carry on with it.
      if (run.status !== 'started' || Date.parse(run.created_at) < nowMs - RUN_TIMEOUT_MS) return continueExisting(sb, input.userId, run);
    } else {
      return continueExisting(sb, input.userId, run);
    }
  }

  // 2. No confirm while an earlier run of these portfolios is held for review
  //    (e.g. a transfer row deleted after import): re-importing could
  //    silently re-create what was deliberately removed.
  try {
    const { data: heldRuns, error } = await sb.from('import_runs').select('id')
      .eq('user_id', input.userId).eq('status', 'held').overlaps('portfolio_ids', sortedUnique(input.portfolioIds));
    if (error) throw new IngestError('read_failed', error.message);
    if ((heldRuns ?? []).some((r: any) => r.id !== input.runId)) {
      return failRun(sb, input.userId, input.runId, 'portfolio_held',
        'An earlier import run of this portfolio is held for review. Nothing was written; resolve that run first.');
    }
  } catch (e) {
    return failRun(sb, input.userId, input.runId, e instanceof IngestError ? e.code : 'context_failed', String((e as Error).message ?? e));
  }

  // 3. Rework the plan from current data; it must be ready and identical.
  let ctx: Awaited<ReturnType<typeof loadPlanContext>>;
  let plan: IngestPlan;
  try {
    ctx = await loadPlanContext(sb, input.userId, input.portfolioIds);
    plan = planIngest({ broker: input.broker, coverage: input.coverage, rows: input.rows,
      portfolios: ctx.portfolios, keysInOtherPortfolios: ctx.keysInOtherPortfolios });
  } catch (e) {
    const code = e instanceof IngestError ? e.code : 'context_failed';
    return failRun(sb, input.userId, input.runId, code, String((e as Error).message ?? e));
  }
  if (plan.fingerprint !== input.approvedFingerprint) {
    return failRun(sb, input.userId, input.runId, 'stale_plan',
      'The data has changed since the preview, so the plan differs from the one approved. Nothing was written; preview again.');
  }
  if (plan.status !== 'ready') {
    return failRun(sb, input.userId, input.runId, 'plan_not_ready',
      `The plan is ${plan.status}, not ready. Nothing was written.`);
  }

  // 4. Commit: one database transaction, all or nothing.
  let rpcError: { code?: string; message?: string } | null = null;
  try {
    const { error } = await sb.rpc('ingest_commit', {
      p_user_id: input.userId,
      p_rows: buildCommitRows(plan.newRows, nowMs),
      p_adoptions: plan.adoptions,
      p_expected_identical: expectedIdenticalCounts(plan.newRows, ctx.portfolios),
      p_run_id: input.runId,
    });
    rpcError = error ?? null;
  } catch (e) {
    rpcError = { code: 'no_response', message: String((e as Error).message ?? e) };
  }
  if (rpcError) return recoverAfterCommitError(sb, input.userId, input.runId, rpcError);

  // 5. Transfers, from the run record.
  return finishFromStoredRun(sb, input.userId, input.runId);
}

/**
 * After an error or a lost reply from ingest_commit: fail the run if (and only
 * if) it is still started, then read the persisted status back and act only
 * on that. A commit that did land is carried on to its transfers.
 */
async function recoverAfterCommitError(
  sb: SupabaseClient, userId: string, runId: string, err: { code?: string; message?: string },
): Promise<RunOutcome> {
  const code = err.code || 'no_response';
  const message = err.message || 'No reply from the database.';
  try { await markFailedIfStarted(sb, userId, runId, code, message); } catch { /* the read below decides */ }
  let run: RunRecord | null;
  try { run = await readRun(sb, runId); } catch (e) {
    return outcome(runId, 'unknown', 'status_unverified', `Commit reply lost and the run could not be read back: ${String((e as Error).message ?? e)}`);
  }
  if (!run || run.user_id !== userId) return outcome(runId, 'unknown', 'status_unverified', 'The run could not be read back.');
  if (COMMITTED_STATUSES.includes(run.status)) return continueExisting(sb, userId, run);
  if (run.status === 'failed') return fromRun(run);
  return outcome(runId, 'unknown', 'status_unverified', `The run is still ${run.status}.`);
}

async function finishFromStoredRun(sb: SupabaseClient, userId: string, runId: string): Promise<RunOutcome> {
  let run: RunRecord | null;
  try { run = await readRun(sb, runId); } catch (e) {
    return outcome(runId, 'unknown', 'status_unverified', String((e as Error).message ?? e));
  }
  if (!run || run.user_id !== userId) return outcome(runId, 'unknown', 'status_unverified', 'The run could not be read back.');
  return continueExisting(sb, userId, run);
}

/** Acts on a run already bound to this request, according to its persisted status. */
async function continueExisting(sb: SupabaseClient, userId: string, run: RunRecord): Promise<RunOutcome> {
  switch (run.status) {
    case 'committed':
    case 'transfers_pending':
      return finishTransfers(sb, userId, run);
    case 'started':
      return outcome(run.id, 'in_progress', 'in_progress', 'This run is still being processed. Try again shortly with the same run id.');
    case 'nothing_new':
      if (!run.finished_at) {
        await sb.from('import_runs').update({ finished_at: new Date().toISOString() })
          .eq('id', run.id).eq('user_id', userId).eq('status', 'nothing_new').is('finished_at', null);
      }
      return fromRun(run);
    default:
      return fromRun(run); // complete, nothing_new, failed, held: final
  }
}

// ---------------------------------------------------------------- transfers

/**
 * Records the transfer for every security TIN/TOT of a committed run that
 * still has none (the existing processImportedTransfers), then verifies by
 * query: complete when every such row has one; otherwise transfers_pending.
 * If any such row has been DELETED before its transfer record was created,
 * the run is held for review instead (never completed automatically): a held
 * run does not move the import position, is never committed again, and
 * blocks further confirms for its portfolios (see confirmIngest), so a retry
 * cannot silently re-create the deleted transaction. Never touches transactions.
 */
async function finishTransfers(sb: SupabaseClient, userId: string, run: RunRecord): Promise<RunOutcome> {
  const ids = sortedUnique(run.transfer_transaction_ids ?? []);
  let transferErrors: { transactionId: string; error: string }[] = [];
  try {
    const remaining = filterAlreadyLinkedTransactionIds(ids, await linkedIds(sb, ids));
    if (remaining.length > 0) {
      const rows: InsertedTxnForTransfer[] = [];
      for (const part of chunks(remaining)) {
        const { data, error } = await sb.from('transactions')
          .select('id, portfolio_id, asset_id, type, quantity, date, notes').in('id', part);
        if (error) throw new IngestError('read_failed', error.message);
        rows.push(...((data ?? []) as InsertedTxnForTransfer[]));
      }
      if (rows.some((r) => !(run.portfolio_ids ?? []).includes(r.portfolio_id))) {
        throw new IngestError('run_mismatch', 'A recorded transfer row is outside the run\'s portfolios.');
      }
      const assetIds = sortedUnique(rows.map((r) => r.asset_id).filter(Boolean));
      const tickers: Record<string, string> = {};
      for (const part of chunks(assetIds)) {
        const { data, error } = await sb.from('assets').select('id, ticker').in('id', part);
        if (error) throw new IngestError('read_failed', error.message);
        for (const a of data ?? []) tickers[(a as any).id] = (a as any).ticker;
      }
      if (rows.length > 0) {
        try {
          const res = await processImportedTransfers(sb, rows, tickers, userId);
          transferErrors = res.errors;
        } catch (e) {
          transferErrors = [{ transactionId: 'unknown', error: String((e as Error).message ?? e) }];
        }
      }
    }

    // Verify by query: rows that still exist and have no transfer record.
    const stillExisting: string[] = [];
    for (const part of chunks(ids)) {
      const { data, error } = await sb.from('transactions').select('id').in('id', part);
      if (error) throw new IngestError('read_failed', error.message);
      stillExisting.push(...(data ?? []).map((r: any) => r.id as string));
    }
    const missing = filterAlreadyLinkedTransactionIds(sortedUnique(stillExisting), await linkedIds(sb, stillExisting));
    const deleted = filterAlreadyLinkedTransactionIds(ids, stillExisting);

    const update = deleted.length > 0
      ? { status: 'held', error_code: 'transfer_row_deleted',
          error_message: `${deleted.length} imported transfer transaction(s) were deleted before their transfer record was created. ` +
            'The run is held for review: it does not advance the import position, it will not be committed again, ' +
            'and further imports into its portfolios are refused until it is resolved.' }
      : missing.length === 0
        ? { status: 'complete', error_code: null, error_message: null, finished_at: new Date().toISOString() }
        : { status: 'transfers_pending', error_code: 'transfers_pending',
            error_message: `${missing.length} transfer record(s) still missing. Resume the run to record them; its transactions are imported and will not be imported again.` };
    await sb.from('import_runs').update(update)
      .eq('id', run.id).eq('user_id', userId).in('status', ['committed', 'transfers_pending']);

    const after = await readRun(sb, run.id);
    if (!after) return outcome(run.id, 'unknown', 'status_unverified', 'The run could not be read back.');
    return fromRun(after, { transfersMissing: missing, transfersDeleted: deleted, transferErrors });
  } catch (e) {
    // Status unchanged (committed or transfers_pending): resumable.
    let current: RunRecord | null = null;
    try { current = await readRun(sb, run.id); } catch { /* reported as unknown */ }
    if (!current) return outcome(run.id, 'unknown', 'status_unverified', String((e as Error).message ?? e));
    return fromRun(current, { code: e instanceof IngestError ? e.code : 'transfers_failed',
      message: String((e as Error).message ?? e), transferErrors });
  }
}

async function linkedIds(sb: SupabaseClient, ids: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const part of chunks(ids)) {
    for (const col of ['out_transaction_id', 'in_transaction_id'] as const) {
      const { data, error } = await sb.from('transfers').select(col).in(col, part);
      if (error) throw new IngestError('read_failed', error.message);
      out.push(...(data ?? []).map((r: any) => r[col] as string));
    }
  }
  return out;
}

/**
 * Resumes a transfers-pending (or committed) run: records only the missing
 * transfer records. Never calls ingest_commit. The run must belong to this
 * user and to this report and approved plan.
 */
export async function resumeTransfers(input: ResumeInput): Promise<RunOutcome> {
  const sb = input.supabase;
  if (!UUID_RE.test(input.userId ?? '') || !UUID_RE.test(input.runId ?? '')) {
    return outcome(input.runId, 'refused', 'invalid_request', 'Invalid user or run id. Nothing was done.');
  }
  let run: RunRecord | null;
  try { run = await readRun(sb, input.runId); } catch (e) {
    return outcome(input.runId, 'unknown', 'status_unverified', String((e as Error).message ?? e));
  }
  if (!run || run.user_id !== input.userId || run.report_sha256 !== input.reportSha256 || run.plan_fingerprint !== input.planFingerprint) {
    return REFUSED_MISMATCH(input.runId);
  }
  if (run.status === 'committed' || run.status === 'transfers_pending') return finishTransfers(sb, input.userId, run);
  return fromRun(run);
}
