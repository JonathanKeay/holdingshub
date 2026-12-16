// app/api/import/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { getSupabaseServerClient } from '@/lib/supabase-server';
// The import itself (validation, cash-leg resolution, row building, insert,
// transfer recording) lives in src/lib/importTransactions.ts, shared with
// future native broker imports. This route authenticates, builds the
// service-role client, reads the upload and sends the result.
import { importTransactionsCsv, safe } from '@/lib/importTransactions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// ---------- Route handler ----------
export async function POST(req: NextRequest) {
  try {
    // This route writes with the service-role key, which bypasses RLS
    // entirely — so it must both require a session AND explicitly scope
    // every portfolio lookup below to that session's own user_id itself
    // (not rely on RLS to do it, since RLS has no effect on this client).
    const sessionClient = await getSupabaseServerClient();
    const {
      data: { session },
    } = await sessionClient.auth.getSession();
    if (!session) {
      return NextResponse.json(safe({ message: 'unauthorized' }), { status: 401 });
    }

    // Build Supabase server client with env guards
    const SUPABASE_URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
    const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return NextResponse.json(safe({ message: 'Server misconfigured: missing SUPABASE env vars' }), { status: 500 });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    const { searchParams } = new URL(req.url);
    const stage = searchParams.get('stage') ?? 'preview';

    const formData = await req.formData();
    const file = formData.get('file') as File | null;

    if (!file) {
      return NextResponse.json(safe({ message: 'No file uploaded' }), { status: 400 });
    }

    const csvText = await file.text();

    const result = await importTransactionsCsv({
      supabase,
      userId: session.user.id,
      stage,
      csvText,
      formData,
    });
    return NextResponse.json(result.body, { status: result.status });
  } catch (err: any) {
    console.error('Import API unhandled error:', err);
    return NextResponse.json(
      safe({
        message: 'Server error during import',
        error: String(err),
        stack: String(err?.stack || '').split('\n').slice(0, 10),
      }),
      { status: 500 }
    );
  }
}