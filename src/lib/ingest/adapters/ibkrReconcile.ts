// IBKR automated financial reconciliation (broker ingestion step 4, Step 2;
// docs/BROKER-INGESTION-DESIGN.md §8 "Mixed-currency reconciliation rule",
// §16 batch 2e, §17).
//
// IBKR-specific and pure: no database, network, filesystem or clock. It
// compares, for one reconciliation date D (the control report's date):
//
//   - the broker's figures: the HoldingsHub Control report (Cash Report, FX
//     Balances, Open Positions) and the movements in the HoldingsHub Export
//     v2 report;
//   - HoldingsHub's figures as at D, produced by the UNCHANGED accounting
//     engine (ledgerProjection.ts): projected (current rows plus the planned
//     rows, before anything is written) or binding (stored rows, after).
//
// The agreed four-part rule (reconciliation standard revised by the owner on
// 2026-12-23: cash to the penny or cent in its own currency, broker-side FX
// to the penny in base currency, share quantities and transactions exact;
// the full unrounded differences are always recorded):
//   1. Currency balances, cumulative. Per currency: the fixed anchor balance
//      plus every broker movement after it up to D matches the control
//      report's ending cash to the penny or cent; and the control report's
//      own starting cash plus D's movements matches its ending cash to the
//      penny or cent. "Matches to the penny or cent" means the difference,
//      rounded to 2 decimals, is zero (less than half a penny or cent). The
//      anchor is never moved forward, so sub-penny differences cannot be
//      hidden by rebasing: they accumulate and pause once they reach half a
//      penny or cent.
//   2. Base-currency cash. HoldingsHub's base cash equals, to the penny, the
//      broker's base cash plus the base cost basis of its foreign cash plus
//      the itemised reconciling items. The unrounded residual is recorded.
//   3. Revaluation, separately. The broker's base ending cash minus the
//      Part 2 figure minus its reported unrealised FX, less the effect of
//      IBKR's FX Balances quantity discrepancy (discrepancy x close), matches
//      zero to the penny in base currency, and so do IBKR's own identities
//      (FX value = quantity x close; unrealised = value - cost basis; base
//      ending cash = base cash + foreign cash x close). IBKR's stated
//      rounding (FX value, base ending cash) is recorded, not required.
//   4. Itemised reconciling items: the approved standing items
//      (ibkrReconcilingItems.ts), deferred FXM days (timing items, at the
//      exact amount in the same v2 report), and items detected from the
//      broker's records (a Forex P/L line posted after its cash transaction,
//      valued at a different rate: the ADR-fee mechanism). Any new item
//      pauses automation. An FX Balances quantity discrepancy whose base
//      effect is less than half a penny is recorded and does not pause; one
//      of half a penny or more needs an approved item at its exact value, so
//      any change in it pauses, as before.
// Plus holdings: every open position's quantity equals HoldingsHub's, exactly.
//
// Nothing here changes an accounting rule or a stored value. The output
// never contains a full account number.

import { readIbkrReport, TRADES_FIELDS, FOREXPL_FIELDS, CASHTXN_FIELDS, TRANSFERS_FIELDS, CORPORATE_ACTIONS_FIELDS, type SectionType } from './ibkr';
import { ibkrLocalTimeToInstant, ibkrToday } from './ibkrTime';
import type { IbkrControlReport, ControlAccount } from './ibkrControlReport';
import type { IbkrApprovedItems } from './ibkrReconcilingItems';
import { resolveImportTicker, type ImportAsset, type ImportAssetAlias } from '@/lib/assetResolution';
import { dec, decFromNumber, add, sub, mul, neg, sum, eq, isZero, round, abs, str, fixed, cmp, ZERO, type Dec } from '@/lib/ingest/decimal';
import type { LedgerFigures } from '@/lib/ingest/ledgerProjection';

// ---------------------------------------------------------------- types

export type IbkrReconAccount = {
  portfolioId: string;
  /** Import name, the key of approved items (e.g. "IBKR TRD STK"). */
  portfolio: string;
  /** Full IBKR account number. Server-side only; never in the result. */
  account: string;
  /** HoldingsHub portfolio base currency. */
  baseCurrency: string;
};

/** A plan row the planner deferred (outcome 'deferred'), with its reason and cash value. */
export type DeferredRow = { portfolioId: string; date: string; type: string; reason: string | null; cashValue: number | null; label: string };

/** The last accepted reconciliation: per portfolio, the broker's ending cash per currency on its date. */
export type ReconAnchor = { date: string; source: string; balances: Record<string, Record<string, string>> };

export type IssueSeverity = 'invalid' | 'not_aligned' | 'mismatch' | 'new_item';
export type ReconIssue = { severity: IssueSeverity; code: string; portfolio: string | null; message: string };
export type ReconStatus = 'ok' | IssueSeverity;
const SEVERITY_ORDER: ReconStatus[] = ['ok', 'new_item', 'mismatch', 'not_aligned', 'invalid'];

export type ReconItem = {
  kind: 'approved_standing' | 'timing_deferred_fxm' | 'late_fx_posting';
  /** Approved item id, or a description of the detected one. */
  id: string;
  date: string;
  /** HoldingsHub minus broker, base currency. */
  amount: string;
  method: string;
  references: string;
  approved: boolean;
};

export type IbkrReconInput = {
  control: IbkrControlReport;
  v2Bytes: Uint8Array;
  /** The attempt's current instant (freshness and generation checks, in IBKR's time zone). */
  now: Date;
  accounts: IbkrReconAccount[];
  /** HoldingsHub figures as at the control date, from the unchanged engine (projected or binding). */
  figures: LedgerFigures;
  /** Every plan row the planner deferred, from the same v2 report. */
  deferred: DeferredRow[];
  anchor: ReconAnchor;
  approved: IbkrApprovedItems;
  /** The FX Balances quantity discrepancy recorded by the previous accepted reconciliation (key "portfolio|currency"); default: the approved item's. */
  previousFxQuantity?: Record<string, string>;
  /** For mapping open positions to assets, exactly as the import resolves tickers. */
  assets: ImportAsset[];
  aliases: ImportAssetAlias[];
};

export type IbkrReconciliation = {
  status: ReconStatus;
  issues: ReconIssue[];
  date: string | null;
  reports: { v2: { from: string; to: string; generated: string } | null; control: { date: string; generated: string } | null };
  anchor: { date: string; source: string };
  accounts: AccountResult[];
  /** Detected reconciling items that are not approved: each pauses automation until approved. */
  newItems: ReconItem[];
};

type Part1Row = {
  currency: string; anchor: string; movementsAfterAnchor: number; movementTotal: string; rebuilt: string;
  /** difference = rebuilt - control; startDifference = startPlusDate - control. Unrounded, always recorded. */
  control: string; difference: string; startOfDay: string; movementsOnDate: number; startPlusDate: string; startDifference: string; ok: boolean;
};
type AccountResult = {
  portfolioId: string; portfolio: string; account: string;
  part1: { ok: boolean; currencies: Part1Row[] };
  part2: {
    ok: boolean; currency: string; holdingsHub: string; holdingsHubExact: string; brokerCash: string;
    costBasis: { currency: string; amount: string }[]; target: string; items: ReconItem[]; explained: string;
    expected: string; expectedPenny: string; residual: string;
  } | null;
  part3: {
    /** residual = difference - quantityEffect: IBKR's own rounding, unrounded; must be under half a penny. */
    ok: boolean; baseEndingCash: string; part2Figure: string; unrealized: string; difference: string; residual: string;
    explanation: { quantityEffect: string; fxValueRounding: string; baseCashRounding: string; total: string };
    identities: { name: string; ok: boolean; detail: string }[];
  } | null;
  /** material: the base effect is half a penny or more (only then does it need an approved item; any change pauses). */
  fxQuantity: { currency: string; fxBalances: string; cashReport: string; discrepancy: string; effect: string; material: boolean; approved: boolean; previous: string | null; changed: boolean }[];
  holdings: { symbol: string; ticker: string | null; holdingsHub: string; broker: string; ok: boolean }[];
};

// ---------------------------------------------------------------- helpers

/**
 * True when two figures match to the penny or cent: their difference, rounded
 * to 2 decimals (half away from zero), is zero, i.e. it is less than half a
 * penny or cent. Used only for broker-side balances (Parts 1 and 3); share
 * quantities and transaction details stay exact.
 */
export function withinHalfPenny(difference: Dec): boolean {
  return isZero(round(difference, 2));
}

export function shortAccount(a: string): string {
  return /^U\d{5,}$/.test(a) ? `U…${a.slice(-3)}` : a;
}

function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

const FIELDS: Record<SectionType, string[]> = {
  Trades: TRADES_FIELDS, ForexPL: FOREXPL_FIELDS, CashTxn: CASHTXN_FIELDS, Transfers: TRANSFERS_FIELDS, CorporateActions: CORPORATE_ACTIONS_FIELDS,
};
type V2Row = Record<string, string> & { _line: string };
type V2Account = Record<SectionType, V2Row[]>;

/** The v2 report's rows per account number (the adapter's own reader; the report is validated there). */
export function v2RowsByAccount(bytes: Uint8Array): { header: { from: string; to: string; generated: string; queryName: string }; accounts: Map<string, V2Account> } {
  const read = readIbkrReport(bytes);
  if (read.format !== 'v2') throw new Error('not a v2 report');
  const accounts = new Map<string, V2Account>();
  for (const a of read.accounts) accounts.set(a.account, { Trades: [], ForexPL: [], CashTxn: [], Transfers: [], CorporateActions: [] });
  for (const b of read.blocks) {
    for (const row of b.rows) {
      const r = Object.fromEntries(FIELDS[b.type].map((n, i) => [n, row.fields[i]])) as V2Row;
      r._line = String(row.line);
      accounts.get(r.AccountAlias)?.[b.type].push(r);
    }
  }
  const h = read.header;
  return { header: { from: h.from, to: h.to, generated: h.generated, queryName: h.queryName }, accounts };
}

const day = (t: string) => t.trim().slice(0, 10);

/** One broker cash movement, in the currency it moved. */
export type Movement = { date: string; currency: string; amount: Dec; source: string };

/**
 * The cash movements of one account dated after `after` up to `through`, per
 * currency, from the v2 report (exact). Rows outside that span are not read.
 * IBKR rules, evidenced on the archived and genuine reports:
 *   - Cash Transactions: Amount in CurrencyPrimary.
 *   - Trades (not CASH): NetCash, in the base currency when FXRateToBase is 1,
 *     otherwise in the account's one foreign currency (the v2 Trades section
 *     states no currency; more than one candidate stops).
 *   - Currency conversions (Trades, AssetClass CASH, BASE.CCY): the base leg
 *     is the Quantity; the other leg is -Quantity x TradePrice rounded to
 *     8 decimals (IBKR's settlement precision: exact over 25 Sep - 17 Dec
 *     2026, where unrounded legs miss by 0.000000011 USD). A conversion
 *     with a commission is not evidenced and stops.
 *   - Transfers with a cash amount and corporate actions with cash are not
 *     evidenced and stop.
 */
export function ibkrMovements(acct: V2Account, base: string, foreignCandidates: Set<string>, after: string, through: string): { movements: Movement[]; unsupported: string[] } {
  const movements: Movement[] = [];
  const unsupported: string[] = [];
  const inSpan = (t: string) => day(t) > after && day(t) <= through;
  for (const r of acct.CashTxn) {
    if (!inSpan(r['Date/Time'])) continue;
    movements.push({ date: day(r['Date/Time']), currency: r.CurrencyPrimary, amount: dec(r.Amount), source: `Cash Transactions line ${r._line}` });
  }
  const foreign = [...foreignCandidates].filter((c) => c !== base);
  for (const r of acct.Trades) {
    if (!inSpan(r.DateTime)) continue;
    if (r.AssetClass === 'CASH') {
      const m = /^([A-Z]{3})\.([A-Z]{3})$/.exec(r.Symbol);
      if (!m || m[1] !== base) { unsupported.push(`currency conversion ${r.Symbol} (Trades line ${r._line}) is not a ${base}.XXX conversion`); continue; }
      if (!isZero(dec(r.IBCommission))) { unsupported.push(`currency conversion with a commission (Trades line ${r._line}): its currency is not evidenced`); continue; }
      const q = dec(r.Quantity);
      movements.push({ date: day(r.DateTime), currency: base, amount: q, source: `Trades line ${r._line} (${base} leg)` });
      movements.push({ date: day(r.DateTime), currency: m[2], amount: round(neg(mul(q, dec(r.TradePrice))), 8), source: `Trades line ${r._line} (${m[2]} leg)` });
      continue;
    }
    let currency: string;
    if (eq(dec(r.FXRateToBase), dec('1'))) currency = base;
    else if (foreign.length === 1) currency = foreign[0];
    else { unsupported.push(`trade at Trades line ${r._line}: its currency cannot be determined (${foreign.length} foreign currencies in the account)`); continue; }
    movements.push({ date: day(r.DateTime), currency, amount: dec(r.NetCash), source: `Trades line ${r._line}` });
  }
  for (const r of acct.Transfers) {
    if (!inSpan(r.DateTime)) continue;
    if (!isZero(dec(r.CashTransfer || '0'))) unsupported.push(`transfer with a cash amount (Transfers line ${r._line})`);
  }
  for (const r of acct.CorporateActions) {
    if (!inSpan(r['Date/Time'])) continue;
    if (!isZero(dec(r.Proceeds || '0')) || !isZero(dec(r.Amount || '0'))) unsupported.push(`corporate action with cash (Corporate Actions line ${r._line})`);
  }
  return { movements, unsupported };
}

const TRADE_LINE = /^[A-Z]+: /; // Forex P/L lines of trades and conversions ("STK: 5 AMZN", "CASH: -736.15 GBP.USD")

/**
 * Part 4 detection from the broker's records: a Forex P/L line for a cash
 * transaction posted after the transaction's date (ReportDate later than its
 * DateTime) whose valuation differs from the Cash Transactions rate. This is
 * the mechanism of all six approved ADR-fee items (2022-2026) and of nothing
 * else in those reports. Scans lines posted after `after` up to D.
 * HoldingsHub minus broker = Amount x CashTxnRate + Proceeds (a closing line,
 * foreign currency paid out). Any other late-posted cash line cannot be
 * explained and is reported as such.
 */
export function detectLatePostedItems(acct: V2Account, after: string, D: string): { items: ReconItem[]; unexplained: string[] } {
  const items: ReconItem[] = [];
  const unexplained: string[] = [];
  for (const f of acct.ForexPL) {
    const posted = f.ReportDate;
    const happened = day(f.DateTime);
    if (!(posted > happened) || !(posted > after) || posted > D) continue;
    if (TRADE_LINE.test(f.ActivityDescription)) continue; // trades: no evidenced valuation difference (overnight sessions post next day)
    const m = acct.CashTxn.filter((c) => c.CurrencyPrimary === f.FXCurrency && c['Date/Time'] === f.DateTime
      && c.Description === f.ActivityDescription && eq(dec(c.Amount), dec(f.Quantity)));
    const ref = `Forex P/L line ${f._line} (${happened}, posted ${posted}): "${f.ActivityDescription}"`;
    if (m.length !== 1) { unexplained.push(`${ref} matches ${m.length} cash transactions`); continue; }
    const c = m[0];
    const A = dec(c.Amount);
    const P = dec(f.Proceeds);
    if (!(cmp(A, ZERO) < 0) || !(f.Code === 'C')) { unexplained.push(`${ref} is not a closing line for foreign currency paid out`); continue; }
    const amount = add(mul(A, dec(c.FXRateToBase)), P);
    if (isZero(amount)) continue;
    items.push({
      kind: 'late_fx_posting', id: `${f.ActivityDescription} ${happened}`, date: happened, amount: str(amount),
      method: '|Amount| x (Forex P/L posting-date rate - Cash Transactions rate) = Amount x CashTxn rate + Proceeds',
      references: `${ref}; Cash Transactions line ${c._line}: ${c.Type} ${c.Amount} ${c.CurrencyPrimary} at ${c.FXRateToBase}; Forex P/L proceeds ${f.Proceeds} (rate ${str(abs(P))}/${str(abs(A))})`,
      approved: false,
    });
  }
  return { items, unexplained };
}

// ---------------------------------------------------------------- the reconciliation

export function reconcileIbkr(input: IbkrReconInput): IbkrReconciliation {
  const issues: ReconIssue[] = [];
  const issue = (severity: IssueSeverity, code: string, portfolio: string | null, message: string) => issues.push({ severity, code, portfolio, message });
  const { control } = input;
  const D = control.header.date;
  const result: IbkrReconciliation = {
    status: 'ok', issues, date: D,
    reports: { v2: null, control: { date: D, generated: control.header.generated } },
    anchor: { date: input.anchor.date, source: input.anchor.source },
    accounts: [], newItems: [],
  };
  const finish = (): IbkrReconciliation => {
    result.status = issues.reduce<ReconStatus>((s, i) => (SEVERITY_ORDER.indexOf(i.severity) > SEVERITY_ORDER.indexOf(s) ? i.severity : s), 'ok');
    return result;
  };

  // ---- the v2 report (already validated by the import preparation; read again here)
  let v2: ReturnType<typeof v2RowsByAccount>;
  try { v2 = v2RowsByAccount(input.v2Bytes); } catch (e) {
    issue('invalid', 'v2_unreadable', null, `The v2 report cannot be read: ${String((e as Error).message ?? e)}`);
    return finish();
  }
  result.reports.v2 = { from: v2.header.from, to: v2.header.to, generated: v2.header.generated };

  // ---- account identity: control = v2 = linked, by account number
  const linked = new Set(input.accounts.map((a) => a.account));
  const inControl = new Set(control.accounts.map((a) => a.account));
  const inV2 = new Set(v2.accounts.keys());
  const same = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));
  if (!same(linked, inControl)) issue('invalid', 'control_accounts', null, 'The control report does not list exactly the linked IBKR accounts.');
  if (!same(linked, inV2)) issue('invalid', 'v2_accounts', null, 'The v2 report does not list exactly the linked IBKR accounts.');

  // ---- freshness and date alignment (§17)
  const now = input.now;
  const today = ibkrToday(now);
  const cGen = ibkrLocalTimeToInstant(control.header.generated);
  const vGen = ibkrLocalTimeToInstant(v2.header.generated);
  if (!cGen || !vGen) issue('invalid', 'generation_time', null, 'A report\'s generation time is not a valid time in IBKR\'s time zone.');
  else {
    if (cGen.getTime() > now.getTime() || vGen.getTime() > now.getTime()) issue('invalid', 'generated_in_future', null, 'A report states a generation time later than now.');
    const cDay = control.header.generated.slice(0, 10);
    const vDay = v2.header.generated.slice(0, 10);
    if (cDay !== vDay) issue('not_aligned', 'generated_different_days', null, `The reports were generated on different IBKR days (v2 ${vDay}, control ${cDay}).`);
    if (cDay !== today) issue('not_aligned', 'control_not_today', null, `The control report was generated on ${cDay}, not today (${today}) in IBKR's time zone.`);
    if (cDay <= D) issue('not_aligned', 'control_day_not_complete', null, `The control report for ${D} was generated on ${cDay}, not after that day.`);
  }
  if (D >= today) issue('not_aligned', 'control_date_not_before_today', null, `The control date ${D} is not before today (${today}) in IBKR's time zone.`);
  if (D > v2.header.to) issue('not_aligned', 'control_after_v2', null, `The control date ${D} is after the v2 report's end (${v2.header.to}).`);
  if (D < input.anchor.date) issue('not_aligned', 'control_before_anchor', null, `The control date ${D} is earlier than the last reconciled date (${input.anchor.date}).`);
  if (v2.header.from > addDays(input.anchor.date, 1)) {
    issue('invalid', 'v2_does_not_reach_anchor', null, `The v2 report starts on ${v2.header.from}, after the day following the last reconciled date (${input.anchor.date}).`);
  }
  if (v2.header.from > addDays(input.approved.cashItemsCompleteThrough, 1)) {
    issue('invalid', 'v2_does_not_reach_items', null, `The v2 report starts on ${v2.header.from}, so late-posted Forex P/L lines after ${input.approved.cashItemsCompleteThrough} cannot all be scanned.`);
  }
  if (issues.some((i) => i.severity === 'invalid' || i.severity === 'not_aligned')) return finish();

  for (const acc of input.accounts) {
    const name = acc.portfolio;
    const c = control.accounts.find((x) => x.account === acc.account) as ControlAccount;
    const v = v2.accounts.get(acc.account) as V2Account;
    const fig = input.figures[acc.portfolioId];
    const base = acc.baseCurrency;
    const out: AccountResult = { portfolioId: acc.portfolioId, portfolio: name, account: shortAccount(acc.account), part1: { ok: true, currencies: [] }, part2: null, part3: null, fxQuantity: [], holdings: [] };
    result.accounts.push(out);
    if (!fig) { issue('invalid', 'figures_missing', name, 'No HoldingsHub figures for this portfolio.'); continue; }
    if (c.fxBalances.functional !== null && c.fxBalances.functional !== base) {
      issue('invalid', 'base_currency', name, `IBKR's functional currency ${c.fxBalances.functional} is not the portfolio's base currency ${base}.`);
      continue;
    }
    if (v.ForexPL.some((f) => f.FunctionalCurrency !== base)) { issue('invalid', 'base_currency', name, `A Forex P/L line is not in the portfolio's base currency ${base}.`); continue; }

    // ---- Part 1: currency balances, exact
    const foreignCandidates = new Set<string>([
      ...Object.keys(c.cash.currencies), ...c.fxBalances.rows.map((r) => r.currency), ...v.CashTxn.map((r) => r.CurrencyPrimary),
      ...v.ForexPL.map((r) => r.FXCurrency),
    ]);
    foreignCandidates.delete(base);
    const { movements, unsupported } = ibkrMovements(v, base, foreignCandidates, input.anchor.date, D);
    for (const u of unsupported) issue('mismatch', 'movement_not_supported', name, `Part 1 cannot rebuild a balance: ${u}.`);
    const anchorBal = input.anchor.balances[acc.portfolioId];
    if (!anchorBal) { issue('invalid', 'anchor_missing', name, 'No anchor balances for this portfolio.'); continue; }
    const currencies = new Set<string>([...Object.keys(c.cash.currencies), ...Object.keys(anchorBal), ...movements.map((m) => m.currency)]);
    for (const ccy of [...currencies].sort()) {
      const after = movements.filter((m) => m.currency === ccy && m.date > input.anchor.date && m.date <= D);
      const onD = movements.filter((m) => m.currency === ccy && m.date === D);
      const a = dec(anchorBal[ccy] ?? '0');
      const ctl = c.cash.currencies[ccy];
      const ending = dec(ctl?.ending ?? '0');
      const starting = dec(ctl?.starting ?? '0');
      const mTotal = sum(after.map((m) => m.amount));
      const rebuilt = add(a, mTotal);
      const startPlus = add(starting, sum(onD.map((m) => m.amount)));
      const difference = sub(rebuilt, ending);
      const startDifference = sub(startPlus, ending);
      const ok = withinHalfPenny(difference) && withinHalfPenny(startDifference);
      out.part1.currencies.push({ currency: ccy, anchor: str(a), movementsAfterAnchor: after.length, movementTotal: str(mTotal), rebuilt: str(rebuilt),
        control: str(ending), difference: str(difference), startOfDay: str(starting), movementsOnDate: onD.length, startPlusDate: str(startPlus),
        startDifference: str(startDifference), ok });
      if (!ok) {
        out.part1.ok = false;
        issue('mismatch', 'part1_currency_balance', name,
          `Part 1 ${ccy}: anchor ${str(a)} + movements ${str(mTotal)} = ${str(rebuilt)}; start of ${D} ${str(starting)} + that day's movements = ${str(startPlus)}; control ending cash ${str(ending)} (differences ${str(difference)} and ${str(startDifference)}; they must be under half a penny or cent).`);
      }
    }
    if (unsupported.length > 0) out.part1.ok = false;

    // ---- Part 2: base-currency cash, to the penny, with itemised items
    const foreignFx = c.fxBalances.rows.filter((r) => r.currency !== base);
    const baseFx = c.fxBalances.rows.find((r) => r.currency === base);
    const brokerCash = dec(c.cash.currencies[base]?.ending ?? '0');
    if (baseFx && !(eq(dec(baseFx.quantity), brokerCash) && eq(neg(dec(baseFx.costBasis)), brokerCash) && eq(dec(baseFx.value), brokerCash) && isZero(dec(baseFx.unrealized)))) {
      issue('invalid', 'control_base_fx_row', name, `The FX Balances row for ${base} does not agree with the Cash Report.`);
    }
    const costBasis = foreignFx.map((r) => ({ currency: r.currency, amount: neg(dec(r.costBasis)) }));
    const target = add(brokerCash, sum(costBasis.map((x) => x.amount)));
    const items: ReconItem[] = [];
    for (const it of input.approved.cash.filter((x) => x.portfolio === name)) {
      items.push({ kind: 'approved_standing', id: it.id, date: it.date, amount: it.amount, method: it.method, references: it.references, approved: true });
    }
    for (const d of input.deferred.filter((x) => x.portfolioId === acc.portfolioId && x.date <= D)) {
      if (d.type === 'FXM' && d.reason === 'fxm_not_final' && d.cashValue !== null) {
        items.push({ kind: 'timing_deferred_fxm', id: d.label, date: d.date, amount: str(neg(decFromNumber(d.cashValue))),
          method: 'FXM day deferred by the finality rule: HoldingsHub does not yet hold this amount (exact, from the same v2 report)', references: d.label, approved: true });
      } else {
        issue('mismatch', 'deferred_row_on_or_before_date', name, `${d.label} (${d.type}, ${d.date}) is deferred (${d.reason ?? 'no reason'}) although on or before ${D}; only FXM days awaiting finality may be.`);
      }
    }
    const detected = detectLatePostedItems(v, input.approved.cashItemsCompleteThrough, D);
    for (const u of detected.unexplained) issue('mismatch', 'late_fx_posting_unexplained', name, `Part 4: ${u}; it cannot be itemised.`);
    for (const it of detected.items) {
      const known = input.approved.cash.find((x) => x.portfolio === name && x.date === it.date && eq(dec(x.amount), dec(it.amount))
        && (x.detectedId === undefined || x.detectedId === it.id));
      if (known) continue; // already among the approved standing items
      items.push(it);
      result.newItems.push(it);
      issue('new_item', 'new_reconciling_item', name, `Part 4: new reconciling item ${it.amount} (${it.id}); automation pauses until it is approved.`);
    }
    const explained = sum(items.map((i) => dec(i.amount)));
    const expected = add(target, explained);
    const engineBase = fig.engineCash.find((b) => b.currency === base);
    const holdingsHub = engineBase ? decFromNumber(engineBase.balance) : ZERO;
    const exact = dec(fig.exactCash[base] ?? '0');
    const otherBuckets = fig.engineCash.filter((b) => b.currency !== base && b.balance !== 0);
    if (otherBuckets.length > 0) issue('mismatch', 'non_base_cash', name, `HoldingsHub holds cash in ${otherBuckets.map((b) => b.currency).join(', ')} for this IBKR portfolio; only ${base} is expected.`);
    if (!eq(round(exact, 2), holdingsHub)) issue('invalid', 'engine_cross_check', name, `The engine's ${base} cash ${str(holdingsHub)} is not the unrounded figure ${str(exact)} rounded to the penny.`);
    const pennyOk = eq(round(expected, 2), holdingsHub);
    out.part2 = {
      ok: pennyOk, currency: base, holdingsHub: fixed(holdingsHub, 2), holdingsHubExact: str(exact), brokerCash: str(brokerCash),
      costBasis: costBasis.map((x) => ({ currency: x.currency, amount: str(x.amount) })), target: str(target), items, explained: str(explained),
      expected: str(expected), expectedPenny: fixed(expected, 2), residual: str(sub(exact, expected)),
    };
    if (!pennyOk) {
      issue('mismatch', 'part2_base_cash', name,
        `Part 2: HoldingsHub ${fixed(holdingsHub, 2)} vs broker ${base} ${str(brokerCash)} + cost basis ${str(sum(costBasis.map((x) => x.amount)))} + itemised ${str(explained)} = ${str(expected)} (${fixed(expected, 2)}).`);
    }

    // ---- Part 3: revaluation, separately, explained exactly
    const E = dec(c.cash.base.ending);
    const unrealized = sum(foreignFx.map((r) => dec(r.unrealized)));
    const part2Figure = target;
    const difference = sub(sub(E, part2Figure), unrealized);
    const identities: { name: string; ok: boolean; detail: string }[] = [];
    let qtyEffect = ZERO; let valueRounding = ZERO; let cashTimesClose = ZERO;
    let unvalued = false;
    for (const ccy of new Set([...foreignFx.map((r) => r.currency), ...Object.keys(c.cash.currencies).filter((k) => k !== base)])) {
      const fx = foreignFx.find((r) => r.currency === ccy);
      const qCash = dec(c.cash.currencies[ccy]?.ending ?? '0');
      if (!fx) {
        if (!isZero(qCash)) { unvalued = true; issue('mismatch', 'part3_unvalued_currency', name, `Part 3: ${ccy} cash ${str(qCash)} has no FX Balances row.`); }
        continue;
      }
      const qFx = dec(fx.quantity); const close = dec(fx.close); const value = dec(fx.value); const cost = neg(dec(fx.costBasis)); const unr = dec(fx.unrealized);
      const product = mul(qFx, close);
      identities.push({ name: `${ccy} FX value = quantity x close, to the penny`, ok: withinHalfPenny(sub(product, value)), detail: `${str(qFx)} x ${str(close)} = ${str(product)}; value ${str(value)}` });
      identities.push({ name: `${ccy} unrealised = value - cost basis, to the penny`, ok: withinHalfPenny(sub(sub(value, cost), unr)), detail: `${str(value)} - ${str(cost)} = ${str(sub(value, cost))}; unrealised ${str(unr)}` });
      qtyEffect = add(qtyEffect, mul(sub(qCash, qFx), close));
      valueRounding = add(valueRounding, sub(product, value));
      cashTimesClose = add(cashTimesClose, mul(qCash, close));
      // FX Balances quantity vs Cash Report balance: the approved standing item, recorded on every run.
      const discrepancy = sub(qFx, qCash);
      const key = `${name}|${ccy}`;
      const approvedItem = input.approved.fxQuantity.find((x) => x.portfolio === name && x.currency === ccy);
      const previous = input.previousFxQuantity?.[key] ?? approvedItem?.discrepancy ?? null;
      const changed = previous === null ? !isZero(discrepancy) : !eq(dec(previous), discrepancy);
      const effect = mul(neg(discrepancy), close);
      const material = !withinHalfPenny(effect);
      out.fxQuantity.push({ currency: ccy, fxBalances: str(qFx), cashReport: str(qCash), discrepancy: str(discrepancy), effect: str(effect),
        material, approved: !!approvedItem, previous, changed });
      if (!material) {
        // Recorded above, unrounded; under half a penny in base currency: no approval needed, no pause.
      } else if (!approvedItem) {
        issue('new_item', 'fx_quantity_not_approved', name, `Part 3: IBKR's FX Balances ${ccy} quantity differs from its Cash Report by ${str(discrepancy)}; no approved item covers this account and currency.`);
      } else if (approvedItem && changed) {
        issue('new_item', 'fx_quantity_changed', name, `Part 3: IBKR's FX Balances ${ccy} quantity discrepancy changed from ${previous} to ${str(discrepancy)}; automation pauses until the change is explained and approved.`);
      }
    }
    const baseRounding = sub(E, add(brokerCash, cashTimesClose));
    identities.push({ name: 'base ending cash = base cash + foreign cash x close, to the penny', ok: withinHalfPenny(baseRounding),
      detail: `${str(brokerCash)} + ${str(cashTimesClose)} = ${str(add(brokerCash, cashTimesClose))}; ending ${str(E)}` });
    const explanation = add(add(qtyEffect, valueRounding), baseRounding);
    const residual = sub(difference, qtyEffect);
    const part3Ok = !unvalued && identities.every((i) => i.ok) && withinHalfPenny(residual);
    out.part3 = {
      ok: part3Ok, baseEndingCash: str(E), part2Figure: str(part2Figure), unrealized: str(unrealized), difference: str(difference), residual: str(residual),
      explanation: { quantityEffect: str(qtyEffect), fxValueRounding: str(valueRounding), baseCashRounding: str(baseRounding), total: str(explanation) },
      identities,
    };
    if (!part3Ok) {
      const failed = identities.filter((i) => !i.ok).map((i) => i.name);
      issue('mismatch', 'part3_revaluation', name, `Part 3: difference ${str(difference)} less the FX Balances quantity effect ${str(qtyEffect)} leaves ${str(residual)}, not under half a penny${failed.length ? ` (failed: ${failed.join('; ')})` : ''}.`);
    }

    // ---- Holdings: quantities, both directions
    const hh = new Map(fig.holdings.map((h) => [h.assetId, h]));
    const seen = new Set<string>();
    for (const p of c.positions) {
      const asset = resolveImportTicker(p.symbol, input.assets, input.aliases);
      const h = asset ? hh.get(asset.id) : undefined;
      if (asset) seen.add(asset.id);
      const ok = !!asset && !!h && eq(dec(h.quantity), dec(p.quantity)) && (asset.currency ?? '').toUpperCase() === p.currency;
      out.holdings.push({ symbol: p.symbol, ticker: h?.ticker ?? asset?.ticker ?? null, holdingsHub: h?.quantity ?? '0', broker: p.quantity, ok });
      if (!ok) {
        issue('mismatch', 'holding_quantity', name, !asset
          ? `Holdings: IBKR position ${p.symbol} does not resolve to a HoldingsHub asset.`
          : (asset.currency ?? '').toUpperCase() !== p.currency
            ? `Holdings: ${p.symbol} is ${p.currency} at IBKR but ${asset.currency} in HoldingsHub.`
            : `Holdings: ${p.symbol} HoldingsHub ${h?.quantity ?? '0'} vs IBKR ${p.quantity}.`);
      }
    }
    for (const h of fig.holdings) {
      if (seen.has(h.assetId)) continue;
      out.holdings.push({ symbol: '', ticker: h.ticker, holdingsHub: h.quantity, broker: '0', ok: false });
      issue('mismatch', 'holding_quantity', name, `Holdings: HoldingsHub holds ${h.quantity} ${h.ticker}, IBKR reports no position.`);
    }
  }
  return finish();
}
