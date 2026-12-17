// Shared transaction import: CSV text -> validated rows -> transactions.
//
// Moved verbatim (broker ingestion Phase 1, batch 1; docs/BROKER-INGESTION-
// DESIGN.md §11) out of src/app/api/import-transactions/route.ts so the same
// validation, cash-leg resolution, row building, created_at ordering, insert
// and transfer recording can later serve native broker imports too. NO
// behaviour change: the route still authenticates, builds the service-role
// client, reads the uploaded file and turns the result returned here into
// its HTTP response. The only edits to the moved code are mechanical:
//   - NextResponse.json(body, init) -> respond(body, init), which returns
//     { status, body } for the route to send;
//   - session.user.id -> userId (the authenticated caller, supplied by the
//     route; every portfolio lookup stays scoped to it);
//   - the moved request-handling block is indented one level less.
// Proven by tests/import/import-route.equivalence.spec.ts (snapshots recorded
// before the move) and tests/import/import-route.characterisation.spec.ts.
//
// SECURITY: `supabase` must be the service-role client, which bypasses RLS.
// Callers must pass the AUTHENTICATED user's id as `userId`; it is the only
// thing that scopes portfolio matching and transfer persistence to that user.

import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import { DateTime } from 'luxon';
import { resolveRowCashLeg, shouldApplyCashLegGate, resolveUngatedCashValue, CASH_LEG_TRANSACTION_TYPES } from '@/lib/cashLeg';
import { findUnresolvedTickerRows } from '@/lib/unresolvedTickers';
import { indexPortfoliosByName, matchPortfolioByName } from '@/lib/portfolioNameMatch';
import { splitTickersForLookup } from '@/lib/newTickerLookupCap';
import {
  filterTickersNeedingCreation,
  type ManualTickerMetadata,
  type ResolvedNewAssetMeta,
} from '@/lib/manualAssetMetadata';
import { resolveImportTicker, type ImportAsset, type ImportAssetAlias } from '@/lib/assetResolution';
import { resolveImportReferenceData } from '@/lib/importReferenceData';
import { processImportedTransfers, isCashTicker } from '@/lib/transferImportIntegration';
import { resolveConfirmTickerMeta } from '@/lib/confirmTickerMetaResolution';
import { enrichNewAssetDomain } from '@/lib/newAssetDomainEnrichment';
import { fetchCompanyWeburlFromFinnhub } from '@/lib/logo';
import type { SupabaseClient } from '@supabase/supabase-js';
import { selectAll, toPlainDate } from '@/lib/ingest/commit';
import {
  computeCsvWarnings, warningFingerprint, describeWarning, indexExisting, commitExpectations,
  type CandidateRow, type CsvWarning, type CsvInfo, type CsvDuplicateIndex, type ExistingTransaction,
} from '@/lib/csvDuplicateWarnings';

// Best-effort corporate-domain discovery for a brand-new asset (see the
// insert loop below and src/lib/newAssetDomainEnrichment.ts). Applied
// per-ticker in parallel (via Promise.all) rather than summed, so this is
// the most Confirm & Import is ever slowed by domain discovery, regardless
// of how many new tickers are in one import — never fails it either way.
//
// 1200ms, not PER_LOOKUP_TIMEOUT_MS's 3000ms: measured real Finnhub
// stock/profile2 round trips (2026-09-14, from this LXC) at ~100-230ms
// whether a company profile was found or not — a genuinely unresponsive
// provider is the only realistic way this cap is ever hit, and a financial
// import confirming should not visibly pause for 3s over an optional,
// non-financial enrichment step. 1200ms keeps ~5-10x headroom over observed
// real-world latency while bounding the rare worst case much tighter.
const DOMAIN_DISCOVERY_TIMEOUT_MS = 1200;

// ---------- Utilities ----------
export function safe<T>(v: T): T {
  // Ensure only JSON-serializable data is returned
  return JSON.parse(JSON.stringify(v));
}

// Limit long external calls (Yahoo) to avoid hanging previews
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)),
  ]);
}

// resolveRowCashLeg / shouldApplyCashLegGate live in src/lib/cashLeg.ts —
// shared with any other call site that needs the same FX-safe cash-leg
// resolution (see that file for the type-by-type rationale).

// dynamic import of yahoo-finance2 so module load failures don't crash the route
async function fetchTickerMeta(inputTicker: string) {
  const mod = await import('yahoo-finance2').catch(() => null);
  const yahoo = (mod?.default ?? mod) as any | null;

  let ticker = inputTicker;
  let name: string | null = null;
  let currency: string | null = null;
  let price_multiplier = 1;

  if (yahoo) {
    try {
      const q = await yahoo.quoteSummary(ticker, { modules: ['price'] });
      name = q.price?.shortName || null;
      currency = q.price?.currency || null;
      if (currency === 'GBp') {
        currency = 'GBP';
        price_multiplier = 0.01;
      }
    } catch {}

    if ((!name || !currency) && !ticker.endsWith('.L')) {
      try {
        const suffix = `${ticker}.L`;
        const q = await yahoo.quoteSummary(suffix, { modules: ['price'] });
        const sName = q.price?.shortName || null;
        const sCurrency = q.price?.currency || null;
        if (sCurrency === 'GBp') {
          currency = 'GBP';
          price_multiplier = 0.01;
        }
        if (sName && sCurrency) {
          ticker = suffix;
          name = sName;
          currency = currency || sCurrency;
        }
      } catch {}
    }
  }

  return { ticker, name, currency, price_multiplier };
}

// ---------- Canonicalization ----------
const VALID_INPUT_TYPES = [
  'buy', 'sell',
  'div', 'dividend',
  'int', 'interest',
  'dep', 'deposit',
  'with', 'withdrawal', 'wit',
  'fee',
  'otr', 'other',
  'tran', 'transfer', 'transfer_in', 'transfer_out', 'tin', 'tot',
  'spl', 'split',
  'fxm',
] as const;

type CanonicalType = 'BUY' | 'SELL' | 'DIV' | 'INT' | 'DEP' | 'WIT' | 'FEE' | 'OTR' | 'TIN' | 'TOT' | 'SPL' | 'FXM';

function canonicalizeType(raw: string): CanonicalType | 'TRANSFER_GENERIC' {
  const t = (raw || '').toString().trim().toLowerCase();
  if (t === 'buy') return 'BUY';
  if (t === 'sell') return 'SELL';
  if (t === 'div' || t === 'dividend') return 'DIV';
  if (t === 'int' || t === 'interest') return 'INT';
  if (t === 'dep' || t === 'deposit') return 'DEP';
  if (t === 'with' || t === 'withdrawal' || t === 'wit') return 'WIT';
  if (t === 'fee') return 'FEE';
  if (t === 'otr' || t === 'other') return 'OTR';
  if (t === 'tin' || t === 'transfer_in') return 'TIN';
  if (t === 'tot' || t === 'transfer_out') return 'TOT';
  if (t === 'spl' || t === 'split') return 'SPL';
  if (t === 'fxm') return 'FXM';
  if (t === 'tran' || t === 'transfer') return 'TRANSFER_GENERIC';
  return 'OTR';
}

// C17: user-facing reason for an SPL row whose ratio (CSV quantity) is <= 0.
const SPL_RATIO_REASON = 'Invalid split ratio: SPL quantity must be greater than 0.';

// C3: DIV/INT/DEP always ADD cash — the type sets the direction and the cash
// engine uses abs(cash_value), so a negative value would silently become an
// inflow. Such rows are rejected here instead. Negative WIT/FEE (the sign
// agrees with the type's direction) and signed OTR stay allowed; zero is
// allowed for every type.
const NO_NEGATIVE_CASH_TYPES = new Set<CanonicalType | 'TRANSFER_GENERIC'>(['DIV', 'INT', 'DEP']);

function negativeCashReason(type: string, cashValue: number): string {
  return (
    `Negative cash_value (${cashValue}) is not allowed for ${type} rows: ${type} always adds cash. ` +
    'Record a negative adjustment as OTR, or as WIT for money leaving the account.'
  );
}

// C4: a FEE is only accepted on a CASH.* ticker. A FEE on a security moves no
// cash, and the holdings engine would deduct its `fee` column (asset
// currency) from realised P&L without conversion. Such rows are rejected
// here; security-related charges are recorded as OTR instead.
function securityFeeReason(ticker: string): string {
  return (
    `FEE rows must use a CASH.* ticker (for example CASH.GBP), not ${ticker}: a FEE on a security ` +
    'is not supported. Record a charge relating to a security as OTR with a negative cash_value.'
  );
}

// ---------- CSV row schema ----------
const transactionSchema = z.object({
  portfolio: z.string().min(1)
    .refine((v) => (v || '').toString().trim().length >= 3, { message: 'portfolio must be at least 3 non-space characters' })
    .refine((v) => (v || '').toString().trim().length <= 100, { message: 'portfolio is too long' })
    .transform((v) => v.toString().trim()),
  ticker: z.string().min(1),
  transaction_type: z.string()
    .transform((val) => val.trim().toLowerCase())
    .refine((val) => VALID_INPUT_TYPES.includes(val as any), { message: 'Invalid transaction_type' }),
  date_time: z.string().transform((val, ctx) => {
    const dt = DateTime.fromISO(val, { zone: 'Europe/London' });
    if (!dt.isValid) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid date_time: ${val}` });
      return z.NEVER;
    }
    return dt.toISODate(); // store YYYY-MM-DD
  }),
  quantity: z.coerce.number(),
  price: z.coerce.number(),
  fee: z.union([z.coerce.number(), z.literal('')]).transform((val) => (val === '' ? 0 : val)),
  // C15: blank means "not supplied" (null); an explicit 0 stays 0. The blank
  // check must come first: z.coerce.number() accepts '' and returns 0.
  fxrate: z.union([z.literal('').transform(() => null), z.coerce.number()]),
  // prefer cash_value header only (no fallback to settle_value)
  cash_value: z.union([z.literal('').transform(() => null), z.coerce.number()]),
  notes: z.string().optional(),
});

// ---------- Normalizers ----------
function normalizeTicker(input: string): string {
  return input?.toString().trim().replace(/^['"]+|['"]+$/g, '').toUpperCase();
}

function stripHidden(v: string) {
  return v.replace(/[\u200B-\u200D\uFEFF\u2060]/g, '').replace(/\u00A0/g, ' ');
}

function normalizeNameForLookup(v?: string) {
  if (!v) return '';
  return stripHidden(v)
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// ---------- Shared import entry point ----------
/** The multipart form fields the import reads (`confirmedTickers`, `manualTickerMetadata`). */
export type ImportFormFields = { get(name: string): FormDataEntryValue | null };

export type ImportTransactionsInput = {
  /** Service-role client (bypasses RLS) — see SECURITY note above. */
  supabase: SupabaseClient;
  /** The authenticated caller's user id; scopes every portfolio lookup. */
  userId: string;
  /** 'preview' (default) or 'confirm'; any other value behaves as confirm, as before. */
  stage: string;
  /** The uploaded CSV file's text. */
  csvText: string;
  formData: ImportFormFields;
};

export type ImportTransactionsResult = { status: number; body: unknown };

function respond(body: unknown, init?: { status: number }): ImportTransactionsResult {
  return { status: init?.status ?? 200, body };
}

export async function importTransactionsCsv(input: ImportTransactionsInput): Promise<ImportTransactionsResult> {
  const { supabase, userId, stage, csvText, formData } = input;

  // Parse CSV
  let records: any[] = [];
  try {
    records = parseImportCsv(csvText);
  } catch {
    return respond(safe({ message: 'Failed to parse CSV' }), { status: 400 });
  }

  // Fetch portfolios (uses base_currency), assets (include status if you want to block inactive),
  // and asset_aliases (broker/source symbol -> canonical asset, e.g.
  // "CAKE.US" -> the existing "CAKE" asset — see
  // supabase/migrations/20260914160000_create_asset_aliases.sql and
  // src/lib/assetResolution.ts for the resolution order this feeds).
  // Portfolios are explicitly scoped to the caller's own user_id — this
  // client is service-role and bypasses RLS, so without this filter a
  // CSV's portfolio-name matching below would search every user's
  // portfolios, letting one user's import land in another user's
  // portfolio by name-guessing. `assets` and `asset_aliases` are shared
  // reference data and are deliberately NOT scoped by user.
  const [portfoliosResult, assetsResult, assetAliasesResult] = await Promise.all([
    supabase.from('portfolios').select('id, name, base_currency, import_name, ingest_baseline').eq('user_id', userId),
    // include resolved_ticker so we can match CSVs against both ticker and resolved_ticker
    supabase.from('assets').select('id, ticker, currency, status, resolved_ticker'),
    supabase.from('asset_aliases').select('alias, asset_id'),
  ]);

  // Fail closed: a failed reference-data fetch must NEVER be silently
  // downgraded to an empty result — see src/lib/importReferenceData.ts
  // for why (the CAKE.US intermittent-preview investigation). Abort the
  // whole request rather than partially proceeding with a default empty
  // array for whichever query failed.
  // portfolios' generic is deliberately left as `any` here, matching its
  // prior implicit typing: this file's existing portfoliosById fallback
  // (`|| { currency: null }`, below) already assumes a loosely-typed
  // portfolio shape in a couple of places, and tightening it is a
  // separate, unrelated type-safety cleanup — not part of this fix.
  const referenceData = resolveImportReferenceData<any, ImportAsset, ImportAssetAlias>(
    portfoliosResult,
    assetsResult,
    assetAliasesResult
  );
  if (!referenceData.ok) {
    console.error('Import reference-data fetch failed:', {
      portfoliosError: portfoliosResult.error ?? null,
      assetsError: assetsResult.error ?? null,
      assetAliasesError: assetAliasesResult.error ?? null,
    });
    return respond(
      safe({ message: 'Failed to load reference data for import. Please retry.' }),
      { status: 500 }
    );
  }
  const { portfolios, assets, aliases } = referenceData;

  // C18: the user's own portfolios, keyed by trimmed, lower-cased effective
  // import name (import_name when set, else the display name).
  const portfoliosByName = indexPortfoliosByName<{ id: string; name: string | null; import_name?: string | null }>(portfolios ?? []);
  const availablePortfolios = (portfolios ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    normalized: normalizeNameForLookup(p.name),
  }));

  // Validation of every row (moved verbatim into validateImportRecords in
  // ingestion step 2, batch 2c, so native broker reports reuse it unchanged).
  let validation: ImportValidation;
  try {
    validation = validateImportRecords(records, portfoliosByName, assets ?? [], aliases);
  } catch (err: any) {
    console.error('Cleaning loop error:', err);
    return respond(safe({ message: 'Server error during import', error: String(err) }), { status: 500 });
  }
  const { cleaned, errors, ignoredRows, invalidSplitRows, seenNewTickers } = validation;

  // Map portfolios by id with base_currency exposed as `currency`
  const portfoliosById = Object.fromEntries(
    (portfolios ?? []).map((p) => [p.id, { name: (p as any).name, currency: (p as any).base_currency ?? null }])
  );

  // Batch 5: each portfolio's verified baseline (natively managed portfolios
  // only); a CSV row dated after it is a warning (§9).
  const baselines: Record<string, string | null> = Object.fromEntries(
    (portfolios ?? []).map((p) => [p.id, (p as any).ingest_baseline ?? null])
  );

  // -------- Preview stage --------
  if (stage === 'preview') {
    const { newTickers, omittedNewTickers } = await lookupNewTickers(seenNewTickers);

    // Batch 5: duplicate warnings (preview only shows them; which rows import
    // is unchanged). Fails closed: no preview without the check.
    let dupCheck: DuplicateCheck;
    try {
      dupCheck = await loadDuplicateCheck(supabase, cleaned, assets ?? [], aliases, portfoliosById, baselines, csvText);
    } catch (err) {
      console.error('Import duplicate check failed:', err);
      return respond(safe({ message: 'Failed to check this file for duplicates. Please retry.' }), { status: 500 });
    }

    return respond(safe({
      message: 'Preview complete',
      validCount: cleaned.length,
      invalidCount: errors.length,
      newTickers,
      // Symbols beyond MAX_LOOKUPS — no Yahoo lookup performed for these.
      // Surfaced so a 21st+ new ticker is never a silent surprise; see the
      // UI's retry-workflow explanation for what the user does with this.
      omittedNewTickers,
      errors,
      availablePortfolios,
      warnings: presentWarnings(dupCheck.warnings, portfoliosById),
      warningInfo: dupCheck.info,
      warningFingerprint: dupCheck.fingerprint,
    }));
  }

  // -------- Confirm stage (insert) --------
  // C17: refuse the whole import if any SPL ratio is invalid. This runs
  // before new-asset creation and every other write in this request.
  if (invalidSplitRows.length > 0) {
    const rowList = invalidSplitRows.map((r) => r.row).join(', ');
    return respond(
      safe({
        message:
          `Import aborted — nothing was imported. Invalid split ratio on ` +
          `row${invalidSplitRows.length > 1 ? 's' : ''} ${rowList}: SPL quantity must be greater than 0. ` +
          `Fix the file and import it again.`,
        invalidSplitRows,
        availablePortfolios,
      }),
      { status: 400 }
    );
  }

  // Batch 5: the duplicate warnings are recomputed from current data before
  // anything is written (including new assets) and must be exactly the ones
  // the preview showed: the same file and the same warnings, even when there
  // were none. Acknowledgement is required when there are any.
  const submittedFingerprint = (() => {
    const v = formData.get('warningFingerprint');
    return typeof v === 'string' ? v.trim() : '';
  })();
  if (!submittedFingerprint) {
    return respond(
      safe({
        code: 'preview_required',
        message: 'Nothing was imported: this confirmation does not come from a preview. Select Preview Import, review the result, then confirm.',
        availablePortfolios,
      }),
      { status: 400 }
    );
  }
  let dupCheck: DuplicateCheck;
  try {
    dupCheck = await loadDuplicateCheck(supabase, cleaned, assets ?? [], aliases, portfoliosById, baselines, csvText);
  } catch (err) {
    console.error('Import duplicate check failed:', err);
    return respond(safe({ message: 'Failed to check this file for duplicates. Nothing was imported. Please retry.' }), { status: 500 });
  }
  if (dupCheck.fingerprint !== submittedFingerprint) {
    return respond(
      safe({
        code: 'stale_preview',
        message: STALE_PREVIEW_MESSAGE,
        warnings: presentWarnings(dupCheck.warnings, portfoliosById),
        availablePortfolios,
      }),
      { status: 409 }
    );
  }
  if (dupCheck.warnings.length > 0 && formData.get('acknowledgeWarnings') !== 'true') {
    return respond(
      safe({
        code: 'warnings_not_acknowledged',
        message: `Nothing was imported: this file has ${dupCheck.warnings.length} duplicate warning${dupCheck.warnings.length > 1 ? 's' : ''}. Review them and tick the acknowledgement before confirming.`,
        warnings: presentWarnings(dupCheck.warnings, portfoliosById),
        availablePortfolios,
      }),
      { status: 400 }
    );
  }


  const confirmedTickersRaw = formData.get('confirmedTickers');
  const confirmedTickers = Array.isArray(confirmedTickersRaw)
    ? (confirmedTickersRaw as string[])
    : typeof confirmedTickersRaw === 'string'
      ? JSON.parse(confirmedTickersRaw || '[]')
      : [];

  // Manual metadata fallback (currency, optionally name), keyed by the
  // same normalized ticker string the client confirmed — only ever
  // consulted below for a ticker whose fresh automatic lookup doesn't
  // return a currency. See src/lib/manualAssetMetadata.ts.
  const manualMetadataRaw = formData.get('manualTickerMetadata');
  let manualTickerMetadata: Record<string, ManualTickerMetadata> = {};
  if (typeof manualMetadataRaw === 'string' && manualMetadataRaw.trim()) {
    try {
      const parsed = JSON.parse(manualMetadataRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        manualTickerMetadata = parsed;
      }
    } catch {
      return respond(safe({ message: 'Invalid manualTickerMetadata JSON' }), { status: 400 });
    }
  }

  // Asset creation (moved verbatim into createConfirmedAssets in ingestion
  // step 2, batch 2c, so native broker imports reuse it unchanged).
  const creation = await createConfirmedAssets(supabase, confirmedTickers, manualTickerMetadata, assets ?? []);
  if (creation.status === 'missing') {
    const missing = creation.missing;
    return respond(
      safe({
        message: 'Missing currency for new tickers',
        missingCurrency: missing.map((m) => m.ticker),
        missingCurrencyDetails: missing.map((m) => ({ ticker: m.ticker, reason: m.reason })),
      }),
      { status: 400 }
    );
  }
  const tickerMetas = creation.tickerMetas;

  // Refresh assets map
  const { data: updatedAssets } = await supabase.from('assets').select('id, ticker, currency, resolved_ticker');
  const assetsMap = buildAssetsMap(updatedAssets ?? [], aliases);

  // All-or-nothing ticker-resolution gate: after asset confirmation/creation
  // above, every transaction row must reference a ticker that now resolves
  // to a real asset. If any row doesn't, abort before inserting anything —
  // no FX-cache fetch, no transaction rows built, no insert. Asset rows
  // created in the step above are NOT rolled back by this check (scoped
  // deliberately to transaction-import atomicity only).
  const unresolvedTickerRows = findUnresolvedTickerRows(
    cleaned.map((r) => ({
      rowNum: r.rowNum,
      ticker: normalizeTicker(r.raw.ticker),
      date: r.raw.date_time,
      portfolioId: r.portfolio_id,
    })),
    (ticker) => !!(assetsMap[ticker] || assetsMap[`${ticker}.L`]),
    (portfolioId) => portfoliosById[portfolioId]?.name ?? portfolioId
  );

  if (unresolvedTickerRows.length > 0) {
    return respond(
      safe({
        message:
          `Import aborted: ${unresolvedTickerRows.length} row${unresolvedTickerRows.length > 1 ? 's' : ''} ` +
          `reference a ticker that is not a recognised asset. Confirm or fix these tickers and re-import the same file.`,
        unresolvedTickerRows,
        availablePortfolios,
      }),
      { status: 400 }
    );
  }

  // The local FX cache for every distinct trade date in this import, read
  // once, up front, by the duplicate check above (see loadFxQuotes). This is
  // the ONLY FX lookup this import performs for the cash-leg fallback — no
  // external FX calls are made, matching the local-fx_rates-cache-or-nothing rule.
  const fxQuotesByDate = dupCheck.fxQuotesByDate;

  // Each row gets its own strictly-increasing created_at from this base
  // (see buildFinalRows for why).
  const importBaseTimeMs = Date.now();
  const { finalRows, skippedCashLeg, blankCashSkipCount } =
    buildFinalRows(cleaned, assetsMap, portfoliosById, fxQuotesByDate, importBaseTimeMs);

  if (finalRows.length === 0) {
    return respond(
      safe({ message: 'No transactions to insert', errors, skippedCashLeg, availablePortfolios }),
      { status: 400 }
    );
  }

  // Insert transactions through ingest_commit (Batch 5): one database
  // transaction under the owner's insert lock, exactly the prepared rows
  // (values, created_at and order unchanged), all-or-nothing as before. Under
  // that lock it re-checks the duplicate picture this confirm acknowledged:
  // each row's count of identical existing rows and, for every broker ID in
  // the rows' notes, the count of existing rows with it. If either changed it
  // refuses and inserts no transactions. Assets created above for confirmed
  // new tickers are not rolled back (as for the other refusals after that step).
  const { expectedIdentical, expectedIdMatches } = commitExpectations(finalRows, dupCheck.index);
  const createdTickers = tickerMetas.map((m) => m.ticker).filter((t) => t !== 'GBP');
  let insertedRows: any[] = [];
  try {
    const { data: insertData, error: insertError } = await supabase.rpc('ingest_commit', {
      p_user_id: userId,
      p_rows: finalRows,
      p_expected_identical: expectedIdentical,
      p_expected_id_matches: expectedIdMatches,
    });
    if (insertError) {
      if (isStalePlanError(insertError)) {
        return respond(
          safe({
            code: 'stale_preview',
            message: STALE_COMMIT_MESSAGE + (createdTickers.length > 0
              ? ` The new asset${createdTickers.length > 1 ? 's' : ''} confirmed in this attempt (${createdTickers.join(', ')}) ${createdTickers.length > 1 ? 'were' : 'was'} created before this check and ${createdTickers.length > 1 ? 'remain' : 'remains'}.`
              : ''),
            availablePortfolios,
          }),
          { status: 409 }
        );
      }
      console.error('Import INSERT error:', insertError, { finalRowsCount: finalRows.length, sampleRows: finalRows.slice(0, 3) });
      return respond(
        safe({
          message: 'Insert failed',
          error: insertError.message ?? insertError,
          debug: { finalRowsCount: finalRows.length, sampleRows: finalRows.slice(0, 3) },
        }),
        { status: 500 }
      );
    }
    insertedRows = (insertData as any[] | null) ?? [];
  } catch (err: any) {
    console.error('Import exception:', err, { finalRowsCount: finalRows.length, sampleRows: finalRows.slice(0, 3) });
    return respond(
      safe({
        message: 'Insert exception',
        error: String(err),
        debug: { finalRowsCount: finalRows.length, sampleRows: finalRows.slice(0, 3) },
      }),
      { status: 500 }
    );
  }
  // The API returns at most 1000 rows from a database function (the previous
  // direct insert returned them all). The transactions are already committed;
  // only the list used for transfer recording below is affected, so a
  // shortened list is replaced by the committed rows, read back exactly.
  let readBackError: string | null = null;
  if (insertedRows.length !== finalRows.length) {
    try {
      insertedRows = await readBackInsertedRows(supabase, finalRows);
    } catch (err: any) {
      readBackError = String(err?.message ?? err);
      insertedRows = [];
    }
  }

  // Transfer persistence integration (Phase 2): for any security TOT/TIN
  // rows in this import, create their pending_out/pending_in transfer
  // record and surface any candidate matches. This is a SEPARATE write
  // from the transactions insert above, which has already succeeded and
  // committed — a failure here is reported, never used to roll back or
  // otherwise touch the transaction rows, which remain exactly as
  // imported. A TOT/TIN with no transfer record simply behaves exactly as
  // it always has (today's unchanged legacy behaviour) — untracked, not
  // broken. Live holdings replay and Definition B are not touched by this
  // call; it only ever reads transaction history (to replay a source
  // holding for parcel capture) and writes to the `transfers` table.
  let transferResult: Awaited<ReturnType<typeof processImportedTransfers>> = { created: [], suggestions: {}, errors: [] };
  const assetTickerById: Record<string, string> = {};
  for (const a of (updatedAssets ?? [])) {
    if (a?.id) assetTickerById[a.id] = (a.ticker ?? '').toString();
  }
  if (readBackError) {
    transferResult = { created: [], suggestions: {}, errors: [{ transactionId: 'unknown', error: `Transactions were imported, but they could not be read back for transfer recording: ${readBackError}` }] };
  } else try {
    transferResult = await processImportedTransfers(supabase, insertedRows, assetTickerById, userId);
  } catch (err: any) {
    console.error('Transfer persistence integration error (transactions already committed):', err);
    transferResult = { created: [], suggestions: {}, errors: [{ transactionId: 'unknown', error: String(err) }] };
  }

  const conversionSkipCount = skippedCashLeg.length - blankCashSkipCount;
  const skippedParts = [
    conversionSkipCount > 0
      ? `${conversionSkipCount} row${conversionSkipCount > 1 ? 's' : ''} skipped — no reliable currency conversion`
      : null,
    blankCashSkipCount > 0
      ? `${blankCashSkipCount} row${blankCashSkipCount > 1 ? 's' : ''} skipped — required cash_value was blank`
      : null,
  ].filter(Boolean);
  const skippedNote = skippedParts.length > 0 ? ` ${skippedParts.join('; ')} (see skippedCashLeg).` : '';
  // C16: rows dropped by validation or portfolio matching are reported with
  // the same reason text the preview shows. Reporting only; which rows
  // import is unchanged.
  const rejectedRows = errors.map((e) => ({
    row: e.row as number,
    reason: (e.issues ?? []).map((iss: any) => iss?.message ?? JSON.stringify(iss)).join('; '),
  }));
  const rejectedNote = rejectedRows.length > 0
    ? ` ${rejectedRows.length} row${rejectedRows.length > 1 ? 's' : ''} rejected — failed validation or portfolio matching (see rejectedRows).`
    : '';
  const ignoredNote = ignoredRows.length > 0
    ? ` ${ignoredRows.length} 'GBP' placeholder row${ignoredRows.length > 1 ? 's' : ''} ignored (see ignoredRows).`
    : '';
  const suggestionCount = Object.values(transferResult.suggestions).reduce((n, s) => n + s.length, 0);
  const transferNote = transferResult.created.length > 0
    ? ` ${transferResult.created.length} pending transfer record${transferResult.created.length > 1 ? 's' : ''} recorded` +
      (suggestionCount > 0 ? ` (${suggestionCount} candidate match${suggestionCount > 1 ? 'es' : ''} found — not linked automatically).` : '.')
    : '';
  const transferErrorNote = transferResult.errors.length > 0
    ? ` ${transferResult.errors.length} transfer record${transferResult.errors.length > 1 ? 's' : ''} could not be created — affected rows remain imported but untracked as transfers (see transferResult.errors).`
    : '';

  return respond(safe({
    message: `Imported ${finalRows.length} transaction${finalRows.length > 1 ? 's' : ''}.${rejectedNote}${ignoredNote}${skippedNote}${transferNote}${transferErrorNote}`,
    skippedCashLeg,
    rejectedRows,
    ignoredRows,
    transferResult,
  }));
}

// ---------- Shared by both stages (Batch 5) ----------

// Header lookup helper (case/space-insensitive)
function getField(row: Record<string, any>, name: string) {
  const key = Object.keys(row).find(k => (k || '').toString().trim().toLowerCase() === name);
  return key ? row[key] : undefined;
}

// Sanitize numeric input (strip currency symbols, commas, NBSP)
function cleanNumberString(v: any) {
  if (v == null) return v;
  return v.toString().trim().replace(/[\u00A0\s,£$€¥]/g, '') || '';
}


/**
 * The CSV text as records (moved verbatim out of importTransactionsCsv in
 * ingestion step 2, batch 2c; no behaviour change). Throws when the text is not
 * valid CSV.
 */
export function parseImportCsv(csvText: string): any[] {
  return parse(csvText, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
  });
}

/** What validateImportRecords returns: the rows that passed, and every row that did not, with its reason. */
export type ImportValidation = {
  cleaned: CleanedRow[];
  errors: any[];
  ignoredRows: { row: number; reason: string }[];
  invalidSplitRows: { row: number; ticker: string; reason: string }[];
  seenNewTickers: Set<string>;
};

/**
 * The CSV import's row validation (moved verbatim out of importTransactionsCsv
 * in ingestion step 2, batch 2c; no behaviour change): the row schema, C18
 * portfolio matching, C17, C3, C4, the C16 'GBP' placeholder rule and asset
 * resolution. `records` are csv-parse records (columns: true). Throws only on
 * an unexpected error, which the caller reports as before.
 */
export function validateImportRecords(
  records: any[],
  portfoliosByName: Map<string, any[]>,
  assets: ImportAsset[],
  aliases: ImportAssetAlias[]
): ImportValidation {
  const cleaned: Array<{ raw: any; portfolio_id: string; asset_id: string | null; rowNum: number }> = [];
  const errors: any[] = [];
  // C16: 'GBP' cash placeholder rows are ignored, not rejected. Recorded
  // only so the confirm-stage success response can report them.
  const ignoredRows: { row: number; reason: string }[] = [];
  // C17: SPL rows with a ratio <= 0 (also in `errors`). Any at confirm
  // aborts the whole import before anything is written.
  const invalidSplitRows: { row: number; ticker: string; reason: string }[] = [];
  const seenNewTickers = new Set<string>();

  // Validate + normalize input rows
  for (let i = 0; i < records.length; i++) {
    const row = records[i];
    const rowNum = i + 2;

    const tickerRaw = getField(row, 'ticker') ?? getField(row, 'symbol') ?? '';
    const ticker = normalizeTicker(tickerRaw);
    if (ticker === 'GBP') { // ignore cash placeholder rows if they exist
      ignoredRows.push({ row: rowNum, reason: "'GBP' cash placeholder row; ignored, not imported." });
      continue;
    }

    // Normalization: read cash_value header only (remove fallback to settle_value)
    const normalized = {
      portfolio: (getField(row, 'portfolio') ?? '').toString().trim(),
      ticker,
      transaction_type: (getField(row, 'transaction_type') ?? getField(row, 'type') ?? '').toString(),
      date_time: getField(row, 'date_time') ?? getField(row, 'date') ?? '',
      quantity: cleanNumberString(getField(row, 'quantity') ?? ''),
      price: cleanNumberString(getField(row, 'price') ?? ''),
      fee: cleanNumberString(getField(row, 'fee') ?? ''),
      fxrate: cleanNumberString(getField(row, 'fxrate') ?? ''),
      // only accept explicit cash_value header now
      cash_value: cleanNumberString(getField(row, 'cash_value') ?? ''),
      notes: getField(row, 'notes') ?? '',
    };

    const result = transactionSchema.safeParse(normalized);
    if (!result.success) {
      errors.push({ row: rowNum, issues: result.error.issues });
      continue;
    }

    const parsed = result.data;

    // C18: exact match on the portfolio's one effective import name,
    // ignoring only surrounding whitespace and letter case. No
    // substring/prefix/similar-name fallback. See
    // src/lib/portfolioNameMatch.ts.
    const nameMatch = matchPortfolioByName(parsed.portfolio, portfoliosByName);
    if (nameMatch.status === 'none') {
      errors.push({ row: rowNum, issues: [{ message: `No matching portfolio for '${normalized.portfolio}'` }] });
      continue;
    }
    if (nameMatch.status === 'ambiguous') {
      errors.push({ row: rowNum, issues: [{ message: `Portfolio name '${normalized.portfolio}' matches more than one of your portfolios; rename them so each name is unique` }] });
      continue;
    }
    const portfolioMatch = nameMatch.portfolio;

    // C17: an SPL ratio (the CSV quantity) must be > 0. Reported as an
    // invalid row at preview; at confirm it refuses the whole import
    // before any write, because importing later rows without the split
    // would misstate the holding.
    if (canonicalizeType(parsed.transaction_type) === 'SPL' && !(Number(parsed.quantity) > 0)) {
      errors.push({ row: rowNum, issues: [{ message: SPL_RATIO_REASON }] });
      invalidSplitRows.push({ row: rowNum, ticker, reason: SPL_RATIO_REASON });
      continue;
    }

    // C3: a negative DIV/INT/DEP is reported as an invalid row at preview
    // and dropped (reported in rejectedRows) at confirm; other rows still
    // import. See NO_NEGATIVE_CASH_TYPES.
    const canonicalType = canonicalizeType(parsed.transaction_type);
    if (NO_NEGATIVE_CASH_TYPES.has(canonicalType) && parsed.cash_value != null && parsed.cash_value < 0) {
      errors.push({ row: rowNum, issues: [{ message: negativeCashReason(canonicalType, parsed.cash_value) }] });
      continue;
    }

    // C4: a FEE on a non-CASH.* ticker is rejected the same way as C3
    // (invalid at preview, rejectedRows at confirm, other rows import).
    if (canonicalType === 'FEE' && !isCashTicker(ticker)) {
      errors.push({ row: rowNum, issues: [{ message: securityFeeReason(ticker) }] });
      continue;
    }

    // Resolution order: exact ticker/resolved_ticker match (incl. the
    // .L toggle tolerance), then an explicit asset_aliases entry, then
    // "potentially new". See src/lib/assetResolution.ts.
    const matchedAsset = resolveImportTicker(ticker, assets ?? [], aliases);
    if (!matchedAsset) {
      // mark new tickers for lookup/insert; don't reject rows based on DB asset.status
      seenNewTickers.add(ticker);
    }

    cleaned.push({
      raw: parsed,
      portfolio_id: portfolioMatch.id as string,
      asset_id: matchedAsset?.id ?? null,
      rowNum,
    });
  }
  return { cleaned, errors, ignoredRows, invalidSplitRows, seenNewTickers };
}

/**
 * The preview's automatic lookup of new tickers (moved verbatim out of
 * importTransactionsCsv in ingestion step 2, batch 2c; no behaviour change):
 * at most 20 lookups, 3 s each; the rest are returned as omitted.
 */
export async function lookupNewTickers(seenNewTickers: Set<string>) {
  const MAX_LOOKUPS = 20;
  const PER_LOOKUP_TIMEOUT_MS = 3000;

  const { toLookup: tickersToLookup, omitted: omittedNewTickers } = splitTickersForLookup(
    Array.from(seenNewTickers),
    MAX_LOOKUPS
  );
  const newTickers = await Promise.all(
    tickersToLookup.map(async (t) => {
      try {
        const meta = await withTimeout(fetchTickerMeta(t), PER_LOOKUP_TIMEOUT_MS);
        return {
          ticker: meta.ticker,
          name: meta.name,
          currency: meta.currency,
          price_multiplier: meta.price_multiplier,
          // Automatic lookup didn't return a currency — this ticker is
          // genuinely new and needs manual currency entry before it can
          // be confirmed. See src/lib/manualAssetMetadata.ts.
          needsManualCurrency: !meta.currency,
        };
      } catch {
        return { ticker: t, name: null, currency: null, price_multiplier: 1, needsManualCurrency: true };
      }
    })
  );
  return { newTickers, omittedNewTickers };
}

/**
 * Creates the confirmed new assets (moved verbatim out of importTransactionsCsv
 * in ingestion step 2, batch 2c; no behaviour change): de-duplicates and skips
 * tickers that already exist, prefers the automatic lookup over manual metadata,
 * stops when any currency is missing (nothing created), then inserts each asset
 * with best-effort domain enrichment.
 */
export async function createConfirmedAssets(
  supabase: SupabaseClient,
  confirmedTickers: any[],
  manualTickerMetadata: Record<string, ManualTickerMetadata>,
  assets: ImportAsset[]
): Promise<
  | { status: 'missing'; missing: Extract<ResolvedNewAssetMeta, { status: 'missing' }>[] }
  | { status: 'ok'; tickerMetas: Extract<ResolvedNewAssetMeta, { status: 'ok' }>[] }
> {
  // De-duplicated, and excludes any ticker that already exists as an
  // asset by the time this confirm request runs (e.g. created by another
  // import, or another confirm of this same import, between preview and
  // now) — this is what stops a duplicate asset row being created for the
  // same ticker.
  const normalizedConfirmed = filterTickersNeedingCreation(
    (confirmedTickers ?? []).map(normalizeTicker).filter((t) => t && t !== 'GBP'),
    assets ?? []
  );

  // Ensure we have metadata for new assets and currency is present.
  // Automatic lookup is always attempted first and always preferred when
  // it returns a currency — manual metadata is only ever used as a
  // fallback. If a VALID manual currency is already present for a ticker
  // (only possible once preview has already told the user automatic
  // lookup found nothing), the automatic lookup is skipped for that
  // ticker: its result could never be used over an already-valid manual
  // currency. See src/lib/confirmTickerMetaResolution.ts.
  const resolvedMetas: ResolvedNewAssetMeta[] = await Promise.all(
    normalizedConfirmed.map((t) => resolveConfirmTickerMeta(t, manualTickerMetadata[t], fetchTickerMeta))
  );

  const missing = resolvedMetas.filter(
    (m): m is Extract<ResolvedNewAssetMeta, { status: 'missing' }> => m.status === 'missing'
  );
  if (missing.length > 0) return { status: 'missing', missing };
  const tickerMetas = resolvedMetas.filter(
    (m): m is Extract<ResolvedNewAssetMeta, { status: 'ok' }> => m.status === 'ok'
  );

  // Insert brand new assets
  await Promise.all(
    tickerMetas.map(async (meta) => {
      if (meta.ticker === 'GBP') return null;
      const { data: insertedAsset, error } = await supabase
        .from('assets')
        .insert({
          ticker: meta.ticker,
          name: meta.name,
          currency: meta.currency,
          price_multiplier: meta.price_multiplier,
        })
        .select('id')
        .single();
      if (error) {
        console.error('Asset insert error:', meta.ticker, error);
        return null;
      }

      // Best-effort corporate-domain enrichment (see
      // src/lib/newAssetDomainEnrichment.ts) — removes the previously-
      // manual "go into Supabase and set the domain" step for a
      // genuinely new asset. Capped at DOMAIN_DISCOVERY_TIMEOUT_MS and
      // wrapped so a failure here can NEVER fail this insert or the
      // overall import: the asset above is already committed.
      if (insertedAsset?.id) {
        await withTimeout(
          enrichNewAssetDomain(supabase, insertedAsset.id, meta.ticker, fetchCompanyWeburlFromFinnhub),
          DOMAIN_DISCOVERY_TIMEOUT_MS
        ).catch((err) => {
          console.warn(`Domain enrichment skipped for ${meta.ticker}:`, err instanceof Error ? err.message : err);
        });
      }
      return null;
    })
  );
  return { status: 'ok', tickerMetas };
}


export type CleanedRow = { raw: any; portfolio_id: string; asset_id: string | null; rowNum: number };
type AssetsMap = Record<string, { id: string | null; currency: string | null }>;

const STALE_PREVIEW_MESSAGE =
  'Nothing was imported: the file or the existing transactions have changed since the preview, so its duplicate warnings no longer apply. Select Preview Import again.';
const STALE_COMMIT_MESSAGE =
  'No transactions were imported: a matching transaction was recorded after the preview was checked, so its duplicate warnings no longer apply. Select Preview Import again.';

/** The columns the duplicate check reads from existing transactions. */
const DUPLICATE_CHECK_COLUMNS = 'portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, notes';

/**
 * ingest_commit's deliberate refusal because the duplicate picture changed
 * (it inserted no transactions): SQLSTATE HH409, never retried by the API
 * layer. Any other error, including a genuine serialization failure (40001),
 * keeps the existing "Insert failed" handling.
 */
function isStalePlanError(err: { code?: string; message?: string }): boolean {
  return err?.code === 'HH409';
}

/**
 * The type a row is stored with: buildFinalRows' own rule (a generic
 * transfer is TOT when its quantity is negative, else TIN).
 */
export function finalTypeOf(raw: { transaction_type: string; quantity?: number | null }): CanonicalType {
  const canonical = canonicalizeType(raw.transaction_type);
  if (canonical === 'TRANSFER_GENERIC') return Number(raw.quantity ?? 0) < 0 ? 'TOT' : 'TIN';
  return canonical;
}

export function buildAssetsMap(
  updatedAssets: Array<{ id: string; ticker: string | null; currency: string | null; resolved_ticker?: string | null }>,
  aliases: ImportAssetAlias[]
): AssetsMap {
  const assetsMap: Record<string, { id: string | null; currency: string | null }> = {};
  for (const a of (updatedAssets ?? [])) {
    const tk = (a.ticker ?? '').toString().toUpperCase();
    const rt = (a.resolved_ticker ?? '').toString().toUpperCase();
    const baseNoL = tk.replace(/\.L$/, '');

    // map canonical forms so later checks succeed for minor variations
    assetsMap[tk] = { id: a.id, currency: a.currency };
    assetsMap[baseNoL] = assetsMap[baseNoL] || { id: a.id, currency: a.currency };
    assetsMap[`${baseNoL}.L`] = assetsMap[`${baseNoL}.L`] || { id: a.id, currency: a.currency };
    if (rt) {
      assetsMap[rt] = assetsMap[rt] || { id: a.id, currency: a.currency };
      const rNoL = rt.replace(/\.L$/, '');
      assetsMap[rNoL] = assetsMap[rNoL] || { id: a.id, currency: a.currency };
    }
  }
  // Also index by alias, so a row whose raw ticker is an alias (e.g.
  // "CAKE.US") resolves here exactly like its canonical ticker does — the
  // same `aliases` list fetched at the top of this request (aliases are
  // never created by this route, so it's still accurate here). Without
  // this, a row would resolve correctly during cleaning (via
  // resolveImportTicker) but then fail to find itself in assetsMap below,
  // since assetsMap is otherwise keyed only by real ticker/resolved_ticker
  // strings.
  const updatedAssetsById = new Map((updatedAssets ?? []).map((a) => [a.id, a]));
  for (const al of aliases) {
    const aliasKey = (al.alias ?? '').toString().toUpperCase();
    const target = updatedAssetsById.get(al.asset_id);
    if (!aliasKey || !target || assetsMap[aliasKey]) continue;
    assetsMap[aliasKey] = { id: target.id, currency: target.currency };
  }
  return assetsMap;
}

export async function loadFxQuotes(supabase: SupabaseClient, cleaned: CleanedRow[]): Promise<Record<string, Record<string, number>>> {
  const distinctDates = Array.from(new Set(cleaned.map((r) => r.raw.date_time).filter(Boolean)));
  const fxQuotesByDate: Record<string, Record<string, number>> = {};
  if (distinctDates.length > 0) {
    const { data: fxRows } = await supabase
      .from('fx_rates')
      .select('date, quotes')
      .in('date', distinctDates);
    for (const row of fxRows ?? []) {
      if (row?.date) fxQuotesByDate[row.date] = row.quotes as Record<string, number>;
    }
  }
  return fxQuotesByDate;
}

/**
 * Builds the transaction rows exactly as the confirm stage stores them (moved
 * unchanged out of the confirm stage in Batch 5, so the preview's duplicate
 * check compares the very values confirm would write). `rowNums` gives each
 * final row's CSV row number.
 */
export function buildFinalRows(
  cleaned: CleanedRow[],
  assetsMap: AssetsMap,
  portfoliosById: Record<string, any>,
  fxQuotesByDate: Record<string, Record<string, number>>,
  importBaseTimeMs: number
) {
  // Build final transaction rows. A plain loop (not filter().map()) so a
  // BUY/SELL row that fails the cash-leg fallback check can be skipped and
  // reported, rather than silently inserted with a fabricated conversion.
  const finalRows: any[] = [];
  const rowNums: number[] = []; // each final row's CSV row number
  const skippedCashLeg: { row: number; ticker: string; date: string; portfolio: string; reason: string }[] = [];
  // C15: rows skipped because a required cash_value was blank. Counted
  // separately so the summary message never calls them an FX problem.
  let blankCashSkipCount = 0;
  const skipBlankCash = (
    row: { rowNum: number; portfolio_id: string; raw: { date_time: string } },
    ticker: string,
    portfolioMeta: { name?: string },
    type: string
  ) => {
    blankCashSkipCount++;
    skippedCashLeg.push({
      row: row.rowNum,
      ticker,
      date: row.raw.date_time,
      portfolio: portfolioMeta.name ?? row.portfolio_id,
      reason: `cash_value is required for ${type} rows and was blank; the row was not imported.`,
    });
  };

  // A single multi-row INSERT gives every row the SAME created_at (verified
  // directly against this project's local dev Postgres: `now()` is the
  // transaction's start time, identical for every row in one statement).
  // The holdings/transfer-replay ordering (the shared
  // compareTransactionsForReplay in src/lib/transactionOrdering.ts) uses created_at as
  // its second tiebreaker, after date — so without a distinct value per row,
  // several same-date rows in ONE import batch fall through to a
  // type-priority/UUID tiebreak that does not reflect the CSV's own row
  // order, and can place a row intended to come AFTER a same-day TOT before
  // it, corrupting that TOT's frozen cost-parcel capture. Assigning each
  // row its own strictly-increasing created_at (1ms apart, in the same
  // order the CSV rows were read) preserves that intended order without
  // changing any replay/engine code.

  for (const row of cleaned) {
    const base = normalizeTicker(row.raw.ticker);
    if (base === 'GBP' || !(assetsMap[base] || assetsMap[`${base}.L`])) continue;

    const tickerKey = assetsMap[base] ? base : `${base}.L`;

    const raw = row.raw;
    const canonical = canonicalizeType(raw.transaction_type);

    let type: CanonicalType = 'OTR';
    let quantity = Number(raw.quantity ?? 0);
    let price = Number(raw.price ?? 0);
    let fee = Number(raw.fee ?? 0);
    let fxrate = raw.fxrate == null ? null : Number(raw.fxrate);
    // we no longer derive or copy gbp_value
    let settle_value = raw.settle_value == null ? null : Number(raw.settle_value);
    let split_factor: number | null = null;

    if (canonical === 'TRANSFER_GENERIC') {
      if (quantity < 0) {
        type = 'TOT';
        quantity = Math.abs(quantity);
      } else {
        type = 'TIN';
      }
    } else {
      type = canonical;
    }

    if (type === 'SPL') {
      split_factor = Number(raw.quantity);
      // Safeguard only: C17 validation above refuses these before any write.
      if (!split_factor || split_factor <= 0) {
        throw new Error(`Invalid split ratio in CSV for SPL (row with ticker ${base})`);
      }
      quantity = 0;
      price = 0;
      fee = 0;
      settle_value = 0;
      rowNums.push(row.rowNum);
      finalRows.push({
        portfolio_id: row.portfolio_id,
        asset_id: assetsMap[tickerKey]?.id,
        type,
        date: raw.date_time,
        created_at: new Date(importBaseTimeMs + finalRows.length).toISOString(),
        quantity,
        price,
        fee,
        cash_value: null,
        cash_ccy: null,
        settle_value,
        settle_ccy: assetsMap[tickerKey]?.currency ?? null,
        // gbp_value removed (legacy)
        cash_fx_to_portfolio: fxrate,
        notes: raw.notes ?? null,
        split_factor,
      });
      continue;
    }

    settle_value = (quantity * price + fee);

    const assetMeta = assetsMap[tickerKey] || { id: null, currency: null };
    const portfolioMeta = portfoliosById[row.portfolio_id] || { currency: null };

    let cash_value: number | null;
    let cash_ccy: string | null;
    let cash_fx_to_portfolio: number | null;

    if (shouldApplyCashLegGate(type, isCashTicker(base))) {
      // The fallback fix: never silently relabel a native settlement
      // amount as portfolio-base cash. See src/lib/cashLeg.ts. Originally
      // BUY/SELL only; extended to DIV/INT/DEP/WIT/FEE/OTR and CASH.*
      // TIN/TOT by the SAP.DE DIV / ETRO DEP investigation — those are
      // genuine cash movements with exactly the same FX risk.
      const explicitCashValue = raw.cash_value == null ? null : Number(raw.cash_value);
      // C15: DIV/INT/DEP/WIT/FEE/OTR carry their own signed cash amount.
      // A blank cash_value must not be replaced by an estimate from
      // quantity*price+fee (it could have the wrong sign), so the row is
      // skipped and reported.
      if (CASH_LEG_TRANSACTION_TYPES.has(type) && explicitCashValue == null) {
        skipBlankCash(row, base, portfolioMeta, type);
        continue;
      }
      // DIV/INT/DEP/WIT/FEE/OTR are genuine cash-impact types: an explicit
      // cash_value's sign (a charge, a refund, or exactly 0) must be
      // trusted as-is, regardless of the asset's settlement currency. BUY
      // /SELL (also gated above) must NOT get this — their cash_value is
      // always a magnitude, direction comes from type/quantity alone.
      const allowSignedExplicitCash = CASH_LEG_TRANSACTION_TYPES.has(type);
      const cashLeg = resolveRowCashLeg(
        assetMeta.currency,
        portfolioMeta.currency,
        Math.abs(settle_value),
        explicitCashValue,
        fxrate,
        fxQuotesByDate[raw.date_time],
        allowSignedExplicitCash,
        // C1: a SELL's fallback cash is net proceeds (gross - fee), not settle_value.
        type === 'SELL' ? Math.abs(quantity * price) - fee : null
      );

      if (cashLeg.status === 'blocked') {
        skippedCashLeg.push({
          row: row.rowNum,
          ticker: base,
          date: raw.date_time,
          portfolio: portfolioMeta.name ?? row.portfolio_id,
          reason: cashLeg.reason,
        });
        continue;
      }

      cash_value = cashLeg.cash_value;
      cash_ccy = cashLeg.cash_ccy;
      cash_fx_to_portfolio = cashLeg.cash_fx_to_portfolio;
    } else {
      // Rows not gated above: TIN/TOT for an ordinary (non-cash-ticker)
      // security, and FXM.
      //
      // TIN/TOT here is an in-kind transfer whose cash_value/cash_ccy are
      // never consulted by any downstream calculation — cost is booked
      // from settle_value instead (see queries.ts's
      // applyTransactionToHolding and transferCostBasis.ts). Deliberately
      // NOT run through the cash-leg FX gate above: doing so would
      // silently drop a legitimate transfer (units and settle-side cost
      // included) whenever no FX info exists for an amount nothing ever
      // reads. Its cash_value is stored as supplied, blank as null (C15).
      //
      // FXM's cash_value IS the final, signed, portfolio-base-currency
      // amount already — resolveUngatedCashValue passes it through
      // unchanged (no Math.abs, no FX conversion, no blocking). See
      // src/lib/cashLeg.ts's CASH_LEG_TRANSACTION_TYPES comment for why
      // FXM must never go through the gated branch above instead.
      const cashFromCsv = raw.cash_value == null ? null : Number(raw.cash_value);
      if (type === 'FXM') {
        // C15: FXM's cash_value is required (see above); never estimate it.
        if (cashFromCsv == null) {
          skipBlankCash(row, base, portfolioMeta, type);
          continue;
        }
        cash_value = resolveUngatedCashValue(cashFromCsv, quantity, price, fee);
      } else {
        // C15: a security transfer moves no cash. Store cash_value exactly as
        // supplied; a blank stays null rather than an estimate.
        cash_value = cashFromCsv;
      }
      cash_ccy = portfolioMeta.currency ?? null;
      cash_fx_to_portfolio = fxrate;
    }

    rowNums.push(row.rowNum);
    finalRows.push({
      portfolio_id: row.portfolio_id,
      asset_id: assetMeta.id,
      type,
      date: raw.date_time,
      created_at: new Date(importBaseTimeMs + finalRows.length).toISOString(),
      quantity,
      price,
      fee,
      cash_value,
      cash_ccy,
      settle_value,
      settle_ccy: assetMeta.currency ?? null,
      // gbp_value omitted; set to null if column is NOT nullable:
      // gbp_value: null,
      cash_fx_to_portfolio,
      notes: raw.notes ?? null,
      split_factor,
    });
  }
  return { finalRows, rowNums, skippedCashLeg, blankCashSkipCount };
}

type DuplicateCheck = {
  warnings: CsvWarning[];
  info: CsvInfo[];
  fingerprint: string;
  index: CsvDuplicateIndex;
  fxQuotesByDate: Record<string, Record<string, number>>;
};

/**
 * Duplicate warnings for a file, from current data, computed identically at
 * preview and at confirm. Reads only the file's own portfolios (all of them
 * the caller's own: rows were matched against the caller's portfolios only),
 * every transaction of them, page by page. Throws on any read failure.
 */
async function loadDuplicateCheck(
  supabase: SupabaseClient,
  cleaned: CleanedRow[],
  assets: ImportAsset[],
  aliases: ImportAssetAlias[],
  portfoliosById: Record<string, any>,
  baselines: Record<string, string | null>,
  csvText: string
): Promise<DuplicateCheck> {
  const fxQuotesByDate = await loadFxQuotes(supabase, cleaned);
  const portfolioIds = Array.from(new Set(cleaned.map((r) => r.portfolio_id))).sort();
  const existing = portfolioIds.length === 0 ? [] : await selectAll<ExistingTransaction>(() =>
    supabase.from('transactions').select(DUPLICATE_CHECK_COLUMNS).in('portfolio_id', portfolioIds));
  // Rows whose asset already exists are built exactly as confirm would build
  // them; a row for a ticker not yet created cannot match a stored row by value.
  const pre = buildFinalRows(cleaned, buildAssetsMap(assets as any[], aliases), portfoliosById, fxQuotesByDate, 0);
  const builtByRow = new Map<number, any>(pre.rowNums.map((n, i) => [n, pre.finalRows[i]]));
  const rows: CandidateRow[] = cleaned.map((r) => {
    const built = builtByRow.get(r.rowNum);
    return {
      rowNum: r.rowNum,
      portfolio_id: r.portfolio_id,
      type: built?.type ?? finalTypeOf(r.raw),
      date: r.raw.date_time,
      notes: r.raw.notes ?? null,
      built,
    };
  });
  const { warnings, info } = computeCsvWarnings({ rows, existing, baselines });
  return { warnings, info, fingerprint: warningFingerprint(csvText, warnings), index: indexExisting(existing), fxQuotesByDate };
}

function presentWarnings(warnings: CsvWarning[], portfoliosById: Record<string, any>) {
  return warnings.map((w) => ({ ...w, portfolio: portfoliosById[w.portfolioId]?.name ?? w.portfolioId, message: describeWarning(w) }));
}

/**
 * The committed rows of this import, read back by their exact created_at
 * (each import's own, 1 ms apart) and portfolio, in the order written. Each
 * row must match exactly one stored row on portfolio, created_at, asset,
 * type, date and quantity; anything else throws rather than guessing.
 */
async function readBackInsertedRows(supabase: SupabaseClient, finalRows: any[]): Promise<any[]> {
  const portfolioIds = Array.from(new Set(finalRows.map((r) => r.portfolio_id as string))).sort();
  const times = finalRows.map((r) => Date.parse(r.created_at));
  const from = new Date(Math.min(...times)).toISOString();
  const to = new Date(Math.max(...times)).toISOString();
  const stored = await selectAll<any>(() =>
    supabase.from('transactions').select('id, portfolio_id, asset_id, type, quantity, date, notes, created_at')
      .in('portfolio_id', portfolioIds).gte('created_at', from).lte('created_at', to));
  return finalRows.map((r) => {
    const t = Date.parse(r.created_at);
    const hits = stored.filter((s) => s.portfolio_id === r.portfolio_id && Date.parse(s.created_at) === t &&
      s.asset_id === r.asset_id && s.type === r.type && toPlainDate(s.date) === r.date && Number(s.quantity) === Number(r.quantity));
    if (hits.length !== 1) throw new Error(`could not identify the stored row for ${r.type} on ${r.date}`);
    const s = hits[0];
    // Exactly the fields ingest_commit returns, for processImportedTransfers.
    return { id: s.id, portfolio_id: s.portfolio_id, asset_id: s.asset_id, type: s.type, quantity: s.quantity, date: s.date, notes: s.notes };
  });
}
