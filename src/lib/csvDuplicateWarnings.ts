// CSV import duplicate warnings (broker ingestion Phase 1, batch 5;
// docs/BROKER-INGESTION-DESIGN.md §9, §15).
//
// Calculations only: no database, network or clock. Used by both stages of
// the CSV import (src/lib/importTransactions.ts): preview shows the warnings,
// confirm recomputes them from current data and refuses unless they match
// the fingerprint the user acknowledged, then hands ingest_commit the counts
// to re-check under the owner lock.
//
// Warnings never change which rows import. Kinds:
//   identical      an existing row with the same 8 columns ingest_commit
//                  re-checks (portfolio, asset, type, date, quantity, price,
//                  fee, cash value); notes are ignored
//   broker_id      the same portfolio already holds the same broker ID token
//                  with the same transaction type
//   after_baseline the portfolio is natively managed (has an ingest_baseline)
//                  and the row is dated after it
// Identical rows WITHIN the file are information only (genuine twins import
// as today) and are not part of the fingerprint.
//
// Broker ID tokens are the workbooks' own note formats, each carrying its
// broker's prefix: IBKR "TID-<digits>", Trading 212 "T212 ID <id>", eToro
// "EOF<digits>" and "ID:<digits>". A token matches only as a whole token:
// not preceded by a letter or digit, and not followed by a letter, digit or
// hyphen, so TID-123 never matches TID-1234. Matching is case-sensitive and
// always within one portfolio and one transaction type. The database applies
// the identical rule (supabase/migrations/20261219090000_ingest_commit_broker_id_recheck.sql).

import { createHash } from 'node:crypto';
import { canonicalNumber } from '@/lib/ingest/plan';
import { toPlainDate } from '@/lib/ingest/commit';

/** The token formats accepted, as whole strings (the database enforces the same set). */
export const BROKER_ID_TOKEN_RE = /^(?:TID-[0-9]+|T212 ID [A-Za-z0-9-]+|EOF[0-9]+|ID:[0-9]+)$/;
const TOKEN_SCAN_RE = /(?<![A-Za-z0-9])(TID-[0-9]+|T212 ID [A-Za-z0-9-]+|EOF[0-9]+|ID:[0-9]+)(?![A-Za-z0-9-])/g;

/** Broker ID tokens in a notes text, distinct, in order of first appearance. Empty IDs ("TID-", "ID:") yield nothing. */
export function extractBrokerIdTokens(notes: string | null | undefined): string[] {
  if (!notes) return [];
  const out: string[] = [];
  for (const m of notes.matchAll(TOKEN_SCAN_RE)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/** True when notes contain the token as a whole token (the database's rule). */
export function notesContainToken(notes: string | null | undefined, token: string): boolean {
  if (!notes || !BROKER_ID_TOKEN_RE.test(token)) return false;
  // Token characters are letters, digits, '-', ':' and ' ' only: none is special in a RegExp.
  return new RegExp(`(?:^|[^A-Za-z0-9])${token}(?:$|[^A-Za-z0-9-])`).test(notes);
}

/** The 8 columns ingest_commit compares, as stored or as about to be stored. */
export type ComparableRow = {
  portfolio_id: string;
  asset_id: string | null;
  type: string;
  date: string;
  quantity: number | string | null;
  price: number | string | null;
  fee: number | string | null;
  cash_value: number | string | null;
};

export type ExistingTransaction = ComparableRow & { notes: string | null };

/** Equal keys exactly when ingest_commit's comparison finds the rows identical. */
export function identicalKey(r: ComparableRow): string {
  return JSON.stringify([
    r.portfolio_id, r.asset_id ?? null, r.type, toPlainDate(r.date),
    canonicalNumber(r.quantity), canonicalNumber(r.price), canonicalNumber(r.fee), canonicalNumber(r.cash_value),
  ]);
}

/** A CSV row as the warnings see it. `built` is absent when it cannot be built yet (e.g. a new ticker). */
export type CandidateRow = {
  rowNum: number;
  portfolio_id: string;
  type: string;
  date: string;
  notes: string | null;
  built?: ComparableRow;
};

export type CsvWarning =
  | { row: number; portfolioId: string; kind: 'identical'; existingCount: number }
  | { row: number; portfolioId: string; kind: 'broker_id'; token: string; existingCount: number }
  | { row: number; portfolioId: string; kind: 'after_baseline'; baseline: string };

export type CsvInfo = { kind: 'identical_in_file'; rows: number[] };

export type IdMatchExpectation = { portfolio_id: string; type: string; token: string; count: number };

export interface CsvDuplicateIndex {
  /** Existing identical rows for a row about to be written (ingest_commit's p_expected_identical). */
  identicalCount(r: ComparableRow): number;
  /** Existing rows in the portfolio with this token and type. */
  idCount(portfolioId: string, type: string, token: string): number;
}

export function indexExisting(existing: ExistingTransaction[]): CsvDuplicateIndex {
  const identical = new Map<string, number>();
  const byPortfolioType = new Map<string, (string | null)[]>();
  for (const t of existing) {
    const k = identicalKey(t);
    identical.set(k, (identical.get(k) ?? 0) + 1);
    const pt = `${t.portfolio_id}\u0000${t.type}`;
    const list = byPortfolioType.get(pt) ?? [];
    list.push(t.notes);
    byPortfolioType.set(pt, list);
  }
  return {
    identicalCount: (r) => identical.get(identicalKey(r)) ?? 0,
    idCount: (pid, type, token) =>
      (byPortfolioType.get(`${pid}\u0000${type}`) ?? []).filter((n) => notesContainToken(n, token)).length,
  };
}

function compareWarnings(a: CsvWarning, b: CsvWarning): number {
  const ka = JSON.stringify([a.row, a.kind, 'token' in a ? a.token : '']);
  const kb = JSON.stringify([b.row, b.kind, 'token' in b ? b.token : '']);
  return a.row - b.row || (ka < kb ? -1 : ka > kb ? 1 : 0);
}

/**
 * The warnings for a file. `existing` must be every transaction of the
 * portfolios the file touches, all of them the importing user's own.
 */
export function computeCsvWarnings(input: {
  rows: CandidateRow[];
  existing: ExistingTransaction[];
  baselines: Record<string, string | null | undefined>;
}): { warnings: CsvWarning[]; info: CsvInfo[] } {
  const idx = indexExisting(input.existing);
  const warnings: CsvWarning[] = [];
  const inFile = new Map<string, number[]>();

  for (const r of input.rows) {
    if (r.built) {
      const n = idx.identicalCount(r.built);
      if (n > 0) warnings.push({ row: r.rowNum, portfolioId: r.portfolio_id, kind: 'identical', existingCount: n });
      const k = identicalKey(r.built);
      inFile.set(k, [...(inFile.get(k) ?? []), r.rowNum]);
    }
    for (const token of extractBrokerIdTokens(r.notes)) {
      const n = idx.idCount(r.portfolio_id, r.type, token);
      if (n > 0) warnings.push({ row: r.rowNum, portfolioId: r.portfolio_id, kind: 'broker_id', token, existingCount: n });
    }
    const baseline = input.baselines[r.portfolio_id];
    if (baseline && r.date > toPlainDate(baseline)) {
      warnings.push({ row: r.rowNum, portfolioId: r.portfolio_id, kind: 'after_baseline', baseline: toPlainDate(baseline) });
    }
  }

  const info: CsvInfo[] = [...inFile.values()]
    .filter((rows) => rows.length > 1)
    .map((rows) => ({ kind: 'identical_in_file' as const, rows }))
    .sort((a, b) => a.rows[0] - b.rows[0]);
  return { warnings: warnings.sort(compareWarnings), info };
}

/**
 * Binds an acknowledgement to this exact file and this exact set of
 * warnings. Returned (and required at confirm) even when there are none.
 */
export function warningFingerprint(fileText: string, warnings: CsvWarning[]): string {
  const fileSha = createHash('sha256').update(fileText, 'utf8').digest('hex');
  const sorted = [...warnings].sort(compareWarnings).map((w) => {
    const keys = Object.keys(w).sort();
    return keys.map((k) => [k, (w as Record<string, unknown>)[k]]);
  });
  return createHash('sha256').update(JSON.stringify({ v: 1, fileSha, warnings: sorted })).digest('hex');
}

/** Plain-English text for one warning (the import page shows it as given). */
export function describeWarning(w: CsvWarning): string {
  switch (w.kind) {
    case 'identical':
      return `Identical to ${w.existingCount} existing transaction${w.existingCount > 1 ? 's' : ''} in this portfolio (same asset, type, date, quantity, price, fee and cash value).`;
    case 'broker_id':
      return `Broker ID ${w.token} is already recorded on ${w.existingCount} ${w.existingCount > 1 ? 'transactions' : 'transaction'} of the same type in this portfolio.`;
    case 'after_baseline':
      return `This portfolio is imported from broker reports; this row is dated after its verified baseline (${w.baseline}).`;
  }
}

/**
 * What ingest_commit re-checks under the owner lock for the rows it writes:
 * each row's identical count (aligned with the rows) and, for every broker
 * ID token in their notes, the count of existing rows with it.
 */
export function commitExpectations(
  rows: Array<ComparableRow & { notes: string | null }>,
  idx: CsvDuplicateIndex,
): { expectedIdentical: number[]; expectedIdMatches: IdMatchExpectation[] } {
  const expectedIdentical = rows.map((r) => idx.identicalCount(r));
  const seen = new Map<string, IdMatchExpectation>();
  for (const r of rows) {
    for (const token of extractBrokerIdTokens(r.notes)) {
      const k = JSON.stringify([r.portfolio_id, r.type, token]);
      if (!seen.has(k)) seen.set(k, { portfolio_id: r.portfolio_id, type: r.type, token, count: idx.idCount(r.portfolio_id, r.type, token) });
    }
  }
  return { expectedIdentical, expectedIdMatches: [...seen.values()] };
}
