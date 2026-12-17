// Native IBKR import: server preview and confirm (broker ingestion step 2,
// batch 2c; docs/BROKER-INGESTION-DESIGN.md §3–§9, §16).
//
// Server-side only (service-role client; the caller authenticates and passes
// the user's id). One original IBKR Flex report with BOTH mapped accounts:
//
//   report bytes -> accepted adapter (parseIbkrFlexReport) -> report controls
//   (checkIbkrControls) -> the CSV import's own row validation and row
//   building (validateImportRecords, buildFinalRows: C1/C3/C4/C15/C16/C17/C18,
//   asset resolution, cash legs) -> the planner, with bound acknowledgements
//   -> preview | confirmIngest (commit, transfers, read-back).
//
// Strict for broker reports (§6): every report line must be accounted for and
// every row must pass validation and row building. Any rejected, ignored or
// skipped row, unknown ticker, missing account, control failure or unexpected
// content stops the whole report; nothing is imported. The CSV import itself
// is unchanged.
//
// Requested coverage, observed activity and verified completeness are kept
// apart (approved 2026-12-16; amended 2026-12-17):
//   - REQUESTED COVERAGE is the period the user states they requested in the
//     portal (coverage source 'user_stated'); every row must fall inside it.
//     The run's complete_through is that stated end, ACCEPTED on the user's
//     statement (end before the upload day, every linked account present or
//     confirmed without activity, every control passing). It is never
//     VERIFIED: a plain Flex CSV carries no period, and only broker evidence
//     of the reporting period (§5) verifies coverage. A stated end therefore
//     never advances the verified position from which gaps are measured.
//   - OBSERVED ACTIVITY (each account's first and last row date and row count)
//     is shown and recorded for information only. It is never evidence of
//     completeness: accounts can be dormant for months or years.
//   - An account with no rows is either confirmed by the user as having no
//     activity in the period (recorded as the user's confirmation), or the
//     report is refused as missing that account's data.
//
// Confirm never trusts rows from the client: it re-reads the stored report
// (SHA-256 re-checked) and rebuilds everything.
//
// Dry runs (dryRunIbkrImport) are analysis only: read-only database access,
// no report storage, no run, no fingerprint and no run id. Where a portfolio
// has no baseline they use a STAND-IN (the stated end date, so nothing counts
// as new). The stand-in is never stored, and a dry-run result cannot be
// confirmed: it carries no fingerprint, and confirm recomputes from stored data.

import type { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import {
  parseIbkrFlexReport, IbkrReportError, IBKR_OUTPUT_COLUMNS,
  type IbkrAccount, type IbkrOutputRow, type IbkrStructure,
} from '@/lib/ingest/adapters/ibkr';
import { checkIbkrControls, type IbkrControls } from '@/lib/ingest/adapters/ibkrControls';
import {
  parseImportCsv, validateImportRecords, buildFinalRows, buildAssetsMap, loadFxQuotes,
  lookupNewTickers, createConfirmedAssets,
} from '@/lib/importTransactions';
import type { ManualTickerMetadata } from '@/lib/manualAssetMetadata';
import { resolveImportReferenceData } from '@/lib/importReferenceData';
import { indexPortfoliosByName, effectiveImportName } from '@/lib/portfolioNameMatch';
import type { ImportAsset, ImportAssetAlias } from '@/lib/assetResolution';
import { addDays, isIsoDate, type Coverage, type IngestPlan, type PlanInput, type ReportRow } from '@/lib/ingest/plan';
import { planWithAcknowledgements, differingFields, type StoredAcknowledgement } from '@/lib/ingest/ackBinding';
import { loadPlanContext, confirmIngest, IngestError, type RunOutcome } from '@/lib/ingest/commit';
import { readStoredReport, reportStoreRoot, type StoreOptions } from '@/lib/ingest/reportStore';
import path from 'node:path';
import { recordAcknowledgements, type AcknowledgementItem, type AcknowledgementResult } from '@/lib/ingest/acknowledge';

// ---------------------------------------------------------------- types

export const IBKR_REF_PREFIX = 'IBKR:';

export type StatedPeriod = { from: string; to: string };

/** Per linked account: what the report itself contains. Information only, never evidence of completeness. */
export type ObservedActivity = {
  portfolioId: string;
  portfolio: string;
  rows: number;
  firstActivity: string | null;
  lastActivity: string | null;
  /** Set only for an account with no rows: the user explicitly confirmed it had no activity in the requested period. */
  noActivity: 'user_confirmed' | null;
};

/** Recorded on the run (reconciliation.report.coverage) and shown in the preview. */
export type CoverageRecord = {
  /** The period as the user stated it was requested. */
  requested: StatedPeriod;
  source: 'user_stated';
  /** Always false for a manual IBKR CSV: verified coverage needs broker evidence of the reporting period (§5). */
  verified: false;
  /** The run's complete_through: accepted on the user's statement, NOT verified. Never advances the verified position. */
  acceptedThrough: string;
  /** The checks that had to pass for the stated end to be accepted. */
  checks: string[];
  observedActivity: ObservedActivity[];
  /** True when the user explicitly relied on earlier user-stated (unverified) coverage to reach this report's start. */
  reliesOnStatedCoverage: boolean;
};

/** The user's explicit confirmations, sent with preview, acknowledge, create_assets and confirm alike. */
export type CoverageConfirmations = {
  /** Linked portfolios the user confirms had no activity in the requested period. */
  noActivity?: string[];
  /** The user relies on earlier user-stated coverage where verified coverage does not reach this report's start. */
  acceptStatedCoverage?: boolean;
};

/** Why a report was refused. Nothing from it can be imported. */
export type Stop = {
  code: string; message: string; rows?: { row: string; reason: string }[];
  /** account_missing only: the linked accounts without rows, so the page can offer the "no activity" confirmation (friendly names, no account numbers). */
  accounts?: { portfolioId: string; portfolio: string }[];
};

type IbkrPortfolio = { id: string; name: string; importName: string; alias: string };

type Prepared =
  | { status: 'stopped'; stop: Stop }
  | { status: 'needs_assets'; portfolios: IbkrPortfolio[]; newTickers: string[]; controls: IbkrControls;
      assets: ImportAsset[]; statedPeriod: StatedPeriod; coverageRecord: CoverageRecord }
  | { status: 'planned'; portfolios: IbkrPortfolio[]; controls: IbkrControls; statedPeriod: StatedPeriod;
      coverageRecord: CoverageRecord; coverage: Coverage; acceptStatedCoverage: boolean; rows: ReportRow[]; tickers: string[];
      planInput: PlanInput; acknowledgements: StoredAcknowledgement[]; plan: IngestPlan; applied: number; notApplied: number;
      standInBaselines: string[] };

export type IbkrPreview = {
  status: 'stopped' | 'needs_assets' | 'blocked' | 'held' | 'ready';
  mode: 'preview' | 'dry_run_analysis';
  /** Issued only by a real preview with a plan; send it back with confirm. */
  runId: string | null;
  /** Only from a real preview with a plan; null in a dry run (it can never be confirmed). */
  fingerprint: string | null;
  report: { sha256: string; filename: string | null };
  stop?: Stop;
  accounts?: { portfolioId: string; portfolio: string }[];
  statedPeriod?: StatedPeriod;
  coverage?: CoverageRecord;
  controls?: IbkrControls;
  newTickers?: { ticker: string; name: string | null; currency: string | null; needsManualCurrency: boolean }[];
  omittedNewTickers?: string[];
  standInBaselines?: { portfolioId: string; standIn: string; note: string }[];
  plan?: {
    status: IngestPlan['status'];
    counts: IngestPlan['counts'];
    rows: {
      label: string; portfolio: string; date: string; type: string; ticker: string; sourceKey: string | null;
      outcome: string; reason: string | null; detail: string | null; transactionId: string | null; differingFields?: string[];
    }[];
    existingReview: (IngestPlan['existingReview'][number] & { portfolio: string })[];
    hardStops: IngestPlan['hardStops'];
    holds: IngestPlan['holds'];
    acknowledgementsApplied: number;
    acknowledgementsNotApplied: number;
  };
};

// ---------------------------------------------------------------- small helpers

const stopped = (code: string, message: string, rows?: Stop['rows']): Prepared =>
  ({ status: 'stopped', stop: { code, message, ...(rows ? { rows } : {}) } });

/** One CSV field as Excel writes it: quoted only when it must be. */
function csvField(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** The adapter's rows as the workbook's saved CSV: header plus Excel's text for every field. */
export function ibkrRowsAsCsv(rows: IbkrOutputRow[]): string {
  return [IBKR_OUTPUT_COLUMNS.join(','), ...rows.map((r) => r.csv.map(csvField).join(','))].join('\r\n') + '\r\n';
}

const rowLabel = (r: IbkrOutputRow) =>
  r.sourceLine ? `${r.section} line ${r.sourceLine}` : `${r.section} ${r.date_time.slice(0, 10)}`;

function validStatedPeriod(p: StatedPeriod | undefined): p is StatedPeriod {
  return !!p && isIsoDate(p.from) && isIsoDate(p.to) && p.from <= p.to;
}

// ---------------------------------------------------------------- preparation (shared by preview, confirm, acknowledge, dry run)

type PrepareOptions = {
  /** The upload day (UK date, YYYY-MM-DD): the stated end must be before it. */
  today: string;
  /** Dry run only: plan portfolios without a baseline against this stand-in. Never stored. */
  standInBaseline?: string;
  confirmations?: CoverageConfirmations;
};

async function prepare(sb: SupabaseClient, userId: string, bytes: Uint8Array, statedPeriod: StatedPeriod, opts: PrepareOptions): Promise<Prepared> {
  // Period and completeness.
  if (!validStatedPeriod(statedPeriod)) {
    return stopped('invalid_period', 'State the period the report was requested for: a start and an end date, start not after end.');
  }
  if (!isIsoDate(opts.today)) return stopped('invalid_period', 'The upload day is unknown.');
  if (statedPeriod.to >= opts.today) {
    return stopped('period_not_complete',
      `The stated period ends on ${statedPeriod.to}, which is not before today (${opts.today}). ` +
      'Only complete days can be imported: request the report for a period ending yesterday or earlier.');
  }

  const noActivity = new Set(Array.isArray(opts.confirmations?.noActivity) ? opts.confirmations!.noActivity!.map(String) : []);
  const acceptStatedCoverage = opts.confirmations?.acceptStatedCoverage === true;

  // Reference data, fail closed (as the CSV import).
  const [portfoliosResult, assetsResult, aliasesResult] = await Promise.all([
    sb.from('portfolios').select('id, name, base_currency, import_name, ingest_baseline, broker_account_ref').eq('user_id', userId),
    sb.from('assets').select('id, ticker, currency, status, resolved_ticker'),
    sb.from('asset_aliases').select('alias, asset_id'),
  ]);
  const ref = resolveImportReferenceData<any, ImportAsset, ImportAssetAlias>(portfoliosResult, assetsResult, aliasesResult);
  if (!ref.ok) return stopped('reference_data_failed', 'Failed to load reference data. Nothing was imported. Please retry.');
  const { portfolios, assets, aliases } = ref;

  // Account identity: from data only (portfolios.broker_account_ref).
  const ibkr: IbkrPortfolio[] = [];
  for (const p of portfolios) {
    const r = p.broker_account_ref;
    if (typeof r !== 'string' || !r.startsWith(IBKR_REF_PREFIX)) continue;
    const importName = effectiveImportName(p);
    if (!importName) return stopped('invalid_account_map', 'An IBKR portfolio has no import name.');
    ibkr.push({ id: p.id, name: p.name, importName, alias: r.slice(IBKR_REF_PREFIX.length) });
  }
  if (ibkr.length === 0) return stopped('no_ibkr_accounts', 'No portfolio is linked to an IBKR account, so no IBKR report can be imported.');
  ibkr.sort((a, b) => (a.id < b.id ? -1 : 1));
  const accounts: IbkrAccount[] = ibkr.map((p) => ({ alias: p.alias, portfolio: p.importName }));

  // The accepted adapter, then the report controls.
  let rows: IbkrOutputRow[];
  let structure: IbkrStructure;
  let controls: IbkrControls;
  try {
    const parsed = parseIbkrFlexReport(bytes, accounts);
    rows = parsed.rows;
    structure = parsed.structure;
    // An account without rows is never inferred to be dormant, nor treated
    // as incomplete because of its age of last activity: the user confirms
    // it had no activity, or the report is refused as missing its data.
    const withoutRows = ibkr.filter((p) => structure.expectedAliasesNotObserved.includes(p.alias));
    const unknown = [...noActivity].filter((id) => !ibkr.some((p) => p.id === id));
    if (unknown.length > 0) return stopped('invalid_confirmation', 'A "no activity" confirmation names a portfolio that is not linked to an IBKR account.');
    const contradicted = ibkr.filter((p) => noActivity.has(p.id) && !withoutRows.includes(p));
    if (contradicted.length > 0) {
      return stopped('no_activity_contradicted',
        `${contradicted.map((p) => p.importName).join(', ')} has rows in this report, so it cannot be confirmed as having no activity.`);
    }
    const unconfirmed = withoutRows.filter((p) => !noActivity.has(p.id));
    if (unconfirmed.length > 0) {
      const missing = stopped('account_missing',
        `The report has no rows for ${unconfirmed.map((p) => p.importName).join(', ')}. A report must contain every linked IBKR account. ` +
        'If the account had no activity in the stated period, confirm that explicitly (it is recorded as your confirmation, not as verified). ' +
        'Otherwise its data is missing: request the combined report for all linked accounts.');
      if (missing.status === 'stopped') missing.stop.accounts = unconfirmed.map((p) => ({ portfolioId: p.id, portfolio: p.importName }));
      return missing;
    }
    controls = checkIbkrControls(bytes, accounts, rows);
  } catch (e) {
    if (e instanceof IbkrReportError) return stopped(e.code, e.message);
    throw e;
  }

  // The CSV import's own validation, on exactly the text the workbook would save.
  const records = parseImportCsv(ibkrRowsAsCsv(rows));
  if (records.length !== rows.length) return stopped('row_count_mismatch', `${rows.length} report rows became ${records.length} import rows.`);
  const validation = validateImportRecords(records, indexPortfoliosByName(portfolios), assets, aliases);
  const labelOf = (rowNum: number) => rowLabel(rows[rowNum - 2]);
  const invalid = [
    ...validation.errors.map((e) => ({ row: labelOf(e.row), reason: (e.issues ?? []).map((i: any) => i?.message ?? JSON.stringify(i)).join('; ') })),
    ...validation.ignoredRows.map((r) => ({ row: labelOf(r.row), reason: r.reason })),
  ];
  if (invalid.length > 0 || validation.cleaned.length !== rows.length) {
    return stopped('rows_not_valid',
      `${invalid.length} row(s) of this report fail the import rules. A broker report is imported whole or not at all.`, invalid);
  }
  const portfolioIdOfAlias = new Map(ibkr.map((p) => [p.alias, p.id]));
  for (const c of validation.cleaned) {
    if (c.portfolio_id !== portfolioIdOfAlias.get(rows[c.rowNum - 2].accountAlias)) {
      return stopped('portfolio_mismatch', `${labelOf(c.rowNum)} matched a portfolio other than its account's.`);
    }
  }
  // Observed activity: information only, never evidence of completeness.
  const observedActivity: ObservedActivity[] = ibkr.map((p) => {
    const dates = rows.filter((r) => r.accountAlias === p.alias).map((r) => r.date_time.slice(0, 10)).sort();
    return { portfolioId: p.id, portfolio: p.importName, rows: dates.length,
      firstActivity: dates[0] ?? null, lastActivity: dates[dates.length - 1] ?? null,
      noActivity: dates.length === 0 && noActivity.has(p.id) ? 'user_confirmed' : null };
  });
  const coverageRecord: CoverageRecord = {
    requested: { from: statedPeriod.from, to: statedPeriod.to },
    source: 'user_stated',
    verified: false,
    acceptedThrough: statedPeriod.to,
    checks: ['stated end is before the upload day', 'every linked account has rows or is confirmed by the user as without activity',
      'every report line is accounted for', 'FX control (exact decimal)', 'every row inside the stated period'],
    observedActivity,
    reliesOnStatedCoverage: false,
  };
  if (validation.seenNewTickers.size > 0) {
    return { status: 'needs_assets', portfolios: ibkr, newTickers: [...validation.seenNewTickers].sort(), controls,
      assets, statedPeriod, coverageRecord };
  }

  // Row building, exactly as the CSV confirm builds rows.
  const portfoliosById = Object.fromEntries(portfolios.map((p: any) => [p.id, { name: p.name, currency: p.base_currency ?? null }]));
  const fxQuotes = await loadFxQuotes(sb, validation.cleaned);
  const built = buildFinalRows(validation.cleaned, buildAssetsMap(assets as any[], aliases), portfoliosById, fxQuotes, 0);
  if (built.skippedCashLeg.length > 0 || built.finalRows.length !== rows.length) {
    return stopped('rows_not_built',
      `${rows.length - built.finalRows.length} row(s) could not be built. A broker report is imported whole or not at all.`,
      built.skippedCashLeg.map((s) => ({ row: labelOf(s.row), reason: s.reason })));
  }
  const reportRows: ReportRow[] = [];
  const tickers: string[] = [];
  built.finalRows.forEach((f: any, i: number) => {
    const a = rows[built.rowNums[i] - 2];
    tickers.push(a.ticker);
    reportRows.push({
      portfolio_id: f.portfolio_id, asset_id: f.asset_id, type: f.type, date: f.date,
      quantity: f.quantity, price: f.price, fee: f.fee, cash_value: f.cash_value, cash_ccy: f.cash_ccy,
      settle_value: f.settle_value, settle_ccy: f.settle_ccy, cash_fx_to_portfolio: f.cash_fx_to_portfolio,
      split_factor: f.split_factor, notes: f.notes,
      keyKind: a.keyKind, key: a.key, brokerTime: a.brokerTime, label: rowLabel(a),
    });
  });

  // The planner, with the acknowledgements whose binding holds.
  const portfolioIds = ibkr.map((p) => p.id);
  const ctx = await loadPlanContext(sb, userId, portfolioIds, { acceptStatedCoverage });
  const standInBaselines: string[] = [];
  const planPortfolios = ctx.portfolios.map((p) => {
    if (opts.standInBaseline && !isIsoDate(p.baseline)) {
      standInBaselines.push(p.portfolioId);
      return { ...p, baseline: opts.standInBaseline };
    }
    return p;
  });
  const coverage: Coverage = { from: statedPeriod.from, to: statedPeriod.to, completeThrough: coverageRecord.acceptedThrough };
  const planInput: PlanInput = { broker: 'IBKR', coverage, rows: reportRows, portfolios: planPortfolios, keysInOtherPortfolios: ctx.keysInOtherPortfolios };
  const res = planWithAcknowledgements(planInput, ctx.acknowledgements);
  // Did this plan need the user's stated coverage to reach the report's start?
  coverageRecord.reliesOnStatedCoverage = acceptStatedCoverage && planPortfolios.some((pp) => isIsoDate(pp.baseline)
    && statedPeriod.from > addDays(pp.lastCompleteThrough && pp.lastCompleteThrough > pp.baseline! ? pp.lastCompleteThrough : pp.baseline!, 1));
  return {
    status: 'planned', portfolios: ibkr, controls, statedPeriod, coverageRecord, coverage, acceptStatedCoverage, rows: reportRows, tickers,
    planInput, acknowledgements: ctx.acknowledgements, plan: res.plan, applied: res.applied.length, notApplied: res.notApplied,
    standInBaselines,
  };
}

function present(p: Prepared, mode: IbkrPreview['mode'], report: IbkrPreview['report']): IbkrPreview {
  const base = { mode, runId: null, fingerprint: null, report };
  if (p.status === 'stopped') return { ...base, status: 'stopped', stop: p.stop };
  const accounts = p.portfolios.map((x) => ({ portfolioId: x.id, portfolio: x.importName }));
  if (p.status === 'needs_assets') {
    return { ...base, status: 'needs_assets', accounts, statedPeriod: p.statedPeriod, coverage: p.coverageRecord, controls: p.controls };
  }
  const nameOf = new Map(p.portfolios.map((x) => [x.id, x.importName]));
  const existingById = new Map(p.planInput.portfolios.flatMap((x) => x.existing).map((t) => [t.id, t]));
  const real = mode === 'preview';
  return {
    ...base,
    status: p.plan.status,
    runId: real ? randomUUID() : null,
    fingerprint: real ? p.plan.fingerprint : null,
    accounts,
    statedPeriod: p.statedPeriod,
    coverage: p.coverageRecord,
    controls: p.controls,
    ...(p.standInBaselines.length > 0 ? { standInBaselines: p.standInBaselines.map((id) => ({
      portfolioId: id, standIn: p.coverage.to,
      note: 'No baseline is set. For this analysis only, every unmatched row is treated as unexplained (nothing counts as new). Not stored; cannot be confirmed.',
    })) } : {}),
    plan: {
      status: p.plan.status,
      counts: p.plan.counts,
      rows: p.plan.rows.map((r) => {
        const row = p.rows[r.index];
        const tx = r.transactionId ? existingById.get(r.transactionId) : undefined;
        return {
          label: row.label ?? `row ${r.index + 1}`, portfolio: nameOf.get(r.portfolio_id) ?? r.portfolio_id,
          date: row.date, type: row.type, ticker: p.tickers[r.index], sourceKey: r.sourceKey,
          outcome: r.outcome, reason: r.reason, detail: r.detail, transactionId: r.transactionId,
          ...(tx && r.outcome !== 'already_imported' ? { differingFields: differingFields(row, tx) } : {}),
        };
      }),
      existingReview: p.plan.existingReview.map((e) => ({ ...e, portfolio: nameOf.get(e.portfolio_id) ?? e.portfolio_id })),
      hardStops: p.plan.hardStops,
      holds: p.plan.holds,
      acknowledgementsApplied: p.applied,
      acknowledgementsNotApplied: p.notApplied,
    },
  };
}

// ---------------------------------------------------------------- public API

type Common = { supabase: SupabaseClient; userId: string; statedPeriod: StatedPeriod; today: string; confirmations?: CoverageConfirmations };

/**
 * Preview of a report already saved to the protected store (the route stores
 * it first). Writes nothing else. New tickers are looked up as the CSV preview
 * does; until they are created the report cannot be planned.
 */
export async function previewIbkrImport(args: Common & {
  report: { bytes: Uint8Array; sha256: string; filename?: string | null };
}): Promise<IbkrPreview> {
  const p = await prepare(args.supabase, args.userId, args.report.bytes, args.statedPeriod, { today: args.today, confirmations: args.confirmations });
  const out = present(p, 'preview', { sha256: args.report.sha256, filename: args.report.filename ?? null });
  if (p.status === 'needs_assets') {
    const { newTickers, omittedNewTickers } = await lookupNewTickers(new Set(p.newTickers));
    out.newTickers = newTickers.map((t) => ({ ticker: t.ticker, name: t.name, currency: t.currency, needsManualCurrency: t.needsManualCurrency }));
    out.omittedNewTickers = omittedNewTickers;
  }
  return out;
}

type Stored = { bytes: Uint8Array; path: string };

async function storedReport(sha256: string, store?: StoreOptions): Promise<Stored | Stop> {
  if (!/^[0-9a-f]{64}$/.test(sha256 ?? '')) return { code: 'invalid_request', message: 'Invalid report SHA-256.' };
  try {
    const bytes = await readStoredReport({ sha256 }, store);
    return { bytes, path: path.join(await reportStoreRoot(store), sha256) };
  } catch (e) {
    return { code: 'report_unavailable', message: `The stored report could not be read and verified: ${String((e as Error).message ?? e)}` };
  }
}

/**
 * Confirms an approved preview. Re-reads the stored report (SHA-256 re-checked),
 * rebuilds every row and the plan from current data, then hands over to
 * confirmIngest, which commits only if the plan is ready and has exactly the
 * approved fingerprint, records transfers and verifies the committed rows by
 * read-back (a mismatch holds the run).
 */
export async function confirmIbkrImport(args: Common & {
  runId: string; reportSha256: string; approvedFingerprint: string; filename?: string | null; store?: StoreOptions;
}): Promise<RunOutcome & { stop?: Stop }> {
  const stored = await storedReport(args.reportSha256, args.store);
  if ('code' in stored) return { runId: args.runId, status: 'refused', code: stored.code, message: `${stored.message} Nothing was done.`, stop: stored };
  const p = await prepare(args.supabase, args.userId, stored.bytes, args.statedPeriod, { today: args.today, confirmations: args.confirmations });
  if (p.status !== 'planned') {
    const stop: Stop = p.status === 'stopped' ? p.stop : { code: 'needs_assets', message: 'The report has tickers that are not assets yet.' };
    return { runId: args.runId, status: 'refused', code: stop.code, message: `${stop.message} Nothing was done.`, stop };
  }
  return confirmIngest({
    supabase: args.supabase, userId: args.userId, runId: args.runId, approvedFingerprint: args.approvedFingerprint,
    origin: 'manual', broker: 'IBKR', coverage: p.coverage, coverageSource: 'user_stated', acceptStatedCoverage: p.acceptStatedCoverage,
    portfolioIds: p.portfolios.map((x) => x.id), rows: p.rows,
    report: { sha256: args.reportSha256, filename: args.filename ?? null, path: stored.path },
    reconciliation: { statedPeriod: p.statedPeriod, coverage: p.coverageRecord, controls: p.controls },
  });
}

/**
 * Records "handled" acknowledgements for open review items of an approved
 * preview (see acknowledge.ts). The report is re-read and re-planned first.
 */
export async function acknowledgeIbkrReviewItems(args: Common & {
  reportSha256: string; approvedFingerprint: string; items: AcknowledgementItem[]; note: string; store?: StoreOptions;
}): Promise<AcknowledgementResult> {
  const stored = await storedReport(args.reportSha256, args.store);
  if ('code' in stored) return { status: 'refused', code: stored.code, message: `${stored.message} Nothing was recorded.` };
  const p = await prepare(args.supabase, args.userId, stored.bytes, args.statedPeriod, { today: args.today, confirmations: args.confirmations });
  if (p.status !== 'planned') {
    return { status: 'refused', code: p.status === 'stopped' ? p.stop.code : 'needs_assets', message: 'The report cannot be planned. Nothing was recorded.' };
  }
  return recordAcknowledgements({
    supabase: args.supabase, input: p.planInput, stored: p.acknowledgements,
    approvedFingerprint: args.approvedFingerprint, items: args.items, note: args.note,
  });
}

/**
 * Creates the confirmed new assets of a stored report, with the CSV import's
 * own asset creation. Only tickers this report needs (or their ".L" form, as
 * the lookup may return) can be created. Then preview again.
 */
export async function createIbkrAssets(args: Common & {
  reportSha256: string; confirmedTickers: string[]; manualTickerMetadata: Record<string, ManualTickerMetadata>; store?: StoreOptions;
}): Promise<{ status: 'created' | 'refused' | 'missing_currency'; code: string | null; message: string; tickers?: string[] }> {
  const stored = await storedReport(args.reportSha256, args.store);
  if ('code' in stored) return { status: 'refused', code: stored.code, message: stored.message };
  const p = await prepare(args.supabase, args.userId, stored.bytes, args.statedPeriod, { today: args.today, confirmations: args.confirmations });
  if (p.status !== 'needs_assets') return { status: 'refused', code: 'no_new_assets', message: 'This report needs no new assets.' };
  const allowed = new Set(p.newTickers.flatMap((t) => [t, `${t.replace(/\.L$/, '')}.L`]));
  const confirmed = (Array.isArray(args.confirmedTickers) ? args.confirmedTickers : [])
    .map((t) => String(t ?? '').trim().toUpperCase()).filter(Boolean);
  if (confirmed.length === 0 || confirmed.some((t) => !allowed.has(t))) {
    return { status: 'refused', code: 'ticker_not_in_report', message: 'Only tickers this report needs can be created.' };
  }
  const res = await createConfirmedAssets(args.supabase, confirmed, args.manualTickerMetadata ?? {}, p.assets);
  if (res.status === 'missing') {
    return { status: 'missing_currency', code: 'missing_currency', message: 'Missing currency for new tickers.', tickers: res.missing.map((m) => m.ticker) };
  }
  return { status: 'created', code: null, message: 'Assets processed. Preview the report again.', tickers: res.tickerMetas.map((m) => m.ticker) };
}

// ---------------------------------------------------------------- dry run (analysis only)

const WRITE_METHODS = new Set(['insert', 'update', 'upsert', 'delete']);

/**
 * A client that can only read: every write method of a table and every
 * database function call throws before anything reaches the database. Reads
 * (`select` and its filters) pass through unchanged.
 */
export function readOnlyClient(sb: SupabaseClient): SupabaseClient {
  return {
    from: (table: string) => {
      const q = sb.from(table);
      return new Proxy(q, {
        get(t, prop, recv) {
          if (typeof prop === 'string' && WRITE_METHODS.has(prop)) {
            return () => { throw new IngestError('read_only', `Dry run: ${prop} on ${table} is not allowed.`); };
          }
          const v = Reflect.get(t, prop, recv);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
    },
    rpc: () => { throw new IngestError('read_only', 'Dry run: database functions are not allowed.'); },
  } as unknown as SupabaseClient;
}

/**
 * Read-only analysis of a report: the same preparation as a real preview,
 * through a read-only client, with no storage, no run, no run id and no
 * fingerprint. Portfolios without a baseline are planned against a stand-in
 * (the stated end date: nothing counts as new), never stored.
 */
export async function dryRunIbkrImport(args: Common & { bytes: Uint8Array; sha256: string; filename?: string | null }): Promise<IbkrPreview> {
  const sb = readOnlyClient(args.supabase);
  const p = await prepare(sb, args.userId, args.bytes, args.statedPeriod,
    { today: args.today, confirmations: args.confirmations, standInBaseline: validStatedPeriod(args.statedPeriod) ? args.statedPeriod.to : undefined });
  const out = present(p, 'dry_run_analysis', { sha256: args.sha256, filename: args.filename ?? null });
  // Name the missing tickers (no lookup: a dry run makes no network calls).
  if (p.status === 'needs_assets') {
    out.newTickers = p.newTickers.map((ticker) => ({ ticker, name: null, currency: null, needsManualCurrency: true }));
  }
  return out;
}
