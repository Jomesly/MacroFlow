import type { MacroEvent } from './types';

export interface IntradayBar {
  openTime: string;
  closeTime: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface PriceDataset {
  schemaVersion: 1;
  instrument: string;
  provider: string;
  intervalMinutes: number;
  fetchedAt: string;
  bars: IntradayBar[];
}

export function validBar(bar: IntradayBar): boolean {
  return Number.isFinite(Date.parse(bar.openTime)) && Number.isFinite(Date.parse(bar.closeTime))
    && Date.parse(bar.closeTime) > Date.parse(bar.openTime)
    && [bar.open, bar.high, bar.low, bar.close].every(value => Number.isFinite(value) && value > 0)
    && bar.high >= Math.max(bar.open, bar.close, bar.low) && bar.low <= Math.min(bar.open, bar.close);
}

/** Reject datasets whose timing cannot support executable intraday validation. */
export function priceDatasetIssues(dataset: PriceDataset): string[] {
  const issues: string[] = [];
  if (dataset.schemaVersion !== 1 || !Number.isFinite(dataset.intervalMinutes) || dataset.intervalMinutes <= 0 || dataset.intervalMinutes > 60) issues.push('Invalid intraday schema or interval');
  if (!dataset.bars.length || dataset.bars.some(bar => !validBar(bar))) issues.push('Missing or invalid OHLC bars');
  if (new Set(dataset.bars.map(bar => Date.parse(bar.openTime))).size !== dataset.bars.length) issues.push('Duplicate bar timestamps');
  if (['GBPUSD', 'USDJPY', 'XAUUSD'].includes(dataset.instrument) && dataset.bars.some(bar => {
    const time = new Date(bar.openTime);
    return time.getUTCDay() === 6 && time.getUTCHours() >= 6 && time.getUTCHours() < 18;
  })) issues.push('Weekend FX/metal quotes have no verified executable session');
  return issues;
}

/** Single source of the market-confirmation thresholds used by live and replay scoring. */
export function classifyDxyMove(change: number): 'strong' | 'weak' | null {
  return change >= 0.2 ? 'strong' : change <= -0.2 ? 'weak' : null;
}
export function classifyYieldMove(change: number): 'rising' | 'falling' | null {
  return change >= 0.03 ? 'rising' : change <= -0.03 ? 'falling' : null;
}

/** Hours back to the comparison bar in the v8 rolling baseline. */
export const ROLLING_BASELINE_HOURS = 6;
/** 10-year note futures move against yields; about 6.7 years of duration turns a price % into yield pp. */
export const ZN_DURATION_YEARS = 6.7;
/** No hour moves 10-year note futures 2%: a jump that size is a contract roll or a bad print. */
export const ZN_MAX_HOURLY_MOVE = 0.02;

export type MarketBaseline = 'prior-utc-day' | 'rolling-6h';
/** DXY and the cash 10-year yield (^TNX), plus optional 10-year note futures (ZN=F). */
export type MarketInstrument = 'DXY' | 'US10Y' | 'ZN';

interface Observation { latest: IntradayBar; prior: IntradayBar }

/** The latest completed bar and its comparison bar, or null when the data cannot support one. */
function observe(dataset: PriceDataset | undefined, instrument: MarketInstrument, asOf: string, baseline: MarketBaseline,
  maxHourlyMove?: number): Observation | null {
  if (!dataset || dataset.instrument !== instrument) return null;
  // Integrity is judged only on bars known at asOf, so later archive rows cannot change an earlier prediction.
  const known = dataset.bars.filter(bar => Date.parse(bar.closeTime) <= Date.parse(asOf));
  if (priceDatasetIssues({ ...dataset, bars: known }).length) return null;
  const bars = known.slice().sort((a, b) => a.closeTime.localeCompare(b.closeTime));
  const latest = bars.at(-1);
  if (!latest || Date.parse(asOf) - Date.parse(latest.closeTime) >= 4 * 3_600_000) return null;
  // v7 compared with the prior UTC day's last bar: at 01:00 UTC that is a one-hour move, at 21:00
  // a 21-hour move. v8 compares with the bar six hours earlier in every session.
  const prior = baseline === 'rolling-6h'
    ? bars.findLast(bar => Date.parse(bar.closeTime) <= Date.parse(latest.closeTime) - ROLLING_BASELINE_HOURS * 3_600_000)
    : bars.findLast(bar => bar.openTime.slice(0, 10) < latest.openTime.slice(0, 10));
  if (!prior || Date.parse(latest.closeTime) - Date.parse(prior.closeTime) > 4 * 86_400_000) return null;
  if (maxHourlyMove !== undefined) {
    const window = bars.filter(bar => bar.closeTime >= prior.closeTime && bar.closeTime <= latest.closeTime);
    const jump = window.some((bar, i) => Math.abs(bar.close / bar.open - 1) > maxHourlyMove
      || (i > 0 && Math.abs(bar.close / window[i - 1].close - 1) > maxHourlyMove));
    if (jump) return null;
  }
  return { latest, prior };
}

/** Round away float noise (3.97 - 4 = -0.0299...) so moves exactly at a threshold classify as that move. */
const round6 = (value: number) => Math.round(value * 1e6) / 1e6;

/**
 * Completed-bar market confirmation, identical in live and replay. v7 (the default) compares
 * DXY and the cash 10-year yield with the prior UTC session. v8 passes `rolling-6h` and a ZN=F
 * dataset: the futures trade 23 hours a day, so London and Asia sessions keep a live yield read,
 * and the cash index is used only when the futures series is missing, stale, or shows a roll jump.
 */
export function buildMarketEvents(datasets: Partial<Record<MarketInstrument, PriceDataset>>, asOf: string,
  options: { baseline?: MarketBaseline } = {}): MacroEvent[] {
  const baseline = options.baseline ?? 'prior-utc-day';
  const versus = baseline === 'rolling-6h' ? `versus ${ROLLING_BASELINE_HOURS} h earlier` : 'versus prior UTC session';
  const expiresAt = (bar: IntradayBar) => new Date(Date.parse(bar.closeTime) + 4 * 3_600_000).toISOString();
  const events: MacroEvent[] = [];

  const dxy = observe(datasets.DXY, 'DXY', asOf, baseline);
  if (dxy) {
    const { latest, prior } = dxy;
    const change = round6((latest.close / prior.close - 1) * 100);
    events.push({ id: `market:DXY:${latest.closeTime}`, seriesId: 'DXY', category: 'dollar_strength', value: classifyDxyMove(change) ?? 'neutral',
      title: `DXY: ${change >= 0 ? '+' : ''}${change.toFixed(2)}% ${versus}`,
      description: `Completed hourly observation ${latest.closeTime}. Current: ${latest.close.toFixed(2)}, Previous Close: ${prior.close.toFixed(2)} (${change.toFixed(2)}%)`,
      timestamp: latest.closeTime, impact: 'medium', country: 'US', sourceName: datasets.DXY!.provider, evidenceType: 'market', expiresAt: expiresAt(latest) });
  }

  const futures = observe(datasets.ZN, 'ZN', asOf, baseline, ZN_MAX_HOURLY_MOVE);
  if (futures) {
    const { latest, prior } = futures;
    const pricePercent = round6((latest.close / prior.close - 1) * 100);
    // Note prices fall as yields rise: -0.20% in price is about +0.03 pp in yield.
    const change = round6(-pricePercent / ZN_DURATION_YEARS);
    events.push({ id: `market:US10Y:${latest.closeTime}`, seriesId: 'US10Y', category: 'yields', value: classifyYieldMove(change) ?? 'neutral',
      title: `US10Y (ZN=F futures): ${change >= 0 ? '+' : ''}${change.toFixed(2)} pp implied ${versus}`,
      description: `Completed hourly 10-year note futures observation ${latest.closeTime}. Current: ${latest.close.toFixed(3)}, Previous Close: ${prior.close.toFixed(3)} (${pricePercent.toFixed(2)}% price, ${change.toFixed(3)} pp implied yield)`,
      timestamp: latest.closeTime, impact: 'medium', country: 'US', sourceName: `${datasets.ZN!.provider} (ZN=F)`, evidenceType: 'market', expiresAt: expiresAt(latest) });
  } else {
    const cash = observe(datasets.US10Y, 'US10Y', asOf, baseline);
    if (cash) {
      const { latest, prior } = cash;
      const change = round6(latest.close - prior.close);
      events.push({ id: `market:US10Y:${latest.closeTime}`, seriesId: 'US10Y', category: 'yields', value: classifyYieldMove(change) ?? 'neutral',
        title: `US10Y: ${change >= 0 ? '+' : ''}${change.toFixed(2)} pp ${versus}`,
        description: `Completed hourly observation ${latest.closeTime}. Current: ${latest.close.toFixed(2)}, Previous Close: ${prior.close.toFixed(2)} (${change.toFixed(2)} pp)`,
        timestamp: latest.closeTime, impact: 'medium', country: 'US', sourceName: datasets.US10Y!.provider, evidenceType: 'market', expiresAt: expiresAt(latest) });
    }
  }
  return events;
}
