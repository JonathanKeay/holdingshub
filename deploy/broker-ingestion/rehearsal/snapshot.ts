// Rehearsal: the application's own accounting snapshot (every portfolio and the global
// totals: holdings, cost, cash, realised), sorted JSON on stdout. Run from the root of the
// code version to test (its src/lib/queries is used), with that tree's .env.local pointing
// at the rehearsal stack. REHEARSAL STACK ONLY.
//   npx tsx /path/to/snapshot.ts > snapshot.json
import { readFileSync } from 'node:fs';
import path from 'node:path';
const env = Object.fromEntries(readFileSync('.env.local', 'utf8').split('\n')
  .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^"|"$/g, '')]));
if (env.SUPABASE_URL !== 'http://127.0.0.1:55421') { console.error('Refused: .env.local is not the rehearsal stack.'); process.exit(2); }
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) process.env[k] = env[k];
const sortKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(sortKeys)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])])) : v;
(async () => {
  const { createClient } = await import(path.resolve('node_modules/@supabase/supabase-js/dist/main/index.js'));
  const q = await import(path.resolve('src/lib/queries'));
  const sb = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const global = await q.getAllHoldingsAndCashSummary(sb);
  const per = await q.getPortfoliosWithHoldingsAndCash(sb);
  type P = { id?: string; portfolio?: { id?: string } };
  const perSorted = [...(per as P[])].sort((a, b) => String(a.portfolio?.id ?? a.id).localeCompare(String(b.portfolio?.id ?? b.id)));
  process.stdout.write(JSON.stringify(sortKeys({ global, perPortfolio: perSorted }), null, 1) + '\n');
})().catch((e) => { console.error(String(e)); process.exit(1); });
