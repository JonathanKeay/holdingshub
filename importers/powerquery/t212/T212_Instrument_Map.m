// ============================================================
// T212 Instrument Map
// Reads the Excel table "T212_InstrumentMap" (sheet "Settings"):
//   T212Ticker | PriceCurrency | HoldingsHubTicker | Note
// Trades are identified by T212 ticker + price currency, never by ISIN
// alone (TSLA and TL0 share an ISIN; T212 re-exports can rewrite ISINs).
// USD tickers with no entry pass through unchanged. Any other currency
// (GBX, GBP, EUR, ...) MUST have an entry, otherwise the row is held in
// T212 Review.
// ============================================================
let
    Source = Excel.CurrentWorkbook(){[Name = "T212_InstrumentMap"]}[Content],
    NonBlank = Table.SelectRows(Source, each [T212Ticker] <> null and Text.Trim(Text.From([T212Ticker])) <> ""),
    Typed = Table.FromRecords(
        List.Transform(
            Table.ToRecords(NonBlank),
            (r) =>
                [
                    T212Ticker = Text.Upper(Text.Trim(Text.From(r[T212Ticker]))),
                    PriceCurrency = Text.Upper(Text.Trim(Text.From(r[PriceCurrency] ?? ""))),
                    HoldingsHubTicker = Text.Upper(Text.Trim(Text.From(r[HoldingsHubTicker] ?? "")))
                ]
        ),
        type table [T212Ticker = text, PriceCurrency = text, HoldingsHubTicker = text]
    ),
    Keys = List.Transform(Table.ToRecords(Typed), each [T212Ticker] & " / " & [PriceCurrency]),
    Duplicates = List.Select(List.Distinct(Keys), (k) => List.Count(List.Select(Keys, each _ = k)) > 1),
    Incomplete = Table.SelectRows(Typed, each [PriceCurrency] = "" or [HoldingsHubTicker] = ""),
    Result =
        if not List.IsEmpty(Duplicates) then
            error Error.Record("T212.BadInstrumentMap", "T212_InstrumentMap has duplicate entries: " & Text.Combine(Duplicates, ", "))
        else if not Table.IsEmpty(Incomplete) then
            error Error.Record(
                "T212.BadInstrumentMap",
                "T212_InstrumentMap rows need both a PriceCurrency and a HoldingsHubTicker: " &
                Text.Combine(Incomplete[T212Ticker], ", ")
            )
        else
            Typed
in
    Result
