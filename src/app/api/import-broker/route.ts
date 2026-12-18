// Broker report import (native IBKR; broker ingestion step 2, batch 2c).
//
// Thin: authenticates, builds the service-role client, saves an uploaded
// report to the protected store and passes everything else to
// src/lib/ingest/ibkrImport.ts, which does all checking. The CSV import route
// (/api/import-transactions) is separate and unchanged.
//
//   POST ?broker=IBKR&stage=preview        multipart: file
//   POST ?broker=IBKR&stage=create_assets  JSON: sha256, confirmedTickers, manualTickerMetadata
//   POST ?broker=IBKR&stage=acknowledge    JSON: sha256, fingerprint, items, note
//   POST ?broker=IBKR&stage=confirm        JSON: sha256, fingerprint, runId, filename?
//   POST ?broker=IBKR&stage=preview_latest JSON: expectedSha256?
//        The report the automated job retrieved last (§17 "Preview latest
//        retrieved report"), read from the protected store (SHA-256
//        re-checked) and previewed exactly like an upload. It never confirms:
//        importing it is the same manual Confirm as for an uploaded report.
//        With expectedSha256 (a repeat preview of the same report), a newer
//        retrieval in the meantime is refused (409) rather than swapped in.
//        OWNER ONLY: the record names the user the report was retrieved for;
//        only that signed-in user is served, identified by auth.getUser()
//        (the session token verified by the auth server, not just the
//        session cookie); a session that cannot be verified gets 401. Anyone else, a record without a
//        valid owner, or an unreadable record gets exactly the same reply as
//        "none retrieved" (404 NOT_AVAILABLE): no content, no metadata and no
//        sign that a report exists. The reason is logged on the server only.
//
// The report's period comes from the report itself (HoldingsHub Export v2
// header); any `from`/`to` sent is ignored. Day boundaries are evaluated by
// the library in IBKR's time zone from the current instant.
// Requires HOLDINGSHUB_REPORT_STORE (see src/lib/ingest/reportStore.ts).

import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { getSupabaseServerClient } from '@/lib/supabase-server';
import { safe } from '@/lib/importTransactions';
import { storeReport, ReportStoreError, readLatestRetrieved, readStoredReport, readAutomationStatus } from '@/lib/ingest/reportStore';
import {
  previewIbkrImport, confirmIbkrImport, acknowledgeIbkrReviewItems, createIbkrAssets,
} from '@/lib/ingest/ibkrImport';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: unknown, status = 200) => NextResponse.json(safe(body), { status });

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** The one reply for "no latest retrieved report for you", whatever the reason. */
const NOT_AVAILABLE = { code: 'no_retrieved_report', message: 'No automatically retrieved report is available.' };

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
    const now = new Date();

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
        supabase, userId, now,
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
    const common = { supabase, userId, now,
      // The user's explicit coverage confirmations: sent identically with every stage, as at preview.
      confirmations: {
        noActivity: Array.isArray(body.noActivity) ? body.noActivity.map((v: unknown) => str(v)).filter(Boolean) : [],
        acceptStatedCoverage: body.acceptStatedCoverage === true,
      } };

    if (stage === 'preview_latest') {
      // Verified identity before anything about the record is read.
      const { data: verified, error: verifyError } = await sessionClient.auth.getUser();
      if (verifyError || !verified?.user || verified.user.id !== userId) return json({ message: 'unauthorized' }, 401);
      let latest;
      try {
        latest = await readLatestRetrieved('ibkr-v2');
      } catch (e) {
        if (!(e instanceof ReportStoreError)) throw e;
        // Unsafe, damaged or owner-less record: nobody is served, and nothing about it is disclosed.
        console.error(`Latest retrieved report record refused (${e.code}): ${e.message}`);
        latest = null;
      }
      if (!latest || latest.ownerUserId !== userId) return json(NOT_AVAILABLE, 404);
      let bytes: Uint8Array;
      try {
        const expected = str(body.expectedSha256);
        if (expected && expected !== latest.sha256) {
          return json({ code: 'newer_report', message: 'A newer report has been retrieved since this preview. Preview the latest retrieved report again.' }, 409);
        }
        bytes = new Uint8Array(await readStoredReport({ sha256: latest.sha256 }));
      } catch (e) {
        if (e instanceof ReportStoreError) return json({ code: e.code, message: `The latest retrieved report could not be read safely: ${e.message}. Nothing was imported.` }, 500);
        throw e;
      }
      const out = await previewIbkrImport({ ...common,
        report: { bytes, sha256: latest.sha256, filename: `IBKR automated retrieval ${latest.receivedAtUtc}` } });
      // Step 4: the automation's projection for exactly this report (same SHA-256), if its latest attempt used it. Owner-only, like the report.
      let projection: { passed: boolean; reconciliationDate: string | null; atUtc: string } | null = null;
      try {
        const st = await readAutomationStatus();
        if (st && st.ownerUserId === userId && st.reports?.v2Sha256 === latest.sha256) {
          projection = { passed: st.lastAttempt.projectionPassed, reconciliationDate: st.lastAttempt.reconciliationDate, atUtc: st.lastAttempt.finishedAtUtc };
        }
      } catch (e) {
        if (!(e instanceof ReportStoreError)) throw e;
        console.error(`Automation status record refused (${e.code}): ${e.message}`);
      }
      return json({ ...out, retrieved: { receivedAtUtc: latest.receivedAtUtc, retrieval: latest.retrieval, generated: latest.generated, period: latest.period, projection } });
    }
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
