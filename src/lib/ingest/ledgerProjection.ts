// HoldingsHub figures for reconciliation: projected and binding (broker
// ingestion step 4, Step 2; docs/BROKER-INGESTION-DESIGN.md §17 steps 7 and 9).
//
// Broker-neutral (IBKR now, Trading 212 later). The figures always come from
// the UNCHANGED accounting engine (getPortfoliosWithHoldingsAndCash in
// src/lib/queries.ts), never from a second implementation:
//
//   - A snapshot of the configured portfolios' data is read through the
//     caller's (read-only) client.
//   - The engine is run on an in-memory client that serves the snapshot,
//     optionally with the planned rows added exactly as the commit would
//     write them (buildCommitRows): the PROJECTION, before anything is
//     written.
//   - Self-check (every attempt): the engine on the snapshot without added
//     rows must equal the engine on the live database exactly.
//   - After a commit, the BINDING figures are the engine on a fresh snapshot
//     (no added rows); they must equal the projection exactly.
//
// The engine rounds cash to the penny. The unrounded figure, needed to record
// sub-penny residuals and to itemise, is the exact decimal sum of the
// engine's own per-row cash rule (applyCashTxn, kept in lockstep with the
// engine and parity-tested in tests/financial/cash-parity.spec.ts), and must
// round to the engine's figure.

import type { SupabaseClient } from '@supabase/supabase-js';
import { getPortfoliosWithHoldingsAndCash } from '@/lib/queries';
import { applyCashTxn, newCashMap, type AssetMeta as SeriesAssetMeta, type Txn as SeriesTxn } from '@/lib/portfolio-series-cash';
import { buildCommitRows } from '@/lib/ingest/commit';
import type { NewRow } from '@/lib/ingest/plan';
import { decFromNumber, add, str, ZERO, type Dec } from '@/lib/ingest/decimal';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- database rows of several tables, read exactly as the engine reads them
type Row = Record<string, any>;

/** Exactly what the engine reads, for the configured portfolios. */
export type LedgerSnapshot = {
  portfolioIds: string[];
  portfolios: Row[];
  assets: Row[];
  transactions: Row[];
  transfers: Row[];
};

/** Per portfolio, as at the reconciliation date. */
export type PortfolioFigures = {
  /** The engine's cash balances (rounded to the penny by the engine). */
  engineCash: { currency: string; balance: number }[];
  /** Unrounded cash per currency: exact decimal sum of the engine's per-row rule. */
  exactCash: Record<string, string>;
  /** Holdings with a non-zero quantity, from the engine. */
  holdings: { ticker: string; assetId: string; currency: string; quantity: string }[];
};
export type LedgerFigures = Record<string, PortfolioFigures>;

const RESOLVED_TRANSFER_STATUSES = ['matched', 'external_in', 'external_out'];
const TRANSFER_COLUMNS = 'id, status, out_transaction_id, in_transaction_id, quantity, native_cost, native_ccy, base_cost, base_ccy';

export class LedgerError extends Error {
  constructor(public code: string, message: string) { super(message); this.name = 'LedgerError'; }
}

// ---------------------------------------------------------------- snapshot

/** Reads the configured portfolios' data through `sb` (pass a read-only client). Fails closed. */
export async function loadLedgerSnapshot(sb: SupabaseClient, portfolioIds: string[], pageSize = 1000): Promise<LedgerSnapshot> {
  const ids = [...new Set(portfolioIds)].sort();
  if (ids.length === 0) throw new LedgerError('no_portfolios', 'No portfolios to reconcile.');
  const p = await sb.from('portfolios').select('id, name, base_currency').in('id', ids);
  if (p.error || !p.data || p.data.length !== ids.length) throw new LedgerError('read_failed', 'The portfolios could not be read.');
  const a = await sb.from('assets').select('id, ticker, name, currency, logo_url, status');
  if (a.error || !a.data) throw new LedgerError('read_failed', 'The assets could not be read.');
  const t = await sb.from('transfers').select(TRANSFER_COLUMNS).in('status', RESOLVED_TRANSFER_STATUSES);
  if (t.error || !t.data) throw new LedgerError('read_failed', 'The transfers could not be read.');
  const transactions: Row[] = [];
  for (let from = 0; ; from += pageSize) {
    const r = await sb.from('transactions').select('*').in('portfolio_id', ids).order('id').range(from, from + pageSize - 1);
    if (r.error || !r.data) throw new LedgerError('read_failed', 'The transactions could not be read.');
    transactions.push(...r.data);
    if (r.data.length < pageSize) break;
  }
  return { portfolioIds: ids, portfolios: p.data, assets: a.data, transactions, transfers: t.data };
}

/**
 * The planned rows as the commit writes them (buildCommitRows: values,
 * order and created_at 1 ms apart from `nowMs`), with the date as the
 * database returns it and a synthetic id (used by the engine only as the
 * last tie-break, after date and created_at).
 */
export function projectedRows(newRows: NewRow[], nowMs: number): Row[] {
  return buildCommitRows(newRows, nowMs).map((r, i) => ({
    ...r, id: `projected-${String(i).padStart(6, '0')}`, date: `${r.date}T00:00:00+00:00`,
    created_at: r.created_at.replace('Z', '+00:00'),
  }));
}

// ---------------------------------------------------------------- in-memory client (read-only)

class MemoryQuery {
  private filters: ((r: Row) => boolean)[] = [];
  private orderBy: string | null = null;
  private rng: [number, number] | null = null;
  constructor(private rows: Row[]) {}
  select() { return this; }
  eq(c: string, v: unknown) { this.filters.push((r) => r[c] === v); return this; }
  in(c: string, vs: unknown[]) { this.filters.push((r) => vs.includes(r[c])); return this; }
  order(c: string) { this.orderBy = c; return this; }
  range(a: number, b: number) { this.rng = [a, b]; return this; }
  then(res: (v: { data: Row[]; error: null }) => unknown, rej?: (e: unknown) => unknown) {
    try {
      let out = this.rows.filter((r) => this.filters.every((f) => f(r))).map((r) => ({ ...r }));
      if (this.orderBy) { const k = this.orderBy; out.sort((x, y) => (String(x[k]) < String(y[k]) ? -1 : String(x[k]) > String(y[k]) ? 1 : 0)); }
      if (this.rng) out = out.slice(this.rng[0], this.rng[1] + 1);
      return Promise.resolve({ data: out, error: null }).then(res, rej);
    } catch (e) { return Promise.reject(e).then(res, rej); }
  }
}

/** A client that serves only the snapshot (plus `extra` transactions). Any write, function call or other table throws. */
export function snapshotClient(s: LedgerSnapshot, extra: Row[] = []): SupabaseClient {
  const tables: Record<string, Row[]> = {
    portfolios: s.portfolios, assets: s.assets, transfers: s.transfers, transactions: [...s.transactions, ...extra],
  };
  const deny = (what: string) => () => { throw new LedgerError('read_only', `In-memory ledger: ${what} is not allowed.`); };
  return {
    from: (table: string) => {
      if (!(table in tables)) throw new LedgerError('unexpected_table', `In-memory ledger: table ${table} is not part of the snapshot.`);
      const q = new MemoryQuery(tables[table]);
      return new Proxy(q, {
        get(t, prop, r) {
          if (typeof prop === 'string' && ['insert', 'update', 'upsert', 'delete'].includes(prop)) return deny(`${prop} on ${table}`);
          const v = Reflect.get(t, prop, r);
          if (v === undefined && typeof prop === 'string' && prop !== 'then') return deny(`${prop}() on ${table}`);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
    },
    rpc: deny('rpc'),
  } as unknown as SupabaseClient;
}

// ---------------------------------------------------------------- figures

type EngineOut = Awaited<ReturnType<typeof getPortfoliosWithHoldingsAndCash>>;

function engineFigures(out: EngineOut, portfolioIds: string[]): Record<string, Omit<PortfolioFigures, 'exactCash'>> {
  const res: Record<string, Omit<PortfolioFigures, 'exactCash'>> = {};
  for (const id of portfolioIds) {
    const p = out.find((x) => x.portfolio.id === id);
    if (!p) throw new LedgerError('portfolio_missing', 'The engine returned no figures for a configured portfolio.');
    res[id] = {
      engineCash: p.cash_balances.map((b) => ({ currency: b.currency, balance: b.balance })).sort((a, b) => (a.currency < b.currency ? -1 : 1)),
      holdings: p.holdings.filter((h) => h.total_shares !== 0)
        .map((h) => ({ ticker: h.ticker, assetId: h.asset_id, currency: String(h.currency), quantity: str(decFromNumber(h.total_shares)) }))
        .sort((a, b) => (a.ticker < b.ticker ? -1 : 1)),
    };
  }
  return res;
}

/** The engine's asOf filter (filterAsOf in queries.ts): undated or malformed rows are kept; otherwise date <= asOf. */
function onOrBefore(date: unknown, asOf: string): boolean {
  if (!date) return true;
  const d = new Date(String(date));
  if (Number.isNaN(d.getTime())) return true;
  return d.getTime() <= new Date(asOf).getTime();
}

/** Unrounded cash per currency: the engine's per-row rule (applyCashTxn), summed in exact decimals. */
export function exactCash(transactions: Row[], assets: Row[], portfolioId: string, asOf: string): Record<string, string> {
  const meta = new Map(assets.map((a) => [a.id, a]));
  const totals: Record<string, Dec> = {};
  for (const tx of transactions) {
    if (tx.portfolio_id !== portfolioId || !onOrBefore(tx.date, asOf)) continue;
    const a = meta.get(tx.asset_id);
    if (!a) throw new LedgerError('asset_missing', 'A transaction refers to an asset that is not in the snapshot.');
    const m: SeriesAssetMeta = { id: a.id, ticker: a.ticker, currency: a.currency ?? 'GBP', status: a.status, resolved_ticker: a.resolved_ticker ?? '', price_multiplier: 1 };
    const cash = newCashMap();
    applyCashTxn(cash, m, tx as SeriesTxn);
    for (const [ccy, v] of Object.entries(cash)) {
      if (v === 0) continue;
      totals[ccy] = add(totals[ccy] ?? ZERO, decFromNumber(v)); // throws on NaN (an unknown currency bucket)
    }
  }
  return Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, str(v)]));
}

/** The engine on the snapshot (plus `extra` rows), with the unrounded cash, as at `asOf`. */
export async function figuresFromSnapshot(s: LedgerSnapshot, asOf: string, extra: Row[] = []): Promise<LedgerFigures> {
  const out = await getPortfoliosWithHoldingsAndCash(snapshotClient(s, extra), { asOf });
  const eng = engineFigures(out, s.portfolioIds);
  const txs = [...s.transactions, ...extra];
  const res: LedgerFigures = {};
  for (const id of s.portfolioIds) res[id] = { ...eng[id], exactCash: exactCash(txs, s.assets, id, asOf) };
  return res;
}

/** The engine on the live database (through `sb`, read-only), for the self-check. */
export async function liveEngineFigures(sb: SupabaseClient, portfolioIds: string[], asOf: string) {
  return engineFigures(await getPortfoliosWithHoldingsAndCash(sb, { asOf }), [...new Set(portfolioIds)].sort());
}

/**
 * JSON with object keys in sorted order at every level (list order kept). Step 5:
 * figures stored in the database (jsonb) come back with their keys reordered,
 * so the comparison must not depend on key order; every value still compares exactly.
 */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'undefined';
}

/** Differences between two sets of figures (engine fields, and the unrounded cash when both have it). Empty = exactly equal. */
export function compareFigures(a: Record<string, Partial<PortfolioFigures>>, b: Record<string, Partial<PortfolioFigures>>): string[] {
  const diffs: string[] = [];
  const ids = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const id of ids) {
    const x = a[id]; const y = b[id];
    if (!x || !y) { diffs.push(`${id}: present on one side only`); continue; }
    if (stableJson(x.engineCash) !== stableJson(y.engineCash)) diffs.push(`${id}: cash ${JSON.stringify(x.engineCash)} vs ${JSON.stringify(y.engineCash)}`);
    if (stableJson(x.holdings) !== stableJson(y.holdings)) diffs.push(`${id}: holdings differ`);
    if (x.exactCash && y.exactCash && stableJson(x.exactCash) !== stableJson(y.exactCash)) {
      diffs.push(`${id}: unrounded cash ${JSON.stringify(x.exactCash)} vs ${JSON.stringify(y.exactCash)}`);
    }
  }
  return diffs;
}

/**
 * Projection with the per-attempt self-check (§17 step 7): the engine on the
 * snapshot without added rows must equal the engine on the live database
 * exactly; then the engine on the snapshot plus the planned rows.
 */
export async function projectFigures(sb: SupabaseClient, portfolioIds: string[], asOf: string, newRows: NewRow[], nowMs: number): Promise<{
  snapshot: LedgerSnapshot; current: LedgerFigures; projected: LedgerFigures; selfCheck: { ok: boolean; differences: string[] };
}> {
  const snapshot = await loadLedgerSnapshot(sb, portfolioIds);
  const current = await figuresFromSnapshot(snapshot, asOf);
  const live = await liveEngineFigures(sb, portfolioIds, asOf);
  const differences = compareFigures(current, live);
  const projected = newRows.length === 0 ? current : await figuresFromSnapshot(snapshot, asOf, projectedRows(newRows, nowMs));
  return { snapshot, current, projected, selfCheck: { ok: differences.length === 0, differences } };
}

// ---------------------------------------------------------------- data fingerprint (§17 skip rule; observe runs; Step 5 guard)

export type LedgerFingerprint = {
  sha256: string; version: number;
  portfolios: number; transactions: number; transfers: number; assets: number; aliases: number;
};

/**
 * The ledger fingerprint of the given portfolios of `userId`: the database
 * function ledger_fingerprint (migration 20261222090000), the SAME definition
 * ingest_commit checks under the owner lock for an automated import. SHA-256
 * of every accounting input for those portfolios: the owner's given and
 * broker-linked portfolio rows, their transactions, linked transfers, every
 * asset (accounting columns, including price_multiplier) and every alias.
 * Any insert, edit or delete of such a row changes it. Read-only; the
 * read-only client allows this one function. Every portfolio must belong to
 * the user (the function refuses otherwise). Fails closed.
 */
export async function dataFingerprint(sb: SupabaseClient, userId: string, portfolioIds: string[]): Promise<LedgerFingerprint> {
  const ids = [...new Set(portfolioIds)].sort();
  if (ids.length === 0) throw new LedgerError('no_portfolios', 'No portfolios to fingerprint.');
  const { data, error } = await sb.rpc('ledger_fingerprint', { p_user_id: userId, p_portfolio_ids: ids });
  const d = data as Record<string, unknown> | null;
  if (error || !d || typeof d.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(d.sha256) || d.version !== 1) {
    throw new LedgerError('read_failed', `The ledger fingerprint could not be read${error?.message ? ` (${error.message})` : ''}.`);
  }
  const n = (k: string) => (typeof d[k] === 'number' ? (d[k] as number) : Number.NaN);
  const out = { sha256: d.sha256, version: 1, portfolios: n('portfolios'), transactions: n('transactions'), transfers: n('transfers'), assets: n('assets'), aliases: n('aliases') };
  if (Object.values(out).some((v) => typeof v === 'number' && !Number.isInteger(v))) throw new LedgerError('read_failed', 'The ledger fingerprint is malformed.');
  return out;
}
