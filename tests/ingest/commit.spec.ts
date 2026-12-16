// Broker ingestion commit and run handling — batch 3b unit tests (synthetic
// data, in-memory fake database; no real database). docs/BROKER-INGESTION-DESIGN.md §5, §6, §15.
// The real ingest_commit, locks and transfer recording are exercised against
// local DEV by tests/db/broker-ingestion-runs.check.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const transferMock = vi.hoisted(() => ({
  calls: [] as string[][],
  failNext: 0,
  db: null as any,
}));

vi.mock('@/lib/transferImportIntegration', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    processImportedTransfers: async (_sb: unknown, rows: { id: string; type: string; asset_id: string }[]) => {
      transferMock.calls.push(rows.map((r) => r.id));
      if (transferMock.failNext > 0) {
        transferMock.failNext -= 1;
        return { created: [], suggestions: {}, errors: rows.map((r) => ({ transactionId: r.id, error: 'simulated' })) };
      }
      for (const r of rows) {
        transferMock.db.t.transfers.push({ id: `tr-${r.id}`, status: r.type === 'TIN' ? 'pending_in' : 'pending_out',
          in_transaction_id: r.type === 'TIN' ? r.id : null, out_transaction_id: r.type === 'TOT' ? r.id : null });
      }
      return { created: [], suggestions: {}, errors: [] };
    },
  };
});

import {
  confirmIngest, resumeTransfers, importPositions, expireAbandonedRuns, loadPlanContext,
  buildCommitRows, expectedIdenticalCounts, toPlainDate, hasValidCoverage, RUN_TIMEOUT_MS,
  type ConfirmInput,
} from '@/lib/ingest/commit';
import { planIngest, type ReportRow, type PlanInput } from '@/lib/ingest/plan';

// ------------------------------------------------------------ fake database

type Row = Record<string, any>;
type Err = { code: string; message: string };

class FakeDb {
  t: Record<string, Row[]> = { portfolios: [], transactions: [], transfers: [], import_runs: [], import_acknowledgements: [], assets: [] };
  nowMs = Date.parse('2026-04-02T12:00:00Z');
  /** Return an error for a (table, op) to simulate a failure. */
  fail: (table: string, op: string, payload?: any) => Err | null = () => null;
  rpcCalls: any[] = [];
  /** ingest_commit behaviour; default is a faithful-enough simulation. */
  rpc: (args: any) => Promise<{ data: any; error: Err | null }> = (a) => this.ingestCommit(a);
  seq = 0;
  client(): any {
    return {
      from: (table: string) => new FakeQuery(this, table),
      rpc: (name: string, args: any) => { expect(name).toBe('ingest_commit'); this.rpcCalls.push(args); return this.rpc(args); },
    };
  }
  run(id: string) { return this.t.import_runs.find((r) => r.id === id); }
  async ingestCommit(a: any): Promise<{ data: any; error: Err | null }> {
    const run = this.run(a.p_run_id);
    if (!run || run.user_id !== a.p_user_id || run.status !== 'started') return { data: null, error: { code: '42501', message: 'not an open run' } };
    for (const r of a.p_rows) {
      if (this.t.transactions.some((t) => t.portfolio_id === r.portfolio_id && t.source_key === r.source_key)) {
        return { data: null, error: { code: '40001', message: 'stale_plan (key already imported)' } };
      }
    }
    for (const ad of a.p_adoptions) {
      const t = this.t.transactions.find((x) => x.id === ad.transaction_id);
      t.source_key = ad.source_key;
    }
    const inserted = a.p_rows.map((r: Row) => ({ ...r, id: `00000000-0000-0000-0000-${String(++this.seq).padStart(12, '0')}`,
      date: `${r.date}T00:00:00+00:00` }));
    this.t.transactions.push(...inserted);
    run.transfer_transaction_ids = inserted
      .filter((r: Row) => ['TIN', 'TOT'].includes(r.type) && !String(this.t.assets.find((x) => x.id === r.asset_id)?.ticker ?? '').toUpperCase().startsWith('CASH.'))
      .map((r: Row) => r.id);
    run.status = inserted.length === 0 && a.p_adoptions.length === 0 ? 'nothing_new' : 'committed';
    run.counts = { ...run.counts, inserted: inserted.length, adopted: a.p_adoptions.length };
    return { data: inserted, error: null };
  }
}

class FakeQuery {
  op = 'select';
  filters: ((r: Row) => boolean)[] = [];
  payload: any;
  returning = false;
  rng: [number, number] | null = null;
  mode: 'many' | 'maybe' | 'one' = 'many';
  constructor(private db: FakeDb, private table: string) {}
  select() { if (this.op !== 'select') this.returning = true; return this; }
  insert(p: any) { this.op = 'insert'; this.payload = p; return this; }
  update(p: any) { this.op = 'update'; this.payload = p; return this; }
  eq(c: string, v: any) { this.filters.push((r) => r[c] === v); return this; }
  in(c: string, vs: any[]) { this.filters.push((r) => vs.includes(r[c])); return this; }
  lt(c: string, v: any) { this.filters.push((r) => r[c] < v); return this; }
  not(c: string, _op: 'is', _v: null) { this.filters.push((r) => r[c] != null); return this; }
  is(c: string, _v: null) { this.filters.push((r) => r[c] == null); return this; }
  overlaps(c: string, vs: any[]) { this.filters.push((r) => (r[c] ?? []).some((x: any) => vs.includes(x))); return this; }
  order() { return this; }
  range(a: number, b: number) { this.rng = [a, b]; return this; }
  maybeSingle() { this.mode = 'maybe'; return this; }
  single() { this.mode = 'one'; return this; }
  then(res: (v: any) => any, rej?: (e: any) => any) { return this.exec().then(res, rej); }
  private async exec(): Promise<{ data: any; error: Err | null }> {
    const err = this.db.fail(this.table, this.op, this.payload);
    if (err) return { data: null, error: err };
    const rows = this.db.t[this.table];
    if (this.op === 'insert') {
      const items = ([] as Row[]).concat(this.payload);
      if (this.table === 'import_runs') {
        for (const it of items) {
          if (rows.some((r) => r.id === it.id)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        }
        for (const it of items) rows.push({ status: 'started', counts: {}, transfer_transaction_ids: [], error_code: null, error_message: null,
          finished_at: null, created_at: new Date(this.db.nowMs).toISOString(), ...it });
      } else rows.push(...items.map((x) => ({ ...x })));
      return { data: this.returning ? items : null, error: null };
    }
    const matched = rows.filter((r) => this.filters.every((f) => f(r)));
    if (this.op === 'update') {
      for (const r of matched) Object.assign(r, this.payload);
      return { data: this.returning ? matched.map((r) => ({ ...r })) : null, error: null };
    }
    let out = matched.map((r) => ({ ...r }));
    if (this.rng) out = out.slice(this.rng[0], this.rng[1] + 1);
    if (this.mode === 'many') return { data: out, error: null };
    return { data: out[0] ?? null, error: null };
  }
}

// ------------------------------------------------------------ fixtures

const U = '00000000-0000-0000-0000-0000000000a1';
const U2 = '00000000-0000-0000-0000-0000000000a2';
const P1 = '00000000-0000-0000-0000-0000000000b1';
const P2 = '00000000-0000-0000-0000-0000000000b2';
const PX = '00000000-0000-0000-0000-0000000000b9'; // another user's
const CASH = '00000000-0000-0000-0000-0000000000c1';
const ACME = '00000000-0000-0000-0000-0000000000c2';
const RUN = '00000000-0000-0000-0000-0000000000d1';
const RUN2 = '00000000-0000-0000-0000-0000000000d2';
const SHA = 'a'.repeat(64);
const COVER = { from: '2026-03-01', to: '2026-03-31', completeThrough: '2026-03-31' };

let db: FakeDb;
beforeEach(() => {
  db = new FakeDb();
  transferMock.db = db;
  transferMock.calls = [];
  transferMock.failNext = 0;
  db.t.portfolios.push(
    { id: P1, user_id: U, ingest_baseline: '2026-02-28' },
    { id: P2, user_id: U, ingest_baseline: '2026-02-28' },
    { id: PX, user_id: U2, ingest_baseline: '2026-02-28' });
  db.t.assets.push({ id: CASH, ticker: 'CASH.GBP' }, { id: ACME, ticker: 'ACME.L' });
});

function cashRow(key: string, date: string, amount: number, over: Partial<ReportRow> = {}): ReportRow {
  return { portfolio_id: P1, asset_id: CASH, type: 'DIV', date, quantity: 0, price: 0, fee: 0, cash_value: amount, cash_ccy: 'GBP',
    settle_value: 0, settle_ccy: 'GBP', cash_fx_to_portfolio: null, split_factor: null, keyKind: 'id', key,
    brokerTime: `${date}T10:00:00Z`, notes: null, ...over };
}
function tinRow(key: string, date: string): ReportRow {
  return { ...cashRow(key, date, 0), asset_id: ACME, type: 'TIN', quantity: 10, price: 5, cash_value: null, cash_ccy: null, settle_value: 50 };
}

/** What a preview computes now: the plan's fingerprint from the current fake database. */
async function preview(rows: ReportRow[], portfolioIds = [P1]) {
  const ctx = await loadPlanContext(db.client(), U, portfolioIds);
  const plan = planIngest({ broker: 'IBKR', coverage: COVER, rows, portfolios: ctx.portfolios, keysInOtherPortfolios: ctx.keysInOtherPortfolios });
  return plan;
}

function confirmArgs(rows: ReportRow[], fingerprint: string, over: Partial<ConfirmInput> = {}): ConfirmInput {
  return { supabase: db.client(), userId: U, runId: RUN, approvedFingerprint: fingerprint, origin: 'manual', broker: 'IBKR',
    coverage: COVER, coverageSource: 'user_stated', portfolioIds: [P1], rows, report: { sha256: SHA, filename: 'r.csv' },
    now: () => db.nowMs, ...over };
}

const report = () => [cashRow('D1', '2026-03-10', 12.5), cashRow('D2', '2026-03-10', 7), cashRow('D3', '2026-03-12', 3)];

// ------------------------------------------------------------ tests

describe('confirmIngest: executing an approved plan', () => {
  it('commits a ready plan once, in plan order with strictly increasing created_at, and completes the run', async () => {
    const rows = report();
    const plan = await preview(rows);
    expect(plan.status).toBe('ready');
    const out = await confirmIngest(confirmArgs(rows, plan.fingerprint));
    expect(out.status).toBe('complete');
    expect(db.rpcCalls).toHaveLength(1);
    const call = db.rpcCalls[0];
    expect(call.p_run_id).toBe(RUN);
    expect(call.p_user_id).toBe(U);
    expect(call.p_rows.map((r: any) => r.source_key)).toEqual(plan.newRows.map((r) => r.source_key));
    const ts = call.p_rows.map((r: any) => Date.parse(r.created_at));
    expect(ts).toEqual([db.nowMs, db.nowMs + 1, db.nowMs + 2]);
    expect(call.p_expected_identical).toEqual([0, 0, 0]);
    expect(db.t.transactions).toHaveLength(3);
    const run = db.run(RUN);
    expect(run).toMatchObject({ status: 'complete', user_id: U, report_sha256: SHA, plan_fingerprint: plan.fingerprint,
      portfolio_ids: [P1], coverage_from: '2026-03-01', complete_through: '2026-03-31', coverage_source: 'user_stated' });
    expect(run.finished_at).not.toBeNull();
  });

  it('the same report again is nothing_new: nothing inserted, and it counts as a successful run', async () => {
    const rows = report();
    await confirmIngest(confirmArgs(rows, (await preview(rows)).fingerprint));
    const again = await preview(rows);
    expect(again.newRows).toHaveLength(0);
    const out = await confirmIngest(confirmArgs(rows, again.fingerprint, { runId: RUN2 }));
    expect(out.status).toBe('nothing_new');
    expect(db.t.transactions).toHaveLength(3);
    expect(db.run(RUN2).finished_at).not.toBeNull();
  });

  it('refuses when the reworked plan differs from the approved fingerprint: run failed (stale_plan), nothing written', async () => {
    const rows = report();
    const plan = await preview(rows);
    db.t.transactions.push({ id: '00000000-0000-0000-0000-00000000ee01', portfolio_id: P1, asset_id: CASH, type: 'DEP', date: '2026-03-11T00:00:00+00:00',
      created_at: '2026-03-11T09:00:00Z', quantity: 0, price: 0, fee: 0, cash_value: 100, cash_ccy: 'GBP', settle_value: 0, settle_ccy: 'GBP',
      cash_fx_to_portfolio: null, split_factor: null, notes: 'manual', source_key: null });
    const out = await confirmIngest(confirmArgs(rows, plan.fingerprint));
    expect(out).toMatchObject({ status: 'failed', code: 'stale_plan' });
    expect(db.rpcCalls).toHaveLength(0);
    expect(db.t.transactions).toHaveLength(1);
  });

  it('refuses a held plan even with its own fingerprint (plan_not_ready)', async () => {
    const rows = [cashRow('OLD', '2026-02-20', 5)];
    const cover = { from: '2026-02-01', to: '2026-03-31', completeThrough: '2026-03-31' };
    const ctx = await loadPlanContext(db.client(), U, [P1]);
    const plan = planIngest({ broker: 'IBKR', coverage: cover, rows, portfolios: ctx.portfolios });
    expect(plan.status).toBe('held');
    const out = await confirmIngest(confirmArgs(rows, plan.fingerprint, { coverage: cover }));
    expect(out).toMatchObject({ status: 'failed', code: 'plan_not_ready' });
    expect(db.rpcCalls).toHaveLength(0);
  });

  it('refuses a blocked plan (plan_not_ready)', async () => {
    const rows = [cashRow('X', '2026-03-10', 5), cashRow('X', '2026-03-11', 6)]; // same ID twice
    const plan = await preview(rows);
    expect(plan.status).toBe('blocked');
    const out = await confirmIngest(confirmArgs(rows, plan.fingerprint));
    expect(out).toMatchObject({ status: 'failed', code: 'plan_not_ready' });
    expect(db.rpcCalls).toHaveLength(0);
  });

  it("refuses another user's portfolio before anything is planned (foreign_portfolio)", async () => {
    const out = await confirmIngest(confirmArgs(report(), 'fp', { portfolioIds: [P1, PX] }));
    expect(out).toMatchObject({ status: 'failed', code: 'foreign_portfolio' });
    expect(db.rpcCalls).toHaveLength(0);
  });

  it('refuses an invalid request without recording anything', async () => {
    const out = await confirmIngest(confirmArgs(report(), 'fp', { report: { sha256: 'nope' } }));
    expect(out).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(db.t.import_runs).toHaveLength(0);
  });

  it('a database refusal of the commit fails the run with the database code', async () => {
    const rows = report();
    const plan = await preview(rows);
    db.rpc = async () => ({ data: null, error: { code: '40001', message: 'ingest_commit: stale_plan (1 key(s) already imported)' } });
    const out = await confirmIngest(confirmArgs(rows, plan.fingerprint));
    expect(out).toMatchObject({ status: 'failed', code: '40001' });
    expect(db.t.transactions).toHaveLength(0);
  });
});

describe('run id binding and repeated confirms', () => {
  it('a repeated confirm of a finished run returns its outcome and never commits again', async () => {
    const rows = report();
    const fp = (await preview(rows)).fingerprint;
    await confirmIngest(confirmArgs(rows, fp));
    const again = await confirmIngest(confirmArgs(rows, fp));
    expect(again.status).toBe('complete');
    expect(db.rpcCalls).toHaveLength(1);
    expect(db.t.transactions).toHaveLength(3);
  });

  it.each([
    ['another owner', { userId: U2 }],
    ['another report', { report: { sha256: 'b'.repeat(64) } }],
    ['another approved plan', { approvedFingerprint: 'other' }],
    ['other portfolios', { portfolioIds: [P1, P2] }],
    ['another covered period', { coverage: { ...COVER, completeThrough: '2026-03-30' } }],
    ['another broker', { broker: 'T212' as const }],
  ])('a run id reused for %s is refused and the run is left untouched', async (_l, over) => {
    const rows = report();
    const fp = (await preview(rows)).fingerprint;
    await confirmIngest(confirmArgs(rows, fp));
    const before = JSON.stringify(db.run(RUN));
    const out = await confirmIngest({ ...confirmArgs(rows, fp), ...over });
    expect(out).toMatchObject({ status: 'refused', code: 'run_mismatch' });
    expect(JSON.stringify(db.run(RUN))).toBe(before);
    expect(db.rpcCalls).toHaveLength(1);
  });

  it('a confirm while the same run is still in progress does nothing (in_progress)', async () => {
    const rows = report();
    const fp = (await preview(rows)).fingerprint;
    db.t.import_runs.push({ id: RUN, user_id: U, broker: 'IBKR', origin: 'manual', portfolio_ids: [P1], status: 'started', report_sha256: SHA,
      coverage_from: COVER.from, coverage_to: COVER.to, complete_through: COVER.completeThrough, coverage_source: 'user_stated',
      plan_fingerprint: fp, counts: {}, transfer_transaction_ids: [], created_at: new Date(db.nowMs - 1000).toISOString(), finished_at: null });
    const out = await confirmIngest(confirmArgs(rows, fp));
    expect(out.status).toBe('in_progress');
    expect(db.rpcCalls).toHaveLength(0);
    expect(db.run(RUN).status).toBe('started');
  });
});

describe('lost database responses', () => {
  it('commit landed but its reply was lost: the persisted status is read back and the run completes, no second commit', async () => {
    const rows = report();
    const fp = (await preview(rows)).fingerprint;
    db.rpc = async (a) => { await db.ingestCommit(a); throw new Error('fetch failed'); };
    const out = await confirmIngest(confirmArgs(rows, fp));
    expect(out.status).toBe('complete');
    expect(db.t.transactions).toHaveLength(3);
    expect(db.rpcCalls).toHaveLength(1);
  });

  it('commit never landed: the run is marked failed (no_response) and nothing is written', async () => {
    const rows = report();
    const fp = (await preview(rows)).fingerprint;
    db.rpc = async () => { throw new Error('fetch failed'); };
    const out = await confirmIngest(confirmArgs(rows, fp));
    expect(out).toMatchObject({ status: 'failed', code: 'no_response' });
    expect(db.t.transactions).toHaveLength(0);
  });

  it('an unchanged conditional update is not taken as success: a run still "started" is reported unknown, nothing more is done', async () => {
    const rows = report();
    const fp = (await preview(rows)).fingerprint;
    db.rpc = async () => {
      db.fail = (table, op, payload) => (table === 'import_runs' && op === 'update' && payload?.status === 'failed' ? { code: '08006', message: 'connection lost' } : null);
      throw new Error('fetch failed');
    };
    const out = await confirmIngest(confirmArgs(rows, fp));
    expect(out).toMatchObject({ status: 'unknown', code: 'status_unverified' });
    expect(db.run(RUN).status).toBe('started');
    expect(transferMock.calls).toHaveLength(0);
  });

  it('if the status cannot be read back after a lost reply, the outcome is unknown and transfers are not attempted', async () => {
    const rows = [tinRow('T1', '2026-03-10')];
    const fp = (await preview(rows)).fingerprint;
    db.rpc = async (a) => { await db.ingestCommit(a); db.fail = (t, op) => (t === 'import_runs' ? { code: '08006', message: 'down' } : null); throw new Error('fetch failed'); };
    const out = await confirmIngest(confirmArgs(rows, fp));
    expect(out.status).toBe('unknown');
    expect(transferMock.calls).toHaveLength(0);
    // Later, with the database back, a retry with the same run id resumes from the record.
    db.fail = () => null;
    const retry = await confirmIngest(confirmArgs(rows, fp));
    expect(retry.status).toBe('complete');
    expect(db.rpcCalls).toHaveLength(1);
    expect(db.t.transfers).toHaveLength(1);
  });

  it('the run insert reply was lost but the run was recorded: the confirm carries on with it', async () => {
    const rows = report();
    const fp = (await preview(rows)).fingerprint;
    let first = true;
    db.fail = (table, op, payload) => {
      if (table === 'import_runs' && op === 'insert' && first) {
        first = false;
        db.t.import_runs.push({ status: 'started', counts: {}, transfer_transaction_ids: [], error_code: null, error_message: null,
          finished_at: null, created_at: new Date(db.nowMs).toISOString(), ...payload });
        return { code: '', message: 'fetch failed' };
      }
      return null;
    };
    const out = await confirmIngest(confirmArgs(rows, fp));
    expect(out.status).toBe('complete');
    expect(db.t.transactions).toHaveLength(3);
  });
});

describe('abandoned runs', () => {
  it('a run left started past the timeout is marked failed (abandoned) at the next confirm; a fresh one is not', async () => {
    const base = { user_id: U, broker: 'IBKR', origin: 'manual', portfolio_ids: [P1], status: 'started', counts: {}, transfer_transaction_ids: [] };
    db.t.import_runs.push(
      { ...base, id: 'old', created_at: new Date(db.nowMs - RUN_TIMEOUT_MS - 1).toISOString() },
      { ...base, id: 'fresh', created_at: new Date(db.nowMs - 1000).toISOString() },
      { ...base, id: 'other-owner', user_id: U2, created_at: new Date(db.nowMs - RUN_TIMEOUT_MS - 1).toISOString() });
    expect(await expireAbandonedRuns(db.client(), U, db.nowMs)).toBe(1);
    expect(db.run('old')).toMatchObject({ status: 'failed', error_code: 'abandoned' });
    expect(db.run('fresh').status).toBe('started');
    expect(db.run('other-owner').status).toBe('started');
  });

  it('retrying an abandoned run id after the timeout reports it failed and commits nothing', async () => {
    const rows = report();
    const fp = (await preview(rows)).fingerprint;
    db.t.import_runs.push({ id: RUN, user_id: U, broker: 'IBKR', origin: 'manual', portfolio_ids: [P1], status: 'started', report_sha256: SHA,
      coverage_from: COVER.from, coverage_to: COVER.to, complete_through: COVER.completeThrough, coverage_source: 'user_stated',
      plan_fingerprint: fp, counts: {}, transfer_transaction_ids: [], created_at: new Date(db.nowMs - RUN_TIMEOUT_MS - 1).toISOString(), finished_at: null });
    const out = await confirmIngest(confirmArgs(rows, fp));
    expect(out).toMatchObject({ status: 'failed', code: 'abandoned' });
    expect(db.rpcCalls).toHaveLength(0);
  });
});

describe('transfers pending and resume', () => {
  it('a failed transfer step leaves transfers_pending; resume records only what is missing and never commits again', async () => {
    const rows = [tinRow('T1', '2026-03-10'), tinRow('T2', '2026-03-11'), cashRow('D1', '2026-03-12', 4)];
    const fp = (await preview(rows)).fingerprint;
    transferMock.failNext = 1;
    const out = await confirmIngest(confirmArgs(rows, fp));
    expect(out.status).toBe('transfers_pending');
    expect(out.transfersMissing).toHaveLength(2);
    const ids = db.run(RUN).transfer_transaction_ids;
    expect(ids).toHaveLength(2);
    // One transfer recorded by hand meanwhile: resume must skip it.
    db.t.transfers.push({ id: 'manual', status: 'pending_in', in_transaction_id: ids[0], out_transaction_id: null });
    const res = await resumeTransfers({ supabase: db.client(), userId: U, runId: RUN, reportSha256: SHA, planFingerprint: fp });
    expect(res.status).toBe('complete');
    expect(transferMock.calls.at(-1)).toEqual([ids[1]]);
    expect(db.rpcCalls).toHaveLength(1);
    expect(db.t.transactions).toHaveLength(3);
    expect(db.t.transfers).toHaveLength(2);
  });

  it('a repeated confirm of a transfers_pending run resumes it', async () => {
    const rows = [tinRow('T1', '2026-03-10')];
    const fp = (await preview(rows)).fingerprint;
    transferMock.failNext = 1;
    expect((await confirmIngest(confirmArgs(rows, fp))).status).toBe('transfers_pending');
    expect((await confirmIngest(confirmArgs(rows, fp))).status).toBe('complete');
    expect(db.rpcCalls).toHaveLength(1);
  });

  it.each([
    ['another owner', { userId: U2 }],
    ['another report', { reportSha256: 'b'.repeat(64) }],
    ['another plan', { planFingerprint: 'other' }],
  ])('resume is refused for %s', async (_l, over) => {
    const rows = [tinRow('T1', '2026-03-10')];
    const fp = (await preview(rows)).fingerprint;
    transferMock.failNext = 1;
    await confirmIngest(confirmArgs(rows, fp));
    const calls = transferMock.calls.length;
    const res = await resumeTransfers({ supabase: db.client(), userId: U, runId: RUN, reportSha256: SHA, planFingerprint: fp, ...over });
    expect(res).toMatchObject({ status: 'refused', code: 'run_mismatch' });
    expect(transferMock.calls.length).toBe(calls);
    expect(db.run(RUN).status).toBe('transfers_pending');
  });

  it('a transfer row deleted before its record was created: run held for review, never completed, no position, no re-import', async () => {
    const rows = [tinRow('T1', '2026-03-10'), tinRow('T2', '2026-03-11')];
    const fp = (await preview(rows)).fingerprint;
    transferMock.failNext = 1;
    expect((await confirmIngest(confirmArgs(rows, fp))).status).toBe('transfers_pending');
    const [gone, kept] = db.run(RUN).transfer_transaction_ids;
    db.t.transactions = db.t.transactions.filter((t) => t.id !== gone);

    const res = await resumeTransfers({ supabase: db.client(), userId: U, runId: RUN, reportSha256: SHA, planFingerprint: fp });
    expect(res).toMatchObject({ status: 'held', code: 'transfer_row_deleted', transfersDeleted: [gone] });
    expect(db.t.transfers.map((t) => t.in_transaction_id)).toEqual([kept]); // the surviving row still got its record
    expect(db.run(RUN).finished_at).toBeNull();
    expect(await importPositions(db.client(), U, [P1])).toEqual({ [P1]: null });

    // Retrying the same run, by confirm or resume: stays held, nothing committed again.
    expect((await confirmIngest(confirmArgs(rows, fp))).status).toBe('held');
    expect((await resumeTransfers({ supabase: db.client(), userId: U, runId: RUN, reportSha256: SHA, planFingerprint: fp })).status).toBe('held');
    // A new run of the same report (its plan would re-create the deleted row) is refused while the hold stands.
    const again = await preview(rows);
    expect(again.newRows.map((r) => r.source_key)).toEqual(['id:IBKR:T1']);
    const out = await confirmIngest(confirmArgs(rows, again.fingerprint, { runId: RUN2 }));
    expect(out).toMatchObject({ status: 'failed', code: 'portfolio_held' });
    expect(db.rpcCalls).toHaveLength(1);
    expect(db.t.transactions.some((t) => t.id === gone || (t.source_key === 'id:IBKR:T1' && t.id !== gone))).toBe(false);
    expect(await importPositions(db.client(), U, [P1])).toEqual({ [P1]: null });
  });

  it('a held run of another portfolio does not block this one', async () => {
    db.t.import_runs.push({ id: 'held-p2', user_id: U, broker: 'IBKR', origin: 'manual', portfolio_ids: [P2], status: 'held',
      counts: {}, transfer_transaction_ids: [], created_at: new Date(db.nowMs).toISOString() });
    const rows = report();
    expect((await confirmIngest(confirmArgs(rows, (await preview(rows)).fingerprint))).status).toBe('complete');
  });

  it('cash-ticker TIN/TOT rows need no transfer record', async () => {
    const rows = [{ ...tinRow('T1', '2026-03-10'), asset_id: CASH }];
    const fp = (await preview(rows)).fingerprint;
    const out = await confirmIngest(confirmArgs(rows, fp));
    expect(out.status).toBe('complete');
    expect(transferMock.calls).toHaveLength(0);
  });
});

describe('successful import position', () => {
  const run = (id: string, status: string, completeThrough: string, over: Row = {}) => ({
    id, user_id: U, broker: 'IBKR', origin: 'manual', portfolio_ids: [P1], status, counts: {}, transfer_transaction_ids: [],
    coverage_from: '2026-01-01', coverage_to: completeThrough, complete_through: completeThrough, coverage_source: 'user_stated',
    plan_fingerprint: 'fp', created_at: '2026-04-01T00:00:00Z', ...over });

  it('only complete and nothing_new runs with a valid covered period count', async () => {
    db.t.import_runs.push(
      run('r1', 'complete', '2026-03-01'),
      run('r2', 'nothing_new', '2026-03-05'),
      run('r3', 'failed', '2026-03-20'),
      run('r4', 'transfers_pending', '2026-03-21'),
      run('r5', 'committed', '2026-03-22'),
      run('r6', 'started', '2026-03-23'),
      run('r7', 'held', '2026-03-24'),
      run('r8', 'complete', '2026-03-25', { coverage_source: null }),
      run('r9', 'complete', '2026-03-26', { coverage_from: '2026-03-27' }),
      run('r10', 'complete', '2026-03-27', { user_id: U2 }),
      run('r11', 'complete', '2026-03-28', { portfolio_ids: [P2] }));
    const pos = await importPositions(db.client(), U, [P1, P2]);
    expect(pos).toEqual({ [P1]: '2026-03-05', [P2]: '2026-03-28' });
  });

  it('a failed run does not move the position the planner sees', async () => {
    const rows = report();
    const fp = (await preview(rows)).fingerprint;
    db.rpc = async () => ({ data: null, error: { code: '40001', message: 'stale' } });
    await confirmIngest(confirmArgs(rows, fp));
    const ctx = await loadPlanContext(db.client(), U, [P1]);
    expect(ctx.portfolios[0].lastCompleteThrough).toBeNull();
  });

  it('a completed run moves it to its complete-through date', async () => {
    const rows = report();
    await confirmIngest(confirmArgs(rows, (await preview(rows)).fingerprint));
    expect(await importPositions(db.client(), U, [P1])).toEqual({ [P1]: '2026-03-31' });
  });

  it('hasValidCoverage mirrors the database rule', () => {
    const ok = { coverage_from: '2026-03-01', coverage_to: '2026-03-31', complete_through: '2026-03-31', coverage_source: 'file_name', plan_fingerprint: 'f' };
    expect(hasValidCoverage(ok)).toBe(true);
    expect(hasValidCoverage({ ...ok, complete_through: '2026-02-28' })).toBe(true);
    expect(hasValidCoverage({ ...ok, complete_through: '2026-02-27' })).toBe(false);
    expect(hasValidCoverage({ ...ok, complete_through: '2026-04-01' })).toBe(false);
    expect(hasValidCoverage({ ...ok, coverage_to: null })).toBe(false);
    expect(hasValidCoverage({ ...ok, plan_fingerprint: null })).toBe(false);
  });
});

describe('helpers', () => {
  it('toPlainDate accepts only UTC midnight timestamps', () => {
    expect(toPlainDate('2026-03-10T00:00:00+00:00')).toBe('2026-03-10');
    expect(toPlainDate('2026-03-10 00:00:00+00')).toBe('2026-03-10');
    expect(toPlainDate('2026-03-10')).toBe('2026-03-10');
    expect(toPlainDate('2026-03-10T01:00:00+00:00')).toBe('2026-03-10T01:00:00+00:00');
  });

  it('buildCommitRows keeps plan order and values, adding created_at 1 ms apart', () => {
    const rows = buildCommitRows([
      { index: 1, source_key: 'k1', notes: null, portfolio_id: P1, asset_id: CASH, type: 'DIV', date: '2026-03-10', quantity: 0, price: 0, fee: 0,
        cash_value: '1.50', cash_ccy: 'GBP', settle_value: 0, settle_ccy: 'GBP', cash_fx_to_portfolio: null, split_factor: null },
      { index: 0, source_key: 'k0', notes: 'n', portfolio_id: P1, asset_id: CASH, type: 'INT', date: '2026-03-09', quantity: 0, price: 0, fee: 0,
        cash_value: 2, cash_ccy: 'GBP', settle_value: 0, settle_ccy: 'GBP', cash_fx_to_portfolio: null, split_factor: null },
    ], Date.parse('2026-04-01T00:00:00.000Z'));
    expect(rows.map((r) => [r.source_key, r.created_at, r.cash_value])).toEqual([
      ['k1', '2026-04-01T00:00:00.000Z', '1.50'], ['k0', '2026-04-01T00:00:00.001Z', 2]]);
    expect(rows[0]).not.toHaveProperty('index');
  });

  it('expectedIdenticalCounts counts stored rows equal on the commit check columns, numbers by value', () => {
    const r = { index: 0, source_key: 'k', notes: null, portfolio_id: P1, asset_id: CASH, type: 'DIV', date: '2026-03-10', quantity: 0, price: 0, fee: 0,
      cash_value: '1.50', cash_ccy: 'GBP', settle_value: 0, settle_ccy: 'GBP', cash_fx_to_portfolio: null, split_factor: null };
    const ex = (over: Row) => ({ id: 'x', source_key: null, created_at: null, ...r, ...over });
    const portfolios = [{ portfolioId: P1, baseline: '2026-01-01', lastCompleteThrough: null, acknowledgedKeys: [],
      existing: [ex({ cash_value: 1.5 }), ex({ cash_value: 1.5, source_key: 'other', settle_value: 9 }), ex({ cash_value: 1.51 }), ex({ date: '2026-03-11', cash_value: 1.5 })] }];
    expect(expectedIdenticalCounts([r], portfolios as any)).toEqual([2]);
  });
});
