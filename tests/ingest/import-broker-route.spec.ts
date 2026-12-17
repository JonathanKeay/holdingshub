// Thin broker import route — batch 2c. Authentication, request routing and
// report storage only; the library is mocked (its behaviour is tested in
// ibkr-import.spec.ts).

import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  session: { user: { id: '00000000-0000-0000-0000-0000000000a1' } } as any,
  calls: [] as { fn: string; args: any }[],
  stored: [] as Uint8Array[],
}));
vi.mock('@/lib/supabase-server', () => ({
  getSupabaseServerClient: async () => ({ auth: { getSession: async () => ({ data: { session: h.session } }) } }),
}));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ marker: 'service' }) }));
vi.mock('@/lib/ingest/reportStore', async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, storeReport: async (b: Uint8Array) => { h.stored.push(b); return { sha256: 'b'.repeat(64), path: '/x', bytes: b.length, alreadyStored: false }; } };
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

beforeEach(() => { h.calls = []; h.stored = []; h.session = { user: { id: '00000000-0000-0000-0000-0000000000a1' } }; });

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
