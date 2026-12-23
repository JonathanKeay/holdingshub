// Rehearsal driver for the native IBKR import (broker-ingestion production deployment kit).
//
// Calls exactly what the Import page's server route calls (src/app/api/import-broker/route.ts):
// storeReport, previewIbkrImport, createIbkrAssets, confirmIbkrImport, with the service-role
// client and the portfolio owner's user id. REHEARSAL STACK ONLY: refuses unless .env.local
// points at http://127.0.0.1:55421 (rehearsal/stack.sh) and a report store is set.
//
//   npx tsx deploy/broker-ingestion/rehearsal/import.ts preview FILE [--out JSON]
//   npx tsx deploy/broker-ingestion/rehearsal/import.ts create-assets FILE TICKER[:CURRENCY] ...
//   npx tsx deploy/broker-ingestion/rehearsal/import.ts confirm FILE [--expect-fingerprint FP] [--out JSON]
//
// confirm previews first and then confirms that preview's run id and fingerprint (as the page
// does when Confirm is pressed). Prints counts, holds, review items and the read-back outcome;
// no account numbers (the library shortens them).
import { readFileSync, writeFileSync } from 'node:fs';

function env(): Record<string, string> {
  return Object.fromEntries(readFileSync('.env.local', 'utf8').split('\n').filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^"|"$/g, '')]));
}
const e = env();
if ((e.SUPABASE_URL ?? '') !== 'http://127.0.0.1:55421') { console.error('Refused: .env.local is not the rehearsal stack (http://127.0.0.1:55421).'); process.exit(2); }
if (!e.HOLDINGSHUB_REPORT_STORE) { console.error('Refused: HOLDINGSHUB_REPORT_STORE is not set.'); process.exit(2); }
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'HOLDINGSHUB_REPORT_STORE']) process.env[k] = e[k];

async function main() {
  const { createClient } = await import('@supabase/supabase-js');
  const { storeReport } = await import('../../../src/lib/ingest/reportStore');
  const { previewIbkrImport, createIbkrAssets, confirmIbkrImport } = await import('../../../src/lib/ingest/ibkrImport');
  const [cmd, file, ...rest] = process.argv.slice(2);
  const opt = (n: string) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  if (!cmd || !file) { console.error('usage: import.ts preview|create-assets|confirm FILE ...'); process.exit(2); }
  const supabase = createClient(e.SUPABASE_URL, e.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const { data: owners, error } = await supabase.from('portfolios').select('user_id').ilike('import_name', 'IBKR%');
  if (error) throw error;
  const ids = [...new Set((owners ?? []).map((o: { user_id: string }) => o.user_id))];
  if (ids.length !== 1) { console.error('Refused: the IBKR portfolios do not have exactly one owner.'); process.exit(2); }
  const userId = ids[0];
  const bytes = new Uint8Array(readFileSync(file));
  const stored = await storeReport(bytes);
  const now = new Date();
  const common = { supabase, userId, now, confirmations: { noActivity: [], acceptStatedCoverage: false } };
  const preview = () => previewIbkrImport({ ...common, report: { bytes, sha256: stored.sha256, filename: file.split('/').pop() ?? null } });
  const summary = (p: Awaited<ReturnType<typeof preview>>) => ({
    status: p.status, sha256: p.report.sha256, period: p.period, stop: p.stop, newTickers: p.newTickers,
    counts: p.plan?.counts, holds: p.plan?.holds, hardStops: p.plan?.hardStops, existingReview: p.plan?.existingReview,
    fingerprint: p.fingerprint,
    notReady: p.plan?.rows.filter((r) => !['already_imported', 'new', 'adopted', 'deferred'].includes(r.outcome)),
    byOutcome: p.plan?.rows.reduce((m: Record<string, Record<string, number>>, r) => {
      ((m[r.outcome] ??= {})[`${r.portfolio} ${r.type}`] = (m[r.outcome][`${r.portfolio} ${r.type}`] ?? 0) + 1); return m; }, {}),
    controls: p.controls ? { status: (p.controls as { status?: string }).status } : undefined,
  });

  if (cmd === 'preview') {
    const p = await preview();
    const s = summary(p);
    console.log(JSON.stringify(s, null, 1));
    if (opt('--out')) writeFileSync(opt('--out')!, JSON.stringify(p, null, 1), { mode: 0o600 });
    return;
  }
  if (cmd === 'create-assets') {
    const tickers = rest.filter((t) => !t.startsWith('--'));
    const meta = Object.fromEntries(tickers.filter((t) => t.includes(':')).map((t) => [t.split(':')[0], { currency: t.split(':')[1] }]));
    const out = await createIbkrAssets({ ...common, reportSha256: stored.sha256, confirmedTickers: tickers.map((t) => t.split(':')[0]), manualTickerMetadata: meta });
    console.log(JSON.stringify(out, null, 1));
    return;
  }
  if (cmd === 'confirm') {
    const p = await preview();
    console.log(JSON.stringify({ preview: summary(p) }, null, 1));
    if (p.status !== 'ready' || !p.runId || !p.fingerprint) { console.error('Not confirmed: the preview is not ready.'); process.exit(3); }
    if (opt('--expect-fingerprint') && opt('--expect-fingerprint') !== p.fingerprint) { console.error('Not confirmed: the plan fingerprint differs from the expected one.'); process.exit(3); }
    const out = await confirmIbkrImport({ ...common, reportSha256: stored.sha256, runId: p.runId, approvedFingerprint: p.fingerprint, filename: file.split('/').pop() ?? null });
    console.log(JSON.stringify({ confirm: out }, null, 1));
    if (opt('--out')) writeFileSync(opt('--out')!, JSON.stringify({ preview: p, confirm: out }, null, 1), { mode: 0o600 });
    return;
  }
  console.error('unknown command'); process.exit(2);
}
main().catch((err) => { console.error(err); process.exit(1); });
