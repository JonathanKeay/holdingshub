// CSV duplicate warnings — batch 5 unit tests for the calculation module
// (synthetic data only; no database). docs/BROKER-INGESTION-DESIGN.md §9, §15.
// The database's token rule is checked against this one in
// tests/db/broker-ingestion-csv.check.ts.

import { describe, it, expect } from 'vitest';
import {
  extractBrokerIdTokens, notesContainToken, identicalKey, computeCsvWarnings, warningFingerprint,
  commitExpectations, indexExisting, BROKER_ID_TOKEN_RE,
  type ExistingTransaction, type CandidateRow, type CsvWarning,
} from '@/lib/csvDuplicateWarnings';

const P1 = 'p-1';
const P2 = 'p-2';

const existing = (over: Partial<ExistingTransaction> = {}): ExistingTransaction => ({
  portfolio_id: P1, asset_id: 'a-1', type: 'BUY', date: '2026-03-02T00:00:00+00:00',
  quantity: 10, price: 1.5, fee: 1, cash_value: 16, notes: null, ...over,
});
const built = (over: Record<string, unknown> = {}) => ({
  portfolio_id: P1, asset_id: 'a-1', type: 'BUY', date: '2026-03-02', quantity: 10, price: 1.5, fee: 1, cash_value: 16, ...over,
});
const row = (rowNum: number, over: Partial<CandidateRow> = {}): CandidateRow => ({
  rowNum, portfolio_id: P1, type: 'BUY', date: '2026-03-02', notes: null, built: built() as any, ...over,
});

describe('broker ID tokens', () => {
  it('finds each workbook format, with its broker prefix', () => {
    expect(extractBrokerIdTokens('VOD | Buy 10 : TID-123456')).toEqual(['TID-123456']);
    expect(extractBrokerIdTokens('VOD | BUY | ISIN GB00 | T212 ID 3f2a9c1e-77aa-4b0c-9d1e-0123456789ab')).toEqual(['T212 ID 3f2a9c1e-77aa-4b0c-9d1e-0123456789ab']);
    expect(extractBrokerIdTokens('AAA |  | EOF12345678901')).toEqual(['EOF12345678901']);
    expect(extractBrokerIdTokens('eToro | Open Position | ID:2345678901')).toEqual(['ID:2345678901']);
  });

  it('ignores empty IDs and text that only looks similar', () => {
    expect(extractBrokerIdTokens('CASH | Deposit : TID-')).toEqual([]);
    expect(extractBrokerIdTokens('eToro | Deposit | ID:')).toEqual([]);
    expect(extractBrokerIdTokens('T212 IDs a/b')).toEqual([]);
    expect(extractBrokerIdTokens('XTID-123')).toEqual([]); // not a whole token
    expect(extractBrokerIdTokens('TID-123abc')).toEqual([]);
    expect(extractBrokerIdTokens('PID:123')).toEqual([]);
    expect(extractBrokerIdTokens(null)).toEqual([]);
  });

  it('returns each token once, in order', () => {
    expect(extractBrokerIdTokens('TID-1 and TID-2 and TID-1')).toEqual(['TID-1', 'TID-2']);
  });

  it('matches whole tokens only: TID-123 never matches TID-1234', () => {
    expect(notesContainToken('X : TID-123', 'TID-123')).toBe(true);
    expect(notesContainToken('TID-123 | more', 'TID-123')).toBe(true);
    expect(notesContainToken('X : TID-1234', 'TID-123')).toBe(false);
    expect(notesContainToken('X : TID-123-9', 'TID-123')).toBe(false);
    expect(notesContainToken('X : ATID-123', 'TID-123')).toBe(false);
    expect(notesContainToken('TID:5', 'ID:5')).toBe(false);
    expect(notesContainToken('eToro | ID:5', 'ID:5')).toBe(true);
    expect(notesContainToken('t212 id abc', 'T212 ID abc')).toBe(false); // case-sensitive
  });

  it('refuses anything that is not an accepted token format', () => {
    for (const bad of ['', 'TID-', 'TID-.*', 'ID:1|x', '(TID-1)', 'T212 ID a b']) {
      expect(BROKER_ID_TOKEN_RE.test(bad)).toBe(false);
      expect(notesContainToken(`x ${bad} y`, bad)).toBe(false);
    }
  });
});

describe('identical comparison (the 8 columns ingest_commit re-checks)', () => {
  it('compares numbers by value and stored timestamps as plain dates; ignores notes', () => {
    expect(identicalKey(existing({ price: '1.50', notes: 'a' }))).toBe(identicalKey(built({ price: 1.5 }) as any));
    expect(identicalKey(existing())).not.toBe(identicalKey(built({ fee: 0 }) as any));
    expect(identicalKey(existing({ cash_value: null }))).toBe(identicalKey(built({ cash_value: null }) as any));
    expect(identicalKey(existing({ cash_value: null }))).not.toBe(identicalKey(built({ cash_value: 0 }) as any));
  });
});

describe('computeCsvWarnings', () => {
  it('warns on a row identical to an existing one, even when only notes differ', () => {
    const r = computeCsvWarnings({ rows: [row(2, { notes: 'different notes' })], existing: [existing({ notes: 'old' })], baselines: {} });
    expect(r.warnings).toEqual([{ row: 2, portfolioId: P1, kind: 'identical', existingCount: 1 }]);
  });

  it('counts every existing identical row', () => {
    const r = computeCsvWarnings({ rows: [row(2)], existing: [existing(), existing()], baselines: {} });
    expect(r.warnings[0]).toMatchObject({ kind: 'identical', existingCount: 2 });
  });

  it('warns on a broker ID already present with the same type, not with a different type', () => {
    const ex = [existing({ notes: 'eToro | Open | ID:777', price: 9 })];
    const same = computeCsvWarnings({ rows: [row(2, { notes: 'eToro | Open | ID:777' })], existing: ex, baselines: {} });
    expect(same.warnings).toEqual([{ row: 2, portfolioId: P1, kind: 'broker_id', token: 'ID:777', existingCount: 1 }]);
    const close = computeCsvWarnings({ rows: [row(2, { type: 'SELL', notes: 'eToro | Close | ID:777', built: built({ type: 'SELL' }) as any })], existing: ex, baselines: {} });
    expect(close.warnings).toEqual([]);
    // and the other way round: an existing close does not flag a new open
    const exClose = [existing({ type: 'SELL', notes: 'eToro | Close | ID:777' })];
    const open = computeCsvWarnings({ rows: [row(2, { notes: 'eToro | Open | ID:777' })], existing: exClose, baselines: {} });
    expect(open.warnings).toEqual([]);
  });

  it('never compares across portfolios', () => {
    const r = computeCsvWarnings({ rows: [row(2, { notes: 'TID-5' })], existing: [existing({ portfolio_id: P2, notes: 'TID-5' })], baselines: {} });
    expect(r.warnings).toEqual([]);
  });

  it('checks broker IDs on rows that cannot be built yet (new tickers), but not identity', () => {
    const r = computeCsvWarnings({ rows: [row(2, { built: undefined, notes: 'TID-9' })], existing: [existing({ notes: 'TID-9' })], baselines: {} });
    expect(r.warnings).toEqual([{ row: 2, portfolioId: P1, kind: 'broker_id', token: 'TID-9', existingCount: 1 }]);
  });

  it('warns on rows after a natively managed portfolio\'s baseline only', () => {
    const r = computeCsvWarnings({
      rows: [row(2, { date: '2026-03-01' }), row(3, { date: '2026-03-02', built: built({ fee: 2 }) as any })],
      existing: [], baselines: { [P1]: '2026-03-01' },
    });
    expect(r.warnings).toEqual([{ row: 3, portfolioId: P1, kind: 'after_baseline', baseline: '2026-03-01' }]);
  });

  it('reports identical rows within the file as information only (twins are not warnings)', () => {
    const r = computeCsvWarnings({ rows: [row(2), row(3), row(4, { built: built({ fee: 0 }) as any })], existing: [], baselines: {} });
    expect(r.warnings).toEqual([]);
    expect(r.info).toEqual([{ kind: 'identical_in_file', rows: [2, 3] }]);
  });

  it('gives one result per kind and row, sorted by row', () => {
    const r = computeCsvWarnings({
      rows: [row(5, { notes: 'TID-1' }), row(2, { notes: 'TID-1' })],
      existing: [existing({ notes: 'TID-1' })], baselines: {},
    });
    expect(r.warnings.map((w) => [w.row, w.kind])).toEqual([[2, 'broker_id'], [2, 'identical'], [5, 'broker_id'], [5, 'identical']]);
  });
});

describe('warningFingerprint', () => {
  const w: CsvWarning[] = [
    { row: 2, portfolioId: P1, kind: 'identical', existingCount: 1 },
    { row: 3, portfolioId: P1, kind: 'broker_id', token: 'TID-1', existingCount: 1 },
  ];
  it('is deterministic and independent of warning order', () => {
    expect(warningFingerprint('file', w)).toBe(warningFingerprint('file', [...w].reverse()));
    expect(warningFingerprint('file', [])).toMatch(/^[0-9a-f]{64}$/);
  });
  it('changes with the file, a new warning, or a changed count — also when there were none', () => {
    const base = warningFingerprint('file', w);
    expect(warningFingerprint('file2', w)).not.toBe(base);
    expect(warningFingerprint('file', w.slice(0, 1))).not.toBe(base);
    expect(warningFingerprint('file', [{ ...w[0], existingCount: 2 } as CsvWarning, w[1]])).not.toBe(base);
    expect(warningFingerprint('file', [])).not.toBe(warningFingerprint('file', [w[0]]));
    expect(warningFingerprint('file', [])).not.toBe(warningFingerprint('other file', []));
  });
});

describe('commitExpectations (what ingest_commit re-checks under the lock)', () => {
  it('gives every row its identical count, and every broker ID its count, including zeros', () => {
    const idx = indexExisting([existing({ notes: 'TID-1' })]);
    const rows = [
      { ...built(), notes: 'TID-1' },
      { ...built({ fee: 0 }), notes: 'TID-2' },
      { ...built({ fee: 0 }), notes: 'TID-2 again' },
      { ...built({ type: 'SELL' }), notes: null },
    ];
    expect(commitExpectations(rows as any, idx)).toEqual({
      expectedIdentical: [1, 0, 0, 0],
      expectedIdMatches: [
        { portfolio_id: P1, type: 'BUY', token: 'TID-1', count: 1 },
        { portfolio_id: P1, type: 'BUY', token: 'TID-2', count: 0 },
      ],
    });
  });
});
