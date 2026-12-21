import type { AssetSymbol, MacroEvent } from './types';

const INDEX_SYMBOLS = new Set<AssetSymbol>(['US100', 'DJ30', 'US500']);

/**
 * Frozen standard deviation of (actual − consensus) per release, in the feed's units, from
 * typical post-2015 surprise sizes. Fixed before any v8 outcome was recorded: changing a
 * value changes what a surprise is, so bump FORECAST_VERSION_V8 with it.
 */
export const SURPRISE_STD: Readonly<Record<string, number>> = Object.freeze({
  'CPI m/m': 0.1,
  'Core CPI m/m': 0.1,
  'Non-Farm Employment Change': 55,
  'Unemployment Rate': 0.1,
  'Retail Sales m/m': 0.4,
  'PPI m/m': 0.2,
  'Core PCE Price Index m/m': 0.08,
  'Unemployment Claims': 12,
});

/** Standardized surprise, rounded to 0.01; null when the release has no frozen standard deviation. */
export function surpriseZ(title: string, actual: number, estimate: number): number | null {
  const std = Object.hasOwn(SURPRISE_STD, title) ? SURPRISE_STD[title] : undefined;
  if (!std || !Number.isFinite(actual) || !Number.isFinite(estimate)) return null;
  const z = Math.round(((actual - estimate) / std) * 100) / 100;
  return Object.is(z, -0) ? 0 : z;
}

/**
 * A report of the asset's own price move ("Gold rallies to highs", "Nasdaq falls"). The
 * classifier tags index moves as both asset_sentiment and symbol-specific risk mood.
 */
export function isPriceRecap(event: Pick<MacroEvent, 'category' | 'symbol'>): boolean {
  return event.category === 'asset_sentiment' || (event.category === 'risk_sentiment' && !!event.symbol && INDEX_SYMBOLS.has(event.symbol));
}

/**
 * Standardized surprise of a verified release (series id "release:US:<calendar title>"), or null
 * when the release has no archived consensus or no frozen standard deviation.
 */
export function releaseSurpriseZ(event: Pick<MacroEvent, 'seriesId' | 'releaseEvidence'>): number | null {
  const evidence = event.releaseEvidence;
  const title = /^release:[A-Z]{2}:(.+)$/.exec(event.seriesId ?? '')?.[1];
  return evidence && title ? surpriseZ(title, evidence.actual, evidence.estimate) : null;
}
