// IBKR automation, OBSERVE mode (broker ingestion step 4, Step 3;
// docs/BROKER-INGESTION-DESIGN.md §17).
//
// One observe attempt over a v2 report and a control report retrieved in the
// same attempt. It evaluates everything auto mode would evaluate before a
// commit, and records what auto mode WOULD do, but it never commits:
//
//   1. Scope: the configured owner, and exactly the configured IBKR
//      portfolios (the owner's IBKR-linked portfolios must equal that set).
//   2. Gates that do not depend on the reports: no held run.
//   3. Data fingerprint of the configured portfolios (before).
//   4. Projected reconciliation (ibkrReconciliation.ts, unchanged): the
//      import's own preparation and plan, freshness, date alignment,
//      completeness and account identity, the engine self-check, and the
//      four-part rule from the accepted starting point.
//   5. Data fingerprint again (after): it must be unchanged.
//   6. The automated gates and the proposed outcome; the full unrounded
//      residuals and their change since the last accepted reconciliation and
//      since the previous observe run; the report fingerprints and how each
//      report was obtained (fresh, re-served or a replayed file).
//
// Database access ONLY through the read-only client (every write and database
// function call refused). This module writes nothing at all: the caller (the
// observe tool) stores the reports and writes the record and log.
//
// An observe result is NEVER an import and NEVER a binding reconciliation: it
// does not move the reconciliation starting point, does not satisfy the skip
// rule and cannot be confirmed. Every record says so (OBSERVE_NOTICE).

import type { SupabaseClient } from '@supabase/supabase-js';
import { readOnlyClient } from '@/lib/ingest/ibkrImport';
import { projectedIbkrReconciliation, type IbkrReconOutcome } from '@/lib/ingest/ibkrReconciliation';
import { dataFingerprint } from '@/lib/ingest/ledgerProjection';
import { ibkrLocalTimeToInstant } from '@/lib/ingest/adapters/ibkrTime';
import { IBKR_RECONCILIATION_START, type IbkrReconciliationStart, type IbkrApprovedItems } from '@/lib/ingest/adapters/ibkrReconcilingItems';
import type { IbkrReconciliation } from '@/lib/ingest/adapters/ibkrReconcile';
import { effectiveImportName } from '@/lib/portfolioNameMatch';
import { dec, sub, str } from '@/lib/ingest/decimal';

export const OBSERVE_NOTICE =
  'OBSERVE MODE: nothing was imported and no database change was made. The reconciliation is a PROJECTION ' +
  '(current HoldingsHub data plus the rows an import would add), not a binding reconciliation of stored data. ' +
  'An observe result never counts as an import, never moves the reconciliation starting point and never satisfies the skip rule.';

/** The configured scope (owner-only configuration file outside Git). */
export type ObserveScope = { ownerUserId: string; portfolios: { id: string; importName: string }[] };

/** One report of the attempt, as the tool obtained it. */
export type ObserveReportInput = {
  bytes: Uint8Array;
  sha256: string;
  /** 'fetched': retrieved from IBKR by this attempt. 'file': an existing file replayed (never retrieval evidence). */
  source: 'fetched' | 'file';
  requestedUtc?: string | null;
  receivedUtc?: string | null;
  /** Fetched only: the report store already held this SHA-256 before this attempt. */
  alreadyStored?: boolean | null;
  fileName?: string | null;
};

/** The previous observe run's residuals (from the observe log). */
export type PreviousObserve = { attemptId: string; finishedAtUtc: string; reconciliationDate: string | null; residuals: Record<string, Record<string, string>> };

export type Retrieval = 'fresh' | 're_served' | 'replayed_file' | 'unknown';

export type ObserveReportRecord = {
  sha256: string; bytes: number; source: 'fetched' | 'file'; fileName: string | null;
  queryName: string | null; from: string | null; to: string | null;
  generated: string | null; generatedAtUtc: string | null;
  requestedUtc: string | null; receivedUtc: string | null;
  retrieval: Retrieval; retrievalReason: string;
  /** Receipt minus generation, in seconds (fetched reports only). */
  generationToReceiptSeconds: number | null;
};

export type GateResult = 'pass' | 'fail' | 'not_evaluated';
export type Gate = { name: string; result: GateResult; detail: string };

export type ProposedOutcome =
  | { code: 'would_import'; newRows: number; summary: string }
  | { code: 'would_record_nothing_new'; newRows: 0; summary: string }
  | { code: 'would_pause'; reasons: string[]; summary: string }
  | { code: 'would_stop'; reasons: string[]; summary: string };

export type ResidualRecord = {
  portfolio: string; currency: string;
  /** Full unrounded Part 2 residual: HoldingsHub exact cash minus the broker figure with itemised items. */
  residual: string;
  holdingsHubExact: string; holdingsHubPenny: string; brokerExpected: string;
  sinceAccepted: { reconciliationDate: string; residual: string; change: string } | null;
  sincePreviousObserve: { attemptId: string; reconciliationDate: string | null; residual: string; change: string; note: string } | null;
};

export type ObserveRecord = {
  kind: 'ibkr_observe_run'; version: 1;
  mode: 'observe';
  /** Always false: an observe run is never a binding reconciliation. */
  binding: false;
  /** Always 0 / null: nothing is imported and no import run is recorded. */
  imported: 0; importRunId: null;
  databaseAccess: 'read-only client: every write and database function call refused';
  notice: string;
  attemptId: string; startedAtUtc: string; finishedAtUtc: string;
  scope: { ok: boolean; portfolios: string[]; detail: string };
  reports: { v2: ObserveReportRecord; control: ObserveReportRecord };
  reconciliationDate: string | null;
  start: { date: string; source: string };
  proposedOutcome: ProposedOutcome;
  gates: Gate[];
  plan: IbkrReconOutcome['plan'] | null;
  residuals: ResidualRecord[];
  fxQuantity: { portfolio: string; currency: string; discrepancy: string; effect: string; approved: boolean; previous: string | null; changed: boolean }[];
  dataFingerprint: { before: string | null; after: string | null; unchanged: boolean | null; transactions: number | null; transfers: number | null };
  stop: { code: string; message: string } | null;
  /** The complete reconciliation (projected), as produced by the unchanged library. */
  reconciliation: IbkrReconciliation | null;
};

// ---------------------------------------------------------------- helpers

/** IBKR account numbers are never written to a record: shortened to U…567 everywhere. */
export function maskAccountNumbers<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).replace(/(?<![A-Za-z0-9])U\d{5,}(?!\d)/g, (m) => `U…${m.slice(-3)}`));
}

/** One CSV line's fields (double-quoted fields with "" escapes, or plain fields). */
function csvFields(line: string): string[] {
  const out: string[] = [];
  let cur = ''; let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') quoted = false; else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** The BOF record of an IBKR Flex CSV report (v2 or control): query name, period and generation time. Null if absent. */
export function reportHeader(bytes: Uint8Array): { queryName: string; from: string; to: string; generated: string } | null {
  const text = Buffer.from(bytes.subarray(0, 2048)).toString('utf8').replace(/^\uFEFF/, '');
  const fields = csvFields(text.split(/\r?\n/, 1)[0] ?? '');
  if (fields[0] !== 'BOF' || fields.length < 7) return null;
  return { queryName: fields[2], from: fields[4], to: fields[5], generated: fields[6] };
}

const floorSecond = (ms: number) => Math.floor(ms / 1000) * 1000;

/**
 * How a report was obtained (§17 amended clock check): 'fresh' only when this
 * attempt fetched it, the report store did not already hold it, and IBKR
 * generated it during the request (not before the request, never after
 * receipt). A re-served report is the same broker evidence, but never clock or
 * summer-time evidence. A replayed file is neither.
 */
export function classifyRetrieval(r: ObserveReportInput, generatedAtUtc: string | null): { retrieval: Retrieval; reason: string; gapSeconds: number | null } {
  if (r.source === 'file') return { retrieval: 'replayed_file', reason: 'an existing file was replayed; not retrieved by this attempt', gapSeconds: null };
  const req = r.requestedUtc ? Date.parse(r.requestedUtc) : NaN;
  const rec = r.receivedUtc ? Date.parse(r.receivedUtc) : NaN;
  const gen = generatedAtUtc ? Date.parse(generatedAtUtc) : NaN;
  if (Number.isNaN(req) || Number.isNaN(rec) || Number.isNaN(gen)) return { retrieval: 'unknown', reason: 'request, receipt or generation time missing or invalid', gapSeconds: null };
  const gapSeconds = Math.round((rec - gen) / 1000);
  if (gen > rec) return { retrieval: 'unknown', reason: 'IBKR states a generation time later than receipt', gapSeconds };
  if (r.alreadyStored === true) return { retrieval: 're_served', reason: 'the report store already held this exact report (same SHA-256)', gapSeconds };
  if (gen < floorSecond(req)) return { retrieval: 're_served', reason: 'IBKR generated it before this attempt\'s request', gapSeconds };
  if (r.alreadyStored !== false) return { retrieval: 'unknown', reason: 'whether the report store already held it is not known', gapSeconds };
  return { retrieval: 'fresh', reason: 'generated by IBKR during this request; not stored before', gapSeconds };
}

function reportRecord(r: ObserveReportInput): ObserveReportRecord {
  const h = reportHeader(r.bytes);
  const genAt = h ? ibkrLocalTimeToInstant(h.generated) : null;
  const generatedAtUtc = genAt ? genAt.toISOString() : null;
  const c = classifyRetrieval(r, generatedAtUtc);
  return {
    sha256: r.sha256, bytes: r.bytes.length, source: r.source, fileName: r.fileName ?? null,
    queryName: h?.queryName ?? null, from: h?.from ?? null, to: h?.to ?? null, generated: h?.generated ?? null, generatedAtUtc,
    requestedUtc: r.requestedUtc ?? null, receivedUtc: r.receivedUtc ?? null,
    retrieval: c.retrieval, retrievalReason: c.reason, generationToReceiptSeconds: c.gapSeconds,
  };
}

const SECURITY_TRANSFER_TYPES = ['TIN', 'TOT'];
const ALLOWED_OUTCOMES = new Set(['already_imported', 'new', 'deferred']);

/**
 * The automated gates (§17 step 6, plus the self-check and reconciliation of
 * step 7), from the projected outcome. Pure.
 */
export function evaluateGates(o: {
  scopeOk: boolean; scopeDetail: string; heldRuns: number | null; recon: IbkrReconOutcome | null; fingerprintUnchanged: boolean | null;
  error?: string | null;
}): Gate[] {
  const g: Gate[] = [];
  const add = (name: string, result: GateResult, detail: string) => g.push({ name, result, detail });
  add('scope', o.scopeOk ? 'pass' : 'fail', o.scopeDetail);
  if (o.heldRuns === null) add('no_held_run', 'not_evaluated', 'not reached');
  else add('no_held_run', o.heldRuns === 0 ? 'pass' : 'fail', o.heldRuns === 0 ? 'no held import run for these portfolios' : `${o.heldRuns} held import run(s) for these portfolios`);
  add('automation_not_paused', 'not_evaluated', 'no pause state exists before Step 4; observe mode never commits');
  const r = o.recon;
  if (!r) {
    add('reports_prepared', o.error ? 'fail' : 'not_evaluated', o.error ?? 'not reached');
  } else if (r.status === 'stopped' && !r.plan) {
    add('reports_prepared', 'fail', `${r.stop?.code}: ${r.stop?.message}`);
  } else {
    add('reports_prepared', 'pass', 'both reports read; the v2 report prepared and planned by the import\'s own code (read-only)');
  }
  const p = r?.plan;
  if (p) {
    add('plan_ready', p.status === 'ready' ? 'pass' : 'fail', `plan ${p.status}`);
    const other = Object.entries(p.counts).filter(([k, v]) => v > 0 && !ALLOWED_OUTCOMES.has(k));
    add('only_already_imported_new_or_deferred', other.length === 0 ? 'pass' : 'fail',
      other.length === 0 ? `already imported ${p.counts.already_imported ?? 0}, new ${p.counts.new ?? 0}, deferred ${p.counts.deferred ?? 0}` : other.map(([k, v]) => `${k} ${v}`).join(', '));
    const issues = [...p.hardStops.map((c) => `hard stop ${c}`), ...p.holds.map((c) => `hold ${c}`), ...(p.existingReview > 0 ? [`${p.existingReview} existing review item(s)`] : [])];
    add('no_holds_hard_stops_or_review_items', issues.length === 0 ? 'pass' : 'fail', issues.length === 0 ? 'none' : issues.join('; '));
    const transfers = SECURITY_TRANSFER_TYPES.filter((t) => (p.newRowTypes[t] ?? 0) > 0);
    add('no_security_transfers', transfers.length === 0 ? 'pass' : 'fail', transfers.length === 0 ? 'none among the new rows' : `new rows include ${transfers.map((t) => `${p.newRowTypes[t]} ${t}`).join(', ')}`);
  } else {
    for (const n of ['plan_ready', 'only_already_imported_new_or_deferred', 'no_holds_hard_stops_or_review_items', 'no_security_transfers']) add(n, 'not_evaluated', 'no plan');
  }
  if (r?.selfCheck) add('engine_self_check', r.selfCheck.ok ? 'pass' : 'fail', r.selfCheck.ok ? 'in-memory engine equals the live engine exactly' : r.selfCheck.differences.join('; '));
  else add('engine_self_check', 'not_evaluated', 'not reached');
  if (r?.reconciliation) {
    const s = r.reconciliation.status;
    add('projected_reconciliation', s === 'ok' ? 'pass' : 'fail',
      s === 'ok' ? `OK as at ${r.reconciliation.date}` : `${s}: ${r.reconciliation.issues.map((i) => i.code).join(', ')}`);
  } else if (r?.status === 'stopped' && r.plan) {
    add('projected_reconciliation', 'fail', `${r.stop?.code}: ${r.stop?.message}`);
  } else add('projected_reconciliation', 'not_evaluated', 'not reached');
  if (o.fingerprintUnchanged === null) add('data_unchanged_during_attempt', 'not_evaluated', 'not reached');
  else add('data_unchanged_during_attempt', o.fingerprintUnchanged ? 'pass' : 'fail',
    o.fingerprintUnchanged ? 'data fingerprint identical before and after' : 'HoldingsHub data of these portfolios changed during the attempt');
  return g;
}

/** What auto mode would do with this attempt. Only a new reconciling item alone pauses; anything else failing stops. */
export function proposeOutcome(gates: Gate[], recon: IbkrReconOutcome | null): ProposedOutcome {
  const failed = gates.filter((g) => g.result === 'fail');
  const reconStatus = recon?.reconciliation?.status;
  const onlyNewItem = failed.length === 1 && failed[0].name === 'projected_reconciliation' && reconStatus === 'new_item';
  if (onlyNewItem) {
    return { code: 'would_pause', reasons: ['new_reconciling_item'],
      summary: 'Auto mode would PAUSE: the projection finds a new reconciling item that needs your approval. Nothing would be imported.' };
  }
  if (failed.length > 0) {
    const reasons = failed.map((g) => {
      if (g.name === 'projected_reconciliation') {
        if (reconStatus === 'not_aligned') return 'reports_not_aligned';
        if (reconStatus === 'mismatch') return 'reconciliation_mismatch';
        if (reconStatus === 'invalid') return 'reconciliation_invalid';
        if (reconStatus === 'new_item') return 'new_reconciling_item';
        return recon?.stop?.code ?? 'reconciliation_stopped';
      }
      if (g.name === 'reports_prepared' && recon?.stop) return recon.stop.code;
      return g.name;
    });
    return { code: 'would_stop', reasons, summary: `Auto mode would STOP (a failed run): ${reasons.join(', ')}. Nothing would be imported.` };
  }
  const n = recon?.plan?.newRows ?? 0;
  if (n > 0) return { code: 'would_import', newRows: n, summary: `Auto mode would import ${n} new row(s), then require a binding reconciliation equal to this projection.` };
  return { code: 'would_record_nothing_new', newRows: 0, summary: 'Auto mode would record "nothing new" with a binding reconciliation; no row to import.' };
}

// ---------------------------------------------------------------- scope

async function checkScope(ro: SupabaseClient, scope: ObserveScope): Promise<{ ok: boolean; detail: string }> {
  const wanted = new Map(scope.portfolios.map((p) => [p.id, p.importName]));
  if (!scope.ownerUserId || wanted.size === 0 || wanted.size !== scope.portfolios.length) return { ok: false, detail: 'the configured scope is empty or lists a portfolio twice' };
  const { data, error } = await ro.from('portfolios').select('id, user_id, name, import_name, broker_account_ref').eq('user_id', scope.ownerUserId);
  if (error || !data) return { ok: false, detail: 'the owner\'s portfolios could not be read' };
  const linked = (data as { id: string; name: string; import_name: string | null; broker_account_ref: string | null }[])
    .filter((p) => typeof p.broker_account_ref === 'string' && p.broker_account_ref.startsWith('IBKR:'));
  const extra = linked.filter((p) => !wanted.has(p.id));
  const missing = [...wanted.keys()].filter((id) => !linked.some((p) => p.id === id));
  const renamed = linked.filter((p) => wanted.has(p.id) && effectiveImportName(p) !== wanted.get(p.id));
  if (extra.length || missing.length || renamed.length) {
    const parts = [
      ...(extra.length ? [`${extra.length} IBKR-linked portfolio(s) of the owner are not configured (${extra.map((p) => effectiveImportName(p)).join(', ')})`] : []),
      ...(missing.length ? [`${missing.length} configured portfolio(s) are not IBKR-linked portfolios of the owner`] : []),
      ...(renamed.length ? [`import name differs for ${renamed.map((p) => effectiveImportName(p)).join(', ')}`] : []),
    ];
    return { ok: false, detail: parts.join('; ') };
  }
  return { ok: true, detail: `the owner's IBKR-linked portfolios are exactly the configured ${wanted.size}: ${[...wanted.values()].sort().join(', ')}` };
}

// ---------------------------------------------------------------- the attempt

export async function observeIbkr(args: {
  supabase: SupabaseClient;
  scope: ObserveScope;
  v2: ObserveReportInput;
  control: ObserveReportInput;
  /** The attempt's current instant (after retrieval): freshness and day boundaries, in IBKR's time zone. */
  now: Date;
  attemptId: string;
  start?: IbkrReconciliationStart;
  approved?: IbkrApprovedItems;
  previous?: PreviousObserve | null;
}): Promise<ObserveRecord> {
  const start = args.start ?? IBKR_RECONCILIATION_START;
  const ro = readOnlyClient(args.supabase);
  const ids = args.scope.portfolios.map((p) => p.id);
  const nameOf = new Map(args.scope.portfolios.map((p) => [p.id, p.importName]));
  const record: ObserveRecord = {
    kind: 'ibkr_observe_run', version: 1, mode: 'observe', binding: false, imported: 0, importRunId: null,
    databaseAccess: 'read-only client: every write and database function call refused',
    notice: OBSERVE_NOTICE,
    attemptId: args.attemptId, startedAtUtc: args.now.toISOString(), finishedAtUtc: '',
    scope: { ok: false, portfolios: args.scope.portfolios.map((p) => p.importName).sort(), detail: '' },
    reports: { v2: reportRecord(args.v2), control: reportRecord(args.control) },
    reconciliationDate: null,
    start: { date: start.date, source: start.source },
    proposedOutcome: { code: 'would_stop', reasons: ['not_evaluated'], summary: '' },
    gates: [], plan: null, residuals: [], fxQuantity: [],
    dataFingerprint: { before: null, after: null, unchanged: null, transactions: null, transfers: null },
    stop: null, reconciliation: null,
  };

  let scopeOk = false; let scopeDetail = 'not evaluated';
  let heldRuns: number | null = null;
  let recon: IbkrReconOutcome | null = null;
  let unchanged: boolean | null = null;
  let error: string | null = null;
  try {
    const s = await checkScope(ro, args.scope);
    scopeOk = s.ok; scopeDetail = s.detail;
    if (scopeOk) {
      const missingStart = args.scope.portfolios.filter((p) => !start.balances[p.importName]);
      if (missingStart.length > 0) throw new Error(`the starting point has no balances for ${missingStart.map((p) => p.importName).join(', ')}`);
      const held = await ro.from('import_runs').select('id').eq('user_id', args.scope.ownerUserId).eq('status', 'held').overlaps('portfolio_ids', ids);
      if (held.error || !held.data) throw new Error('the import runs could not be read');
      heldRuns = held.data.length;
      const before = await dataFingerprint(ro, ids);
      record.dataFingerprint = { ...record.dataFingerprint, before: before.sha256, transactions: before.transactions, transfers: before.transfers };
      const anchor = { date: start.date, source: start.source, balances: Object.fromEntries(args.scope.portfolios.map((p) => [p.id, start.balances[p.importName]])) };
      recon = await projectedIbkrReconciliation({
        supabase: args.supabase, userId: args.scope.ownerUserId, now: args.now,
        v2Bytes: args.v2.bytes, controlBytes: args.control.bytes, anchor, approved: args.approved,
      });
      const after = await dataFingerprint(ro, ids);
      unchanged = after.sha256 === before.sha256;
      record.dataFingerprint = { before: before.sha256, after: after.sha256, unchanged, transactions: after.transactions, transfers: after.transfers };
      // The library plans every IBKR-linked portfolio of the owner: it must be exactly the configured set.
      if (recon.plan) {
        const planned = [...recon.plan.portfolioIds].sort().join(',');
        if (planned !== [...ids].sort().join(',')) { scopeOk = false; scopeDetail = 'the planned portfolios are not exactly the configured portfolios'; }
      }
    }
  } catch (e) {
    error = `attempt_error: ${String((e as Error)?.message ?? e)}`;
  }

  record.scope = { ...record.scope, ok: scopeOk, detail: scopeDetail };
  record.gates = evaluateGates({ scopeOk, scopeDetail, heldRuns, recon, fingerprintUnchanged: unchanged, error });
  // Any error in the attempt is a stop, whatever was reached before it.
  record.proposedOutcome = error
    ? { code: 'would_stop', reasons: ['attempt_error'], summary: `Auto mode would STOP (a failed run): ${error}. Nothing would be imported.` }
    : proposeOutcome(record.gates, recon);
  record.plan = recon?.plan ?? null;
  record.stop = recon?.stop ?? (error ? { code: 'attempt_error', message: error } : null);
  record.reconciliation = recon?.reconciliation ?? null;
  record.reconciliationDate = recon?.reconciliation?.date ?? null;

  for (const a of recon?.reconciliation?.accounts ?? []) {
    for (const q of a.fxQuantity) {
      record.fxQuantity.push({ portfolio: a.portfolio, currency: q.currency, discrepancy: q.discrepancy, effect: q.effect, approved: q.approved, previous: q.previous, changed: q.changed });
    }
    if (!a.part2) continue;
    const name = nameOf.get(a.portfolioId) ?? a.portfolio;
    const ccy = a.part2.currency;
    const accepted = start.acceptedResiduals.residuals[name]?.[ccy];
    const prev = args.previous?.residuals?.[name]?.[ccy];
    record.residuals.push({
      portfolio: name, currency: ccy, residual: a.part2.residual,
      holdingsHubExact: a.part2.holdingsHubExact, holdingsHubPenny: a.part2.holdingsHub, brokerExpected: a.part2.expected,
      sinceAccepted: accepted === undefined ? null
        : { reconciliationDate: start.acceptedResiduals.reconciliationDate, residual: accepted, change: str(sub(dec(a.part2.residual), dec(accepted))) },
      sincePreviousObserve: prev === undefined || !args.previous ? null
        : { attemptId: args.previous.attemptId, reconciliationDate: args.previous.reconciliationDate, residual: prev, change: str(sub(dec(a.part2.residual), dec(prev))),
            note: 'previous observe run (a projection, not a binding reconciliation)' },
    });
  }
  record.finishedAtUtc = new Date().toISOString();
  return maskAccountNumbers(record);
}
