import type { MacroEvent, MacroContext, SourceHealth, UpcomingEvent } from '../types';
import { z } from 'zod';
import { unknownContext } from '../macro-context';
import { fetchNews, getFinnhubNewsHealth } from './finnhub';
import { fetchMarketData } from './twelvedata';
import { fetchRssFeeds, getRssFeedHealth } from './rss';
import { fetchFredInputs } from './fred';
import { fetchDomesticInputs } from './international-fred';
import { unavailableDomesticHealth } from '../international-macro';
import { getCalendar, nextHighEvent } from '../calendar';
import { coalesce, getCacheEntry, setCache } from './cache';
import { acquireRefreshLease } from './refresh-lease';
import { activeForecastPolicy, policyCacheKey } from '../scoring-policy';

// Policy-scoped: v8 builds different events (classifier, ZN=F yields), so a v7 and a v8 instance
// sharing Redis, or a rollout between them, never serve each other's merged inputs.
const cacheKey = () => policyCacheKey('merged_events_v15_international_macro', activeForecastPolicy());
const range24hSchema = z.object({
  high: z.number().finite().positive(),
  low: z.number().finite().positive(),
  positionPct: z.number().finite(),
  roomToHighBps: z.number().finite(),
  roomToLowBps: z.number().finite(),
}).refine(range => range.high > range.low, { message: 'range24h high must exceed low' });
export const eventSchema = z.object({
  id: z.string().min(1), category: z.enum(['fed_tone', 'boe_tone', 'ecb_tone', 'boj_tone', 'snb_tone', 'rba_tone', 'boc_tone', 'rbnz_tone', 'inflation', 'employment', 'gdp', 'pmi', 'retail_sales', 'geopolitical', 'risk_sentiment', 'dollar_strength', 'yields', 'crypto_regulation', 'earnings', 'yen_strength', 'asset_sentiment', 'price_momentum', 'other']),
  title: z.string(), description: z.string(), timestamp: z.iso.datetime(),
  impact: z.enum(['high', 'medium', 'low']), value: z.string(),
  symbol: z.enum(['XAUUSD', 'GBPUSD', 'US100', 'DJ30', 'BTCUSD', 'US500', 'EURUSD', 'USDJPY', 'USDCHF', 'AUDUSD', 'USDCAD', 'NZDUSD']).optional(),
  marketMove: z.object({
    ticker: z.string(), proxy: z.boolean(), price: z.number().finite().positive(), previousClose: z.number().finite().positive(),
    sessionChangePercent: z.number().finite(), recentChangePercent: z.number().finite().nullable(),
    range24h: range24hSchema.optional(),
  }).optional(),
  country: z.string().optional(), url: z.string().optional(), sourceName: z.string().optional(),
  evidenceType: z.enum(['headline', 'surprise', 'trend', 'market']).optional(),
  seriesId: z.string().optional(), observationDate: z.string().optional(), expiresAt: z.iso.datetime().optional(),
  trendEvidence: z.object({ provider: z.literal('FRED/ALFRED'), seriesId: z.string(), units: z.string(),
    frequency: z.enum(['monthly', 'quarterly']), vintageDate: z.string(), availableAt: z.iso.datetime(), fetchedAt: z.iso.datetime(),
    observationEnd: z.iso.datetime(), currentValue: z.number().finite(), comparisonValue: z.number().finite(),
    derivedValue: z.number().finite(), derivedUnits: z.enum(['percent change from previous quarter', 'percentage point change over one quarter', 'annual percent change']),
    transform: z.enum(['gdp_growth', 'gdp_level', 'unemployment', 'hicp']) }).optional(),
  releaseEvidence: z.object({ actual: z.number(), estimate: z.number(), consensusFirstSeenAt: z.iso.datetime(), releasedAt: z.iso.datetime() }).optional(),
});
const contextSchema = z.object({
  asOf: z.iso.datetime(), regime: z.enum(['rates_sensitive', 'growth_sensitive', 'mixed', 'unknown']),
  rateSpread: z.number().nullable(), rateObservationDate: z.string().nullable(),
  inflation: z.enum(['accelerating', 'cooling', 'stable', 'unknown']), growth: z.enum(['expanding', 'contracting', 'unknown']),
  labor: z.enum(['improving', 'weakening', 'mixed', 'unknown']), complete: z.boolean(), reasons: z.array(z.string()),
});
const calendarEvidenceSchema = z.object({
  fetchedAt: z.iso.datetime(), archiveStatus: z.enum(['ok', 'failed']),
  events: z.array(z.object({ id: z.string(), title: z.string(), currency: z.string(), time: z.string(),
    impact: z.enum(['high', 'medium', 'low', 'holiday']), forecast: z.string().nullable(), actual: z.string().nullable(), previous: z.string().nullable(), affects: z.array(z.string()) })),
  archivedForecasts: z.array(z.tuple([z.string(), z.object({ forecast: z.string(), firstSeenAt: z.iso.datetime() })])),
});
const cachedEventsSchema = z.object({
  events: z.array(eventSchema), context: contextSchema, cachedAt: z.iso.datetime(),
  sourceHealth: z.record(z.string(), z.enum(['ok', 'empty', 'failed'])),
  calendarEvidence: calendarEvidenceSchema.optional(),
  nextEvent: z.object({ name: z.string(), country: z.string(), date: z.iso.datetime(), impact: z.enum(['high', 'medium']), affects: z.array(z.string()) }).nullable(),
});

interface CachedEvents {
  events: MacroEvent[];
  context: MacroContext;
  cachedAt: string;
  sourceHealth: SourceHealth;
  nextEvent: UpcomingEvent | null;
  calendarEvidence?: z.infer<typeof calendarEvidenceSchema>;
}

export async function fetchAllEvents(): Promise<CachedEvents & { stale?: boolean }> {
  const CACHE_KEY = cacheKey();
  return coalesce(CACHE_KEY, async () => {
  const entry = await getCacheEntry<unknown>(CACHE_KEY);
  const parsed = cachedEventsSchema.safeParse(entry?.data);
  const cached = parsed.success ? parsed.data : null;
  if (cached && entry && Date.now() < entry.freshUntil) return cached;
  // Stale-while-revalidate: when another instance already holds the refresh lease, serve the
  // retained copy rather than sending every cold start to FRED, Finnhub and the feeds at once.
  const release = cached ? await acquireRefreshLease(CACHE_KEY) : async () => {};
  // The retained copy is past its freshness window: label it stale so no signal is recorded on it.
  if (!release) return { ...cached!, stale: true };
  try {
  const asOf = new Date().toISOString();
  const names = ['finnhub', 'market_data', 'rss'] as const;
  const [rawResults, fred, calendar, domestic] = await Promise.all([
    Promise.allSettled([fetchNews(), fetchMarketData(), fetchRssFeeds()]),
    fetchFredInputs(asOf).catch(() => ({ context: unknownContext(asOf), events: [] as MacroEvent[], failed: true })),
    getCalendar(asOf).catch(() => null),
    fetchDomesticInputs(asOf).catch(() => ({ events: [] as MacroEvent[], sourceHealth: unavailableDomesticHealth() })),
  ]);
  const results = rawResults.map(result => {
    if (result.status === 'rejected') return result;
    const valid = z.array(eventSchema).safeParse(result.value);
    return valid.success ? { status: 'fulfilled' as const, value: valid.data }
      : { status: 'rejected' as const, reason: new Error('Invalid provider events') };
  });
  const domesticEvents = z.array(eventSchema).safeParse(domestic.events);
  const events: MacroEvent[] = [...fred.events, ...(domesticEvents.success ? domesticEvents.data : [])];
  const sourceHealth: SourceHealth = domesticEvents.success ? { ...domestic.sourceHealth } : unavailableDomesticHealth();
  results.forEach((result, index) => {
    sourceHealth[names[index]] = result.status === 'rejected' ? 'failed' : result.value.length ? 'ok' : 'empty';
    if (result.status === 'fulfilled') events.push(...result.value);
  });
  // Name each news feed, so "rss: ok" cannot hide a provider that dropped out.
  Object.assign(sourceHealth, await getRssFeedHealth().catch(() => ({ feed_rss: 'failed' as const })));
  Object.assign(sourceHealth, await getFinnhubNewsHealth().catch(() => ({ feed_finnhub: 'failed' as const })));
  sourceHealth.fred = fred.failed ? 'failed' : fred.context.complete ? 'ok' : 'empty';
  sourceHealth.calendar_archive = calendar?.archiveStatus ?? 'failed';
  sourceHealth.economic_calendar = !calendar || calendar.archiveStatus === 'failed' ? 'failed' : calendar.surprises.length ? 'ok' : 'empty';
  if (calendar && calendar.archiveStatus === 'ok') events.push(...calendar.surprises);
  const nextEvent = nextHighEvent(calendar?.events ?? [], asOf);
  if (!events.length && cached) {
    return { ...cached, events: cached.events.filter(event => sourceHealth.calendar_archive !== 'failed'
      || event.sourceName !== 'ForexFactory + FRED' || event.evidenceType !== 'surprise'),
      sourceHealth, nextEvent, stale: true };
  }
  const data: CachedEvents = { events: [...new Map(events.map(event => [event.id, event])).values()], context: fred.context, cachedAt: asOf, sourceHealth, nextEvent,
    calendarEvidence: calendar ? { fetchedAt: calendar.fetchedAt, archiveStatus: calendar.archiveStatus, events: calendar.events, archivedForecasts: calendar.archivedForecasts ?? [] } : undefined };
  if (data.events.length) await setCache(CACHE_KEY, data, 60_000, 3_600_000);
  return data;
  } finally { await release(); }
  });
}
