// IBKR automation environment safeguard (production preparation, 2026-12-23):
// DEV reads the repository's .env.local and must reach the local DEV stack;
// PROD reads a named env file and must reach exactly the expected host.
// Pure functions; no files, no network.

import { describe, it, expect } from 'vitest';
import { configDir, envFileFor, resolveTarget, parseEnvText, type EnvironmentSettings } from '../../tools/ibkr-automation/environment';

const REPO = '/opt/holdingshub';
const DEV: EnvironmentSettings = { environment: 'DEV', envFile: null, expectedDbHost: null };
const PROD: EnvironmentSettings = { environment: 'PROD', envFile: '/home/owner/.config/holdingshub-prod/automation.env', expectedDbHost: 'abcdefgh.supabase.co' };
const text = (url: string, store = '/srv/holdingshub-report-store') => `SUPABASE_URL=${url}\nSUPABASE_SERVICE_ROLE_KEY="k"\nHOLDINGSHUB_REPORT_STORE=${store}\n`;
const msg = (r: { ok: boolean; message?: string }) => (r.ok ? 'ok' : r.message);

describe('settings folder', () => {
  it('defaults to ~/.config/holdingshub-dev; HOLDINGSHUB_CONFIG_DIR replaces it only when absolute', () => {
    expect(configDir({}, '/home/owner')).toEqual({ ok: true, dir: '/home/owner/.config/holdingshub-dev' });
    expect(configDir({ HOLDINGSHUB_CONFIG_DIR: '' }, '/home/owner')).toEqual({ ok: true, dir: '/home/owner/.config/holdingshub-dev' });
    expect(configDir({ HOLDINGSHUB_CONFIG_DIR: '/home/owner/.config/holdingshub-prod/' }, '/x')).toEqual({ ok: true, dir: '/home/owner/.config/holdingshub-prod' });
    expect(configDir({ HOLDINGSHUB_CONFIG_DIR: 'relative/dir' }, '/x').ok).toBe(false);
  });
});

describe('DEV (unchanged behaviour)', () => {
  it('reads the repository .env.local and accepts only the local DEV stack', () => {
    expect(envFileFor(DEV, REPO)).toEqual({ ok: true, file: '/opt/holdingshub/.env.local' });
    for (const host of ['http://127.0.0.1:54321', 'http://localhost:54321', 'http://172.16.20.223:54321']) {
      const r = resolveTarget(DEV, '/opt/holdingshub/.env.local', text(host, ''));
      expect(r).toMatchObject({ ok: true, target: { environment: 'DEV', key: 'k', store: '' } });
    }
    expect(msg(resolveTarget(DEV, 'f', text('https://abcdefgh.supabase.co')))).toMatch(/not the local DEV stack/);
  });
  it('refuses production settings in a DEV configuration (no half-configured state)', () => {
    expect(envFileFor({ ...DEV, envFile: '/x/prod.env' }, REPO).ok).toBe(false);
    expect(envFileFor({ ...DEV, expectedDbHost: 'abcdefgh.supabase.co' }, REPO).ok).toBe(false);
  });
});

describe('PROD (explicit env file and exact database host)', () => {
  it('accepts exactly the expected https host with a report store', () => {
    expect(envFileFor(PROD, REPO)).toEqual({ ok: true, file: PROD.envFile });
    const r = resolveTarget(PROD, PROD.envFile!, text('https://abcdefgh.supabase.co'));
    expect(r).toMatchObject({ ok: true, target: { environment: 'PROD', dbHost: 'abcdefgh.supabase.co', store: '/srv/holdingshub-report-store' } });
  });
  it('refuses a missing, relative or DEV env file, and a missing or DEV expected host', () => {
    expect(msg(envFileFor({ ...PROD, envFile: null }, REPO))).toMatch(/needs envFile/);
    expect(msg(envFileFor({ ...PROD, envFile: 'automation.env' }, REPO))).toMatch(/needs envFile/);
    expect(msg(envFileFor({ ...PROD, envFile: '/opt/holdingshub/.env.local' }, REPO))).toMatch(/must not use/);
    expect(msg(envFileFor({ ...PROD, expectedDbHost: null }, REPO))).toMatch(/needs expectedDbHost/);
    for (const h of ['localhost', '127.0.0.1', '172.16.20.223']) expect(msg(envFileFor({ ...PROD, expectedDbHost: h }, REPO))).toMatch(/DEV host/);
  });
  it('refuses any other database: another host, a similar host, http, a DEV host, a missing key or store', () => {
    expect(msg(resolveTarget(PROD, 'f', text('https://zzzzzzzz.supabase.co')))).toMatch(/not the configured expectedDbHost/);
    expect(msg(resolveTarget(PROD, 'f', text('https://abcdefgh.supabase.co.evil.example')))).toMatch(/not the configured expectedDbHost/);
    expect(msg(resolveTarget(PROD, 'f', text('http://abcdefgh.supabase.co')))).toMatch(/not https/);
    expect(msg(resolveTarget(PROD, 'f', text('https://172.16.20.223:54321')))).toMatch(/DEV host/);
    expect(msg(resolveTarget(PROD, 'f', 'SUPABASE_URL=https://abcdefgh.supabase.co\n'))).toMatch(/no SUPABASE_URL/);
    expect(msg(resolveTarget(PROD, 'f', text('https://abcdefgh.supabase.co', '')))).toMatch(/HOLDINGSHUB_REPORT_STORE/);
    expect(msg(resolveTarget(PROD, 'f', text('not a url')))).toMatch(/not a URL/);
  });
  it('never puts a value into a refusal message', () => {
    const r = resolveTarget(PROD, 'f', 'SUPABASE_URL=https://zzzzzzzz.supabase.co\nSUPABASE_SERVICE_ROLE_KEY=secret-value\nHOLDINGSHUB_REPORT_STORE=/s\n');
    expect(msg(r)).not.toMatch(/secret-value|zzzzzzzz/);
  });
  it('reads env files as before (quotes stripped, comments and blanks ignored)', () => {
    expect(parseEnvText('# c\n\nA="1"\nB=\'2\'\n C = 3 \n')).toEqual({ A: '1', B: '2', C: '3' });
  });
});
