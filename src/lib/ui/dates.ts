// User-facing dates (standing HoldingsHub UX requirement, 2026-12-18):
// DD-MM-YYYY, and times in UK local time (Europe/London: GMT or BST).
// Pure; safe in client components.

const UK = 'Europe/London';

function parts(d: Date, withTime: boolean): Record<string, string> {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: UK, year: 'numeric', month: '2-digit', day: '2-digit',
    ...(withTime ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' as const } : {}),
  });
  return Object.fromEntries(f.formatToParts(d).map((p) => [p.type, p.value]));
}

/**
 * A calendar date as DD-MM-YYYY. A plain YYYY-MM-DD date is shown as that
 * date (no time zone shift); an instant is shown as its UK date.
 */
export function formatDate(value: string | Date | null | undefined): string {
  if (!value) return '';
  if (typeof value === 'string') {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  }
  const d = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return String(value);
  const p = parts(d, false);
  return `${p.day}-${p.month}-${p.year}`;
}

/** An instant as DD-MM-YYYY HH:mm in UK local time. */
export function formatDateTime(value: string | Date | null | undefined): string {
  if (!value) return '';
  const d = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return String(value);
  const p = parts(d, true);
  return `${p.day}-${p.month}-${p.year} ${p.hour}:${p.minute}`;
}

/** IBKR's own generation time ("YYYY-MM-DD;HH:MM:SS", US Eastern) shown as DD-MM-YYYY HH:mm:ss (labelled by the caller). */
export function formatIbkrLocal(value: string | null | undefined): string {
  if (!value) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})[; ](\d{2}:\d{2}(:\d{2})?)$/.exec(value);
  return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4]}` : value;
}
