// Broker ingestion protected report storage — batch 4 tests (synthetic bytes
// only, in a fresh temporary folder per test; no real reports, no database).
// docs/BROKER-INGESTION-DESIGN.md §8.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  storeReport, readStoredReport, reportStoreRoot, sha256Hex, ReportStoreError, REPORT_STORE_ENV,
  writeLatestRetrieved, readLatestRetrieved, type LatestRetrieved,
} from '@/lib/ingest/reportStore';

const REPORT_A = Buffer.from('Header,Date,Type\nSYNTH,2026-01-02,BUY\n');
const REPORT_B = Buffer.from('Header,Date,Type\nSYNTH,2026-01-03,SELL\n');

let base: string;
let root: string;

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'hh-reportstore-'));
  root = path.join(base, 'store');
  await fs.mkdir(root, { mode: 0o700 });
});

afterEach(async () => {
  // Stored files are 0400 and the folder may have been made read-only by a test.
  await fs.chmod(root, 0o700).catch(() => {});
  await fs.rm(base, { recursive: true, force: true });
});

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) {
    expect(e).toBeInstanceOf(ReportStoreError);
    return (e as ReportStoreError).code;
  }
  return 'no error';
}

/** Rewrites a stored file in place, keeping its 0400 mode (simulated tampering). */
async function tamper(file: string, bytes: Buffer): Promise<void> {
  await fs.chmod(file, 0o600);
  await fs.writeFile(file, bytes);
  await fs.chmod(file, 0o400);
}

describe('storeReport', () => {
  it('stores the exact bytes, named by SHA-256, owner-only and read-only', async () => {
    const r = await storeReport(REPORT_A, { root });
    expect(r.sha256).toBe(sha256Hex(REPORT_A));
    expect(r.path).toBe(path.join(root, r.sha256));
    expect(r.bytes).toBe(REPORT_A.length);
    expect(r.alreadyStored).toBe(false);
    expect(await fs.readFile(r.path)).toEqual(REPORT_A);
    const st = await fs.stat(r.path);
    expect(st.mode & 0o777).toBe(0o400);
    expect(await fs.readdir(root)).toEqual([r.sha256]); // no temporary files left
  });

  it('storing the same report again writes nothing and re-verifies it', async () => {
    const first = await storeReport(REPORT_A, { root });
    const before = await fs.stat(first.path);
    const again = await storeReport(Buffer.from(REPORT_A), { root });
    expect(again).toEqual({ ...first, alreadyStored: true });
    const after = await fs.stat(first.path);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(await fs.readdir(root)).toEqual([first.sha256]);
  });

  it('keeps different reports apart', async () => {
    const a = await storeReport(REPORT_A, { root });
    const b = await storeReport(REPORT_B, { root });
    expect(a.path).not.toBe(b.path);
    expect((await fs.readdir(root)).sort()).toEqual([a.sha256, b.sha256].sort());
  });

  it('never overwrites: a damaged stored copy is refused and left as found', async () => {
    const a = await storeReport(REPORT_A, { root });
    await tamper(a.path, REPORT_B);
    expect(await code(storeReport(REPORT_A, { root }))).toBe('integrity_failure');
    expect(await fs.readFile(a.path)).toEqual(REPORT_B);
  });

  it('concurrent stores of the same report give one intact file', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => storeReport(REPORT_A, { root })));
    expect(new Set(results.map((r) => r.path)).size).toBe(1);
    expect(results.filter((r) => !r.alreadyStored).length).toBeLessThanOrEqual(1);
    expect(await fs.readdir(root)).toEqual([sha256Hex(REPORT_A)]);
    expect(await fs.readFile(results[0].path)).toEqual(REPORT_A);
  });

  it('stores a private copy: changing the caller\'s buffer afterwards changes nothing', async () => {
    const buf = Buffer.from(REPORT_A);
    const pending = storeReport(buf, { root });
    buf.fill(0); // while the store is still in progress
    const r = await pending;
    expect(r.sha256).toBe(sha256Hex(REPORT_A));
    expect(await readStoredReport({ sha256: r.sha256, path: r.path }, { root })).toEqual(REPORT_A);
  });

  it('refuses empty and oversized reports, writing nothing', async () => {
    expect(await code(storeReport(Buffer.alloc(0), { root }))).toBe('invalid_report');
    expect(await code(storeReport(REPORT_A, { root, maxBytes: REPORT_A.length - 1 }))).toBe('invalid_report');
    expect(await fs.readdir(root)).toEqual([]);
  });

  it('refuses an entry at the report\'s name that is a link, leaving it untouched', async () => {
    const outside = path.join(base, 'outside');
    await fs.writeFile(outside, REPORT_A, { mode: 0o400 });
    await fs.symlink(outside, path.join(root, sha256Hex(REPORT_A)));
    expect(await code(storeReport(REPORT_A, { root }))).toBe('insecure_file');
    expect((await fs.lstat(path.join(root, sha256Hex(REPORT_A)))).isSymbolicLink()).toBe(true);
  });

  it('refuses a stored copy that is writable or readable by others', async () => {
    const a = await storeReport(REPORT_A, { root });
    await fs.chmod(a.path, 0o600);
    expect(await code(storeReport(REPORT_A, { root }))).toBe('insecure_file');
    await fs.chmod(a.path, 0o440);
    expect(await code(storeReport(REPORT_A, { root }))).toBe('insecure_file');
  });

  it('writes nothing when the store folder cannot be written', async () => {
    await fs.chmod(root, 0o500);
    await expect(storeReport(REPORT_A, { root })).rejects.toThrow();
    await fs.chmod(root, 0o700);
    expect(await fs.readdir(root)).toEqual([]);
  });
});

describe('interrupted saves', () => {
  const sha = sha256Hex(REPORT_A);

  it('a save that fails after writing, before the report is put in place, leaves nothing and can be retried', async () => {
    const spy = vi.spyOn(fs, 'link').mockRejectedValueOnce(Object.assign(new Error('simulated interruption'), { code: 'EIO' }));
    try {
      await expect(storeReport(REPORT_A, { root })).rejects.toThrow('simulated interruption');
    } finally { spy.mockRestore(); }
    expect(await fs.readdir(root)).toEqual([]); // no permanent file, no temporary file
    const r = await storeReport(REPORT_A, { root });
    expect(r.alreadyStored).toBe(false);
    expect(await readStoredReport({ sha256: sha }, { root })).toEqual(REPORT_A);
  });

  it('a save that fails part-way through writing leaves no permanent file and can be retried', async () => {
    const spy = vi.spyOn(fs, 'chmod').mockRejectedValueOnce(new Error('simulated interruption'));
    try {
      await expect(storeReport(REPORT_A, { root })).rejects.toThrow('simulated interruption');
    } finally { spy.mockRestore(); }
    await expect(fs.lstat(path.join(root, sha))).rejects.toThrow();
    const r = await storeReport(REPORT_A, { root });
    expect(await fs.readFile(r.path)).toEqual(REPORT_A);
  });

  it('a partial temporary file left by a killed process does not block or affect a retry', async () => {
    // What a crash mid-write leaves behind: only a temporary file, never the permanent name.
    const leftover = path.join(root, `.tmp-${sha}-00000000-0000-4000-8000-000000000000`);
    await fs.writeFile(leftover, REPORT_A.subarray(0, 7), { mode: 0o600 });
    await expect(fs.lstat(path.join(root, sha))).rejects.toThrow();
    const r = await storeReport(REPORT_A, { root });
    expect(r.alreadyStored).toBe(false);
    expect(await readStoredReport({ sha256: sha, path: r.path }, { root })).toEqual(REPORT_A);
    expect(await fs.readFile(leftover)).toEqual(REPORT_A.subarray(0, 7)); // left as found
  });
});

describe('store folder checks', () => {
  it('needs an explicit absolute folder', async () => {
    const saved = process.env[REPORT_STORE_ENV];
    delete process.env[REPORT_STORE_ENV];
    try {
      expect(await code(storeReport(REPORT_A))).toBe('not_configured');
      expect(await code(storeReport(REPORT_A, { root: 'relative/store' }))).toBe('not_configured');
      process.env[REPORT_STORE_ENV] = root;
      expect(await reportStoreRoot()).toBe(root);
    } finally {
      if (saved === undefined) delete process.env[REPORT_STORE_ENV]; else process.env[REPORT_STORE_ENV] = saved;
    }
  });

  it('never creates the folder', async () => {
    const missing = path.join(base, 'missing');
    expect(await code(storeReport(REPORT_A, { root: missing }))).toBe('insecure_store');
    await expect(fs.lstat(missing)).rejects.toThrow();
  });

  it('refuses a folder open to other users', async () => {
    await fs.chmod(root, 0o750);
    expect(await code(storeReport(REPORT_A, { root }))).toBe('insecure_store');
    await fs.chmod(root, 0o701);
    expect(await code(storeReport(REPORT_A, { root }))).toBe('insecure_store');
  });

  it('refuses a folder that is a link or not a folder', async () => {
    const link = path.join(base, 'link');
    await fs.symlink(root, link);
    expect(await code(storeReport(REPORT_A, { root: link }))).toBe('insecure_store');
    const file = path.join(base, 'file');
    await fs.writeFile(file, 'x', { mode: 0o600 });
    expect(await code(storeReport(REPORT_A, { root: file }))).toBe('insecure_store');
  });
});

describe('readStoredReport (reprocessing)', () => {
  it('returns the original bytes when they still match their SHA-256', async () => {
    const a = await storeReport(REPORT_A, { root });
    expect(await readStoredReport({ sha256: a.sha256, path: a.path }, { root })).toEqual(REPORT_A);
    expect(await readStoredReport({ sha256: a.sha256 }, { root })).toEqual(REPORT_A);
    // Repeated reads are stable and change nothing.
    expect(await readStoredReport({ sha256: a.sha256 }, { root })).toEqual(REPORT_A);
    expect((await fs.stat(a.path)).mode & 0o777).toBe(0o400);
  });

  it('refuses a report whose bytes changed after storage', async () => {
    const a = await storeReport(REPORT_A, { root });
    await tamper(a.path, Buffer.from(REPORT_A.toString().replace('BUY', 'BUX')));
    expect(await code(readStoredReport({ sha256: a.sha256, path: a.path }, { root }))).toBe('integrity_failure');
  });

  it('refuses a truncated report', async () => {
    const a = await storeReport(REPORT_A, { root });
    await tamper(a.path, REPORT_A.subarray(0, 10));
    expect(await code(readStoredReport({ sha256: a.sha256 }, { root }))).toBe('integrity_failure');
  });

  it('reports a missing report clearly', async () => {
    expect(await code(readStoredReport({ sha256: sha256Hex(REPORT_A) }, { root }))).toBe('not_found');
  });

  it('accepts only a well-formed SHA-256, so no path can be smuggled in', async () => {
    for (const bad of ['', '../etc/passwd', 'ABC', sha256Hex(REPORT_A).toUpperCase(), `${sha256Hex(REPORT_A)}/x`]) {
      expect(await code(readStoredReport({ sha256: bad }, { root }))).toBe('invalid_request');
    }
  });

  it('refuses a recorded path that is not the report\'s stored location', async () => {
    const a = await storeReport(REPORT_A, { root });
    const b = await storeReport(REPORT_B, { root });
    expect(await code(readStoredReport({ sha256: a.sha256, path: b.path }, { root }))).toBe('invalid_request');
    expect(await code(readStoredReport({ sha256: a.sha256, path: '/elsewhere/' + a.sha256 }, { root }))).toBe('invalid_request');
  });

  it('refuses a stored entry swapped for a link', async () => {
    const a = await storeReport(REPORT_A, { root });
    const outside = path.join(base, 'copy');
    await fs.copyFile(a.path, outside);
    await fs.chmod(root, 0o700);
    await fs.chmod(a.path, 0o600);
    await fs.unlink(a.path);
    await fs.symlink(outside, a.path);
    expect(await code(readStoredReport({ sha256: a.sha256 }, { root }))).toBe('insecure_file');
  });
});

describe('latest retrieved report record (automation, Step 3)', () => {
  const rec = (sha256: string, o: Partial<LatestRetrieved> = {}): LatestRetrieved => ({
    kind: 'ibkr-v2', sha256, receivedAtUtc: '2026-12-18T15:32:35Z', retrieval: 're_served', generated: '2026-12-18;10:16:06',
    period: { from: '2025-12-18', to: '2026-12-17' }, attemptId: 'a1', ownerUserId: OWNER, ...o });
  const OWNER = '00000000-0000-0000-0000-0000000000a1';

  it('none recorded yet: null', async () => {
    expect(await readLatestRetrieved('ibkr-v2', { root })).toBeNull();
  });
  it('records a stored report and reads it back; a later retrieval replaces the record, never a report', async () => {
    const a = await storeReport(REPORT_A, { root });
    await writeLatestRetrieved(rec(a.sha256), { root });
    expect(await readLatestRetrieved('ibkr-v2', { root })).toEqual(rec(a.sha256));
    const st = await fs.lstat(path.join(root, 'latest-ibkr-v2.json'));
    expect(st.mode & 0o777).toBe(0o600);
    const b = await storeReport(REPORT_B, { root });
    await writeLatestRetrieved(rec(b.sha256, { retrieval: 'fresh' }), { root });
    expect(await readLatestRetrieved('ibkr-v2', { root })).toMatchObject({ sha256: b.sha256, retrieval: 'fresh' });
    expect((await fs.readdir(root)).sort()).toEqual([a.sha256, b.sha256, 'latest-ibkr-v2.json'].sort()); // no temporary file
    expect(await readStoredReport({ sha256: a.sha256 }, { root })).toEqual(REPORT_A);
  });
  it('refuses to point at a report that is not stored, or an invalid record', async () => {
    expect(await code(writeLatestRetrieved(rec(sha256Hex(REPORT_A)), { root }))).toBe('not_found');
    const a = await storeReport(REPORT_A, { root });
    expect(await code(writeLatestRetrieved(rec(a.sha256, { receivedAtUtc: 'yesterday' }), { root }))).toBe('invalid_request');
    expect(await code(writeLatestRetrieved(rec('../../etc/passwd'), { root }))).toBe('invalid_request');
    expect(await readLatestRetrieved('ibkr-v2', { root })).toBeNull();
  });
  it('the record must name a valid owner: refused when written without one, and when read without one', async () => {
    const a = await storeReport(REPORT_A, { root });
    const { ownerUserId: _omit, ...noOwner } = rec(a.sha256);
    expect(await code(writeLatestRetrieved(noOwner as LatestRetrieved, { root }))).toBe('invalid_request');
    expect(await code(writeLatestRetrieved(rec(a.sha256, { ownerUserId: 'not-a-user-id' }), { root }))).toBe('invalid_request');
    expect(await readLatestRetrieved('ibkr-v2', { root })).toBeNull();
    // A record left without an owner (e.g. written before this rule) is refused, never served.
    await fs.writeFile(path.join(root, 'latest-ibkr-v2.json'), JSON.stringify(noOwner), { mode: 0o600 });
    expect(await code(readLatestRetrieved('ibkr-v2', { root }))).toBe('integrity_failure');
    await writeLatestRetrieved(rec(a.sha256), { root });
    expect((await readLatestRetrieved('ibkr-v2', { root }))!.ownerUserId).toBe(OWNER);
  });
  it('refuses a record open to others, a link, or a damaged record', async () => {
    const a = await storeReport(REPORT_A, { root });
    await writeLatestRetrieved(rec(a.sha256), { root });
    const f = path.join(root, 'latest-ibkr-v2.json');
    await fs.chmod(f, 0o644);
    expect(await code(readLatestRetrieved('ibkr-v2', { root }))).toBe('insecure_file');
    await fs.chmod(f, 0o600);
    await fs.writeFile(f, JSON.stringify({ ...rec(a.sha256), sha256: 'not-a-sha' }));
    expect(await code(readLatestRetrieved('ibkr-v2', { root }))).toBe('integrity_failure');
    await fs.writeFile(f, '{');
    expect(await code(readLatestRetrieved('ibkr-v2', { root }))).toBe('integrity_failure');
    await fs.rm(f);
    await fs.symlink(path.join(root, a.sha256), f);
    expect(await code(readLatestRetrieved('ibkr-v2', { root }))).toBe('insecure_file');
    expect(await code(writeLatestRetrieved(rec(a.sha256), { root }))).toBe('insecure_file');
  });
});
