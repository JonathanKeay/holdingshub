// Recording acknowledgements (broker ingestion step 2, batch 2c;
// docs/BROKER-INGESTION-DESIGN.md §9, §16).
//
// Broker-neutral, server-side only (service-role client). The caller (a broker
// module) rebuilds the report's rows from the stored report and loads the
// planning context; this module checks and records.
//
// Rules (each pinned by tests):
//   - The plan is recomputed from current data, with the acknowledgements
//     already in force, and must have exactly the fingerprint of the preview
//     the user reviewed. Otherwise nothing is recorded (stale_preview).
//   - Only items that are OPEN review items of that plan can be acknowledged:
//     a report row whose outcome is review, or an existing-side review item.
//   - A near match can be acknowledged together with the existing transaction
//     it was matched against ("already recorded"): both keys are recorded,
//     bound to both rows' values.
//   - Every record is bound to the reviewed financial values (ackBinding.ts),
//     so it can never apply to values that change afterwards, including a
//     change made between this check and the insert.
//   - All records are written by one statement: all or none. Recording the
//     same acknowledgement again changes nothing.
//   - A note is required.
//
// Atomicity: the re-check and the insert are two requests; the database
// offers no acknowledgement function to do both under the owner lock, and
// this batch adds no migration. The value binding makes the gap harmless: an
// acknowledgement recorded against values that changed in the gap never applies.

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  planWithAcknowledgements, sideIndex, bindingHash, encodeBoundAck,
  type StoredAcknowledgement,
} from '@/lib/ingest/ackBinding';
import { EXISTING_ACK_PREFIX, type PlanInput } from '@/lib/ingest/plan';

export type AcknowledgementItem = {
  portfolioId: string;
  /** The review item's key: a report row's source key, or an existing-side item's ack key. */
  key: string;
  /** Near match only: also acknowledge the existing transaction it was matched against, as already recording it. */
  withExisting?: boolean;
};

export type AcknowledgementResult = {
  status: 'recorded' | 'refused';
  code: string | null;
  message: string;
  /** The keys recorded (or already recorded), each with the rows it is bound to. */
  recorded?: { portfolio_id: string; key: string; sides: string[] }[];
};

export const MAX_ACK_ITEMS = 200;
export const MAX_NOTE_LENGTH = 1000;

const refused = (code: string, message: string): AcknowledgementResult =>
  ({ status: 'refused', code, message: `${message} Nothing was recorded.` });

export async function recordAcknowledgements(args: {
  supabase: SupabaseClient;
  /** The plan input exactly as the preview built it (acknowledgedKeys are ignored and resolved from `stored`). */
  input: PlanInput;
  stored: StoredAcknowledgement[];
  approvedFingerprint: string;
  items: AcknowledgementItem[];
  note: string;
}): Promise<AcknowledgementResult> {
  const note = typeof args.note === 'string' ? args.note.trim() : '';
  if (!note) return refused('note_required', 'A note explaining how the item was handled is required.');
  if (note.length > MAX_NOTE_LENGTH) return refused('note_too_long', `The note is longer than ${MAX_NOTE_LENGTH} characters.`);
  if (!Array.isArray(args.items) || args.items.length === 0) return refused('no_items', 'No items were given.');
  if (args.items.length > MAX_ACK_ITEMS) return refused('too_many_items', `At most ${MAX_ACK_ITEMS} items can be acknowledged at once.`);
  const seen = new Set<string>();
  for (const it of args.items) {
    const k = `${it?.portfolioId}\u0000${it?.key}`;
    if (typeof it?.portfolioId !== 'string' || typeof it?.key !== 'string' || it.key === '' || seen.has(k)) {
      return refused('invalid_items', 'An item is incomplete or given twice.');
    }
    seen.add(k);
  }

  // Re-check: the reviewed plan, from current data.
  const { plan } = planWithAcknowledgements(args.input, args.stored);
  if (!args.approvedFingerprint || plan.fingerprint !== args.approvedFingerprint) {
    return refused('stale_preview', 'The data has changed since the preview, so its review items may no longer apply. Preview again.');
  }
  const index = sideIndex(args.input, plan);

  const records: { portfolio_id: string; key: string; sides: string[] }[] = [];
  for (const it of args.items) {
    const row = plan.rows.find((r) => r.sourceKey === it.key && r.portfolio_id === it.portfolioId && r.outcome === 'review');
    if (row) {
      const sides = [`report:${it.key}`, ...(row.transactionId ? [`tx:${row.transactionId}`] : [])];
      records.push({ portfolio_id: it.portfolioId, key: it.key, sides });
      if (it.withExisting) {
        if (row.reason !== 'near_match' || !row.transactionId) {
          return refused('invalid_pairing', `${it.key}: only a near match can be acknowledged together with its existing transaction.`);
        }
        records.push({ portfolio_id: it.portfolioId, key: `${EXISTING_ACK_PREFIX}${row.transactionId}`, sides });
      }
      continue;
    }
    const ex = plan.existingReview.find((e) => e.ackKey === it.key && e.portfolio_id === it.portfolioId);
    if (ex && !it.withExisting) {
      records.push({ portfolio_id: it.portfolioId, key: it.key, sides: [`tx:${ex.transactionId}`] });
      continue;
    }
    return refused('not_open_review_item', `${it.key}: not an open review item of this preview.`);
  }

  const rows: { portfolio_id: string; source_key: string; note: string }[] = [];
  for (const r of records) {
    const idx = index.get(r.portfolio_id);
    const sides = r.sides.map((ref) => ({ ref, row: idx?.get(ref) }));
    if (sides.some((s) => !s.row)) return refused('binding_failed', `${r.key}: a reviewed row could not be found.`);
    const hash = bindingHash(r.portfolio_id, sides as { ref: string; row: NonNullable<(typeof sides)[number]['row']> }[]);
    rows.push({ portfolio_id: r.portfolio_id, source_key: encodeBoundAck({ key: r.key, sides: r.sides, hash }), note });
  }
  const unique = [...new Map(rows.map((r) => [`${r.portfolio_id}\u0000${r.source_key}`, r])).values()];

  const { error } = await args.supabase.from('import_acknowledgements')
    .upsert(unique, { onConflict: 'portfolio_id,source_key', ignoreDuplicates: true });
  if (error) return refused('write_failed', `The acknowledgements could not be recorded (${error.message}).`);
  return {
    status: 'recorded', code: null,
    message: `${unique.length} acknowledgement(s) recorded, each bound to the values reviewed. Preview again to continue.`,
    recorded: records.map((r) => ({ portfolio_id: r.portfolio_id, key: r.key, sides: [...r.sides].sort() })),
  };
}
