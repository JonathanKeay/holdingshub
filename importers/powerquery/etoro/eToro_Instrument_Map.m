// ============================================================
// eToro Instrument Map
// Reads the Excel table "eToro_InstrumentMap" (sheet "Settings"):
//   eToroSymbol | Currency | HoldingsHubTicker | Note
// eToroSymbol and Currency are the two halves of the Account Activity
// "Details" text, e.g. "SAP.de/EUR" -> SAP.DE + EUR.
// A USD symbol with no "." and no entry passes through unchanged.
// Anything else (a USD symbol with a suffix such as CAKE.US, or any EUR
// or GBP instrument) MUST have an entry, otherwise the row goes to Review.
// ============================================================
let
    Source = Excel.CurrentWorkbook(){[Name = "eToro_InstrumentMap"]}[Content],
    NonBlank = Table.SelectRows(Source, each [eToroSymbol] <> null and Text.Trim(Text.From([eToroSymbol])) <> ""),
    Typed = Table.FromRecords(
        List.Transform(
            Table.ToRecords(NonBlank),
            (r) =>
                [
                    eToroSymbol = Text.Upper(Text.Trim(Text.From(r[eToroSymbol]))),
                    Currency = Text.Upper(Text.Trim(Text.From(r[Currency] ?? ""))),
                    HoldingsHubTicker = Text.Upper(Text.Trim(Text.From(r[HoldingsHubTicker] ?? "")))
                ]
        ),
        type table [eToroSymbol = text, Currency = text, HoldingsHubTicker = text]
    ),
    Keys = List.Transform(Table.ToRecords(Typed), each [eToroSymbol] & " / " & [Currency]),
    Duplicates = List.Select(List.Distinct(Keys), (k) => List.Count(List.Select(Keys, each _ = k)) > 1),
    Incomplete = Table.SelectRows(Typed, each [Currency] = "" or [HoldingsHubTicker] = ""),
    Result =
        if not List.IsEmpty(Duplicates) then
            error Error.Record("eToro.BadInstrumentMap", "eToro_InstrumentMap has duplicate entries: " & Text.Combine(Duplicates, ", "))
        else if not Table.IsEmpty(Incomplete) then
            error Error.Record(
                "eToro.BadInstrumentMap",
                "eToro_InstrumentMap rows need both a Currency and a HoldingsHubTicker: " & Text.Combine(Incomplete[eToroSymbol], ", ")
            )
        else
            Typed
in
    Result
