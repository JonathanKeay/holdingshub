// In-memory stand-in for the Supabase client, for the batch 2c unit tests
// (no real database). Extends the batch 3b fake (tests/ingest/commit.spec.ts)
// with upsert, range filters and generated ids. Its ingest_commit is a
// faithful-enough simulation; the real one is exercised by tests/db/ checks.
//
// URL length (2026-12-17): with urlLimit set, every query is also built on a
// real postgrest-js builder (never sent), and one whose request URL path is
// longer than the limit fails as the API does ("URI too long", HTTP 414).

import { PostgrestClient } from '@supabase/postgrest-js';

type Row = Record<string, any>;
/** A postgrest-js builder, used only for the URL it would send. */
type Shadow = { url: URL } & Record<string, (...a: unknown[]) => Shadow>;
export type Err = { code: string; message: string };

export class FakeDb {
  t: Record<string, Row[]> = {
    portfolios: [], transactions: [], transfers: [], import_runs: [], import_acknowledgements: [],
    assets: [], asset_aliases: [], fx_rates: [], automation_decisions: [],
  };
  nowMs = Date.parse('2026-04-02T12:00:00Z');
  /** Return an error for a (table, op) to simulate a failure. */
  fail: (table: string, op: string, payload?: any) => Err | null = () => null;
  rpcCalls: any[] = [];
  writes: { table: string; op: string }[] = [];
  /** Optional change to the rows ingest_commit stores (to simulate a commit that stored something else). */
  tamper: ((r: Row) => Row) | null = null;
  seq = 0;
  /** When set, a query whose URL path (as postgrest-js builds it) is longer than this fails with "URI too long". */
  urlLimit: number | null = null;
  /** The longest URL path seen while urlLimit was set. */
  maxUrl = 0;
  id(): string { return `00000000-0000-0000-0000-${String(++this.seq).padStart(12, '0')}`; }
  client(): any {
    return {
      from: (table: string) => new FakeQuery(this, table),
      rpc: (name: string, args: any) => {
        if (name === 'resolve_held_run') {
          this.rpcCalls.push(args);
          this.writes.push({ table: 'rpc', op: name });
          return Promise.resolve(this.resolveHeldRun(args));
        }
        if (name !== 'ingest_commit') throw new Error(`unexpected rpc ${name}`);
        this.rpcCalls.push(args);
        this.writes.push({ table: 'rpc', op: name });
        return Promise.resolve(this.ingestCommit(args));
      },
    };
  }
  run(id: string) { return this.t.import_runs.find((r) => r.id === id); }
  ingestCommit(a: any): { data: any; error: Err | null } {
    const run = this.run(a.p_run_id);
    if (!run || run.user_id !== a.p_user_id || run.status !== 'started') return { data: null, error: { code: '42501', message: 'not an open run' } };
    for (const r of a.p_rows) {
      if (this.t.transactions.some((t) => t.portfolio_id === r.portfolio_id && t.source_key === r.source_key)) {
        return { data: null, error: { code: 'HH409', message: 'stale_plan (key already imported)' } };
      }
    }
    for (const ad of a.p_adoptions) {
      const t = this.t.transactions.find((x) => x.id === ad.transaction_id);
      if (!t || t.source_key) return { data: null, error: { code: 'HH409', message: 'stale_plan (adoption target changed)' } };
      t.source_key = ad.source_key;
    }
    const inserted = a.p_rows.map((r: Row) => {
      const row = { ...r, id: this.id(), date: `${r.date}T00:00:00+00:00` };
      return this.tamper ? this.tamper(row) : row;
    });
    this.t.transactions.push(...inserted);
    run.transfer_transaction_ids = inserted
      .filter((r: Row) => ['TIN', 'TOT'].includes(r.type) && !String(this.t.assets.find((x) => x.id === r.asset_id)?.ticker ?? '').toUpperCase().startsWith('CASH.'))
      .map((r: Row) => r.id);
    run.status = inserted.length === 0 && a.p_adoptions.length === 0 ? 'nothing_new' : 'committed';
    run.counts = { ...run.counts, inserted: inserted.length, adopted: a.p_adoptions.length };
    return { data: inserted, error: null };
  }
  /** Step 4: the database function (migration 20261221090000), simulated. */
  resolveHeldRun(a: any): { data: any; error: Err | null } {
    const err = this.fail('rpc', 'resolve_held_run', a);
    if (err) return { data: null, error: err };
    if (!a.p_note || !String(a.p_note).trim()) return { data: null, error: { code: '23514', message: 'a note is required' } };
    const run = this.t.import_runs.find((r) => r.id === a.p_run_id && r.user_id === a.p_user_id);
    if (!run) return { data: null, error: { code: 'P0002', message: 'no such run' } };
    if (run.status !== 'held') return { data: null, error: { code: '23514', message: 'not held' } };
    Object.assign(run, { status: 'resolved', resolved_at: new Date(this.nowMs).toISOString(), resolution_note: String(a.p_note).trim() });
    const id = this.id();
    this.t.automation_decisions.push({ id, user_id: a.p_user_id, broker: run.broker, kind: 'resolve_held_run', actor: 'owner', follows: null, run_id: run.id,
      reason_code: /^[a-z][a-z0-9_]{0,63}$/.test(run.error_code ?? '') ? run.error_code : 'held', note: String(a.p_note).trim(), details: a.p_details ?? {},
      created_at: new Date(this.nowMs).toISOString() });
    return { data: id, error: null };
  }
  /** Step 4: the chain rules of automation_decisions (unique successor and first link; alternation), simulated. */
  decisionRule(it: Row): Err | null {
    const rows = this.t.automation_decisions;
    if (it.kind === 'resolve_held_run') return null;
    if (it.follows == null) {
      if (it.kind !== 'pause') return { code: '23514', message: 'first decision must be a pause' };
      if (rows.some((r) => r.follows == null && r.kind !== 'resolve_held_run' && r.user_id === it.user_id && r.broker === it.broker)) return { code: '23505', message: 'one root' };
      return null;
    }
    if (rows.some((r) => r.follows === it.follows)) return { code: '23505', message: 'one successor' };
    const prev = rows.find((r) => r.id === it.follows);
    if (!prev || prev.user_id !== it.user_id || prev.broker !== it.broker || prev.kind === it.kind || prev.kind === 'resolve_held_run') return { code: '23514', message: 'chain' };
    return null;
  }
  /** Deep copy of every table, for before/after comparisons. */
  snapshot(): string { return JSON.stringify(this.t); }
}

class FakeQuery {
  op = 'select';
  filters: ((r: Row) => boolean)[] = [];
  payload: any;
  options: any;
  returning = false;
  rng: [number, number] | null = null;
  mode: 'many' | 'maybe' | 'one' = 'many';
  /** The same query on a real postgrest-js builder, only to measure its URL (never sent). */
  private shadow: Shadow | null;
  constructor(private db: FakeDb, private table: string) {
    this.shadow = db.urlLimit === null ? null
      : new PostgrestClient('http://127.0.0.1:54321/rest/v1').from(table) as unknown as Shadow;
  }
  private sh(m: string, ...a: unknown[]) { if (this.shadow) this.shadow = this.shadow[m](...a); return this; }
  select(...a: unknown[]) { if (this.op !== 'select') this.returning = true; return this.sh('select', ...a); }
  insert(p: any) { this.op = 'insert'; this.payload = p; return this.sh('insert', p); }
  upsert(p: any, o: any) { this.op = 'upsert'; this.payload = p; this.options = o; return this.sh('upsert', p, o); }
  update(p: any) { this.op = 'update'; this.payload = p; return this.sh('update', p); }
  delete() { this.op = 'delete'; return this.sh('delete'); }
  eq(c: string, v: any) { this.filters.push((r) => r[c] === v); return this.sh('eq', c, v); }
  in(c: string, vs: any[]) { this.filters.push((r) => vs.includes(r[c])); return this.sh('in', c, vs); }
  lt(c: string, v: any) { this.filters.push((r) => r[c] < v); return this.sh('lt', c, v); }
  gte(c: string, v: any) { this.filters.push((r) => r[c] >= v); return this.sh('gte', c, v); }
  lte(c: string, v: any) { this.filters.push((r) => r[c] <= v); return this.sh('lte', c, v); }
  not(c: string, op: 'is', v: null) { this.filters.push((r) => r[c] != null); return this.sh('not', c, op, v); }
  is(c: string, v: null) { this.filters.push((r) => r[c] == null); return this.sh('is', c, v); }
  overlaps(c: string, vs: any[]) { this.filters.push((r) => (r[c] ?? []).some((x: any) => vs.includes(x))); return this.sh('overlaps', c, vs); }
  order(...a: unknown[]) { return this.sh('order', ...a); }
  range(a: number, b: number) { this.rng = [a, b]; return this.sh('range', a, b); }
  limit(n: number) { this.rng = [0, n - 1]; return this.sh('limit', n); }
  maybeSingle() { this.mode = 'maybe'; return this.sh('maybeSingle'); }
  single() { this.mode = 'one'; return this.sh('single'); }
  then(res: (v: any) => any, rej?: (e: any) => any) { return this.exec().then(res, rej); }
  private async exec(): Promise<{ data: any; error: Err | null }> {
    if (this.shadow && this.db.urlLimit !== null) {
      const u = this.shadow.url;
      const len = u.pathname.length + u.search.length;
      if (len > this.db.maxUrl) this.db.maxUrl = len;
      if (len > this.db.urlLimit) return { data: null, error: { code: '414', message: 'URI too long' } };
    }
    const err = this.db.fail(this.table, this.op, this.payload);
    if (err) return { data: null, error: err };
    if (this.op !== 'select') this.db.writes.push({ table: this.table, op: this.op });
    const rows = this.db.t[this.table] ?? (this.db.t[this.table] = []);
    if (this.op === 'insert' || this.op === 'upsert') {
      const items = ([] as Row[]).concat(this.payload);
      if (this.table === 'import_runs') {
        for (const it of items) {
          if (rows.some((r) => r.id === it.id)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        }
        for (const it of items) rows.push({ status: 'started', counts: {}, transfer_transaction_ids: [], error_code: null, error_message: null,
          finished_at: null, reconciliation: null, created_at: new Date(this.db.nowMs).toISOString(), ...it });
        return { data: this.returning ? items : null, error: null };
      }
      if (this.table === 'automation_decisions') {
        for (const it of items) {
          const e = this.db.decisionRule(it);
          if (e) return { data: null, error: e };
        }
      }
      const added: Row[] = [];
      for (const it of items) {
        if (this.op === 'upsert' && this.options?.onConflict) {
          const cols = String(this.options.onConflict).split(',');
          if (rows.some((r) => cols.every((c) => r[c] === it[c]))) continue; // ignoreDuplicates
        }
        const row = this.table === 'automation_decisions'
          ? { id: this.db.id(), run_id: null, created_at: new Date(this.db.nowMs + (this.db.seq)).toISOString(), ...it }
          : { id: this.db.id(), ...it };
        rows.push(row);
        added.push(row);
      }
      return { data: this.mode === 'one' ? (added[0] ?? null) : this.returning ? added.map((r) => ({ ...r })) : null, error: null };
    }
    const matched = rows.filter((r) => this.filters.every((f) => f(r)));
    if (this.op === 'update') {
      for (const r of matched) Object.assign(r, JSON.parse(JSON.stringify(this.payload)));
      return { data: this.returning ? matched.map((r) => ({ ...r })) : null, error: null };
    }
    if (this.op === 'delete') {
      this.db.t[this.table] = rows.filter((r) => !matched.includes(r));
      return { data: null, error: null };
    }
    let out = matched.map((r) => JSON.parse(JSON.stringify(r)));
    if (this.rng) out = out.slice(this.rng[0], this.rng[1] + 1);
    if (this.mode === 'many') return { data: out, error: null };
    return { data: out[0] ?? null, error: null };
  }
}
