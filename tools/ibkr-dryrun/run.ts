// Read-only dry run of the native IBKR import against the DEV database
// (broker ingestion step 2, batch 2c). DEV only; nothing is written.
//
// Runs the real preview code (dryRunIbkrImport) through a client that throws
// on any write, with no report-store write and no run record. Portfolios with
// no ingest_baseline get the report's end date as a stand-in, so nothing counts
// as new: every report row must match HoldingsHub or be shown for review.
// The result has no run id and no fingerprint, so it can never be confirmed.
//
// Usage (reports and details stay in the protected evidence store):
//   npx tsx tools/ibkr-dryrun/run.ts --report <flex.csv> --out <details.json> \
//       [--accounts <accounts.json>] [--now <ISO instant>] \
//       [--stand-in-asset TICKER=CCY ...] [--period-note "<text>"]
//
// The report must come from the HoldingsHub Export v2 query: its period and
// accounts are read from the report itself, exactly as the import does
// (--from/--to/--today are no longer accepted). Original-format (alias-only)
// archives are refused by the import code; analyse them with the parity tool
// (tools/ibkr-parity/), which reads the adapter directly.
//
//   --accounts: the protected account map; checked against the portfolios'
//               broker_account_ref (never printed).
//   --stand-in-asset: for a ticker that is not an asset yet, an IN-MEMORY
//               asset for this analysis only (never created, labelled in the
//               output). Without it, such a report stops at needs_assets.
//   --only-report-accounts: EVIDENCE ANALYSIS of a single-account archive
//               report. In memory only, a linked account with no line in the
//               report is treated as unlinked, so the real import's
//               account_missing refusal does not stop the comparison for the
//               account that IS present. Labelled in the output; never stored.
//
// Connection: SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and
// SUPABASE_SERVICE_ROLE_KEY are read from .env.local; the host must be the
// local DEV stack, otherwise the tool refuses. Values are never printed.
// Printed output: counts and categories only, no account identifiers.

import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEV_HOSTS = new Set(['127.0.0.1', 'localhost', '172.16.20.223']);

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
function args(name: string): string[] {
  return process.argv.flatMap((a, i) => (a === `--${name}` && process.argv[i + 1] ? [process.argv[i + 1]] : []));
}
function die(msg: string): never { console.error(`REFUSED: ${msg}`); process.exit(2); }

function devConnection(): { url: string; key: string } {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env.local');
  const env: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  const url = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) die('.env.local has no SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.');
  let host: string;
  try { host = new URL(url).hostname; } catch { die('the database URL in .env.local is not a URL.'); }
  if (!DEV_HOSTS.has(host)) die('the database in .env.local is not the local DEV stack.');
  return { url, key };
}

async function main() {
  const reportPath = arg('report'); const out = arg('out');
  if (!reportPath || !out) die('--report and --out are required.');
  if (arg('from') || arg('to') || arg('today')) die('the period comes from the report itself; --from, --to and --today are not accepted.');
  const now = arg('now') ? new Date(arg('now')!) : new Date();
  if (Number.isNaN(now.getTime())) die('--now must be an ISO date-time.');
  const standInSpecs = args('stand-in-asset').map((s) => {
    const m = /^([A-Z0-9.\-]+)=([A-Z]{3})$/.exec(s);
    if (!m) die(`--stand-in-asset must be TICKER=CCY, got "${s}".`);
    return { ticker: m[1], currency: m[2] };
  });

  // Module-level clients elsewhere in the app get unusable placeholders: the
  // only database access is through the read-only client below.
  const conn = devConnection();
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://placeholder.invalid';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'placeholder';
  process.env.SUPABASE_URL = 'http://placeholder.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'placeholder';
  const { createClient } = await import('@supabase/supabase-js');
  const { dryRunIbkrImport, readOnlyClient } = await import('../../src/lib/ingest/ibkrImport');
  const { parseIbkrFlexReport, readIbkrReport } = await import('../../src/lib/ingest/adapters/ibkr');

  const ro = readOnlyClient(createClient(conn.url, conn.key, { auth: { persistSession: false } }) as any);

  // The IBKR portfolios and their owner (exactly one user).
  const { data: refs, error: refErr } = await ro.from('portfolios').select('id, user_id, import_name, name, broker_account_ref').like('broker_account_ref', 'IBKR:%');
  if (refErr || !refs) die('could not read the portfolios.');
  const users = [...new Set(refs.map((p: any) => p.user_id))];
  if (users.length !== 1) die(`expected the IBKR portfolios to belong to one user, found ${users.length}.`);
  const aliasOf = new Map<string, string>(refs.map((p: any) => [String(p.broker_account_ref).slice(5), p.import_name ?? p.name]));
  const aliases = [...aliasOf.keys()];
  const mask = (s: string) => aliases.reduce((t, a) => t.split(a).join('<account>'), s);

  let mapCheck = 'not checked';
  if (arg('accounts')) {
    const acc: { alias: string; portfolio: string }[] = JSON.parse(readFileSync(arg('accounts')!, 'utf8'));
    const same = acc.length === aliasOf.size && acc.every((a) => aliasOf.get(a.alias) === a.portfolio);
    if (!same) die('the portfolios\' broker_account_ref values do not match the protected account map.');
    mapCheck = 'matches the protected account map';
  }

  const bytes = new Uint8Array(readFileSync(reportPath));
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  // In-memory stand-in assets (analysis only): appended to the assets the
  // import reads; nothing is created.
  const standIns = standInSpecs.map((s) => ({ id: `dry-run-stand-in:${s.ticker}`, ticker: s.ticker, currency: s.currency, status: 'active', resolved_ticker: null }));
  const withStandIns = (q: any): any => new Proxy(q, {
    get(o, k) {
      if (k === 'then') {
        return (res: any, rej: any) => o.then((r: any) => res(r.error || !Array.isArray(r.data) ? r : { ...r, data: [...r.data, ...standIns] }), rej);
      }
      const v = o[k];
      return typeof v === 'function' ? (...a: any[]) => { const n = v.apply(o, a); return n && typeof n.then === 'function' ? withStandIns(n) : n; } : v;
    },
  });
  // --only-report-accounts: accounts present in the report (read from its lines).
  const onlyReport = process.argv.includes('--only-report-accounts');
  let unlinkedForAnalysis: string[] = [];
  if (onlyReport) {
    const present = new Set<string>();
    const read = readIbkrReport(bytes);
    if (read.format === 'v2') for (const a of read.accounts) present.add(a.account);
    else for (const bl of read.blocks) for (const r of bl.rows) present.add(r.fields[0]);
    unlinkedForAnalysis = aliases.filter((a) => !present.has(a));
  }
  const hideRefs = (q: any): any => new Proxy(q, {
    get(o, k) {
      if (k === 'then') {
        return (res: any, rej: any) => o.then((r: any) => res(r.error || !Array.isArray(r.data) ? r : { ...r,
          data: r.data.map((p: any) => (unlinkedForAnalysis.some((a) => p.broker_account_ref === `IBKR:${a}`) ? { ...p, broker_account_ref: null } : p)) }), rej);
      }
      const v = o[k];
      return typeof v === 'function' ? (...a: any[]) => { const n = v.apply(o, a); return n && typeof n.then === 'function' ? hideRefs(n) : n; } : v;
    },
  });
  const client: any = standIns.length === 0 && unlinkedForAnalysis.length === 0 ? ro : new Proxy(ro, {
    get(o: any, k) {
      if (k === 'from') {
        return (t: string) => (t === 'assets' && standIns.length > 0 ? withStandIns(o.from(t))
          : t === 'portfolios' && unlinkedForAnalysis.length > 0 ? hideRefs(o.from(t)) : o.from(t));
      }
      return o[k];
    },
  });

  const result = await dryRunIbkrImport({ supabase: client, userId: users[0] as string, now, bytes, sha256,
    filename: path.basename(reportPath) });

  // Field-by-field detail for every non-exact match and every unmatched row.
  const reportText = new Map<string, string[]>();
  try {
    const accounts = [...aliasOf].map(([alias, portfolio]) => ({ alias, portfolio }));
    for (const r of parseIbkrFlexReport(bytes, accounts).rows) {
      const label = r.sourceLine ? `${r.section} line ${r.sourceLine}` : `${r.section} ${r.date_time.slice(0, 10)}`;
      reportText.set(`${r.csv[0]}\u0000${label}`, r.csv);
    }
  } catch { /* the report was refused; the result says why */ }
  const txIds = new Set<string>();
  for (const r of result.plan?.rows ?? []) if (r.transactionId && r.outcome !== 'already_imported') txIds.add(r.transactionId);
  for (const e of result.plan?.existingReview ?? []) txIds.add(e.transactionId);
  const stored = new Map<string, any>();
  const ids = [...txIds];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await ro.from('transactions')
      .select('id, portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, settle_value, settle_ccy, cash_fx_to_portfolio, split_factor, notes, source_key, created_at')
      .in('id', ids.slice(i, i + 200));
    if (error || !data) die('could not read the matched transactions.');
    for (const t of data) stored.set(t.id, t);
  }
  const { data: assetRows } = await ro.from('assets').select('id, ticker');
  const tickerOf = new Map<string, string>((assetRows ?? []).map((a: any) => [a.id, a.ticker]));

  const COLS = ['portfolio', 'ticker', 'transaction_type', 'date_time', 'quantity', 'price', 'fee', 'fxrate', 'cash_value', 'notes'];
  const asText = (csv?: string[]) => (csv ? Object.fromEntries(COLS.map((c, i) => [c, csv[i]])) : null);
  const storedView = (id: string | null) => {
    const t = id ? stored.get(id) : undefined;
    return t ? { ...t, ticker: tickerOf.get(t.asset_id) ?? null } : null;
  };
  const details = {
    tool: 'tools/ibkr-dryrun/run.ts',
    ranAt: new Date().toISOString(),
    report: { file: path.basename(reportPath), sha256 },
    period: { ...(result.period ?? {}), source: 'report header', note: arg('period-note') ?? null },
    now: now.toISOString(),
    accountMap: mapCheck,
    accountsTreatedAsUnlinkedForAnalysis: unlinkedForAnalysis.map((a) => aliasOf.get(a)),
    standInAssets: standIns.map((s) => ({ ticker: s.ticker, currency: s.currency, note: 'In memory for this analysis only; not created.' })),
    result,
    nonExact: (result.plan?.rows ?? []).filter((r) => r.outcome !== 'already_imported' && r.outcome !== 'adopt').map((r) => ({
      ...r, reportRow: asText(reportText.get(`${r.portfolio}\u0000${r.label}`)), stored: storedView(r.transactionId),
    })),
    existingReview: (result.plan?.existingReview ?? []).map((e) => ({ ...e, stored: storedView(e.transactionId) })),
  };
  writeFileSync(out, mask(JSON.stringify(details, null, 2)) + '\n', { mode: 0o600 });

  // ---- on screen: counts and categories only
  const p = (s = '') => console.log(mask(s));
  p(`report ${sha256.slice(0, 12)}  period ${result.period ? `${result.period.from}..${result.period.to} (report header)` : '-'}${arg('period-note') ? ` (${arg('period-note')})` : ''}  now ${now.toISOString()}`);
  p(`mode ${result.mode}  run id ${result.runId ?? 'none'}  fingerprint ${result.fingerprint ?? 'none'}  account map: ${mapCheck}`);
  p(`STATUS ${result.status}${result.stop ? `  ${result.stop.code}: ${result.stop.message}` : ''}`);
  for (const r of result.stop?.rows ?? []) p(`  - ${r.row}: ${r.reason}`);
  if (result.newTickers) p(`new tickers: ${result.newTickers.map((t) => t.ticker).join(', ')}`);
  for (const a of unlinkedForAnalysis) p(`ANALYSIS ONLY: ${aliasOf.get(a)} has no line in this report and is treated as unlinked for this run (in memory)`);
  for (const s of standIns) p(`STAND-IN ASSET (in memory only): ${s.ticker} ${s.currency}`);
  for (const s of result.standInBaselines ?? []) p(`STAND-IN BASELINE (in memory only): ${aliasOf.size ? (result.accounts?.find((a) => a.portfolioId === s.portfolioId)?.portfolio ?? '?') : '?'} = ${s.standIn}`);
  if (result.coverage) {
    const c = result.coverage;
    p(`coverage: ${c.requested.from}..${c.requested.to} (${c.source}); through ${c.acceptedThrough}; verified: ${c.verified ? 'yes' : 'no'}; generated ${c.report.generated} (${c.report.generatedTimeZone})`);
    for (const a of c.observedActivity) {
      p(`  observed ${a.portfolio}: ${a.rows} rows, first ${a.firstActivity ?? '-'}, last ${a.lastActivity ?? '-'}${a.noActivity ? ` (no activity: ${a.noActivity})` : ''} (information only)`);
    }
  }
  for (const a of result.controls?.accounts ?? []) {
    const f = a.forexPl;
    p(`controls ${a.portfolio}: lines ${JSON.stringify(a.lines)}; trades ${a.trades.rows} (+${a.trades.excludedGbpUsd} GBP.USD excluded); ` +
      `cash ${a.cashTransactions.rows}; transfers ${a.transfers.rows}; corporate actions ${a.corporateActions.actions} -> SPL ${a.corporateActions.splRows}`);
    p(`  forex P/L: ${f.events} events, ${f.days} days, ${f.fxmRows} FXM rows (${f.fxmEvents} events) + ${f.zeroDays} zero days (${f.zeroDayEvents} events); ` +
      `exact ${f.exactTotal} = FXM exact ${f.exactFxmTotal}`);
  }
  if (result.controls) p(`controls: data lines ${result.controls.dataLines}, output rows ${result.controls.outputRows}: PASS`);
  if (result.plan) {
    p(`plan status ${result.plan.status}; counts ${JSON.stringify(result.plan.counts)}`);
    const groups = new Map<string, number>();
    for (const r of result.plan.rows) {
      const k = `${r.portfolio} | ${r.outcome}${r.reason ? ` (${r.reason})` : ''}`;
      groups.set(k, (groups.get(k) ?? 0) + 1);
    }
    for (const [k, n] of [...groups].sort()) p(`  ${k}: ${n}`);
    const diffs = new Map<string, number>();
    for (const r of result.plan.rows) if (r.differingFields) { const k = `${r.type} differs in [${r.differingFields.join(', ')}]`; diffs.set(k, (diffs.get(k) ?? 0) + 1); }
    for (const [k, n] of diffs) p(`  near/linked: ${k}: ${n}`);
    const er = new Map<string, number>();
    for (const e of result.plan.existingReview) { const k = `${e.portfolio} | ${e.reason}`; er.set(k, (er.get(k) ?? 0) + 1); }
    for (const [k, n] of [...er].sort()) p(`  HoldingsHub side: ${k}: ${n}`);
    p(`  hard stops ${result.plan.hardStops.length}, holds ${result.plan.holds.length}, acknowledgements applied ${result.plan.acknowledgementsApplied}, not applied ${result.plan.acknowledgementsNotApplied}`);
    for (const h of [...result.plan.hardStops, ...result.plan.holds]) p(`  - ${JSON.stringify(h)}`);
  }
  p(`details: ${out}`);
}

main().catch((e) => { console.error(`FAILED: ${String((e as Error)?.message ?? e).slice(0, 500)}`); process.exit(1); });
