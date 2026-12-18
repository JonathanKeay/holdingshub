// Thin broker import route — batch 2c. Authentication, request routing and
// report storage only; the library is mocked (its behaviour is tested in
// ibkr-import.spec.ts).

import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  session: { user: { id: '00000000-0000-0000-0000-0000000000a1' } } as any,
  calls: [] as { fn: string; args: any }[],
  stored: [] as Uint8Array[],
  latest: null as any,
  latestError: null as any,
  verifiedUser: undefined as any,
  verifyCalls: 0,
  status: null as any,
}));
vi.mock('@/lib/supabase-server', () => ({
  getSupabaseServerClient: async () => ({ auth: {
    getSession: async () => ({ data: { session: h.session } }),
    // The auth server's verdict on the session token (defaults to the session's own user).
    getUser: async () => { h.verifyCalls += 1; const u = h.verifiedUser === undefined ? h.session?.user ?? null : h.verifiedUser;
      return u ? { data: { user: u }, error: null } : { data: { user: null }, error: { message: 'invalid JWT' } }; },
  } }),
}));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ marker: 'service' }) }));
vi.mock('@/lib/ingest/reportStore', async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, storeReport: async (b: Uint8Array) => { h.stored.push(b); return { sha256: 'b'.repeat(64), path: '/x', bytes: b.length, alreadyStored: false }; },
    readLatestRetrieved: async () => { h.calls.push({ fn: 'readLatest', args: null }); if (h.latestError) throw h.latestError; return h.latest; },
    readAutomationStatus: async () => h.status,
    readStoredReport: async (ref: { sha256: string }) => { h.calls.push({ fn: 'readStored', args: ref }); return Buffer.from('retrieved report bytes'); } };
});
vi.mock('@/lib/ingest/ibkrImport', () => ({
  previewIbkrImport: async (args: any) => { h.calls.push({ fn: 'preview', args }); return { status: 'ready' }; },
  confirmIbkrImport: async (args: any) => { h.calls.push({ fn: 'confirm', args }); return { status: 'complete' }; },
  acknowledgeIbkrReviewItems: async (args: any) => { h.calls.push({ fn: 'ack', args }); return { status: 'recorded' }; },
  createIbkrAssets: async (args: any) => { h.calls.push({ fn: 'assets', args }); return { status: 'created' }; },
}));

import { POST } from '@/app/api/import-broker/route';

process.env.SUPABASE_URL = 'http://placeholder.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'placeholder';

const req = (qs: string, body: FormData | object) => new Request(`http://localhost/api/import-broker?${qs}`, {
  method: 'POST', body: body instanceof FormData ? body : JSON.stringify(body),
  headers: body instanceof FormData ? undefined : { 'content-type': 'application/json' },
}) as any;

beforeEach(() => { h.calls = []; h.stored = []; h.latest = null; h.latestError = null; h.verifiedUser = undefined; h.verifyCalls = 0; h.status = null; h.session = { user: { id: '00000000-0000-0000-0000-0000000000a1' } }; });

describe('/api/import-broker', () => {
  it('requires a session', async () => {
    h.session = null;
    const r = await POST(req('broker=IBKR&stage=confirm', {}));
    expect(r.status).toBe(401);
    expect(h.calls).toHaveLength(0);
  });
  it('accepts only IBKR and known stages', async () => {
    expect((await POST(req('broker=T212&stage=preview', {}))).status).toBe(400);
    expect((await POST(req('broker=IBKR&stage=other', {}))).status).toBe(400);
    expect(h.calls).toHaveLength(0);
  });
  it('preview stores the original upload first, then previews it with the session user and the current time; a period sent is ignored', async () => {
    const fd = new FormData();
    fd.append('file', new Blob([Buffer.from('a,b\n')]), 'flex.csv');
    fd.append('from', '2026-01-01'); fd.append('to', '2026-03-31');
    const r = await POST(req('broker=IBKR&stage=preview', fd));
    expect(r.status).toBe(200);
    expect(Buffer.from(h.stored[0]).toString()).toBe('a,b\n');
    expect(h.calls[0].fn).toBe('preview');
    expect(h.calls[0].args).toMatchObject({ userId: '00000000-0000-0000-0000-0000000000a1',
      report: { sha256: 'b'.repeat(64), filename: 'flex.csv' } });
    // The period comes from the report itself (HoldingsHub Export v2 header); day boundaries from the current instant.
    expect(h.calls[0].args.statedPeriod).toBeUndefined();
    expect(h.calls[0].args.today).toBeUndefined();
    expect(h.calls[0].args.now).toBeInstanceOf(Date);
    expect(Math.abs(h.calls[0].args.now.getTime() - Date.now())).toBeLessThan(60_000);
  });
  it('confirm, acknowledge and create_assets pass only the stored report reference, never rows', async () => {
    const body = { sha256: 'c'.repeat(64), from: '2026-01-01', to: '2026-03-31', fingerprint: 'fp', runId: 'r', rows: [{ evil: true }],
      items: [{ portfolioId: 'p', key: 'k' }], note: 'n', confirmedTickers: ['X'] };
    for (const [stage, fn] of [['confirm', 'confirm'], ['acknowledge', 'ack'], ['create_assets', 'assets']]) {
      await POST(req(`broker=IBKR&stage=${stage}`, body));
      const c = h.calls.at(-1)!;
      expect(c.fn).toBe(fn);
      expect(c.args.reportSha256).toBe('c'.repeat(64));
      expect(c.args.rows).toBeUndefined();
      expect(c.args.statedPeriod).toBeUndefined();
      expect(c.args.now).toBeInstanceOf(Date);
    }
  });
  it('passes the user\'s explicit coverage confirmations with every stage; only a literal true relies on stated coverage', async () => {
    const fd = new FormData();
    fd.append('file', new Blob([Buffer.from('a,b\n')]), 'flex.csv');
    fd.append('from', '2026-01-01'); fd.append('to', '2026-03-31');
    fd.append('noActivity', 'p2'); fd.append('acceptStatedCoverage', 'true');
    await POST(req('broker=IBKR&stage=preview', fd));
    expect(h.calls[0].args.confirmations).toEqual({ noActivity: ['p2'], acceptStatedCoverage: true });
    await POST(req('broker=IBKR&stage=confirm', { sha256: 'c'.repeat(64), noActivity: ['p2', 7], acceptStatedCoverage: true }));
    expect(h.calls[1].args.confirmations).toEqual({ noActivity: ['p2'], acceptStatedCoverage: true });
    await POST(req('broker=IBKR&stage=confirm', { sha256: 'c'.repeat(64), acceptStatedCoverage: 'yes' }));
    expect(h.calls[2].args.confirmations).toEqual({ noActivity: [], acceptStatedCoverage: false });
  });
});

describe('/api/import-broker preview_latest (Preview latest retrieved report, Step 3; owner only)', () => {
  const OWNER = '00000000-0000-0000-0000-0000000000a1';
  const OTHER = '00000000-0000-0000-0000-0000000000a2';
  const LATEST = { kind: 'ibkr-v2', sha256: 'd'.repeat(64), receivedAtUtc: '2026-12-18T15:32:35Z', retrieval: 're_served',
    generated: '2026-12-18;10:16:06', period: { from: '2025-12-18', to: '2026-12-17' }, attemptId: 'a1', ownerUserId: OWNER };
  const NONE = { code: 'no_retrieved_report', message: 'No automatically retrieved report is available.' };
  /** The exact reply text: unauthorised users must not be able to tell any case apart. */
  const reply = async (r: Response) => ({ status: r.status, text: await r.text() });

  it('Step 4: the automation\'s projection is included only for exactly this report and only for its owner', async () => {
    h.latest = LATEST;
    const st = (over: any) => ({ ownerUserId: OWNER, reports: { v2Sha256: LATEST.sha256, controlSha256: 'e'.repeat(64), receivedAtUtc: LATEST.receivedAtUtc },
      lastAttempt: { projectionPassed: true, reconciliationDate: '2026-12-17', finishedAtUtc: '2026-12-18T15:33:00Z' }, ...over });
    h.status = st({});
    let body = await (await POST(req('broker=IBKR&stage=preview_latest', {}))).json();
    expect(body.retrieved.projection).toEqual({ passed: true, reconciliationDate: '2026-12-17', atUtc: '2026-12-18T15:33:00Z' });
    h.status = st({ reports: { v2Sha256: 'f'.repeat(64), controlSha256: 'e'.repeat(64), receivedAtUtc: LATEST.receivedAtUtc } });
    body = await (await POST(req('broker=IBKR&stage=preview_latest', {}))).json();
    expect(body.retrieved.projection).toBeNull();
    h.status = st({ ownerUserId: OTHER });
    body = await (await POST(req('broker=IBKR&stage=preview_latest', {}))).json();
    expect(body.retrieved.projection).toBeNull();
  });
  it('unauthenticated: 401 before the record is even read', async () => {
    h.session = null;
    h.latest = LATEST;
    const r = await POST(req('broker=IBKR&stage=preview_latest', { expectedSha256: LATEST.sha256 }));
    expect(r.status).toBe(401);
    expect(await r.text()).not.toMatch(/dddd|2026-12-18|2025-12-18|retriev/);
    expect(h.calls).toHaveLength(0);
  });
  it('a session the auth server does not verify (forged, expired or another user\'s token) gets 401 before the record is read', async () => {
    h.latest = LATEST;
    h.session = { user: { id: OWNER } }; // the cookie claims the owner...
    h.verifiedUser = null;                // ...but the token does not verify
    const forged = await POST(req('broker=IBKR&stage=preview_latest', {}));
    expect(forged.status).toBe(401);
    expect(await forged.text()).not.toMatch(/dddd|2026-12-18|2025-12-18|retriev/);
    h.verifiedUser = { id: OTHER };       // the token belongs to someone else
    expect((await POST(req('broker=IBKR&stage=preview_latest', {}))).status).toBe(401);
    expect(h.verifyCalls).toBe(2);
    expect(h.calls).toHaveLength(0);
  });
  it('nothing retrieved yet: 404, nothing previewed', async () => {
    const r = await POST(req('broker=IBKR&stage=preview_latest', {}));
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual(NONE);
    expect(h.calls.map((c) => c.fn)).toEqual(['readLatest']);
  });
  it('an authenticated non-owner gets exactly the "none" reply: no content, no metadata, no sign a report exists', async () => {
    const none = await reply(await POST(req('broker=IBKR&stage=preview_latest', {})));
    h.calls = [];
    h.latest = LATEST;
    h.session = { user: { id: OTHER } };
    const other = await reply(await POST(req('broker=IBKR&stage=preview_latest', {})));
    expect(other).toEqual(none);
    // Even naming the report's fingerprint, right or wrong, changes nothing (no 409 that would reveal one exists).
    expect(await reply(await POST(req('broker=IBKR&stage=preview_latest', { expectedSha256: 'e'.repeat(64) })))).toEqual(none);
    expect(await reply(await POST(req('broker=IBKR&stage=preview_latest', { expectedSha256: LATEST.sha256 })))).toEqual(none);
    expect(h.calls.map((c) => c.fn)).toEqual(['readLatest', 'readLatest', 'readLatest']); // never read the report, never previewed
  });
  it('a record with a missing owner reference is served to nobody, the owner included, with the same reply', async () => {
    const none = await reply(await POST(req('broker=IBKR&stage=preview_latest', {})));
    h.calls = [];
    const { ReportStoreError } = await import('@/lib/ingest/reportStore');
    h.latestError = new ReportStoreError('integrity_failure', 'The latest-retrieved record is not valid.'); // what the store says for an owner-less record
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const id of [OWNER, OTHER]) {
      h.session = { user: { id } };
      expect(await reply(await POST(req('broker=IBKR&stage=preview_latest', {})))).toEqual(none);
    }
    expect(h.calls.map((c) => c.fn)).toEqual(['readLatest', 'readLatest']);
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/integrity_failure/)); // the reason is logged on the server only
    err.mockRestore();
    // A record whose owner field is somehow empty is not served either.
    h.latestError = null;
    h.latest = { ...LATEST, ownerUserId: '' };
    h.session = { user: { id: OWNER } };
    expect(await reply(await POST(req('broker=IBKR&stage=preview_latest', {})))).toEqual(none);
  });
  it('an unsafe record (e.g. open to others) is likewise served to nobody, with the same reply', async () => {
    const none = await reply(await POST(req('broker=IBKR&stage=preview_latest', {})));
    const { ReportStoreError } = await import('@/lib/ingest/reportStore');
    h.latestError = new ReportStoreError('insecure_file', 'The latest-retrieved record is not owner-only.');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await reply(await POST(req('broker=IBKR&stage=preview_latest', {})))).toEqual(none);
    err.mockRestore();
  });
  it('the owner: previews the stored report exactly as an upload preview; never confirms, never stores anything', async () => {
    h.latest = LATEST;
    const r = await POST(req('broker=IBKR&stage=preview_latest', { acceptStatedCoverage: true }));
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({ status: 'ready', retrieved: { receivedAtUtc: LATEST.receivedAtUtc, retrieval: 're_served', generated: LATEST.generated, period: LATEST.period } });
    expect(body.retrieved.ownerUserId).toBeUndefined();
    expect(h.calls.map((c) => c.fn)).toEqual(['readLatest', 'readStored', 'preview']);
    expect(h.calls[1].args).toEqual({ sha256: LATEST.sha256 });
    const p = h.calls[2].args;
    expect(p.userId).toBe(OWNER);
    expect(p.report).toMatchObject({ sha256: LATEST.sha256, filename: `IBKR automated retrieval ${LATEST.receivedAtUtc}` });
    expect(Buffer.from(p.report.bytes).toString()).toBe('retrieved report bytes');
    expect(p.confirmations).toEqual({ noActivity: [], acceptStatedCoverage: true });
    expect(h.stored).toHaveLength(0);
  });
  it('the owner: a repeat preview naming another report is refused (409) rather than swapped for a newer retrieval', async () => {
    h.latest = LATEST;
    const r = await POST(req('broker=IBKR&stage=preview_latest', { expectedSha256: 'e'.repeat(64) }));
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe('newer_report');
    expect(h.calls.map((c) => c.fn)).toEqual(['readLatest']);
    expect((await POST(req('broker=IBKR&stage=preview_latest', { expectedSha256: LATEST.sha256 }))).status).toBe(200);
  });
});
