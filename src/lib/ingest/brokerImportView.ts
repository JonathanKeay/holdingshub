// Broker report import on the import page (broker ingestion step 2, batch 2d).
//
// Plain helpers for src/app/import: which report types the page offers, how a
// chosen file is recognised from its first line, when Confirm may be used,
// how a confirm outcome is described, and the record of a confirm whose
// outcome is not yet known (kept in the browser so a lost reply can be
// recovered with the SAME run id). No decisions about rows, coverage or
// accounting are made here: the server (/api/import-broker) is the authority
// and this module only presents what it returns.
//
// Type-only imports: nothing server-side is bundled into the page.

import type { IbkrPreview } from '@/lib/ingest/ibkrImport';
import { isIbkrSectionHeaderLine, isIbkrV2HeaderLine } from '@/lib/ingest/adapters/ibkr';

// ---------------------------------------------------------------- report types

export type BrokerCode = 'IBKR'; // Trading 212 is added here later ('T212'), with its own entry below.

export type CsvFormat = { id: 'holdingshub_csv'; label: string; flow: 'csv' };
export type BrokerFormat = {
  id: string;
  label: string;
  flow: 'broker';
  broker: BrokerCode;
  /** Short name used in messages, e.g. "IBKR". */
  brokerName: string;
  /** True when a file's first line shows it is a report this type imports. */
  recognise: (firstLine: string) => boolean;
  /** A report of this broker that the native import does not accept, with the reason and the alternative. */
  unsupported?: { recognise: (firstLine: string) => boolean; message: string };
};

/**
 * Shown for an original-format IBKR report: identity by alias only, so the
 * native import refuses it (the server says the same). The Excel/CSV route is
 * unchanged.
 */
export const IBKR_ORIGINAL_FORMAT_NOTE =
  'This is an original-format IBKR Flex report, which identifies accounts by alias only, so it cannot be imported directly. ' +
  'Use a report from the HoldingsHub Export v2 query, or use the Excel workbook and import its output as a HoldingsHub CSV.';
export type ReportFormat = CsvFormat | BrokerFormat;

/**
 * The page's report types. The HoldingsHub CSV (including the Excel
 * workbooks' output) is the default and is handled exactly as before. A
 * broker's original report is added as one entry; the page, the route
 * (?broker=) and the outcome handling need no change.
 */
export const REPORT_FORMATS: readonly ReportFormat[] = [
  { id: 'holdingshub_csv', label: 'HoldingsHub CSV', flow: 'csv' },
  {
    id: 'ibkr_flex', label: 'IBKR Flex report (HoldingsHub Export v2)', flow: 'broker', broker: 'IBKR', brokerName: 'IBKR',
    recognise: isIbkrV2HeaderLine,
    unsupported: { recognise: isIbkrSectionHeaderLine, message: IBKR_ORIGINAL_FORMAT_NOTE },
  },
];

export const DEFAULT_FORMAT_ID = 'holdingshub_csv';

export function formatById(id: string): ReportFormat {
  return REPORT_FORMATS.find((f) => f.id === id) ?? REPORT_FORMATS[0];
}

/** The first line of a file's text, without a byte-order mark. */
export function firstLineOf(text: string): string {
  const t = text.replace(/^\uFEFF/, '');
  const i = t.search(/\r|\n/);
  return i === -1 ? t : t.slice(0, i);
}

/** The broker report type a file's first line shows, if any. Never used to restrict the HoldingsHub CSV. */
export function recogniseBrokerReport(firstLine: string): BrokerFormat | null {
  for (const f of REPORT_FORMATS) if (f.flow === 'broker' && f.recognise(firstLine)) return f;
  return null;
}

/**
 * For the HoldingsHub CSV type: an advisory note only when the file is
 * positively an original broker report. Preview stays available either way,
 * so no previously accepted CSV is restricted.
 */
export function csvAdvisory(firstLine: string | null): string | null {
  if (firstLine === null) return null;
  const f = recogniseBrokerReport(firstLine);
  if (f) {
    return `This file looks like an original ${f.brokerName} report. To import it directly, choose "${f.label}" as the report type. ` +
      'Previewing it as a HoldingsHub CSV is still possible.';
  }
  for (const b of REPORT_FORMATS) {
    if (b.flow === 'broker' && b.unsupported?.recognise(firstLine)) {
      return `This file looks like an original ${b.brokerName} report. ${b.unsupported.message} Previewing it as a HoldingsHub CSV is still possible.`;
    }
  }
  return null;
}

/** For a broker type: null when the file can be previewed, otherwise why not. */
export function brokerFileProblem(format: BrokerFormat, firstLine: string | null): string | null {
  if (firstLine === null) return null;
  if (format.recognise(firstLine)) return null;
  if (format.unsupported?.recognise(firstLine)) return format.unsupported.message;
  return `This file does not start like a ${format.label}, so it cannot be previewed as one. ` +
    'For a HoldingsHub CSV (including the Excel workbook output), choose "HoldingsHub CSV" as the report type.';
}

// ---------------------------------------------------------------- privacy

/** Shortens anything that looks like a full IBKR account number (e.g. U1234567 -> U…567) in text shown on the page. */
export function maskAccountNumbers(text: string): string {
  return text.replace(/\b(D?[UFI])(\d{5,})\b/g, (_m, p: string, d: string) => `${p}…${d.slice(-3)}`);
}

// ---------------------------------------------------------------- preview presentation

export type Outcome = 'new' | 'adopt' | 'already_imported' | 'deferred' | 'review' | 'acknowledged' | 'rejected';

/** Outcome groups in display order, with plain-English labels. */
export const OUTCOME_GROUPS: { outcome: Outcome; label: string; hint: string }[] = [
  { outcome: 'new', label: 'New transactions', hint: 'will be imported' },
  { outcome: 'adopt', label: 'Historical matches', hint: 'already in HoldingsHub; only the broker reference is recorded, nothing else changes' },
  { outcome: 'already_imported', label: 'Already imported (duplicates)', hint: 'skipped' },
  { outcome: 'deferred', label: 'Deferred', hint: 'not imported now; they come with a later report' },
  { outcome: 'review', label: 'Needs review', hint: 'never guessed; blocks confirmation' },
  { outcome: 'acknowledged', label: 'Acknowledged earlier', hint: 'handled by an earlier acknowledgement; skipped' },
  { outcome: 'rejected', label: 'Rejected', hint: 'the report cannot be imported until resolved' },
];

const REASONS: Record<string, string> = {
  invalid_coverage: 'the report\'s period is not valid',
  invalid_broker: 'the report has no recognised broker',
  invalid_row: 'the row is not valid',
  unknown_portfolio: 'the portfolio is not part of this import',
  missing_baseline: 'the portfolio has no import baseline',
  outside_period: 'the row is outside the report\'s period',
  duplicate_id_in_report: 'the same broker ID appears more than once in this report',
  id_in_other_portfolio: 'this broker ID is already recorded in another portfolio',
  conflicting_record: 'a transaction with this broker ID exists with different values',
  after_complete_through: 'after the end of the report\'s period',
  fxm_not_final: 'the FX movement for this day is not final yet',
  fxm_total_changed: 'the FX total for an already imported day has changed',
  ambiguous_match: 'it matches more than one existing transaction',
  near_match: 'close to an existing transaction, but not identical',
  near_duplicate: 'close to another row, but not identical',
  pre_baseline_unmatched: 'before the import baseline and not found in HoldingsHub',
  ordering_uncertain: 'the order of same-time rows cannot be established',
  before_recorded_transfer: 'it comes before a transfer already recorded',
  adoption_would_change: 'linking it would change the existing transaction',
  holdingshub_only: 'in HoldingsHub but not in this report',
  missing_from_report: 'expected in this report but missing',
};

export function reasonText(code: string | null): string | null {
  return code ? (REASONS[code] ?? code) : null;
}

const ISSUES: Record<string, string> = {
  missing_baseline: 'No import baseline is set',
  coverage_unverified: 'Relies on earlier stated periods',
  coverage_gap: 'Gap in coverage',
  invalid_coverage: 'Report period not valid',
  duplicate_portfolio: 'Portfolio listed twice',
  invalid_existing_data: 'Existing data cannot be planned',
  invalid_broker: 'Broker not recognised',
};

export function issueTitle(code: string): string {
  return ISSUES[code] ?? code;
}

/** Stop codes shown with a plain title; the server's message follows. */
export function stopTitle(code: string): string {
  if (code === 'account_missing') return 'An account is missing from the report';
  if (code === 'original_format_not_accepted') return 'Original-format IBKR report';
  if (code === 'needs_assets') return 'New assets needed';
  if (code.startsWith('IBKR.')) return 'The report could not be read safely';
  return 'The report was refused';
}

// ---------------------------------------------------------------- not assessed (no baseline)

type PlanOut = NonNullable<IbkrPreview['plan']>;

/** Display group for rows of a portfolio without a baseline: they were never matched against HoldingsHub. */
export const NOT_ASSESSED_GROUP = {
  label: 'Not assessed (no baseline)',
  hint: 'not yet compared with HoldingsHub; these are not discrepancies',
};

export type PlanView = {
  /** Portfolios the plan could not assess because they have no baseline. */
  notAssessedPortfolios: string[];
  /** Report rows of those portfolios (the planner rejects them before any matching). */
  notAssessedRows: PlanOut['rows'];
  /** Rows shown by outcome: every row except the not-assessed ones. */
  rows: PlanOut['rows'];
  counts: Record<Outcome, number>;
  /** Existing-side review items, without those of unassessed portfolios. */
  existingReview: PlanOut['existingReview'];
  /** Existing transactions of unassessed portfolios that were not compared (listed by the planner only because no row was matched). */
  existingNotCompared: number;
};

/**
 * How the page presents a plan. A portfolio without a baseline is a hard stop:
 * the planner rejects its rows before matching, so its existing transactions
 * appear unexplained. Neither is a finding. They are shown as "not assessed"
 * and "not compared" instead of rejected rows and missing transactions. The
 * plan itself (and its fingerprint) is unchanged; a blocked plan cannot be
 * confirmed either way.
 */
export function planView(plan: PlanOut, portfolioNames: Map<string, string>): PlanView {
  const ids = [...new Set(plan.hardStops.filter((h) => h.code === 'missing_baseline' && h.portfolio_id).map((h) => h.portfolio_id as string))];
  const names = new Set(ids.map((id) => portfolioNames.get(id) ?? id));
  const unassessed = (r: PlanOut['rows'][number]) => r.outcome === 'rejected' && r.reason === 'missing_baseline' && names.has(r.portfolio);
  const notAssessedRows = plan.rows.filter(unassessed);
  const counts = { ...plan.counts } as Record<Outcome, number>;
  counts.rejected = Math.max(0, (counts.rejected ?? 0) - notAssessedRows.length);
  const idSet = new Set(ids);
  const existingReview = plan.existingReview.filter((e) => !idSet.has(e.portfolio_id));
  return {
    notAssessedPortfolios: ids, notAssessedRows, rows: plan.rows.filter((r) => !unassessed(r)), counts,
    existingReview, existingNotCompared: plan.existingReview.length - existingReview.length,
  };
}

// ---------------------------------------------------------------- page messages

export type PanelMessages<P, O> = { preview: P | null; status: string | null; outcome: O | null };

/**
 * When the preview no longer applies (another file, another period): the
 * preview and its status message go. A confirm outcome stays unless a new
 * file was chosen, so a completed import's result is still shown after the
 * page clears the file. The unresolved-confirm record is not part of this:
 * it is cleared only by a final outcome (or the user's deliberate "Stop tracking").
 */
export function invalidatePreview<P, O>(m: PanelMessages<P, O>, cause: 'new_file' | 'file_cleared' | 'period_changed'): PanelMessages<P, O> {
  return { preview: null, status: null, outcome: cause === 'file_cleared' ? m.outcome : null };
}

export type ConfirmGate = { enabled: boolean; reason: string | null };

/**
 * Confirm is offered only for a plan the server marked ready, with its run id
 * and fingerprint, while nothing is in flight and no earlier confirm is
 * unresolved.
 */
export function confirmGate(preview: IbkrPreview | null, opts: { busy: boolean; pending: PendingRun | null }): ConfirmGate {
  if (!preview) return { enabled: false, reason: null };
  if (opts.pending) return { enabled: false, reason: 'An earlier import has not finished. Check its result first.' };
  if (preview.status === 'stopped') return { enabled: false, reason: 'The report was refused. Nothing from it can be imported.' };
  if (preview.status === 'needs_assets') return { enabled: false, reason: 'Confirm the new assets first, then preview again.' };
  if (preview.status === 'blocked') return { enabled: false, reason: 'The plan is blocked. Nothing can be imported until the problems listed are resolved.' };
  if (preview.status === 'held') return { enabled: false, reason: 'Items need review. Confirmation stays disabled until none remain.' };
  if (preview.status !== 'ready' || !preview.runId || !preview.fingerprint) return { enabled: false, reason: null };
  if (opts.busy) return { enabled: false, reason: null };
  return { enabled: true, reason: null };
}

// ---------------------------------------------------------------- unresolved confirm (kept in the browser)

export const PENDING_RUN_STORAGE_KEY = 'holdingshub.brokerImport.pendingRun';

/** Everything needed to repeat a confirm with the same run id: the server binds a run to owner, report and plan. */
export type PendingRun = {
  v: 1;
  broker: BrokerCode;
  runId: string;
  sha256: string;
  /** The report's period, for display only (the server takes it from the stored report). */
  from: string;
  to: string;
  fingerprint: string;
  filename: string | null;
  noActivity: string[];
  acceptStatedCoverage: boolean;
  startedAt: string;
  /** The last status the server reported, or null when no reply has been received. */
  lastStatus: string | null;
  /** Confirm requests sent for this run id so far. */
  attempts: number;
};

export function pendingFromPreview(
  broker: BrokerCode, preview: IbkrPreview, period: { from: string; to: string },
  confirmations: { noActivity: string[]; acceptStatedCoverage: boolean }, startedAt: string,
): PendingRun | null {
  if (!preview.runId || !preview.fingerprint) return null;
  return {
    v: 1, broker, runId: preview.runId, sha256: preview.report.sha256, from: period.from, to: period.to,
    fingerprint: preview.fingerprint, filename: preview.report.filename,
    noActivity: [...confirmations.noActivity], acceptStatedCoverage: confirmations.acceptStatedCoverage,
    startedAt, lastStatus: null, attempts: 0,
  };
}

const isStr = (v: unknown): v is string => typeof v === 'string';

/** Reads a stored record; anything malformed is ignored. */
export function parsePendingRun(raw: string | null): PendingRun | null {
  if (!raw) return null;
  let o: Record<string, unknown>;
  try { o = JSON.parse(raw); } catch { return null; }
  if (!o || typeof o !== 'object' || o.v !== 1 || o.broker !== 'IBKR') return null;
  const { runId, sha256, from, to, fingerprint, startedAt, noActivity } = o;
  if (!isStr(runId) || !isStr(sha256) || !isStr(from) || !isStr(to) || !isStr(fingerprint) || !isStr(startedAt)) return null;
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (!Array.isArray(noActivity) || !noActivity.every(isStr)) return null;
  return {
    v: 1, broker: 'IBKR', runId, sha256, from, to, fingerprint,
    filename: isStr(o.filename) ? o.filename : null, noActivity, acceptStatedCoverage: o.acceptStatedCoverage === true,
    startedAt, lastStatus: isStr(o.lastStatus) ? o.lastStatus : null,
    attempts: typeof o.attempts === 'number' && o.attempts >= 0 ? o.attempts : 1,
  };
}

/** The confirm request body: identical for the first attempt and every retry. */
export function confirmBody(p: PendingRun) {
  return {
    sha256: p.sha256, fingerprint: p.fingerprint, runId: p.runId, filename: p.filename,
    noActivity: p.noActivity, acceptStatedCoverage: p.acceptStatedCoverage,
  };
}

// ---------------------------------------------------------------- confirm outcome

/** The route's JSON reply as received (shape not trusted). */
export type ReplyBody = Record<string, unknown> & { status?: unknown; code?: unknown; message?: unknown; counts?: unknown; transfersMissing?: unknown; tickers?: unknown };
export type ConfirmReply = { httpStatus: number | null; body: ReplyBody | null; networkError?: string };

export type OutcomeView = {
  tone: 'success' | 'warning' | 'error';
  title: string;
  lines: string[];
  /** The outcome is known and final for this page: the stored record can be cleared. */
  resolved: boolean;
  /** A retry repeats the same confirm with the same run id. */
  retryLabel: string | null;
  /** The preview no longer matches the data and must be run again. */
  previewAgain: boolean;
};

const n = (v: unknown) => (typeof v === 'number' ? v : null);

function countLine(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const counts = raw as Record<string, unknown>;
  const parts: string[] = [];
  const nw = n(counts.new), ad = n(counts.adopt), ai = n(counts.already_imported), df = n(counts.deferred);
  if (nw !== null) parts.push(`${nw} new transaction${nw === 1 ? '' : 's'} imported`);
  if (ad !== null && ad > 0) parts.push(`${ad} historical match${ad === 1 ? '' : 'es'} linked`);
  if (ai !== null && ai > 0) parts.push(`${ai} already imported (skipped)`);
  if (df !== null && df > 0) parts.push(`${df} deferred`);
  return parts.length > 0 ? `${parts.join(', ')}.` : null;
}

const COVERAGE_NOTE = 'Coverage is recorded from the period in IBKR\'s report header. This does not authenticate the file and is not a financial reconciliation.';
const SAME_RUN = 'This repeats the same confirmation with the same run id, so nothing can be imported twice.';

/**
 * Describes a confirm (or retry) reply. `attempt` is 1 for the first confirm
 * of a run id. Unknown or missing replies are never treated as final. A
 * refusal means only that THIS request did nothing: after an earlier attempt
 * whose reply was lost it says nothing about that attempt, so it is final
 * only on the first attempt.
 */
export function describeConfirmOutcome(reply: ConfirmReply, attempt = 1): OutcomeView {
  const b = reply.body && typeof reply.body === 'object' ? reply.body : null;
  const status: string | null = b && isStr(b.status) ? b.status : null;
  const code: string | null = b && isStr(b.code) ? b.code : null;
  const msg: string | null = b && isStr(b.message) ? maskAccountNumbers(b.message) : null;
  const lines = (...xs: (string | null | undefined)[]) => xs.filter((x): x is string => Boolean(x));

  if (reply.networkError || !status) {
    return {
      tone: 'warning', title: 'The result of this import is not known yet',
      lines: lines(
        reply.networkError ? 'No reply was received from the server.' : msg ?? `The server replied without a result${reply.httpStatus ? ` (HTTP ${reply.httpStatus})` : ''}.`,
        `Check the result before doing anything else. ${SAME_RUN}`),
      resolved: false, retryLabel: 'Check result', previewAgain: false,
    };
  }
  switch (status) {
    case 'complete':
      return { tone: 'success', title: 'Import complete', lines: lines(countLine(b.counts), COVERAGE_NOTE), resolved: true, retryLabel: null, previewAgain: false };
    case 'nothing_new':
      return { tone: 'success', title: 'Nothing new to import', lines: lines(countLine(b.counts), 'No transactions were written.', COVERAGE_NOTE), resolved: true, retryLabel: null, previewAgain: false };
    case 'committed':
      return {
        tone: 'warning', title: 'Transactions saved, but the import has not finished',
        lines: lines(msg, `The saved transactions will not be imported again. Select Finish import to complete the checks. ${SAME_RUN}`),
        resolved: false, retryLabel: 'Finish import', previewAgain: false,
      };
    case 'transfers_pending': {
      const missing = Array.isArray(b.transfersMissing) ? b.transfersMissing.length : null;
      return {
        tone: 'warning', title: 'Transactions saved; transfer records still to be recorded',
        lines: lines(missing !== null ? `${missing} transfer record${missing === 1 ? '' : 's'} still missing.` : msg,
          `Select Finish import to record them. ${SAME_RUN}`),
        resolved: false, retryLabel: 'Finish import', previewAgain: false,
      };
    }
    case 'held':
      return {
        tone: 'error', title: 'Import held for review',
        lines: lines(msg, 'The portfolios of this import are blocked for further broker imports until the held import is resolved. It will not be committed again.'),
        resolved: true, retryLabel: null, previewAgain: false,
      };
    case 'resolved':
      return { tone: 'error', title: 'This import was held and has been resolved', lines: lines(msg, 'It will not be committed again. Preview the report again to import anything still missing.'), resolved: true, retryLabel: null, previewAgain: false };
    case 'in_progress':
    case 'started':
      return { tone: 'warning', title: 'This import is still being processed', lines: lines(msg, `Check again shortly. ${SAME_RUN}`), resolved: false, retryLabel: 'Check result', previewAgain: false };
    case 'unknown':
      return { tone: 'warning', title: 'The result of this import could not be confirmed', lines: lines(msg, `Check the result again. ${SAME_RUN}`), resolved: false, retryLabel: 'Check result', previewAgain: false };
    case 'failed':
      return {
        tone: 'error', title: code === 'stale_plan' ? 'The data has changed since the preview' : 'Import failed',
        lines: lines(msg, 'Nothing was written.', code === 'stale_plan' ? 'Preview the report again.' : null),
        resolved: true, retryLabel: null, previewAgain: code === 'stale_plan',
      };
    case 'refused':
      if (attempt <= 1) {
        return { tone: 'error', title: 'Import refused', lines: lines(msg, 'Nothing was done.'), resolved: true, retryLabel: null, previewAgain: false };
      }
      return {
        tone: 'warning', title: 'The check was refused; the earlier attempt is still unresolved',
        lines: lines(msg, 'This check did nothing, but an earlier attempt with this run id may have been recorded. ' +
          `Check the result again. ${SAME_RUN}`),
        resolved: false, retryLabel: 'Check result', previewAgain: false,
      };
    default:
      return { tone: 'warning', title: 'Unexpected reply', lines: lines(msg, `Check the result. ${SAME_RUN}`), resolved: false, retryLabel: 'Check result', previewAgain: false };
  }
}

// ---------------------------------------------------------------- compact presentation (Step 4 import-page redesign)

/**
 * The confirm button's label. Never "(0 new)": when confirming only records
 * the report (and its coverage), it says so. The safeguards are the same
 * whatever the label (confirmGate).
 */
export function confirmLabel(preview: IbkrPreview | null): string {
  const c = preview?.plan?.counts;
  const nw = c?.new ?? 0;
  const ad = c?.adopt ?? 0;
  if (nw > 0) return `Confirm & import (${nw} new)`;
  if (ad > 0) return `Confirm & link ${ad} match${ad === 1 ? '' : 'es'}`;
  return 'Confirm report';
}

/** Count chips to show: only non-zero outcomes, with a tone. */
export function outcomeChips(preview: IbkrPreview, view: PlanView | null): { outcome: string; count: number; label: string; tone: 'ok' | 'neutral' | 'attention' | 'blocked' }[] {
  if (!view) return [];
  const labels: Record<Outcome, [string, 'ok' | 'neutral' | 'attention' | 'blocked']> = {
    new: ['new', 'ok'], adopt: ['to link', 'neutral'], already_imported: ['already imported', 'neutral'], deferred: ['deferred', 'neutral'],
    review: ['need review', 'blocked'], acknowledged: ['acknowledged', 'neutral'], rejected: ['rejected', 'blocked'],
  };
  const out: { outcome: string; count: number; label: string; tone: 'ok' | 'neutral' | 'attention' | 'blocked' }[] = (Object.keys(labels) as Outcome[])
    .map((o) => ({ outcome: o as string, count: view.counts[o] ?? 0, label: labels[o][0], tone: labels[o][1] })).filter((x) => x.count > 0);
  if (view.notAssessedRows.length > 0) out.push({ outcome: 'not_assessed', count: view.notAssessedRows.length, label: 'not assessed', tone: 'attention' });
  return out;
}

export type StageStates = { validated: 'pass' | 'fail' | 'not_run'; projection: 'pass' | 'fail' | 'not_run' | null; reconciled: 'pass' | 'fail' | 'not_run'; imported: 'pass' | 'not_run' | null };

/**
 * The stages for a preview, never conflated. Validated: the report checks.
 * Pre-import checks: only for an automatically retrieved report, the
 * automation's projection of exactly that report (null, not shown, for an
 * upload). Reconciled: a binding reconciliation, which a preview never has.
 * Imported: after a completed confirm; "Not imported" only while new
 * transactions await import (null, not shown, when there are none).
 */
export function stageStates(preview: IbkrPreview, imported: boolean): StageStates {
  const p = preview.retrieved?.projection;
  const awaiting = (preview.plan?.counts.new ?? 0) > 0;
  return {
    validated: preview.status === 'stopped' ? 'fail' : preview.controls ? 'pass' : 'not_run',
    projection: preview.retrieved ? (p ? (p.passed ? 'pass' : 'fail') : 'not_run') : null,
    reconciled: 'not_run',
    imported: imported ? 'pass' : awaiting ? 'not_run' : null,
  };
}
