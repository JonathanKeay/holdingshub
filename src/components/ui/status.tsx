// Reusable status presentation (standing HoldingsHub UX requirements,
// 2026-12-18): compact tags with meaningful icons, cards, exception cards
// shown only when relevant, collapsible details, and a mobile action bar.
//
// Colours come only from the central theme tokens (globals.css): green for
// success, amber for "needs attention", red for blocked, the brand blue for
// information, and the soft grey for neutral / not run. Icons are
// Lucide (already a dependency). Server-renderable: no state, no effects.

import type { ReactNode } from 'react';
import { CircleCheck, TriangleAlert, Ban, CircleDashed, Info, ChevronRight, type LucideIcon } from 'lucide-react';
import { THEME_BLUE_ACTIVE, THEME_BLUE_DISABLED, THEME_BLUE_CHECKED } from '@/lib/uiColors';

export type Tone = 'ok' | 'attention' | 'blocked' | 'neutral' | 'info';

const TONE_TEXT_BG: Record<Tone, string> = {
  ok: 'text-tgreen bg-tgreen-bg',
  attention: 'text-tamber bg-tamber-bg',
  blocked: 'text-tred bg-tred-bg',
  neutral: 'text-foreground/70 bg-Tsoft-tint',
  info: 'text-brand-text bg-[var(--color-themeblue-bg)]',
};
const TONE_BORDER: Record<Tone, string> = {
  ok: 'border-l-tgreen',
  attention: 'border-l-tamber',
  blocked: 'border-l-tred',
  neutral: 'border-l-Tdivider',
  info: 'border-l-[var(--color-brand-text)]',
};
const TONE_ICON: Record<Tone, LucideIcon> = { ok: CircleCheck, attention: TriangleAlert, blocked: Ban, neutral: CircleDashed, info: Info };

/** A compact status tag: icon + short text. */
export function StatusTag({ tone, icon, children, testId, title }: { tone: Tone; icon?: LucideIcon; children: ReactNode; testId?: string; title?: string }) {
  const Icon = icon ?? TONE_ICON[tone];
  return (
    <span data-testid={testId} title={title} data-tone={tone}
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold whitespace-nowrap ${TONE_TEXT_BG[tone]}`}>
      <Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
      {children}
    </span>
  );
}

/** A count chip: "177 already imported". */
export function CountChip({ count, label, tone = 'neutral', testId }: { count: number; label: string; tone?: Tone; testId?: string }) {
  return (
    <span data-testid={testId} className={`inline-flex items-baseline gap-1 rounded px-2 py-0.5 text-xs ${TONE_TEXT_BG[tone]}`}>
      <span className="font-bold tabular-nums">{count}</span>
      <span>{label}</span>
    </span>
  );
}

/** A plain card. */
export function Card({ title, icon: Icon, aside, children, testId, id }: { title?: ReactNode; icon?: LucideIcon; aside?: ReactNode; children: ReactNode; testId?: string; id?: string }) {
  return (
    <section id={id} data-testid={testId} className="rounded-lg border border-Tdivider bg-background p-3 sm:p-4">
      {(title || aside) && (
        <div className="mb-2 flex items-center justify-between gap-2">
          {title && (
            <h2 className="flex items-center gap-2 text-sm font-semibold">
              {Icon && <Icon aria-hidden className="h-4 w-4 shrink-0 text-brand-text" />}
              {title}
            </h2>
          )}
          {aside}
        </div>
      )}
      {children}
    </section>
  );
}

/** An exception card: shown only when something needs the user. */
export function ExceptionCard({ tone, title, children, actions, testId, id }: { tone: 'attention' | 'blocked'; title: ReactNode; children?: ReactNode; actions?: ReactNode; testId?: string; id?: string }) {
  const Icon = TONE_ICON[tone];
  return (
    <section id={id} data-testid={testId} data-tone={tone} role={tone === 'blocked' ? 'alert' : 'status'}
      className={`rounded-lg border border-Tdivider border-l-4 ${TONE_BORDER[tone]} bg-background p-3 text-sm`}>
      <div className={`flex items-start gap-2 font-semibold ${tone === 'blocked' ? 'text-tred' : 'text-tamber'}`}>
        <Icon aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0">{title}</div>
      </div>
      {children && <div className="mt-1 space-y-1 text-foreground/90">{children}</div>}
      {actions && <div className="mt-3 flex flex-wrap gap-2">{actions}</div>}
    </section>
  );
}

/** Collapsible details (closed by default). */
export function Disclosure({ summary, children, defaultOpen = false, testId }: { summary: ReactNode; children: ReactNode; defaultOpen?: boolean; testId?: string }) {
  return (
    <details data-testid={testId} open={defaultOpen || undefined} className="group border-t border-Tdivider py-2 text-sm">
      <summary className="flex cursor-pointer list-none items-center gap-1 font-medium [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden className="h-4 w-4 shrink-0 transition-transform group-open:rotate-90" />
        {summary}
      </summary>
      <div className="mt-2 space-y-1 pl-5">{children}</div>
    </details>
  );
}

export type StageState = 'pass' | 'fail' | 'not_run' | 'pending';

/**
 * The stages, never conflated: Validated (report checks), Pre-import checks
 * (the automation's projected reconciliation of exactly this report; shown
 * only where it applies), Reconciled (binding reconciliation of stored data)
 * and Imported (shown only when there is something to import, or once done).
 * A stage given as null is not applicable and not shown.
 */
export function StageTags({ validated, projection, reconciled, imported }: { validated: StageState; projection: StageState | null; reconciled: StageState; imported: StageState | null }) {
  const tag = (key: string, state: StageState, labels: Record<StageState, string>) => {
    const tone: Tone = state === 'pass' ? 'ok' : state === 'fail' ? 'blocked' : 'neutral';
    return <StatusTag key={key} tone={tone} testId={`stage-${key}`}>{labels[state]}</StatusTag>;
  };
  return (
    <>
      {tag('validated', validated, { pass: 'Validated', fail: 'Not valid', not_run: 'Not validated', pending: 'Validating' })}
      {projection && tag('projection', projection, { pass: 'Pre-import checks passed', fail: 'Pre-import checks failed', not_run: 'Pre-import checks not run', pending: 'Pre-import checks running' })}
      {tag('reconciled', reconciled, { pass: 'Reconciled', fail: 'Reconciliation failed', not_run: 'Not reconciled', pending: 'Reconciliation pending' })}
      {imported && tag('imported', imported, { pass: 'Imported', fail: 'Not imported', not_run: 'Not imported', pending: 'Importing' })}
    </>
  );
}

export type ButtonKind = 'primary' | 'secondary' | 'quiet' | 'danger';

/** Button classes from the existing theme states. */
export function buttonClass(kind: ButtonKind, disabled = false): string {
  const base = 'inline-flex min-h-10 items-center justify-center gap-2 rounded px-4 py-2 text-sm transition';
  if (disabled) return `${base} ${THEME_BLUE_DISABLED} cursor-not-allowed`;
  if (kind === 'primary') return `${base} ${THEME_BLUE_ACTIVE} hover:brightness-95 active:translate-y-[1px]`;
  if (kind === 'secondary') return `${base} ${THEME_BLUE_CHECKED} border border-[var(--color-themeblue)] hover:bg-[var(--color-themeblue-bg)]`;
  if (kind === 'danger') return `${base} font-bold text-tred border border-tred bg-background hover:bg-tred-bg`;
  return `${base} text-foreground/70 hover:text-foreground`;
}

/** The main action, pinned to the bottom of the screen on a phone; inline on wider screens. */
export function ActionBar({ children, hint, testId }: { children: ReactNode; hint?: ReactNode; testId?: string }) {
  return (
    <div data-testid={testId}
      className="sticky bottom-0 z-10 -mx-4 mt-4 border-t border-Tdivider bg-background/95 px-4 py-3 backdrop-blur sm:static sm:mx-0 sm:border-0 sm:bg-transparent sm:px-0">
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">{children}</div>
      {hint && <p className="mt-2 text-xs text-foreground/70">{hint}</p>}
    </div>
  );
}

/** A short "label: value" line for details. */
export function DetailLine({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap gap-x-2">
      <span className="text-foreground/60">{label}</span>
      <span className="min-w-0 break-words">{children}</span>
    </div>
  );
}
