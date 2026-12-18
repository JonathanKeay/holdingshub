'use client';

// Exception-only status banner for broker automation (broker ingestion step 4,
// Step 4). Renders nothing unless something needs the user: a held import, a
// paused automation, a failed final attempt, or an overdue reconciliation
// (three business days; weekends and UK/US market holidays excluded). The
// server decides what counts and shows the automation's exceptions only to
// its owner. Hidden on the import page itself, which shows the full cards.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Ban, TriangleAlert, ChevronRight } from 'lucide-react';
import { exceptionText, type BannerException } from '@/lib/ingest/automationView';

export function BannerView({ exceptions }: { exceptions: BannerException[] }) {
  if (exceptions.length === 0) return null;
  const blocked = exceptions.some((e) => e.tone === 'blocked');
  const Icon = blocked ? Ban : TriangleAlert;
  return (
    <Link href="/import" data-testid="automation-banner" role={blocked ? 'alert' : 'status'}
      className={`flex items-start gap-2 border-b border-Tdivider px-4 py-2 text-sm ${blocked ? 'bg-tred-bg text-tred' : 'bg-tamber-bg text-tamber'}`}>
      <Icon aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1">{exceptions.map((e) => exceptionText(e)).join(' ')}</span>
      <ChevronRight aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
    </Link>
  );
}

export default function AutomationBanner() {
  const pathname = usePathname();
  const [exceptions, setExceptions] = useState<BannerException[]>([]);
  useEffect(() => {
    let cancelled = false;
    if (pathname === '/import' || pathname === '/login') { setExceptions([]); return; }
    fetch('/api/import-automation?view=banner', { cache: 'no-store' })
      .then(async (r) => (r.ok ? r.json() : { exceptions: [] }))
      .then((b) => { if (!cancelled) setExceptions(Array.isArray(b?.exceptions) ? b.exceptions : []); })
      .catch(() => { if (!cancelled) setExceptions([]); });
    return () => { cancelled = true; };
  }, [pathname]);
  return <BannerView exceptions={exceptions} />;
}
