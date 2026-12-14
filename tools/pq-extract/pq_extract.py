#!/usr/bin/env python3
"""
pq_extract.py — read-only Power Query / workbook extractor for the
HoldingsHub evidence store.  Python standard library only.  Run with: python3 -I

Subcommands
  ingest  <file-in-intake>
      Hash an intake file, make a read-only (0400) copy in originals/ named
      <sha12>__<safe-name>, append one line to checksums/SHA256SUMS.
      Never modifies the intake file. Refuses duplicates and overwrites.

  extract <file-in-originals>
      Read the workbook (never written to) and write a NEW folder
      extracted/<sha12>/ containing:
        mashup/Section1.m            verbatim bytes from the DataMashup
        mashup/package/*             other package parts (by safe name)
        mashup/permissions.xml, metadata.xml, permission_bindings.bin
        queries/<safe>.m             expression only (what Advanced Editor shows)
        queries/<safe>.member.m      full verbatim section member incl. 'shared'
        tables/<safe>.csv            every Excel table's cell values
        workbook/*.xml               connections / queryTables / workbook xml copies
        inventory.json, manifest.json, REPORT.md, REDACTION.md
      Refuses to run if the output folder already exists.

  compare <extracted-dir> <query-name> <pasted-advanced-editor-text-file>
      Fidelity check of one extracted query against text pasted from Excel's
      Advanced Editor. Reports exact / normalised match and the first difference.

Safety properties
  - The workbook is opened read-only; zip member paths are never used as
    output paths (no zip-slip); all output names are sanitised to
    [A-Za-z0-9._-] with a hash suffix; every file is created with O_EXCL
    (nothing is ever overwritten); decompressed sizes are capped.
"""
import base64, csv, datetime as dt, hashlib, io, json, os, re, stat, struct, sys
import urllib.parse, zipfile
import xml.etree.ElementTree as ET

TOOL_VERSION = "1.1.1"
ROOT = os.environ.get("PQX_ROOT") or os.path.expanduser("~/holdingshub-evidence")  # override only for testing
INTAKE, ORIGINALS = f"{ROOT}/intake", f"{ROOT}/originals"
EXTRACTED, SUMS = f"{ROOT}/extracted", f"{ROOT}/checksums/SHA256SUMS"

MAX_MEMBER = 256 * 1024 * 1024      # per zip member, uncompressed
MAX_TOTAL = 1024 * 1024 * 1024      # whole workbook, uncompressed
MAX_RATIO = 200                     # compression ratio guard

NS = {
    "m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "pr": "http://schemas.openxmlformats.org/package/2006/relationships",
}

# ------------------------------------------------------------------ helpers
def die(msg, code=2):
    print(f"ERROR: {msg}", file=sys.stderr); sys.exit(code)

def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def sha256_bytes(b): return hashlib.sha256(b).hexdigest()

def utcnow(): return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

_RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}

def safe_name(name, used, maxlen=80):
    """Sanitise to [A-Za-z0-9._-]; add a short hash if changed/colliding."""
    s = re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("._-") or "unnamed"
    s = s[:maxlen]
    changed = (s != name) or s.lower() in _RESERVED
    if changed or s.lower() in used:
        stem, dot, ext = s.rpartition(".")
        if not dot or not re.fullmatch(r"[A-Za-z0-9]{1,5}", ext) or not stem:
            stem, ext = s, ""
        tag = hashlib.sha1(name.encode("utf-8")).hexdigest()[:8]
        s = f"{stem}__{tag}" + (f".{ext}" if ext else "")
    n = 2
    base = s
    while s.lower() in used:
        s = f"{base}_{n}"; n += 1
    used.add(s.lower())
    return s

class Out:
    """Writes only inside one new directory, never overwriting."""
    def __init__(self, root):
        self.root = os.path.realpath(root)
        self.files = {}
    def mkdir(self, rel):
        p = self._path(rel)
        os.makedirs(p, mode=0o700, exist_ok=True)
    def _path(self, rel):
        if rel.startswith("/") or ".." in rel.split("/"):
            raise ValueError(f"unsafe output path {rel!r}")
        p = os.path.realpath(os.path.join(self.root, rel))
        if not (p == self.root or p.startswith(self.root + os.sep)):
            raise ValueError(f"output path escapes root: {rel!r}")
        return p
    def write(self, rel, data):
        if isinstance(data, str):
            data = data.encode("utf-8")
        p = self._path(rel)
        os.makedirs(os.path.dirname(p), mode=0o700, exist_ok=True)
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        self.files[rel] = (sha256_bytes(data), len(data))

def decode_xml_bytes(b):
    if b.startswith(b"\xff\xfe") or b.startswith(b"\xfe\xff"):
        s = b.decode("utf-16")
    elif b.startswith(b"\xef\xbb\xbf"):
        s = b[3:].decode("utf-8")
    else:
        try:
            s = b.decode("utf-8")
        except UnicodeDecodeError:
            s = b.decode("utf-16")
    return re.sub(r"^\s*<\?xml[^>]*\?>", "", s, count=1)

def parse_xml(b):
    # ElementTree (expat) does not resolve external entities; refuse DTDs outright.
    s = decode_xml_bytes(b)
    if "<!DOCTYPE" in s[:2000] or "<!ENTITY" in s:
        raise ValueError("XML contains DTD/ENTITY declarations — refused")
    return ET.fromstring(s)

class SafeZip:
    def __init__(self, data, label):
        self.label = label
        self.z = zipfile.ZipFile(io.BytesIO(data))
        self.total = 0
        self.names = self.z.namelist()
    def read(self, name):
        info = self.z.getinfo(name)
        if info.file_size > MAX_MEMBER:
            raise ValueError(f"{self.label}:{name} too large ({info.file_size})")
        if info.compress_size and info.file_size / max(info.compress_size, 1) > MAX_RATIO and info.file_size > 10_000_000:
            raise ValueError(f"{self.label}:{name} suspicious compression ratio")
        self.total += info.file_size
        if self.total > MAX_TOTAL:
            raise ValueError(f"{self.label}: total uncompressed size cap exceeded")
        with self.z.open(info) as f:
            data = f.read(MAX_MEMBER + 1)
        if len(data) > MAX_MEMBER:
            raise ValueError(f"{self.label}:{name} exceeded cap while reading")
        return data
    def has(self, name): return name in self.names

# ------------------------------------------------------------------ ingest
def cmd_ingest(path):
    rp = os.path.realpath(path)
    if not rp.startswith(INTAKE + os.sep):
        die(f"file must be inside {INTAKE}")
    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        die("not a regular file (symlinks refused)")
    digest = sha256_file(rp)
    with open(SUMS, "r", encoding="utf-8") as f:
        for line in f:
            parts = line.rstrip("\n").split("\t")
            if len(parts) >= 2 and parts[1] == digest:
                print(f"ALREADY INGESTED: sha256 {digest} -> {parts[3] if len(parts) > 3 else '?'}")
                return
    orig_name = os.path.basename(rp)
    stored = f"{digest[:12]}__{safe_name(orig_name, set(), maxlen=120)}"
    dest = os.path.join(ORIGINALS, stored)
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with open(rp, "rb") as src, os.fdopen(fd, "wb") as dst:
        for chunk in iter(lambda: src.read(1 << 20), b""):
            dst.write(chunk)
        dst.flush(); os.fsync(dst.fileno())
    os.chmod(dest, 0o400)
    if sha256_file(dest) != digest:
        die("copy verification FAILED — hash mismatch (copy left in place for inspection)")
    line = "\t".join([utcnow(), digest, str(st.st_size), stored, orig_name.replace("\t", " ")]) + "\n"
    fd = os.open(SUMS, os.O_WRONLY | os.O_APPEND)
    with os.fdopen(fd, "a", encoding="utf-8") as f:
        f.write(line)
    print(f"INGESTED  {orig_name}\n  sha256  {digest}\n  bytes   {st.st_size}\n  stored  {dest} (0400)")

# ------------------------------------------------------------------ DataMashup
def parse_datamashup(blob):
    """MS-QDEFF top-level layout; every length is bounds-checked."""
    res, notes, off = {}, [], 0
    def take(label):
        nonlocal off
        if off + 4 > len(blob):
            raise ValueError(f"DataMashup truncated before {label} length")
        (n,) = struct.unpack_from("<I", blob, off); off += 4
        if off + n > len(blob):
            raise ValueError(f"DataMashup {label} length {n} exceeds blob")
        b = blob[off:off + n]; off += n
        return b
    (ver,) = struct.unpack_from("<I", blob, 0); off = 4
    res["version"] = ver
    if ver != 0:
        notes.append(f"Unexpected DataMashup version {ver}")
    res["package_parts"] = take("PackageParts")
    res["permissions"] = take("Permissions")
    res["metadata"] = take("Metadata")
    res["permission_bindings"] = take("PermissionBindings")
    if off != len(blob):
        notes.append(f"{len(blob) - off} trailing bytes after PermissionBindings (kept unparsed)")
    return res, notes

def parse_metadata(meta):
    """Metadata = version(4) + xmlLen(4) + xml + contentLen(4) + content (OPC zip)."""
    notes = []
    if meta[:1] == b"<" or meta[:3] == b"\xef\xbb\xbf":
        return meta, b"", notes
    if len(meta) < 8:
        notes.append("Metadata too short to parse"); return b"", b"", notes
    ver, xl = struct.unpack_from("<II", meta, 0)
    if ver != 0: notes.append(f"Unexpected metadata version {ver}")
    xml = meta[8:8 + xl]
    rest = meta[8 + xl:]
    content = b""
    if len(rest) >= 4:
        (cl,) = struct.unpack_from("<I", rest, 0)
        content = rest[4:4 + cl]
        if 4 + cl != len(rest): notes.append("Metadata content length mismatch")
    return xml, content, notes

def metadata_items(xml_bytes):
    items = []
    if not xml_bytes: return items
    root = parse_xml(xml_bytes)
    for item in root.iter():
        if item.tag.split("}")[-1] != "Item": continue
        loc = {c.tag.split("}")[-1]: (c.text or "") for c in item.iter() if c.tag.split("}")[-1] in ("ItemType", "ItemPath")}
        entries = {}
        for e in item.iter():
            if e.tag.split("}")[-1] == "Entry":
                entries[e.get("Type")] = e.get("Value")
        items.append({"type": loc.get("ItemType"), "path": urllib.parse.unquote(loc.get("ItemPath", "")), "entries": entries})
    return items

# ------------------------------------------------------------------ M lexer
KEYWORDS = {"and", "as", "each", "else", "error", "false", "if", "in", "is", "let", "meta", "not", "null",
            "or", "otherwise", "section", "shared", "then", "true", "try", "type", "_", "optional", "nullable",
            "table", "list", "record", "function", "number", "text", "logical", "date", "datetime",
            "datetimezone", "duration", "binary", "any", "none", "anynonnull", "time", "catch"}

TOK_RE = re.compile(r"""
  (?P<ws>\s+)
| (?P<lcom>//[^\r\n]*)
| (?P<bcom>/\*.*?\*/)
| (?P<str>"(?:[^"]|"")*")
| (?P<qid>\#"(?:[^"]|"")*")
| (?P<hkw>\#[A-Za-z]+)
| (?P<num>0[xX][0-9A-Fa-f]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)
| (?P<id>[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)
| (?P<op>=>|<=|>=|<>|\.\.\.|\.\.|\?\?|[=<>+\-*/&,;:()\[\]{}?@!.])
""", re.S | re.X)

def lex(text):
    toks, pos = [], 0
    while pos < len(text):
        m = TOK_RE.match(text, pos)
        if not m:
            toks.append(("bad", text[pos], pos, pos + 1)); pos += 1; continue
        kind = m.lastgroup
        if kind not in ("ws", "lcom", "bcom"):
            toks.append((kind, m.group(), m.start(), m.end()))
        pos = m.end()
    return toks

def ident_name(tok):
    kind, val = tok[0], tok[1]
    if kind == "qid": return val[2:-1].replace('""', '"')
    if kind == "id": return val
    return None

def split_section(text):
    """Return (section_name, members[], problems[]) splitting on top-level ';'."""
    toks = lex(text)
    problems = [f"unlexable character {t[1]!r} at offset {t[2]}" for t in toks if t[0] == "bad"]
    members, depth, start_tok = [], 0, 0
    section_name = None
    stmts = []
    for i, t in enumerate(toks):
        if t[0] == "op" and t[1] in "([{": depth += 1
        elif t[0] == "op" and t[1] in ")]}": depth -= 1
        elif t[0] == "op" and t[1] == ";" and depth == 0:
            stmts.append((start_tok, i)); start_tok = i + 1
    if start_tok < len(toks):
        problems.append("text after the last top-level ';' (not a complete member)")
        stmts.append((start_tok, len(toks)))
    for (a, b) in stmts:
        seg = toks[a:b]
        if not seg: continue
        if seg[0][0] == "id" and seg[0][1] == "section":
            section_name = ident_name(seg[1]) if len(seg) > 1 else None
            continue
        j = 0
        attr_text = None
        if seg[j][0] == "op" and seg[j][1] == "[":
            d = 0
            for k in range(j, len(seg)):
                if seg[k][0] == "op" and seg[k][1] == "[": d += 1
                elif seg[k][0] == "op" and seg[k][1] == "]":
                    d -= 1
                    if d == 0:
                        attr_text = text[seg[j][2]:seg[k][3]]; j = k + 1; break
        shared = False
        if j < len(seg) and seg[j][0] == "id" and seg[j][1] == "shared":
            shared = True; j += 1
        if j + 1 >= len(seg) or ident_name(seg[j]) is None or not (seg[j + 1][0] == "op" and seg[j + 1][1] == "="):
            problems.append(f"could not parse member starting at offset {seg[0][2]}")
            continue
        name = ident_name(seg[j])
        expr_start = seg[j + 1][3]
        expr_end = toks[b - 1][3] if b - 1 >= 0 else expr_start
        member_end = toks[b][3] if b < len(toks) else expr_end
        members.append({
            "name": name, "shared": shared, "attributes": attr_text,
            "member_text": text[seg[0][2]:member_end],
            "expression": text[expr_start:expr_end].strip(),
            "expr_tokens": seg[j + 2:],
        })
    return section_name, members, problems

def analyse_expression(tokens, query_names):
    """Heuristic dependency / unresolved-name analysis on one expression."""
    local, refs, unresolved = set(), set(), set()
    skip = set()
    n = len(tokens)
    # field selectors/projections like [Trade Date] or [[A],[B]] -> not references
    for i, t in enumerate(tokens):
        if t[0] == "op" and t[1] == "[":
            d, k, has_eq = 0, i, False
            while k < n:
                tk = tokens[k]
                if tk[0] == "op" and tk[1] == "[": d += 1
                elif tk[0] == "op" and tk[1] == "]":
                    d -= 1
                    if d == 0: break
                elif tk[0] == "op" and tk[1] == "=" and d == 1: has_eq = True
                k += 1
            if not has_eq:
                skip.update(range(i, k + 1))
    # local definitions: name '=' ; function parameters: ( a as x, b ) =>
    for i, t in enumerate(tokens):
        nm = ident_name(t)
        if nm and i + 1 < n and tokens[i + 1][0] == "op" and tokens[i + 1][1] == "=":
            local.add(nm)
        if t[0] == "op" and t[1] == ")":
            k = i + 1
            # skip optional "as type"
            if k < n and tokens[k][1] == "as": k += 2
            if k < n and tokens[k][0] == "op" and tokens[k][1] == "=>":
                d, s = 0, i
                while s >= 0:
                    if tokens[s][1] == ")" and tokens[s][0] == "op": d += 1
                    elif tokens[s][1] == "(" and tokens[s][0] == "op":
                        d -= 1
                        if d == 0: break
                    s -= 1
                for p in range(s + 1, i):
                    pn = ident_name(tokens[p])
                    prev = tokens[p - 1][1] if p - 1 >= 0 else ""
                    if pn and prev in ("(", ",", "optional"):
                        local.add(pn)
    for i, t in enumerate(tokens):
        if i in skip: continue
        nm = ident_name(t)
        if nm is None: continue
        if i + 1 < n and tokens[i + 1][0] == "op" and tokens[i + 1][1] == "=": continue
        prev = tokens[i - 1][1] if i else ""
        if prev == "as": continue                      # type names
        if t[0] == "id" and (nm in KEYWORDS or "." in nm): continue
        if nm in query_names and nm not in local:
            refs.add(nm)
        elif nm in query_names and nm in local:
            refs.add(nm)  # shadowing possible — flagged below
        elif nm not in local:
            unresolved.add(nm)
    shadowed = sorted(local & set(query_names))
    return sorted(refs), sorted(unresolved), shadowed

SOURCE_FUNCS = r"(File\.Contents|Folder\.Files|Folder\.Contents|Web\.Contents|Web\.Page|Web\.BrowserContents|Sql\.Databases?|Odbc\.\w+|OleDb\.\w+|SharePoint\.\w+|OData\.Feed|Access\.Database|Excel\.CurrentWorkbook|AzureStorage\.\w+|Hdfs\.\w+|ActiveDirectory\.\w+|Exchange\.\w+)"
PARSER_FUNCS = r"(Csv\.Document|Excel\.Workbook|Json\.Document|Xml\.Tables|Xml\.Document|Lines\.FromBinary|Pdf\.Tables|Binary\.Decompress)"
SRC_RE = re.compile(SOURCE_FUNCS + r"\s*\(\s*(\"(?:[^\"]|\"\")*\")?\s*(#\"(?:[^\"]|\"\")*\"|[A-Za-z_][A-Za-z0-9_]*)?")
PARSE_RE = re.compile(PARSER_FUNCS + r"\s*\(")
CW_RE = re.compile(r"Excel\.CurrentWorkbook\s*\(\s*\)\s*\{\s*\[\s*Name\s*=\s*\"((?:[^\"]|\"\")*)\"")

def strip_comments_and_strings_for_scan(text):
    """Keep strings (we need literal args) but blank out comments."""
    out, pos = [], 0
    for kind, val, a, b in lex(text):
        out.append(" " * (a - pos)); out.append(val if kind != "bad" else " "); pos = b
    return "".join(out)

# ------------------------------------------------------------------ workbook
def col_to_idx(col):
    n = 0
    for ch in col: n = n * 26 + (ord(ch) - 64)
    return n

def split_ref(ref):
    m = re.match(r"\$?([A-Z]+)\$?(\d+)", ref)
    return col_to_idx(m.group(1)), int(m.group(2))

DATE_BUILTIN = set(range(14, 23)) | {45, 46, 47}

def excel_serial_to_iso(v):
    try:
        f = float(v)
    except ValueError:
        return None
    base = dt.datetime(1899, 12, 30)
    d = base + dt.timedelta(days=f)
    return d.isoformat(timespec="seconds") if f % 1 else d.date().isoformat()

def rels_map(sz, path):
    relp = os.path.dirname(path) + "/_rels/" + os.path.basename(path) + ".rels"
    if not sz.has(relp): return {}
    root = parse_xml(sz.read(relp))
    out = {}
    for r in root.findall("pr:Relationship", NS):
        tgt = r.get("Target", "")
        if r.get("TargetMode") == "External":
            out[r.get("Id")] = ("EXTERNAL", tgt, r.get("Type", "")); continue
        if tgt.startswith("/"): full = tgt.lstrip("/")
        else: full = os.path.normpath(os.path.join(os.path.dirname(path), tgt)).replace("\\", "/")
        out[r.get("Id")] = (full, tgt, r.get("Type", ""))
    return out

def load_workbook_parts(sz):
    info = {"sheets": [], "defined_names": [], "tables": [], "connections": [], "query_tables": [],
            "external_links": [], "notes": []}
    sst = []
    if sz.has("xl/sharedStrings.xml"):
        root = parse_xml(sz.read("xl/sharedStrings.xml"))
        for si in root.findall("m:si", NS):
            sst.append("".join(t.text or "" for t in si.iter(f"{{{NS['m']}}}t")))
    date_styles = set()
    if sz.has("xl/styles.xml"):
        root = parse_xml(sz.read("xl/styles.xml"))
        custom = {}
        nf = root.find("m:numFmts", NS)
        if nf is not None:
            for f in nf.findall("m:numFmt", NS):
                code = re.sub(r'"[^"]*"|\[[^\]]*\]', "", f.get("formatCode", ""))
                custom[int(f.get("numFmtId"))] = bool(re.search(r"[ydhms]", code, re.I))
        xfs = root.find("m:cellXfs", NS)
        if xfs is not None:
            for i, xf in enumerate(xfs.findall("m:xf", NS)):
                fid = int(xf.get("numFmtId", "0"))
                if fid in DATE_BUILTIN or custom.get(fid): date_styles.add(i)
    wb = parse_xml(sz.read("xl/workbook.xml"))
    wbrels = rels_map(sz, "xl/workbook.xml")
    for s in wb.findall("m:sheets/m:sheet", NS):
        rid = s.get(f"{{{NS['r']}}}id")
        info["sheets"].append({"name": s.get("name"), "state": s.get("state", "visible"),
                               "part": wbrels.get(rid, (None,))[0]})
    for d in wb.findall("m:definedNames/m:definedName", NS):
        info["defined_names"].append({"name": d.get("name"), "localSheetId": d.get("localSheetId"),
                                      "hidden": d.get("hidden"), "refers_to": d.text})
    for rid, (full, tgt, typ) in wbrels.items():
        if typ.endswith("/externalLink"):
            info["external_links"].append(full)
    # connections
    conns = {}
    if sz.has("xl/connections.xml"):
        root = parse_xml(sz.read("xl/connections.xml"))
        for c in root.findall("m:connection", NS):
            db = c.find("m:dbPr", NS)
            cs = db.get("connection") if db is not None else None
            loc = None
            if cs:
                m = re.search(r"Location=(\"[^\"]*\"|[^;]*)", cs)
                if m: loc = m.group(1).strip('"')
            rec = {"id": c.get("id"), "name": c.get("name"), "description": c.get("description"),
                   "type": c.get("type"), "refreshedVersion": c.get("refreshedVersion"),
                   "background": c.get("background"), "connection": cs,
                   "command": db.get("command") if db is not None else None, "mashup_location": loc}
            conns[c.get("id")] = rec
            info["connections"].append(rec)
    # sheets -> cells, tables
    cell_cache = {}
    def sheet_cells(part):
        if part in cell_cache: return cell_cache[part]
        cells = {}
        root = parse_xml(sz.read(part))
        for c in root.iter(f"{{{NS['m']}}}c"):
            r = c.get("r"); t = c.get("t"); s = int(c.get("s", "0"))
            v = c.find("m:v", NS); val = v.text if v is not None else None
            if t == "s" and val is not None:
                val = sst[int(val)] if int(val) < len(sst) else f"#SST?{val}"
            elif t == "inlineStr":
                val = "".join(x.text or "" for x in c.iter(f"{{{NS['m']}}}t"))
            elif t in (None, "n") and val is not None and s in date_styles:
                iso = excel_serial_to_iso(val)
                if iso: val = iso
            f = c.find("m:f", NS)
            cells[r] = (val, f.text if f is not None else None)
        cell_cache[part] = cells
        return cells
    used = set()
    for sh in info["sheets"]:
        part = sh["part"]
        if not part or not sz.has(part): continue
        srels = rels_map(sz, part)
        root = parse_xml(sz.read(part))
        for tp in root.findall("m:tableParts/m:tablePart", NS):
            rid = tp.get(f"{{{NS['r']}}}id")
            tpath = srels.get(rid, (None,))[0]
            if not tpath or not sz.has(tpath):
                info["notes"].append(f"table relationship {rid} on sheet {sh['name']} missing"); continue
            troot = parse_xml(sz.read(tpath))
            trels = rels_map(sz, tpath)
            qt = None
            for _, (full, tgt, typ) in trels.items():
                if typ.endswith("/queryTable") and sz.has(full):
                    qroot = parse_xml(sz.read(full))
                    cid = qroot.get("connectionId")
                    qt = {"part": full, "name": qroot.get("name"), "connectionId": cid,
                          "connection_name": conns.get(cid, {}).get("name"),
                          "mashup_location": conns.get(cid, {}).get("mashup_location")}
                    info["query_tables"].append({**qt, "table": troot.get("name")})
            ref = troot.get("ref")
            cols = [tc.get("name") for tc in troot.findall("m:tableColumns/m:tableColumn", NS)]
            calc = [tc.get("name") for tc in troot.findall("m:tableColumns/m:tableColumn", NS)
                    if tc.find("m:calculatedColumnFormula", NS) is not None]
            a, b = ref.split(":") if ":" in ref else (ref, ref)
            (c1, r1), (c2, r2) = split_ref(a), split_ref(b)
            cells = sheet_cells(part)
            rows = []
            formulas = 0
            for r in range(r1, r2 + 1):
                row = []
                for c in range(c1, c2 + 1):
                    col = ""; x = c
                    while x: x, rem = divmod(x - 1, 26); col = chr(65 + rem) + col
                    val, fml = cells.get(f"{col}{r}", (None, None))
                    if fml: formulas += 1
                    row.append("" if val is None else val)
                rows.append(row)
            info["tables"].append({
                "name": troot.get("name"), "displayName": troot.get("displayName"), "sheet": sh["name"],
                "ref": ref, "tableType": troot.get("tableType", "worksheet"), "columns": cols,
                "calculated_columns": calc, "formula_cells": formulas, "query_table": qt,
                "data_rows": max(0, len(rows) - 1 - (1 if troot.get("totalsRowCount") else 0)),
                "rows": rows, "safe": safe_name(troot.get("name") or "table", used)})
    return info

# ------------------------------------------------------------------ redaction
REDACT = [
    ("ibkr_account_id", re.compile(r"\b[UF]\d{6,8}\b")),
    ("windows_drive_path", re.compile(r"\b[A-Za-z]:\\")),
    ("unc_path", re.compile(r"\\\\[A-Za-z0-9._-]+\\")),
    ("windows_user_dir", re.compile(r"\\Users\\[^\\\"]+", re.I)),
    ("email", re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")),
    ("account_alias_field", re.compile(r"AccountAlias|ClientAccountID|AccountId", re.I)),
    ("long_numeric_id", re.compile(r"\b\d{9,}\b")),
    ("t212_eof_id", re.compile(r"\bEOF\d{6,}\b")),
]

def redaction_scan(out_files_text):
    report = {}
    for rel, text in out_files_text.items():
        hits = {}
        for ln, line in enumerate(text.splitlines(), 1):
            for kind, rx in REDACT:
                if rx.search(line):
                    hits.setdefault(kind, []).append(ln)
        if hits: report[rel] = hits
    return report

# ------------------------------------------------------------------ extract
def cmd_extract(path):
    rp = os.path.realpath(path)
    if not rp.startswith(ORIGINALS + os.sep):
        die(f"file must be inside {ORIGINALS} (run ingest first)")
    digest = sha256_file(rp)
    out_dir = os.path.join(EXTRACTED, digest[:12])
    try:
        os.mkdir(out_dir, 0o700)
    except FileExistsError:
        die(f"{out_dir} already exists — refusing to overwrite an earlier extraction")
    out = Out(out_dir)
    flags = []            # NOT RELIABLY EXTRACTED / needs review
    raw = open(rp, "rb").read()
    if sha256_bytes(raw) != digest: die("file changed while reading")
    inv = {"tool_version": TOOL_VERSION, "extracted_utc": utcnow(), "source_file": os.path.basename(rp),
           "source_sha256": digest, "source_bytes": len(raw)}

    if raw[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        flags.append("BLOCKER: file is an OLE compound document — encrypted/password-protected/IRM .xlsx or legacy .xls. Save an unprotected .xlsx copy.")
        finish(out, inv, flags, {}, None); return
    if raw[:2] != b"PK":
        flags.append("BLOCKER: not a ZIP-based Office file.")
        finish(out, inv, flags, {}, None); return
    sz = SafeZip(raw, "workbook")
    inv["zip_members"] = len(sz.names)
    if sz.has("xl/workbook.bin"):
        flags.append("BLOCKER: .xlsb binary workbook — save as .xlsx and re-deliver.")
    if any(n.startswith("xl/model/") for n in sz.names):
        flags.append("Data Model (xl/model/*) present — Power Pivot model/DAX is NOT extracted by this tool.")
    if any(n.startswith("docMetadata/") for n in sz.names):
        flags.append("docMetadata/ present (sensitivity label info) — recorded, not interpreted.")
    if any(n.lower().endswith("vbaproject.bin") for n in sz.names):
        flags.append("VBA project present — macros are NOT extracted by this tool.")

    # --- find DataMashup parts
    mashups = []
    for n in sz.names:
        if re.match(r"customXml/item\d+\.xml$", n):
            b = sz.read(n)
            try:
                root = parse_xml(b)
            except Exception as e:
                flags.append(f"customXml part {n} not parseable: {e}"); continue
            if root.tag.split("}")[-1] == "DataMashup":
                mashups.append((n, root))
    inv["datamashup_parts"] = [m[0] for m in mashups]
    if not mashups:
        flags.append("BLOCKER: no DataMashup part found — workbook contains no Power Query definitions (or they are stored elsewhere).")
    if len(mashups) > 1:
        flags.append(f"Multiple DataMashup parts ({len(mashups)}) — all extracted; Excel uses one. Review which is live.")

    queries, section_problems = [], []
    for mi, (partname, root) in enumerate(mashups):
        prefix = "mashup" if len(mashups) == 1 else f"mashup_{mi + 1}"
        blob = base64.b64decode("".join((root.text or "").split()), validate=True)
        out.write(f"{prefix}/DataMashup.bin", blob)
        dm, notes = parse_datamashup(blob)
        flags += [f"{partname}: {x}" for x in notes]
        out.write(f"{prefix}/permissions.xml", dm["permissions"])
        out.write(f"{prefix}/permission_bindings.bin", dm["permission_bindings"])
        mxml, mcontent, mnotes = parse_metadata(dm["metadata"])
        flags += [f"{partname} metadata: {x}" for x in mnotes]
        out.write(f"{prefix}/metadata.xml", mxml)
        if mcontent:
            out.write(f"{prefix}/metadata_content.bin", mcontent)
        meta = metadata_items(mxml)
        out.write(f"{prefix}/metadata_items.json", json.dumps(meta, indent=2, ensure_ascii=False))
        pz = SafeZip(dm["package_parts"], "package")
        used = set()
        section_files = []
        for n in pz.names:
            data = pz.read(n)
            out.write(f"{prefix}/package/{safe_name(n, used)}", data)
            if n.startswith("Formulas/") and n.endswith(".m"):
                section_files.append((n, data))
            elif n not in ("[Content_Types].xml", "Config/Package.xml"):
                flags.append(f"Unexpected package part {n!r} — saved, not interpreted.")
        inv.setdefault("package_parts", []).extend(pz.names)
        if [s[0] for s in section_files] != ["Formulas/Section1.m"]:
            flags.append(f"Section files found: {[s[0] for s in section_files]} (expected exactly Formulas/Section1.m).")
        for sname, data in section_files:
            out.write(f"{prefix}/{safe_name(os.path.basename(sname), set())}", data)  # verbatim bytes
            text = data.decode("utf-8-sig")
            secname, members, problems = split_section(text)
            section_problems += [f"{sname}: {p}" for p in problems]
            meta_by_name = {}
            for it in meta:
                if it["type"] == "Formula" and "/" in it["path"]:
                    meta_by_name[it["path"].split("/", 1)[1]] = it["entries"]
            for mbr in members:
                mbr["section"] = secname
                mbr["metadata"] = meta_by_name.get(mbr["name"], {})
                queries.append(mbr)
            formula_meta = {it["path"].split("/", 1)[1] for it in meta if it["type"] == "Formula" and "/" in it["path"]}
            mnames = {m["name"] for m in members}
            for x in sorted(formula_meta - mnames):
                # metadata items like "Query/Step" exist for steps; only flag top-level names
                if "/" not in x:
                    flags.append(f"Query {x!r} listed in metadata but not found in {sname}.")
            for x in sorted(mnames - formula_meta):
                flags.append(f"Query {x!r} in {sname} has no metadata entry (load settings unknown).")

    if section_problems:
        flags += [f"M PARSE: {p}" for p in section_problems]
    qnames = [q["name"] for q in queries]
    if len(set(qnames)) != len(qnames):
        flags.append("Duplicate query names in section — review.")

    # --- workbook (tables, connections, names)
    try:
        wbinfo = load_workbook_parts(sz)
    except Exception as e:
        wbinfo = None
        flags.append(f"Workbook XML could not be fully parsed: {e!r} — tables/connections NOT extracted.")
    for part in ("xl/workbook.xml", "xl/connections.xml"):
        if sz.has(part): out.write(f"workbook/{part.replace('/', '_')}", sz.read(part))
    used = set()
    for n in sz.names:
        if n.startswith("xl/queryTables/") or n.startswith("xl/tables/") or n.startswith("xl/externalLinks/"):
            out.write(f"workbook/parts/{safe_name(n, used)}", sz.read(n))
    table_names = set()
    if wbinfo:
        for t in wbinfo["tables"]:
            table_names.add(t["name"])
            buf = io.StringIO()
            csv.writer(buf, lineterminator="\n").writerows(t["rows"])
            out.write(f"tables/{t['safe']}.csv", buf.getvalue())
            if t["formula_cells"]:
                flags.append(f"Table {t['name']!r} has {t['formula_cells']} formula cells — cached values extracted; formulas recorded only in the original.")
        if wbinfo["defined_names"]:
            flags.append(f"{len(wbinfo['defined_names'])} defined name(s) present — listed; values of named ranges outside tables are NOT extracted.")
        if wbinfo["external_links"]:
            flags.append(f"External workbook links present: {wbinfo['external_links']} — NOT followed.")
        flags += [f"Workbook: {x}" for x in wbinfo["notes"]]
    defined = {d["name"] for d in (wbinfo or {}).get("defined_names", [])}

    # --- per-query analysis + files
    used = set()
    qrecs = []
    for q in queries:
        expr = q["expression"]
        scan = strip_comments_and_strings_for_scan(expr)
        refs, unresolved, shadowed = analyse_expression(q["expr_tokens"], set(qnames) - {q["name"]})
        sources = []
        for m in SRC_RE.finditer(scan):
            lit, ident, via = m.group(2), m.group(3), None
            if not lit and ident:
                nm = ident[2:-1] if ident.startswith('#"') else ident
                bind = re.search(r'(?:^|[\s,])' + re.escape(ident) + r'\s*=\s*("(?:[^"]|"")*")\s*[,\r\n]', scan)
                if bind:
                    lit, via = bind.group(1), nm
                elif nm in qnames:
                    via = f"query:{nm}"
            sources.append({"function": m.group(1), "via": via,
                            "literal_arg": lit[1:-1].replace('""', '"') if lit else None})
        parsers = sorted({m.group(1) for m in PARSE_RE.finditer(scan)})
        cw = [m.group(1).replace('""', '"') for m in CW_RE.finditer(scan)]
        if "Excel.CurrentWorkbook" in scan and not cw:
            flags.append(f"Query {q['name']!r}: Excel.CurrentWorkbook() used with a non-literal selector — workbook dependency NOT resolved.")
        missing_cw = [x for x in cw if x not in table_names and x not in defined]
        for x in missing_cw:
            flags.append(f"Query {q['name']!r}: Excel.CurrentWorkbook name {x!r} not found among tables/defined names.")
        for s in sources:
            if s["function"] != "Excel.CurrentWorkbook" and s["literal_arg"] is None:
                how = f" (argument comes from {s['via']})" if s.get("via") else ""
                flags.append(f"Query {q['name']!r}: {s['function']} with non-literal argument{how} — external source path NOT resolved statically.")
            elif s.get("via"):
                flags.append(f"Query {q['name']!r}: {s['function']} path resolved via local binding {s['via']!r} — verify.")
            if s["function"] != "Excel.CurrentWorkbook":
                flags.append(f"Query {q['name']!r}: external data source {s['function']}({s['literal_arg']!r}) — content NOT part of the workbook.")
        if shadowed:
            flags.append(f"Query {q['name']!r}: local names shadow query names {shadowed} — dependency list may over-report.")
        is_param = bool(re.search(r"IsParameterQuery\s*=\s*true", expr))
        is_func = bool(re.match(r"\s*\([^)]*\)\s*(as\s+[\w.]+\s*)?=>", expr))
        safe = safe_name(q["name"], used)
        out.write(f"queries/{safe}.m", expr)
        out.write(f"queries/{safe}.member.m", q["member_text"])
        md = q["metadata"]
        qrecs.append({
            "name": q["name"], "file": f"queries/{safe}.m", "shared": q["shared"],
            "attributes": q["attributes"],
            "kind": "parameter" if is_param else ("function" if is_func else "query"),
            "lines": expr.count("\n") + 1, "chars": len(expr),
            "references_queries": refs, "unresolved_names_heuristic": unresolved,
            "excel_current_workbook": cw, "external_sources": sources, "parsers": parsers,
            "load": {k: md.get(k) for k in ("FillEnabled", "FillToDataModelEnabled", "FillTarget",
                                              "FillObjectType", "LoadedToAnalysisServices", "IsPrivate",
                                              "ResultType", "QueryGroupID", "Description", "FillLastUpdated",
                                              "FillCount", "FillErrorCount", "FillStatus") if k in md},
            "metadata_entries": md,
        })
    # reverse dependencies
    for r in qrecs:
        r["referenced_by"] = sorted(x["name"] for x in qrecs if r["name"] in x["references_queries"])

    inv["queries"] = qrecs
    if wbinfo:
        inv["workbook"] = {k: v for k, v in wbinfo.items() if k != "tables"}
        inv["workbook"]["tables"] = [{k: v for k, v in t.items() if k != "rows"} for t in wbinfo["tables"]]
    finish(out, inv, flags, None, wbinfo)

def finish(out, inv, flags, _unused, wbinfo):
    # redaction scan over all text outputs
    texts = {}
    for rel in list(out.files):
        if rel.endswith((".m", ".csv", ".xml", ".json")):
            with open(os.path.join(out.root, rel), "rb") as f:
                b = f.read()
            try: texts[rel] = b.decode("utf-8-sig")
            except UnicodeDecodeError: texts[rel] = b.decode("utf-16", "replace")
    red = redaction_scan(texts)
    inv["flags"] = flags
    out.write("inventory.json", json.dumps(inv, indent=2, ensure_ascii=False, default=str))
    lines = ["# Redaction review (for any later Git decision)", "",
             "Matches are listed by file, pattern and line number only. Nothing here is committed.", ""]
    for rel, hits in sorted(red.items()):
        lines.append(f"## {rel}")
        for kind, lns in sorted(hits.items()):
            shown = ", ".join(map(str, lns[:30])) + (f" … (+{len(lns) - 30})" if len(lns) > 30 else "")
            lines.append(f"- {kind}: {len(lns)} line(s): {shown}")
        lines.append("")
    out.write("REDACTION.md", "\n".join(lines))
    out.write("REPORT.md", render_report(inv, flags, red))
    manifest = {"tool_version": TOOL_VERSION, "created_utc": utcnow(), "source_sha256": inv["source_sha256"],
                "source_file": inv["source_file"],
                "files": {k: {"sha256": v[0], "bytes": v[1]} for k, v in sorted(out.files.items())}}
    out.write("manifest.json", json.dumps(manifest, indent=2))
    # all outputs read-only
    for dp, dns, fns in os.walk(out.root):
        for fn in fns: os.chmod(os.path.join(dp, fn), 0o400)
    print(f"Extraction written to {out.root}")
    print(f"  queries: {len(inv.get('queries', []))}  flags: {len(flags)}  files: {len(out.files) + 1}")
    print(f"  see {out.root}/REPORT.md")

def render_report(inv, flags, red):
    L = [f"# Extraction report — {inv['source_file']}", "",
         f"- Source sha256: `{inv['source_sha256']}` ({inv['source_bytes']} bytes)",
         f"- Extracted: {inv['extracted_utc']} by pq_extract.py {inv['tool_version']}",
         f"- DataMashup parts: {inv.get('datamashup_parts')}",
         f"- Package parts: {inv.get('package_parts')}", ""]
    L += ["## NOT RELIABLY EXTRACTED / NEEDS REVIEW", ""]
    L += [f"- {f}" for f in flags] or ["- (none flagged)"]
    L += ["", "Extraction is NOT complete until the mandatory Advanced Editor fidelity",
          "cross-check has passed for at least one representative query (`compare`).", ""]
    qs = inv.get("queries", [])
    L += [f"## Queries ({len(qs)})", "",
          "| Query | Kind | Lines | Load target | Depends on | Used by | Workbook tables | External sources |",
          "|---|---|---|---|---|---|---|---|"]
    for q in qs:
        ld = q["load"]
        tgt = ld.get("FillObjectType") or ("ConnectionOnly?" if not ld else "")
        tgt = f"{tgt} {ld.get('FillTarget') or ''}".strip()
        src = "; ".join(f"{s['function']}({s['literal_arg']!r})" for s in q["external_sources"]
                        if s["function"] != "Excel.CurrentWorkbook")
        L.append(f"| {q['name']} | {q['kind']} | {q['lines']} | {tgt} | {', '.join(q['references_queries'])} | "
                 f"{', '.join(q['referenced_by'])} | {', '.join(q['excel_current_workbook'])} | {src} |")
    L += ["", "### Names not resolved to a query, local step, parameter or library (heuristic — review)", ""]
    for q in qs:
        if q["unresolved_names_heuristic"]:
            L.append(f"- **{q['name']}**: {', '.join(q['unresolved_names_heuristic'][:40])}")
    wb = inv.get("workbook")
    if wb:
        L += ["", "## Workbook", "", "### Sheets", ""]
        L += [f"- {s['name']} ({s['state']})" for s in wb["sheets"]]
        L += ["", "### Excel tables", "", "| Table | Sheet | Ref | Type | Data rows | Loaded by query | Columns |", "|---|---|---|---|---|---|---|"]
        for t in wb["tables"]:
            qt = t["query_table"] or {}
            L.append(f"| {t['name']} | {t['sheet']} | {t['ref']} | {t['tableType']} | {t['data_rows']} | "
                     f"{qt.get('mashup_location') or ''} | {', '.join(c or '' for c in t['columns'])} |")
        L += ["", "### Connections", ""]
        L += [f"- {c['name']} → Location `{c['mashup_location']}`" for c in wb["connections"]]
        L += ["", "### Defined names", ""]
        L += [f"- {d['name']} = `{d['refers_to']}`" for d in wb["defined_names"]] or ["- (none)"]
    L += ["", f"## Redaction scan: {len(red)} file(s) with matches — see REDACTION.md", ""]
    return "\n".join(L)

# ------------------------------------------------------------------ compare
def norm(s, level):
    if s.startswith("﻿"): s = s[1:]
    s = s.replace("\r\n", "\n").replace("\r", "\n")
    if level >= 2:
        s = "\n".join(l.rstrip() for l in s.split("\n")).strip("\n")
    if level >= 3:
        s = re.sub(r"[ \t]+", " ", s)
        s = "\n".join(l.strip() for l in s.split("\n") if l.strip())
    return s

def cmd_compare(xdir, qname, pasted):
    for pth in (os.path.join(xdir, "inventory.json"), pasted):
        if not os.path.isfile(pth): die(f"file not found: {pth}")
    inv = json.load(open(os.path.join(xdir, "inventory.json"), encoding="utf-8"))
    match = [q for q in inv["queries"] if q["name"] == qname]
    if not match: die(f"query {qname!r} not in inventory. Names: {[q['name'] for q in inv['queries']]}")
    ext = open(os.path.join(xdir, match[0]["file"]), "rb").read().decode("utf-8")
    raw = open(pasted, "rb").read()
    try: pas = raw.decode("utf-8")
    except UnicodeDecodeError: pas = raw.decode("utf-16")
    print(f"Query: {qname}\nExtracted: {len(ext)} chars  Pasted: {len(pas)} chars")
    labels = {1: "line endings/BOM normalised", 2: "+ trailing whitespace & outer blank lines", 3: "+ all whitespace runs collapsed"}
    if ext == pas:
        print("RESULT: EXACT MATCH"); return 0
    for lvl in (1, 2, 3):
        if norm(ext, lvl) == norm(pas, lvl):
            print(f"RESULT: MATCH ({labels[lvl]})")
            if lvl == 3: print("  NOTE: differs only in internal whitespace/indentation — review before accepting.")
            return 0
    a, b = norm(ext, 2).split("\n"), norm(pas, 2).split("\n")
    for i in range(max(len(a), len(b))):
        x = a[i] if i < len(a) else "<end>"; y = b[i] if i < len(b) else "<end>"
        if x != y:
            print(f"RESULT: MISMATCH at line {i + 1}\n  extracted: {x!r}\n  pasted:    {y!r}")
            return 1
    print("RESULT: MISMATCH (unexpected)"); return 1

# ------------------------------------------------------------------ main
def main(argv):
    os.umask(0o077)
    if len(argv) >= 2 and argv[0] == "ingest" and len(argv) == 2: return cmd_ingest(argv[1])
    if len(argv) == 2 and argv[0] == "extract": return cmd_extract(argv[1])
    if len(argv) == 4 and argv[0] == "compare": sys.exit(cmd_compare(*argv[1:]))
    print(__doc__); sys.exit(2)

if __name__ == "__main__":
    main(sys.argv[1:])
