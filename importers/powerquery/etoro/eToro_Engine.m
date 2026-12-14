// ============================================================
// eToro Engine  (connection only)
// Turns the raw statement rows from "eToro Source Rows" into HoldingsHub
// rows. References queries only - no file access of its own.
//
// Source roles:
//   Account Activity  - the ONLY transaction/event feed
//   Dividends         - withholding/GBP detail for dividend notes (not a feed)
//   Closed Positions  - native close/open rates, copied-from, validation
//   Holdings          - native open rates, snapshot replay validation
//   Account/Financial Summary - control totals (Checks only)
//
// Returns a record with four tables, loaded by the four output queries:
//   All, Import, Review, Checks.
//
// Structural problems stop the refresh with a named eToro.* error:
//   eToro.UnknownType, eToro.DuplicateKeyInFile, eToro.ConflictingDuplicate,
//   eToro.BadTimestamp, eToro.BadNumber, eToro.UnrecognisedStatement,
//   eToro.NotUsdAccount (plus eToro.Bad* from the settings queries).
// Row-level problems are held in eToro Review instead.
//
// eToro-specific only; nothing here is a generic HoldingsHub rule.
// ============================================================
let
    Src = Table.Buffer(#"eToro Source Rows"),
    Settings = #"eToro Settings",
    InstrumentMap = #"eToro Instrument Map",
    Cutoff = Settings[CutoffUtc],
    Portfolio = Settings[Portfolio],

    // ---------------------------------------------------------------- constants
    KnownTypes = {
        "Open Position", "Position closed", "Dividend", "Deposit", "Deposit Conversion Fee",
        "Stocks lending", "Adjustment", "Start Copy", "Stop Copy"
    },
    SupportedCcys = {"USD", "EUR", "GBP"},
    SupportedAssetTypes = {"Stocks"},
    // Plausible USD per 1 unit of the instrument/deposit currency.
    FxRange = [EUR = {0.8, 1.6}, GBP = {1.0, 2.0}],
    // Account Summary lines the importer understands, and the Activity
    // total that must equal each one.
    SummaryHandled = {
        {"Deposits", "Deposit", "Amount"},
        {"Adjustments", "Adjustment", "Amount"},
        {"Profit or Loss (Closed positions only)", "Position closed", "REC"},
        {"Dividends", "Dividend", "Amount"},
        {"Stocks Lending", "Stocks lending", "Amount"},
        {"Deposit/Withdrawal FX Conversion Fee", "Deposit Conversion Fee", "Amount"}
    },
    // Account Summary lines the importer does NOT handle: must be zero.
    SummaryMustBeZero = {
        "Internal Transfer", "Transfer to Trading (from eToro Money)", "Refunds", "Credits",
        "Dividend CFD", "Transfer in", "Transfer out", "Overnight Fees", "Opening and Closing Spread",
        "Admin Fees", "SDRT Charge", "Withdrawals", "Transfer to eToro Money (from Trading)", "Withdrawal Fees"
    },
    FinancialHandled = {"Stocks (Profit or Loss)", "Stocks Lending", "Stock and ETF Dividends (Profit)", "Income from Refunds"},
    OutputColumns = {"portfolio", "ticker", "transaction_type", "date_time", "quantity", "price", "fee", "fxrate", "cash_value", "notes"},
    Tol = 0.011,
    FarFuture = #datetime(9999, 12, 31, 0, 0, 0),

    // ---------------------------------------------------------------- helpers
    CellText = (v as any) as text => if v = null then "" else Text.Trim(Text.From(v)),
    Blank = (v as any) as logical => v = null or CellText(v) = "" or CellText(v) = "-",
    Txt = (v as any) as nullable text => if Blank(v) then null else CellText(v),
    Num = (v as any, where as text) as nullable number =>
        if v is number then v
        else if Blank(v) then null
        else
            let
                t0 = Text.Remove(CellText(v), {",", " "}),
                neg = Text.StartsWith(t0, "(") and Text.EndsWith(t0, ")"),
                t1 = if neg then Text.Middle(t0, 1, Text.Length(t0) - 2) else t0,
                n = try Number.FromText(t1, "en-US") otherwise null
            in
                if n = null then error Error.Record("eToro.BadNumber", "Value '" & CellText(v) & "' in " & where & " is not a number.")
                else if neg then -n else n,
    ParseTime = (v as any, where as text) as datetime =>
        let
            t = CellText(v),
            parsed =
                if v is datetime then v
                else if v is date then DateTime.From(v)
                else
                    try DateTime.FromText(t, [Format = "dd/MM/yyyy HH:mm:ss", Culture = "en-GB"])
                    otherwise try DateTime.FromText(t, [Format = "dd/MM/yyyy", Culture = "en-GB"])
                    otherwise null
        in
            // eToro statement times are UTC (verified: a US-open buy at 13:30:25 in July).
            if parsed = null then
                error Error.Record("eToro.BadTimestamp", "Unrecognised date/time '" & t & "' at " & where & " - expected dd/MM/yyyy HH:mm:ss.")
            else
                parsed,
    ParseDate = (v as any, where as text) as date =>
        if v is number then Date.From(#datetime(1899, 12, 30, 0, 0, 0) + #duration(Number.RoundDown(v), 0, 0, 0))
        else Date.From(ParseTime(v, where)),
    Canon = (n as nullable number) as text =>
        if n = null then "" else Number.ToText(Number.Round(n, 8), "0.########", "en-US"),
    Fmt = (n as nullable number) as text =>
        if n = null then "" else Number.ToText(Number.Round(n, 12), "0.############", "en-US"),
    TimeText = (t as datetime) as text => DateTime.ToText(t, [Format = "yyyy-MM-dd HH:mm:ss", Culture = "en-US"]),
    DateText = (d as date) as text => Date.ToText(d, [Format = "yyyy-MM-dd", Culture = "en-US"]),
    DateTimeOut = (t as datetime) as text => DateTime.ToText(t, [Format = "yyyy-MM-ddTHH:mm:ss", Culture = "en-US"]) & "+00:00",
    ParseLeverage = (v as any) as nullable number =>
        let t = Text.Remove(Text.Upper(CellText(v)), {"X", " "})
        in if t = "" or t = "-" then null else try Number.FromText(t, "en-US") otherwise -1,

    // ---------------------------------------------------------------- sheet parsing
    Grouped = Table.Buffer(Table.Group(Src, {"File", "Sheet"}, {{"Lines", each Table.Sort(_, {{"Line", Order.Ascending}}), type table}})),
    FilesList = List.Sort(List.Distinct(Src[File])),
    SheetLines = (file as text, sheet as text) as list =>
        let m = Table.SelectRows(Grouped, each [File] = file and [Sheet] = sheet)
        in if Table.IsEmpty(m) then {} else Table.ToRecords(m{0}[Lines]),
    // Finds the header row (the first row containing every required column
    // name) and returns one record per non-blank row below it, with the
    // wanted columns picked by header name (never by position).
    ParseTable = (file as text, sheet as text, wanted as list, required as list) as record =>
        let
            lines = SheetLines(file, sheet),
            texts = List.Transform(lines, each List.Transform([Cells], CellText)),
            hdrPos = List.PositionOf(List.Transform(texts, (t) => List.ContainsAll(t, required)), true),
            found = hdrPos >= 0,
            header = if found then texts{hdrPos} else {},
            idx = List.Transform(wanted, (c) => List.PositionOf(header, c)),
            body = if found then List.Skip(lines, hdrPos + 1) else {},
            nonBlank = List.Select(body, (l) => List.AnyTrue(List.Transform(l[Cells], each CellText(_) <> ""))),
            recs = List.Transform(
                nonBlank,
                (l) =>
                    Record.FromList(
                        {file, l[Line]} & List.Transform(idx, (i) => if i >= 0 and i < List.Count(l[Cells]) then l[Cells]{i} else null),
                        {"File", "Line"} & wanted
                    )
            )
        in
            [Present = List.Count(lines) > 0, Found = found, Rows = recs],
    // Account Summary / Financial Summary: label in the first cell, USD value in the second.
    LabelValues = (file as text, sheet as text) as list =>
        List.Transform(
            List.Select(SheetLines(file, sheet), each List.Count([Cells]) >= 1 and CellText([Cells]{0}) <> ""),
            (l) => [Label = CellText(l[Cells]{0}), Value = if List.Count(l[Cells]) >= 2 then l[Cells]{1} else null]
        ),
    Lookup = (pairs as list, label as text) as any =>
        let m = List.Select(pairs, each [Label] = label) in if List.IsEmpty(m) then null else m{0}[Value],

    ActivityCols = {"Date", "Type", "Details", "Amount", "Units / Contracts", "Realized Equity Change", "Realized Equity", "Balance", "Position ID", "Asset type", "NWA"},
    ActivityRequired = List.RemoveItems(ActivityCols, {"NWA"}),
    ClosedCols = {"Position ID", "Action", "Long / Short", "Amount", "Units / Contracts", "Open Date", "Close Date", "Leverage", "Profit(USD)", "Open Rate", "Close Rate", "Copied From", "Type", "ISIN"},
    ClosedRequired = {"Position ID", "Long / Short", "Amount", "Units / Contracts", "Leverage", "Profit(USD)", "Open Rate", "Close Rate", "Copied From", "Type"},
    HoldingsCols = {"Snapshot Date", "Asset", "Position ID", "Direction", "Open Date", "Leverage", "Open Rate", "Units", "Type", "ISIN"},
    HoldingsRequired = {"Snapshot Date", "Position ID", "Direction", "Leverage", "Open Rate", "Units", "Type"},
    DividendCols = {"Date of Payment", "Instrument Name", "Net Dividend Received (USD)", "Net Dividend Received (GBP)", "Withholding Tax Rate (%)", "Withholding Tax Amount (USD)", "Position ID"},
    DividendRequired = {"Date of Payment", "Net Dividend Received (USD)", "Position ID"},

    // ---------------------------------------------------------------- 1. per-file statement model
    FileModel = (file as text) as record =>
        let
            summary = LabelValues(file, "Account Summary"),
            ccyLine = List.Select(summary, each Text.StartsWith([Label], "Account Summary (")),
            ccy = if List.IsEmpty(ccyLine) then null else Text.BetweenDelimiters(ccyLine{0}[Label], "(", ")"),
            startT = ParseTime(Lookup(summary, "Start Date"), file & " Account Summary 'Start Date'"),
            endT = ParseTime(Lookup(summary, "End Date"), file & " Account Summary 'End Date'"),
            // "Date Created" is optional; when the statement was created after
            // its End Date, it is complete up to the End Date.
            created = try ParseTime(Lookup(summary, "Date Created"), file) otherwise null,
            act = ParseTable(file, "Account Activity", ActivityCols, ActivityRequired),
            closed = ParseTable(file, "Closed Positions", ClosedCols, ClosedRequired),
            holdings = ParseTable(file, "Holdings", HoldingsCols, HoldingsRequired),
            divs = ParseTable(file, "Dividends", DividendCols, DividendRequired),
            fin = LabelValues(file, "Financial Summary"),
            checkedCcy =
                if ccy <> "USD" then
                    error Error.Record("eToro.NotUsdAccount", "File '" & file & "': the Account Summary is not in USD ('" & (ccy ?? "not found") &
                        "'). This importer is built for the USD eToro account only.")
                else if not act[Found] then
                    error Error.Record("eToro.UnrecognisedStatement", "File '" & file & "': the Account Activity sheet has no recognisable header row.")
                else ccy,
            where = (sheet as text, line as number) => file & " " & sheet & " row " & Text.From(line),
            activity = List.Transform(
                act[Rows],
                (r) =>
                    let
                        w = where("Account Activity", r[Line]),
                        t = ParseTime(r[Date], w),
                        typ = CellText(r[Type]),
                        details = Txt(r[Details]),
                        pair = if details <> null and Text.Contains(details, "/") then {Text.BeforeDelimiter(details, "/", {0, RelativePosition.FromEnd}), Text.AfterDelimiter(details, "/", {0, RelativePosition.FromEnd})} else {null, null}
                    in
                        [
                            File = file, Line = r[Line], Time = t, TimeKey = TimeText(t), Type = typ, Details = details,
                            Symbol = if pair{0} = null then null else Text.Upper(Text.Trim(pair{0})),
                            Ccy = if pair{1} = null then null else Text.Upper(Text.Trim(pair{1})),
                            Amount = Num(r[Amount], w & " 'Amount'"),
                            Units = Num(r[#"Units / Contracts"], w & " 'Units / Contracts'"),
                            REC = Num(r[#"Realized Equity Change"], w & " 'Realized Equity Change'"),
                            RE = Num(r[#"Realized Equity"], w & " 'Realized Equity'"),
                            Balance = Num(r[Balance], w & " 'Balance'"),
                            PID = Txt(r[#"Position ID"]),
                            AssetType = Txt(r[#"Asset type"]),
                            NWA = Num(r[NWA], w & " 'NWA'") ?? 0
                        ]
            ),
            // Balance movement against the previous Activity row of the SAME file
            withDelta = List.Transform(
                List.Positions(activity),
                (i) =>
                    activity{i} & [
                        BalanceDelta =
                            if i = 0 or activity{i}[Balance] = null or activity{i - 1}[Balance] = null then null
                            else activity{i}[Balance] - activity{i - 1}[Balance]
                    ]
            ),
            closedRows = List.Transform(
                closed[Rows],
                (r) =>
                    let w = where("Closed Positions", r[Line]) in
                    [
                        File = file, Line = r[Line], PID = Txt(r[#"Position ID"]), Action = Txt(r[Action]),
                        Direction = Txt(r[#"Long / Short"]), Amount = Num(r[Amount], w & " 'Amount'"),
                        Units = Num(r[#"Units / Contracts"], w & " 'Units / Contracts'"),
                        Leverage = ParseLeverage(r[Leverage]), Profit = Num(r[#"Profit(USD)"], w & " 'Profit(USD)'"),
                        OpenRate = Num(r[#"Open Rate"], w & " 'Open Rate'"), CloseRate = Num(r[#"Close Rate"], w & " 'Close Rate'"),
                        CopiedFrom = Txt(r[#"Copied From"]), AssetType = Txt(r[Type])
                    ]
            ),
            holdingRows = List.Transform(
                holdings[Rows],
                (r) =>
                    let w = where("Holdings", r[Line]) in
                    [
                        File = file, Line = r[Line], Snapshot = ParseDate(r[#"Snapshot Date"], w & " 'Snapshot Date'"),
                        PID = Txt(r[#"Position ID"]), Direction = Txt(r[Direction]), Leverage = ParseLeverage(r[Leverage]),
                        OpenRate = Num(r[#"Open Rate"], w & " 'Open Rate'"), Units = Num(r[Units], w & " 'Units'"), AssetType = Txt(r[Type])
                    ]
            ),
            divRows = List.Transform(
                divs[Rows],
                (r) =>
                    let w = where("Dividends", r[Line]) in
                    [
                        File = file, Line = r[Line], PayDate = ParseDate(r[#"Date of Payment"], w & " 'Date of Payment'"),
                        PID = Txt(r[#"Position ID"]), NetUsd = Num(r[#"Net Dividend Received (USD)"], w & " 'Net Dividend Received (USD)'"),
                        NetGbp = Num(r[#"Net Dividend Received (GBP)"], w & " 'Net Dividend Received (GBP)'"),
                        WhtRate = Txt(r[#"Withholding Tax Rate (%)"]),
                        WhtUsd = Num(r[#"Withholding Tax Amount (USD)"], w & " 'Withholding Tax Amount (USD)'")
                    ]
            )
        in
            [
                File = file, Ccy = checkedCcy, Start = startT, End = endT, Created = created,
                CompleteThrough = if created <> null and created > endT then endT else null, Summary = summary, Financial = fin,
                Activity = if checkedCcy = "USD" then withDelta else {}, Closed = closedRows, Holdings = holdingRows, Dividends = divRows,
                SheetStatus = [Closed = closed, Holdings = holdings, Dividends = divs]
            ],
    Models = List.Buffer(List.Transform(FilesList, FileModel)),
    // Newest statement first: latest End Date, then file name.
    FileRank =
        if List.IsEmpty(Models) then {}
        else Table.Sort(
            Table.FromRecords(List.Transform(Models, (m) => [File = m[File], End = m[End]])),
            {{"End", Order.Descending}, {"File", Order.Descending}}
        )[File],
    RankOf = (file as text) as number => List.PositionOf(FileRank, file),

    AllActivity = List.Combine(List.Transform(Models, each [Activity])),
    AllClosed = List.Combine(List.Transform(Models, each [Closed])),
    AllHoldings = List.Combine(List.Transform(Models, each [Holdings])),
    AllDividends = List.Combine(List.Transform(Models, each [Dividends])),

    // ---------------------------------------------------------------- 2. copy trading
    // Copy windows come from Start Copy / Stop Copy rows of the same file
    // (matched by the copy ID in Position ID). A position is treated as
    // copied if Closed Positions names a "Copied From" trader, or if it was
    // opened/closed inside a copy window without moving the Balance
    // (manual trades move Balance by their Amount; copied trades are paid
    // from the copy allocation instead).
    CopyWindows = List.Combine(
        List.Transform(
            Models,
            (m) =>
                List.Transform(
                    List.Select(m[Activity], each [Type] = "Start Copy"),
                    (s) =>
                        let
                            stops = List.Select(m[Activity], each [Type] = "Stop Copy" and [PID] = s[PID] and [Time] >= s[Time])
                        in
                            [File = m[File], From = s[Time], To = if List.IsEmpty(stops) then FarFuture else List.Min(List.Transform(stops, each [Time])), Trader = s[Details]]
                )
        )
    ),
    CopiedFromCP = List.Buffer(List.Distinct(List.Transform(List.Select(AllClosed, each [CopiedFrom] <> null and [PID] <> null), each [PID]))),
    CopyInfo = (r as record) as nullable text =>
        let
            windows = List.Select(CopyWindows, each [File] = r[File] and r[Time] >= [From] and r[Time] <= [To]),
            cp = List.Select(AllClosed, each [PID] = r[PID] and [CopiedFrom] <> null),
            balanceUnchanged = r[BalanceDelta] <> null and Number.Abs(r[BalanceDelta]) < 0.005,
            balanceMovedByAmount =
                r[BalanceDelta] <> null and r[Amount] <> null and
                (Number.Abs(r[BalanceDelta] + r[Amount]) < 0.005 or Number.Abs(r[BalanceDelta] - r[Amount]) < 0.005)
        in
            if not List.IsEmpty(cp) then "copied from " & cp{0}[CopiedFrom] & " (Closed Positions)"
            else if List.IsEmpty(windows) then null
            else if balanceUnchanged then "opened/closed during a copy of " & (windows{0}[Trader] ?? "?") & " without moving Balance"
            else if balanceMovedByAmount then null
            else "possibly copied: inside a copy of " & (windows{0}[Trader] ?? "?") & " and Balance moved by an unexpected amount",
    WithCopy0 = List.Transform(
        AllActivity,
        (r) => r & [Copy = if List.Contains({"Open Position", "Position closed", "Dividend"}, r[Type]) then CopyInfo(r) else null]
    ),
    // A close or dividend of a position whose OPEN was copied is copied too.
    CopiedOpenPids = List.Buffer(List.Distinct(List.Transform(List.Select(WithCopy0, each [Type] = "Open Position" and [Copy] <> null and [PID] <> null), each [PID]))),
    WithCopy = List.Transform(
        WithCopy0,
        (r) =>
            if r[Copy] = null and r[PID] <> null and List.Contains({"Position closed", "Dividend"}, r[Type]) and List.Contains(CopiedOpenPids, r[PID])
            then r & [Copy = "belongs to a copied position"]
            else r
    ),

    // ---------------------------------------------------------------- 3. keys and hard guards
    Keyed = List.Transform(
        WithCopy,
        (r) =>
            let
                strong =
                    if r[PID] = null then null
                    else if r[Type] = "Open Position" then "OPEN|" & r[PID]
                    else if r[Type] = "Position closed" then "CLOSE|" & r[PID] & "|" & r[TimeKey]
                    else if r[Type] = "Dividend" then "DIV|" & r[PID] & "|" & r[TimeKey]
                    else null,
                content = Text.Combine({"EVT", r[Type], r[TimeKey], r[Details] ?? "", r[PID] ?? "", Canon(r[Amount])}, "|"),
                // Balance / Realized Equity are deliberately NOT compared: they
                // are running totals of each statement.
                material = Text.Combine(
                    {r[Type], r[TimeKey], r[Details] ?? "", Canon(r[Amount]), Canon(r[Units]), Canon(r[REC]), r[PID] ?? "", r[AssetType] ?? "", Canon(r[NWA])},
                    "|"
                )
            in
                r & [Key = strong ?? content, Strong = strong <> null, Material = material, Rank = RankOf(r[File])]
    ),
    KeyedColumns = {
        "File", "Line", "Time", "TimeKey", "Type", "Details", "Symbol", "Ccy", "Amount", "Units", "REC", "RE", "Balance",
        "PID", "AssetType", "NWA", "BalanceDelta", "Copy", "Key", "Strong", "Material", "Rank"
    },
    Rows0 = Table.Buffer(Table.FromRecords(Keyed, KeyedColumns)),
    UnknownTypes = List.Select(List.Distinct(Rows0[Type]), each not List.Contains(KnownTypes, _)),
    StrongRows = Table.SelectRows(Rows0, each [Strong]),
    DupInFile = Table.SelectRows(Table.Group(StrongRows, {"File", "Key"}, {{"N", Table.RowCount, Int64.Type}}), each [N] > 1),
    Conflicts = Table.SelectRows(
        Table.Group(StrongRows, {"Key"}, {{"Signatures", each List.Distinct([Material]), type list}, {"Files", each List.Distinct([File]), type list}}),
        each List.Count([Signatures]) > 1
    ),
    Rows =
        if not List.IsEmpty(UnknownTypes) then
            error Error.Record(
                "eToro.UnknownType",
                "Unrecognised eToro Account Activity type(s): " & Text.Combine(UnknownTypes, ", ") & " - found in: " &
                Text.Combine(List.Distinct(Table.SelectRows(Rows0, each List.Contains(UnknownTypes, [Type]))[File]), "; ") &
                ". The importer must be extended (with approval) before these rows can be handled; they are never silently dropped."
            )
        else if not Table.IsEmpty(DupInFile) then
            error Error.Record("eToro.DuplicateKeyInFile", "eToro key " & DupInFile{0}[Key] & " appears more than once in " & DupInFile{0}[File] & ".")
        else if not Table.IsEmpty(Conflicts) then
            error Error.Record(
                "eToro.ConflictingDuplicate",
                Text.From(Table.RowCount(Conflicts)) & " eToro event(s) differ between statements (time, amount, units or details), e.g. " &
                Conflicts{0}[Key] & " in " & Text.Combine(Conflicts{0}[Files], "; ") & ". Investigate before importing."
            )
        else Rows0,

    // ---------------------------------------------------------------- 4. de-duplicate
    // Strong keys (position events): one copy, from the newest statement.
    // Content keys (deposits, fees, lending, copy start/stop, adjustments):
    // the largest number of identical copies found in any single statement,
    // so overlapping statements collapse while genuine twins are kept.
    Pick = (g as table) as list =>
        let
            Sorted = Table.Sort(g, {{"Rank", Order.Ascending}, {"Line", Order.Ascending}}),
            PerFile = Table.Group(Sorted, {"File", "Rank"}, {{"Copies", Table.RowCount, Int64.Type}, {"R", each _, type table}}),
            Best = Table.Sort(PerFile, {{"Copies", Order.Descending}, {"Rank", Order.Ascending}}){0}[R],
            Kept = if g{0}[Strong] then Table.FirstN(Sorted, 1) else Best,
            SeenIn = Text.Combine(List.Sort(List.Distinct(g[File])), "; ")
        in
            List.Transform(Table.ToRecords(Kept), (r) => r & [SeenIn = SeenIn]),
    DedupGroups = Table.Group(Rows, {"Key"}, {{"G", each _, type table}}),
    Deduped = List.Buffer(
        List.Sort(
            List.Combine(List.Transform(DedupGroups[G], Pick)),
            (a, b) =>
                let
                    c1 = Value.Compare(a[Time], b[Time]),
                    c2 = Value.Compare(a[Rank], b[Rank])
                in
                    if c1 <> 0 then c1 else if c2 <> 0 then c2 else Value.Compare(a[Line], b[Line])
        )
    ),

    // ---------------------------------------------------------------- 5. lookups
    MapKeys = List.Transform(Table.ToRecords(InstrumentMap), each [eToroSymbol] & "/" & [Currency]),
    MapTicker = (symbol as nullable text, ccy as nullable text) as nullable text =>
        let
            k = (symbol ?? "") & "/" & (ccy ?? ""),
            p = List.PositionOf(MapKeys, k)
        in
            if symbol = null or ccy = null then null
            else if p >= 0 then InstrumentMap{p}[HoldingsHubTicker]
            else if ccy = "USD" and not Text.Contains(symbol, ".") then symbol
            else null,
    // Native rates and position attributes by Position ID, from any statement.
    ClosedFor = (pid as nullable text) as list => if pid = null then {} else List.Select(AllClosed, each [PID] = pid),
    HoldingsFor = (pid as nullable text) as list => if pid = null then {} else List.Select(AllHoldings, each [PID] = pid),
    FirstNonNull = (xs as list) as any => List.First(List.RemoveNulls(xs), null),
    OpenRateFor = (pid) => FirstNonNull(List.Transform(ClosedFor(pid), each [OpenRate]) & List.Transform(HoldingsFor(pid), each [OpenRate])),
    CloseRateFor = (pid) => FirstNonNull(List.Transform(ClosedFor(pid), each [CloseRate])),
    ShapeProblem = (pid as nullable text) as nullable text =>
        let
            info = ClosedFor(pid) & HoldingsFor(pid),
            levs = List.Distinct(List.RemoveNulls(List.Transform(info, each [Leverage]))),
            dirs = List.Distinct(List.RemoveNulls(List.Transform(info, each [Direction]))),
            types = List.Distinct(List.RemoveNulls(List.Transform(info, each [AssetType])))
        in
            if List.AnyTrue(List.Transform(levs, each _ <> 1)) then "leverage " & Text.Combine(List.Transform(levs, Text.From), "/") & " (CFD)"
            else if List.AnyTrue(List.Transform(dirs, each _ <> "Long")) then "direction " & Text.Combine(dirs, "/") & " (short/CFD)"
            else if List.AnyTrue(List.Transform(types, each not List.Contains(SupportedAssetTypes, _))) then "statement type " & Text.Combine(types, "/")
            else null,
    OpenUnitsFor = (pid as nullable text) as nullable number =>
        let o = List.Select(Deduped, each [Type] = "Open Position" and [PID] = pid) in if pid = null or List.IsEmpty(o) then null else o{0}[Units],
    ConversionFeesAt = (timeKey as text) as list => List.Select(Deduped, each [Type] = "Deposit Conversion Fee" and [TimeKey] = timeKey),
    DepositsAt = (timeKey as text) as list => List.Select(Deduped, each [Type] = "Deposit" and [TimeKey] = timeKey),
    DividendDetail = (r as record) as nullable record =>
        let
            m = List.Select(
                AllDividends,
                each [PID] = r[PID] and [PayDate] = Date.From(r[Time]) and [NetUsd] <> null and r[Amount] <> null and Number.Abs([NetUsd] - r[Amount]) < 0.005
            )
        in
            if List.IsEmpty(m) then null else m{0},

    // ---------------------------------------------------------------- 6. transform
    NotesFor = (r as record, extra as list) as text =>
        Text.Combine(
            List.RemoveNulls({"eToro", r[Type], r[Details]} & extra & {if r[PID] <> null then "ID:" & r[PID] else null}),
            " | "
        ),
    Ok = (r as record, t as text, tk as text, q as number, p as number, fx as number, cv as number, notes as text) as record =>
        [
            Outcome = "OK", Category = null, Reason = null,
            ticker = tk, transaction_type = t, quantity = Fmt(q), price = Fmt(p), fee = "0",
            fxrate = Fmt(fx), cash_value = Fmt(cv), notes = notes, CashValueNum = cv
        ],
    Hold = (r as record, category as text, reason as text) as record =>
        [
            Outcome = "REVIEW", Category = category, Reason = reason,
            ticker = null, transaction_type = null, quantity = null, price = null, fee = null,
            fxrate = null, cash_value = null, notes = NotesFor(r, {}), CashValueNum = null
        ],
    NoRow = (r as record, reason as text) as record =>
        [
            Outcome = "NONE", Category = null, Reason = reason,
            ticker = null, transaction_type = null, quantity = null, price = null, fee = null,
            fxrate = null, cash_value = null, notes = NotesFor(r, {}), CashValueNum = null
        ],
    InRange = (ccy as text, fx as number) as logical =>
        Record.HasFields(FxRange, ccy) and fx >= Record.Field(FxRange, ccy){0} and fx <= Record.Field(FxRange, ccy){1},

    // Checks shared by position and dividend rows; null when the row is fine.
    InstrumentProblem = (r as record) as nullable record =>
        if r[Copy] <> null then
            [C = "Copied trade", R = "CopyTrader position (" & r[Copy] & ")" &
                (if r[Ccy] <> null and not List.Contains(SupportedCcys, r[Ccy]) then "; instrument currency " & r[Ccy] & " cannot be stored in HoldingsHub (GBP/USD/EUR only)" else "") & "."]
        else if r[AssetType] = null or not List.Contains(SupportedAssetTypes, r[AssetType]) then
            [C = "Unsupported asset type", R = "Asset type '" & (r[AssetType] ?? "") & "' - only X1 long 'Stocks' positions are automated."]
        else if r[NWA] <> 0 then
            [C = "Non-withdrawable amount", R = "NWA is " & Fmt(r[NWA]) & " - needs a manual decision."]
        else if r[Symbol] = null or r[Ccy] = null then
            [C = "Unrecognised instrument", R = "Details '" & (r[Details] ?? "") & "' is not in the SYMBOL/CCY form."]
        else if not List.Contains(SupportedCcys, r[Ccy]) then
            [C = "Unsupported currency", R = "Instrument currency " & r[Ccy] & " cannot be stored in HoldingsHub (GBP/USD/EUR only)."]
        else if MapTicker(r[Symbol], r[Ccy]) = null then
            [C = "Unmapped instrument", R = "No eToro_InstrumentMap entry for " & r[Symbol] & " / " & r[Ccy] & "."]
        else
            let shape = ShapeProblem(r[PID]) in
            if shape <> null then [C = "CFD / leveraged / short", R = "Closed Positions/Holdings show " & shape & "."] else null,

    TransformTrade = (r as record) as record =>
        let
            isOpen = r[Type] = "Open Position",
            problem = InstrumentProblem(r),
            u = r[Units], a = r[Amount], ccy = r[Ccy],
            tk = MapTicker(r[Symbol], ccy),
            rate = if isOpen then OpenRateFor(r[PID]) else CloseRateFor(r[PID]),
            openUnits = if isOpen then null else OpenUnitsFor(r[PID]),
            cpUnits = FirstNonNull(List.Transform(ClosedFor(r[PID]), each [Units])),
            fx = if ccy = "USD" or rate = null or rate <= 0 or u = null or u <= 0 or a = null then null else a / (u * rate),
            rateName = if isOpen then "Open Rate" else "Close Rate"
        in
            if problem <> null then Hold(r, problem[C], problem[R])
            else if u = null or u <= 0 or a = null or a <= 0 then Hold(r, "Incomplete trade", "Units or Amount is missing, zero or negative.")
            else if not isOpen and ((openUnits <> null and Number.Abs(openUnits - u) > 0.0000001) or (cpUnits <> null and Number.Abs(cpUnits - u) > 0.0000001)) then
                Hold(r, "Partial close", "Closed units " & Fmt(u) & " differ from the position's opened units " & Fmt(openUnits ?? cpUnits) & " - partial closes are not yet verified.")
            else if ccy = "USD" then
                (if rate <> null and Number.Abs(a - u * rate) > List.Max({0.02, 0.01 * a}) then
                    Hold(r, "Amount/rate mismatch", "Amount " & Fmt(a) & " is not Units x " & rateName & " (" & Fmt(u) & " x " & Fmt(rate) & ") - leveraged or unexpected.")
                 else
                    Ok(r, if isOpen then "BUY" else "SELL", tk, u, a / u, 1, a, NotesFor(r, if rate <> null then {rateName & " " & Fmt(rate)} else {})))
            else if rate = null or rate <= 0 then
                Hold(r, "No native rate", "Non-USD instrument and no " & rateName & " for position " & (r[PID] ?? "?") &
                    " in Closed Positions or Holdings - the native " & ccy & " price cannot be derived from the USD Amount.")
            else if not InRange(ccy, fx) then
                Hold(r, "Implausible FX", "Implied " & ccy & "->USD rate " & Fmt(Number.Round(fx, 6)) & " is outside the expected range.")
            else
                Ok(r, if isOpen then "BUY" else "SELL", tk, u, rate, Number.Round(fx, 6), a,
                    NotesFor(r, {rateName & " " & Fmt(rate) & " " & ccy, "USD Amount " & Fmt(a)})),

    TransformRow = (r as record) as record =>
        let
            t = r[Type], a = r[Amount]
        in
            if t = "Open Position" or t = "Position closed" then TransformTrade(r)
            else if t = "Dividend" then
                let
                    problem = InstrumentProblem(r),
                    d = DividendDetail(r),
                    extra = if d = null then {"no matching Dividends-sheet row"}
                        else {"net GBP " & Fmt(d[NetGbp]), "WHT " & (d[WhtRate] ?? "?") & " = USD " & Fmt(d[WhtUsd])}
                in
                    if a = null or a <= 0 then Hold(r, "Negative dividend", "Dividend Amount is zero or negative (a negative DIV would increase cash in HoldingsHub).")
                    else if problem <> null then Hold(r, problem[C], problem[R])
                    else Ok(r, "DIV", MapTicker(r[Symbol], r[Ccy]), 1, a, 1, a, NotesFor(r, extra))
            else if t = "Deposit" then
                let
                    parts = List.Select(Text.Split(r[Details] ?? "", " "), each _ <> ""),
                    srcAmt = if List.Count(parts) >= 2 then (try Number.FromText(Text.Remove(parts{0}, ","), "en-US") otherwise null) else null,
                    srcCcy = if List.Count(parts) >= 2 then Text.Upper(parts{1}) else null,
                    fees = ConversionFeesAt(r[TimeKey]),
                    feeNote = if List.IsEmpty(fees) then {} else {"conversion fee " & Fmt(List.Sum(List.Transform(fees, each [Amount]))) & " USD (already deducted by eToro)"},
                    fx = if srcAmt = null or srcAmt <= 0 or a = null then null else a / srcAmt
                in
                    if a = null or a <= 0 then Hold(r, "Unexpected sign", "Deposit Amount is not positive.")
                    else if r[NWA] <> 0 then Hold(r, "Non-withdrawable amount", "NWA is " & Fmt(r[NWA]) & " - needs a manual decision.")
                    else if srcCcy = "GBP" and srcAmt <> null and srcAmt > 0 then
                        (if not InRange("GBP", fx) then Hold(r, "Implausible FX", "Deposit implies GBP->USD " & Fmt(Number.Round(fx, 6)) & ".")
                         else Ok(r, "DEP", "CASH.GBP", srcAmt, 1, Number.Round(fx, 6), a, NotesFor(r, feeNote)))
                    else if srcCcy = "USD" and srcAmt <> null and Number.Abs(srcAmt - a) < 0.005 then
                        Ok(r, "DEP", "CASH.USD", a, 1, 1, a, NotesFor(r, feeNote))
                    else Hold(r, "Unrecognised deposit", "Deposit Details '" & (r[Details] ?? "") & "' is not '<amount> GBP ...' or a matching '<amount> USD ...'.")
            else if t = "Deposit Conversion Fee" then
                (if List.IsEmpty(DepositsAt(r[TimeKey])) then Hold(r, "Unpaired conversion fee", "No Deposit at the same time; eToro's fee is normally already inside the Deposit Amount.")
                 else if r[REC] <> null and r[REC] <> 0 then Hold(r, "Unexpected conversion fee", "Realized Equity Change is " & Fmt(r[REC]) & ", not 0 - this fee may be a separate charge.")
                 else NoRow(r, "Informational: already deducted from the Deposit Amount; noted on the DEP row."))
            else if t = "Stocks lending" then
                (if a <> null and a > 0 then Ok(r, "INT", "CASH.USD", 1, a, 1, a, NotesFor(r, {}))
                 else Hold(r, "Unexpected sign", "Stocks lending Amount is zero or negative (a negative INT would increase cash in HoldingsHub)."))
            else if t = "Adjustment" then
                Hold(r, "Adjustment", "eToro Adjustment rows always need a manual decision. If it is income or compensation, the usual entry is OTR CASH.USD with cash_value " &
                    Fmt(a) & " (signed).")
            else if t = "Start Copy" or t = "Stop Copy" then
                (if (a ?? 0) = 0 and (r[REC] ?? 0) = 0 then NoRow(r, "Informational: moves money into/out of a CopyTrader allocation inside the account.")
                 else Hold(r, "Unexpected copy amount", t & " has a non-zero Amount or Realized Equity Change."))
            else
                error Error.Record("eToro.UnknownType", "Unhandled type '" & t & "'."),

    // ---------------------------------------------------------------- 7. classify
    Classified = List.Transform(
        Deduped,
        (r) =>
            let
                p = TransformRow(r),
                after = r[Time] > Cutoff,
                status =
                    if p[Outcome] = "NONE" then "No HH row"
                    else if p[Outcome] = "REVIEW" then (if after then "Review" else "Held (before cutoff)")
                    else if after then "Import"
                    else "Before cutoff"
            in
                [
                    Status = status, Category = p[Category], Reason = p[Reason],
                    #"Time (UTC)" = r[TimeKey], #"eToro Type" = r[Type], #"eToro Details" = r[Details],
                    #"eToro Amount" = Fmt(r[Amount]), #"eToro Units" = Fmt(r[Units]), #"Position ID" = r[PID],
                    #"eToro Key" = r[Key], #"Source files" = r[SeenIn],
                    portfolio = if p[transaction_type] = null then null else Portfolio,
                    ticker = p[ticker], transaction_type = p[transaction_type],
                    date_time = if p[transaction_type] = null then null else DateTimeOut(r[Time]),
                    quantity = p[quantity], price = p[price], fee = p[fee], fxrate = p[fxrate], cash_value = p[cash_value], notes = p[notes],
                    CashValueNum = p[CashValueNum], SortTime = r[Time]
                ]
    ),
    Everything = Table.Buffer(
        Table.FromRecords(
            Classified,
            type table [
                Status = text, Category = nullable text, Reason = nullable text, #"Time (UTC)" = text, #"eToro Type" = text,
                #"eToro Details" = nullable text, #"eToro Amount" = text, #"eToro Units" = text, #"Position ID" = nullable text,
                #"eToro Key" = text, #"Source files" = text,
                portfolio = nullable text, ticker = nullable text, transaction_type = nullable text, date_time = nullable text,
                quantity = nullable text, price = nullable text, fee = nullable text, fxrate = nullable text, cash_value = nullable text,
                notes = nullable text, CashValueNum = nullable number, SortTime = datetime
            ]
        )
    ),

    // ---------------------------------------------------------------- 8. outputs
    AllColumns = {"Status", "Category", "Reason", "Time (UTC)", "eToro Type", "eToro Details", "eToro Amount", "Position ID", "eToro Key", "Source files"} & OutputColumns,
    All = Table.SelectColumns(Everything, AllColumns),
    Import = Table.SelectColumns(Table.SelectRows(Everything, each [Status] = "Import"), OutputColumns),
    ReviewColumns = {"Category", "Reason", "Time (UTC)", "eToro Type", "eToro Details", "eToro Amount", "eToro Units", "Position ID", "eToro Key", "Source files"} & OutputColumns,
    Review = Table.SelectColumns(Table.SelectRows(Everything, each [Status] = "Review"), ReviewColumns),

    // ---------------------------------------------------------------- 9. checks
    CheckLine = (sectionName as text, item as text, value as any, status as text) as record =>
        [Section = sectionName, Item = item, Value = if value = null then "" else if value is text then value else Text.From(value), Status = status],
    Near = (x as nullable number, y as nullable number) as logical => x <> null and y <> null and Number.Abs(x - y) <= Tol,
    SumOf = (xs as list) as number => List.Sum(List.RemoveNulls(xs) & {0}),

    FileChecks = (m as record) as list =>
        let
            f = m[File],
            act = m[Activity],
            summary = m[Summary],
            beginRE = Num(Lookup(summary, "Beginning Realized Equity"), f & " 'Beginning Realized Equity'"),
            endRE = Num(Lookup(summary, "Ending Realized Equity"), f & " 'Ending Realized Equity'"),
            sumREC = SumOf(List.Transform(act, each [REC])),
            // running Realized Equity chain inside the statement
            chainBreaks = List.Select(
                List.Positions(act),
                (i) =>
                    let prev = if i = 0 then beginRE else act{i - 1}[RE]
                    in not Near(prev + (act{i}[REC] ?? 0), act{i}[RE])
            ),
            categoryLines = List.Transform(
                SummaryHandled,
                (h) =>
                    let
                        stated = Num(Lookup(summary, h{0}), f & " '" & h{0} & "'"),
                        actual = SumOf(List.Transform(List.Select(act, each [Type] = h{1}), (r) => Record.Field(r, h{2})))
                    in
                        CheckLine("CONTROL", f & ": " & h{0},
                            "Account Summary " & Fmt(stated ?? 0) & " vs Activity " & Fmt(Number.Round(actual, 2)),
                            if Near(stated ?? 0, actual) then "OK" else "FAIL")
            ),
            nonZero = List.Select(SummaryMustBeZero, (l) => (Num(Lookup(summary, l), f & " '" & l & "'") ?? 0) <> 0),
            finNonZero = List.Select(
                List.Skip(m[Financial], 1),
                (p) => not List.Contains(FinancialHandled, p[Label]) and (try (Num(p[Value], f & " Financial Summary") ?? 0) otherwise 0) <> 0
            ),
            // Closed Positions vs Activity closes
            cpResults = List.Transform(
                m[Closed],
                (c) =>
                    let
                        cl = List.Select(act, each [Type] = "Position closed" and [PID] = c[PID]),
                        op = List.Select(act, each [Type] = "Open Position" and [PID] = c[PID])
                    in
                        if List.IsEmpty(cl) then "missing"
                        else if not Near(cl{0}[REC], c[Profit]) then "bad"
                        else if not List.IsEmpty(op) and not Near(cl{0}[Amount] - op{0}[Amount], c[Profit]) then "bad"
                        else "ok"
            ),
            // Dividends sheet vs Activity dividends
            actDivs = List.Select(act, each [Type] = "Dividend"),
            divMatched = List.Select(
                m[Dividends],
                (d) => List.Count(List.Select(actDivs, each [PID] = d[PID] and Date.From([Time]) = d[PayDate] and Near([Amount], d[NetUsd]))) = 1
            ),
            // Holdings snapshots vs replay of Activity opens/closes
            snaps = List.Sort(List.Distinct(List.Transform(m[Holdings], each [Snapshot]))),
            SnapshotUnits = (d as date) as record =>
                let
                    rows = List.Select(m[Holdings], each [Snapshot] = d),
                    pids = List.Transform(rows, each [PID])
                in
                    Record.FromList(List.Transform(rows, each [Units]), pids),
            Replay = (base as record, fromT as nullable datetime, toT as datetime) as record =>
                List.Accumulate(
                    List.Select(act, each (fromT = null or [Time] >= fromT) and [Time] < toT and [PID] <> null and ([Type] = "Open Position" or [Type] = "Position closed")),
                    base,
                    (state, r) =>
                        if r[Type] = "Open Position" then Record.AddField(Record.RemoveFields(state, {r[PID]}, MissingField.Ignore), r[PID], r[Units])
                        else Record.RemoveFields(state, {r[PID]}, MissingField.Ignore)
                ),
            SameUnits = (x as record, y as record) as logical =>
                List.Sort(Record.FieldNames(x)) = List.Sort(Record.FieldNames(y)) and
                List.AllTrue(List.Transform(Record.FieldNames(x), (k) => Number.Abs(Record.Field(x, k) - Record.Field(y, k)) < 0.0000001)),
            Eod = (d as date) as datetime => DateTime.From(Date.AddDays(d, 1)),
            // From an empty book when the statement starts with zero equity,
            // otherwise from the earliest snapshot.
            fromEmpty = beginRE <> null and beginRE = 0,
            snapPairs = List.Transform(
                List.Positions(snaps),
                (i) =>
                    if i = 0 then (if fromEmpty then [D = snaps{0}, Match = SameUnits(Replay([], null, Eod(snaps{0})), SnapshotUnits(snaps{0}))] else null)
                    else [D = snaps{i}, Match = SameUnits(Replay(SnapshotUnits(snaps{i - 1}), Eod(snaps{i - 1}), Eod(snaps{i})), SnapshotUnits(snaps{i}))]
            ),
            snapChecks = List.RemoveNulls(snapPairs),
            snapBad = List.Select(snapChecks, each not [Match]),
            sheetNote = (name as text, s as record) as record =>
                CheckLine("FILE", f & ": " & name,
                    if not s[Present] then "sheet missing"
                    else if not s[Found] then "no recognisable header row (treated as empty)"
                    else Text.From(List.Count(s[Rows])) & " rows",
                    if s[Present] and s[Found] then "INFO" else "WARN")
        in
            {
                CheckLine("FILE", f, "Statement " & TimeText(m[Start]) & " to " & TimeText(m[End]) & ", " & Text.From(List.Count(act)) &
                    " Activity rows" & (if List.IsEmpty(act) then "" else ", " & TimeText(List.Min(List.Transform(act, each [Time]))) & " to " & TimeText(List.Max(List.Transform(act, each [Time]))) & " UTC"), "INFO"),
                sheetNote("Closed Positions", m[SheetStatus][Closed]),
                sheetNote("Holdings", m[SheetStatus][Holdings]),
                sheetNote("Dividends", m[SheetStatus][Dividends]),
                CheckLine("CONTROL", f & ": Realized Equity identity",
                    "Beginning " & Fmt(beginRE ?? 0) & " + Activity changes " & Fmt(Number.Round(sumREC, 2)) & " vs Ending " & Fmt(endRE ?? 0),
                    if Near((beginRE ?? 0) + sumREC, endRE) then "OK" else "FAIL"),
                CheckLine("CONTROL", f & ": Realized Equity running total",
                    if List.IsEmpty(chainBreaks) then "continuous across all " & Text.From(List.Count(act)) & " rows"
                    else "breaks at sheet row " & Text.From(act{chainBreaks{0}}[Line]) & " - a row may be missing or out of order",
                    if List.IsEmpty(chainBreaks) then "OK" else "FAIL")
            }
            & categoryLines
            & {
                CheckLine("CONTROL", f & ": other Account Summary categories",
                    if List.IsEmpty(nonZero) then "all zero" else "NOT HANDLED by this importer: " & Text.Combine(nonZero, ", "),
                    if List.IsEmpty(nonZero) then "OK" else "WARN"),
                CheckLine("CONTROL", f & ": Financial Summary",
                    if List.IsEmpty(finNonZero) then "only stocks P/L, dividends, lending and refunds are non-zero"
                    else "non-zero lines not handled: " & Text.Combine(List.Transform(finNonZero, each [Label]), ", "),
                    if List.IsEmpty(finNonZero) then "OK" else "WARN"),
                CheckLine("CONTROL", f & ": Closed Positions vs Activity closes",
                    Text.From(List.Count(List.Select(cpResults, each _ = "ok"))) & " of " & Text.From(List.Count(cpResults)) & " agree (profit = close Amount - open Amount)" &
                    (if List.Contains(cpResults, "missing") then "; some have no Activity close in this statement" else ""),
                    if List.Contains(cpResults, "bad") then "FAIL" else if List.Contains(cpResults, "missing") then "WARN" else "OK"),
                CheckLine("CONTROL", f & ": Dividends sheet vs Activity dividends",
                    Text.From(List.Count(divMatched)) & " of " & Text.From(List.Count(m[Dividends])) & " Dividends-sheet rows match exactly one Activity dividend; " &
                    Text.From(List.Count(actDivs)) & " Activity dividends",
                    if List.Count(divMatched) = List.Count(m[Dividends]) and List.Count(actDivs) = List.Count(m[Dividends]) then "OK" else "WARN"),
                CheckLine("CONTROL", f & ": Holdings snapshots vs Activity replay",
                    if List.IsEmpty(snapChecks) then "not enough snapshots to compare (" & Text.From(List.Count(snaps)) & ")"
                    else if List.IsEmpty(snapBad) then Text.From(List.Count(snapChecks)) & " snapshot(s) match position-by-position: " & Text.Combine(List.Transform(snapChecks, each DateText([D])), ", ")
                    else "MISMATCH at " & Text.Combine(List.Transform(snapBad, each DateText([D])), ", ") & " - units changed without an Activity row (split / corporate action?)",
                    if List.IsEmpty(snapChecks) then "INFO" else if List.IsEmpty(snapBad) then "OK" else "FAIL")
            },

    // Open positions at the end of the newest statement (for reconciling HoldingsHub share counts).
    Newest = if List.IsEmpty(Models) then null else List.Select(Models, each [File] = FileRank{0}){0},
    PositionLines =
        if Newest = null then {}
        else
            let
                m = Newest,
                snaps = List.Sort(List.Distinct(List.Transform(m[Holdings], each [Snapshot]))),
                summaryBegin = Num(Lookup(m[Summary], "Beginning Realized Equity"), m[File] & " 'Beginning Realized Equity'"),
                baseDate = if List.IsEmpty(snaps) then null else List.Last(snaps),
                baseRows = if baseDate = null then {} else List.Select(m[Holdings], each [Snapshot] = baseDate),
                start = if baseDate = null then null else DateTime.From(Date.AddDays(baseDate, 1)),
                possible = baseDate <> null or summaryBegin = 0,
                opens0 = Record.FromList(List.Transform(baseRows, each [Units]), List.Transform(baseRows, each [PID])),
                book = List.Accumulate(
                    List.Select(m[Activity], each (start = null or [Time] >= start) and [PID] <> null and ([Type] = "Open Position" or [Type] = "Position closed")),
                    opens0,
                    (state, r) =>
                        if r[Type] = "Open Position" then Record.AddField(Record.RemoveFields(state, {r[PID]}, MissingField.Ignore), r[PID], r[Units])
                        else Record.RemoveFields(state, {r[PID]}, MissingField.Ignore)
                ),
                // ticker per position ID: from any Activity open (all statements), else "position <id>"
                TickerOf = (pid as text) as text =>
                    let o = List.Select(AllActivity, each [Type] = "Open Position" and [PID] = pid)
                    in if List.IsEmpty(o) then "position " & pid else (MapTicker(o{0}[Symbol], o{0}[Ccy]) ?? (o{0}[Details] ?? pid)),
                pids = Record.FieldNames(book),
                tickers = List.Sort(List.Distinct(List.Transform(pids, TickerOf))),
                label = "at " & TimeText(m[End]) & " (" & (if baseDate = null then "replayed from an empty book" else "snapshot " & DateText(baseDate) & " + later Activity") & ")"
            in
                if not possible then {CheckLine("POSITIONS", "Open positions", "not derivable: the newest statement has no Holdings snapshot", "INFO")}
                else
                    List.Transform(
                        tickers,
                        (t) =>
                            let ps = List.Select(pids, (p) => TickerOf(p) = t)
                            in CheckLine("POSITIONS", t, Fmt(List.Sum(List.Transform(ps, (p) => Record.Field(book, p)))) & " units in " & Text.From(List.Count(ps)) & " position(s) " & label, "INFO")
                    ),

    Counts = (s as text) as number => Table.RowCount(Table.SelectRows(Everything, each [Status] = s)),
    ImportRows = Table.SelectRows(Everything, each [Status] = "Import"),
    ReviewCount = Counts("Review"),
    FirstStart = if List.IsEmpty(Models) then null else List.Min(List.Transform(Models, each [Start])),
    // One second of slack: a cutoff of 31/12 23:59:59 meets a statement starting 01/01 00:00:00.
    GapWarn = FirstStart <> null and FirstStart > Cutoff + #duration(0, 0, 0, 1),
    LastEvent = if Table.IsEmpty(Everything) then null else List.Max(Everything[SortTime]),
    // The newest statement's End Date when it is known to be complete
    // (created after its End Date), otherwise the last event's time.
    CompleteThrough = if Newest = null then null else Newest[CompleteThrough],
    SuggestedBase = List.Max(List.RemoveNulls({LastEvent, CompleteThrough, Cutoff})),
    Suggested = SuggestedBase,
    SuggestedWhy =
        if Suggested = Cutoff then "unchanged - nothing newer in the statements"
        else if CompleteThrough <> null and Suggested = CompleteThrough then "End Date of the newest statement (it was created after that date, so it is complete)"
        else "time of the last event in the statements",
    FileLines = List.Combine(List.Transform(Models, FileChecks)),
    ImportTypeLines = List.Transform(
        List.Sort(List.Distinct(ImportRows[transaction_type])),
        (t) =>
            let tr = Table.SelectRows(ImportRows, each [transaction_type] = t)
            in CheckLine("IMPORT", t, Text.From(Table.RowCount(tr)) & " row(s), cash_value total " & Fmt(Number.Round(SumOf(tr[CashValueNum]), 2)) & " USD", "INFO")
    ),
    HeldLines = List.Transform(
        Table.ToRecords(Table.SelectRows(Everything, each [Status] = "Held (before cutoff)")),
        (r) => CheckLine("HELD BEFORE CUTOFF", r[#"Time (UTC)"] & " " & r[#"eToro Type"] & " " & (r[#"eToro Details"] ?? "") & " " & r[#"eToro Amount"],
            r[Category] & ": already dealt with manually (before LastImportedUTC)", "INFO")
    ),
    FailCount = List.Count(List.Select(FileLines, each [Status] = "FAIL")),
    WarnCount = List.Count(List.Select(FileLines, each [Status] = "WARN")) + (if GapWarn then 1 else 0) + (if List.IsEmpty(Models) then 1 else 0),
    OverallRow = CheckLine(
        "STATUS", "Overall",
        if FailCount > 0 then "STOP: " & Text.From(FailCount) & " control check(s) failed - do not import until explained"
        else if ReviewCount > 0 then "ACTION NEEDED: " & Text.From(ReviewCount) & " row(s) in eToro Review - resolve before importing"
        else if WarnCount > 0 then "CHECK: " & Text.From(WarnCount) & " warning(s) below"
        else "READY: eToro Import can be saved as CSV and imported",
        if FailCount > 0 then "FAIL" else if ReviewCount > 0 then "ACTION" else if WarnCount > 0 then "WARN" else "OK"
    ),
    AccountLines = {
        CheckLine("ACCOUNT", "Portfolio", Portfolio, "INFO"),
        CheckLine("ACCOUNT", "Cutoff (LastImportedUTC)", TimeText(Cutoff), "INFO"),
        CheckLine("ACCOUNT", "Statements in the active folder", if List.IsEmpty(Models) then "none" else Text.From(List.Count(Models)) & " (newest: " & FileRank{0} & ")", if List.IsEmpty(Models) then "WARN" else "INFO"),
        CheckLine("ACCOUNT", "Active statements reach back to the cutoff",
            if FirstStart = null then "no statements"
            else if GapWarn then "NO - the earliest statement starts " & TimeText(FirstStart) & ", after LastImportedUTC; rows in between may be missing. Add a statement covering that period."
            else "yes (earliest statement starts " & TimeText(FirstStart) & ")",
            if GapWarn then "WARN" else "OK"),
        CheckLine("ACCOUNT", "Activity rows in statements", Table.RowCount(Rows), "INFO"),
        CheckLine("ACCOUNT", "Unique events after de-duplication", Table.RowCount(Everything), "INFO"),
        CheckLine("ACCOUNT", "Duplicate copies removed", Table.RowCount(Rows) - Table.RowCount(Everything), "INFO"),
        CheckLine("ACCOUNT", "HoldingsHub rows at/before cutoff (already imported)", Counts("Before cutoff"), "INFO"),
        CheckLine("ACCOUNT", "Held rows at/before cutoff (already dealt with manually)", Counts("Held (before cutoff)"), "INFO"),
        CheckLine("ACCOUNT", "Informational rows (no HoldingsHub row)", Counts("No HH row"), "INFO"),
        CheckLine("ACCOUNT", "HoldingsHub rows to import (eToro Import)", Counts("Import"), "INFO"),
        CheckLine("ACCOUNT", "Review rows", ReviewCount, if ReviewCount > 0 then "ACTION" else "OK"),
        CheckLine("ACCOUNT", "Suggested next cutoff (after importing eToro Import and resolving Review)", TimeText(Suggested) & "  - " & SuggestedWhy, "INFO")
    },
    Checks = Table.FromRecords(
        {OverallRow} & AccountLines & ImportTypeLines & FileLines & PositionLines & HeldLines,
        type table [Section = text, Item = text, Value = text, Status = text]
    )
in
    [All = All, Import = Import, Review = Review, Checks = Checks]
