import { validBar, type IntradayBar } from './market-evidence';
import type { AssetSymbol, MacroEvent } from './types';

export interface Range24h {
  high: number;
  low: number;
  positionPct: number;
  roomToHighBps: number;
  roomToLowBps: number;
}

export interface MarketMove {
  ticker: string;
  proxy: boolean;
  price: number;
  previousClose: number;
  sessionChangePercent: number;
  recentChangePercent: number | null;
  range24h?: Range24h;
}

const HOUR_MS = 3_600_000;
const RANGE_24H_BARS = 24;
const MIN_RANGE_BARS = 18;
const MAX_RANGE_BAR_AGE_HOURS = 4;
const MAX_RANGE_LOOKBACK_HOURS = 96;

const round2 = (value: number): number => {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
};

/**
 * Compute trailing 24-trading-hour range metrics strictly from completed hourly bars known at `asOf`.
 * Looks back up to 96 hours (4 days) so weekend/holiday gaps do not lock out Monday or post-holiday
 * sessions, then takes the trailing 24 completed bars (requiring at least 18) and always requires
 * the latest completed bar to be fresher than 4 hours old.
 * When a finite positive `livePrice` is provided, position and room are measured from it against
 * the completed-bar high/low (unclamped); otherwise falls back to the latest completed close.
 * Missing, stale, incomplete, or flat bar sets return undefined so callers fail closed.
 */
export function computeRange24h(bars: readonly IntradayBar[], asOf: string, livePrice?: number): Range24h | undefined {
  const asOfMs = Date.parse(asOf);
  if (!Number.isFinite(asOfMs)) return undefined;
  const lookbackStart = asOfMs - MAX_RANGE_LOOKBACK_HOURS * HOUR_MS;
  const byOpen = new Map<number, IntradayBar>();
  for (const bar of bars) {
    if (!validBar(bar)) continue;
    const openMs = Date.parse(bar.openTime);
    const closeMs = Date.parse(bar.closeTime);
    if (closeMs - openMs !== HOUR_MS) continue;
    if (closeMs > asOfMs || closeMs <= lookbackStart) continue;
    byOpen.set(openMs, bar);
  }
  const completed = [...byOpen.values()].sort((a, b) => Date.parse(a.closeTime) - Date.parse(b.closeTime));
  const window = completed.slice(-RANGE_24H_BARS);
  if (window.length < MIN_RANGE_BARS) return undefined;
  const latest = window.at(-1)!;
  if (asOfMs - Date.parse(latest.closeTime) >= MAX_RANGE_BAR_AGE_HOURS * HOUR_MS) return undefined;
  const useLivePrice = typeof livePrice === 'number' && Number.isFinite(livePrice) && livePrice > 0;
  const high = Math.max(...window.map(bar => bar.high));
  const low = Math.min(...window.map(bar => bar.low));
  const price = useLivePrice ? livePrice : latest.close;
  if (!Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(price) || low <= 0 || price <= 0 || high <= low) {
    return undefined;
  }
  return {
    high,
    low,
    positionPct: round2(((price - low) / (high - low)) * 100),
    roomToHighBps: round2(((high - price) / price) * 10_000),
    roomToLowBps: round2(((price - low) / price) * 10_000),
  };
}

export const MARKET_REFERENCES: Record<AssetSymbol, { ticker: string; proxy: boolean; sessionScale: number; recentScale: number }> = {
  US100: { ticker: '^NDX', proxy: false, sessionScale: 1, recentScale: 0.5 },
  US500: { ticker: '^GSPC', proxy: false, sessionScale: 1, recentScale: 0.5 },
  DJ30: { ticker: '^DJI', proxy: false, sessionScale: 1, recentScale: 0.5 },
  XAUUSD: { ticker: 'GC=F', proxy: true, sessionScale: 1, recentScale: 0.5 },
  BTCUSD: { ticker: 'BTC-USD', proxy: false, sessionScale: 2, recentScale: 1 },
  GBPUSD: { ticker: 'GBPUSD=X', proxy: false, sessionScale: 0.4, recentScale: 0.2 },
  EURUSD: { ticker: 'EURUSD=X', proxy: false, sessionScale: 0.4, recentScale: 0.2 },
  USDJPY: { ticker: 'JPY=X', proxy: false, sessionScale: 0.4, recentScale: 0.2 },
  USDCHF: { ticker: 'CHF=X', proxy: false, sessionScale: 0.4, recentScale: 0.2 },
  AUDUSD: { ticker: 'AUDUSD=X', proxy: false, sessionScale: 0.4, recentScale: 0.2 },
  USDCAD: { ticker: 'CAD=X', proxy: false, sessionScale: 0.4, recentScale: 0.2 },
  NZDUSD: { ticker: 'NZDUSD=X', proxy: false, sessionScale: 0.4, recentScale: 0.2 },
};

/** A continuation hypothesis, with the latest hour able to pull against the session move. */
export function momentumScore(symbol: AssetSymbol, move: MarketMove): number {
  const scale = MARKET_REFERENCES[symbol];
  const session = Math.tanh(move.sessionChangePercent / scale.sessionScale);
  const recent = move.recentChangePercent === null ? session : Math.tanh(move.recentChangePercent / scale.recentScale);
  return Math.round(100 * (0.6 * session + 0.4 * recent));
}

export function momentumEvent(symbol: AssetSymbol, move: MarketMove, timestamp: string): MacroEvent {
  const score = momentumScore(symbol, move);
  const signed = (value: number) => `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
  const ticker = move.ticker || MARKET_REFERENCES[symbol].ticker;
  const proxyLabel = move.proxy ? (symbol === 'XAUUSD' ? ' futures proxy for spot gold' : ' futures proxy') : ' market reference';
  return {
    id: `momentum:${symbol}:${timestamp}`, category: 'price_momentum', symbol,
    seriesId: `price:${symbol}`, evidenceType: 'market', value: score > 0 ? 'bullish' : score < 0 ? 'bearish' : 'neutral',
    title: `${symbol}: ${signed(move.sessionChangePercent)} this session${move.recentChangePercent === null ? '' : `, ${signed(move.recentChangePercent)} over the latest hour`}`,
    description: `${ticker}${proxyLabel}: ${move.price}; previous close ${move.previousClose}. Observed quote at ${timestamp}. The forecast extrapolates this trend; the future move is not observed.`,
    impact: 'high', sourceName: 'Yahoo Finance', url: `https://finance.yahoo.com/quote/${encodeURIComponent(ticker)}/`,
    timestamp, expiresAt: new Date(Date.parse(timestamp) + 30 * 60_000).toISOString(), marketMove: move,
  };
}
