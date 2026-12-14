// ============================================================
// IBKR Forex PL Staging (v5)
// Detailed Forex P/L audit trail: extracts every TRANSACTION-level row
// from the Forex P/L Details section of the combined IBKR Flex export.
// Reads pre-parsed lines from "IBKR Source Lines" (the only query in
// this workbook that reads the source file directly) — this query never
// touches the file itself.
//
// Feeds "IBKR FXM Daily", which aggregates these rows into one daily
// FXM (Foreign Exchange Movement) figure per account/date.
//
// IBKR-specific only; not shared with any other broker's import logic.
//
// v5 CHANGE (this version only): this query has its OWN, separate copy
// of SectionSignatures/DetectBlocks (it does not share this logic with
// "IBKR Combined Transactions" — the two queries each independently
// re-parse the same raw lines from "IBKR Source Lines"). Now that the
// Flex Query Template includes a Corporate Actions section, THIS query's
// own DetectBlocks needs to recognise that section too, purely as a
// section BOUNDARY — otherwise its unrecognised rows get absorbed into
// the preceding ForexPL block and trip the existing field-width check
// (this is exactly the real error real-Excel testing surfaced). Adding
// CorporateActionsFields to this query's own SectionSignatures is the
// ONLY change: this query's orchestration already selects only
// SectionType = "ForexPL" blocks, so Corporate Actions blocks are
// correctly bounded and then simply never selected — zero Corporate
// Actions rows are produced here, by construction, with no new
// transform logic needed. Forex P/L Details transformation/calculation
// is completely unchanged from the proven v4 query.
// ============================================================
let
    // ---- Used only inside error messages below, to describe where the
    //      source data comes from — NOT used to load the file (that
    //      would reintroduce the Formula Firewall problem). ----
    SourcePath = "the combined IBKR Flex export in the IBKR Importer Source folder",

    // ---- Account mapping (do not hardcode one portfolio across the whole query) ----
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

    // ---- NEW in v5: same 21-field Corporate Actions shape as in
    //      "IBKR Combined Transactions" v5 — recognised here ONLY so
    //      DetectBlocks correctly bounds the section; this query never
    //      transforms or outputs Corporate Actions rows. ----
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

    // ---- Forex P/L Details: separate staging output only. ----
    TransformForexPLStaging = (block as record, sourcePath as text) as list =>
        let
            records = RowsAsRecords(ForexPLFields, block[Data]),
            txnLevelOnly = List.Select(records, each [LevelOfDetail] = "TRANSACTION")
        in
            List.Transform(txnLevelOnly, each
                [
                    AccountAlias        = [AccountAlias],
                    portfolio            = MapPortfolio([AccountAlias], "Forex P/L Details"),
                    DateTime             = [DateTime],
                    FunctionalCurrency   = [FunctionalCurrency],
                    FXCurrency           = [FXCurrency],
                    ActivityDescription  = [ActivityDescription],
                    Quantity             = Number.FromText([Quantity]),
                    Proceeds             = Number.FromText([Proceeds]),
                    Cost                 = Number.FromText([Cost]),
                    #"RealizedP/L"       = Number.FromText([#"RealizedP/L"]),
                    Code                 = [Code],
                    LevelOfDetail        = [LevelOfDetail]
                ]
            ),

    // ---- Orchestration ----
    Blocks = DetectBlocks(#"IBKR Source Lines"),

    ForexPLNested = List.Transform(
        List.Select(Blocks, each [SectionType] = "ForexPL"),
        each TransformForexPLStaging(_, SourcePath)
    ),

    ForexPLList = List.Combine(ForexPLNested),

    Result = Table.FromRecords(ForexPLList,
        {"AccountAlias", "portfolio", "DateTime", "FunctionalCurrency", "FXCurrency",
         "ActivityDescription", "Quantity", "Proceeds", "Cost", "RealizedP/L", "Code", "LevelOfDetail"})
in
    Result
