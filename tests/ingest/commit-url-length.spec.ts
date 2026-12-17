// Large reports against the API's URL limit (commit.ts, fix of 2026-12-17).
// The fake database builds every query on a real postgrest-js builder and,
// like the local API, refuses a request path longer than 8,192 characters
// ("URI too long"). Before the fix, the read-back sent up to 200 source keys
// in one URL and these tests fail; they must pass now, without hiding a
// missing, duplicated or unreadable row.

import { describe, it, expect, vi } from 'vitest';

type Row = Record<string, unknown>;
type Client = { from: (t: string) => { insert: (rows: Row[]) => PromiseLike<{ error: { message: string } | null }> } };

vi.mock('@/lib/transferImportIntegration', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  // Records one transfer per row through the same client (so its lookups are measured too).
  return { ...actual, processImportedTransfers: async (sb: Client, rows: Row[]) => {
    const recs = rows.map((r) => (r.type === 'TOT' ? { out_transaction_id: r.id } : { in_transaction_id: r.id }));
    const { error } = await sb.from('transfers').insert(recs);
    if (error) throw new Error(error.message);
    return { created: recs, suggestions: {}, errors: [] };
  } };
});

import { resumeTransfers, importPositions, expectedReadBack, loadPlanContext } from '@/lib/ingest/commit';
import type { IngestPlan, PortfolioContext } from '@/lib/ingest/plan';
import { FakeDb } from './fakeSupabase';

const LIMIT = 8192; // measured on the local API, 2026-12-17
const U = '00000000-0000-0000-0000-0000000000a1';
const P1 = '00000000-0000-0000-0000-0000000000b1';
const P2 = '00000000-0000-0000-0000-0000000000b2';
const RUN = '00000000-0000-0000-0000-0000000000d1';
const SHA = 'a'.repeat(64);
const uuid = (tag: string, i: number) => `00000000-0000-4000-${tag}-${String(i).padStart(12, '0')}`;

/** Real-shaped IBKR content key (as stored: reserved and percent characters). */
const key = (i: number) => `ct:IBKR:cash|Withholding%20Tax|SYM${i}|2025-12-26%3B20%3A20%3A00|-0.${i}|USD#1`;

function base(i: number, pid: string, type: string, assetId: string) {
  return { portfolio_id: pid, asset_id: assetId, type, date: '2025-12-26', quantity: 1, price: 2, fee: 0, cash_value: 2,
    cash_ccy: 'GBP', settle_value: 2, settle_ccy: 'GBP', cash_fx_to_portfolio: null, split_factor: null, notes: `row ${i}` };
}

/**
 * A committed run as ingest_commit leaves it: `newCount` inserted rows (the
 * last `transferCount` of them security TIN/TOT rows, with transfer records
 * still to make) and `adoptCount` adopted existing rows, all with long keys,
 * over two portfolios.
 */
function largeCommittedRun(newCount: number, transferCount: number, adoptCount: number) {
  const db = new FakeDb();
  db.t.portfolios.push({ id: P1, user_id: U, ingest_baseline: '2026-09-25' }, { id: P2, user_id: U, ingest_baseline: '2026-09-25' });
  for (let a = 0; a < 250; a++) db.t.assets.push({ id: uuid('a000', a), ticker: `TICK${a}` });
  const newRows: Row[] = [];
  const stored: Row[] = [];
  for (let i = 0; i < newCount; i++) {
    const isTransfer = i >= newCount - transferCount;
    const r = { ...base(i, i % 2 ? P2 : P1, isTransfer ? (i % 2 ? 'TIN' : 'TOT') : 'DIV', uuid('a000', i % 250)), index: i, source_key: key(i) };
    newRows.push(r);
    stored.push({ ...r, id: uuid('b000', i), date: '2025-12-26T00:00:00+00:00' });
  }
  const existing: Row[] = [];
  const adoptions: Row[] = [];
  for (let j = 0; j < adoptCount; j++) {
    const i = newCount + j;
    const t = { ...base(i, j % 2 ? P2 : P1, 'INT', uuid('a000', j % 250)), id: uuid('c000', j), source_key: null, created_at: '2025-12-27T00:00:00Z' };
    existing.push(t);
    adoptions.push({ transaction_id: t.id, source_key: key(i) });
    stored.push({ ...t, source_key: key(i), date: '2025-12-26T00:00:00+00:00' }); // what the commit leaves: the key, nothing else
  }
  const plan = { newRows, adoptions } as unknown as IngestPlan;
  const expected = expectedReadBack(plan, [{ portfolioId: P1, existing: existing.filter((t) => t.portfolio_id === P1) },
    { portfolioId: P2, existing: existing.filter((t) => t.portfolio_id === P2) }] as unknown as PortfolioContext[]);
  db.t.transactions.push(...stored);
  db.t.import_runs.push({ id: RUN, user_id: U, broker: 'IBKR', origin: 'manual', portfolio_ids: [P1, P2], status: 'committed',
    report_sha256: SHA, coverage_from: '2025-01-01', coverage_to: '2025-12-31', complete_through: '2025-12-31',
    coverage_source: 'user_stated', plan_fingerprint: 'fp', counts: { inserted: newCount, adopted: adoptCount },
    transfer_transaction_ids: stored.slice(newCount - transferCount, newCount).map((t) => t.id),
    reconciliation: { report: null, expected }, error_code: null, error_message: null,
    created_at: '2026-04-02T12:00:00Z', finished_at: null });
  db.urlLimit = LIMIT;
  return db;
}

const resume = (db: FakeDb) => resumeTransfers({ supabase: db.client(), userId: U, runId: RUN, reportSha256: SHA, planFingerprint: 'fp' });

describe('large reports stay within the URL limit', () => {
  it('reads back 1,200 long-keyed rows (1,000 new incl. 300 transfers, 200 adopted) and completes, every request within the limit', async () => {
    const db = largeCommittedRun(1000, 300, 200);
    const out = await resume(db);
    expect(out.code ?? null).toBeNull();
    expect(out.status).toBe('complete');
    expect(db.run(RUN).reconciliation.readback).toEqual({ ok: true, rows: 1200 });
    expect(db.maxUrl).toBeGreaterThan(0);
    expect(db.maxUrl).toBeLessThanOrEqual(LIMIT);
    // each transfer row got exactly one record: batching neither skipped nor repeated a row
    expect(db.t.transfers).toHaveLength(300);
    expect(new Set(db.t.transfers.map((t) => t.out_transaction_id ?? t.in_transaction_id)).size).toBe(300);
    expect(await importPositions(db.client(), U, [P1, P2])).toEqual({ [P1]: '2025-12-31', [P2]: '2025-12-31' });
  });

  it('the run 4 shape: 180 adopted long-keyed rows read back and complete', async () => {
    const db = largeCommittedRun(0, 0, 180);
    const out = await resume(db);
    expect(out.status).toBe('complete');
    expect(db.run(RUN).reconciliation.readback).toEqual({ ok: true, rows: 180 });
    expect(db.maxUrl).toBeLessThanOrEqual(LIMIT);
  });

  it('a missing row among 1,000 is still found and holds the run', async () => {
    const db = largeCommittedRun(1000, 0, 0);
    db.t.transactions = db.t.transactions.filter((t) => t.source_key !== key(777));
    const out = await resume(db);
    expect(out).toMatchObject({ status: 'held', code: 'readback_mismatch' });
    expect(db.run(RUN).reconciliation.readback.problems).toEqual([`${key(777)}: found 0 stored row(s), expected 1.`]);
    expect(await importPositions(db.client(), U, [P1, P2])).toEqual({ [P1]: null, [P2]: null });
  });

  it('a duplicated row among 1,000 is still found and holds the run', async () => {
    const db = largeCommittedRun(1000, 0, 0);
    const t = db.t.transactions.find((x) => x.source_key === key(3));
    db.t.transactions.push({ ...t, id: uuid('d000', 1) });
    const out = await resume(db);
    expect(out).toMatchObject({ status: 'held', code: 'readback_mismatch' });
    expect(db.run(RUN).reconciliation.readback.problems).toEqual([`${key(3)}: found 2 stored row(s), expected 1.`]);
  });

  it('a failed batch of the read-back is never passed over: the run stays committed and unverified, and a retry completes it', async () => {
    const db = largeCommittedRun(1000, 0, 0);
    let reads = 0;
    db.fail = (table, op) => (table === 'transactions' && op === 'select' && ++reads === 2 ? { code: '500', message: 'connection reset' } : null);
    const out = await resume(db);
    expect(out).toMatchObject({ status: 'committed', code: 'readback_failed' });
    expect(db.run(RUN).status).toBe('committed');
    expect(db.run(RUN).reconciliation.readback).toBeUndefined();
    expect(await importPositions(db.client(), U, [P1, P2])).toEqual({ [P1]: null, [P2]: null });
    db.fail = () => null;
    const again = await resume(db);
    expect(again.status).toBe('complete');
    expect(db.run(RUN).reconciliation.readback).toEqual({ ok: true, rows: 1000 });
  });

  it('planning reads the transfer state of 1,000 transfers-out within the limit, exactly', async () => {
    const db = new FakeDb();
    db.t.portfolios.push({ id: P1, user_id: U, ingest_baseline: '2026-09-25' });
    for (let i = 0; i < 1000; i++) {
      db.t.transactions.push({ ...base(i, P1, 'TOT', uuid('a000', 1)), id: uuid('e000', i), source_key: null, date: '2025-12-26T00:00:00+00:00', created_at: '2025-12-27T00:00:00Z' });
      if (i % 3 === 0) db.t.transfers.push({ id: uuid('f000', i), out_transaction_id: uuid('e000', i) });
    }
    db.urlLimit = LIMIT;
    const ctx = await loadPlanContext(db.client(), U, [P1]);
    const flagged = ctx.portfolios[0].existing.filter((t) => t.hasTransferRecord).map((t) => t.id).sort();
    expect(flagged).toEqual(Array.from({ length: 1000 }, (_, i) => i).filter((i) => i % 3 === 0).map((i) => uuid('e000', i)).sort());
    expect(db.maxUrl).toBeLessThanOrEqual(LIMIT);
  });
});
