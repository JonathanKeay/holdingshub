// Automation status and controls route — broker ingestion step 4, Step 4.
// Authentication (verified with the auth server), request routing and replies
// only; the library is mocked (its behaviour is tested in automation-control.spec.ts).

import { describe, it, expect, vi, beforeEach } from 'vitest';

const U = '00000000-0000-0000-0000-0000000000a1';
const h = vi.hoisted(() => ({
  verifiedUser: { id: '00000000-0000-0000-0000-0000000000a1' } as any,
  calls: [] as { fn: string; args: any }[],
  reply: {} as Record<string, any>,
}));
vi.mock('@/lib/supabase-server', () => ({
  getSupabaseServerClient: async () => ({ auth: {
    getSession: async () => { throw new Error('the unverified session must not be used'); },
    getUser: async () => (h.verifiedUser ? { data: { user: h.verifiedUser }, error: null } : { data: { user: null }, error: { message: 'invalid JWT' } }),
  } }),
}));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ marker: 'service' }) }));
vi.mock('@/lib/ingest/ibkrAutomationControl', () => {
  const rec = (fn: string) => async (ctx: any, args?: any) => { h.calls.push({ fn, args: { userId: ctx.userId, ...args } }); return h.reply[fn]; };
  return {
    automationOverview: rec('overview'), runCheck: rec('check'), pauseAutomation: rec('pause'), resumeAutomation: rec('resume'),
    verifyHeldRun: async (ctx: any, runId: any) => { h.calls.push({ fn: 'verify', args: { userId: ctx.userId, runId } }); return h.reply.verify; },
    resolveHeldRun: rec('resolve'),
  };
});

import { GET, POST } from '@/app/api/import-automation/route';

process.env.SUPABASE_URL = 'http://placeholder.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'placeholder';

const post = (body: unknown) => POST(new Request('http://localhost/api/import-automation', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) as any);
const get = (qs = '') => GET(new Request(`http://localhost/api/import-automation${qs}`) as any);

const OVERVIEW = { automation: { mode: 'observe' }, heldRuns: [{ id: 'r' }], exceptions: [{ kind: 'held_run', tone: 'blocked', count: 1 }] };

beforeEach(() => {
  h.verifiedUser = { id: U }; h.calls = [];
  h.reply = { overview: OVERVIEW, check: { ok: true, check: { passed: true } }, pause: { ok: true, decisionId: 'd1' }, resume: { ok: true, decisionId: 'd2', check: { passed: true } },
    verify: { ok: true, passed: false, items: [] }, resolve: { ok: true, decisionId: 'd3', verification: { passed: true } } };
});

describe('/api/import-automation', () => {
  it('without a verified user: 401 and nothing is read or done', async () => {
    h.verifiedUser = null;
    expect((await get()).status).toBe(401);
    expect((await post({ action: 'resume', pauseId: 'p', note: 'n' })).status).toBe(401);
    expect(h.calls).toEqual([]);
  });
  it('GET: the overview, or the exceptions only for the banner, for the verified user', async () => {
    const r = await get();
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(OVERVIEW);
    const b = await get('?view=banner');
    expect(await b.json()).toEqual({ exceptions: OVERVIEW.exceptions });
    expect(h.calls.every((c) => c.args.userId === U)).toBe(true);
  });
  it('routes each action with the verified user id and its own fields only', async () => {
    await post({ action: 'pause', note: 'x', expectedHeadId: null, userId: 'someone-else' });
    await post({ action: 'resume', pauseId: 'p1', note: 'ok', approve: ['a'.repeat(64)] });
    await post({ action: 'check_held_run', runId: 'r1' });
    await post({ action: 'resolve_held_run', runId: 'r1', note: 'fixed' });
    await post({ action: 'check' });
    expect(h.calls).toEqual([
      { fn: 'pause', args: { userId: U, note: 'x', expectedHeadId: null } },
      { fn: 'resume', args: { userId: U, pauseId: 'p1', note: 'ok', approve: ['a'.repeat(64)] } },
      { fn: 'verify', args: { userId: U, runId: 'r1' } },
      { fn: 'resolve', args: { userId: U, runId: 'r1', note: 'fixed' } },
      { fn: 'check', args: { userId: U } },
    ]);
  });
  it('passes refusals through with their status, never as success', async () => {
    h.reply.resume = { ok: false, code: 'check_failed', message: 'no', status: 422, check: { passed: false } };
    const r = await post({ action: 'resume', pauseId: 'p', note: 'n' });
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ code: 'check_failed', check: { passed: false } });
    h.reply.check = { ok: false, code: 'not_available', message: 'No IBKR automation is set up for you.' };
    expect((await post({ action: 'check' })).status).toBe(404);
    h.reply.resolve = { ok: false, code: 'not_verified', message: 'no', status: 422, verification: { passed: false } };
    expect((await post({ action: 'resolve_held_run', runId: 'r', note: 'n' })).status).toBe(422);
  });
  it('rejects unknown actions and bad bodies', async () => {
    expect((await post({ action: 'confirm' })).status).toBe(400);
    expect((await POST(new Request('http://localhost/api/import-automation', { method: 'POST', body: 'nope' }) as any)).status).toBe(400);
    expect(h.calls).toEqual([]);
  });
});
