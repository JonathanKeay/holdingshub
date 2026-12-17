// In-memory stand-in for the Supabase client, for the batch 2c unit tests
// (no real database). Extends the batch 3b fake (tests/ingest/commit.spec.ts)
// with upsert, range filters and generated ids. Its ingest_commit is a
// faithful-enough simulation; the real one is exercised by tests/db/ checks.

type Row = Record<string, any>;
export type Err = { code: string; message: string };

export class FakeDb {
  t: Record<string, Row[]> = {
    portfolios: [], transactions: [], transfers: [], import_runs: [], import_acknowledgements: [],
    assets: [], asset_aliases: [], fx_rates: [],
  };
  nowMs = Date.parse('2026-04-02T12:00:00Z');
  /** Return an error for a (table, op) to simulate a failure. */
  fail: (table: string, op: string, payload?: any) => Err | null = () => null;
  rpcCalls: any[] = [];
  writes: { table: string; op: string }[] = [];
  /** Optional change to the rows ingest_commit stores (to simulate a commit that stored something else). */
  tamper: ((r: Row) => Row) | null = null;
  seq = 0;
  id(): string { return `00000000-0000-0000-0000-${String(++this.seq).padStart(12, '0')}`; }
  client(): any {
    return {
      from: (table: string) => new FakeQuery(this, table),
      rpc: (name: string, args: any) => {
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
  constructor(private db: FakeDb, private table: string) {}
  select() { if (this.op !== 'select') this.returning = true; return this; }
  insert(p: any) { this.op = 'insert'; this.payload = p; return this; }
  upsert(p: any, o: any) { this.op = 'upsert'; this.payload = p; this.options = o; return this; }
  update(p: any) { this.op = 'update'; this.payload = p; return this; }
  delete() { this.op = 'delete'; return this; }
  eq(c: string, v: any) { this.filters.push((r) => r[c] === v); return this; }
  in(c: string, vs: any[]) { this.filters.push((r) => vs.includes(r[c])); return this; }
  lt(c: string, v: any) { this.filters.push((r) => r[c] < v); return this; }
  gte(c: string, v: any) { this.filters.push((r) => r[c] >= v); return this; }
  lte(c: string, v: any) { this.filters.push((r) => r[c] <= v); return this; }
  not(c: string, _op: 'is', _v: null) { this.filters.push((r) => r[c] != null); return this; }
  is(c: string, _v: null) { this.filters.push((r) => r[c] == null); return this; }
  overlaps(c: string, vs: any[]) { this.filters.push((r) => (r[c] ?? []).some((x: any) => vs.includes(x))); return this; }
  order() { return this; }
  range(a: number, b: number) { this.rng = [a, b]; return this; }
  maybeSingle() { this.mode = 'maybe'; return this; }
  single() { this.mode = 'one'; return this; }
  then(res: (v: any) => any, rej?: (e: any) => any) { return this.exec().then(res, rej); }
  private async exec(): Promise<{ data: any; error: Err | null }> {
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
      const added: Row[] = [];
      for (const it of items) {
        if (this.op === 'upsert' && this.options?.onConflict) {
          const cols = String(this.options.onConflict).split(',');
          if (rows.some((r) => cols.every((c) => r[c] === it[c]))) continue; // ignoreDuplicates
        }
        const row = { id: this.db.id(), ...it };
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
