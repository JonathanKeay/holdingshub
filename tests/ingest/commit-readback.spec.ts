// Read-back after commit — batch 2c additions to commit.ts (synthetic data,
// in-memory fake database). The full native path is in ibkr-import.spec.ts.

import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/transferImportIntegration', async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, processImportedTransfers: async () => ({ created: [], suggestions: {}, errors: [] }) };
});

import { resumeTransfers, importPositions, expectedReadBack } from '@/lib/ingest/commit';
import type { IngestPlan } from '@/lib/ingest/plan';
import { FakeDb } from './fakeSupabase';

const U = '00000000-0000-0000-0000-0000000000a1';
const P = '00000000-0000-0000-0000-0000000000b1';
const RUN = '00000000-0000-0000-0000-0000000000d1';
const SHA = 'a'.repeat(64);

function committedRun(db: FakeDb, reconciliation: any) {
  db.t.portfolios.push({ id: P, user_id: U, ingest_baseline: '2026-02-28' });
  db.t.import_runs.push({ id: RUN, user_id: U, broker: 'IBKR', origin: 'manual', portfolio_ids: [P], status: 'committed',
    report_sha256: SHA, coverage_from: '2026-03-01', coverage_to: '2026-03-31', complete_through: '2026-03-31',
    coverage_source: 'user_stated', plan_fingerprint: 'fp', counts: {}, transfer_transaction_ids: [], reconciliation,
    error_code: null, error_message: null, created_at: '2026-04-02T12:00:00Z', finished_at: null });
}

describe('read-back gate', () => {
  it('holds a committed run that has no recorded expectation (it cannot be verified)', async () => {
    const db = new FakeDb();
    committedRun(db, { report: null });
    const out = await resumeTransfers({ supabase: db.client(), userId: U, runId: RUN, reportSha256: SHA, planFingerprint: 'fp' });
    expect(out).toMatchObject({ status: 'held', code: 'readback_mismatch' });
    expect(db.run(RUN).reconciliation.readback.problems[0]).toMatch(/No expected rows/);
    expect(await importPositions(db.client(), U, [P])).toEqual({ [P]: null });
  });

  it('holds a committed run whose expected row is missing or duplicated, and completes one that reads back exactly', async () => {
    const row = { portfolio_id: P, asset_id: 'x', type: 'DIV', date: '2026-03-10', quantity: 1, price: 2, fee: 0, cash_value: 2,
      cash_ccy: 'GBP', settle_value: 2, settle_ccy: 'GBP', cash_fx_to_portfolio: null, split_factor: null, index: 0, source_key: 'id:IBKR:k1', notes: 'n' };
    const plan = { newRows: [row], adoptions: [] } as unknown as IngestPlan;
    const expected = expectedReadBack(plan, []);

    const missing = new FakeDb();
    committedRun(missing, { report: null, expected });
    expect((await resumeTransfers({ supabase: missing.client(), userId: U, runId: RUN, reportSha256: SHA, planFingerprint: 'fp' })).status).toBe('held');

    const twice = new FakeDb();
    committedRun(twice, { report: null, expected });
    const stored = { ...row, id: 't1', date: '2026-03-10T00:00:00+00:00' };
    twice.t.transactions.push(stored, { ...stored, id: 't2' });
    expect((await resumeTransfers({ supabase: twice.client(), userId: U, runId: RUN, reportSha256: SHA, planFingerprint: 'fp' })).status).toBe('held');

    const exact = new FakeDb();
    committedRun(exact, { report: null, expected });
    exact.t.transactions.push({ ...stored, price: '2.0' }); // numeric text from the database compares by value
    const ok = await resumeTransfers({ supabase: exact.client(), userId: U, runId: RUN, reportSha256: SHA, planFingerprint: 'fp' });
    expect(ok.status).toBe('complete');
    expect(exact.run(RUN).reconciliation.readback).toEqual({ ok: true, rows: 1 });

    const notes = new FakeDb();
    committedRun(notes, { report: null, expected });
    notes.t.transactions.push({ ...stored, notes: 'changed' });
    expect((await resumeTransfers({ supabase: notes.client(), userId: U, runId: RUN, reportSha256: SHA, planFingerprint: 'fp' })).status).toBe('held');
  });
});
