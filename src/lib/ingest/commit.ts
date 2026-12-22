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
// Reused unchanged: planIngest (through planWithAcknowledgements, batch 2c), ingest_commit, processImportedTransfers and
// filterAlreadyLinkedTransactionIds. The financial values written are the
// plan's own; this module adds only created_at (the CSV import's rule: 1 ms
// apart, in plan order) and the row-level duplicate counts that ingest_commit
// re-checks under its lock.

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  canonicalNumber, isIsoDate, addDays, BROKERS,
  type Broker, type Coverage, type ExistingTransaction, type IngestPlan, type NewRow,
  type PortfolioContext, type ReportRow,
} from '@/lib/ingest/plan';
import {
  processImportedTransfers, filterAlreadyLinkedTransactionIds, type InsertedTxnForTransfer,
} from '@/lib/transferImportIntegration';
import { planWithAcknowledgements, financialValues, type StoredAcknowledgement } from '@/lib/ingest/ackBinding';
import { createHash } from 'node:crypto';

// ---------------------------------------------------------------- types

// 'resolved' (Step 4): a held run whose cause the owner had verified as corrected
// and resolved (recorded decision). Final: it is never committed or resumed
// again, never moves the import position, and no longer blocks imports.
export const RUN_STATUSES = ['started', 'held', 'failed', 'committed', 'transfers_pending', 'complete', 'nothing_new', 'resolved'] as const;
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
  /** Report controls, the expected rows (recorded before the commit) and the read-back result (batch 2c). */
  reconciliation: Record<string, any> | null;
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
  /**
   * The user has explicitly confirmed relying on earlier USER-STATED (not
   * verified) coverage for the days between the verified position and this
   * report's start (§5). Changes the plan (and so its fingerprint).
   */
  acceptStatedCoverage?: boolean;
  /** The report's own control figures (e.g. IBKR line accounting and FX control), recorded on the run. Not part of the binding. */
  reconciliation?: Record<string, unknown> | null;
  /**
   * Step 5 (§17; migration 20261222090000): required for origin 'automated',
   * refused otherwise. Checked by ingest_commit under the owner lock: the
   * automation must not be paused, its latest pause/resume decision must be
   * the one the caller checked, and the ledger fingerprint of the run's
   * portfolios must be the one the pre-import reconciliation used.
   */
  automationGuard?: AutomationGuard;
  /** Clock, for tests. */
  now?: () => number;
};

export type AutomationGuard = { decisionHeadId: string | null; ledgerFingerprint: string };

/** The guard's refusals (HH409), recorded on the failed run under these codes. */
export const GUARD_REFUSALS = ['automation_paused', 'automation_state_changed', 'ledger_changed'] as const;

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
const RUN_COLUMNS = 'id, user_id, broker, origin, portfolio_ids, status, report_sha256, coverage_from, coverage_to, complete_through, coverage_source, plan_fingerprint, counts, transfer_transaction_ids, reconciliation, error_code, error_message, created_at, finished_at';
const TX_COLUMNS = 'id, portfolio_id, asset_id, type, date, created_at, quantity, price, fee, cash_value, cash_ccy, settle_value, settle_ccy, cash_fx_to_portfolio, split_factor, notes, source_key';

const sortedUnique = (xs: string[]) => [...new Set(xs)].sort();
const sameSet = (a: string[], b: string[]) => {
  const x = sortedUnique(a); const y = sortedUnique(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
};
/**
 * Budget, in characters, for one in() list as it appears in a request URL.
 * Each list is sent in the URL's query string (supabase-js). The local API
 * refuses request lines above about 8,192 characters (measured 2026-12-17:
 * 8,154 accepted, 8,254 refused as "URI too long"). The budget leaves the
 * rest for the path, the selected columns, other filters and paging.
 */
export const IN_URL_BUDGET = 3000;

/** Characters a text takes once form-encoded into a URL query string (as URLSearchParams does). Encoding is per character, so lengths add up. */
function urlEncodedLength(s: string): number {
  return new URLSearchParams([['', s]]).toString().length - 1; // minus the '='
}

/** One in() value as postgrest-js writes it: quoted when it contains a PostgREST reserved character. */
function inListValue(v: string): string {
  return /[,()]/.test(v) ? `"${v}"` : v;
}

/** The encoded length of a whole `in.(a,b,…)` filter value, exactly as postgrest-js builds and sends it. */
export function encodedInListLength(values: string[]): number {
  return urlEncodedLength(`in.(${values.map(inListValue).join(',')})`);
}

/**
 * Splits the values of an in() lookup into consecutive batches whose encoded
 * list stays within IN_URL_BUDGET and has at most IN_CHUNK values. Every
 * distinct value appears in exactly one batch, in its original order (exact
 * repeats are dropped first, as postgrest-js would drop them anyway), so
 * batching can neither omit nor duplicate a row. A value too long to send on
 * its own is refused, never truncated.
 */
export function inChunks(values: string[], budget = IN_URL_BUDGET, maxItems = IN_CHUNK): string[][] {
  const fixed = urlEncodedLength('in.()');
  const comma = urlEncodedLength(',');
  const out: string[][] = [];
  let cur: string[] = [];
  let len = fixed;
  for (const v of [...new Set(values)]) {
    const add = urlEncodedLength(inListValue(v));
    if (fixed + add > budget) {
      throw new IngestError('read_failed', 'A lookup value is too long to send to the database safely; nothing further was read.');
    }
    const extra = (cur.length > 0 ? comma : 0) + add;
    if (cur.length > 0 && (len + extra > budget || cur.length >= maxItems)) {
      out.push(cur);
      cur = [];
      len = fixed;
    }
    len += (cur.length > 0 ? comma : 0) + add;
    cur.push(v);
  }
  if (cur.length > 0) out.push(cur);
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
  sb: SupabaseClient, userId: string, portfolioIds: string[], opts: { acceptStatedCoverage?: boolean } = {},
): Promise<{
  portfolios: PortfolioContext[];
  keysInOtherPortfolios: { portfolio_id: string; source_key: string }[];
  /** Stored acknowledgements of these portfolios. They reach the planner only through planWithAcknowledgements (bound to the reviewed values). */
  acknowledgements: StoredAcknowledgement[];
  /** Per portfolio: the verified position (broker-evidenced runs only) and the accepted position (any source, incl. user-stated). */
  positions: { verified: Record<string, string | null>; accepted: Record<string, string | null> };
}> {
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
  for (const part of inChunks(totIds)) {
    const { data, error: e } = await sb.from('transfers').select('out_transaction_id').in('out_transaction_id', part);
    if (e) throw new IngestError('read_failed', e.message);
    for (const r of data ?? []) totWithTransfer.add((r as any).out_transaction_id);
  }
  const acks = await selectAll<any>(() => sb.from('import_acknowledgements').select('id, portfolio_id, source_key').in('portfolio_id', pids));
  const accepted = await importPositions(sb, userId, pids);
  const verified = await importPositions(sb, userId, pids, { verifiedOnly: true });

  const others = [...ownedById.keys()].filter((id) => !pids.includes(id));
  const keysInOtherPortfolios = others.length === 0 ? [] : (await selectAll<any>(() =>
    sb.from('transactions').select('id, portfolio_id, source_key').in('portfolio_id', others).not('source_key', 'is', null)))
    .map((r) => ({ portfolio_id: r.portfolio_id as string, source_key: r.source_key as string }));

  const portfolios: PortfolioContext[] = pids.map((pid) => ({
    portfolioId: pid,
    baseline: (ownedById.get(pid) as any).ingest_baseline ?? null,
    // §5: gaps are measured from VERIFIED coverage only. A user-stated end
    // never advances it; relying on it needs the user's explicit confirmation.
    lastCompleteThrough: verified[pid] ?? null,
    statedCompleteThrough: accepted[pid] ?? null,
    acceptStatedCoverage: opts.acceptStatedCoverage === true,
    // Batch 2c: never the stored keys directly. planWithAcknowledgements gives
    // the planner only acknowledgements whose bound values still hold.
    acknowledgedKeys: [],
    existing: existing.filter((t) => t.portfolio_id === pid).map((t): ExistingTransaction => ({
      id: t.id, portfolio_id: t.portfolio_id, asset_id: t.asset_id, type: t.type, date: toPlainDate(t.date),
      quantity: t.quantity, price: t.price, fee: t.fee, cash_value: t.cash_value, cash_ccy: t.cash_ccy,
      settle_value: t.settle_value, settle_ccy: t.settle_ccy, cash_fx_to_portfolio: t.cash_fx_to_portfolio,
      split_factor: t.split_factor, notes: t.notes, source_key: t.source_key, created_at: t.created_at,
      hasTransferRecord: totWithTransfer.has(t.id),
    })),
  }));
  const acknowledgements: StoredAcknowledgement[] = acks
    .map((a) => ({ portfolio_id: a.portfolio_id as string, source_key: a.source_key as string }));
  return { portfolios, keysInOtherPortfolios, acknowledgements, positions: { verified, accepted } };
}

// ---------------------------------------------------------------- import position

/** True when a run's recorded covered period is complete and consistent (the same rule as the database check). */
export function hasValidCoverage(r: Pick<RunRecord, 'coverage_from' | 'coverage_to' | 'complete_through' | 'coverage_source' | 'plan_fingerprint'>): boolean {
  return isIsoDate(r.coverage_from) && isIsoDate(r.coverage_to) && isIsoDate(r.complete_through) &&
    !!r.coverage_source && !!r.plan_fingerprint &&
    r.coverage_from! <= r.coverage_to! && r.complete_through! <= r.coverage_to! &&
    r.complete_through! >= addDays(r.coverage_from!, -1);
}

/** Coverage sources that are broker evidence of the reporting period (§5). A user-stated period, or a file name, is not. */
export const VERIFIED_COVERAGE_SOURCES: readonly string[] = ['broker_request', 'report_metadata'];

/**
 * The successful import position of each portfolio: the latest complete-through
 * date of this user's 'complete' or 'nothing_new' runs that include it and have
 * a valid covered period. Failed, started, held, committed and
 * transfers-pending runs never count. null when there is none.
 *
 * By default this is the ACCEPTED position, including user-stated periods.
 * With verifiedOnly, only runs whose coverage came from broker evidence count:
 * the VERIFIED position, from which coverage gaps are measured.
 */
export async function importPositions(sb: SupabaseClient, userId: string, portfolioIds: string[],
  opts: { verifiedOnly?: boolean } = {}): Promise<Record<string, string | null>> {
  const pids = sortedUnique(portfolioIds);
  const out: Record<string, string | null> = Object.fromEntries(pids.map((p) => [p, null]));
  if (pids.length === 0) return out;
  const runs = await selectAll<RunRecord>(() => sb.from('import_runs').select(RUN_COLUMNS)
    .eq('user_id', userId).in('status', POSITION_STATUSES).overlaps('portfolio_ids', pids));
  for (const r of runs) {
    if (r.user_id !== userId || !POSITION_STATUSES.includes(r.status) || !hasValidCoverage(r)) continue;
    if (opts.verifiedOnly && !VERIFIED_COVERAGE_SOURCES.includes(r.coverage_source ?? '')) continue;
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

/** Step 5: an automated run needs a well-formed guard; a manual run never carries one. */
function invalidGuard(i: ConfirmInput): string | null {
  if (i.origin === 'automated') {
    const g = i.automationGuard;
    if (!g || !SHA256_RE.test(g.ledgerFingerprint ?? '') || !(g.decisionHeadId === null || UUID_RE.test(g.decisionHeadId ?? ''))) return 'automation guard';
  } else if (i.automationGuard !== undefined) {
    return 'automation guard (only an automated run carries one)';
  }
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
  // §5: an unattended run must have broker evidence of the period it covers.
  if (input.origin === 'automated' && !VERIFIED_COVERAGE_SOURCES.includes(input.coverageSource)) {
    return outcome(input.runId, 'refused', 'coverage_not_verified',
      'An automated import needs broker evidence of the reporting period; a stated period or file name is not enough. Nothing was done.');
  }
  const badGuard = invalidGuard(input);
  if (badGuard) return outcome(input.runId, 'refused', 'invalid_request', `Invalid ${badGuard}. Nothing was done.`);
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
    reconciliation: { report: input.reconciliation ?? null },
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
    ctx = await loadPlanContext(sb, input.userId, input.portfolioIds, { acceptStatedCoverage: input.acceptStatedCoverage });
    plan = planWithAcknowledgements({ broker: input.broker, coverage: input.coverage, rows: input.rows,
      portfolios: ctx.portfolios, keysInOtherPortfolios: ctx.keysInOtherPortfolios }, ctx.acknowledgements).plan;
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

  // 3b. Record what the commit must write, for the read-back after it (batch
  //     2c). Only while the run is still started; otherwise nothing is written.
  try {
    const expected = expectedReadBack(plan, ctx.portfolios);
    const { data, error } = await sb.from('import_runs')
      .update({ reconciliation: { report: input.reconciliation ?? null, expected } })
      .eq('id', input.runId).eq('user_id', input.userId).eq('status', 'started').select('id');
    if (error) throw new IngestError('write_failed', error.message);
    if ((data ?? []).length !== 1) throw new IngestError('run_not_started', 'The run is no longer open.');
  } catch (e) {
    return failRun(sb, input.userId, input.runId, e instanceof IngestError ? e.code : 'write_failed', String((e as Error).message ?? e));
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
      // Only automated runs send the guard: every manual call is exactly as before.
      ...(input.automationGuard ? { p_automation: { decision_head: input.automationGuard.decisionHeadId, ledger_fingerprint: input.automationGuard.ledgerFingerprint } } : {}),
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
  // A guard refusal (only possible for an automated run) is recorded under its own code.
  const guard = err.code === 'HH409' ? GUARD_REFUSALS.find((g) => (err.message ?? '').includes(`ingest_commit: ${g} `)) : undefined;
  const code = guard ?? (err.code || 'no_response');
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
      return fromRun(run); // complete, nothing_new, failed, held, resolved: final
  }
}

// ---------------------------------------------------------------- read-back (batch 2c)

type ExpectedRow = { portfolio_id: string; source_key: string; transaction_id: string | null; digest: string };

/** A stored row's identity and values: key, portfolio, every financial field and the notes. */
function rowDigest(sourceKey: string, row: { portfolio_id: string; notes?: string | null } & Parameters<typeof financialValues>[0]): string {
  return createHash('sha256')
    .update(JSON.stringify([sourceKey, row.portfolio_id, financialValues(row), row.notes ?? null]))
    .digest('hex');
}

/** What the commit must leave behind: each new row under its key, and each adopted row with its key and unchanged values. */
export function expectedReadBack(plan: IngestPlan, portfolios: PortfolioContext[]): { rows: ExpectedRow[] } {
  const existing = new Map<string, ExistingTransaction>();
  for (const p of portfolios) for (const t of p.existing) existing.set(t.id, t);
  const rows: ExpectedRow[] = plan.newRows.map((r) => ({
    portfolio_id: r.portfolio_id, source_key: r.source_key, transaction_id: null, digest: rowDigest(r.source_key, r),
  }));
  for (const a of plan.adoptions) {
    const t = existing.get(a.transaction_id);
    if (!t) throw new IngestError('context_failed', 'An adoption target is not in the planning context.');
    rows.push({ portfolio_id: t.portfolio_id, source_key: a.source_key, transaction_id: t.id, digest: rowDigest(a.source_key, t) });
  }
  return { rows };
}

/**
 * Verifies a committed run's rows against the expectation recorded before its
 * commit: every expected key present exactly once in its portfolio, with
 * exactly the planned values (adopted rows: the same transaction, unchanged).
 * Returns null when the read-back has passed (now or before). Otherwise the
 * outcome to return: the run is HELD on a mismatch or a missing expectation
 * (no import position, no repeat commit, further confirms for its portfolios
 * refused); left unchanged (committed or transfers pending, resumable, no
 * position) when the rows could not be read.
 */
async function ensureReadBack(sb: SupabaseClient, userId: string, run: RunRecord): Promise<RunOutcome | null> {
  const rec = (run.reconciliation ?? {}) as Record<string, any>;
  if (rec.readback?.ok === true) return null;
  const expected: ExpectedRow[] | undefined = rec.expected?.rows;
  let problems: string[];
  if (!Array.isArray(expected)) {
    problems = ['No expected rows were recorded before the commit, so the commit cannot be verified.'];
  } else {
    try {
      problems = await readBackProblems(sb, run, expected);
    } catch (e) {
      return fromRun(run, { code: 'readback_failed',
        message: `The imported rows could not be read back for verification (${String((e as Error).message ?? e)}). The run is unchanged; retry with the same run id.` });
    }
  }
  if (problems.length === 0) {
    await sb.from('import_runs').update({ reconciliation: { ...rec, readback: { ok: true, rows: expected!.length } } })
      .eq('id', run.id).eq('user_id', userId).in('status', ['committed', 'transfers_pending']);
    return null;
  }
  await sb.from('import_runs').update({
    status: 'held', error_code: 'readback_mismatch',
    error_message: `The imported rows do not read back exactly as planned (${problems.length} problem(s)). ` +
      'The run is held for review: it does not advance the import position, it will not be committed again, ' +
      'and further imports into its portfolios are refused until it is resolved.',
    reconciliation: { ...rec, readback: { ok: false, problems: problems.slice(0, 50) } },
  }).eq('id', run.id).eq('user_id', userId).in('status', ['committed', 'transfers_pending']);
  let after: RunRecord | null = null;
  try { after = await readRun(sb, run.id); } catch { /* reported below */ }
  if (!after) return outcome(run.id, 'unknown', 'status_unverified', 'The run could not be read back.');
  return fromRun(after);
}

async function readBackProblems(sb: SupabaseClient, run: RunRecord, expected: ExpectedRow[]): Promise<string[]> {
  return (await readBackFindings(sb, run, expected)).map((f) => f.message);
}

export type ReadBackFinding = { sourceKey: string; kind: 'missing' | 'duplicate' | 'other_transaction' | 'values_differ'; message: string };

/**
 * Re-verifies a run's committed rows against the expectation recorded before
 * its commit (the same comparison as the read-back), as they are NOW. Used to
 * check that the cause of a held run has been corrected (Step 4). Read-only.
 * `available: false` when no expectation was recorded.
 */
export async function verifyRunReadBack(sb: SupabaseClient, run: Pick<RunRecord, 'portfolio_ids' | 'reconciliation'>): Promise<{ available: boolean; expectedRows: number; findings: ReadBackFinding[] }> {
  const expected: ExpectedRow[] | undefined = (run.reconciliation as Record<string, any> | null)?.expected?.rows;
  if (!Array.isArray(expected)) return { available: false, expectedRows: 0, findings: [] };
  return { available: true, expectedRows: expected.length, findings: await readBackFindings(sb, run, expected) };
}

async function readBackFindings(sb: SupabaseClient, run: Pick<RunRecord, 'portfolio_ids'>, expected: ExpectedRow[]): Promise<ReadBackFinding[]> {
  const pids = run.portfolio_ids ?? [];
  const keys = sortedUnique(expected.map((e) => e.source_key));
  const stored: any[] = [];
  for (const part of inChunks(keys)) {
    stored.push(...await selectAll<any>(() => sb.from('transactions').select(TX_COLUMNS)
      .in('portfolio_id', pids).in('source_key', part)));
  }
  const problems: ReadBackFinding[] = [];
  const add = (sourceKey: string, kind: ReadBackFinding['kind'], message: string) => problems.push({ sourceKey, kind, message });
  for (const e of expected) {
    const hits = stored.filter((t) => t.portfolio_id === e.portfolio_id && t.source_key === e.source_key);
    if (hits.length !== 1) { add(e.source_key, hits.length === 0 ? 'missing' : 'duplicate', `${e.source_key}: found ${hits.length} stored row(s), expected 1.`); continue; }
    const t = hits[0];
    if (e.transaction_id !== null && t.id !== e.transaction_id) { add(e.source_key, 'other_transaction', `${e.source_key}: stored on a different transaction than the one adopted.`); continue; }
    const digest = rowDigest(e.source_key, { ...t, date: toPlainDate(t.date) });
    if (digest !== e.digest) add(e.source_key, 'values_differ', `${e.source_key}: stored values differ from the plan.`);
  }
  return problems;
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
  // Batch 2c: the committed rows must read back exactly as planned before
  // anything else happens; otherwise the run is held.
  const stop = await ensureReadBack(sb, userId, run);
  if (stop) return stop;
  const ids = sortedUnique(run.transfer_transaction_ids ?? []);
  let transferErrors: { transactionId: string; error: string }[] = [];
  try {
    const remaining = filterAlreadyLinkedTransactionIds(ids, await linkedIds(sb, ids));
    if (remaining.length > 0) {
      const rows: InsertedTxnForTransfer[] = [];
      for (const part of inChunks(remaining)) {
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
      for (const part of inChunks(assetIds)) {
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
    for (const part of inChunks(ids)) {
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

/**
 * The state of a run's security TIN/TOT rows NOW (Step 4, held-run
 * verification): which were deleted, and which still exist without a transfer
 * record. Read-only.
 */
export async function verifyRunTransfers(sb: SupabaseClient, run: Pick<RunRecord, 'transfer_transaction_ids'>): Promise<{ total: number; deleted: string[]; unlinked: string[] }> {
  const ids = sortedUnique(run.transfer_transaction_ids ?? []);
  const stillExisting: string[] = [];
  for (const part of inChunks(ids)) {
    const { data, error } = await sb.from('transactions').select('id').in('id', part);
    if (error) throw new IngestError('read_failed', error.message);
    stillExisting.push(...(data ?? []).map((r: any) => r.id as string));
  }
  const existing = sortedUnique(stillExisting);
  return {
    total: ids.length,
    deleted: filterAlreadyLinkedTransactionIds(ids, existing),
    unlinked: filterAlreadyLinkedTransactionIds(existing, await linkedIds(sb, existing)),
  };
}

async function linkedIds(sb: SupabaseClient, ids: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const part of inChunks(ids)) {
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
