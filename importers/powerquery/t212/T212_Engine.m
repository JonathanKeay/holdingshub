// ============================================================
// T212 Engine  (connection only)
// Turns the raw rows from "T212 Source Rows" into HoldingsHub rows.
// References queries only - no file access of its own.
//
// Returns a record with four tables, loaded by the four output queries:
//   All     - every HoldingsHub row the T212 history produces
//   Import  - only rows after each account's cutoff (save as CSV)
//   Review  - rows held back for a manual decision
//   Checks  - status summary, per-file and per-account counts
//
// Structural problems stop the refresh with a named T212.* error,
// never silently dropping or guessing:
//   T212.UnknownAction, T212.CrossAccountId, T212.DuplicateIdInFile,
//   T212.ConflictingDuplicate, T212.BadTimestamp, T212.BadNumber,
//   T212.MissingSetting (plus T212.UnrecognisedSchema / T212.Bad*
//   from the source and settings queries).
// Row-level problems are held in T212 Review instead.
//
// T212-specific only; nothing here is a generic HoldingsHub rule.
// ============================================================
let
    Src = #"T212 Source Rows",
    Settings = #"T212 Settings",
    InstrumentMap = #"T212 Instrument Map",

    // ---------------------------------------------------------------- constants
    BuyActions = {"Market buy", "Limit buy", "Stop buy", "Stop limit buy"},
    SellActions = {"Market sell", "Limit sell", "Stop sell", "Stop limit sell"},
    SplitActions = {"Stock split open", "Stock split close"},
    DividendActions = {"Dividend (Ordinary)", "Dividend (Dividend)", "Dividend (Bonus)"},
    CashActions = {"Deposit", "Withdrawal", "Interest on cash", "Result adjustment"},
    KnownActions = BuyActions & SellActions & SplitActions & DividendActions & CashActions,
    FeeColumns = {"Currency conversion fee", "Transaction fee", "Finra fee", "Stamp duty reserve tax", "Stamp duty", "French transaction tax"},
    Sep = "#(tab)",
    OutputColumns = {"portfolio", "ticker", "transaction_type", "date_time", "quantity", "price", "fee", "fxrate", "cash_value", "notes"},

    // ---------------------------------------------------------------- helpers
    Blank = (v as any) as logical => v = null or Text.Trim(Text.From(v)) = "",
    Txt = (v as any) as nullable text => if Blank(v) then null else Text.Trim(Text.From(v)),
    Num = (v as any, where as text) as nullable number =>
        let
            t = if Blank(v) then null else Text.Trim(Text.From(v))
        in
            if t = null or t = "Not available" then null
            else
                try Number.FromText(t, "en-US")
                otherwise error Error.Record("T212.BadNumber", "Value '" & t & "' in " & where & " is not a number."),
    // Canonical text for comparing numbers across exports (8 dp).
    Canon = (n as nullable number) as text =>
        if n = null then "" else Number.ToText(Number.Round(n, 8), "0.########", "en-US"),
    // Output format: plain decimal text, full precision (12 dp), never
    // scientific notation, never a locale comma - so Excel's display
    // rounding cannot shorten a split ratio or an 8-10 dp share count.
    Fmt = (n as nullable number) as text =>
        if n = null then "" else Number.ToText(Number.Round(n, 12), "0.############", "en-US"),
    ParseUtc = (raw as any, where as text) as datetime =>
        let
            t0 = Text.Trim(Text.From(raw ?? "")),
            t1 =
                if Text.EndsWith(t0, "+00:00") then Text.Start(t0, Text.Length(t0) - 6)
                else if Text.EndsWith(t0, "Z") then Text.Start(t0, Text.Length(t0) - 1)
                else t0,
            otherZone = Text.Contains(t1, "+") or (Text.Length(t1) > 19 and Text.Contains(Text.Range(t1, 19), "-")),
            t2 = if Text.Contains(t1, ".") then Text.BeforeDelimiter(t1, ".") else t1,
            t3 = Text.Replace(t2, "T", " "),
            parsed = try DateTime.FromText(t3, [Format = "yyyy-MM-dd HH:mm:ss", Culture = "en-US"]) otherwise null
        in
            // Kept as UTC throughout - never converted to the PC's local time.
            if otherZone or parsed = null then
                error Error.Record("T212.BadTimestamp", "Unrecognised timestamp '" & t0 & "' at " & where & " - expected UTC yyyy-MM-dd HH:mm:ss.")
            else
                parsed,
    TimeText = (t as datetime) as text => DateTime.ToText(t, [Format = "yyyy-MM-dd HH:mm:ss", Culture = "en-US"]),
    CleanNotes = (v as nullable text) as nullable text =>
        if v = null then null else Text.Trim(Text.Replace(Text.Replace(v, "#(cr)", " "), "#(lf)", " ")),

    // ---------------------------------------------------------------- 1. normalise
    DataRows = Table.SelectRows(Src, each [Line] <> null),
    Normalised = Table.FromRecords(
        Table.TransformRows(
            DataRows,
            (r) =>
                let
                    where = r[File] & " row " & Text.From(r[Line]),
                    n = (c as text) => Num(Record.Field(r, c), where & " column '" & c & "'"),
                    t = ParseUtc(r[TimeRaw], where),
                    timeKey = TimeText(t),
                    id = Txt(r[ID]),
                    action = Txt(r[Action]) ?? "",
                    ticker = Txt(r[Ticker]),
                    shares = n("No. of shares"),
                    price = n("Price / share"),
                    total = n("Total"),
                    feeValues = List.Transform(FeeColumns, (c) => n(c) ?? 0),
                    feeCcys = List.Distinct(
                        List.RemoveNulls(
                            List.Transform(
                                List.Positions(FeeColumns),
                                (i) => if feeValues{i} <> 0 then Txt(Record.Field(r, "Currency (" & FeeColumns{i} & ")")) ?? "?" else null
                            )
                        )
                    ),
                    key =
                        if id <> null then "ID|" & id
                        else Text.Combine({"NOID", action, timeKey, ticker ?? "", Canon(shares), Canon(price), Canon(total)}, "|"),
                    material = Text.Combine(
                        {action, timeKey, Canon(shares), Canon(price), Txt(Record.Field(r, "Currency (Price / share)")) ?? "",
                         Canon(n("Exchange rate")), Canon(total), Txt(Record.Field(r, "Currency (Total)")) ?? "", Canon(n("Withholding tax"))}
                        & List.Transform(feeValues, Canon),
                        "|"
                    )
                in
                    [
                        Account = r[Account], Portfolio = r[Portfolio], File = r[File], Line = r[Line],
                        Time = t, TimeKey = timeKey, Key = key, ID = id, Action = action,
                        Ticker = ticker, ISIN = Txt(r[ISIN]), Name = Txt(r[Name]), Notes = CleanNotes(Txt(r[Notes])),
                        Shares = shares, Price = price, PriceCcy = Txt(Record.Field(r, "Currency (Price / share)")),
                        ExchangeRate = n("Exchange rate"),
                        Total = total, TotalCcy = Txt(Record.Field(r, "Currency (Total)")),
                        Wht = n("Withholding tax"), WhtCcy = Txt(Record.Field(r, "Currency (Withholding tax)")),
                        Fees = List.Sum(feeValues), FeeCcys = Text.Combine(feeCcys, ","),
                        Material = material, Cosmetic = Text.Combine({ticker ?? "", Txt(r[ISIN]) ?? "", Txt(r[Name]) ?? ""}, " / ")
                    ]
        )
    ),
    Rows0 = Table.Buffer(Normalised),

    // ---------------------------------------------------------------- 2. file inventory
    FileList = Table.Distinct(Table.SelectColumns(Src, {"Account", "File", "TimeColumn", "UnknownColumns"}), {"Account", "File"}),
    FileStats = Table.Group(
        Rows0, {"Account", "File"},
        {
            {"RowCount", Table.RowCount, Int64.Type},
            {"MinTime", each List.Min([Time]), type datetime},
            {"MaxTime", each List.Max([Time]), type datetime}
        }
    ),
    FilesJoined = Table.ExpandTableColumn(
        Table.NestedJoin(FileList, {"Account", "File"}, FileStats, {"Account", "File"}, "S", JoinKind.LeftOuter),
        "S", {"RowCount", "MinTime", "MaxTime"}
    ),
    Files = Table.Buffer(Table.Sort(FilesJoined, {{"Account", Order.Ascending}, {"File", Order.Ascending}})),
    FileMaxDict = Record.FromList(
        List.Transform(Table.ToRecords(Files), each [MaxTime]),
        List.Transform(Table.ToRecords(Files), each [Account] & Sep & [File])
    ),

    // ---------------------------------------------------------------- 3. hard guards
    AccountsInFiles = List.Distinct(Src[Account]),
    MissingSettings = List.Difference(AccountsInFiles, Settings[Account]),
    CutoffDict = Record.FromList(Settings[CutoffUtc], Settings[Account]),
    UnknownActions = List.Select(List.Distinct(Rows0[Action]), each not List.Contains(KnownActions, _) and not Text.StartsWith(_, "Dividend (")),
    IdRows = Table.SelectRows(Rows0, each [ID] <> null),
    CrossAccount = Table.SelectRows(
        Table.Group(IdRows, {"ID"}, {{"Accounts", each List.Distinct([Account]), type list}, {"Files", each List.Distinct([File]), type list}}),
        each List.Count([Accounts]) > 1
    ),
    DupInFile = Table.SelectRows(Table.Group(IdRows, {"Account", "File", "ID"}, {{"N", Table.RowCount, Int64.Type}}), each [N] > 1),
    Conflicts = Table.SelectRows(
        Table.Group(IdRows, {"Account", "ID"}, {{"Signatures", each List.Distinct([Material]), type list}, {"Files", each List.Distinct([File]), type list}}),
        each List.Count([Signatures]) > 1
    ),
    Rows =
        if not List.IsEmpty(MissingSettings) then
            error Error.Record("T212.MissingSetting", "T212_Settings has no LastImportedUTC row for account(s): " & Text.Combine(MissingSettings, ", "))
        else if not List.IsEmpty(UnknownActions) then
            error Error.Record(
                "T212.UnknownAction",
                "Unrecognised Trading 212 Action(s): " & Text.Combine(UnknownActions, ", ") &
                " - found in: " & Text.Combine(List.Distinct(Table.SelectRows(Rows0, each List.Contains(UnknownActions, [Action]))[File]), "; ") &
                ". The importer must be extended (with approval) before these rows can be handled; they are never silently dropped."
            )
        else if not Table.IsEmpty(CrossAccount) then
            error Error.Record(
                "T212.CrossAccountId",
                Text.From(Table.RowCount(CrossAccount)) & " T212 transaction ID(s) appear under both ISA and TRD. " &
                "A file is probably in the wrong folder. Files involved: " & Text.Combine(List.Sort(List.Distinct(List.Combine(CrossAccount[Files]))), "; ")
            )
        else if not Table.IsEmpty(DupInFile) then
            error Error.Record(
                "T212.DuplicateIdInFile",
                "T212 ID " & DupInFile{0}[ID] & " appears more than once in " & DupInFile{0}[File] & "."
            )
        else if not Table.IsEmpty(Conflicts) then
            error Error.Record(
                "T212.ConflictingDuplicate",
                Text.From(Table.RowCount(Conflicts)) & " T212 ID(s) have different amounts, shares, time or fees in different exports, e.g. " &
                Conflicts{0}[ID] & " in " & Text.Combine(Conflicts{0}[Files], "; ") & ". Investigate before importing."
            )
        else
            Table.Buffer(Table.AddColumn(Rows0, "FileMaxTime", each Record.Field(FileMaxDict, [Account] & Sep & [File]), type datetime)),

    // ---------------------------------------------------------------- 4. de-duplicate
    // Only across the files currently in the active source folders.
    // ID rows: one copy, taken from the most recent export (latest row
    // time in the file, then file name). No-ID rows (dividends): the
    // largest number of identical copies found in any single file, so
    // overlapping cumulative exports collapse to one transaction while
    // genuine identical twins inside one export are kept.
    Pick = (g as table) as table =>
        let
            Sorted = Table.Sort(g, {{"FileMaxTime", Order.Descending}, {"File", Order.Descending}, {"Line", Order.Ascending}}),
            PerFile = Table.Group(Sorted, {"File", "FileMaxTime"}, {{"Copies", Table.RowCount, Int64.Type}, {"R", each _, type table}}),
            Best = Table.Sort(PerFile, {{"Copies", Order.Descending}, {"FileMaxTime", Order.Descending}, {"File", Order.Descending}}){0}[R],
            Kept = if g{0}[ID] <> null then Table.FirstN(Sorted, 1) else Best,
            Cosmetic = List.Distinct(g[Cosmetic]),
            Extra = [
                SeenIn = Text.Combine(List.Sort(List.Distinct(g[File])), "; "),
                CosmeticVariants = if List.Count(Cosmetic) > 1 then Text.Combine(Cosmetic, "  vs  ") else null
            ]
        in
            Table.FromRecords(List.Transform(Table.ToRecords(Kept), (r) => r & Extra)),
    Grouped = Table.Group(Rows, {"Account", "Key"}, {{"G", each _, type table}}),
    Deduped = Table.Buffer(Table.Combine(List.Transform(Grouped[G], Pick))),

    // ---------------------------------------------------------------- 6. transform
    MapDict = Record.FromList(
        InstrumentMap[HoldingsHubTicker],
        List.Transform(Table.ToRecords(InstrumentMap), each [T212Ticker] & Sep & [PriceCurrency])
    ),
    MapTicker = (r as record) as nullable text =>
        let
            k = Text.Upper(r[Ticker] ?? "") & Sep & Text.Upper(r[PriceCcy] ?? "")
        in
            if Record.HasFields(MapDict, k) then Record.Field(MapDict, k)
            else if r[PriceCcy] = "USD" and r[Ticker] <> null then r[Ticker]
            else null,
    NotesFor = (r as record, extra as nullable text) as text =>
        Text.Combine(
            List.RemoveNulls({
                r[Ticker] ?? "CASH", r[Action],
                if r[ISIN] <> null then "ISIN " & r[ISIN] else null,
                extra, r[Notes],
                if r[ID] <> null then "T212 ID " & r[ID] else "T212 no-ID"
            }),
            " | "
        ),
    DateTimeOut = (t as datetime) as text => DateTime.ToText(t, [Format = "yyyy-MM-ddTHH:mm:ss", Culture = "en-US"]) & "+00:00",

    Ok = (r as record, t as text, tk as text, q as number, p as number, f as number, fx as nullable number, cv as nullable number, notes as text) as record =>
        [
            Outcome = "OK", Category = null, Reason = null, Src = r,
            portfolio = r[Portfolio], ticker = tk, transaction_type = t, date_time = DateTimeOut(r[Time]),
            quantity = Fmt(q), price = Fmt(p), fee = Fmt(f), fxrate = Fmt(fx), cash_value = Fmt(cv), notes = notes,
            CashValueNum = cv
        ],
    Hold = (r as record, category as text, reason as text) as record =>
        [
            Outcome = "REVIEW", Category = category, Reason = reason, Src = r,
            portfolio = r[Portfolio], ticker = null, transaction_type = null, date_time = DateTimeOut(r[Time]),
            quantity = null, price = null, fee = null, fxrate = null, cash_value = null, notes = NotesFor(r, null),
            CashValueNum = null
        ],

    TransformTrade = (r as record) as record =>
        let
            isBuy = List.Contains(BuyActions, r[Action]),
            sh = r[Shares], p = r[Price], er = r[ExchangeRate], pc = r[PriceCcy], tot = r[Total],
            tk = MapTicker(r),
            isGbpLine = pc = "GBP" or pc = "GBX",
            complete = sh <> null and sh > 0 and p <> null and er <> null and er > 0 and tot <> null and tot > 0,
            grossGbp = if complete then sh * p / er else null,
            expected = if not complete then null else if isBuy then grossGbp + r[Fees] else grossGbp - r[Fees]
        in
            if not complete then Hold(r, "Incomplete trade", "Trade row is missing shares, price, exchange rate or Total.")
            else if tk = null then Hold(r, "Unmapped instrument", "No T212_InstrumentMap entry for ticker '" & (r[Ticker] ?? "") & "' priced in " & (pc ?? "?") & ".")
            else if r[FeeCcys] <> "" and r[FeeCcys] <> "GBP" then Hold(r, "Fee currency", "Fee column(s) not in GBP: " & r[FeeCcys] & ".")
            else if Number.Abs(expected - tot) > 0.015 then
                Hold(r, "Fee/Total mismatch",
                    "Total " & Fmt(tot) & " does not equal shares x price / rate " & (if isBuy then "+" else "-") &
                    " fees (" & Fmt(Number.Round(expected, 4)) & "): an unknown or double-counted fee column?")
            else
                Ok(r, if isBuy then "BUY" else "SELL", tk, sh,
                    if pc = "GBX" then p / 100 else p,
                    Number.Round(r[Fees] * (if isGbpLine then 1 else er), 2),
                    if isGbpLine then 1 else Number.Round(1 / er, 6),
                    tot, NotesFor(r, null)),

    TransformRow = (r as record) as record =>
        let
            a = r[Action], tot = r[Total]
        in
            if r[TotalCcy] <> null and r[TotalCcy] <> "GBP" then Hold(r, "Non-GBP total", "Total is in " & r[TotalCcy] & ", not GBP.")
            else if List.Contains(BuyActions, a) or List.Contains(SellActions, a) then TransformTrade(r)
            else if a = "Deposit" then
                (if tot <> null and tot > 0 then Ok(r, "DEP", "CASH.GBP", 1, tot, 0, 1, tot, NotesFor(r, null))
                 else Hold(r, "Unexpected sign", "Deposit Total is not positive."))
            else if a = "Withdrawal" then
                (if tot <> null and tot < 0 then Ok(r, "WIT", "CASH.GBP", 1, -tot, 0, 1, -tot, NotesFor(r, null))
                 else Hold(r, "Unexpected sign", "Withdrawal Total is not negative."))
            else if a = "Interest on cash" then
                (if tot <> null and tot > 0 then Ok(r, "INT", "CASH.GBP", 1, tot, 0, 1, tot, NotesFor(r, null))
                 else Hold(r, "Unexpected sign", "Interest Total is zero or negative (a negative INT would increase cash in HoldingsHub)."))
            else if List.Contains(DividendActions, a) then
                (if tot <> null and tot > 0 and r[Shares] <> null and r[Price] <> null then
                    Ok(r, "DIV", "CASH.GBP", r[Shares],
                        r[Price] / (if r[PriceCcy] = "GBX" then 100 else 1),
                        (r[Wht] ?? 0) / (if r[WhtCcy] = "GBX" then 100 else 1),
                        1, tot,
                        NotesFor(r, "WHT " & Fmt(r[Wht] ?? 0) & " " & (r[WhtCcy] ?? "")))
                 else Hold(r, "Unexpected sign", "Dividend Total is zero/negative or shares/price are missing."))
            else if Text.StartsWith(a, "Dividend (") then
                Hold(r, "Dividend sub-type", "Unrecognised dividend type '" & a & "' (for example a return of capital) - needs a manual decision.")
            else if a = "Result adjustment" then
                (if tot <> null then Ok(r, "OTR", "CASH.GBP", 1, tot, 0, 1, tot, NotesFor(r, null))
                 else Hold(r, "Incomplete row", "Result adjustment has no Total."))
            else
                error Error.Record("T212.UnknownAction", "Unhandled action '" & a & "'."),

    // ---- splits: pair the open and close legs recorded at the same instant.
    // Validated from the two legs alone (the active folders need not hold
    // the full buy/sell history, so no position reconstruction is used).
    CleanRatio = (x as number) as nullable record =>
        let
            d = List.First(
                List.Select({1..1000}, (d) => Number.Abs(x * d - Number.Round(x * d)) <= 0.0000001 and Number.Round(x * d) >= 1 and Number.Round(x * d) <= 1000),
                null
            )
        in
            if d = null then null else [N = Number.Round(x * d), D = d],
    SplitRows = Table.SelectRows(Deduped, each List.Contains(SplitActions, [Action])),
    SplitGroups = Table.Group(SplitRows, {"Account", "TimeKey"}, {{"Legs", each _, type table}}),
    TransformSplit = (legsTable as table) as list =>
        let
            legs = Table.ToRecords(legsTable),
            opens = List.Select(legs, each [Action] = "Stock split open"),
            closes = List.Select(legs, each [Action] = "Stock split close"),
            o = if List.Count(opens) = 1 then opens{0} else null,
            c = if List.Count(closes) = 1 then closes{0} else null,
            valueO = if o = null or o[Shares] = null or o[Price] = null then null else o[Shares] * o[Price],
            valueC = if c = null or c[Shares] = null or c[Price] = null then null else c[Shares] * c[Price],
            ratio = if valueO = null or valueC = null or c[Shares] <= 0 or o[Shares] <= 0 then null else CleanRatio(o[Shares] / c[Shares]),
            why =
                if o = null or c = null then Text.From(List.Count(opens)) & " open / " & Text.From(List.Count(closes)) & " close legs at the same time"
                else if o[Ticker] <> c[Ticker] or o[ISIN] <> c[ISIN] then "ticker/ISIN differs between the legs"
                else if valueO = null or valueC = null or o[Shares] <= 0 or c[Shares] <= 0 then "missing share counts or prices"
                else if Number.Abs((o[Total] ?? 0) - (c[Total] ?? 0)) > 0.01 or Number.Abs(valueO - valueC) > 0.005 * List.Max({valueO, valueC}) then "legs are not value-preserving"
                else if ratio = null then "ratio " & Fmt(o[Shares]) & " / " & Fmt(c[Shares]) & " is not a clean split ratio"
                else if MapTicker(o) = null then "no T212_InstrumentMap entry for " & (o[Ticker] ?? "") & " / " & (o[PriceCcy] ?? "")
                else null
        in
            if why <> null then
                List.Transform(legs, (x) => Hold(x, "Split needs review", "Stock split: " & why & ". No SPL row was produced."))
            else
                {
                    Ok(o, "SPL", MapTicker(o), ratio[N] / ratio[D], 0, 0, null, null,
                        Text.Combine({
                            o[Ticker], "T212 stock split " & Text.From(ratio[N]) & " for " & Text.From(ratio[D]),
                            "close " & Fmt(c[Shares]) & " -> open " & Fmt(o[Shares]),
                            "T212 IDs " & (c[ID] ?? "?") & "/" & (o[ID] ?? "?")
                        }, " | "))
                },

    NonSplit = Table.SelectRows(Deduped, each not List.Contains(SplitActions, [Action])),
    Produced = List.Transform(Table.ToRecords(NonSplit), TransformRow) & List.Combine(List.Transform(SplitGroups[Legs], TransformSplit)),

    // ---------------------------------------------------------------- 7. classify
    Classified = List.Transform(
        Produced,
        (p) =>
            let
                r = p[Src],
                cutoff = Record.Field(CutoffDict, r[Account]),
                // LastImportedUTC alone decides what goes to Import - no calendar-year logic.
                status =
                    if p[Outcome] <> "OK" then "Review"
                    else if r[Time] <= cutoff then "Before cutoff"
                    else "Import",
                category = p[Category],
                reason = p[Reason]
            in
                [
                    Account = r[Account], Status = status, Category = category, Reason = reason,
                    #"Time (UTC)" = r[TimeKey], #"T212 Action" = r[Action], #"T212 Ticker" = r[Ticker],
                    #"T212 Total" = Fmt(r[Total]), #"T212 Key" = r[Key], #"Source files" = r[SeenIn],
                    #"Cosmetic differences" = r[CosmeticVariants],
                    portfolio = p[portfolio], ticker = p[ticker], transaction_type = p[transaction_type], date_time = p[date_time],
                    quantity = p[quantity], price = p[price], fee = p[fee], fxrate = p[fxrate], cash_value = p[cash_value], notes = p[notes],
                    CashValueNum = p[CashValueNum], SortTime = r[Time]
                ]
    ),
    Everything = Table.Buffer(
        Table.Sort(
            Table.FromRecords(Classified),
            {{"SortTime", Order.Ascending}, {"Account", Order.Ascending}, {"T212 Key", Order.Ascending}}
        )
    ),

    // ---------------------------------------------------------------- 8. outputs
    AllColumns = {"Account", "Status", "Time (UTC)", "T212 Action", "T212 Key", "Source files"} & OutputColumns,
    All = Table.SelectColumns(Table.SelectRows(Everything, each [transaction_type] <> null), AllColumns),
    Import = Table.SelectColumns(Table.SelectRows(Everything, each [Status] = "Import"), OutputColumns),
    ReviewColumns = {"Account", "Category", "Reason", "Time (UTC)", "T212 Action", "T212 Ticker", "T212 Total", "T212 Key", "Source files"} & OutputColumns,
    Review = Table.SelectColumns(Table.SelectRows(Everything, each [Status] = "Review"), ReviewColumns),

    // ---------------------------------------------------------------- 9. checks
    Accounts = List.Sort(List.Distinct(AccountsInFiles & Settings[Account])),
    ReviewCount = Table.RowCount(Review),
    UnknownColumnFiles = Table.SelectRows(Files, each [UnknownColumns] <> null and [UnknownColumns] <> ""),
    // Gap check: if an account's active exports only start AFTER its
    // LastImportedUTC, rows in between may be missing from the active
    // folder (add an export covering that period).
    ActiveStartsAfterCutoff = (acc as text) as logical =>
        let
            first = List.Min(Table.SelectRows(Rows, each [Account] = acc)[Time])
        in
            first <> null and first > Record.Field(CutoffDict, acc),
    WarnCount = Table.RowCount(UnknownColumnFiles) + List.Count(List.Select(Accounts, ActiveStartsAfterCutoff)),
    CheckLine = (sectionName as text, account as text, item as text, value as any, status as text) as record =>
        [Section = sectionName, Account = account, Item = item, Value = if value = null then "" else Text.From(value), Status = status],
    OverallRow = CheckLine(
        "STATUS", "", "Overall",
        if ReviewCount > 0 then "ACTION NEEDED: " & Text.From(ReviewCount) & " row(s) in T212 Review - resolve before importing"
        else if WarnCount > 0 then "CHECK: " & Text.From(WarnCount) & " warning(s) below"
        else "READY: T212 Import can be saved as CSV and imported",
        if ReviewCount > 0 then "ACTION" else if WarnCount > 0 then "WARN" else "OK"
    ),
    AccountRows = List.Combine(
        List.Transform(
            Accounts,
            (acc) =>
                let
                    ev = Table.SelectRows(Everything, each [Account] = acc),
                    raw = Table.RowCount(Table.SelectRows(Rows, each [Account] = acc)),
                    uniq = Table.RowCount(Table.SelectRows(Deduped, each [Account] = acc)),
                    imp = Table.SelectRows(ev, each [Status] = "Import"),
                    lastTime = List.Max(Table.SelectRows(ev, each [transaction_type] <> null)[SortTime]),
                    cutoff = Record.Field(CutoffDict, acc),
                    suggested = if lastTime = null or lastTime < cutoff then cutoff else lastTime,
                    accRows = Table.SelectRows(Rows, each [Account] = acc),
                    firstTime = List.Min(accRows[Time]),
                    lastSource = List.Max(accRows[Time]),
                    types = List.Sort(List.Distinct(imp[transaction_type]))
                in
                    {
                        CheckLine("ACCOUNT", acc, "Cutoff (LastImportedUTC)", TimeText(cutoff), "INFO"),
                        CheckLine("ACCOUNT", acc, "Active exports cover (UTC)",
                            if firstTime = null then "no data rows in the active folder" else TimeText(firstTime) & " to " & TimeText(lastSource), "INFO"),
                        CheckLine("ACCOUNT", acc, "Active exports reach back to the cutoff",
                            if ActiveStartsAfterCutoff(acc) then "NO - the active exports start after LastImportedUTC; rows in between may be missing. Add an export covering that period." else "yes",
                            if ActiveStartsAfterCutoff(acc) then "WARN" else "OK"),
                        CheckLine("ACCOUNT", acc, "Rows in active exports", raw, "INFO"),
                        CheckLine("ACCOUNT", acc, "Unique T212 rows after de-duplication", uniq, "INFO"),
                        CheckLine("ACCOUNT", acc, "Duplicate copies removed", raw - uniq, "INFO"),
                        CheckLine("ACCOUNT", acc, "HoldingsHub rows at/before cutoff (already imported)", Table.RowCount(Table.SelectRows(ev, each [Status] = "Before cutoff")), "INFO"),
                        CheckLine("ACCOUNT", acc, "HoldingsHub rows to import (T212 Import)", Table.RowCount(imp), "INFO"),
                        CheckLine("ACCOUNT", acc, "Review rows", Table.RowCount(Table.SelectRows(ev, each [Status] = "Review")), if Table.RowCount(Table.SelectRows(ev, each [Status] = "Review")) > 0 then "ACTION" else "OK"),
                        CheckLine("ACCOUNT", acc, "Suggested next cutoff (after importing T212 Import)", TimeText(suggested), "INFO")
                    }
                    & List.Transform(
                        types,
                        (t) =>
                            let tr = Table.SelectRows(imp, each [transaction_type] = t)
                            in CheckLine("IMPORT", acc, t, Text.From(Table.RowCount(tr)) & " row(s), cash_value total " & Fmt(Number.Round(List.Sum(List.RemoveNulls(tr[CashValueNum])) ?? 0, 2)), "INFO")
                    )
        )
    ),
    FileRows = List.Transform(
        Table.ToRecords(Files),
        (f) =>
            CheckLine(
                "FILE", f[Account], f[File],
                if f[RowCount] = null then "no data rows (no activity)"
                else Text.From(f[RowCount]) & " rows, " & TimeText(f[MinTime]) & " to " & TimeText(f[MaxTime]) & " UTC, time column '" & (f[TimeColumn] ?? "") & "'" &
                    (if f[UnknownColumns] <> null and f[UnknownColumns] <> "" then ", UNKNOWN columns: " & f[UnknownColumns] else ""),
                if f[UnknownColumns] <> null and f[UnknownColumns] <> "" then "WARN" else "INFO"
            )
    ),
    CosmeticRows = List.Transform(
        Table.ToRecords(Table.SelectRows(Deduped, each [CosmeticVariants] <> null)),
        (r) => CheckLine("INFO", r[Account], "Ticker/ISIN/Name differs between exports for " & r[Key] & " (newest export used)", r[CosmeticVariants], "INFO")
    ),
    Checks = Table.FromRecords(
        {OverallRow} & AccountRows & FileRows & CosmeticRows,
        type table [Section = text, Account = text, Item = text, Value = text, Status = text]
    )
in
    [All = All, Import = Import, Review = Review, Checks = Checks]
