// Recorded automation decisions (broker ingestion step 4, Step 4;
// docs/BROKER-INGESTION-DESIGN.md §17; migration 20261221090000).
//
// Broker-neutral access to public.automation_decisions: the pause chain
// (pause, resume, pause, ... per owner and broker; the latest link is the
// current state) and held-run resolutions. Server-side only (service role).
// The table is add-only and each decision names the one it follows, so a
// decision based on an out-of-date view is refused by the database (two
// successors of one decision are impossible); this module turns that refusal
// into a 'changed' result. No verification happens here: callers verify
// first (ibkrAutomationControl.ts) and record the evidence in `details`.

import type { SupabaseClient } from '@supabase/supabase-js';

export type AutomationBroker = 'IBKR' | 'T212';

export type Decision = {
  id: string;
  user_id: string;
  broker: string;
  kind: 'pause' | 'resume' | 'resolve_held_run';
  actor: 'job' | 'owner';
  follows: string | null;
  run_id: string | null;
  reason_code: string;
  note: string | null;
  details: Record<string, unknown>;
  created_at: string;
};

export type PauseState = {
  /** The latest pause or resume (the chain's last link), or null when there has never been a pause. */
  head: Decision | null;
  /** The pause in force, or null when automation is not paused. */
  paused: Decision | null;
};

export class DecisionError extends Error {
  constructor(public code: 'read_failed' | 'write_failed' | 'invalid', message: string) {
    super(message);
    this.name = 'DecisionError';
  }
}

const COLUMNS = 'id, user_id, broker, kind, actor, follows, run_id, reason_code, note, details, created_at';
const REASON_RE = /^[a-z][a-z0-9_]{0,63}$/;
export const NOTE_MAX = 1000;

/**
 * Validates a note: trimmed, 1 to 1000 characters. Returns the trimmed note
 * or null when it is not acceptable. `required: false` allows no note.
 */
export function cleanNote(note: unknown, required: boolean): string | null | undefined {
  if (note === undefined || note === null || (typeof note === 'string' && note.trim() === '')) return required ? undefined : null;
  if (typeof note !== 'string') return undefined;
  const t = note.trim();
  return t.length >= 1 && t.length <= NOTE_MAX ? t : undefined;
}

/** Every pause and resume of this owner and broker, oldest first. */
async function chain(sb: SupabaseClient, userId: string, broker: AutomationBroker): Promise<Decision[]> {
  const { data, error } = await sb.from('automation_decisions').select(COLUMNS)
    .eq('user_id', userId).eq('broker', broker).in('kind', ['pause', 'resume']).order('created_at', { ascending: true }).order('id', { ascending: true });
  if (error || !Array.isArray(data)) throw new DecisionError('read_failed', `The automation decisions could not be read${error ? ` (${error.message})` : ''}.`);
  return data as Decision[];
}

/**
 * The current pause state, by following the chain from its first link (not
 * by time): the database guarantees one first link and one successor each.
 */
export async function readPauseState(sb: SupabaseClient, userId: string, broker: AutomationBroker): Promise<PauseState> {
  const rows = await chain(sb, userId, broker);
  const next = new Map(rows.filter((r) => r.follows).map((r) => [r.follows as string, r]));
  let head: Decision | null = rows.find((r) => r.follows === null) ?? null;
  let guard = 0;
  while (head && next.has(head.id)) {
    head = next.get(head.id)!;
    if (++guard > rows.length) throw new DecisionError('invalid', 'The automation decision chain is not linear.');
  }
  return { head, paused: head?.kind === 'pause' ? head : null };
}

/**
 * Every reconciling item approved with a resume (details.approvedItems), in
 * chain order, with the decision's time. Items are returned as stored; the
 * broker's reconciliation module validates their shape.
 */
export async function readApprovedItems(sb: SupabaseClient, userId: string, broker: AutomationBroker): Promise<{ decisionId: string; approvedAt: string; item: unknown }[]> {
  const rows = await chain(sb, userId, broker);
  const out: { decisionId: string; approvedAt: string; item: unknown }[] = [];
  for (const r of rows) {
    if (r.kind !== 'resume') continue;
    const items = (r.details as { approvedItems?: unknown })?.approvedItems;
    if (!Array.isArray(items)) continue;
    for (const item of items) out.push({ decisionId: r.id, approvedAt: r.created_at, item });
  }
  return out;
}

export type DecisionWrite =
  | { ok: true; decision: Decision }
  | { ok: false; code: 'changed' | 'not_paused' | 'already_paused' | 'invalid' | 'write_failed'; message: string };

const CHANGED: DecisionWrite = { ok: false, code: 'changed', message: 'The automation state changed meanwhile. Nothing was recorded; review it again.' };

async function insertLink(sb: SupabaseClient, row: Omit<Decision, 'id' | 'created_at' | 'run_id'>): Promise<DecisionWrite> {
  const { data, error } = await sb.from('automation_decisions').insert(row).select(COLUMNS).single();
  if (error) {
    // 23505: another decision already follows the same link; 23514: the chain moved on (alternation).
    if (error.code === '23505' || error.code === '23514') return CHANGED;
    return { ok: false, code: 'write_failed', message: `The decision could not be recorded (${error.message}).` };
  }
  return { ok: true, decision: data as Decision };
}

/**
 * Records a pause (by the job or the owner). `expectedHeadId` is the chain
 * link the caller saw (null: none); if the chain has moved on, nothing is
 * recorded.
 */
export async function recordPause(sb: SupabaseClient, input: {
  userId: string; broker: AutomationBroker; actor: 'job' | 'owner'; reasonCode: string; note?: string | null;
  details?: Record<string, unknown>; expectedHeadId: string | null;
}): Promise<DecisionWrite> {
  if (!REASON_RE.test(input.reasonCode)) return { ok: false, code: 'invalid', message: 'Invalid reason code.' };
  const note = cleanNote(input.note, false);
  if (note === undefined) return { ok: false, code: 'invalid', message: `A note must be 1 to ${NOTE_MAX} characters.` };
  const state = await readPauseState(sb, input.userId, input.broker);
  if ((state.head?.id ?? null) !== input.expectedHeadId) return CHANGED;
  if (state.paused) return { ok: false, code: 'already_paused', message: 'Automation is already paused.' };
  return insertLink(sb, {
    user_id: input.userId, broker: input.broker, kind: 'pause', actor: input.actor, follows: state.head?.id ?? null,
    reason_code: input.reasonCode, note, details: input.details ?? {},
  });
}

/**
 * Records the owner's resume of exactly the pause they reviewed, with a note.
 * Approved items, if any, are part of the same row (atomic with the resume).
 * The caller must have verified that resuming is safe (current data, latest
 * reports) and passes that evidence in `details`.
 */
export async function recordResume(sb: SupabaseClient, input: {
  userId: string; broker: AutomationBroker; pauseId: string; reasonCode: string; note: unknown; details: Record<string, unknown>;
}): Promise<DecisionWrite> {
  if (!REASON_RE.test(input.reasonCode)) return { ok: false, code: 'invalid', message: 'Invalid reason code.' };
  const note = cleanNote(input.note, true);
  if (!note) return { ok: false, code: 'invalid', message: `A note of 1 to ${NOTE_MAX} characters is required to resume.` };
  const state = await readPauseState(sb, input.userId, input.broker);
  if (!state.paused) return { ok: false, code: 'not_paused', message: 'Automation is not paused.' };
  if (state.paused.id !== input.pauseId) return CHANGED;
  return insertLink(sb, {
    user_id: input.userId, broker: input.broker, kind: 'resume', actor: 'owner', follows: state.paused.id,
    reason_code: input.reasonCode, note, details: input.details,
  });
}

/** Resolves a held run and records the decision in one database transaction (resolve_held_run). */
export async function recordHeldRunResolution(sb: SupabaseClient, input: {
  userId: string; runId: string; note: unknown; details: Record<string, unknown>;
}): Promise<{ ok: true; decisionId: string } | { ok: false; code: 'invalid' | 'changed' | 'write_failed'; message: string }> {
  const note = cleanNote(input.note, true);
  if (!note) return { ok: false, code: 'invalid', message: `A note of 1 to ${NOTE_MAX} characters is required.` };
  const { data, error } = await sb.rpc('resolve_held_run', { p_user_id: input.userId, p_run_id: input.runId, p_note: note, p_details: input.details });
  if (error) {
    if (error.code === '23514' || error.code === 'P0002') return { ok: false, code: 'changed', message: 'The run is no longer held for this owner. Nothing was recorded.' };
    return { ok: false, code: 'write_failed', message: `The resolution could not be recorded (${error.message}).` };
  }
  if (typeof data !== 'string') return { ok: false, code: 'write_failed', message: 'The resolution was not confirmed by the database.' };
  return { ok: true, decisionId: data };
}
