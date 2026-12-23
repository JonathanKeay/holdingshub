// Where the IBKR automation tools may write: the environment safeguard
// (production preparation, 2026-12-23; docs/BROKER-INGESTION-DESIGN.md §17).
// Pure: no filesystem, network or process access, so it is unit-tested.
//
//   DEV  (default): the repository's .env.local, whose database must be the
//        local DEV stack (unchanged from Steps 3-6).
//   PROD: an explicitly named, owner-only environment file, whose database
//        URL must be https and whose host must equal the configured
//        expectedDbHost exactly; a DEV host is never accepted.
// Anything incomplete or inconsistent is refused; nothing falls back.

export type AutomationEnvironment = 'DEV' | 'PROD';
export const DEV_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '172.16.20.223']);
export const DEFAULT_CONFIG_DIR_NAME = '.config/holdingshub-dev';

/** The owner-only settings folder: HOLDINGSHUB_CONFIG_DIR (absolute; production sets it), else ~/.config/holdingshub-dev. */
export function configDir(env: Record<string, string | undefined>, home: string): { ok: true; dir: string } | { ok: false; message: string } {
  const v = env.HOLDINGSHUB_CONFIG_DIR;
  if (v === undefined || v === '') return { ok: true, dir: `${home.replace(/\/+$/, '')}/${DEFAULT_CONFIG_DIR_NAME}` };
  if (!v.startsWith('/')) return { ok: false, message: 'HOLDINGSHUB_CONFIG_DIR must be an absolute path.' };
  return { ok: true, dir: v.replace(/\/+$/, '') || '/' };
}

/** KEY=value lines (optional quotes), as the tools have always read .env.local. */
export function parseEnvText(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

export type EnvironmentSettings = { environment: AutomationEnvironment; envFile: string | null; expectedDbHost: string | null };
export type Target = { environment: AutomationEnvironment; envFile: string; url: string; key: string; store: string; dbHost: string };

/** Which environment file to read, before reading it. */
export function envFileFor(s: EnvironmentSettings, repo: string): { ok: true; file: string } | { ok: false; message: string } {
  const devFile = `${repo.replace(/\/+$/, '')}/.env.local`;
  if (s.environment === 'DEV') {
    if (s.envFile !== null || s.expectedDbHost !== null) return { ok: false, message: 'envFile and expectedDbHost are production settings; a DEV configuration uses the repository\'s .env.local.' };
    return { ok: true, file: devFile };
  }
  if (!s.envFile || !s.envFile.startsWith('/')) return { ok: false, message: 'a PROD configuration needs envFile: the absolute path of an owner-only environment file.' };
  if (s.envFile === devFile) return { ok: false, message: 'a PROD configuration must not use the repository\'s .env.local.' };
  if (!s.expectedDbHost) return { ok: false, message: 'a PROD configuration needs expectedDbHost: the exact host name of the production database.' };
  if (DEV_HOSTS.has(s.expectedDbHost)) return { ok: false, message: 'expectedDbHost names a DEV host; a PROD configuration never targets DEV.' };
  return { ok: true, file: s.envFile };
}

/** The database and report store the tools will use, from the environment file's text. */
export function resolveTarget(s: EnvironmentSettings, file: string, text: string): { ok: true; target: Target } | { ok: false; message: string } {
  const env = parseEnvText(text);
  const url = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const store = env.HOLDINGSHUB_REPORT_STORE ?? '';
  if (!url || !key) return { ok: false, message: `${file} has no SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.` };
  let u: URL;
  try { u = new URL(url); } catch { return { ok: false, message: `the database URL in ${file} is not a URL.` }; }
  if (s.environment === 'DEV') {
    if (!DEV_HOSTS.has(u.hostname)) return { ok: false, message: `the database in ${file} is not the local DEV stack.` };
  } else {
    if (u.protocol !== 'https:') return { ok: false, message: `the production database URL in ${file} is not https.` };
    if (DEV_HOSTS.has(u.hostname)) return { ok: false, message: `the database in ${file} is a DEV host; a PROD configuration never targets DEV.` };
    if (u.hostname !== s.expectedDbHost) return { ok: false, message: `the database host in ${file} is not the configured expectedDbHost.` };
    if (!store.startsWith('/')) return { ok: false, message: `${file} needs HOLDINGSHUB_REPORT_STORE (an absolute owner-only folder).` };
  }
  return { ok: true, target: { environment: s.environment, envFile: file, url, key, store, dbHost: u.hostname } };
}
