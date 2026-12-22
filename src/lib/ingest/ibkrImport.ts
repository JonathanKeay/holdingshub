// Native IBKR import: server preview and confirm (broker ingestion step 2,
// batch 2c; docs/BROKER-INGESTION-DESIGN.md §3–§9, §16).
//
// Server-side only (service-role client; the caller authenticates and passes
// the user's id). One IBKR Flex report from the "HoldingsHub Export v2" query
// (header and trailer records, account numbers; required since 2026-12-17)
// listing every linked account:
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
// Account identity (§4): only by IBKR account number. Every IBKR portfolio
// link must be an account number, every account the report lists (including
// one with only empty sections) must be linked, and every linked account must
// be listed. An original-format report (aliases only) is refused here: it
// stays readable only by the parity and analysis tools, and the Excel
// workbook plus HoldingsHub CSV import remain the fallback.
//
// Coverage (§5): the report's own period from IBKR's header (coverage source
// 'report_metadata', verified). Day boundaries are evaluated in IBKR's time
// zone (ibkrTime.ts): the period must end before today there, and the report
// must have been generated after its last day and not in the future. Every
// row must fall inside the period. This is evidence of the reporting period
// only: it does not authenticate the uploaded file, and it is not a financial
// reconciliation (COVERAGE_EVIDENCE_SCOPE). OBSERVED ACTIVITY (each account's
// first and last row date) is information only. An account IBKR lists with
// all five sections empty had no activity, by the broker's own report; a
// user's "no activity" confirmation is no longer accepted.
//
// Confirm never trusts rows from the client: it re-reads the stored report
// (SHA-256 re-checked) and rebuilds everything.
//
// Dry runs (dryRunIbkrImport) are analysis only: read-only database access,
// no report storage, no run, no fingerprint and no run id. Where a portfolio
// has no baseline they use a STAND-IN (the report's end date, so nothing counts
// as new). The stand-in is never stored, and a dry-run result cannot be
// confirmed: it carries no fingerprint, and confirm recomputes from stored data.

import type { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import {
  parseIbkrFlexReport, ibkrReportFormatOf, IbkrReportError, IBKR_OUTPUT_COLUMNS,
  type IbkrAccount, type IbkrOutputRow, type IbkrStructure,
} from '@/lib/ingest/adapters/ibkr';
import { ibkrToday, ibkrLocalTimeToInstant, IBKR_TIME_ZONE } from '@/lib/ingest/adapters/ibkrTime';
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
import { loadPlanContext, confirmIngest, IngestError, type RunOutcome, type AutomationGuard } from '@/lib/ingest/commit';
import { readStoredReport, reportStoreRoot, type StoreOptions } from '@/lib/ingest/reportStore';
import path from 'node:path';
import { recordAcknowledgements, type AcknowledgementItem, type AcknowledgementResult } from '@/lib/ingest/acknowledge';

// ---------------------------------------------------------------- types

export const IBKR_REF_PREFIX = 'IBKR:';

/** IBKR account numbers (e.g. U1234567): the only accepted identity of an IBKR account. */
export const IBKR_ACCOUNT_NUMBER_RE = /^U\d{5,}$/;

/** Shortened for display and records (U…567); a full account number is never returned to the page or stored on a run. */
export function shortAccount(account: string): string {
  return IBKR_ACCOUNT_NUMBER_RE.test(account) ? `U…${account.slice(-3)}` : account;
}

export const ORIGINAL_FORMAT_MESSAGE =
  'This is an original-format IBKR Flex report, which identifies accounts by alias only. ' +
  'The native import needs a report from the HoldingsHub Export v2 query (account numbers, header and trailer records). ' +
  'Alternatively, use the Excel workbook and import its output as a HoldingsHub CSV.';
export const NOT_V2_MESSAGE =
  'This file is not an IBKR report from the HoldingsHub Export v2 query (it does not start with IBKR\'s report header), so it cannot be imported here.';

/** Coverage evidence is kept distinct from other assurances (recorded on every run). */
export const COVERAGE_EVIDENCE_SCOPE =
  'The period is IBKR\'s own statement in the report header, checked for internal consistency and completeness. ' +
  'It does not authenticate the uploaded file and is not a financial reconciliation.';

/** The report's own period (IBKR's header). */
export type ReportPeriod = { from: string; to: string };
/** Kept for the run records written before v2 (user-stated periods). */
export type StatedPeriod = ReportPeriod;

/** Per linked account: what the report itself contains. Information only, never evidence of completeness. */
export type ObservedActivity = {
  portfolioId: string;
  portfolio: string;
  rows: number;
  firstActivity: string | null;
  lastActivity: string | null;
  /** The account number, shortened (U…567). */
  account: string;
  /** Set only when IBKR lists the account with all five sections empty: no activity, evidenced by the broker's report. */
  noActivity: 'broker_evidenced' | null;
};

/** Recorded on the run (reconciliation.report.coverage) and shown in the preview. */
export type CoverageRecord = {
  /** The period the report was run for, as IBKR states it in the report header (BOF). */
  requested: ReportPeriod;
  /** Broker evidence of the reporting period (§5): the report's own header. */
  source: 'report_metadata';
  verified: true;
  /** The run's complete_through: the report's last day. */
  acceptedThrough: string;
  /** The checks that had to pass for the period to be accepted. */
  checks: string[];
  /** What this coverage evidence does and does not establish (COVERAGE_EVIDENCE_SCOPE). */
  evidenceScope: string;
  /** The report header as written by IBKR. Account numbers shortened. */
  report: {
    format: 'ibkr_flex_v2'; queryName: string; generated: string; generatedTimeZone: string; generatedAtUtc: string; accounts: string[];
  };
  observedActivity: ObservedActivity[];
  /** True when the user explicitly relied on earlier user-stated (unverified) coverage to reach this report's start. */
  reliesOnStatedCoverage: boolean;
};

/** The user's explicit confirmations, sent with preview, acknowledge, create_assets and confirm alike. */
export type CoverageConfirmations = {
  /** No longer accepted (v2 reports list every account): any value is refused (confirmation_not_applicable). */
  noActivity?: string[];
  /** The user relies on earlier user-stated coverage where verified coverage does not reach this report's start. */
  acceptStatedCoverage?: boolean;
};

/** Why a report was refused. Nothing from it can be imported. */
export type Stop = {
  code: string; message: string; rows?: { row: string; reason: string }[];
  /** account_missing only: the linked accounts the report does not list (friendly names, no account numbers). */
  accounts?: { portfolioId: string; portfolio: string }[];
};

type IbkrPortfolio = { id: string; name: string; importName: string; /** Full IBKR account number (server-side only). */ account: string };

type Prepared =
  | { status: 'stopped'; stop: Stop }
  | { status: 'needs_assets'; portfolios: IbkrPortfolio[]; newTickers: string[]; controls: IbkrControls;
      assets: ImportAsset[]; period: ReportPeriod; coverageRecord: CoverageRecord }
  | { status: 'planned'; portfolios: IbkrPortfolio[]; controls: IbkrControls; period: ReportPeriod;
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
  /** Set by the route for "Preview latest retrieved report": how and when the automated job obtained this report. */
  retrieved?: {
    receivedAtUtc: string; retrieval: 'fresh' | 're_served' | 'unknown'; generated: string; period: { from: string; to: string };
    /** Step 4: the automation's latest projected reconciliation of exactly this report, if any (a projection, never a binding reconciliation). */
    projection?: { passed: boolean; reconciliationDate: string | null; atUtc: string } | null;
  };
  stop?: Stop;
  accounts?: { portfolioId: string; portfolio: string; /** Shortened account number (U…567). */ account: string }[];
  /** The report's own period (IBKR's header). */
  period?: ReportPeriod;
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


// ---------------------------------------------------------------- preparation (shared by preview, confirm, acknowledge, dry run)

type PrepareOptions = {
  /** The current instant: "today" and the generation-time check are evaluated in IBKR's time zone (ibkrTime.ts). */
  now: Date;
  /** Dry run only: plan portfolios without a baseline against the report's end date as a stand-in. Never stored. */
  standInBaselineAtPeriodEnd?: boolean;
  confirmations?: CoverageConfirmations;
};

async function prepare(sb: SupabaseClient, userId: string, bytes: Uint8Array, opts: PrepareOptions): Promise<Prepared> {
  if (!(opts.now instanceof Date) || Number.isNaN(opts.now.getTime())) return stopped('invalid_request', 'The current time is unknown.');

  // Only the account-numbered v2 report is accepted: it is the only one that
  // identifies each account positively and states its own period.
  const format = ibkrReportFormatOf(bytes);
  if (format === 'original') return stopped('original_format_not_accepted', ORIGINAL_FORMAT_MESSAGE);
  if (format !== 'v2') return stopped('not_v2_report', NOT_V2_MESSAGE);

  // "No activity" is evidenced by IBKR in a v2 report; a user confirmation is never accepted.
  if (Array.isArray(opts.confirmations?.noActivity) && opts.confirmations!.noActivity!.length > 0) {
    return stopped('confirmation_not_applicable',
      'A "no activity" confirmation is not accepted: the report itself lists every account, including any without activity.');
  }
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

  // Account identity: from data only (portfolios.broker_account_ref), and
  // only by IBKR account number. A link holding anything else (such as an
  // alias) stops the import: an alias cannot tell two accounts apart.
  const ibkr: IbkrPortfolio[] = [];
  for (const p of portfolios) {
    const r = p.broker_account_ref;
    if (typeof r !== 'string' || !r.startsWith(IBKR_REF_PREFIX)) continue;
    const importName = effectiveImportName(p);
    if (!importName) return stopped('invalid_account_map', 'An IBKR portfolio has no import name.');
    const account = r.slice(IBKR_REF_PREFIX.length);
    if (!IBKR_ACCOUNT_NUMBER_RE.test(account)) {
      return stopped('account_ref_not_account_number',
        `The IBKR link of ${importName} is not an IBKR account number. IBKR reports are imported only for portfolios linked by account number.`);
    }
    ibkr.push({ id: p.id, name: p.name, importName, account });
  }
  if (ibkr.length === 0) return stopped('no_ibkr_accounts', 'No portfolio is linked to an IBKR account, so no IBKR report can be imported.');
  ibkr.sort((a, b) => (a.id < b.id ? -1 : 1));
  const accounts: IbkrAccount[] = ibkr.map((p) => ({ alias: p.account, portfolio: p.importName }));

  // The accepted adapter, then the report controls.
  let rows: IbkrOutputRow[];
  let structure: IbkrStructure;
  let controls: IbkrControls;
  try {
    const parsed = parseIbkrFlexReport(bytes, accounts);
    rows = parsed.rows;
    structure = parsed.structure;
    if (structure.format !== 'v2' || !structure.v2) return stopped('not_v2_report', NOT_V2_MESSAGE);
    // Every account IBKR lists is linked (the adapter refuses any other) and
    // is an account number; every linked account must be listed.
    const listed = structure.v2.accounts.map((a) => a.account);
    if (listed.some((a) => !IBKR_ACCOUNT_NUMBER_RE.test(a))) {
      return stopped('account_not_identified', 'The report names an account by something other than an IBKR account number.');
    }
    const missing = ibkr.filter((p) => !listed.includes(p.account));
    if (missing.length > 0) {
      const stop = stopped('account_missing',
        `The report does not list ${missing.map((p) => p.importName).join(', ')}. A report must list every linked IBKR account ` +
        '(IBKR lists an account without activity with empty sections). Run the HoldingsHub Export v2 query for all linked accounts.');
      if (stop.status === 'stopped') stop.stop.accounts = missing.map((p) => ({ portfolioId: p.id, portfolio: p.importName }));
      return stop;
    }
    controls = checkIbkrControls(bytes, accounts, rows);
  } catch (e) {
    if (e instanceof IbkrReportError) return stopped(e.code, e.message);
    throw e;
  }

  // Coverage: the report's own period (IBKR's header), evaluated in IBKR's time zone.
  const header = structure.v2.header;
  const period: ReportPeriod = { from: header.from, to: header.to };
  const today = ibkrToday(opts.now);
  if (period.to >= today) {
    return stopped('period_not_complete',
      `The report's period ends on ${period.to}, which is not before today in IBKR's time zone (${today}). ` +
      'Only complete days can be imported: run the report for a period ending yesterday or earlier.');
  }
  const generatedAt = ibkrLocalTimeToInstant(header.generated);
  if (!generatedAt) return stopped('invalid_report_header', `The report's generation time "${header.generated}" is not a valid time in IBKR's time zone.`);
  const generatedDate = header.generated.slice(0, 10);
  if (generatedDate <= period.to) {
    return stopped('report_generated_too_early',
      `The report was generated on ${generatedDate}, not after its period's last day (${period.to}), so that day may be incomplete. ` +
      'Run the report again now.');
  }
  if (generatedAt.getTime() > opts.now.getTime()) {
    return stopped('report_generated_in_future', 'The report states a generation time later than now. It cannot be relied on.');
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
  const portfolioIdOfAccount = new Map(ibkr.map((p) => [p.account, p.id]));
  for (const c of validation.cleaned) {
    if (c.portfolio_id !== portfolioIdOfAccount.get(rows[c.rowNum - 2].accountAlias)) {
      return stopped('portfolio_mismatch', `${labelOf(c.rowNum)} matched a portfolio other than its account's.`);
    }
  }
  // Observed activity: information only, never evidence of completeness. An
  // account IBKR lists with all five sections empty had no activity, by the
  // broker's own report.
  const observedActivity: ObservedActivity[] = ibkr.map((p) => {
    const dates = rows.filter((r) => r.accountAlias === p.account).map((r) => r.date_time.slice(0, 10)).sort();
    const listedEmpty = structure.v2!.accounts.some((a) => a.account === p.account && Object.values(a.sections).every((x) => x.rows === 0));
    return { portfolioId: p.id, portfolio: p.importName, account: shortAccount(p.account), rows: dates.length,
      firstActivity: dates[0] ?? null, lastActivity: dates[dates.length - 1] ?? null,
      noActivity: listedEmpty ? 'broker_evidenced' : null };
  });
  const coverageRecord: CoverageRecord = {
    requested: { from: period.from, to: period.to },
    source: 'report_metadata',
    verified: true,
    acceptedThrough: period.to,
    checks: ['report header and trailer records complete and consistent (every section count, every account closed, end-of-file record)',
      'every linked account listed by account number', 'period ends before today in IBKR\'s time zone',
      'report generated after its period\'s last day, and not in the future',
      'every report line is accounted for', 'FX control (exact decimal)', 'every row inside the report\'s period'],
    evidenceScope: COVERAGE_EVIDENCE_SCOPE,
    report: {
      format: 'ibkr_flex_v2', queryName: header.queryName, generated: header.generated, generatedTimeZone: IBKR_TIME_ZONE,
      generatedAtUtc: generatedAt.toISOString(), accounts: structure.v2.accounts.map((a) => shortAccount(a.account)),
    },
    observedActivity,
    reliesOnStatedCoverage: false,
  };
  if (validation.seenNewTickers.size > 0) {
    return { status: 'needs_assets', portfolios: ibkr, newTickers: [...validation.seenNewTickers].sort(), controls,
      assets, period, coverageRecord };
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
    if (opts.standInBaselineAtPeriodEnd && !isIsoDate(p.baseline)) {
      standInBaselines.push(p.portfolioId);
      return { ...p, baseline: period.to };
    }
    return p;
  });
  const coverage: Coverage = { from: period.from, to: period.to, completeThrough: coverageRecord.acceptedThrough };
  const planInput: PlanInput = { broker: 'IBKR', coverage, rows: reportRows, portfolios: planPortfolios, keysInOtherPortfolios: ctx.keysInOtherPortfolios };
  const res = planWithAcknowledgements(planInput, ctx.acknowledgements);
  // Did this plan need the user's stated coverage to reach the report's start?
  coverageRecord.reliesOnStatedCoverage = acceptStatedCoverage && planPortfolios.some((pp) => isIsoDate(pp.baseline)
    && period.from > addDays(pp.lastCompleteThrough && pp.lastCompleteThrough > pp.baseline! ? pp.lastCompleteThrough : pp.baseline!, 1));
  return {
    status: 'planned', portfolios: ibkr, controls, period, coverageRecord, coverage, acceptStatedCoverage, rows: reportRows, tickers,
    planInput, acknowledgements: ctx.acknowledgements, plan: res.plan, applied: res.applied.length, notApplied: res.notApplied,
    standInBaselines,
  };
}

function present(p: Prepared, mode: IbkrPreview['mode'], report: IbkrPreview['report']): IbkrPreview {
  const base = { mode, runId: null, fingerprint: null, report };
  if (p.status === 'stopped') return { ...base, status: 'stopped', stop: p.stop };
  const accounts = p.portfolios.map((x) => ({ portfolioId: x.id, portfolio: x.importName, account: shortAccount(x.account) }));
  if (p.status === 'needs_assets') {
    return { ...base, status: 'needs_assets', accounts, period: p.period, coverage: p.coverageRecord, controls: p.controls };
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
    period: p.period,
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

/** The period comes from the report itself; `now` is the current instant (day boundaries in IBKR's time zone). */
type Common = { supabase: SupabaseClient; userId: string; now: Date; confirmations?: CoverageConfirmations };

/**
 * Preview of a report already saved to the protected store (the route stores
 * it first). Writes nothing else. New tickers are looked up as the CSV preview
 * does; until they are created the report cannot be planned.
 */
export async function previewIbkrImport(args: Common & {
  report: { bytes: Uint8Array; sha256: string; filename?: string | null };
}): Promise<IbkrPreview> {
  const p = await prepare(args.supabase, args.userId, args.report.bytes, { now: args.now, confirmations: args.confirmations });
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
  const p = await prepare(args.supabase, args.userId, stored.bytes, { now: args.now, confirmations: args.confirmations });
  if (p.status !== 'planned') {
    const stop: Stop = p.status === 'stopped' ? p.stop : { code: 'needs_assets', message: 'The report has tickers that are not assets yet.' };
    return { runId: args.runId, status: 'refused', code: stop.code, message: `${stop.message} Nothing was done.`, stop };
  }
  return confirmIngest({
    supabase: args.supabase, userId: args.userId, runId: args.runId, approvedFingerprint: args.approvedFingerprint,
    origin: 'manual', broker: 'IBKR', coverage: p.coverage, coverageSource: 'report_metadata', acceptStatedCoverage: p.acceptStatedCoverage,
    portfolioIds: p.portfolios.map((x) => x.id), rows: p.rows,
    report: { sha256: args.reportSha256, filename: args.filename ?? null, path: stored.path },
    reconciliation: { period: p.period, coverage: p.coverageRecord, controls: p.controls },
  });
}

/**
 * Step 5 (§17 step 8): the AUTOMATED confirm. The same stored report, the
 * same preparation (through the read-only client: preparation never writes)
 * and the same confirmIngest as the manual confirm, with origin 'automated',
 * broker-evidenced coverage only (no stated-coverage reliance, no
 * confirmations), the plan fingerprint the pre-import reconciliation used,
 * the automation guard (checked by ingest_commit under the owner lock) and
 * the attempt's own clock (so the committed rows equal the projected rows,
 * created_at included). Nothing else differs from a manual confirm.
 */
export async function confirmIbkrAutomated(args: {
  supabase: SupabaseClient; userId: string; now: Date; runId: string; reportSha256: string; approvedFingerprint: string;
  guard: AutomationGuard; automation: Record<string, unknown>; store?: StoreOptions;
}): Promise<RunOutcome & { stop?: Stop }> {
  const stored = await storedReport(args.reportSha256, args.store);
  if ('code' in stored) return { runId: args.runId, status: 'refused', code: stored.code, message: `${stored.message} Nothing was done.`, stop: stored };
  const p = await prepare(readOnlyClient(args.supabase), args.userId, stored.bytes, { now: args.now });
  if (p.status !== 'planned') {
    const stop: Stop = p.status === 'stopped' ? p.stop : { code: 'needs_assets', message: 'The report has tickers that are not assets yet.' };
    return { runId: args.runId, status: 'refused', code: stop.code, message: `${stop.message} Nothing was done.`, stop };
  }
  if (p.acceptStatedCoverage) {
    return { runId: args.runId, status: 'refused', code: 'coverage_not_verified', message: 'An automated import never relies on stated coverage. Nothing was done.' };
  }
  return confirmIngest({
    supabase: args.supabase, userId: args.userId, runId: args.runId, approvedFingerprint: args.approvedFingerprint,
    origin: 'automated', broker: 'IBKR', coverage: p.coverage, coverageSource: 'report_metadata',
    portfolioIds: p.portfolios.map((x) => x.id), rows: p.rows,
    report: { sha256: args.reportSha256, filename: null, path: stored.path },
    reconciliation: { period: p.period, coverage: p.coverageRecord, controls: p.controls, automation: args.automation },
    automationGuard: args.guard, now: () => args.now.getTime(),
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
  const p = await prepare(args.supabase, args.userId, stored.bytes, { now: args.now, confirmations: args.confirmations });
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
  const p = await prepare(args.supabase, args.userId, stored.bytes, { now: args.now, confirmations: args.confirmations });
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

/** The only database function the read-only client may call (read-only, STABLE; migration 20261222090000). */
export const READ_ONLY_FUNCTION = 'ledger_fingerprint';

/**
 * A client that can only read: every write method of a table and every
 * database function call except ledger_fingerprint (read-only) throws before
 * anything reaches the database. Reads (`select` and its filters) pass
 * through unchanged.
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
    // Step 5: the one read-only database function (STABLE; reads only), so the
    // read-only paths use the same ledger fingerprint as the commit guard.
    rpc: (fn: string, args?: Record<string, unknown>) => {
      if (fn === READ_ONLY_FUNCTION) return sb.rpc(fn, args);
      throw new IngestError('read_only', 'Dry run: database functions are not allowed.');
    },
  } as unknown as SupabaseClient;
}

/**
 * Read-only analysis of a report: the same preparation as a real preview,
 * through a read-only client, with no storage, no run, no run id and no
 * fingerprint. Portfolios without a baseline are planned against a stand-in
 * (the report's end date: nothing counts as new), never stored.
 */
export async function dryRunIbkrImport(args: Common & { bytes: Uint8Array; sha256: string; filename?: string | null }): Promise<IbkrPreview> {
  const sb = readOnlyClient(args.supabase);
  const p = await prepare(sb, args.userId, args.bytes, { now: args.now, confirmations: args.confirmations, standInBaselineAtPeriodEnd: true });
  const out = present(p, 'dry_run_analysis', { sha256: args.sha256, filename: args.filename ?? null });
  // Name the missing tickers (no lookup: a dry run makes no network calls).
  if (p.status === 'needs_assets') {
    out.newTickers = p.newTickers.map((ticker) => ({ ticker, name: null, currency: null, needsManualCurrency: true }));
  }
  return out;
}

/** The server-side result of planning a report read-only (automated reconciliation; never sent to a page: it holds full account numbers). */
export type IbkrReadOnlyPlan =
  | { status: 'stopped'; stop: Stop }
  | { status: 'needs_assets'; newTickers: string[] }
  | { status: 'planned'; portfolios: { id: string; importName: string; account: string }[]; period: ReportPeriod;
      coverageRecord: CoverageRecord; controls: IbkrControls; rows: ReportRow[]; plan: IngestPlan };

/**
 * The same preparation and plan as a real preview, through a read-only client
 * (every write and database function call refused), with the portfolios' real
 * baselines (no stand-in), no storage and no run. Used by the automated
 * reconciliation (§17) to project the planned rows; it commits nothing.
 */
export async function planIbkrReportReadOnly(args: Common & { bytes: Uint8Array }): Promise<IbkrReadOnlyPlan> {
  const p = await prepare(readOnlyClient(args.supabase), args.userId, args.bytes, { now: args.now, confirmations: args.confirmations });
  if (p.status === 'stopped') return { status: 'stopped', stop: p.stop };
  if (p.status === 'needs_assets') return { status: 'needs_assets', newTickers: p.newTickers };
  return {
    status: 'planned', portfolios: p.portfolios.map((x) => ({ id: x.id, importName: x.importName, account: x.account })),
    period: p.period, coverageRecord: p.coverageRecord, controls: p.controls, rows: p.rows, plan: p.plan,
  };
}
