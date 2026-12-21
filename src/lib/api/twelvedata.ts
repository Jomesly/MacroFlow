import { buildMarketEvents } from '../market-evidence';
export { classifyDxyMove, classifyYieldMove } from '../market-evidence';
import type { MacroEvent } from '../types';
import { activeForecastPolicy, policyCacheKey, type ForecastPolicy } from '../scoring-policy';
import { getCached, setCache } from './cache';
import { fetchYahooHourly } from './intraday';
import { fetchAssetMomentum } from './asset-momentum';

/**
 * Hourly DXY and US 10-year yield confirmation plus asset momentum. v8 adds 23-hour 10-year
 * note futures (ZN=F) so London and Asia sessions are not left without a yield read; the cash
 * ^TNX series is still fetched as the fallback.
 */
export async function fetchMarketData(policy: Readonly<ForecastPolicy> = activeForecastPolicy()): Promise<MacroEvent[]> {
  const cacheKey = policyCacheKey('market_hourly_v4', policy);
  const cached = await getCached<MacroEvent[]>(cacheKey);
  if (cached) return cached;
  const futures = policy.yieldSource === 'futures';
  const results = await Promise.allSettled([
    fetchYahooHourly('DXY', 'DX-Y.NYB', '5d'),
    fetchYahooHourly('US10Y', '^TNX', '5d'),
    fetchAssetMomentum(policy),
    futures ? fetchYahooHourly('ZN', 'ZN=F', '5d') : Promise.resolve(undefined),
  ] as const);
  // v8: valid ZN=F bars alone still give a yield read, so only fail when every source failed.
  if (results.slice(0, 3).every(result => result.status === 'rejected') && (!futures || results[3].status === 'rejected')) {
    throw new Error('Hourly market confirmation unavailable');
  }
  const events = buildMarketEvents({
    DXY: results[0].status === 'fulfilled' ? results[0].value : undefined,
    US10Y: results[1].status === 'fulfilled' ? results[1].value : undefined,
    ZN: results[3].status === 'fulfilled' ? results[3].value : undefined,
  }, new Date().toISOString(), { baseline: policy.marketBaseline });
  if (results[2].status === 'fulfilled') events.push(...results[2].value);
  await setCache(cacheKey, events, 60_000);
  return events;
}
