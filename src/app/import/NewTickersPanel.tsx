'use client';

// The import page's "New Tickers" confirmation block, shared by the
// HoldingsHub CSV import and the broker report import (batch 2d). Moved
// unchanged from src/app/import/page.tsx: same markup, same behaviour,
// including the manual-currency rule in src/lib/importConfirmSelection.ts.

import type { Dispatch, SetStateAction } from 'react';
import { ISO_CURRENCY_CODES } from '../../lib/manualAssetMetadata';
import { withCurrencySelected } from '../../lib/importConfirmSelection';

const CURRENCY_OPTIONS = Array.from(ISO_CURRENCY_CODES).sort();

export type NewTickerInfo = {
  ticker: string;
  name?: string | null;
  currency?: string | null;
  needsManualCurrency?: boolean;
};

export type ManualMeta = Record<string, { currency: string; name: string }>;

export default function NewTickersPanel({
  newTickers,
  confirmedTickers,
  setConfirmedTickers,
  manualMeta,
  setManualMeta,
}: {
  newTickers: NewTickerInfo[];
  confirmedTickers: Record<string, boolean>;
  setConfirmedTickers: Dispatch<SetStateAction<Record<string, boolean>>>;
  manualMeta: ManualMeta;
  setManualMeta: Dispatch<SetStateAction<ManualMeta>>;
}) {
  return (
            <div className="mt-4">
              <h3 className="font-semibold mb-1">New Tickers: (please tick to confirm addition)</h3>
              <ul className="list-none pl-2 space-y-2">
                {newTickers.map(({ ticker, name, needsManualCurrency }) => (
                  <li key={ticker}>
                    <div className="flex items-center space-x-2">
                      <input
                        type="checkbox"
                        checked={confirmedTickers[ticker] || false}
                        onChange={(e) =>
                          setConfirmedTickers((prev) => ({
                            ...prev,
                            [ticker]: e.target.checked,
                          }))
                        }
                      />
                      <label>{ticker} {name && <span className="text-sm text-foreground/60">({name})</span>}</label>
                    </div>

                    {needsManualCurrency && (
                      <div className="mt-1 ml-6 p-3 bg-yellow-50 border border-yellow-200 rounded text-sm">
                        <div className="mb-2 text-foreground/80">
                          {ticker} is genuinely new, but automatic lookup couldn&apos;t determine its currency.
                          Select its currency below to confirm {ticker} for import.
                        </div>
                        <div className="flex items-end gap-3 flex-wrap">
                          <label className="text-sm text-foreground/60">
                            <span className="block mb-1">Currency</span>
                            <select
                              className="border p-2 rounded bg-background text-foreground"
                              value={manualMeta[ticker]?.currency || ''}
                              onChange={(e) => {
                                const currency = e.target.value;
                                setManualMeta((prev) => ({
                                  ...prev,
                                  [ticker]: { ...prev[ticker], currency, name: prev[ticker]?.name || '' },
                                }));
                                // Selecting a currency confirms the ticker too — see
                                // src/lib/importConfirmSelection.ts for why (this is
                                // the fix for the 2026-09-14 SHOP DEV acceptance-test
                                // failure).
                                setConfirmedTickers((prev) => withCurrencySelected(prev, ticker, currency));
                              }}
                            >
                              <option value="">-- select --</option>
                              {CURRENCY_OPTIONS.map((code) => (
                                <option key={code} value={code}>{code}</option>
                              ))}
                            </select>
                          </label>
                          <label className="text-sm text-foreground/60">
                            <span className="block mb-1">Name (optional)</span>
                            <input
                              type="text"
                              className="border p-2 rounded bg-background text-foreground"
                              value={manualMeta[ticker]?.name || ''}
                              onChange={(e) =>
                                setManualMeta((prev) => ({
                                  ...prev,
                                  [ticker]: { currency: prev[ticker]?.currency || '', name: e.target.value },
                                }))
                              }
                            />
                          </label>
                        </div>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
  );
}
