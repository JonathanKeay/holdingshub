// IBKR automation status and controls (broker ingestion step 4, Step 4;
// docs/BROKER-INGESTION-DESIGN.md §17). Server-side; the library is
// src/lib/ingest/ibkrAutomationControl.ts.
//
//   GET                       the overview: automatic-import card, held runs, exceptions
//   GET  ?view=banner         exceptions only (the app-wide banner)
//   POST {action:'check'}                         live check against the latest reports (read-only)
//   POST {action:'pause', note?, expectedHeadId}  the owner's manual pause
//   POST {action:'resume', pauseId, note, approve?}   resume, verified now (approval + resume atomic)
//   POST {action:'check_held_run', runId}         verify a held run's cause (read-only)
//   POST {action:'resolve_held_run', runId, note} resolve it, only when verified
//
// The signed-in user is VERIFIED with the auth server (auth.getUser()) on
// every request. Automation information exists only for the owner named in
// the job's status record: anyone else gets exactly what they would get with
// no automation (no content, metadata or sign that it exists). Held runs are
// the user's own. Nothing here imports or confirms anything.

import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { getSupabaseServerClient } from '@/lib/supabase-server';
import { safe } from '@/lib/importTransactions';
import {
  automationOverview, runCheck, pauseAutomation, resumeAutomation, verifyHeldRun, resolveHeldRun, type ControlContext,
} from '@/lib/ingest/ibkrAutomationControl';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: unknown, status = 200) => NextResponse.json(safe(body), { status });

async function context(): Promise<ControlContext | NextResponse> {
  const sessionClient = await getSupabaseServerClient();
  const { data, error } = await sessionClient.auth.getUser();
  if (error || !data?.user?.id) return json({ message: 'unauthorized' }, 401);
  const SUPABASE_URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return json({ message: 'Server misconfigured: missing SUPABASE env vars' }, 500);
  return { supabase: createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY), userId: data.user.id, now: new Date() };
}

export async function GET(req: NextRequest) {
  try {
    const ctx = await context();
    if (ctx instanceof NextResponse) return ctx;
    const overview = await automationOverview(ctx);
    if (new URL(req.url).searchParams.get('view') === 'banner') return json({ exceptions: overview.exceptions });
    return json(overview);
  } catch (err) {
    console.error('import-automation GET failed', err);
    return json({ message: 'The automation status could not be read.' }, 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await context();
    if (ctx instanceof NextResponse) return ctx;
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') return json({ message: 'Invalid request body' }, 400);
    const b = body as Record<string, unknown>;
    switch (b.action) {
      case 'check': {
        const c = await runCheck(ctx);
        if (c.ok === false) return json({ code: c.code, message: c.message }, c.code === 'not_available' ? 404 : 422);
        return json({ check: c.check });
      }
      case 'pause': {
        const r = await pauseAutomation(ctx, { note: b.note, expectedHeadId: b.expectedHeadId });
        if (r.ok === false) return json({ code: r.code, message: r.message }, r.status);
        return json({ status: 'paused', decisionId: r.decisionId });
      }
      case 'resume': {
        const r = await resumeAutomation(ctx, { pauseId: b.pauseId, note: b.note, approve: b.approve });
        if (r.ok === false) return json({ code: r.code, message: r.message, check: r.check }, r.status);
        return json({ status: 'resumed', decisionId: r.decisionId, check: r.check });
      }
      case 'check_held_run': {
        const v = await verifyHeldRun(ctx, b.runId);
        if (v.ok === false) return json({ code: v.code, message: v.message }, v.status);
        return json({ verification: v });
      }
      case 'resolve_held_run': {
        const r = await resolveHeldRun(ctx, { runId: b.runId, note: b.note });
        if (r.ok === false) return json({ code: r.code, message: r.message, verification: r.verification }, r.status);
        return json({ status: 'resolved', decisionId: r.decisionId, verification: r.verification });
      }
      default:
        return json({ message: 'Unknown action' }, 400);
    }
  } catch (err) {
    console.error('import-automation POST failed', err);
    return json({ message: 'Server error. Nothing was recorded unless the page shows it after reloading.' }, 500);
  }
}
