// CSV import duplicate warnings, acknowledgement and confirm through
// ingest_commit — batch 5 route tests (synthetic data, in-memory fake; no
// database or network). docs/BROKER-INGESTION-DESIGN.md §9, §15.
// The real ingest_commit, its lock and its re-checks are exercised on local
// DEV by tests/db/broker-ingestion-csv.check.ts.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createImportFake, confirmRequest, toCsv, type Row } from './importRouteHarness';

const h = vi.hoisted(() => ({ client: null as any, transferInputs: [] as any[][] }));

vi.mock('@supabase/supabase-js', () => ({ createClient: vi.fn(() => h.client) }));
vi.mock('@/lib/supabase-server', () => ({
  getSupabaseServerClient: vi.fn(async () => ({
    auth: { getSession: async () => ({ data: { session: { user: { id: 'user-1' } } } }) },
  })),
}));
vi.mock('@/lib/transferImportIntegration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/transferImportIntegration')>();
  return {
    ...actual,
    processImportedTransfers: vi.fn(async (_c: unknown, rows: any[]) => {
      h.transferInputs.push(rows);
      return { created: [], suggestions: {}, errors: [] };
    }),
  };
});
vi.mock('yahoo-finance2', () => ({ default: { quoteSummary: vi.fn(() => { throw new Error('network blocked in tests'); }) } }));
vi.mock('@/lib/logo', () => ({ fetchCompanyWeburlFromFinnhub: vi.fn(async () => null) }));
vi.mock('@/lib/newAssetDomainEnrichment', () => ({ enrichNewAssetDomain: vi.fn(async () => {}) }));

import { POST } from '../../src/app/api/import-transactions/route';

const PORTFOLIOS: Row[] = [
  { id: 'p-gbp', name: 'ISA Account', base_currency: 'GBP', user_id: 'user-1', ingest_baseline: null },
  { id: 'p-native', name: 'Native Account', base_currency: 'GBP', user_id: 'user-1', ingest_baseline: '2026-03-01T00:00:00+00:00' },
  { id: 'p-other', name: 'Someone Else', base_currency: 'GBP', user_id: 'user-2', ingest_baseline: null },
];
const ASSETS: Row[] = [
  { id: 'a-vod', ticker: 'VOD.L', currency: 'GBP', status: 'active', resolved_ticker: null },
  { id: 'a-cash', ticker: 'CASH.GBP', currency: 'GBP', status: 'active', resolved_ticker: null },
];
const COLUMNS = ['portfolio', 'ticker', 'transaction_type', 'date_time', 'quantity', 'price', 'fee', 'fxrate', 'cash_value', 'notes'];
type CsvRow = Partial<Record<string, string | number>>;
const csvOf = (rows: CsvRow[]) => toCsv(COLUMNS, rows.map((r) => COLUMNS.map((c) => r[c] ?? '')));
const buy = (over: CsvRow = {}): CsvRow => ({ portfolio: 'ISA Account', ticker: 'VOD.L', transaction_type: 'BUY', date_time: '2026-03-02', quantity: 10, price: 1.5, fee: 1, cash_value: 16, notes: 'VOD | Buy : TID-123', ...over });

/** A stored transaction exactly as the BUY above is stored. */
const storedBuy = (over: Row = {}): Row => ({
  id: 'existing-1', portfolio_id: 'p-gbp', asset_id: 'a-vod', type: 'BUY', date: '2026-03-02T00:00:00+00:00',
  quantity: 10, price: 1.5, fee: 1, cash_value: 16, notes: 'VOD | Buy : TID-123', created_at: '2026-01-01T00:00:00+00:00', ...over,
});

type FakeOpts = { rpcError?: { code: string; message: string }; rpcReturnLimit?: number; transactions?: Row[] };

/**
 * The harness fake, plus: asset creation (for new tickers), an rpc that
 * persists the rows it receives into the fake transactions table (so a
 * read-back sees them), an optional database refusal, and an optional cap on
 * the rows it returns (the API's 1000-row limit).
 */
function makeFake(opts: FakeOpts = {}) {
  const transactions = opts.transactions ?? [];
  const fake = createImportFake({ portfolios: PORTFOLIOS, assets: ASSETS, asset_aliases: [], fx_rates: [], transactions });
  const assets = ASSETS.map((a) => ({ ...a }));
  const assetInserts: Row[] = [];
  const baseFrom = fake.client.from.bind(fake.client);
  const baseRpc = fake.client.rpc.bind(fake.client);
  (fake.client as any).from = (table: string) => {
    if (table !== 'assets') return baseFrom(table);
    return {
      select: () => ({ then: (f: any, r: any) => Promise.resolve({ data: assets.map((a) => ({ ...a })), error: null }).then(f, r) }),
      insert: (row: Row) => {
        assetInserts.push(row);
        return { select: () => ({ single: () => { const id = `new-${row.ticker}`; assets.push({ id, status: null, resolved_ticker: null, ...row }); return Promise.resolve({ data: { id }, error: null }); } }) };
      },
    };
  };
  (fake.client as any).rpc = async (fn: string, args: Row) => {
    if (opts.rpcError) {
      fake.calls.push({ table: 'rpc', op: 'ingest_commit', args } as any);
      return { data: null, error: opts.rpcError };
    }
    const res: any = await baseRpc(fn, args);
    res.data = res.data.map((r: Row, i: number) => ({ ...r, id: `inserted-${i}` }));
    (args.p_rows as Row[]).forEach((r, i) => transactions.push({ ...r, id: `inserted-${i}` }));
    if (opts.rpcReturnLimit !== undefined) res.data = res.data.slice(0, opts.rpcReturnLimit);
    return res;
  };
  h.client = fake.client;
  return { ...fake, assetInserts, transactions };
}

function previewRequest(csv: string): Request {
  const fd = new FormData();
  fd.append('file', new File([csv], 'import.csv', { type: 'text/csv' }));
  return new Request('http://localhost/api/import-transactions?stage=preview', { method: 'POST', body: fd });
}
async function preview(csv: string, opts: FakeOpts = {}) {
  const fake = makeFake(opts);
  const res = await POST(previewRequest(csv) as any);
  return { status: res.status, body: await res.json(), fake };
}
async function confirm(csv: string, fingerprint: string | null, opts: FakeOpts & { acknowledge?: boolean; confirmedTickers?: string[]; manual?: Row } = {}) {
  const fake = makeFake(opts);
  const req = confirmRequest(csv, { warningFingerprint: fingerprint, acknowledgeWarnings: opts.acknowledge, confirmedTickers: opts.confirmedTickers });
  if (opts.manual) {
    const fd = await req.formData();
    fd.append('manualTickerMetadata', JSON.stringify(opts.manual));
    const res = await POST(new Request(req.url, { method: 'POST', body: fd }) as any);
    return { status: res.status, body: await res.json(), fake };
  }
  const res = await POST(req as any);
  return { status: res.status, body: await res.json(), fake };
}
const rpcCalls = (fake: ReturnType<typeof makeFake>) => fake.calls.filter((c: any) => c.table === 'rpc');

beforeEach(() => {
  h.transferInputs = [];
  process.env.SUPABASE_URL = 'http://fake.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-key';
  vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 16, 12, 0, 0));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

describe('preview warnings', () => {
  it('a clean file has no warnings but still a fingerprint', async () => {
    const { status, body } = await preview(csvOf([buy()]));
    expect(status).toBe(200);
    expect(body.warnings).toEqual([]);
    expect(body.warningInfo).toEqual([]);
    expect(body.warningFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('shows identical-row and broker-ID warnings with plain-English messages', async () => {
    const { body } = await preview(csvOf([buy()]), { transactions: [storedBuy()] });
    expect(body.warnings.map((w: any) => [w.row, w.kind, w.portfolio])).toEqual([[2, 'broker_id', 'ISA Account'], [2, 'identical', 'ISA Account']]);
    expect(body.warnings[0].message).toContain('TID-123');
    expect(body.warnings[1].message).toContain('Identical to 1 existing transaction');
  });

  it('TID-1234 and a different type do not warn; a notes-only difference still does', async () => {
    const { body } = await preview(csvOf([
      buy({ notes: 'TID-1234', fee: 2 }),
      buy({ transaction_type: 'SELL', notes: 'TID-123' }),
      buy({ notes: 'completely different notes' }),
    ]), { transactions: [storedBuy()] });
    expect(body.warnings.map((w: any) => [w.row, w.kind])).toEqual([[4, 'identical']]);
  });

  it('reads only the file\'s own portfolios: another user\'s identical rows are never consulted', async () => {
    const { body, fake } = await preview(csvOf([buy()]), { transactions: [storedBuy({ portfolio_id: 'p-other' })] });
    expect(body.warnings).toEqual([]);
    const ins = fake.calls.filter((c: any) => c.table === 'transactions' && c.op === 'in');
    expect(ins).toEqual([{ table: 'transactions', op: 'in', column: 'portfolio_id', values: ['p-gbp'] }]);
  });

  it('identical rows within the file are information only', async () => {
    const { body } = await preview(csvOf([buy({ notes: '' }), buy({ notes: '' })]));
    expect(body.warnings).toEqual([]);
    expect(body.warningInfo).toEqual([{ kind: 'identical_in_file', rows: [2, 3] }]);
  });

  it('warns on rows after a natively managed portfolio\'s baseline', async () => {
    const { body } = await preview(csvOf([
      buy({ portfolio: 'Native Account', date_time: '2026-03-01', notes: '' }),
      buy({ portfolio: 'Native Account', date_time: '2026-03-02', notes: '' }),
    ]));
    expect(body.warnings).toEqual([expect.objectContaining({ row: 3, kind: 'after_baseline', baseline: '2026-03-01' })]);
  });

  it('fails closed when existing transactions cannot be read', async () => {
    const fake = makeFake();
    const baseFrom = (fake.client as any).from;
    (fake.client as any).from = (t: string) => t === 'transactions'
      ? { select: () => { const q: any = { in: () => q, order: () => q, range: async () => ({ data: null, error: { message: 'timeout' } }) }; return q; } }
      : baseFrom(t);
    const res = await POST(previewRequest(csvOf([buy()])) as any);
    expect(res.status).toBe(500);
    expect((await res.json()).message).toContain('Failed to check this file for duplicates');
  });
});

describe('confirm: acknowledgement and stale previews', () => {
  it('refuses a confirm without a preview fingerprint; nothing written', async () => {
    const { status, body, fake } = await confirm(csvOf([buy()]), null);
    expect(status).toBe(400);
    expect(body.code).toBe('preview_required');
    expect(rpcCalls(fake)).toEqual([]);
  });

  it('refuses unacknowledged warnings (400), nothing written; imports once acknowledged', async () => {
    const csv = csvOf([buy()]);
    const p = await preview(csv, { transactions: [storedBuy()] });
    const refused = await confirm(csv, p.body.warningFingerprint, { transactions: [storedBuy()] });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('warnings_not_acknowledged');
    expect(rpcCalls(refused.fake)).toEqual([]);

    const ok = await confirm(csv, p.body.warningFingerprint, { transactions: [storedBuy()], acknowledge: true });
    expect(ok.status).toBe(200);
    expect(ok.fake.transactionInserts).toHaveLength(1);
    expect(ok.fake.transactionInserts[0]).toHaveLength(1); // the acknowledged duplicate is imported
    const args = (rpcCalls(ok.fake)[0] as any).args;
    expect(args.p_user_id).toBe('user-1');
    expect(args.p_expected_identical).toEqual([1]);
    expect(args.p_expected_id_matches).toEqual([{ portfolio_id: 'p-gbp', type: 'BUY', token: 'TID-123', count: 1 }]);
  });

  it('a stale confirm is refused even when the preview had no warnings; no asset created', async () => {
    const csv = csvOf([buy(), buy({ ticker: 'NEWCO', notes: 'new' })]);
    const p = await preview(csv);
    expect(p.body.warnings).toEqual([]);
    // An identical transaction is recorded after the preview.
    const r = await confirm(csv, p.body.warningFingerprint, {
      transactions: [storedBuy()], acknowledge: true, confirmedTickers: ['NEWCO'], manual: { NEWCO: { currency: 'GBP', name: 'New Co' } },
    });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('stale_preview');
    expect(r.body.message).toMatch(/^Nothing was imported/);
    expect(r.body.warnings).toHaveLength(2);
    expect(rpcCalls(r.fake)).toEqual([]);
    expect(r.fake.assetInserts).toEqual([]);
  });

  it('a confirm for a different file than the one previewed is refused', async () => {
    const p = await preview(csvOf([buy()]));
    const r = await confirm(csvOf([buy({ quantity: 11 })]), p.body.warningFingerprint);
    expect(r.status).toBe(409);
    expect(rpcCalls(r.fake)).toEqual([]);
  });

  it('a removed warning also makes the preview stale', async () => {
    const csv = csvOf([buy()]);
    const p = await preview(csv, { transactions: [storedBuy()] });
    const r = await confirm(csv, p.body.warningFingerprint, { acknowledge: true });
    expect(r.status).toBe(409);
  });

  it('genuine identical transactions (twins) in one file both import', async () => {
    const csv = csvOf([buy({ notes: '' }), buy({ notes: '' })]);
    const p = await preview(csv);
    const r = await confirm(csv, p.body.warningFingerprint);
    expect(r.status).toBe(200);
    expect(r.fake.transactionInserts[0]).toHaveLength(2);
    expect(r.fake.transactionInserts[0][0].created_at).not.toBe(r.fake.transactionInserts[0][1].created_at);
  });
});

describe('confirm: the database refusal and other outcomes', () => {
  const STALE = { code: 'HH409', message: 'ingest_commit: stale_plan (broker ID check changed for 1 expectation(s))' };

  it('a refusal under the lock is reported as stale: no transactions imported, created assets named', async () => {
    const csv = csvOf([buy({ ticker: 'NEWCO' })]);
    const p = await preview(csv);
    const r = await confirm(csv, p.body.warningFingerprint, {
      rpcError: STALE, confirmedTickers: ['NEWCO'], manual: { NEWCO: { currency: 'GBP', name: 'New Co' } },
    });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('stale_preview');
    expect(r.body.message).toMatch(/^No transactions were imported/);
    expect(r.body.message).toContain('The new asset confirmed in this attempt (NEWCO) was created before this check and remains.');
    expect(r.fake.assetInserts).toHaveLength(1);
    expect(h.transferInputs).toEqual([]);
  });

  it('a refusal with no new assets says nothing about assets', async () => {
    const csv = csvOf([buy()]);
    const p = await preview(csv);
    const r = await confirm(csv, p.body.warningFingerprint, { rpcError: STALE });
    expect(r.status).toBe(409);
    expect(r.body.message).not.toContain('asset');
  });

  it('a genuine serialization failure (40001) is not treated as a stale preview: existing "Insert failed" response', async () => {
    const csv = csvOf([buy()]);
    const p = await preview(csv);
    const r = await confirm(csv, p.body.warningFingerprint, { rpcError: { code: '40001', message: 'could not serialize access due to concurrent update' } });
    expect(r.status).toBe(500);
    expect(r.body.message).toBe('Insert failed');
  });

  it('any other database error keeps the existing "Insert failed" response', async () => {
    const csv = csvOf([buy()]);
    const p = await preview(csv);
    const r = await confirm(csv, p.body.warningFingerprint, { rpcError: { code: '23514', message: 'violates check constraint "x"' } });
    expect(r.status).toBe(500);
    expect(r.body.message).toBe('Insert failed');
  });

  it('security transfers are recorded from the rows ingest_commit returns', async () => {
    const csv = csvOf([buy({ notes: '' }), buy({ transaction_type: 'TOT', quantity: 5, notes: '' }), { portfolio: 'ISA Account', ticker: 'CASH.GBP', transaction_type: 'DEP', date_time: '2026-03-02', quantity: 1, price: 5, fee: 0, cash_value: 5 }]);
    const p = await preview(csv);
    const r = await confirm(csv, p.body.warningFingerprint);
    expect(r.status).toBe(200);
    expect(h.transferInputs).toHaveLength(1);
    expect(h.transferInputs[0].map((x: any) => [x.id, x.type])).toEqual([['inserted-0', 'BUY'], ['inserted-1', 'TOT'], ['inserted-2', 'DEP']]);
    expect(Object.keys(h.transferInputs[0][0]).sort()).toEqual(['asset_id', 'date', 'id', 'notes', 'portfolio_id', 'quantity', 'type']);
  });

  it('when the API returns fewer rows than were written, the committed rows are read back exactly for transfers', async () => {
    const csv = csvOf([buy({ notes: '' }), buy({ transaction_type: 'TOT', quantity: 5, notes: '' }), buy({ transaction_type: 'TIN', quantity: 2, notes: '' })]);
    const p = await preview(csv);
    const r = await confirm(csv, p.body.warningFingerprint, { rpcReturnLimit: 1 });
    expect(r.status).toBe(200);
    expect(h.transferInputs[0].map((x: any) => [x.id, x.type])).toEqual([['inserted-0', 'BUY'], ['inserted-1', 'TOT'], ['inserted-2', 'TIN']]);
    expect(Object.keys(h.transferInputs[0][0]).sort()).toEqual(['asset_id', 'date', 'id', 'notes', 'portfolio_id', 'quantity', 'type']);
  });

  it('a read-back that cannot identify every row is reported, never guessed; the transactions stay imported', async () => {
    const csv = csvOf([buy({ notes: '' }), buy({ transaction_type: 'TOT', quantity: 5, notes: '' })]);
    const p = await preview(csv);
    const fake = makeFake({ rpcReturnLimit: 1 });
    // After the commit, another stored row matches the TOT on every compared
    // field, including its exact created_at, so the TOT cannot be identified.
    const commitRpc = (fake.client as any).rpc;
    (fake.client as any).rpc = async (fn: string, args: Row) => {
      const res = await commitRpc(fn, args);
      fake.transactions.push({ ...fake.transactions[fake.transactions.length - 1], id: 'clash' });
      return res;
    };
    const res = await POST(confirmRequest(csv, { warningFingerprint: p.body.warningFingerprint }) as any);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.message).toMatch(/^Imported 2 transactions/);
    expect(body.transferResult.errors).toEqual([{ transactionId: 'unknown', error: expect.stringContaining('could not be read back for transfer recording') }]);
    expect(h.transferInputs).toEqual([]); // transfer recording not attempted on a guess
  });
});
