// IBKR automation daily health check and crash notifier (broker ingestion
// step 4, Step 6; docs/BROKER-INGESTION-DESIGN.md §17). DEV, or PROD with an explicit PROD configuration. Read-only
// towards the database and the report store; writes only its own owner-only
// state file (health-state.json) and log line.
//
// Daily (systemd timer, 21:00 UK, after the day's final attempt):
//   - Flex token expiry: a warning at 30 days (once) and from 7 days daily,
//     from IBKR_FLEX_TOKEN_EXPIRES in the owner-only ibkr-flex-queries.env;
//   - overdue: "no successful reconciliation for three days" (the import
//     page's overdue rule: three business days, weekends and UK/US holidays
//     excluded), once a day while it applies (auto mode only);
//   - Mondays: the weekly heartbeat, healthy or needs attention.
// --crash-notify (systemd OnFailure of the job): records the crash and sends
//   "job stopped unexpectedly", at most once per UK day. Needs no database.
//
// Usage:
//   npx tsx tools/ibkr-automation/health.ts [--dry-notify] [--weekly-now] [--config FILE] [--state-dir DIR] [--flex-env FILE]
//   npx tsx tools/ibkr-automation/health.ts --crash-notify [--dry-notify]
// Test only (with --dry-notify): --today YYYY-MM-DD, --token-expires YYYY-MM-DD.
//
// Exit codes: 0 done; 2 refused; 1 crashed.

/* eslint-disable @typescript-eslint/no-explicit-any -- a command-line tool reading JSON configuration and its own records */
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  EXIT, DEFAULT_CONFIG, REPO, arg, refuse, ownerOnlyDir, ownerOnlyFile, loadConfig, targetEnv, settingsDir, appendLine, takeJobLock, readOwnerJson, writeOwnerJson,
} from './common';

const NOTIFIER = path.join(REPO, 'tools/notify/pushover_notify.py');
const LOCK_WAIT_S = 50 * 60;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type HealthState = { kind: 'ibkr-automation-health-state'; version: 1; notified: Record<string, string[]>; warned30For: string | null; crashes: string[] };

/** Reads only IBKR_FLEX_TOKEN_EXPIRES from the owner-only file (the token itself is never read). */
function tokenExpiry(file: string): string | null {
  if (!existsSync(file)) return null;
  const line = ownerOnlyFile(file, 'The Flex query settings file').split('\n').find((l) => l.startsWith('IBKR_FLEX_TOKEN_EXPIRES='));
  const v = line ? line.slice('IBKR_FLEX_TOKEN_EXPIRES='.length).trim().replace(/^"|"$/g, '') : '';
  return v === '' ? null : v;
}

async function main() {
  const dryNotify = process.argv.includes('--dry-notify');
  const crashMode = process.argv.includes('--crash-notify');
  const todayOverride = arg('today');
  const tokenOverride = arg('token-expires');
  if ((todayOverride !== undefined || tokenOverride !== undefined) && !dryNotify) refuse('--today and --token-expires are for tests and need --dry-notify.');
  for (const v of [todayOverride, tokenOverride]) if (v !== undefined && !DATE_RE.test(v)) refuse('dates must be YYYY-MM-DD.');
  const config = loadConfig(arg('config') ?? DEFAULT_CONFIG);
  const stateDir = arg('state-dir') ?? config.stateDir;
  ownerOnlyDir(stateDir, 'The state folder');
  takeJobLock(stateDir, LOCK_WAIT_S); // never at the same time as an attempt (shared state folder)
  const stateFile = path.join(stateDir, 'health-state.json');
  const logFile = path.join(stateDir, 'health-log.jsonl');

  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://placeholder.invalid';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'placeholder';
  process.env.SUPABASE_URL = 'http://placeholder.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'placeholder';
  const S = await import('../../src/lib/ingest/automationSchedule');
  const now = new Date();
  const today = todayOverride ?? S.ukDate(now);

  const raw = readOwnerJson(stateFile);
  if (raw && raw.kind !== 'ibkr-automation-health-state') refuse(`${stateFile} is not a health state record.`);
  const state: HealthState = raw
    ? { ...raw, notified: raw.notified ?? {}, warned30For: raw.warned30For ?? null, crashes: Array.isArray(raw.crashes) ? raw.crashes : [] }
    : { kind: 'ibkr-automation-health-state', version: 1, notified: {}, warned30For: null, crashes: [] };
  const save = () => writeOwnerJson(stateFile, state);
  const results: string[] = [];

  function send(event: string, extra: string[], timing: 'prompt' | 'final' = 'prompt'): string {
    const d = S.notifyDecision(state.notified, event, timing, { day: today, finalAttempt: true, dailySuccess: false });
    if (!d.send) return `${event}: not sent (${d.reason})`;
    const r = spawnSync('python3', ['-I', NOTIFIER, event, ...extra, '--env', config.environment, '--json', ...(dryNotify ? ['--dry-run'] : [])], { encoding: 'utf8', timeout: 120_000 });
    const last = (r.stdout ?? '').trim().split('\n').pop() ?? '';
    let ok = false;
    try { ok = JSON.parse(last)?.ok === true; } catch { ok = false; }
    if (ok && !dryNotify) { state.notified = S.recordNotified(state.notified, today, event); save(); }
    return ok ? `${event}: ${dryNotify ? 'dry run (not sent)' : 'sent'}` : `${event}: FAILED to send (exit ${r.status})`;
  }

  // ---- crash notifier: no database needed
  if (crashMode) {
    state.crashes = [...state.crashes, now.toISOString()].filter((t) => Date.parse(t) > now.getTime() - 30 * 86_400_000).slice(-50);
    save();
    const r = send('job_crashed', []);
    appendLine(logFile, JSON.stringify({ atUtc: now.toISOString(), mode: 'crash', result: r }), 'the health log');
    console.log(`IBKR automation crash recorded. ${r}`);
    process.exit(EXIT.passed);
  }

  // ---- daily health
  const env = targetEnv(config);
  if (!env.store) refuse(`HOLDINGSHUB_REPORT_STORE is not set in ${env.envFile}.`);
  const { createClient } = await import('@supabase/supabase-js');
  const { readOnlyClient } = await import('../../src/lib/ingest/ibkrImport');
  const { readAutomationStatus } = await import('../../src/lib/ingest/reportStore');
  const { lastBindingReconciliation } = await import('../../src/lib/ingest/ibkrAutomationControl');
  const { readPauseState } = await import('../../src/lib/ingest/automationDecisions');
  const { unboundAutomatedRuns } = await import('../../src/lib/ingest/automationRuns');
  const { reconciliationOverdue } = await import('../../src/lib/ingest/automationCalendar');
  const { IBKR_RECONCILIATION_START } = await import('../../src/lib/ingest/adapters/ibkrReconcilingItems');
  const ro: any = readOnlyClient(createClient(env.url, env.key, { auth: { persistSession: false } }) as any);
  const owner = config.ownerUserId;

  let status: any = null;
  try { status = await readAutomationStatus({ root: env.store }); } catch { status = null; }
  if (status && status.ownerUserId !== owner) status = null;
  const autoMode = status?.mode === 'auto';
  const last = await lastBindingReconciliation(ro, owner);
  const lastReconciled = last?.reconciliationDate ?? null;
  const asOf = todayOverride ? new Date(`${todayOverride}T20:00:00Z`) : now;
  const overdue = autoMode ? reconciliationOverdue(lastReconciled, asOf).overdue : false;
  const paused = (await readPauseState(ro, owner, 'IBKR')).paused !== null;
  const ids = config.portfolios.map((p) => p.id);
  const { data: held, error: heldErr } = await ro.from('import_runs').select('id').eq('user_id', owner).eq('status', 'held').overlaps('portfolio_ids', ids);
  if (heldErr) throw new Error('Held runs could not be read.');
  const unbound = (await unboundAutomatedRuns(ro, owner, 'IBKR')).length;
  const jobState = readOwnerJson(path.join(stateDir, 'auto-state.json'));
  const holdPending = !!jobState?.hold;
  const expires = tokenOverride ?? tokenExpiry(arg('flex-env') ?? path.join(settingsDir(), 'ibkr-flex-queries.env'));
  const token = S.tokenStatus(expires, today, state.warned30For);
  const recentCrash = state.crashes.some((t) => Date.parse(t) > asOf.getTime() - 7 * 86_400_000);

  // Token expiry warnings: 30 days (once per expiry date), then daily from 7 days and after expiry.
  if (token.warn) {
    const r = send('token_expiring', ['--broker', 'IBKR', '--days', String(Math.max(0, token.days ?? 0))]);
    results.push(r);
    if (token.band === '30' && r.endsWith(': sent')) { state.warned30For = expires; save(); }
  }
  // Overdue reconciliation (auto mode only).
  if (overdue) results.push(send('no_success_3_days', ['--broker', 'IBKR']));
  // Weekly heartbeat (Mondays).
  const weekly = S.ukWeekday(todayOverride ? new Date(`${todayOverride}T12:00:00Z`) : now) === 1 || process.argv.includes('--weekly-now');
  const verdict = S.weeklyHealth({ lastReconciled, overdue, paused, heldRuns: (held ?? []).length, unboundRuns: unbound, holdPending, token, recentCrash, autoMode });
  if (weekly) {
    const date = lastReconciled ?? IBKR_RECONCILIATION_START.date;
    results.push(send(verdict.healthy ? 'weekly_health_ok' : 'weekly_health_attention', ['--broker', 'IBKR', '--date', date]));
  }

  const line = { atUtc: now.toISOString(), today, mode: 'daily', autoMode, lastReconciled, overdue, paused, heldRuns: (held ?? []).length, unboundRuns: unbound, holdPending,
    token: { status: token.status, days: token.days }, recentCrash, weekly, healthy: verdict.healthy, reasons: verdict.reasons, results, dryNotify };
  appendLine(logFile, JSON.stringify(line), 'the health log');
  console.log([
    `=== IBKR automation health check (${today}) ===`,
    `Mode: ${autoMode ? 'auto' : (status?.mode ?? 'no status record')}; last successful reconciliation: ${lastReconciled ?? 'none yet'}; overdue: ${overdue ? 'YES' : 'no'}`,
    `Paused: ${paused ? 'yes' : 'no'}; held imports: ${(held ?? []).length}; awaiting reconciliation: ${unbound}; hold for review: ${holdPending ? 'yes' : 'no'}`,
    `Token: ${token.status}${token.days !== null ? ` (${token.days} day(s))` : ''}; crash in the last 7 days: ${recentCrash ? 'yes' : 'no'}`,
    `Health: ${verdict.healthy ? 'healthy' : `needs attention — ${verdict.reasons.join('; ')}`}`,
    `Notifications: ${results.length ? results.join('; ') : 'none due'}`,
  ].join('\n'));
  process.exit(EXIT.passed);
}

main().catch((e) => { console.error(`HEALTH CHECK CRASHED: ${String((e as Error)?.message ?? e)}`); process.exit(1); });
