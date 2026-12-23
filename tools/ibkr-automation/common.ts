// Shared helpers of the IBKR automation command-line tools (observe.ts,
// run.ts). Moved unchanged from observe.ts (Step 5), plus the job lock and
// the job state file. DEV by default; production only with an explicit PROD
// configuration (environment.ts: named owner-only env file and exact database host).

/* eslint-disable @typescript-eslint/no-explicit-any -- a command-line tool reading JSON configuration, fetcher results and its own records */
import { readFileSync, lstatSync, openSync, writeSync, closeSync, fsyncSync, chmodSync, renameSync, constants as fsc, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDir, envFileFor, resolveTarget, type AutomationEnvironment, type Target } from './environment';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, '../..');
export const FETCHER = path.join(REPO, 'tools/broker-retrieval/ibkr_flex_fetch.py');
const CONF = configDir(process.env, os.homedir());
/** The owner-only settings folder (HOLDINGSHUB_CONFIG_DIR, else ~/.config/holdingshub-dev); refused when relative. */
export function settingsDir(): string { if (CONF.ok === false) refuse(CONF.message); return CONF.dir; }
export const DEFAULT_CONFIG = CONF.ok ? path.join(CONF.dir, 'ibkr-automation.json') : '';
export const FETCH_TIMEOUT_MS = 15 * 60 * 1000;

export const EXIT = { passed: 0, refused: 2, pause: 3, stop: 4 } as const;

export function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
export function refuse(msg: string): never { console.error(`REFUSED: ${msg}`); process.exit(EXIT.refused); }

/** A real folder (not a link) owned by us and closed to everyone else. */
export function ownerOnlyDir(dir: string, what: string): void {
  if (!path.isAbsolute(dir)) refuse(`${what} must be an absolute path.`);
  let st;
  try { st = lstatSync(dir); } catch { refuse(`${what} ${dir} does not exist (create it with permissions 700).`); }
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0) {
    refuse(`${what} ${dir} must be a real folder owned by you with permissions 700.`);
  }
}
export function ownerOnlyFile(file: string, what: string): string {
  let st;
  try { st = lstatSync(file); } catch { refuse(`${what} ${file} does not exist.`); }
  if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0) {
    refuse(`${what} ${file} must be a plain file owned by you with permissions 600.`);
  }
  return readFileSync(file, 'utf8');
}

export type Config = { ownerUserId: string; portfolios: { id: string; importName: string }[]; stateDir: string;
  /** Step 5: auto mode is allowed only when the owner sets this to true (and the job is run with --auto). */
  autoConfirm: boolean;
  /** Step 5: send a daily success message (supervision period only). */
  dailySuccess: boolean;
  /** Step 6: hold new transactions for the owner's review until the first genuine automatic insertion has been watched. */
  holdNewRows: boolean;
  /** Production preparation: DEV (default) or PROD, with PROD's named env file and exact database host (environment.ts). */
  environment: AutomationEnvironment; envFile: string | null; expectedDbHost: string | null;
  /** Folder the fetcher saves reports in before they are stored (default: the fetcher's own); absolute, owner-only. */
  fetchDir: string | null };
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function loadConfig(file: string): Config {
  if (!file) settingsDir(); // refuses: HOLDINGSHUB_CONFIG_DIR is not absolute
  let c: any;
  try { c = JSON.parse(ownerOnlyFile(file, 'The configuration file')); } catch (e) { refuse(`the configuration file is not valid JSON (${(e as Error).message}).`); }
  if (!c || typeof c !== 'object' || !UUID_RE.test(String(c.ownerUserId ?? ''))) refuse('the configuration needs ownerUserId (a user id).');
  if (!Array.isArray(c.portfolios) || c.portfolios.length === 0
    || !c.portfolios.every((p: any) => p && UUID_RE.test(String(p.id ?? '')) && typeof p.importName === 'string' && p.importName.trim())) {
    refuse('the configuration needs portfolios: [{ id, importName }, ...].');
  }
  if (typeof c.stateDir !== 'string') refuse('the configuration needs stateDir (an absolute owner-only folder).');
  if (c.autoConfirm !== undefined && typeof c.autoConfirm !== 'boolean') refuse('autoConfirm must be true or false.');
  if (c.dailySuccess !== undefined && typeof c.dailySuccess !== 'boolean') refuse('dailySuccess must be true or false.');
  if (c.holdNewRows !== undefined && typeof c.holdNewRows !== 'boolean') refuse('holdNewRows must be true or false.');
  if (c.environment !== undefined && c.environment !== 'DEV' && c.environment !== 'PROD') refuse('environment must be "DEV" or "PROD".');
  for (const k of ['envFile', 'expectedDbHost', 'fetchDir']) {
    if (c[k] !== undefined && (typeof c[k] !== 'string' || c[k] === '')) refuse(`${k} must be a non-empty string.`);
  }
  if (c.fetchDir !== undefined && !path.isAbsolute(c.fetchDir)) refuse('fetchDir must be an absolute path.');
  return { ownerUserId: c.ownerUserId, portfolios: c.portfolios.map((p: any) => ({ id: p.id, importName: p.importName })), stateDir: c.stateDir,
    autoConfirm: c.autoConfirm === true, dailySuccess: c.dailySuccess === true, holdNewRows: c.holdNewRows === true,
    environment: c.environment ?? 'DEV', envFile: c.envFile ?? null, expectedDbHost: c.expectedDbHost ?? null, fetchDir: c.fetchDir ?? null };
}

/**
 * The database and report store for this configuration (environment.ts):
 * DEV reads the repository's .env.local and must reach the local DEV stack;
 * PROD reads its named owner-only env file and must reach exactly the
 * configured production host. Refuses anything else. Values are never printed.
 */
export function targetEnv(config: Config): Target {
  const f = envFileFor(config, REPO);
  if (f.ok === false) refuse(f.message);
  let text: string;
  if (config.environment === 'PROD') text = ownerOnlyFile(f.file, 'The production environment file');
  else {
    try { text = readFileSync(f.file, 'utf8'); } catch { refuse(`${f.file} cannot be read.`); }
  }
  const t = resolveTarget(config, f.file, text);
  if (t.ok === false) refuse(t.message);
  return t.target;
}

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Exclusive create, fsync, then read-only. Never overwrites. */
export function writeOnce(file: string, text: string): void {
  const fd = openSync(file, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  chmodSync(file, 0o400);
}
export function appendLine(file: string, line: string, what = 'the observe log'): void {
  if (existsSync(file)) {
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0) refuse(`${what} ${file} must be a plain owner-only file.`);
  }
  const fd = openSync(file, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_APPEND | fsc.O_NOFOLLOW, 0o600);
  try { writeSync(fd, line + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
}

export type FetchResult =
  | { ok: true; path: string; sha256: string; requested_utc: string; received_utc: string }
  | { ok: false; kind: string; code: string; message: string };

/** The accepted fetcher, one role. Its last stdout line is a JSON result (no secrets, no report content). */
export function fetchRole(role: 'v2' | 'control', fetchDir: string | null = null): FetchResult {
  const outDir = fetchDir ? ['--out-dir', path.join(fetchDir, role)] : [];
  const r = spawnSync('python3', ['-I', FETCHER, '--role', role, ...outDir, '--json'], { encoding: 'utf8', timeout: FETCH_TIMEOUT_MS });
  const last = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  try {
    const j = JSON.parse(last);
    if (j && typeof j === 'object' && typeof j.ok === 'boolean') return j;
  } catch { /* fall through */ }
  return { ok: false, kind: r.status === 75 ? 'temporary' : 'permanent', code: r.error ? 'fetch_not_run' : 'fetch_no_result',
    message: r.error ? String(r.error.message) : `The fetcher gave no result (exit ${r.status}).` };
}

export function previousObserve(logFile: string): any | null {
  if (!existsSync(logFile)) return null;
  const lines = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const j = JSON.parse(lines[i]);
      if (j && j.residuals && Object.keys(j.residuals).length > 0) {
        return { attemptId: j.attemptId, finishedAtUtc: j.finishedAtUtc, reconciliationDate: j.reconciliationDate ?? null, residuals: j.residuals };
      }
    } catch { /* a damaged line is skipped */ }
  }
  return null;
}

export const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

// ---------------------------------------------------------------- Step 5: job lock and state

/**
 * Takes the job's single-instance lock: an exclusive kernel lock (flock) on
 * `<stateDir>/job.lock`, held by this process until it exits (also when it
 * crashes: the kernel releases it). Refuses if another attempt holds it.
 */
export function takeJobLock(stateDir: string, waitSeconds = 0): void {
  const file = path.join(stateDir, 'job.lock');
  if (existsSync(file)) {
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0) refuse(`the job lock ${file} must be a plain owner-only file.`);
  }
  const fd = openSync(file, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_APPEND | fsc.O_NOFOLLOW, 0o600);
  // flock(1) locks the open file description it inherits as fd 3; the lock stays with this process's fd.
  const r = spawnSync('flock', [...(waitSeconds > 0 ? ['-w', String(waitSeconds)] : ['-n']), '-E', '73', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
  if (r.error) refuse(`the job lock could not be taken (${r.error.message}).`);
  if (r.status === 73) { console.error('REFUSED: another automation attempt is running (job lock held).'); process.exit(EXIT_LOCKED); }
  if (r.status !== 0) refuse(`the job lock could not be taken (flock exit ${r.status}).`);
  heldLockFd = fd; // never closed: released when the process ends
}
export const EXIT_LOCKED = 5;
let heldLockFd: number | null = null;
export function jobLockHeld(): boolean { return heldLockFd !== null; }

/** Reads an owner-only JSON file (null when absent). */
export function readOwnerJson(file: string): any | null {
  if (!existsSync(file)) return null;
  try { return JSON.parse(ownerOnlyFile(file, 'The job state file')); } catch (e) { refuse(`the job state file ${file} is not valid JSON (${(e as Error).message}).`); }
}

/** Replaces an owner-only JSON file atomically (temporary file, fsync, rename). */
export function writeOwnerJson(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = openSync(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
  try { writeSync(fd, JSON.stringify(value, null, 1) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
  const dfd = openSync(path.dirname(file), fsc.O_RDONLY);
  try { fsyncSync(dfd); } finally { closeSync(dfd); }
}
