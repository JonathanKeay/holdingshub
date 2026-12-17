// Broker report import (native IBKR; broker ingestion step 2, batch 2c).
//
// Thin: authenticates, builds the service-role client, saves an uploaded
// report to the protected store and passes everything else to
// src/lib/ingest/ibkrImport.ts, which does all checking. The CSV import route
// (/api/import-transactions) is separate and unchanged.
//
//   POST ?broker=IBKR&stage=preview        multipart: file, from, to
//   POST ?broker=IBKR&stage=create_assets  JSON: sha256, from, to, confirmedTickers, manualTickerMetadata
//   POST ?broker=IBKR&stage=acknowledge    JSON: sha256, from, to, fingerprint, items, note
//   POST ?broker=IBKR&stage=confirm        JSON: sha256, from, to, fingerprint, runId, filename?
//
// `from`/`to` are the period the report was requested for (user-stated).
// Requires HOLDINGSHUB_REPORT_STORE (see src/lib/ingest/reportStore.ts).

import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { DateTime } from 'luxon';
import { getSupabaseServerClient } from '@/lib/supabase-server';
import { safe } from '@/lib/importTransactions';
import { storeReport, ReportStoreError } from '@/lib/ingest/reportStore';
import {
  previewIbkrImport, confirmIbkrImport, acknowledgeIbkrReviewItems, createIbkrAssets,
} from '@/lib/ingest/ibkrImport';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: unknown, status = 200) => NextResponse.json(safe(body), { status });

/** The upload day, as a UK calendar date. */
const ukToday = () => DateTime.now().setZone('Europe/London').toISODate() as string;

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export async function POST(req: NextRequest) {
  try {
    // Service-role writes bypass RLS: a session is required, and its user id
    // scopes every lookup in the library.
    const sessionClient = await getSupabaseServerClient();
    const { data: { session } } = await sessionClient.auth.getSession();
    if (!session) return json({ message: 'unauthorized' }, 401);

    const SUPABASE_URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
    const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return json({ message: 'Server misconfigured: missing SUPABASE env vars' }, 500);
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const userId = session.user.id;

    const { searchParams } = new URL(req.url);
    if (searchParams.get('broker') !== 'IBKR') return json({ message: 'Unsupported broker. Only IBKR reports can be imported here.' }, 400);
    const stage = searchParams.get('stage') ?? '';
    const today = ukToday();

    if (stage === 'preview') {
      const form = await req.formData();
      const file = form.get('file');
      if (!file || typeof file === 'string') return json({ message: 'No file uploaded' }, 400);
      const bytes = new Uint8Array(await file.arrayBuffer());
      let stored;
      try {
        stored = await storeReport(bytes);
      } catch (e) {
        if (e instanceof ReportStoreError) return json({ code: e.code, message: `The report could not be stored safely: ${e.message}. Nothing was imported.` }, e.code === 'invalid_report' ? 400 : 500);
        throw e;
      }
      const out = await previewIbkrImport({
        supabase, userId, today, statedPeriod: { from: str(form.get('from')), to: str(form.get('to')) },
        confirmations: {
          noActivity: form.getAll('noActivity').map((v) => str(v)).filter(Boolean),
          acceptStatedCoverage: str(form.get('acceptStatedCoverage')) === 'true',
        },
        report: { bytes, sha256: stored.sha256, filename: file.name },
      });
      return json(out);
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') return json({ message: 'Invalid request body' }, 400);
    const common = { supabase, userId, today, statedPeriod: { from: str(body.from), to: str(body.to) },
      // The user's explicit coverage confirmations: sent identically with every stage, as at preview.
      confirmations: {
        noActivity: Array.isArray(body.noActivity) ? body.noActivity.map((v: unknown) => str(v)).filter(Boolean) : [],
        acceptStatedCoverage: body.acceptStatedCoverage === true,
      } };

    if (stage === 'create_assets') {
      const out = await createIbkrAssets({ ...common, reportSha256: str(body.sha256),
        confirmedTickers: Array.isArray(body.confirmedTickers) ? body.confirmedTickers : [],
        manualTickerMetadata: body.manualTickerMetadata && typeof body.manualTickerMetadata === 'object' ? body.manualTickerMetadata : {} });
      return json(out, out.status === 'created' ? 200 : 400);
    }
    if (stage === 'acknowledge') {
      const out = await acknowledgeIbkrReviewItems({ ...common, reportSha256: str(body.sha256),
        approvedFingerprint: str(body.fingerprint), items: Array.isArray(body.items) ? body.items : [], note: str(body.note) });
      return json(out, out.status === 'recorded' ? 200 : out.code === 'stale_preview' ? 409 : 400);
    }
    if (stage === 'confirm') {
      const out = await confirmIbkrImport({ ...common, reportSha256: str(body.sha256), runId: str(body.runId),
        approvedFingerprint: str(body.fingerprint), filename: str(body.filename) || null });
      const status = out.status === 'refused' ? 400 : out.status === 'unknown' ? 503 : out.status === 'failed' && out.code === 'stale_plan' ? 409 : 200;
      return json(out, status);
    }
    return json({ message: 'Unknown stage' }, 400);
  } catch (err: any) {
    console.error('Broker import API unhandled error:', err);
    return json({ message: 'Server error during broker import. If this was a confirm, repeat it with the same run id to see what was recorded.', error: String(err) }, 500);
  }
}
