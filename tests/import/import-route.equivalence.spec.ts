// IMPORT ROUTE — end-to-end response/call EQUIVALENCE snapshots
//
// Purpose: prove that moving the body of POST /api/import-transactions into a
// shared import function (broker ingestion Phase 1, batch 1 — see
// docs/BROKER-INGESTION-DESIGN.md §11) changes NO observable behaviour.
//
// The snapshots in __snapshots__/import-route.equivalence.spec.ts.snap were
// recorded against the route BEFORE that refactor. They pin, for every
// scenario: the HTTP status, the full JSON body, every Supabase call in order
// (table, operation, arguments, inserted rows), every network-capable call,
// and every processImportedTransfers call. A refactor that keeps behaviour
// identical keeps every snapshot identical. Run in CI mode (`--ci`) so a
// missing or changed snapshot fails instead of being rewritten.
//
// Normalised values: a JavaScript stack trace (unhandled-error response),
// whose file paths legitimately change when code moves (its presence and line
// count are still pinned), and the ORDER of concurrent ticker lookups (the set
// of lookups is still pinned).
//
// Complements (does not replace) import-route.characterisation.spec.ts, which
// documents individual row-building rules. Synthetic data only; no network
// or database access of any kind.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { toCsv, type Row } from './importRouteHarness';
import { warningFingerprint } from '../../src/lib/csvDuplicateWarnings';

type Call = Record<string, unknown>;

const h = vi.hoisted(() => ({
  client: null as any,
  session: { user: { id: 'user-1' } } as any,
  networkCalls: [] as unknown[],
  yahoo: {} as Record<string, { shortName: string | null; currency: string | null }>,
  transferCalls: [] as unknown[],
  transferBehaviour: 'empty' as 'empty' | 'created' | 'throws',
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => h.client),
}));

vi.mock('@/lib/supabase-server', () => ({
  getSupabaseServerClient: vi.fn(async () => ({
    auth: { getSession: async () => ({ data: { session: h.session } }) },
  })),
}));

vi.mock('@/lib/transferImportIntegration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/transferImportIntegration')>();
  return {
    ...actual,
    processImportedTransfers: vi.fn(async (_client: unknown, insertedRows: unknown, tickers: unknown, userId: unknown) => {
      h.transferCalls.push({ insertedRows, tickers, userId });
      if (h.transferBehaviour === 'throws') throw new Error('transfer persistence failed');
      if (h.transferBehaviour === 'created') {
        return {
          created: [{ transferId: 't-1' }, { transferId: 't-2' }],
          suggestions: { 't-1': [{ candidate: 'x' }] },
          errors: [{ transactionId: 'inserted-9', error: 'parcel capture failed' }],
        };
      }
      return { created: [], suggestions: {}, errors: [] };
    }),
  };
});

// The route loads yahoo-finance2 through a dynamic import(), up to 20 at once.
// In this Vitest version, a plain factory mock is NOT reliably applied to
// concurrent dynamic imports (most received the real library and reached the
// network). Patching quoteSummary on the library's own shared instance makes
// every import, mocked or not, use the stub. Verified: 300 concurrent loads.
vi.mock('yahoo-finance2', async (importOriginal) => {
  const actual: any = await importOriginal();
  actual.default.quoteSummary = vi.fn(async (ticker: string) => {
    h.networkCalls.push(['yahoo.quoteSummary', ticker]);
    const hit = h.yahoo[ticker];
    if (!hit) throw new Error('not found');
    return { price: hit };
  });
  return actual;
});

vi.mock('@/lib/logo', () => ({
  fetchCompanyWeburlFromFinnhub: vi.fn(async (ticker: string) => {
    h.networkCalls.push(['logo.fetchCompanyWeburlFromFinnhub', ticker]);
    return null;
  }),
}));

vi.mock('@/lib/newAssetDomainEnrichment', () => ({
  enrichNewAssetDomain: vi.fn(async (_client: unknown, assetId: string, ticker: string) => {
    h.networkCalls.push(['enrichNewAssetDomain', assetId, ticker]);
  }),
}));

import { POST } from '../../src/app/api/import-transactions/route';

// ---------------------------------------------------------------------------
// In-memory Supabase fake covering every query shape the route uses
// ---------------------------------------------------------------------------

type FakeOptions = {
  portfoliosError?: boolean;
  insertError?: boolean;
  insertThrows?: boolean;
  fxThrows?: boolean;
};

function createFake(tables: { portfolios: Row[]; assets: Row[]; asset_aliases: Row[]; fx_rates: Row[] }, opts: FakeOptions = {}) {
  const calls: Call[] = [];
  const assets = tables.assets.map((r) => ({ ...r }));
  let nextAssetId = 1;
  const copy = (rows: Row[]) => rows.map((r) => ({ ...r }));

  const thenable = (getResult: () => { data: any; error: any }) => ({
    then(onFulfilled?: (v: any) => any, onRejected?: (e: unknown) => any) {
      return Promise.resolve(getResult()).then(onFulfilled, onRejected);
    },
  });

  const client = {
    // Batch 5: the confirm writes through ingest_commit. insertError/insertThrows
    // apply to it exactly as they applied to the former transactions.insert.
    rpc(fn: string, args: Row) {
      calls.push({ table: 'rpc', op: fn, args: JSON.parse(JSON.stringify(args)) });
      if (opts.insertThrows) throw new Error('connection reset');
      if (opts.insertError) {
        return Promise.resolve({ data: null, error: { message: 'violates check constraint "x"' } });
      }
      const rows = args.p_rows as Row[];
      return Promise.resolve({
        data: rows.map((r, i) => ({ id: `inserted-${i}`, portfolio_id: r.portfolio_id, asset_id: r.asset_id, type: r.type, quantity: r.quantity, date: r.date, notes: r.notes })),
        error: null,
      });
    },
    from(table: string) {
      if (table === 'transactions') {
        return {
          // Batch 5 duplicate check: every existing transaction of the file's
          // portfolios, page by page (none in these scenarios).
          select(columns: string) {
            calls.push({ table, op: 'select', columns });
            const q: any = {
              in(column: string, values: unknown[]) { calls.push({ table, op: 'in', column, values: [...values] }); return q; },
              order(column: string) { calls.push({ table, op: 'order', column }); return q; },
              range(from: number, to: number) { calls.push({ table, op: 'range', from, to }); return Promise.resolve({ data: [], error: null }); },
            };
            return q;
          },
          insert(rows: Row[]) {
            calls.push({ table, op: 'insert', rows: copy(rows) });
            if (opts.insertThrows) throw new Error('connection reset');
            return {
              select(columns: string) {
                calls.push({ table, op: 'insert.select', columns });
                if (opts.insertError) {
                  return Promise.resolve({ data: null, error: { message: 'violates check constraint "x"' } });
                }
                return Promise.resolve({ data: rows.map((r, i) => ({ id: `inserted-${i}`, ...r })), error: null });
              },
            };
          },
        };
      }
      if (table === 'assets') {
        return {
          select(columns: string) {
            calls.push({ table, op: 'select', columns });
            return thenable(() => ({ data: copy(assets), error: null }));
          },
          insert(row: Row) {
            calls.push({ table, op: 'insert', row: { ...row } });
            return {
              select(columns: string) {
                calls.push({ table, op: 'insert.select', columns });
                return {
                  single() {
                    const id = `new-asset-${nextAssetId++}`;
                    assets.push({ id, resolved_ticker: null, status: null, ...row });
                    return Promise.resolve({ data: { id }, error: null });
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'portfolios' || table === 'asset_aliases' || table === 'fx_rates') {
        const rows = (tables as Record<string, Row[]>)[table];
        return {
          select(columns: string) {
            calls.push({ table, op: 'select', columns });
            if (table === 'fx_rates' && opts.fxThrows) throw new Error('fx cache unavailable');
            return {
              ...thenable(() => ({ data: copy(rows), error: null })),
              eq(column: string, value: unknown) {
                calls.push({ table, op: 'eq', column, value });
                if (table === 'portfolios' && opts.portfoliosError) {
                  return Promise.resolve({ data: null, error: { message: 'timeout' } });
                }
                return Promise.resolve({ data: copy(rows.filter((r) => r[column] === value)), error: null });
              },
              in(column: string, values: unknown[]) {
                calls.push({ table, op: 'in', column, values: [...values] });
                return Promise.resolve({ data: copy(rows.filter((r) => values.includes(r[column]))), error: null });
              },
            };
          },
        };
      }
      throw new Error(`equivalence fake: unexpected table "${table}"`);
    },
  };
  return { client, calls };
}

// ---------------------------------------------------------------------------
// Synthetic reference data
// ---------------------------------------------------------------------------

const PORTFOLIOS: Row[] = [
  { id: 'p-isa', name: 'Broker ISA (display)', import_name: 'BROKER ISA', base_currency: 'GBP', user_id: 'user-1' },
  { id: 'p-trd', name: 'BROKER TRD', import_name: null, base_currency: 'GBP', user_id: 'user-1' },
  { id: 'p-usd', name: 'USD ACCOUNT', import_name: null, base_currency: 'USD', user_id: 'user-1' },
  { id: 'p-other', name: 'OTHER USER PF', import_name: null, base_currency: 'GBP', user_id: 'user-2' },
];
const ASSETS: Row[] = [
  { id: 'a-vod', ticker: 'VOD.L', currency: 'GBP', status: 'active', resolved_ticker: null },
  { id: 'a-aapl', ticker: 'AAPL', currency: 'USD', status: 'active', resolved_ticker: null },
  { id: 'a-sap', ticker: 'SAP.DE', currency: 'EUR', status: 'active', resolved_ticker: null },
  { id: 'a-cake', ticker: 'CAKE', currency: 'USD', status: 'active', resolved_ticker: null },
  { id: 'a-cgbp', ticker: 'CASH.GBP', currency: 'GBP', status: 'active', resolved_ticker: null },
  { id: 'a-cusd', ticker: 'CASH.USD', currency: 'USD', status: 'active', resolved_ticker: null },
];
const ALIASES: Row[] = [{ alias: 'CAKE.US', asset_id: 'a-cake' }];
const FX: Row[] = [{ date: '2026-03-02', quotes: { GBPUSD: 1.25, GBPEUR: 1.16 } }];
const TABLES = { portfolios: PORTFOLIOS, assets: ASSETS, asset_aliases: ALIASES, fx_rates: FX };

const HEADER = ['portfolio', 'ticker', 'transaction_type', 'date_time', 'quantity', 'price', 'fee', 'fxrate', 'cash_value', 'notes'];

function request(stage: string | null, csv: string | null, extra: Record<string, string> = {}): Request {
  const fd = new FormData();
  if (csv !== null) fd.append('file', new File([csv], 'import.csv', { type: 'text/csv' }));
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  // Batch 5: a confirm carries its preview's warning fingerprint. These
  // scenarios have no existing transactions, so it is the no-warning one.
  if (stage === 'confirm' && csv !== null && !('warningFingerprint' in extra)) {
    fd.append('warningFingerprint', warningFingerprint(csv, []));
  }
  const url = stage ? `http://localhost/api/import-transactions?stage=${stage}` : 'http://localhost/api/import-transactions';
  return new Request(url, { method: 'POST', body: fd });
}

function normalise(body: any) {
  if (body && Array.isArray(body.stack)) {
    return { ...body, stack: `<${body.stack.length} stack lines>` };
  }
  return body;
}

async function run(req: Request, opts: FakeOptions = {}, tables = TABLES) {
  const fake = createFake(tables, opts);
  h.client = fake.client;
  const res = await POST(req as any);
  const body = normalise(await res.json());
  return {
    status: res.status,
    body,
    calls: fake.calls,
    // Lookups run concurrently (Promise.all), so their order is not stable;
    // the set of calls is what is pinned.
    networkCalls: h.networkCalls.map((c) => JSON.stringify(c)).sort(),
    transferCalls: [...h.transferCalls],
  };
}

const FIXED_NOW = Date.UTC(2026, 11, 16, 12, 0, 0);



beforeEach(() => {
  h.session = { user: { id: 'user-1' } };
  h.networkCalls = [];
  h.transferCalls = [];
  h.transferBehaviour = 'empty';
  h.yahoo = {};
  process.env.SUPABASE_URL = 'http://fake.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-key';
  vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
  // Any real network attempt is recorded (and pinned by the snapshots) and fails.
  vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
    h.networkCalls.push(['global.fetch', String(url)]);
    throw new Error('network blocked in tests');
  }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

// A representative mixed file: valid rows of every type plus every rejection
// and skip path the route reports.
const MIXED_ROWS = [
  ['BROKER ISA', 'VOD.L', 'BUY', '2026-03-02T09:00:00+00:00', '100', '0.75', '5', '', '', 'same-ccy buy'],
  ['broker isa ', 'vod', 'sell', '2026-03-02T10:00:00+00:00', '40', '0.80', '3', '', '', 'same-ccy sell, .L toggle'],
  ['BROKER ISA', 'AAPL', 'BUY', '2026-03-02T15:00:00+00:00', '2', '200', '1', '0.8', '', 'cross-ccy explicit fxrate'],
  ['BROKER ISA', 'AAPL', 'SELL', '2026-03-02T16:00:00+00:00', '1', '210', '1', '', '', 'cross-ccy cached fx'],
  ['BROKER ISA', 'SAP.DE', 'BUY', '2026-03-03T09:00:00+00:00', '1', '100', '0', '', '', 'blocked: no fx for date'],
  ['BROKER ISA', 'AAPL', 'BUY', '2026-03-03T09:00:00+00:00', '1', '100', '0', '', '81.5', 'explicit cash_value'],
  ['BROKER ISA', 'AAPL', 'DIV', '2026-03-04', '1', '3', '0', '', '2.4', 'dividend'],
  ['BROKER ISA', 'CAKE.US', 'OTR', '2026-03-04', '1', '-0.5', '0', '', '-0.4', 'alias ticker, signed OTR'],
  ['BROKER ISA', 'CASH.GBP', 'FXM', '2026-03-04', '1', '-1.23', '0', '', '-1.23', 'fx movement'],
  ['BROKER ISA', 'CASH.GBP', 'INT', '2026-03-05', '1', '4', '0', '', '', 'C15 blank cash skip'],
  ['BROKER ISA', 'CASH.GBP', 'DEP', '2026-03-05', '1', '1000', '0', '', '£1,000.00', 'deposit, currency symbol'],
  ['BROKER TRD', 'CASH.GBP', 'WITHDRAWAL', '2026-03-05', '1', '50', '0', '', '50', 'withdrawal alias'],
  ['BROKER TRD', 'VOD.L', 'TOT', '2026-03-06', '10', '0.7', '0', '', '', 'security transfer out'],
  ['BROKER TRD', 'VOD.L', 'transfer', '2026-03-06', '-5', '0.7', '0', '', '', 'generic transfer, negative'],
  ['BROKER TRD', 'CASH.GBP', 'TIN', '2026-03-06', '1', '25', '0', '', '25', 'cash transfer in'],
  ['BROKER TRD', 'VOD.L', 'SPL', '2026-03-07', '2', '0', '0', '', '', 'split'],
  ['USD ACCOUNT', 'AAPL', 'BUY', '2026-03-07T14:00:00+00:00', '1', '150', '0', '', '', 'usd portfolio'],
  ['BROKER ISA', 'GBP', 'DEP', '2026-03-07', '1', '1', '0', '', '1', 'GBP placeholder'],
  ['OTHER USER PF', 'VOD.L', 'BUY', '2026-03-07', '1', '1', '0', '', '', 'other user portfolio'],
  ['BROKER ISA (display)', 'VOD.L', 'BUY', '2026-03-07', '1', '1', '0', '', '', 'display name rejected (C18)'],
  ['BROKER ISA', 'AAPL', 'DIV', '2026-03-07', '1', '1', '0', '', '-1', 'C3 negative DIV'],
  ['BROKER ISA', 'AAPL', 'FEE', '2026-03-07', '1', '1', '0', '', '-1', 'C4 fee on security'],
  ['BROKER ISA', 'VOD.L', 'JUNK', '2026-03-07', '1', '1', '0', '', '', 'invalid type'],
  ['BROKER ISA', 'VOD.L', 'BUY', 'not-a-date', '1', '1', '0', '', '', 'invalid date'],
  ['BROKER ISA', 'VOD.L', 'BUY', '2026-07-01T23:30:00+00:00', '1', '1', '0', '', '', 'UTC late evening in BST'],
];

describe('import route equivalence — request guards', () => {
  it('401 without a session', async () => {
    h.session = null;
    expect(await run(request('preview', toCsv(HEADER, MIXED_ROWS)))).toMatchSnapshot();
  });

  it('500 when server env is missing', async () => {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect(await run(request('preview', toCsv(HEADER, MIXED_ROWS)))).toMatchSnapshot();
  });

  it('400 when no file is uploaded', async () => {
    expect(await run(request('preview', null))).toMatchSnapshot();
  });

  it('400 when the CSV cannot be parsed', async () => {
    expect(await run(request('preview', 'portfolio,ticker\n"unterminated,VOD.L\n'))).toMatchSnapshot();
  });

  it('500 when reference data fails to load', async () => {
    expect(await run(request('preview', toCsv(HEADER, MIXED_ROWS)), { portfoliosError: true })).toMatchSnapshot();
  });

  it('defaults to preview when no stage is given', async () => {
    expect(await run(request(null, toCsv(HEADER, MIXED_ROWS.slice(0, 3))))).toMatchSnapshot();
  });
});

describe('import route equivalence — preview stage', () => {
  it('mixed file with new tickers (found, not found)', async () => {
    h.yahoo = { NEWCO: { shortName: 'New Co', currency: 'USD' }, 'UKCO.L': { shortName: 'UK Co', currency: 'GBp' } };
    const rows = [
      ...MIXED_ROWS,
      ['BROKER ISA', 'NEWCO', 'BUY', '2026-03-08', '1', '10', '0', '', '', 'new, yahoo finds'],
      ['BROKER ISA', 'UKCO', 'BUY', '2026-03-08', '1', '10', '0', '', '', 'new, found via .L'],
      ['BROKER ISA', 'MYSTERY', 'BUY', '2026-03-08', '1', '10', '0', '', '', 'new, not found'],
    ];
    expect(await run(request('preview', toCsv(HEADER, rows)))).toMatchSnapshot();
  });

  it('more than 20 new tickers are reported as omitted', async () => {
    const rows = Array.from({ length: 22 }, (_, i) => ['BROKER ISA', `ZZ${i}`, 'BUY', '2026-03-08', '1', '1', '0', '', '', '']);
    expect(await run(request('preview', toCsv(HEADER, rows)))).toMatchSnapshot();
  });

  it('alternative headers (symbol, type, date) and header case/spacing', async () => {
    const csv = toCsv(
      [' Portfolio ', 'SYMBOL', 'Type', 'Date', 'Quantity', 'Price', 'Fee', 'FXRate', 'Cash_Value', 'Notes'],
      [['BROKER ISA', 'VOD.L', 'buy', '2026-03-02', '1', '1', '', '', '', 'alt headers']]
    );
    expect(await run(request('preview', csv))).toMatchSnapshot();
  });
});

describe('import route equivalence — confirm stage', () => {
  it('imports a mixed file (all row kinds, rejections, skips)', async () => {
    expect(await run(request('confirm', toCsv(HEADER, MIXED_ROWS), { confirmedTickers: '[]' }))).toMatchSnapshot();
  });

  it('reports created transfers, suggestions and transfer errors', async () => {
    h.transferBehaviour = 'created';
    expect(await run(request('confirm', toCsv(HEADER, MIXED_ROWS), { confirmedTickers: '[]' }))).toMatchSnapshot();
  });

  it('reports a transfer-persistence exception without failing the import', async () => {
    h.transferBehaviour = 'throws';
    expect(await run(request('confirm', toCsv(HEADER, MIXED_ROWS), { confirmedTickers: '[]' }))).toMatchSnapshot();
  });

  it('C17: refuses the whole import on an invalid split ratio', async () => {
    const rows = [...MIXED_ROWS, ['BROKER TRD', 'VOD.L', 'SPL', '2026-03-09', '0', '0', '0', '', '', 'bad split']];
    expect(await run(request('confirm', toCsv(HEADER, rows), { confirmedTickers: '[]' }))).toMatchSnapshot();
  });

  it('400 on invalid manualTickerMetadata JSON', async () => {
    expect(
      await run(request('confirm', toCsv(HEADER, MIXED_ROWS.slice(0, 3)), { confirmedTickers: '[]', manualTickerMetadata: '{not json' }))
    ).toMatchSnapshot();
  });

  it('400 when a confirmed new ticker has no currency', async () => {
    const rows = [['BROKER ISA', 'MYSTERY', 'BUY', '2026-03-08', '1', '10', '0', '', '', 'new']];
    expect(await run(request('confirm', toCsv(HEADER, rows), { confirmedTickers: '["MYSTERY"]' }))).toMatchSnapshot();
  });

  it('creates confirmed new assets (auto and manual currency) and imports', async () => {
    h.yahoo = { NEWCO: { shortName: 'New Co', currency: 'USD' } };
    const rows = [
      ['BROKER ISA', 'NEWCO', 'BUY', '2026-03-02', '1', '10', '0', '0.8', '', 'auto meta'],
      ['BROKER ISA', 'MYSTERY', 'BUY', '2026-03-02', '1', '10', '0', '', '9', 'manual meta'],
      ['BROKER ISA', 'VOD.L', 'BUY', '2026-03-02', '1', '1', '0', '', '', 'existing'],
    ];
    expect(
      await run(
        request('confirm', toCsv(HEADER, rows), {
          confirmedTickers: '["newco","MYSTERY","VOD.L","GBP"]',
          manualTickerMetadata: JSON.stringify({ MYSTERY: { currency: 'GBP', name: 'Mystery plc' } }),
        })
      )
    ).toMatchSnapshot();
  });

  it('aborts when a row references an unconfirmed new ticker', async () => {
    const rows = [
      ['BROKER ISA', 'VOD.L', 'BUY', '2026-03-02', '1', '1', '0', '', '', 'existing'],
      ['BROKER ISA', 'UNCONFIRMED', 'BUY', '2026-03-02', '1', '1', '0', '', '', 'not confirmed'],
    ];
    expect(await run(request('confirm', toCsv(HEADER, rows), { confirmedTickers: '[]' }))).toMatchSnapshot();
  });

  it('400 when no row is left to insert', async () => {
    const rows = [['BROKER ISA', 'CASH.GBP', 'INT', '2026-03-05', '1', '4', '0', '', '', 'blank cash']];
    expect(await run(request('confirm', toCsv(HEADER, rows), { confirmedTickers: '[]' }))).toMatchSnapshot();
  });

  it('500 when the insert returns an error', async () => {
    expect(
      await run(request('confirm', toCsv(HEADER, MIXED_ROWS), { confirmedTickers: '[]' }), { insertError: true })
    ).toMatchSnapshot();
  });

  it('500 when the insert throws', async () => {
    expect(
      await run(request('confirm', toCsv(HEADER, MIXED_ROWS), { confirmedTickers: '[]' }), { insertThrows: true })
    ).toMatchSnapshot();
  });

  it('500 on an unexpected error (unhandled path)', async () => {
    expect(
      await run(request('confirm', toCsv(HEADER, MIXED_ROWS), { confirmedTickers: '[]' }), { fxThrows: true })
    ).toMatchSnapshot();
  });
});
