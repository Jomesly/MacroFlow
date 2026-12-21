import { z } from 'zod';
import { computeRange24h, MARKET_REFERENCES, momentumEvent } from '../asset-momentum';
import { validBar, type IntradayBar } from '../market-evidence';
import { activeForecastPolicy, policyCacheKey, type ForecastPolicy } from '../scoring-policy';
import { RESOLUTION_TICKERS } from '../signals/resolve';
import type { AssetSymbol, MacroEvent } from '../types';
import { getCached, setCache } from './cache';

const chartSchema = z.object({ chart: z.object({ result: z.array(z.object({
  meta: z.object({ regularMarketTime: z.number().finite().positive(), regularMarketPrice: z.number().finite().positive(),
    previousClose: z.number().finite().positive().optional(), chartPreviousClose: z.number().finite().positive().optional() }),
  timestamp: z.array(z.number().finite()).optional(),
  indicators: z.object({ quote: z.array(z.object({
    open: z.array(z.number().finite().nullable()).optional(),
    high: z.array(z.number().finite().nullable()).optional(),
    low: z.array(z.number().finite().nullable()).optional(),
    close: z.array(z.number().finite().nullable()),
  })) }).optional(),
})) }) });

/** Called only with a one-day chart: chartPreviousClose is then the prior session, never a five-day baseline. */
export function parseAssetMomentum(raw: unknown, symbol: AssetSymbol, asOf: string): MacroEvent | null {
  const parsed = chartSchema.safeParse(raw);
  const result = parsed.success ? parsed.data.chart.result[0] : undefined;
  if (!result) return null;
  const meta = result.meta;
  const quotedAt = meta.regularMarketTime * 1000;
  const age = Date.parse(asOf) - quotedAt;
  const previousClose = meta.previousClose ?? meta.chartPreviousClose;
  if (!Number.isFinite(age) || age < 0 || age >= 30 * 60_000 || !previousClose) return null;
  const closes = result.indicators?.quote[0]?.close ?? [];
  const referenceTime = quotedAt - 3_600_000;
  const prior = (result.timestamp ?? []).map((time, i) => ({ time: time * 1000, close: closes[i] }))
    // A five-minute bar's close must already exist at the one-hour comparison point.
    .filter((point): point is { time: number; close: number } => typeof point.close === 'number' && point.close > 0
      && point.time + 300_000 <= referenceTime && referenceTime - point.time <= 25 * 60_000)
    .sort((a, b) => b.time - a.time)[0];
  const reference = MARKET_REFERENCES[symbol];
  return momentumEvent(symbol, { ticker: reference.ticker, proxy: reference.proxy, price: meta.regularMarketPrice, previousClose,
    sessionChangePercent: (meta.regularMarketPrice / previousClose - 1) * 100,
    recentChangePercent: prior ? (meta.regularMarketPrice / prior.close - 1) * 100 : null,
  }, new Date(quotedAt).toISOString());
}

/**
 * v9 single-request hourly momentum parser: extracts quote, session/hour moves, and trailing 24h
 * range strictly from completed hourly bars on the resolution/futures ticker without extra API calls.
 */
export function parseHourlyAssetMomentum(raw: unknown, symbol: AssetSymbol, asOf: string, ticker = RESOLUTION_TICKERS[symbol]): MacroEvent | null {
  const parsed = chartSchema.safeParse(raw);
  const result = parsed.success ? parsed.data.chart.result[0] : undefined;
  if (!result) return null;
  const meta = result.meta;
  const asOfMs = Date.parse(asOf);
  const quotedAt = meta.regularMarketTime * 1000;
  const age = asOfMs - quotedAt;
  if (!Number.isFinite(age) || age < 0 || age >= 30 * 60_000) return null;
  const quote = result.indicators?.quote[0];
  const timestamps = result.timestamp ?? [];
  const byOpen = new Map<number, IntradayBar>();
  for (let i = 0; i < timestamps.length; i++) {
    const open = quote?.open?.[i];
    const high = quote?.high?.[i];
    const low = quote?.low?.[i];
    const close = quote?.close?.[i];
    if (typeof open !== 'number' || typeof high !== 'number' || typeof low !== 'number' || typeof close !== 'number') continue;
    const openMs = timestamps[i] * 1000;
    const closeMs = openMs + 3_600_000;
    if (closeMs > asOfMs) continue;
    const bar: IntradayBar = { openTime: new Date(openMs).toISOString(), closeTime: new Date(closeMs).toISOString(), open, high, low, close };
    if (validBar(bar)) byOpen.set(openMs, bar);
  }
  const completedBars = [...byOpen.values()].sort((a, b) => Date.parse(a.closeTime) - Date.parse(b.closeTime));
  const quoteDay = new Date(quotedAt).toISOString().slice(0, 10);
  const priorDayBar = completedBars.findLast(bar => bar.openTime.slice(0, 10) < quoteDay);
  const previousClose = meta.previousClose ?? priorDayBar?.close ?? meta.chartPreviousClose;
  if (!previousClose) return null;
  const referenceTime = quotedAt - 3_600_000;
  const priorHour = completedBars.findLast(bar => Date.parse(bar.closeTime) <= referenceTime && referenceTime - Date.parse(bar.closeTime) <= 90 * 60_000)
    ?? (completedBars.length >= 2 ? completedBars.at(-2) : undefined);
  const reference = MARKET_REFERENCES[symbol];
  const range24h = computeRange24h(completedBars, asOf, meta.regularMarketPrice);
  return momentumEvent(symbol, {
    ticker,
    proxy: reference.proxy || ticker !== reference.ticker,
    price: meta.regularMarketPrice,
    previousClose,
    sessionChangePercent: (meta.regularMarketPrice / previousClose - 1) * 100,
    recentChangePercent: priorHour ? (meta.regularMarketPrice / priorHour.close - 1) * 100 : null,
    ...(range24h ? { range24h } : {}),
  }, new Date(quotedAt).toISOString());
}

export async function fetchAssetMomentum(policy: Pick<ForecastPolicy, 'id' | 'roomToRun'> = activeForecastPolicy()): Promise<MacroEvent[]> {
  const hourly = policy.roomToRun === true;
  const cacheKey = hourly ? policyCacheKey('asset_momentum_v1', policy) : 'asset_momentum_v1';
  const cached = await getCached<MacroEvent[]>(cacheKey);
  if (cached) return cached;
  const symbols = Object.keys(MARKET_REFERENCES) as AssetSymbol[];
  const events: MacroEvent[] = [];
  // Bound provider concurrency, and keep healthy markets when any individual quote fails.
  for (let offset = 0; offset < symbols.length; offset += 4) {
    const results = await Promise.allSettled(symbols.slice(offset, offset + 4).map(async symbol => {
      const ticker = hourly ? RESOLUTION_TICKERS[symbol] : MARKET_REFERENCES[symbol].ticker;
      const query = hourly ? 'interval=1h&range=5d' : 'interval=5m&range=1d';
      const response = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?${query}`, {
        signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'MacroFlow/4' }, cache: 'no-store',
      });
      if (!response.ok) throw new Error(`Asset prices HTTP ${response.status}`);
      const raw = await response.json();
      const asOf = new Date().toISOString();
      return hourly ? parseHourlyAssetMomentum(raw, symbol, asOf, ticker) : parseAssetMomentum(raw, symbol, asOf);
    }));
    for (const result of results) if (result.status === 'fulfilled' && result.value) events.push(result.value);
  }
  if (events.length) await setCache(cacheKey, events, 60_000);
  return events;
}
