"""Build a synthetic (fake-data) .xlsx with an embedded Power Query DataMashup."""
import base64, io, struct, sys, zipfile

SECTION = r'''section Section1;

shared #"Source Lines" = let
    SourcePath = "Z:\Fake Share\U1234567\flex.csv",
    // a comment containing ; and shared X = 1;
    Lines = Lines.FromBinary(File.Contents(SourcePath), null, null, 65001)
in
    Lines;

shared #"../evil/name" = let s = "string with ; and ""quotes"" and shared Y = 2;" in s;

shared Settings = Excel.CurrentWorkbook(){[Name="Settings"]}[Content];

shared Missing = Excel.CurrentWorkbook(){[Name="NoSuchTable"]}[Content];

shared CutoffParam = "2026-09-24T00:00:00Z" meta [IsParameterQuery=true, Type="Text", IsParameterQueryRequired=true];

shared fnParse = (line as text, optional sep as text) as list => let parts = Text.Split(line, sep ?? ",") in parts;

shared Combined = let
    Src = #"Source Lines",
    Parsed = List.Transform(Src, each fnParse(_)),
    T = Table.FromList(Parsed, Splitter.SplitByNothing()),
    #"Added Col" = Table.AddColumn(T, "Cut", each CutoffParam),
    Sel = Table.SelectRows(#"Added Col", each [Trade Date] <> null),
    Bad = UndefinedThing
in
    Sel;

/* block comment ; with semicolon */
shared CON = 1;

shared con = 2;
'''.replace("\n", "\r\n")

def zbytes(members):
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w", zipfile.ZIP_DEFLATED) as z:
        for n, d in members:
            z.writestr(n, d)
    return b.getvalue()

def item(path, entries):
    e = "".join(f'<Entry Type="{k}" Value="{v}" />' for k, v in entries.items())
    return f"<Item><ItemLocation><ItemType>Formula</ItemType><ItemPath>{path}</ItemPath></ItemLocation><StableEntries>{e}</StableEntries></Item>"

def build(out):
    pkg = zbytes([
        ("[Content_Types].xml", '<?xml version="1.0" encoding="utf-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
        ("Config/Package.xml", '<?xml version="1.0" encoding="utf-8"?><Package><Version>2.0</Version><Culture>en-GB</Culture></Package>'),
        ("Formulas/Section1.m", "\ufeff" + SECTION),
        ("../evil.m", "zip-slip test"),
    ])
    items = [
        item("Section1/Source%20Lines", {"IsPrivate": "l0", "FillEnabled": "l0", "FillObjectType": "sConnectionOnly", "ResultType": "sList"}),
        item("Section1/..%2Fevil%2Fname", {"FillEnabled": "l0", "FillObjectType": "sConnectionOnly"}),
        item("Section1/Settings", {"FillEnabled": "l0", "FillObjectType": "sConnectionOnly"}),
        item("Section1/Missing", {"FillEnabled": "l0"}),
        item("Section1/CutoffParam", {"FillEnabled": "l0", "ResultType": "sText"}),
        item("Section1/fnParse", {"FillEnabled": "l0", "ResultType": "sFunction"}),
        item("Section1/Combined", {"FillEnabled": "l1", "FillObjectType": "sTable", "FillTarget": "sCombined", "FillCount": "l1"}),
        item("Section1/CON", {"FillEnabled": "l0"}),
        item("Section1/Ghost", {"FillEnabled": "l0"}),
    ]
    mxml = ('<?xml version="1.0" encoding="utf-8"?><LocalPackageMetadataFile xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
            "<Items>" + "".join(items) + "</Items></LocalPackageMetadataFile>").encode("utf-8")
    meta = struct.pack("<II", 0, len(mxml)) + mxml + struct.pack("<I", 0)
    perm = b'<?xml version="1.0" encoding="utf-8"?><PermissionList><CanEvaluateFuturePackages>false</CanEvaluateFuturePackages></PermissionList>'
    blob = struct.pack("<I", 0)
    for part in (pkg, perm, meta, b""):
        blob += struct.pack("<I", len(part)) + part
    dm = ('<?xml version="1.0" encoding="utf-16"?><DataMashup xmlns="http://schemas.microsoft.com/DataMashup">'
          + base64.b64encode(blob).decode() + "</DataMashup>")
    dm_bytes = b"\xff\xfe" + dm.encode("utf-16-le")

    M = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    R = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"'
    T = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    shared = ["Key", "Value", "LastImportedUTC", "Account", "FAKE-ACCT", "Date", "Amount"]
    sst = f'<sst {M} count="{len(shared)}" uniqueCount="{len(shared)}">' + "".join(f"<si><t>{s}</t></si>" for s in shared) + "</sst>"
    styles = (f'<styleSheet {M}><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts>'
              '<cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="14"/></cellXfs></styleSheet>')
    sheet1 = (f'<worksheet {M}><sheetData>'
              '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
              '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" s="1"><v>46289.5</v></c></row>'
              '<row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3" t="s"><v>4</v></c></row>'
              '</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>')
    sheet2 = (f'<worksheet {M}><sheetData>'
              '<row r="1"><c r="A1" t="s"><v>5</v></c><c r="B1" t="s"><v>6</v></c></row>'
              '<row r="2"><c r="A2" s="2"><v>46289</v></c><c r="B2"><v>12.5</v></c></row>'
              '<row r="3"><c r="A3" s="2"><v>46290</v></c><c r="B3"><f>B2*2</f><v>25</v></c></row>'
              '</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>')
    table1 = f'<table {M} id="1" name="Settings" displayName="Settings" ref="A1:B3"><tableColumns count="2"><tableColumn id="1" name="Key"/><tableColumn id="2" name="Value"/></tableColumns></table>'
    table2 = f'<table {M} id="2" name="Combined" displayName="Combined" ref="A1:B3" tableType="queryTable"><tableColumns count="2"><tableColumn id="1" name="Date" queryTableFieldId="1"/><tableColumn id="2" name="Amount" queryTableFieldId="2"/></tableColumns></table>'
    qt = f'<queryTable {M} name="ExternalData_1" connectionId="1" autoFormatId="16"/>'
    conns = (f'<connections {M}><connection id="1" keepAlive="1" name="Query - Combined" description="fake" type="5" refreshedVersion="8" background="1">'
             '<dbPr connection="Provider=Microsoft.Mashup.OleDb.1;Data Source=$Workbook$;Location=Combined;Extended Properties=&quot;&quot;" command="SELECT * FROM [Combined]"/></connection></connections>')
    wb = (f'<workbook {M}><sheets><sheet name="Settings" sheetId="1" r:id="rId1"/><sheet name="Combined" sheetId="2" r:id="rId2"/></sheets>'
          '<definedNames><definedName name="FakeRange">Settings!$B$2</definedName></definedNames></workbook>')
    wbrels = (f'<Relationships {R}><Relationship Id="rId1" Type="{T}/worksheet" Target="worksheets/sheet1.xml"/>'
              f'<Relationship Id="rId2" Type="{T}/worksheet" Target="worksheets/sheet2.xml"/>'
              f'<Relationship Id="rId3" Type="{T}/sharedStrings" Target="sharedStrings.xml"/>'
              f'<Relationship Id="rId4" Type="{T}/styles" Target="styles.xml"/>'
              f'<Relationship Id="rId5" Type="{T}/connections" Target="connections.xml"/></Relationships>')
    s1rels = f'<Relationships {R}><Relationship Id="rId1" Type="{T}/table" Target="../tables/table1.xml"/></Relationships>'
    s2rels = f'<Relationships {R}><Relationship Id="rId1" Type="{T}/table" Target="../tables/table2.xml"/></Relationships>'
    t2rels = f'<Relationships {R}><Relationship Id="rId1" Type="{T}/queryTable" Target="../queryTables/queryTable1.xml"/></Relationships>'
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for n, d in [("[Content_Types].xml", "<Types/>"), ("xl/workbook.xml", wb), ("xl/_rels/workbook.xml.rels", wbrels),
                     ("xl/worksheets/sheet1.xml", sheet1), ("xl/worksheets/sheet2.xml", sheet2),
                     ("xl/worksheets/_rels/sheet1.xml.rels", s1rels), ("xl/worksheets/_rels/sheet2.xml.rels", s2rels),
                     ("xl/tables/table1.xml", table1), ("xl/tables/table2.xml", table2),
                     ("xl/tables/_rels/table2.xml.rels", t2rels), ("xl/queryTables/queryTable1.xml", qt),
                     ("xl/connections.xml", conns), ("xl/sharedStrings.xml", sst), ("xl/styles.xml", styles),
                     ("customXml/item1.xml", dm_bytes)]:
            z.writestr(n, d)

if __name__ == "__main__":
    build(sys.argv[1])
    # also an "encrypted"-looking OLE file
    open(sys.argv[2], "wb").write(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 512)
