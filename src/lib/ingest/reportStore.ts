// Broker ingestion: protected report storage (Phase 1, batch 4;
// docs/BROKER-INGESTION-DESIGN.md §8).
//
// Server-side only. Keeps the original broker report, byte for byte, in a
// protected folder on the server's filesystem:
//
//   storeReport       save a report once, named by its SHA-256; storing the
//                     same report again is a no-op that re-verifies the copy
//   readStoredReport  read a stored report for (re)processing, refusing it
//                     unless its bytes still have the recorded SHA-256
//
// The database keeps only the path and SHA-256 (import_runs.report_path,
// import_runs.report_sha256); this module never touches the database.
//
// Safety rules (each pinned by tests):
//   - The store folder must be set explicitly (HOLDINGSHUB_REPORT_STORE, an
//     absolute path), already exist, be a real folder (not a link), belong to
//     the server's user and be closed to everyone else. Nothing is written
//     otherwise. The folder is never created here, so a mistyped setting
//     cannot scatter reports somewhere unexpected.
//   - Write once: a report is written to a private temporary file, flushed to
//     disk, made read-only (0400) and then hard-linked into place. Linking
//     never replaces an existing file, so a stored report is never overwritten.
//   - Every write is read back and its SHA-256 checked before success is
//     reported.
//   - A stored file is only accepted if it is a plain, owner-only, read-only
//     file whose bytes hash to its name. Anything else is refused, never
//     repaired or replaced.
//   - The file name is derived only from the SHA-256 (64 hex characters), so
//     no caller-supplied name or path can reach the filesystem.
//
// Reuses the pattern of the proven retrieval tools (tools/broker-retrieval:
// owner-only folder, exclusive create, read-only 0400 file). No new
// dependency, database change or infrastructure.

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, constants as fsc } from 'node:fs';
import path from 'node:path';

export const REPORT_STORE_ENV = 'HOLDINGSHUB_REPORT_STORE';

/** Largest report accepted (a full year of IBKR activity is well under 1 MiB). */
export const MAX_REPORT_BYTES = 50 * 1024 * 1024;

const SHA256_RE = /^[0-9a-f]{64}$/;

export type ReportStoreErrorCode =
  | 'not_configured'   // no store folder set, or not an absolute path
  | 'insecure_store'   // store folder missing, a link, not ours, or open to others
  | 'invalid_report'   // empty or too large
  | 'invalid_request'  // malformed SHA-256 or a path that is not the report's own
  | 'not_found'        // no stored report with that SHA-256
  | 'insecure_file'    // stored entry is not a plain, owner-only, read-only file
  | 'integrity_failure'; // stored bytes do not match their SHA-256

export class ReportStoreError extends Error {
  constructor(public readonly code: ReportStoreErrorCode, message: string) {
    super(message);
    this.name = 'ReportStoreError';
  }
}

export interface StoreOptions {
  /** Store folder; defaults to HOLDINGSHUB_REPORT_STORE. */
  root?: string;
  /** Test hook only; defaults to MAX_REPORT_BYTES. */
  maxBytes?: number;
}

export interface StoredReport {
  sha256: string;
  /** Absolute path, as recorded in import_runs.report_path. */
  path: string;
  bytes: number;
  /** True when this exact report was already stored (nothing was written). */
  alreadyStored: boolean;
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** The store folder, checked: absolute, a real folder, ours, owner-only. */
export async function reportStoreRoot(opts: StoreOptions = {}): Promise<string> {
  const root = opts.root ?? process.env[REPORT_STORE_ENV];
  if (!root || !path.isAbsolute(root)) {
    throw new ReportStoreError('not_configured', `The report store is not configured (${REPORT_STORE_ENV} must be an absolute path).`);
  }
  let st;
  try { st = await fs.lstat(root); } catch {
    throw new ReportStoreError('insecure_store', 'The report store folder does not exist.');
  }
  if (!st.isDirectory() || st.isSymbolicLink()) throw new ReportStoreError('insecure_store', 'The report store is not a plain folder.');
  if (st.uid !== process.getuid?.()) throw new ReportStoreError('insecure_store', 'The report store folder belongs to another user.');
  if ((st.mode & 0o077) !== 0) throw new ReportStoreError('insecure_store', 'The report store folder is open to other users.');
  return path.normalize(root);
}

/** Path of the report with this SHA-256; refuses anything but 64 hex characters. */
function reportPath(root: string, sha256: string): string {
  if (!SHA256_RE.test(sha256)) throw new ReportStoreError('invalid_request', 'Invalid report SHA-256.');
  return path.join(root, sha256);
}

/** Reads and verifies a stored file; throws unless it is intact and protected. */
async function readVerified(file: string, sha256: string, maxBytes: number): Promise<Buffer> {
  let st;
  try { st = await fs.lstat(file); } catch {
    throw new ReportStoreError('not_found', 'No stored report has that SHA-256.');
  }
  if (!st.isFile() || st.isSymbolicLink()) throw new ReportStoreError('insecure_file', 'The stored report is not a plain file.');
  if (st.uid !== process.getuid?.()) throw new ReportStoreError('insecure_file', 'The stored report belongs to another user.');
  if ((st.mode & 0o777) !== 0o400) throw new ReportStoreError('insecure_file', 'The stored report is not owner-only and read-only.');
  if (st.size > maxBytes) throw new ReportStoreError('integrity_failure', 'The stored report is larger than any accepted report.');
  // O_NOFOLLOW: refuse a link swapped in after the check above.
  const fh = await fs.open(file, fsc.O_RDONLY | fsc.O_NOFOLLOW).catch(() => {
    throw new ReportStoreError('insecure_file', 'The stored report could not be opened safely.');
  });
  let data: Buffer;
  try { data = await fh.readFile(); } finally { await fh.close(); }
  if (sha256Hex(data) !== sha256) {
    throw new ReportStoreError('integrity_failure', 'The stored report does not match its SHA-256. It has not been used.');
  }
  return data;
}

async function fsyncDir(dir: string): Promise<void> {
  const fh = await fs.open(dir, fsc.O_RDONLY);
  try { await fh.sync(); } finally { await fh.close(); }
}

/**
 * Stores a report once. Returns its SHA-256 and path. Storing the same bytes
 * again writes nothing and re-verifies the stored copy. Never overwrites.
 */
export async function storeReport(report: Uint8Array, opts: StoreOptions = {}): Promise<StoredReport> {
  const maxBytes = opts.maxBytes ?? MAX_REPORT_BYTES;
  // Private copy: what is hashed is exactly what is written.
  const data = Buffer.from(report);
  if (data.length === 0) throw new ReportStoreError('invalid_report', 'The report is empty.');
  if (data.length > maxBytes) throw new ReportStoreError('invalid_report', 'The report is larger than the accepted maximum.');

  const root = await reportStoreRoot(opts);
  const sha256 = sha256Hex(data);
  const target = reportPath(root, sha256);

  const existing = await fs.lstat(target).catch(() => null);
  if (existing) {
    await readVerified(target, sha256, maxBytes);
    return { sha256, path: target, bytes: data.length, alreadyStored: true };
  }

  const tmp = path.join(root, `.tmp-${sha256}-${randomUUID()}`);
  let linked = false;
  try {
    const fh = await fs.open(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally { await fh.close(); }
    await fs.chmod(tmp, 0o400);
    try {
      await fs.link(tmp, target); // never replaces an existing file
      linked = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      // Stored meanwhile by a concurrent request: accept it only if intact.
    }
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
  await fsyncDir(root);
  await readVerified(target, sha256, maxBytes); // read-back
  return { sha256, path: target, bytes: data.length, alreadyStored: !linked };
}

/**
 * Reads a stored report for (re)processing. Refuses unless the file is the
 * report's own (path, when given, must be its canonical path), protected, and
 * its bytes still hash to the recorded SHA-256.
 */
export async function readStoredReport(
  ref: { sha256: string; path?: string | null },
  opts: StoreOptions = {},
): Promise<Buffer> {
  const root = await reportStoreRoot(opts);
  const file = reportPath(root, ref.sha256);
  if (ref.path != null && path.normalize(ref.path) !== file) {
    throw new ReportStoreError('invalid_request', 'The recorded report path is not this report\'s stored location.');
  }
  return readVerified(file, ref.sha256, opts.maxBytes ?? MAX_REPORT_BYTES);
}
