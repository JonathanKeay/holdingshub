// Broker ingestion planner (Phase 1, batch 3a; docs/BROKER-INGESTION-DESIGN.md
// §2, §3, §5, §6, §7).
//
// Given one broker report's rows and what HoldingsHub already holds, decide
// what happens to every row. This module only CALCULATES:
//   - no database access, no network, no clock, no randomness;
//   - inputs are never mutated;
//   - the same input always gives the same plan and the same fingerprint,
//     whatever order the rows or existing transactions arrive in.
// It is broker-neutral: adapters supply each row's key (ID or content key)
// and broker timestamp; nothing here knows about IBKR, T212 or eToro.
// Writing the plan (ingest_commit), run records and transfers are batch 3b.
//
// Input contract (the caller, a later batch, must honour it):
//   - report rows are already in stored-column form, exactly as the existing
//     row builder in src/lib/importTransactions.ts would write them;
//   - `existing` holds EVERY transaction of each portfolio in the run;
//   - all dates are plain 'YYYY-MM-DD' (a timestamp is refused, loudly).
//
// Every report row ends in exactly one outcome:
//   already_imported | adopt | new | deferred | review | acknowledged | rejected
// Any 'rejected' row, or any run-level hard stop, blocks the whole plan.
// Any 'review' row, existing-side review item or hold keeps the plan 'held'.

import { createHash } from 'node:crypto';
import { isMarketHoliday } from '@/lib/marketHolidays';

// ---------------------------------------------------------------- types

export type NumLike = number | string | null;

/** The financially relevant stored columns. An exact match needs ALL of them equal. */
export const FINANCIAL_FIELDS = [
  'portfolio_id', 'asset_id', 'type', 'date',
  'quantity', 'price', 'fee',
  'cash_value', 'cash_ccy', 'settle_value', 'settle_ccy',
  'cash_fx_to_portfolio', 'split_factor',
] as const;

const NUMERIC_FIELDS = new Set<string>([
  'quantity', 'price', 'fee', 'cash_value', 'settle_value', 'cash_fx_to_portfolio', 'split_factor',
]);

export type FinancialRow = {
  portfolio_id: string;
  asset_id: string | null;
  type: string;
  date: string; // YYYY-MM-DD
  quantity: NumLike;
  price: NumLike;
  fee: NumLike;
  cash_value: NumLike;
  cash_ccy: string | null;
  settle_value: NumLike;
  settle_ccy: string | null;
  cash_fx_to_portfolio: NumLike;
  split_factor: NumLike;
};

export type ReportRow = FinancialRow & {
  /** 'id': broker-supplied identifier. 'content': built from fields that do not change between reports. */
  keyKind: 'id' | 'content';
  /**
   * The adapter's key, unqualified: the planner adds the kind and the broker
   * (`id:<broker>:<key>`, `ct:<broker>:<key>#<n>`), so keys of different
   * brokers can never collide. Content keys carry NO occurrence number.
   */
  key: string;
  /** Broker timestamp with time of day (ISO 8601). Null when the report has none. */
  brokerTime?: string | null;
  notes?: string | null;
  /** Human reference for messages, e.g. "row 12". */
  label?: string;
};

export type ExistingTransaction = FinancialRow & {
  id: string;
  source_key: string | null;
  created_at: string | null;
  /** Not financial: never compared, never part of a match. */
  notes?: string | null;
  /** For a TOT: whether a transfer record (frozen cost parcels) exists for it. */
  hasTransferRecord?: boolean;
};

export type PortfolioContext = {
  portfolioId: string;
  /** Last date proven equal to the broker (§3). Required. */
  baseline: string | null;
  /**
   * VERIFIED complete-through date: the last successful run whose covered
   * period came from broker evidence (§5); null if none yet. A user-stated
   * period never sets it. Gaps are measured from it (or the baseline).
   */
  lastCompleteThrough: string | null;
  /**
   * Accepted complete-through date including user-stated periods (not
   * verified). Only used when acceptStatedCoverage is true: the user has
   * explicitly confirmed relying on those stated periods for this run.
   */
  statedCompleteThrough?: string | null;
  acceptStatedCoverage?: boolean;
  /** Every transaction of this portfolio. */
  existing: ExistingTransaction[];
  /** Acknowledged ("handled manually") keys: report keys, or `existing:<transaction id>`. */
  acknowledgedKeys: string[];
};

export type Coverage = { from: string; to: string; completeThrough: string };

/** Same values as import_runs.broker. */
export const BROKERS = ['IBKR', 'T212', 'ETORO'] as const;
export type Broker = (typeof BROKERS)[number];

export type PlanInput = {
  /** The broker whose report this is. Every stored key is qualified with it. */
  broker: Broker;
  coverage: Coverage;
  portfolios: PortfolioContext[];
  rows: ReportRow[];
  /** Stored keys the same owner holds in portfolios outside this run (cross-account guard). Stored keys are broker-qualified. */
  keysInOtherPortfolios?: { portfolio_id: string; source_key: string }[];
};

export type Outcome =
  | 'already_imported' | 'adopt' | 'new' | 'deferred' | 'review' | 'acknowledged' | 'rejected';

export type ReasonCode =
  // rejected (blocks the plan)
  | 'invalid_coverage' | 'invalid_broker' | 'invalid_row' | 'unknown_portfolio' | 'missing_baseline' | 'outside_period'
  | 'duplicate_id_in_report' | 'id_in_other_portfolio' | 'conflicting_record'
  // deferred (returns in a later report)
  | 'after_complete_through' | 'fxm_not_final'
  // review (never guessed)
  | 'fxm_total_changed' | 'ambiguous_match' | 'near_match' | 'near_duplicate'
  | 'pre_baseline_unmatched' | 'ordering_uncertain' | 'before_recorded_transfer'
  | 'adoption_would_change';

export type RowPlan = {
  index: number;
  portfolio_id: string;
  /** The key that will be stored (null only for a row rejected before a key could be formed). */
  sourceKey: string | null;
  outcome: Outcome;
  reason: ReasonCode | null;
  detail: string | null;
  /** For 'adopt' and 'already_imported': the existing transaction. */
  transactionId: string | null;
};

export type ExistingReviewItem = {
  portfolio_id: string;
  transactionId: string;
  reason: 'holdingshub_only' | 'ambiguous_match' | 'missing_from_report';
  /** The key an acknowledgement of this item is stored under. */
  ackKey: string;
  detail: string;
};

export type RunIssue = { code: string; portfolio_id: string | null; detail: string };

/** Adoption in exactly the shape ingest_commit's p_adoptions expects. */
export type Adoption = {
  transaction_id: string;
  source_key: string;
  expected: Pick<ExistingTransaction,
    'portfolio_id' | 'asset_id' | 'type' | 'date' | 'quantity' | 'price' | 'fee' | 'cash_value'>;
};

export type NewRow = FinancialRow & { index: number; source_key: string; notes: string | null };

export type IngestPlan = {
  status: 'blocked' | 'held' | 'ready';
  rows: RowPlan[];
  /** Rows to insert, in insertion order (created_at is assigned in this order at commit). */
  newRows: NewRow[];
  adoptions: Adoption[];
  existingReview: ExistingReviewItem[];
  hardStops: RunIssue[];
  holds: RunIssue[];
  counts: Record<Outcome, number>;
  fingerprint: string;
};

// ---------------------------------------------------------------- constants

const KNOWN_TYPES = new Set(['BUY', 'SELL', 'DIV', 'INT', 'DEP', 'WIT', 'FEE', 'OTR', 'TIN', 'TOT', 'SPL', 'FXM']);
/** §7: safe to append — they only move cash. */
export const CASH_ONLY_TYPES = new Set(['DIV', 'INT', 'DEP', 'WIT', 'FEE', 'OTR', 'FXM']);
/** §7: holdings rows whose same-day order matters when the day involves an exit or split. */
const HOLDINGS_TYPES = new Set(['BUY', 'SELL', 'TIN', 'TOT', 'SPL']);
const ORDER_SENSITIVE_TYPES = new Set(['SELL', 'TOT', 'SPL']);

export const EXISTING_ACK_PREFIX = 'existing:';
const PLAN_FORMAT_VERSION = 1;

// ---------------------------------------------------------------- small pure helpers

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Whether the existing mirror_settle_to_cash trigger would change this stored
 * row when it is updated (as adoption does): for a BUY/SELL it fills an empty
 * cash_value from settle_value, and an empty cash_ccy from settle_ccy. Kept in
 * step with trg_transactions_mirror_settle_to_cash; ingest_commit refuses any
 * such change anyway (batch 2b), so this only lets the preview show it first.
 */
export function mirrorTriggerWouldChange(t: Pick<FinancialRow,
  'type' | 'cash_value' | 'settle_value' | 'cash_ccy' | 'settle_ccy'>): boolean {
  const empty = (v: unknown) => v === null || v === undefined;
  if (!['BUY', 'SELL'].includes(String(t.type ?? '').toUpperCase())) return false;
  return (empty(t.cash_value) && !empty(t.settle_value)) || (empty(t.cash_ccy) && !empty(t.settle_ccy));
}

export function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

export function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function weekdayUtc(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 Sun .. 6 Sat
}

/**
 * The first business day after `iso`: not a weekend, and not a UK or US
 * market holiday. Counting either market's holiday as a non-business day
 * can only make the FXM finality wait longer, never shorter.
 */
export function nextBusinessDay(iso: string): string {
  let d = addDays(iso, 1);
  for (;;) {
    const wd = weekdayUtc(d);
    if (wd !== 0 && wd !== 6 && !isMarketHoliday('UK', d) && !isMarketHoliday('US', d)) return d;
    d = addDays(d, 1);
  }
}

function dayDiff(a: string, b: string): number {
  const pa = a.split('-').map(Number);
  const pb = b.split('-').map(Number);
  return Math.round((Date.UTC(pa[0], pa[1] - 1, pa[2]) - Date.UTC(pb[0], pb[1] - 1, pb[2])) / 86400000);
}

const NUM_RE = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

/**
 * Canonical decimal text for a numeric value, so 1.5, "1.50" and "1.5e0"
 * compare equal and nothing is lost to floating point. Null/blank -> null.
 * Returns undefined for a value that is not a finite number.
 */
export function canonicalNumber(v: NumLike | undefined): string | null | undefined {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' && !Number.isFinite(v)) return undefined;
  const s = (typeof v === 'number' ? String(v) : v).trim();
  if (s === '') return null;
  const m = NUM_RE.exec(s);
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) return undefined;
  const sign = m[1] === '-' ? '-' : '';
  let digits = m[2] + (m[3] ?? '');
  let point = m[2].length + Number(m[4] ?? 0);
  // strip leading zeros
  const lead = digits.match(/^0*/)![0].length;
  digits = digits.slice(lead);
  point -= lead;
  digits = digits.replace(/0+$/, '');
  if (digits === '') return '0';
  let intPart: string;
  let fracPart: string;
  if (point <= 0) {
    intPart = '0';
    fracPart = '0'.repeat(-point) + digits;
  } else if (point >= digits.length) {
    intPart = digits + '0'.repeat(point - digits.length);
    fracPart = '';
  } else {
    intPart = digits.slice(0, point);
    fracPart = digits.slice(point);
  }
  return sign + intPart + (fracPart ? '.' + fracPart : '');
}

/** The financial signature: every field in FINANCIAL_FIELDS, canonicalised. */
function signatureOf(r: FinancialRow): string {
  return JSON.stringify(
    FINANCIAL_FIELDS.map((f) => {
      const v = (r as Record<string, unknown>)[f];
      if (NUMERIC_FIELDS.has(f)) {
        const c = canonicalNumber(v as NumLike);
        return c === undefined ? `invalid:${String(v)}` : c;
      }
      return v === undefined ? null : v;
    }),
  );
}

function sameFinancials(a: FinancialRow, b: FinancialRow): boolean {
  return signatureOf(a) === signatureOf(b);
}

/** §2 "amount" for the near-duplicate guard. */
function amountOf(r: FinancialRow): string | null | undefined {
  if (CASH_ONLY_TYPES.has(r.type)) return canonicalNumber(r.cash_value);
  if (r.type === 'SPL') return canonicalNumber(r.split_factor);
  return canonicalNumber(r.quantity);
}

function parseTime(t: string | null | undefined): number | null {
  if (!t) return null;
  // Must carry a time of day and an explicit offset or Z; otherwise it is not ordering evidence.
  if (!/T\d{2}:\d{2}/.test(t) || !/(Z|[+-]\d{2}:?\d{2})$/.test(t)) return null;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : null;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** JSON with object keys sorted, for a stable fingerprint. */
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const o = v as Record<string, unknown>;
  return '{' + Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(o[k])).join(',') + '}';
}

function canonicalFinancials(r: FinancialRow): unknown[] {
  return JSON.parse(signatureOf(r));
}

// ---------------------------------------------------------------- planner

type Work = {
  row: ReportRow;
  index: number;
  key: string | null;
  sig: string;
  time: number | null;
  outcome: Outcome | null;
  reason: ReasonCode | null;
  detail: string | null;
  txId: string | null;
};

function invalidRowDetail(r: ReportRow): string | null {
  if (typeof r.key !== 'string' || r.key.trim() === '') return 'the row has no source key';
  if (r.keyKind !== 'id' && r.keyKind !== 'content') return 'the row has no valid key kind';
  if (typeof r.portfolio_id !== 'string' || r.portfolio_id === '') return 'the row has no portfolio';
  if (typeof r.asset_id !== 'string' || r.asset_id === '') return 'the row has no asset';
  if (!KNOWN_TYPES.has(r.type)) return `unknown transaction type ${String(r.type)}`;
  if (!isIsoDate(r.date)) return `invalid date ${String(r.date)}`;
  for (const f of NUMERIC_FIELDS) {
    if (canonicalNumber((r as Record<string, unknown>)[f] as NumLike) === undefined) {
      return `${f} is not a number`;
    }
  }
  return null;
}

export function planIngest(input: PlanInput): IngestPlan {
  const { coverage } = input;
  const hardStops: RunIssue[] = [];
  const holds: RunIssue[] = [];

  const work: Work[] = input.rows.map((row, index) => ({
    row, index, key: null, sig: signatureOf(row), time: parseTime(row.brokerTime),
    outcome: null, reason: null, detail: null, txId: null,
  }));
  const decide = (w: Work, outcome: Outcome, reason: ReasonCode | null, detail: string | null, txId: string | null = null) => {
    if (w.outcome !== null) return;
    w.outcome = outcome;
    w.reason = reason;
    w.detail = detail;
    w.txId = txId;
  };
  const label = (w: Work) => w.row.label ?? `row ${w.index + 1}`;

  // ---- run-level checks
  const coverageOk =
    isIsoDate(coverage?.from) && isIsoDate(coverage?.to) && isIsoDate(coverage?.completeThrough) &&
    coverage.from <= coverage.to &&
    coverage.completeThrough <= coverage.to &&
    coverage.completeThrough >= addDays(coverage.from, -1);
  if (!coverageOk) {
    hardStops.push({ code: 'invalid_coverage', portfolio_id: null,
      detail: 'The covered period is missing or inconsistent (from <= complete-through <= to).' });
  }

  const brokerOk = (BROKERS as readonly string[]).includes(input.broker);
  if (!brokerOk) {
    hardStops.push({ code: 'invalid_broker', portfolio_id: null, detail: 'The report has no recognised broker.' });
  }

  const contexts = new Map<string, PortfolioContext>();
  for (const p of input.portfolios) {
    if (contexts.has(p.portfolioId)) {
      hardStops.push({ code: 'duplicate_portfolio', portfolio_id: p.portfolioId,
        detail: 'The same portfolio was supplied twice.' });
      continue;
    }
    contexts.set(p.portfolioId, p);
    if (!isIsoDate(p.baseline)) {
      hardStops.push({ code: 'missing_baseline', portfolio_id: p.portfolioId,
        detail: 'This portfolio has no verified ingest baseline.' });
    }
    if ((p.lastCompleteThrough !== null && !isIsoDate(p.lastCompleteThrough))
      || (p.statedCompleteThrough != null && !isIsoDate(p.statedCompleteThrough))) {
      hardStops.push({ code: 'invalid_existing_data', portfolio_id: p.portfolioId,
        detail: 'The last complete-through date is not a plain date.' });
    }
    for (const t of p.existing) {
      if (t.portfolio_id !== p.portfolioId || !isIsoDate(t.date)) {
        hardStops.push({ code: 'invalid_existing_data', portfolio_id: p.portfolioId,
          detail: `Existing transaction ${t.id} has a foreign portfolio or a date that is not a plain date.` });
      }
    }
  }

  // ---- per-row structural checks
  for (const w of work) {
    const ctx = contexts.get(w.row.portfolio_id);
    if (!coverageOk) { decide(w, 'rejected', 'invalid_coverage', 'The covered period is invalid.'); continue; }
    if (!brokerOk) { decide(w, 'rejected', 'invalid_broker', 'The report has no recognised broker.'); continue; }
    const bad = invalidRowDetail(w.row);
    if (bad) { decide(w, 'rejected', 'invalid_row', `${label(w)}: ${bad}.`); continue; }
    if (!ctx) { decide(w, 'rejected', 'unknown_portfolio', `${label(w)}: portfolio is not part of this run.`); continue; }
    if (!isIsoDate(ctx.baseline)) { decide(w, 'rejected', 'missing_baseline', `${label(w)}: portfolio has no baseline.`); continue; }
    if (w.row.date < coverage.from || w.row.date > coverage.to) {
      decide(w, 'rejected', 'outside_period', `${label(w)}: dated ${w.row.date}, outside the covered period.`);
    }
  }

  // ---- final source keys. ID keys as given; content keys get an occurrence
  // number per (portfolio, key). Twins are ordered by their full content, so
  // the numbering does not depend on the order the report lists them in.
  const contentGroups = new Map<string, Work[]>();
  for (const w of work) {
    if (w.reason === 'invalid_row' || w.reason === 'invalid_coverage' || w.reason === 'invalid_broker') continue;
    if (w.row.keyKind === 'id') { w.key = `id:${input.broker}:${w.row.key}`; continue; }
    const g = `${w.row.portfolio_id}\u0000${w.row.key}`;
    if (!contentGroups.has(g)) contentGroups.set(g, []);
    contentGroups.get(g)!.push(w);
  }
  for (const group of contentGroups.values()) {
    group.sort((a, b) =>
      cmpStr(a.sig, b.sig) ||
      cmpStr(a.row.notes ?? '', b.row.notes ?? '') ||
      (a.time ?? Infinity) - (b.time ?? Infinity) ||
      a.index - b.index);
    group.forEach((w, i) => { w.key = `ct:${input.broker}:${w.row.key}#${i + 1}`; });
  }

  // ---- hard stops: the same ID twice in one report (any portfolio)
  const idCount = new Map<string, number>();
  for (const w of work) if (w.row.keyKind === 'id' && w.key) idCount.set(w.key, (idCount.get(w.key) ?? 0) + 1);
  for (const w of work) {
    if (w.row.keyKind === 'id' && w.key && idCount.get(w.key)! > 1) {
      decide(w, 'rejected', 'duplicate_id_in_report', `${label(w)}: the same broker ID appears more than once in this report.`);
    }
  }

  // ---- existing keyed rows, run-wide and elsewhere
  const keyedByPortfolio = new Map<string, Map<string, ExistingTransaction>>();
  const portfoliosByKey = new Map<string, Set<string>>();
  const noteKey = (pid: string, key: string) => {
    if (!portfoliosByKey.has(key)) portfoliosByKey.set(key, new Set());
    portfoliosByKey.get(key)!.add(pid);
  };
  for (const ctx of contexts.values()) {
    const m = new Map<string, ExistingTransaction>();
    for (const t of ctx.existing) {
      if (t.source_key) { m.set(t.source_key, t); noteKey(ctx.portfolioId, t.source_key); }
    }
    keyedByPortfolio.set(ctx.portfolioId, m);
  }
  for (const k of input.keysInOtherPortfolios ?? []) noteKey(k.portfolio_id, k.source_key);

  // cross-account: an ID already stored under a different portfolio
  for (const w of work) {
    if (w.outcome || w.row.keyKind !== 'id' || !w.key) continue;
    const owners = portfoliosByKey.get(w.key);
    if (owners && [...owners].some((pid) => pid !== w.row.portfolio_id)) {
      decide(w, 'rejected', 'id_in_other_portfolio', `${label(w)}: this broker ID is already stored under another portfolio.`);
    }
  }

  // key already stored in this portfolio
  for (const w of work) {
    if (w.outcome || !w.key) continue;
    const t = keyedByPortfolio.get(w.row.portfolio_id)?.get(w.key);
    if (!t) continue;
    if (sameFinancials(t, w.row)) {
      decide(w, 'already_imported', null, null, t.id);
    } else if (w.row.type === 'FXM' && t.type === 'FXM') {
      // §5: a changed FXM total is held, never overwritten or adjusted.
      const ack = contexts.get(w.row.portfolio_id)!.acknowledgedKeys.includes(w.key);
      if (ack) decide(w, 'acknowledged', null, null, t.id);
      else decide(w, 'review', 'fxm_total_changed', `${label(w)}: the broker's FX gain/loss for ${w.row.date} differs from the stored total.`, t.id);
    } else {
      decide(w, 'rejected', 'conflicting_record', `${label(w)}: already imported with different values (conflicting broker record).`, t.id);
    }
  }

  // acknowledged keys
  for (const w of work) {
    if (w.outcome || !w.key) continue;
    if (contexts.get(w.row.portfolio_id)!.acknowledgedKeys.includes(w.key)) decide(w, 'acknowledged', null, null);
  }

  // ---- coverage: complete days only; FXM finality
  for (const w of work) {
    if (w.outcome) continue;
    if (w.row.date > coverage.completeThrough) {
      decide(w, 'deferred', 'after_complete_through', `${label(w)}: ${w.row.date} is after the last complete day.`);
    } else if (w.row.type === 'FXM' && coverage.completeThrough < nextBusinessDay(w.row.date)) {
      decide(w, 'deferred', 'fxm_not_final', `${label(w)}: the FX gain/loss for ${w.row.date} is final only once the next business day is covered.`);
    }
  }

  // ---- historical matching against unkeyed existing rows: exact, all
  // financial fields, strictly one-to-one (equal counts per signature).
  const adoptedIds = new Set<string>();
  const ambiguousExisting = new Set<string>();
  const adoptions: Adoption[] = [];
  for (const ctx of contexts.values()) {
    const unkeyed = new Map<string, ExistingTransaction[]>();
    for (const t of ctx.existing) {
      if (t.source_key) continue;
      const s = signatureOf(t);
      if (!unkeyed.has(s)) unkeyed.set(s, []);
      unkeyed.get(s)!.push(t);
    }
    const reportBySig = new Map<string, Work[]>();
    for (const w of work) {
      if (w.outcome || w.row.portfolio_id !== ctx.portfolioId) continue;
      if (!reportBySig.has(w.sig)) reportBySig.set(w.sig, []);
      reportBySig.get(w.sig)!.push(w);
    }
    for (const sig of [...reportBySig.keys()].sort()) {
      const rs = reportBySig.get(sig)!.slice().sort((a, b) => cmpStr(a.key!, b.key!));
      const es = (unkeyed.get(sig) ?? []).slice()
        .sort((a, b) => cmpStr(a.created_at ?? '', b.created_at ?? '') || cmpStr(a.id, b.id));
      if (es.length === 0) continue;
      if (rs.length !== es.length) {
        for (const w of rs) {
          decide(w, 'review', 'ambiguous_match',
            `${label(w)}: ${rs.length} report row(s) and ${es.length} existing row(s) are identical; the match is not one-to-one.`);
        }
        for (const t of es) ambiguousExisting.add(t.id);
        continue;
      }
      rs.forEach((w, i) => {
        const t = es[i];
        if (mirrorTriggerWouldChange(t)) {
          // Adoption must change source_key only (batch 2b). This stored row
          // would also be changed by the mirror trigger, so it is never adopted
          // automatically, and it is not repaired here either.
          decide(w, 'review', 'adoption_would_change',
            `${label(w)}: the matching existing transaction (${t.date}) has an empty cash value or cash currency that the database would fill in from its settlement values if it were adopted; it is not adopted automatically.`, t.id);
          return;
        }
        if (adoptedIds.has(t.id)) throw new Error(`planIngest: transaction ${t.id} adopted twice`);
        adoptedIds.add(t.id);
        decide(w, 'adopt', null, null, t.id);
        adoptions.push({
          transaction_id: t.id,
          source_key: w.key!,
          expected: {
            portfolio_id: t.portfolio_id, asset_id: t.asset_id, type: t.type, date: t.date,
            quantity: t.quantity, price: t.price, fee: t.fee, cash_value: t.cash_value,
          },
        });
      });
    }
  }

  // ---- near matches with unkeyed existing rows (never guessed)
  for (const w of work) {
    if (w.outcome) continue;
    const ctx = contexts.get(w.row.portfolio_id)!;
    const near = ctx.existing.find((t) => {
      if (t.source_key || adoptedIds.has(t.id)) return false;
      // Already acknowledged as handled manually (not a broker row): it must
      // not hold later broker rows that merely share its asset, type and date.
      if (ctx.acknowledgedKeys.includes(EXISTING_ACK_PREFIX + t.id)) return false;
      if (t.asset_id !== w.row.asset_id || t.type !== w.row.type) return false;
      const dd = Math.abs(dayDiff(t.date, w.row.date));
      return dd === 0 || (dd === 1 && amountOf(t) === amountOf(w.row));
    });
    if (near) {
      decide(w, 'review', 'near_match',
        `${label(w)}: an existing transaction (${near.date}) is similar but not identical; it is not adopted automatically.`, near.id);
    }
  }

  // ---- report rows on or before the baseline that matched nothing
  for (const w of work) {
    if (w.outcome) continue;
    const ctx = contexts.get(w.row.portfolio_id)!;
    if (w.row.date <= ctx.baseline!) {
      decide(w, 'review', 'pre_baseline_unmatched',
        `${label(w)}: dated on or before the baseline (${ctx.baseline}) and not found in HoldingsHub; this contradicts the reconciliation.`);
    }
  }

  // ---- near-duplicate guard for content keys (§2)
  for (const w of work) {
    if (w.outcome || w.row.keyKind !== 'content') continue;
    const ctx = contexts.get(w.row.portfolio_id)!;
    const near = ctx.existing.find((t) =>
      t.source_key !== null && t.source_key !== w.key &&
      t.date === w.row.date && t.type === w.row.type && t.asset_id === w.row.asset_id &&
      amountOf(t) === amountOf(w.row));
    if (near) {
      decide(w, 'review', 'near_duplicate',
        `${label(w)}: a different imported transaction has the same date, type, asset and amount.`, near.id);
    }
  }

  // ---- ordering (§7). Only holdings rows; cash-only rows are always safe to append.
  // Broker times of existing rows are known only through this report
  // (already-imported keys and adoptions). Missing evidence means review.
  const existingTime = new Map<string, number | null>();
  for (const w of work) {
    if ((w.outcome === 'already_imported' || w.outcome === 'adopt' ||
         (w.outcome === 'acknowledged' && w.txId)) && w.txId) {
      existingTime.set(w.txId, w.time);
    }
  }
  const candidates = work.filter((w) => !w.outcome && HOLDINGS_TYPES.has(w.row.type));
  for (const w of candidates) {
    const ctx = contexts.get(w.row.portfolio_id)!;
    const laterTransfer = ctx.existing.find((t) =>
      t.type === 'TOT' && t.hasTransferRecord === true && t.asset_id === w.row.asset_id && t.date >= w.row.date);
    if (laterTransfer) {
      decide(w, 'review', 'before_recorded_transfer',
        `${label(w)}: dated on or before a transfer out (${laterTransfer.date}) whose cost parcels are already recorded.`, laterTransfer.id);
    }
  }
  const sameDayKey = (pid: string, asset: string | null, date: string) => `${pid}\u0000${asset}\u0000${date}`;
  const newByDay = new Map<string, Work[]>();
  for (const w of candidates) {
    if (w.outcome) continue;
    const k = sameDayKey(w.row.portfolio_id, w.row.asset_id, w.row.date);
    if (!newByDay.has(k)) newByDay.set(k, []);
    newByDay.get(k)!.push(w);
  }
  for (const [k, group] of newByDay) {
    const pid = group[0].row.portfolio_id;
    const existingSameDay = contexts.get(pid)!.existing.filter(
      (t) => sameDayKey(t.portfolio_id, t.asset_id, t.date) === k);
    const types = new Set([...existingSameDay.map((t) => t.type), ...group.map((w) => w.row.type)]);
    if (![...types].some((t) => ORDER_SENSITIVE_TYPES.has(t))) continue; // only BUY/TIN that day: order cannot matter
    for (const w of group) {
      let problem: string | null = null;
      if (w.time === null) {
        problem = 'the report gives no time of day for it';
      } else if (existingSameDay.some((t) => existingTime.get(t.id) == null)) {
        problem = 'an existing same-day transaction has no broker time to order against';
      } else if (existingSameDay.some((t) => existingTime.get(t.id)! >= w.time!)) {
        problem = 'an existing same-day transaction comes after it';
      } else if (group.some((o) => o !== w && (o.time === null || o.time === w.time))) {
        problem = 'another new same-day transaction has the same or no time';
      }
      if (problem) {
        decide(w, 'review', 'ordering_uncertain',
          `${label(w)}: same-day order for this asset involves a sell, transfer out or split, and ${problem}.`);
      }
    }
  }

  // ---- everything left is new
  for (const w of work) decide(w, 'new', null, null);

  // ---- existing-side review: HoldingsHub rows in the period the report does not explain
  const reportKeys = new Map<string, Set<string>>();
  for (const w of work) {
    if (!w.key) continue;
    if (!reportKeys.has(w.row.portfolio_id)) reportKeys.set(w.row.portfolio_id, new Set());
    reportKeys.get(w.row.portfolio_id)!.add(w.key);
  }
  // An existing row already shown against a report row (near match, or an adoption the trigger would change) is not listed twice.
  const reviewedVia = new Set(work.filter((w) => w.txId && (w.reason === 'near_match' || w.reason === 'adoption_would_change')).map((w) => w.txId!));
  const existingReview: ExistingReviewItem[] = [];
  if (coverageOk) {
    for (const ctx of contexts.values()) {
      const acks = new Set(ctx.acknowledgedKeys);
      for (const t of ctx.existing) {
        if (t.date < coverage.from || t.date > coverage.completeThrough) continue;
        if (t.source_key) {
          if (reportKeys.get(ctx.portfolioId)?.has(t.source_key) || acks.has(t.source_key)) continue;
          existingReview.push({ portfolio_id: ctx.portfolioId, transactionId: t.id, reason: 'missing_from_report',
            ackKey: t.source_key, detail: `Imported transaction on ${t.date} is not in this report.` });
          continue;
        }
        if (adoptedIds.has(t.id)) continue;
        const ackKey = EXISTING_ACK_PREFIX + t.id;
        if (acks.has(ackKey)) continue;
        if (ambiguousExisting.has(t.id)) {
          existingReview.push({ portfolio_id: ctx.portfolioId, transactionId: t.id, reason: 'ambiguous_match', ackKey,
            detail: `Transaction on ${t.date} has identical twins that cannot be matched one-to-one.` });
        } else if (!reviewedVia.has(t.id)) {
          existingReview.push({ portfolio_id: ctx.portfolioId, transactionId: t.id, reason: 'holdingshub_only', ackKey,
            detail: `Transaction on ${t.date} is in HoldingsHub but not in the broker report.` });
        }
      }
    }
  }

  // ---- gap since the last successful complete-through date (§5)
  if (coverageOk) {
    for (const ctx of contexts.values()) {
      if (!isIsoDate(ctx.baseline)) continue;
      // Measured from VERIFIED coverage only: a user-stated period can never
      // hide a gap. Earlier user-stated periods count only when the user has
      // explicitly accepted relying on them for this run.
      const ref = ctx.lastCompleteThrough && ctx.lastCompleteThrough > ctx.baseline ? ctx.lastCompleteThrough : ctx.baseline;
      const stated = ctx.statedCompleteThrough && ctx.statedCompleteThrough > ref ? ctx.statedCompleteThrough : null;
      if (coverage.from <= addDays(ref, 1)) continue;
      if (stated && coverage.from <= addDays(stated, 1)) {
        // Only earlier USER-STATED periods reach this report's start. They
        // may be relied on only by the user's explicit confirmation.
        if (ctx.acceptStatedCoverage) continue;
        holds.push({ code: 'coverage_unverified', portfolio_id: ctx.portfolioId,
          detail: `The report starts ${coverage.from}. Coverage is verified only through ${ref}; earlier imports state coverage through ${stated}, ` +
            `but a stated period is not verified. Confirm explicitly that you rely on those stated periods, or use a report starting on or before ${addDays(ref, 1)}.` });
      } else {
        holds.push({ code: 'coverage_gap', portfolio_id: ctx.portfolioId,
          detail: `The report starts ${coverage.from}, but HoldingsHub is complete only through ${stated ?? ref}` +
            `${stated ? ` (stated; verified only through ${ref})` : ''}; days in between would be missed.` });
      }
    }
  }

  // ---- outputs
  const rows: RowPlan[] = work.map((w) => ({
    index: w.index, portfolio_id: w.row.portfolio_id, sourceKey: w.key,
    outcome: w.outcome!, reason: w.reason, detail: w.detail, transactionId: w.txId,
  }));
  if (rows.length !== input.rows.length || rows.some((r) => r.outcome === null)) {
    throw new Error('planIngest: every report row must have exactly one outcome');
  }

  const newRows: NewRow[] = work
    .filter((w) => w.outcome === 'new')
    .sort((a, b) =>
      cmpStr(a.row.portfolio_id, b.row.portfolio_id) ||
      cmpStr(a.row.date, b.row.date) ||
      (a.time ?? Infinity) - (b.time ?? Infinity) ||
      cmpStr(a.key!, b.key!))
    .map((w) => {
      const r = w.row;
      return {
        index: w.index, source_key: w.key!,
        portfolio_id: r.portfolio_id, asset_id: r.asset_id, type: r.type, date: r.date,
        quantity: r.quantity, price: r.price, fee: r.fee, cash_value: r.cash_value, cash_ccy: r.cash_ccy,
        settle_value: r.settle_value, settle_ccy: r.settle_ccy, cash_fx_to_portfolio: r.cash_fx_to_portfolio,
        split_factor: r.split_factor, notes: r.notes ?? null,
      };
    });
  adoptions.sort((a, b) => cmpStr(a.transaction_id, b.transaction_id));
  existingReview.sort((a, b) => cmpStr(a.portfolio_id, b.portfolio_id) || cmpStr(a.transactionId, b.transactionId));

  const counts = { already_imported: 0, adopt: 0, new: 0, deferred: 0, review: 0, acknowledged: 0, rejected: 0 } as Record<Outcome, number>;
  for (const r of rows) counts[r.outcome] += 1;

  const status: IngestPlan['status'] =
    hardStops.length > 0 || counts.rejected > 0 ? 'blocked'
    : holds.length > 0 || counts.review > 0 || existingReview.length > 0 ? 'held'
    : 'ready';

  const fingerprint = fingerprintOf(input, work, newRows, adoptions, existingReview, hardStops, holds, status);

  return { status, rows, newRows, adoptions, existingReview, hardStops, holds, counts, fingerprint };
}

// ---------------------------------------------------------------- fingerprint

/**
 * SHA-256 of everything the plan decides: per-row key, outcome and reason,
 * the full financial content and notes of every row, adoption targets with
 * their expected values, insertion order of new rows, existing-side review
 * items, holds, hard stops, the covered period and each portfolio's
 * baseline and import position. Free text and input order are excluded, so
 * the same situation always gives the same fingerprint, and any change that
 * alters what would be written or held gives a different one.
 */
function fingerprintOf(
  input: PlanInput, work: Work[], newRows: NewRow[], adoptions: Adoption[],
  existingReview: ExistingReviewItem[], hardStops: RunIssue[], holds: RunIssue[], status: string,
): string {
  const rowEntries = work
    .map((w) => ({
      portfolio: w.row.portfolio_id,
      key: w.key,
      outcome: w.outcome,
      reason: w.reason,
      transaction: w.txId,
      financials: canonicalFinancials(w.row),
      notes: w.row.notes ?? null,
      brokerTime: w.time,
    }))
    .sort((a, b) => cmpStr(stableStringify(a), stableStringify(b)));
  const doc = {
    v: PLAN_FORMAT_VERSION,
    broker: input.broker ?? null,
    status,
    coverage: input.coverage ?? null,
    portfolios: [...input.portfolios]
      .map((p) => ({ id: p.portfolioId, baseline: p.baseline, lastCompleteThrough: p.lastCompleteThrough,
        ...(p.statedCompleteThrough != null ? { statedCompleteThrough: p.statedCompleteThrough } : {}),
        ...(p.acceptStatedCoverage ? { acceptStatedCoverage: true } : {}) }))
      .sort((a, b) => cmpStr(a.id, b.id)),
    rows: rowEntries,
    insertOrder: newRows.map((r) => [r.portfolio_id, r.source_key]),
    adoptions: adoptions.map((a) => ({
      id: a.transaction_id, key: a.source_key,
      expected: Object.fromEntries(Object.entries(a.expected).map(([k, v]) =>
        [k, NUMERIC_FIELDS.has(k) ? canonicalNumber(v as NumLike) ?? null : v])),
    })),
    existingReview: existingReview.map((e) => [e.portfolio_id, e.transactionId, e.reason]),
    hardStops: hardStops.map((h) => [h.code, h.portfolio_id]).sort((a, b) => cmpStr(String(a), String(b))),
    holds: holds.map((h) => [h.code, h.portfolio_id]).sort((a, b) => cmpStr(String(a), String(b))),
  };
  return createHash('sha256').update(stableStringify(doc)).digest('hex');
}
