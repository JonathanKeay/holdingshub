// Bound acknowledgements — batch 2c (synthetic data, no database).
// docs/BROKER-INGESTION-DESIGN.md §9, §16.

import { describe, it, expect } from 'vitest';
import {
  planWithAcknowledgements, encodeBoundAck, decodeBoundAck, bindingHash, financialValues, differingFields,
  BOUND_ACK_PREFIX,
} from '@/lib/ingest/ackBinding';
import { recordAcknowledgements } from '@/lib/ingest/acknowledge';
import type { PlanInput, ReportRow, ExistingTransaction } from '@/lib/ingest/plan';
import { FakeDb } from './fakeSupabase';

const P = '00000000-0000-0000-0000-0000000000b1';
const P2 = '00000000-0000-0000-0000-0000000000b2';
const A = '00000000-0000-0000-0000-0000000000c2';
const TX = '00000000-0000-0000-0000-0000000000e1';

function reportRow(over: Partial<ReportRow> = {}): ReportRow {
  return { portfolio_id: P, asset_id: A, type: 'TIN', date: '2025-06-02', quantity: 10, price: 5, fee: 0, cash_value: null,
    cash_ccy: 'GBP', settle_value: 50, settle_ccy: 'USD', cash_fx_to_portfolio: 0.8, split_factor: null,
    keyKind: 'content', key: 'xfer|ISA_UK|ACME', brokerTime: '2025-06-02T09:00:00+00:00', notes: 'ACME | in', ...over };
}
function existing(over: Partial<ExistingTransaction> = {}): ExistingTransaction {
  return { id: TX, portfolio_id: P, asset_id: A, type: 'TIN', date: '2025-06-02', quantity: 10, price: 5, fee: 0, cash_value: 0,
    cash_ccy: 'GBP', settle_value: 50, settle_ccy: 'USD', cash_fx_to_portfolio: 0.8, split_factor: null,
    source_key: null, created_at: '2025-06-03T00:00:00Z', notes: 'ACME | in', ...over };
}
function input(rows: ReportRow[], ex: ExistingTransaction[]): PlanInput {
  return { broker: 'IBKR', coverage: { from: '2025-01-01', to: '2025-12-31', completeThrough: '2025-12-31' }, rows,
    portfolios: [{ portfolioId: P, baseline: '2025-12-31', lastCompleteThrough: null, existing: ex, acknowledgedKeys: [] }] };
}
const KEY = 'ct:IBKR:xfer|ISA_UK|ACME#1';
const SIDES = [`report:${KEY}`, `tx:${TX}`];
function boundPair(row = reportRow(), tx = existing()) {
  const hash = bindingHash(P, [{ ref: `report:${KEY}`, row }, { ref: `tx:${TX}`, row: tx }]);
  return [
    { portfolio_id: P, source_key: encodeBoundAck({ key: KEY, sides: SIDES, hash }) },
    { portfolio_id: P, source_key: encodeBoundAck({ key: `existing:${TX}`, sides: SIDES, hash }) },
  ];
}

describe('binding format', () => {
  it('round-trips and rejects anything malformed', () => {
    const s = encodeBoundAck({ key: KEY, sides: SIDES, hash: 'a'.repeat(64) });
    expect(s.startsWith(BOUND_ACK_PREFIX)).toBe(true);
    expect(decodeBoundAck(s)).toEqual({ key: KEY, sides: [...SIDES].sort(), hash: 'a'.repeat(64) });
    for (const bad of [KEY, 'ack1:', 'ack1:{', 'ack1:{"k":"x","s":[],"h":"' + 'a'.repeat(64) + '"}',
      'ack1:{"k":"x","s":["other:1"],"h":"' + 'a'.repeat(64) + '"}', 'ack1:{"k":"x","s":["tx:1"],"h":"short"}']) {
      expect(decodeBoundAck(bad)).toBeNull();
    }
  });
  it('hashes the financial values canonically, per portfolio, independent of side order', () => {
    const r = reportRow(); const t = existing();
    expect(bindingHash(P, [{ ref: 'a', row: r }, { ref: 'b', row: t }])).toBe(bindingHash(P, [{ ref: 'b', row: t }, { ref: 'a', row: r }]));
    expect(bindingHash(P, [{ ref: 'a', row: { ...r, price: '5.0' } }])).toBe(bindingHash(P, [{ ref: 'a', row: r }]));
    expect(bindingHash(P, [{ ref: 'a', row: { ...r, notes: 'other' } as ReportRow }])).toBe(bindingHash(P, [{ ref: 'a', row: r }]));
    expect(bindingHash(P2, [{ ref: 'a', row: r }])).not.toBe(bindingHash(P, [{ ref: 'a', row: r }]));
    expect(financialValues(r)).toHaveLength(13);
    expect(differingFields(r, existing())).toEqual(['cash_value']);
  });
});

describe('planWithAcknowledgements', () => {
  it('without acknowledgements the near match is held for review', () => {
    const res = planWithAcknowledgements(input([reportRow()], [existing()]), []);
    expect(res.plan.status).toBe('held');
    expect(res.plan.rows[0]).toMatchObject({ sourceKey: KEY, outcome: 'review', reason: 'near_match', transactionId: TX });
  });

  it('applies a pair whose bound values hold: report row acknowledged, existing row no longer reviewed', () => {
    const res = planWithAcknowledgements(input([reportRow()], [existing()]), boundPair());
    expect(res.applied).toHaveLength(2);
    expect(res.plan.rows[0].outcome).toBe('acknowledged');
    expect(res.plan.existingReview).toHaveLength(0);
    expect(res.plan.status).toBe('ready');
  });

  it('does not apply when either bound row changed, or the existing row is gone', () => {
    const acks = boundPair();
    for (const [rows, ex] of [
      [[reportRow({ price: 5.5 })], [existing()]],
      [[reportRow()], [existing({ quantity: 11 })]],
      [[reportRow()], []],
    ] as [ReportRow[], ExistingTransaction[]][]) {
      const res = planWithAcknowledgements(input(rows, ex), acks);
      expect(res.applied).toHaveLength(0);
      expect(res.notApplied).toBe(2);
      expect(res.plan.status).not.toBe('ready');
    }
  });

  it('ignores unbound stored keys and other portfolios\' acknowledgements', () => {
    const res = planWithAcknowledgements(input([reportRow()], [existing()]),
      [{ portfolio_id: P, source_key: KEY }, { portfolio_id: P, source_key: `existing:${TX}` }, ...boundPair().map((a) => ({ ...a, portfolio_id: P2 }))]);
    expect(res.applied).toHaveLength(0);
    expect(res.plan.rows[0].outcome).toBe('review');
  });

  it('is deterministic whatever the order of the stored acknowledgements', () => {
    const a = boundPair();
    expect(planWithAcknowledgements(input([reportRow()], [existing()]), a).plan.fingerprint)
      .toBe(planWithAcknowledgements(input([reportRow()], [existing()]), [...a].reverse()).plan.fingerprint);
  });
});

describe('recordAcknowledgements', () => {
  it('records a pair once; recording it again changes nothing', async () => {
    const db = new FakeDb();
    const inp = input([reportRow()], [existing()]);
    const fp = planWithAcknowledgements(inp, []).plan.fingerprint;
    const go = () => recordAcknowledgements({ supabase: db.client(), input: inp, stored: [], approvedFingerprint: fp,
      items: [{ portfolioId: P, key: KEY, withExisting: true }], note: 'already recorded' });
    const r1 = await go();
    expect(r1.status).toBe('recorded');
    expect(r1.recorded).toEqual([
      { portfolio_id: P, key: KEY, sides: [...SIDES].sort() },
      { portfolio_id: P, key: `existing:${TX}`, sides: [...SIDES].sort() },
    ]);
    expect(db.t.import_acknowledgements.map((a) => a.source_key).sort()).toEqual(boundPair().map((a) => a.source_key).sort());
    expect((await go()).status).toBe('recorded');
    expect(db.t.import_acknowledgements).toHaveLength(2);
  });

  it('writes nothing on refusal, including a database error', async () => {
    const db = new FakeDb();
    db.fail = (t) => (t === 'import_acknowledgements' ? { code: '42501', message: 'denied' } : null);
    const inp = input([reportRow()], [existing()]);
    const fp = planWithAcknowledgements(inp, []).plan.fingerprint;
    const out = await recordAcknowledgements({ supabase: db.client(), input: inp, stored: [], approvedFingerprint: fp,
      items: [{ portfolioId: P, key: KEY, withExisting: true }], note: 'n' });
    expect(out).toMatchObject({ status: 'refused', code: 'write_failed' });
    const dup = await recordAcknowledgements({ supabase: new FakeDb().client(), input: inp, stored: [], approvedFingerprint: fp,
      items: [{ portfolioId: P, key: KEY }, { portfolioId: P, key: KEY }], note: 'n' });
    expect(dup.code).toBe('invalid_items');
  });
});
