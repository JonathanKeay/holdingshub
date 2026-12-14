import sys, os, json, hashlib, subprocess, shutil, stat
SP = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, SP)
import build_synthetic as b
TOOL = os.path.join(os.path.dirname(SP), "pq_extract.py")
T = os.environ.get("PQX_TEST_DIR") or sys.exit("set PQX_TEST_DIR to an empty scratch folder outside the evidence store"); shutil.rmtree(T, ignore_errors=True)
os.umask(0o077)
for d in ("intake", "originals", "checksums", "extracted", "reports", "tools"): os.makedirs(f"{T}/{d}")
open(f"{T}/checksums/SHA256SUMS", "w").close()
env = dict(os.environ, PQX_ROOT=T)
def run(*a): return subprocess.run(["python3", "-I", TOOL, *a], env=env, capture_output=True, text=True)
results = []
def check(name, ok, detail=""): results.append(ok); print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail and not ok else ""))

wb = f"{T}/intake/Fake IBKR Importer (synthetic).xlsx"; b.build(wb)
open(f"{T}/intake/encrypted.xlsx", "wb").write(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 512)
src_hash = hashlib.sha256(open(wb, "rb").read()).hexdigest()
r = run("ingest", wb); check("ingest ok", r.returncode == 0, r.stderr)
r = run("ingest", wb); check("duplicate ingest refused", "ALREADY INGESTED" in r.stdout)
check("intake file unchanged", hashlib.sha256(open(wb, "rb").read()).hexdigest() == src_hash)
orig = [f for f in os.listdir(f"{T}/originals")][0]
check("original keeps .xlsx extension", orig.endswith(".xlsx"), orig)
check("original is 0400", stat.S_IMODE(os.stat(f"{T}/originals/{orig}").st_mode) == 0o400)
r = run("ingest", "/etc/hostname"); check("ingest outside intake refused", r.returncode != 0)
os.symlink(wb, f"{T}/intake/link.xlsx")
r = run("ingest", f"{T}/intake/link.xlsx"); check("symlink ingest refused", r.returncode != 0)
r = run("extract", wb); check("extract from intake (not originals) refused", r.returncode != 0)
r = run("extract", f"{T}/originals/{orig}"); check("extract ok", r.returncode == 0, r.stderr)
X = f"{T}/extracted/{src_hash[:12]}"
r = run("extract", f"{T}/originals/{orig}"); check("re-extract refused", r.returncode != 0 and "refusing" in r.stderr)
check("original unchanged after extract", hashlib.sha256(open(f"{T}/originals/{orig}", "rb").read()).hexdigest() == src_hash)
inv = json.load(open(f"{X}/inventory.json"))
names = [q["name"] for q in inv["queries"]]
check("9 queries, names exact", names == ["Source Lines", "../evil/name", "Settings", "Missing", "CutoffParam", "fnParse", "Combined", "CON", "con"], names)
check("Section1.m verbatim", open(f"{X}/mashup/Section1.m", "rb").read() == ("\ufeff" + b.SECTION).encode())
mem = [open(f"{X}/" + q["file"][:-2] + ".member.m", "rb").read().decode() for q in inv["queries"]]
check("all members verbatim in source", all(m in b.SECTION for m in mem))
kinds = {q["name"]: q["kind"] for q in inv["queries"]}
check("parameter/function detection", kinds["CutoffParam"] == "parameter" and kinds["fnParse"] == "function" and kinds["Combined"] == "query", kinds)
comb = [q for q in inv["queries"] if q["name"] == "Combined"][0]
check("dependencies of Combined", comb["references_queries"] == ["CutoffParam", "Source Lines", "fnParse"], comb["references_queries"])
check("unresolved name flagged", comb["unresolved_names_heuristic"] == ["UndefinedThing"], comb["unresolved_names_heuristic"])
srcq = [q for q in inv["queries"] if q["name"] == "Source Lines"][0]
check("File.Contents path resolved via SourcePath", srcq["external_sources"][0]["literal_arg"] == r"Z:\Fake Share\U1234567\flex.csv", srcq["external_sources"])
flags = "\n".join(inv["flags"])
for needle in ["Unexpected package part '../evil.m'", "'Ghost' listed in metadata", "'con' in Formulas/Section1.m has no metadata",
               "formula cells", "defined name", "'NoSuchTable' not found", "resolved via local binding", "external data source File.Contents"]:
    check(f"flag: {needle}", needle in flags)
allfiles = [os.path.relpath(os.path.join(dp, f), X) for dp, _, fs in os.walk(X) for f in fs]
check("no output path escapes / no '..'", all(".." not in p.split(os.sep) for p in allfiles) and not os.path.exists(f"{T}/evil.m") and not os.path.exists(f"{T}/extracted/evil.m"))
check("CON/con stored separately", sum(1 for p in allfiles if p.lower().startswith("queries/con__") and p.endswith(".member.m")) == 2)
check("all outputs 0400", all(stat.S_IMODE(os.stat(os.path.join(X, p)).st_mode) == 0o400 for p in allfiles))
man = json.load(open(f"{X}/manifest.json"))
check("manifest hashes verify", all(hashlib.sha256(open(os.path.join(X, k), "rb").read()).hexdigest() == v["sha256"] for k, v in man["files"].items()))
check("manifest covers every file except itself", set(man["files"]) == set(allfiles) - {"manifest.json"})
check("date setting converted", "LastImportedUTC,2026-09-24T12:00:00" in open(f"{X}/tables/Settings.csv").read())
red = open(f"{X}/REDACTION.md").read()
check("redaction flags fake account + drive path", "ibkr_account_id" in red and "windows_drive_path" in red)
check("query table bound to query", any(t["query_table"] and t["query_table"]["mashup_location"] == "Combined" for t in inv["workbook"]["tables"]))
# compare
seg = b.SECTION.split("shared Combined = ", 1)[1].split(";\r\n", 1)[0]
cases = {"exact": (seg, "EXACT MATCH", 0), "lf+trailing": (seg.replace("\r\n", "\n") + "  \n\n", "MATCH (", 0),
         "typo": (seg.replace("Table.SelectRows", "Table.SelectRow"), "MISMATCH at line 6", 1)}
for k, (txt, want, rc) in cases.items():
    p = f"{T}/paste_{k}.txt"; open(p, "w", newline="").write(txt)
    r = run("compare", X, "Combined", p); check(f"compare {k}", want in r.stdout and r.returncode == rc, r.stdout + r.stderr)
utf16 = f"{T}/paste_utf16.txt"; open(utf16, "wb").write(b"\xff\xfe" + seg.encode("utf-16-le"))
r = run("compare", X, "Combined", utf16); check("compare utf-16 clipboard save", "MATCH" in r.stdout and r.returncode == 0, r.stdout)
r = run("compare", X, "Combined", "/nonexistent.txt"); check("compare missing file friendly", "file not found" in r.stderr)
# encrypted
enc = run("ingest", f"{T}/intake/encrypted.xlsx")
eo = [f for f in os.listdir(f"{T}/originals") if "encrypted" in f][0]
r = run("extract", f"{T}/originals/{eo}")
einv = json.load(open(f"{T}/extracted/{eo[:12]}/inventory.json"))
check("encrypted workbook -> BLOCKER", any(f.startswith("BLOCKER") for f in einv["flags"]))
sums = open(f"{T}/checksums/SHA256SUMS").read().strip().split("\n")
check("checksum log has exactly 2 lines", len(sums) == 2, sums)
print(f"\n{sum(results)}/{len(results)} passed")
