// IBKR automated reconciliation (four-part rule, itemised items, holdings,
// alignment) — broker ingestion step 4, Step 2. Synthetic reports and figures
// only; pure function, no database. docs/BROKER-INGESTION-DESIGN.md §8, §17.

import { describe, it, expect } from 'vitest';
import { reconcileIbkr, ibkrMovements, detectLatePostedItems, v2RowsByAccount, type IbkrReconInput } from '@/lib/ingest/adapters/ibkrReconcile';
import { parseIbkrControlReport } from '@/lib/ingest/adapters/ibkrControlReport';
import { IBKR_APPROVED_ITEMS, IBKR_APPROVED_CASH_ITEMS, withAppApprovals } from '@/lib/ingest/adapters/ibkrReconcilingItems';
import { dec, sum, str } from '@/lib/ingest/decimal';
import { cash, fx, trade, xfer, caLeg, ISA_NO, TRD_NO } from './ibkrFixtures';
import {
  controlBytes, v2Report, V2_ROWS, CONTROL_ACCOUNTS, ANCHOR, FIGURES, RECON_ACCOUNTS, ASSETS, NO_ITEMS,
  D, NOW, PISA, PTRD, ACME, type CtlAccount,
} from './ibkrControlFixtures';

type Over = {
  control?: (a: CtlAccount[]) => void; generated?: string; controlDate?: string;
  rows?: (r: ReturnType<typeof V2_ROWS>) => void; v2From?: string; v2To?: string; v2Generated?: string;
  input?: Partial<IbkrReconInput>; figures?: (f: ReturnType<typeof FIGURES>) => void;
};
function run(o: Over = {}) {
  const accts = CONTROL_ACCOUNTS();
  o.control?.(accts);
  const rows = V2_ROWS();
  o.rows?.(rows);
  const figures = FIGURES();
  o.figures?.(figures);
  return reconcileIbkr({
    control: parseIbkrControlReport(controlBytes(accts, { date: o.controlDate ?? D, ...(o.generated ? { generated: o.generated } : {}) })),
    v2Bytes: v2Report(rows, o.v2From ?? '2026-03-01', o.v2To ?? D, o.v2Generated),
    now: NOW, accounts: RECON_ACCOUNTS, figures, deferred: [], anchor: ANCHOR(), approved: NO_ITEMS,
    assets: ASSETS, aliases: [], ...o.input,
  });
}
const codes = (r: ReturnType<typeof run>) => r.issues.map((i) => `${i.severity}:${i.code}`).sort();
const acct = (r: ReturnType<typeof run>, p: string) => r.accounts.find((a) => a.portfolio === p)!;
const trdCtl = (a: CtlAccount[]) => a.find((x) => x.account === TRD_NO)!;
const isaCtl = (a: CtlAccount[]) => a.find((x) => x.account === ISA_NO)!;

describe('reconcileIbkr: the standard scenario reconciles exactly', () => {
  it('passes all four parts and the holdings, with nothing itemised', () => {
    const r = run();
    expect(r.issues).toEqual([]);
    expect(r.status).toBe('ok');
    const trd = acct(r, 'IBKR TRD STK');
    expect(trd.account).toBe('U…002'); // never the full account number
    expect(trd.part1.currencies.map((c) => [c.currency, c.rebuilt, c.control, c.ok])).toEqual([['GBP', '10', '10', true], ['USD', '78.2', '78.2', true]]);
    expect(trd.part2).toMatchObject({ ok: true, holdingsHub: '70.00', target: '70', explained: '0', expectedPenny: '70.00', residual: '0' });
    expect(trd.part3).toMatchObject({ ok: true, difference: '0' });
    expect(trd.holdings).toEqual([{ symbol: 'ACME', ticker: 'ACME', holdingsHub: '10', broker: '10', ok: true }]);
    const isa = acct(r, 'IBKR ISA STK');
    expect(isa.part1.currencies.map((c) => [c.currency, c.rebuilt, c.control, c.ok])).toEqual([['GBP', '510', '510', true], ['USD', '0', '0', true]]);
    expect(isa.holdings[0]).toMatchObject({ symbol: 'POLB', ticker: 'POLB.L', ok: true }); // the import's own ticker resolution (.L)
    expect(JSON.stringify(r)).not.toMatch(/U1000001|U1000002/);
  });
});

describe('Part 1: currency balances are rebuilt exactly from the broker movements', () => {
  it('detects a broker movement missing from the report (control figure differs by 0.000000001)', () => {
    const r = run({ control: (a) => { trdCtl(a).cash[1].end = '78.200000001'; } });
    expect(codes(r)).toContain('mismatch:part1_currency_balance');
    expect(r.status).toBe('mismatch');
  });
  it('detects a movement the control does not reflect (an extra cash transaction)', () => {
    const r = run({ rows: (x) => { x.trd.CashTxn!.push(cash({ AccountAlias: 'SYNTH-TRD', 'Date/Time': D, Amount: '-0.01', CurrencyPrimary: 'GBP', FXRateToBase: '1', Type: 'Other Fees', Description: 'fee' })); } });
    expect(codes(r)).toContain('mismatch:part1_currency_balance');
  });
  it('uses the control report\'s own starting cash as a second, independent check', () => {
    const r = run({ control: (a) => { trdCtl(a).cash[1].start = '200.01'; } });
    const usd = acct(r, 'IBKR TRD STK').part1.currencies.find((c) => c.currency === 'USD')!;
    expect(usd).toMatchObject({ rebuilt: '78.2', startPlusDate: '78.21', ok: false });
  });
  it('detects an anchor that does not lead to the control figure (a movement between anchor and D is missing)', () => {
    const r = run({ input: { anchor: { ...ANCHOR(), balances: { [PISA]: { GBP: '500' }, [PTRD]: { GBP: '10', USD: '199' } } } } });
    expect(codes(r)).toContain('mismatch:part1_currency_balance');
  });
  it('a currency without a Cash Report row counts as zero only when the movements confirm it', () => {
    const ok = run();
    expect(acct(ok, 'IBKR ISA STK').part1.currencies.find((c) => c.currency === 'USD')!.ok).toBe(true);
    const bad = run({ rows: (x) => { x.isa.CashTxn![0].Amount = '12.6'; } }); // 0.10 USD left, but no USD row
    expect(codes(bad)).toContain('mismatch:part1_currency_balance');
  });
  it('rounds the foreign leg of a currency conversion to 8 decimals, as IBKR settles it', () => {
    const v = v2RowsByAccount(v2Report({ isa: { Trades: [trade({ AccountAlias: 'SYNTH-ISA', Symbol: 'GBP.USD', AssetClass: 'CASH', DateTime: `${D};17:00:00`, Quantity: '0.00063691', TradePrice: '1.35341211', NetCash: '0', IBCommission: '0' })] }, trd: {} })).accounts.get(ISA_NO)!;
    const m = ibkrMovements(v, 'GBP', new Set(['USD']), '2026-03-30', D).movements;
    expect(m.map((x) => [x.currency, str(x.amount)])).toEqual([['GBP', '0.00063691'], ['USD', '-0.000862']]); // -0.0008620017069801 -> 8 dp
  });
  it('refuses what is not evidenced, but only inside the reconciliation span', () => {
    const commission = (date: string) => (x: ReturnType<typeof V2_ROWS>) => { x.isa.Trades!.push(trade({ AccountAlias: 'SYNTH-ISA', Symbol: 'GBP.USD', AssetClass: 'CASH', DateTime: `${date};12:00:00`, Quantity: '100', TradePrice: '1.3', NetCash: '0', IBCommission: '-1.5', TradeID: '3001' })); };
    expect(codes(run({ rows: commission('2026-03-10') }))).toEqual([]); // before the anchor: not read
    expect(codes(run({ rows: commission(D) }))).toContain('mismatch:movement_not_supported');
    expect(codes(run({ rows: (x) => { x.isa.Trades!.push(trade({ AccountAlias: 'SYNTH-ISA', Symbol: 'EUR.USD', AssetClass: 'CASH', DateTime: `${D};12:00:00`, IBCommission: '0', TradeID: '3002' })); } }))).toContain('mismatch:movement_not_supported');
    expect(codes(run({ rows: (x) => { x.trd.Transfers = [xfer({ DateTime: `${D};09:00:00`, CashTransfer: '5' })]; } }))).toContain('mismatch:movement_not_supported');
    expect(codes(run({ rows: (x) => { x.trd.CA = [caLeg({ AccountAlias: 'SYNTH-TRD', 'Date/Time': `${D};20:25:00`, Proceeds: '3' }), caLeg({ AccountAlias: 'SYNTH-TRD', 'Date/Time': `${D};20:25:00`, Proceeds: '0', Quantity: '10' })]; } }))).toContain('mismatch:movement_not_supported');
  });
  it('cannot attribute a foreign trade when the account has two foreign currencies', () => {
    const r = run({ rows: (x) => { x.trd.CashTxn!.push(cash({ AccountAlias: 'SYNTH-TRD', 'Date/Time': '2026-03-05', CurrencyPrimary: 'EUR', Amount: '1', FXRateToBase: '0.85' })); } });
    expect(codes(r)).toContain('mismatch:movement_not_supported');
  });
});

describe('Part 2: base-currency cash to the penny, with itemised items', () => {
  it('detects a HoldingsHub difference of one penny', () => {
    const r = run({ figures: (f) => { f[PTRD].engineCash = [{ currency: 'GBP', balance: 70.01 }]; f[PTRD].exactCash = { GBP: '70.01' }; } });
    expect(codes(r)).toEqual(['mismatch:part2_base_cash']);
    expect(acct(r, 'IBKR TRD STK').part2).toMatchObject({ ok: false, holdingsHub: '70.01', expectedPenny: '70.00', residual: '0.01' });
  });
  it('detects a broker cost basis that differs (Part 2 and Part 3 both fail)', () => {
    const r = run({ control: (a) => { trdCtl(a).fx[1].costBasis = '-60.02'; } });
    expect(codes(r)).toEqual(['mismatch:part2_base_cash', 'mismatch:part3_revaluation']);
  });
  it('records a sub-penny residual without failing (the agreed resolution is the penny)', () => {
    const r = run({ figures: (f) => { f[PTRD].exactCash = { GBP: '69.999999161' }; } });
    expect(r.status).toBe('ok');
    expect(acct(r, 'IBKR TRD STK').part2!.residual).toBe('-0.000000839');
  });
  it('applies approved standing items exactly, and only to their own portfolio', () => {
    const approved = { ...NO_ITEMS, cash: [{ id: 'x', portfolio: 'IBKR TRD STK', kind: 'adr_fee_valuation' as const, date: '2025-01-01', amount: '-0.277261', method: 'm', references: 'r', approved: 'test' }] };
    const r = run({ input: { approved }, figures: (f) => { f[PTRD].engineCash = [{ currency: 'GBP', balance: 69.72 }]; f[PTRD].exactCash = { GBP: '69.722739' }; } });
    expect(r.status).toBe('ok');
    expect(acct(r, 'IBKR TRD STK').part2).toMatchObject({ explained: '-0.277261', expected: '69.722739', residual: '0' });
    expect(acct(r, 'IBKR ISA STK').part2!.items).toEqual([]);
    expect(codes(run({ input: { approved } }))).toEqual(['mismatch:part2_base_cash']); // the item must be explained by HoldingsHub's figure
  });
  it('the approved IBKR items total exactly -0.2772609 (ADR fees -0.2812609 = the approved -0.281261 to 6 dp, plus 0.004000)', () => {
    expect(str(sum(IBKR_APPROVED_CASH_ITEMS.filter((i) => i.kind === 'adr_fee_valuation').map((i) => dec(i.amount))))).toBe('-0.2812609');
    expect(str(sum(IBKR_APPROVED_CASH_ITEMS.map((i) => dec(i.amount))))).toBe('-0.2772609');
    expect(IBKR_APPROVED_CASH_ITEMS.every((i) => i.portfolio === 'IBKR TRD STK')).toBe(true);
  });
  it('a deferred FXM day on or before D is a timing item at its exact amount', () => {
    const deferred = [{ portfolioId: PTRD, date: D, type: 'FXM', reason: 'fxm_not_final', cashValue: 0.123456, label: `FXM ${D}` }];
    const r = run({ input: { deferred }, figures: (f) => { f[PTRD].engineCash = [{ currency: 'GBP', balance: 69.88 }]; f[PTRD].exactCash = { GBP: '69.876544' }; } });
    expect(r.status).toBe('ok');
    expect(acct(r, 'IBKR TRD STK').part2!.items).toEqual([expect.objectContaining({ kind: 'timing_deferred_fxm', amount: '-0.123456' })]);
    // without HoldingsHub actually missing it, the timing item does not explain anything: mismatch
    expect(codes(run({ input: { deferred } }))).toEqual(['mismatch:part2_base_cash']);
  });
  it('no other deferred row on or before D is allowed; one after D is not counted', () => {
    const late = [{ portfolioId: PTRD, date: D, type: 'DIV', reason: 'after_complete_through', cashValue: 1, label: 'DIV' }];
    expect(codes(run({ input: { deferred: late } }))).toContain('mismatch:deferred_row_on_or_before_date');
    const after = [{ portfolioId: PTRD, date: '2026-04-01', type: 'FXM', reason: 'after_complete_through', cashValue: 1, label: 'FXM' }];
    expect(run({ input: { deferred: after } }).status).toBe('ok');
  });
  it('refuses cash in another currency in an IBKR portfolio, and an engine figure that is not the unrounded figure rounded', () => {
    expect(codes(run({ figures: (f) => { f[PTRD].engineCash.push({ currency: 'USD', balance: 1 }); } }))).toContain('mismatch:non_base_cash');
    expect(codes(run({ figures: (f) => { f[PTRD].exactCash = { GBP: '70.006' }; } }))).toContain('invalid:engine_cross_check');
  });
});

describe('Part 4: items detected from the broker\'s records (late-posted Forex P/L, the ADR-fee mechanism)', () => {
  const adrFee = (x: ReturnType<typeof V2_ROWS>) => {
    x.trd.CashTxn!.push(cash({ AccountAlias: 'SYNTH-TRD', Type: 'Other Fees', 'Date/Time': '2026-03-27;20:20:00', Amount: '-1.25', FXRateToBase: '0.74535', CurrencyPrimary: 'USD', Description: 'OTLY ADR Fee USD 0.05 PER SHARE - FEE' }));
    x.trd.ForexPL!.push(fx({ AccountAlias: 'SYNTH-TRD', ReportDate: D, DateTime: '2026-03-27;20:20:00', ActivityDescription: 'OTLY ADR Fee USD 0.05 PER SHARE - FEE', Quantity: '-1.25', Proceeds: '0.9343', Cost: '-0.934637', 'RealizedP/L': '-0.000337', Code: 'C' }));
  };
  // The fee is before the anchor in cash (the anchor already includes it), posted in Forex P/L on D.
  it('computes the item exactly (Amount x CashTxn rate + proceeds) and pauses until approved', () => {
    const r = run({ rows: adrFee, figures: (f) => { f[PTRD].exactCash = { GBP: '70.0026125' }; } });
    expect(r.status).toBe('new_item');
    expect(codes(r)).toEqual(['new_item:new_reconciling_item']);
    expect(r.newItems).toEqual([expect.objectContaining({ kind: 'late_fx_posting', amount: '0.0026125', date: '2026-03-27', approved: false })]);
    expect(acct(r, 'IBKR TRD STK').part2).toMatchObject({ ok: true, explained: '0.0026125' });
  });
  it('an item already approved is explained without pausing', () => {
    const approved = { ...NO_ITEMS, cash: [{ id: 'fee', portfolio: 'IBKR TRD STK', kind: 'adr_fee_valuation' as const, date: '2026-03-27', amount: '0.0026125', method: 'm', references: 'r', approved: 'test' }] };
    const r = run({ rows: adrFee, input: { approved }, figures: (f) => { f[PTRD].exactCash = { GBP: '70.0026125' }; } });
    expect(r.status).toBe('ok');
    expect(r.newItems).toEqual([]);
  });
  it('an item approved in the app is bound to the exact detection: id, date, amount and portfolio (Step 4)', () => {
    const fig = (f: any) => { f[PTRD].exactCash = { GBP: '70.0026125' }; };
    const item = { kind: 'late_fx_posting' as const, portfolio: 'IBKR TRD STK', detectedId: 'OTLY ADR Fee USD 0.05 PER SHARE - FEE 2026-03-27', date: '2026-03-27', amount: '0.0026125',
      method: 'm', references: 'r', reconciliationDate: D, fingerprint: 'f'.repeat(64) };
    const ok = run({ rows: adrFee, input: { approved: withAppApprovals(NO_ITEMS, [{ approvedAt: 't', item }]) }, figures: fig });
    expect(ok.status).toBe('ok');
    expect(ok.newItems).toEqual([]);
    for (const wrong of [{ detectedId: 'OTHER FEE 2026-03-27' }, { amount: '0.0026126' }, { date: '2026-03-26' }, { portfolio: 'IBKR ISA STK' }]) {
      const r = run({ rows: adrFee, input: { approved: withAppApprovals(NO_ITEMS, [{ approvedAt: 't', item: { ...item, ...wrong } }]) }, figures: fig });
      expect(r.status).not.toBe('ok');
      expect(codes(r)).toContain('new_item:new_reconciling_item');
    }
  });
  it('an app-approved FX quantity value replaces the earlier one; any other value is still a change (Step 4)', () => {
    const earlier = { ...NO_ITEMS, fxQuantity: [{ portfolio: 'IBKR TRD STK', currency: 'USD', discrepancy: '0.000001', recordedFor: D, approved: 'test' }] };
    const fx = (discrepancy: string) => ({ kind: 'fx_quantity' as const, portfolio: 'IBKR TRD STK', currency: 'USD', discrepancy, previous: '0.000001', reconciliationDate: D, fingerprint: 'e'.repeat(64) });
    expect(codes(run({ input: { approved: earlier } }))).toContain('new_item:fx_quantity_changed');
    expect(run({ input: { approved: withAppApprovals(earlier, [{ approvedAt: 't', item: fx('0') }]) } }).status).toBe('ok');
    expect(codes(run({ input: { approved: withAppApprovals(earlier, [{ approvedAt: 't', item: fx('0.0000001') }]) } }))).toContain('new_item:fx_quantity_changed');
  });
  it('a late-posted line that matches no cash transaction cannot be itemised: mismatch', () => {
    const r = run({ rows: (x) => { adrFee(x); x.trd.CashTxn!.pop(); }, figures: (f) => { f[PTRD].exactCash = { GBP: '70' }; } });
    expect(codes(r)).toContain('mismatch:late_fx_posting_unexplained');
  });
  it('late-posted trade lines (overnight sessions) are not items; lines posted before the approved items\' date are not rescanned', () => {
    const v = v2RowsByAccount(v2Report({ isa: {}, trd: { ForexPL: [fx({ AccountAlias: 'SYNTH-TRD', ReportDate: D, DateTime: '2026-03-30;20:26:00', ActivityDescription: 'STK: 5 ACME', Quantity: '-60', Proceeds: '48', Cost: '-48', Code: 'O' })] } })).accounts.get(TRD_NO)!;
    expect(detectLatePostedItems(v, '2026-02-28', D)).toEqual({ items: [], unexplained: [] });
    const r = run({ rows: adrFee, input: { approved: { ...NO_ITEMS, cashItemsCompleteThrough: D } }, figures: (f) => { f[PTRD].exactCash = { GBP: '70' }; } });
    expect(r.newItems).toEqual([]);
  });
});

describe('Part 3: revaluation explained exactly; the FX Balances quantity item', () => {
  const discrepancy = (a: CtlAccount[]) => { // FX Balances quantity 0.000006021 above the Cash Report, as observed on the genuine TRD account
    const t = trdCtl(a); t.fx[1] = { ...t.fx[1], quantity: '78.200006021', value: '62.560005', unrealized: '2.560005' };
  };
  const approvedFx = { ...NO_ITEMS, fxQuantity: [{ portfolio: 'IBKR TRD STK', currency: 'USD', discrepancy: '0.000006021', recordedFor: '2026-03-30', approved: 'test' }] };
  it('explains the difference by quantity discrepancy x close plus IBKR\'s stated rounding, and records it', () => {
    const r = run({ control: discrepancy, input: { approved: approvedFx } });
    expect(r.status).toBe('ok');
    const t = acct(r, 'IBKR TRD STK');
    expect(t.part3).toMatchObject({ ok: true, difference: '-0.000005', explanation: { quantityEffect: '-0.0000048168', fxValueRounding: '-0.0000001832', baseCashRounding: '0', total: '-0.000005' } });
    expect(t.fxQuantity).toEqual([expect.objectContaining({ currency: 'USD', discrepancy: '0.000006021', effect: '-0.0000048168', approved: true, changed: false })]);
  });
  it('any change in the discrepancy pauses, also against the previous run\'s recorded value', () => {
    expect(codes(run({ control: discrepancy, input: { approved: approvedFx, previousFxQuantity: { 'IBKR TRD STK|USD': '0.000005521' } } }))).toEqual(['new_item:fx_quantity_changed']);
    expect(codes(run({ input: { approved: approvedFx } }))).toEqual(['new_item:fx_quantity_changed']); // disappearing is a change too
  });
  it('a discrepancy on an account or currency without an approved item pauses', () => {
    expect(codes(run({ control: discrepancy }))).toEqual(['new_item:fx_quantity_not_approved']);
  });
  it('fails when IBKR\'s own identities do not hold (value, unrealised, base ending cash)', () => {
    expect(codes(run({ control: (a) => { trdCtl(a).fx[1].value = '62.561'; trdCtl(a).fx[1].unrealized = '2.561'; } }))).toEqual(['mismatch:part3_revaluation']);
    expect(codes(run({ control: (a) => { trdCtl(a).fx[1].unrealized = '2.560001'; } }))).toEqual(['mismatch:part3_revaluation']);
    expect(codes(run({ control: (a) => { trdCtl(a).base.end = '72.560000001'; } }))).toEqual(['mismatch:part3_revaluation']);
  });
  it('foreign cash without an FX Balances row cannot be valued', () => {
    const r = run({ control: (a) => { trdCtl(a).fx = [trdCtl(a).fx[0]]; } });
    expect(codes(r)).toContain('mismatch:part3_unvalued_currency');
  });
  it('an FX Balances row for the base currency must agree with the Cash Report', () => {
    expect(codes(run({ control: (a) => { trdCtl(a).fx[0].quantity = '10.01'; } }))).toContain('invalid:control_base_fx_row');
  });
});

describe('Holdings: every open position equals HoldingsHub, both ways', () => {
  it('detects a quantity difference, a missing position, an extra holding, an unknown symbol and a currency difference', () => {
    expect(codes(run({ control: (a) => { trdCtl(a).positions[0].quantity = '11'; } }))).toEqual(['mismatch:holding_quantity']);
    expect(codes(run({ figures: (f) => { f[PTRD].holdings = []; } }))).toEqual(['mismatch:holding_quantity']);
    expect(codes(run({ figures: (f) => { f[PISA].holdings.push({ ticker: 'ACME', assetId: ACME, currency: 'USD', quantity: '1' }); } }))).toEqual(['mismatch:holding_quantity']);
    expect(codes(run({ control: (a) => { isaCtl(a).positions.push({ symbol: 'ZZZ', currency: 'USD', quantity: '1' }); } }))).toEqual(['mismatch:holding_quantity']);
    expect(codes(run({ control: (a) => { trdCtl(a).positions[0].currency = 'EUR'; } }))).toEqual(['mismatch:holding_quantity']);
  });
  it('resolves an IBKR symbol through an explicit alias, as the import does', () => {
    const r = run({ control: (a) => { trdCtl(a).positions[0].symbol = 'ACME.US'; }, input: { aliases: [{ alias: 'ACME.US', asset_id: ACME }] } });
    expect(r.status).toBe('ok');
  });
});

describe('Freshness, date alignment and account identity', () => {
  it.each([
    ['control date after the v2 end', { controlDate: D, v2To: '2026-03-30' }, 'not_aligned:control_after_v2'],
    ['control date before the last reconciled date', { input: { anchor: { ...ANCHOR(), date: '2026-04-01' } } }, 'not_aligned:control_before_anchor'],
    ['reports generated on different IBKR days', { v2Generated: '2026-03-31;23:00:00' }, 'not_aligned:generated_different_days'],
    ['control not generated today', { generated: '2026-03-31;23:00:00', v2Generated: '2026-03-31;22:00:00' }, 'not_aligned:control_not_today'],
    ['control generated in the future', { generated: '2026-04-01;11:00:01' }, 'invalid:generated_in_future'],
    ['control date not before today', { input: { now: new Date('2026-04-01T03:00:00Z') } }, 'not_aligned:control_date_not_before_today'],
    ['v2 report does not reach the anchor', { v2From: '2026-03-31', input: { anchor: { ...ANCHOR(), date: '2026-03-29' }, approved: { ...NO_ITEMS, cashItemsCompleteThrough: '2026-03-30' } } }, 'invalid:v2_does_not_reach_anchor'],
    ['v2 report does not reach the item scan', { input: { approved: { ...NO_ITEMS, cashItemsCompleteThrough: '2026-01-31' } } }, 'invalid:v2_does_not_reach_items'],
    ['control lists another account', { control: (a: CtlAccount[]) => { a[0].account = 'U1000009'; } }, 'invalid:control_accounts'],
  ])('%s', (_n, over, expected) => {
    const r = run(over as Over);
    expect(codes(r)).toContain(expected);
    expect(r.accounts).toEqual([]); // nothing is compared when the reports are not aligned
  });
  it('a functional currency other than the portfolio base currency is refused', () => {
    expect(codes(run({ control: (a) => { trdCtl(a).functional = 'USD'; } }))).toContain('invalid:base_currency');
  });
  it('the approved IBKR items are the defaults used in production', () => {
    expect(IBKR_APPROVED_ITEMS.cashItemsCompleteThrough).toBe('2026-09-25');
    expect(IBKR_APPROVED_ITEMS.fxQuantity).toEqual([expect.objectContaining({ portfolio: 'IBKR TRD STK', currency: 'USD', discrepancy: '0.000006021' })]);
  });
});
