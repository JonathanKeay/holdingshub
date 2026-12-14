// ============================================================
// IBKR Combined Transactions (v5c)
// Produces the final HoldingsHub import CSV (10 columns) for the
// combined IBKR ISA + Trading accounts, plus the appended daily FXM
// (Foreign Exchange Movement) rows from "IBKR FXM Daily", plus one SPL
// row per supported Corporate Action event (added in v5).
//
// Reads pre-parsed lines from "IBKR Source Lines" (the only query in
// this workbook that reads the source file directly) — this query and
// every other IBKR query are pure query-to-query references, with no
// direct file access of their own. That separation is required to keep
// the workbook free of Excel's Formula Firewall errors.
//
// Dependency chain (unchanged from v4):
//   IBKR Source Lines            (reads the source file)
//     |-- IBKR Forex PL Staging  (detailed Forex P/L audit trail)
//     |     `-- IBKR FXM Daily   (daily FXM aggregation)
//     `-- IBKR Combined Transactions   (this query — final output)
//
// IBKR-specific only. NetCash-as-authoritative-for-cash_value and every
// other rule here is IBKR Flex behaviour; none of this is a generic
// HoldingsHub assumption and none of it should be read across to any
// other broker's transformation.
//
// v5 CHANGE: added the "CorporateActions" section and a
// TransformCorporateActions function turning a validated 2-leg "RS"
// event into one HoldingsHub SPL row.
//
// v5b CHANGE (SUPERSEDED — real Excel testing showed it left this query
// in a non-completing evaluation state): attempted Corporate-Action-
// derived ticker resolution via a function value (ResolveTicker) passed
// as a parameter into TransformTrades/TransformCashTxn/TransformTransfers
// and invoked once per row via Table.SelectRows. Suspected root cause:
// Power Query's per-step memoization guarantee applies to `let` steps,
// not reliably to a function VALUE threaded across multiple function-
// parameter boundaries and invoked repeatedly from nested `each`
// closures — a known class of real-world PQ performance/caching
// pathology, not a raw compute-cost problem (179 rows against a 1-row
// map is trivial either way). Reverted.
//
// v5c CHANGE (this version only, replaces v5b): the SAME semantics —
// mapping derived only from validated same-refresh Corporate Action
// events, no generic ".OLD" stripping, no hard-coded ticker, ambiguity
// is a hard error, only the output `ticker` field changes, `notes`
// always keeps the raw IBKR symbol, SPL itself is unchanged, no mapping
// = passthrough — but implemented as a single, one-time TABLE-LEVEL
// join (Table.NestedJoin) against a Table.Buffer'd TickerMap, applied
// ONCE to the fully-assembled main table, instead of a per-row function
// call. TransformTrades/TransformCashTxn/TransformTransfers are back to
// their EXACT original v5 form (no resolveTicker parameter at all) —
// this is a strictly smaller, lower-risk diff than v5b, and uses
// Power Query's native, engine-optimized lookup mechanism instead of a
// custom row-by-row function.
// ============================================================
let
    // ---- Used only inside error messages below, to describe where the
    //      source data comes from — NOT used to load the file (that
    //      would reintroduce the Formula Firewall problem). ----
    SourcePath = "the combined IBKR Flex export in the IBKR Importer Source folder",

    AccountMap = #table(
        {"AccountAlias", "portfolio"},
        {
            {"<IBKR_ISA_ACCOUNT_ALIAS>",    "IBKR ISA STK"},
            {"<IBKR_TRD_ACCOUNT_ALIAS>", "IBKR TRD STK"}
        }
    ),

    MapPortfolio = (accountAlias as text, context as text) as text =>
        let
            m = Table.SelectRows(AccountMap, each [AccountAlias] = accountAlias)
        in
            if Table.RowCount(m) = 0 then
                error Error.Record(
                    "IBKR.UnknownAccount",
                    "Unknown AccountAlias '" & accountAlias & "' encountered in " & context &
                    " — hard error. Unknown accounts must never be silently dropped or imported."
                )
            else
                m{0}[portfolio],

    TradesFields    = {"AccountAlias","Symbol","Buy/Sell","DateTime","Quantity","TradePrice","FXRateToBase","NetCash","AssetClass","Description","TradeID","IBCommission"},
    ForexPLFields   = {"AccountAlias","ReportDate","FunctionalCurrency","FXCurrency","ActivityDescription","DateTime","Quantity","Proceeds","Cost","RealizedP/L","Code","LevelOfDetail"},
    CashTxnFields   = {"AccountAlias","Symbol","Type","Date/Time","Multiplier","Amount","FXRateToBase","CurrencyPrimary","AssetClass","Description","TradeID"},
    TransfersFields = {"AccountAlias","Symbol","Type","DateTime","Quantity","PositionAmount","FXRateToBase","CurrencyPrimary","AssetClass","Description","CashTransfer","Multiplier","PositionAmountInBase"},

    // ---- The exact 21-field Corporate Actions shape, confirmed
    //      field-for-field against the real regenerated 2025 raw export
    //      (Flex Query Template with Corporate Actions -> Detail
    //      enabled). ----
    CorporateActionsFields = {"AccountAlias","CurrencyPrimary","AssetClass","Symbol","Description","Conid","ISIN","Report Date","Date/Time","ActionDescription","Amount","Proceeds","Value","Quantity","CostBasis","FifoPnlRealized","Code","Type","TransactionID","ActionID","LevelOfDetail"},

    SectionSignatures = [
        Trades            = TradesFields,
        ForexPL           = ForexPLFields,
        CashTxn           = CashTxnFields,
        Transfers         = TransfersFields,
        CorporateActions  = CorporateActionsFields
    ],

    ParseLine = (lineText as text) as list =>
        let
            parsed = Csv.Document(lineText, [Delimiter=",", QuoteStyle=QuoteStyle.Csv]),
            firstRow = if Table.RowCount(parsed) = 0 then {} else Record.ToList(parsed{0})
        in
            firstRow,

    MatchSectionType = (fields as list) as nullable text =>
        let
            candidates = Record.FieldNames(SectionSignatures),
            matches = List.Select(candidates, each Record.Field(SectionSignatures, _) = fields)
        in
            if List.Count(matches) = 1 then matches{0} else null,

    // ---- Detects Trades/CashTxn/Transfers/ForexPL/CorporateActions
    //      section blocks within the pre-parsed lines supplied by
    //      "IBKR Source Lines". ----
    DetectBlocks = (allLines as list) as list =>
        let
            ParsedLines = List.Transform(allLines, each ParseLine(_)),
            HeaderInfo = List.Select(
                List.Transform(List.Positions(ParsedLines), each {_, MatchSectionType(ParsedLines{_})}),
                each _{1} <> null
            ),
            Count = List.Count(HeaderInfo)
        in
            if Count = 0 then
                error Error.Record("IBKR.NoSectionsFound", "No recognised IBKR Flex section headers found in " & SourcePath)
            else if HeaderInfo{0}{0} <> 0 then
                error Error.Record(
                    "IBKR.UnrecognisedLeadingContent",
                    Text.From(HeaderInfo{0}{0}) & " line(s) of unrecognised content precede the first recognised " &
                    "section header (first match at line " & Text.From(HeaderInfo{0}{0} + 1) & ") in " & SourcePath
                )
            else
                List.Transform(
                    List.Positions(HeaderInfo),
                    each
                        let
                            pos = HeaderInfo{_}{0},
                            sectType = HeaderInfo{_}{1},
                            nextPos = if _ + 1 < Count then HeaderInfo{_ + 1}{0} else List.Count(ParsedLines),
                            dataLines = List.Range(ParsedLines, pos + 1, nextPos - pos - 1),
                            expectedWidth = List.Count(Record.Field(SectionSignatures, sectType)),
                            badRows = List.Select(dataLines, each List.Count(_) <> expectedWidth)
                        in
                            if List.Count(badRows) > 0 then
                                error Error.Record(
                                    "IBKR.MalformedSection",
                                    "Malformed " & sectType & " section (header at source line " & Text.From(pos + 1) &
                                    ") in " & SourcePath & " — a row has a different field count than this section's own header. " &
                                    "This usually means an unrecognised section landed inside a known one."
                                )
                            else
                                [SectionType = sectType, HeaderLine = pos + 1, Data = dataLines]
                ),

    NormalizeDateTime = (raw as text) as text =>
        let
            trimmed = Text.Trim(raw),
            withTime = if Text.Length(trimmed) = 10 then trimmed & ";00:00:00" else trimmed,
            datePart = Text.BeforeDelimiter(withTime, ";"),
            timePart = Text.AfterDelimiter(withTime, ";")
        in
            datePart & "T" & timePart & "+00:00",

    RowsAsRecords = (fieldNames as list, dataLines as list) as list =>
        List.Transform(dataLines, each Record.FromList(_, fieldNames)),

    // ---- Trades ---- (EXACT v5 form — no resolveTicker parameter)
    TransformTrades = (block as record, sourcePath as text) as list =>
        let
            records = RowsAsRecords(TradesFields, block[Data]),
            kept = List.Select(records, each not ([AssetClass] = "CASH" and [Symbol] = "GBP.USD"))
        in
            List.Transform(kept, each
                let
                    buySell = [#"Buy/Sell"],
                    portfolio = MapPortfolio([AccountAlias], "Trades"),
                    fxrate = Number.FromText([FXRateToBase]),
                    netCash = Number.FromText([NetCash])
                in
                    [
                        portfolio         = portfolio,
                        ticker            = [Symbol],
                        transaction_type  = if buySell = "BUY" or buySell = "SELL" then buySell
                            else error Error.Record("IBKR.UnknownTradeType",
                                "Unrecognised Trades Buy/Sell value '" & buySell & "' for TradeID " & [TradeID] & " in " & sourcePath),
                        date_time         = NormalizeDateTime([DateTime]),
                        quantity          = Number.Abs(Number.FromText([Quantity])),
                        price             = Number.Abs(Number.FromText([TradePrice])),
                        fee               = Number.Abs(Number.FromText([IBCommission])),
                        fxrate            = fxrate,
                        cash_value        = Number.Abs(netCash * fxrate),
                        notes             = [Symbol] & " | " & [Description] & " : TID-" & [TradeID]
                    ]
            ),

    // ---- Cash Transactions ---- (EXACT v5 form — no resolveTicker parameter)
    TransformCashTxn = (block as record, sourcePath as text) as list =>
        let
            records = RowsAsRecords(CashTxnFields, block[Data])
        in
            List.Transform(records, each
                let
                    type_ = [Type],
                    symbol = Text.Trim([Symbol]),
                    ticker = if symbol = "" or symbol = "--" then "CASH.GBP" else symbol,
                    portfolio = MapPortfolio([AccountAlias], "Cash Transactions"),
                    amount = Number.FromText([Amount]),
                    fxrate = Number.FromText([FXRateToBase]),
                    resolvedTypeAndPrice =
                        if type_ = "Broker Interest Received" then [t = "INT", p = amount, cv = amount * fxrate]
                        else if type_ = "Dividends" then [t = "DIV", p = amount, cv = amount * fxrate]
                        else if type_ = "Withholding Tax" then [t = "OTR", p = amount, cv = amount * fxrate]
                        else if type_ = "Other Fees" then [t = "OTR", p = amount, cv = amount * fxrate]
                        else if type_ = "Deposits/Withdrawals" then
                            [t = if amount > 0 then "DEP" else "WIT", p = Number.Abs(amount), cv = Number.Abs(amount) * fxrate]
                        else
                            error Error.Record("IBKR.UnknownCashTxnType",
                                "Unrecognised Cash Transactions Type '" & type_ & "' (TradeID " & [TradeID] & ") in " & sourcePath)
                in
                    [
                        portfolio         = portfolio,
                        ticker            = ticker,
                        transaction_type  = resolvedTypeAndPrice[t],
                        date_time         = NormalizeDateTime([#"Date/Time"]),
                        quantity          = 1,
                        price             = resolvedTypeAndPrice[p],
                        fee               = 0,
                        fxrate            = fxrate,
                        cash_value        = resolvedTypeAndPrice[cv],
                        notes             = ticker & " | " & [Description] & " : TID-" & [TradeID]
                    ]
            ),

    // ---- Transfers ---- (EXACT v5 form — no resolveTicker parameter)
    TransformTransfers = (block as record, sourcePath as text) as list =>
        let
            records = RowsAsRecords(TransfersFields, block[Data])
        in
            List.Transform(records, each
                let
                    type_ = [Type],
                    portfolio = MapPortfolio([AccountAlias], "Transfers"),
                    fxrate = Number.FromText([FXRateToBase])
                in
                    if type_ = "INTERCOMPANY" or type_ = "ISA_UK" then
                        let
                            rawQty = Number.FromText([Quantity]),
                            direction = if rawQty > 0 then "TIN" else "TOT",
                            quantity = Number.Abs(rawQty),
                            positionAmount = Number.FromText([PositionAmount]),
                            price = if quantity = 0 then 0 else Number.Abs(positionAmount) / quantity
                        in
                            [
                                portfolio        = portfolio,
                                ticker           = [Symbol],
                                transaction_type = direction,
                                date_time        = NormalizeDateTime([DateTime]),
                                quantity         = quantity,
                                price            = price,
                                fee              = 0,
                                fxrate           = fxrate,
                                cash_value       = null,
                                notes            = [Symbol] & " | " & [Description]
                            ]
                    else if type_ = "INTERNAL" then
                        let
                            cashTransfer = Number.FromText([CashTransfer]),
                            direction = if cashTransfer > 0 then "TIN" else "TOT",
                            amount = Number.Abs(cashTransfer)
                        in
                            [
                                portfolio        = portfolio,
                                ticker           = "CASH.GBP",
                                transaction_type = direction,
                                date_time        = NormalizeDateTime([DateTime]),
                                quantity         = 1,
                                price            = amount,
                                fee              = 0,
                                fxrate           = fxrate,
                                cash_value       = amount * fxrate,
                                notes            = "CASH.GBP | " & [Description]
                            ]
                    else
                        error Error.Record("IBKR.UnknownTransferType",
                            "Unrecognised Transfers Type '" & type_ & "' in " & sourcePath &
                            " — not assumed inbound/outbound by default.")
            ),

    // ---- Corporate Actions ----
    // Only Type = "RS" (the only value evidenced in any real export seen
    // so far) is currently supported. Every group of rows sharing the
    // same (AccountAlias, ActionID) must resolve to exactly one negative
    // -quantity "old" leg and one positive-quantity "new" leg, with a
    // consistent Report Date and Type across both legs. Any shape outside
    // this is a hard error — unsupported Corporate Actions must never be
    // silently discarded or guessed at. A valid group produces BOTH the
    // SPL row AND the group's old/new ticker pair, from the SAME
    // validated grouping — there is exactly one place in this query that
    // groups/validates Corporate Action legs, so the SPL row and the
    // ticker-resolution map can never diverge from each other or from
    // what was actually validated.
    TransformCorporateActions = (block as record, sourcePath as text) as list =>
        let
            records = RowsAsRecords(CorporateActionsFields, block[Data]),
            AsTable = Table.FromRecords(records, CorporateActionsFields),

            UnsupportedRows = Table.SelectRows(AsTable, each [Type] <> "RS"),

            Grouped = Table.Group(AsTable, {"AccountAlias", "ActionID"}, {{"Legs", each _, type table}}),

            TransformGroup = (accountAlias as text, actionId as text, legs as table) as record =>
                let
                    legRecords = Table.ToRecords(legs),
                    reportDates = List.Distinct(List.Transform(legRecords, each Record.Field(_, "Report Date"))),
                    types = List.Distinct(List.Transform(legRecords, each [Type])),
                    negLegs = Table.SelectRows(legs, each Number.FromText([Quantity]) < 0),
                    posLegs = Table.SelectRows(legs, each Number.FromText([Quantity]) > 0)
                in
                    if Table.RowCount(legs) <> 2 then
                        error Error.Record(
                            "IBKR.CorporateActionGroupShape",
                            "Corporate Action group for AccountAlias '" & accountAlias & "', ActionID '" & actionId &
                            "' has " & Text.From(Table.RowCount(legs)) & " leg(s), expected exactly 2, in " & sourcePath &
                            " — unsupported shape must fail visibly rather than be guessed at."
                        )
                    else if List.Count(reportDates) <> 1 or List.Count(types) <> 1 then
                        error Error.Record(
                            "IBKR.CorporateActionGroupMismatch",
                            "Corporate Action group for AccountAlias '" & accountAlias & "', ActionID '" & actionId &
                            "' has inconsistent Report Date and/or Type across its legs, in " & sourcePath & "."
                        )
                    else if Table.RowCount(negLegs) <> 1 or Table.RowCount(posLegs) <> 1 then
                        error Error.Record(
                            "IBKR.CorporateActionGroupSign",
                            "Corporate Action group for AccountAlias '" & accountAlias & "', ActionID '" & actionId &
                            "' does not have exactly one negative-quantity (old) leg and one positive-quantity (new) leg, in " &
                            sourcePath & "."
                        )
                    else
                        let
                            oldLeg = negLegs{0},
                            newLeg = posLegs{0},
                            oldQty = Number.FromText(oldLeg[Quantity]),
                            newQty = Number.FromText(newLeg[Quantity]),
                            splitFactor = newQty / Number.Abs(oldQty),
                            portfolio = MapPortfolio(accountAlias, "Corporate Actions")
                        in
                            [
                                SplRow = [
                                    portfolio         = portfolio,
                                    ticker            = newLeg[Symbol],
                                    transaction_type  = "SPL",
                                    date_time         = NormalizeDateTime(Record.Field(newLeg, "Report Date")),
                                    quantity          = splitFactor,
                                    price             = 0,
                                    fee               = 0,
                                    fxrate            = null,
                                    cash_value        = null,
                                    notes             = newLeg[Symbol] & " | IBKR Corporate Action Split : ActionID " & actionId &
                                                         ", " & oldLeg[Symbol] & " " & Text.From(oldQty) &
                                                         " -> " & newLeg[Symbol] & " " & Text.From(newQty)
                                ],
                                OldTicker = oldLeg[Symbol],
                                NewTicker = newLeg[Symbol]
                            ]
        in
            if Table.RowCount(UnsupportedRows) > 0 then
                error Error.Record(
                    "IBKR.UnsupportedCorporateActionType",
                    "Unsupported Corporate Action Type(s) encountered: " &
                    Text.Combine(List.Distinct(UnsupportedRows[Type]), ", ") &
                    " in " & sourcePath & " — only 'RS' (split) events are currently supported. " &
                    "Unsupported Corporate Actions must fail visibly, never be silently dropped."
                )
            else
                List.Transform(Table.ToRecords(Grouped), each TransformGroup([AccountAlias], [ActionID], [Legs])),

    // ---- Orchestration ----
    Blocks = DetectBlocks(#"IBKR Source Lines"),

    // ---- Corporate Actions processed first (across both accounts), so
    //      both the SPL rows and the ticker-resolution map are ready
    //      before the final ticker-resolution join runs. ----
    CorporateActionResults = List.Combine(
        List.Transform(
            List.Select(Blocks, each [SectionType] = "CorporateActions"),
            each TransformCorporateActions(_, SourcePath)
        )
    ),

    CorporateActionSplRows = List.Transform(CorporateActionResults, each [SplRow]),

    // ---- Ticker resolution map (v5c): derived ONLY from validated
    //      Corporate Action events in this same refresh — never a
    //      generic pattern strip, never hard-coded to a specific
    //      ticker. An old ticker resolving to more than one different
    //      new ticker across validated events in this refresh is a
    //      hard error. When there are no Corporate Actions at all in a
    //      refresh, this is an empty table and the join below is a
    //      pure passthrough for every row. Table.Buffer forces this
    //      tiny table to be materialised exactly once, up front —
    //      this is the standard, engine-recommended way to guarantee a
    //      small lookup table used later isn't re-evaluated. ----
    TickerMap = Table.Buffer(
        let
            raw = Table.FromRecords(
                List.Transform(CorporateActionResults, each [OldTicker = [OldTicker], NewTicker = [NewTicker]]),
                {"OldTicker", "NewTicker"}
            ),
            grouped = Table.Group(raw, {"OldTicker"}, {{"NewTickers", each List.Distinct([NewTicker]), type list}}),
            ambiguous = Table.SelectRows(grouped, each List.Count([NewTickers]) > 1)
        in
            if Table.RowCount(ambiguous) > 0 then
                error Error.Record(
                    "IBKR.AmbiguousCorporateActionMapping",
                    "Old ticker(s) " &
                    Text.Combine(List.Transform(Table.ToRecords(ambiguous), each "'" & [OldTicker] & "'"), ", ") &
                    " resolve to more than one different new ticker across validated Corporate Action events in " &
                    SourcePath & " — ambiguous ticker resolution must fail rather than guess."
                )
            else
                raw
    ),

    MainRowsNested = List.Transform(
        List.Select(Blocks, each [SectionType] <> "ForexPL" and [SectionType] <> "CorporateActions"),
        each
            if [SectionType] = "Trades" then TransformTrades(_, SourcePath)
            else if [SectionType] = "CashTxn" then TransformCashTxn(_, SourcePath)
            else if [SectionType] = "Transfers" then TransformTransfers(_, SourcePath)
            else error Error.Record("IBKR.UnhandledSection", "Unhandled section type '" & [SectionType] & "'")
    ),

    MainRowsList = List.Combine(MainRowsNested) & CorporateActionSplRows,

    // ---- FXM append: pure reference to "IBKR FXM Daily", unioned into
    //      the main Trades/CashTxn/Transfers/CorporateActions rows
    //      before the final sort. ----
    FXMRowsList = Table.ToRecords(#"IBKR FXM Daily"),

    CombinedRowsList = List.Combine({MainRowsList, FXMRowsList}),

    MainTableUnsorted = Table.FromRecords(CombinedRowsList,
        {"portfolio", "ticker", "transaction_type", "date_time", "quantity", "price", "fee", "fxrate", "cash_value", "notes"}),

    // ---- Ticker resolution (v5c): ONE table-level join against the
    //      buffered TickerMap, applied once to the whole assembled
    //      table — not a function called per row. Rows whose ticker
    //      doesn't match any OldTicker simply keep their original
    //      value (the nested-join match table is empty for them).
    //      `notes` is untouched by this step entirely — it was already
    //      built from the raw/original ticker inside each transform
    //      function above, so it continues to carry the raw IBKR
    //      symbol (e.g. "OTLY.OLD") regardless of what the output
    //      `ticker` column becomes. ----
    JoinedTable = Table.NestedJoin(MainTableUnsorted, {"ticker"}, TickerMap, {"OldTicker"}, "CAMatch", JoinKind.LeftOuter),

    WithResolvedTicker = Table.AddColumn(JoinedTable, "ticker_resolved", each
        if Table.IsEmpty([CAMatch]) then [ticker] else [CAMatch]{0}[NewTicker]
    ),

    ResolvedTable = Table.SelectColumns(
        Table.RenameColumns(
            Table.RemoveColumns(WithResolvedTicker, {"ticker", "CAMatch"}),
            {{"ticker_resolved", "ticker"}}
        ),
        {"portfolio", "ticker", "transaction_type", "date_time", "quantity", "price", "fee", "fxrate", "cash_value", "notes"}
    ),

    Result = Table.Sort(ResolvedTable, {{"date_time", Order.Ascending}, {"portfolio", Order.Ascending}})
in
    Result
