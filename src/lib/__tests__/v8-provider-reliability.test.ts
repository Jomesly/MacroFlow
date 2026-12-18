import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchFredSnapshot } from '../api/fred-client';
import { acquireRefreshLease } from '../api/refresh-lease';
import { fetchMarketData } from '../api/twelvedata';
import { fetchWeeklyFeed, mergeCalendarFeeds, parseWeeklyFeed, FEED_URL, NEXT_WEEK_FEED_URL } from '../calendar/feed';
import { unknownContext } from '../macro-context';
import { FORECAST_V7_POLICY as v7, FORECAST_V8_POLICY as v8 } from '../scoring-policy';
import { contextFixture } from './fixtures/macro';

vi.mock('../api/finnhub', () => ({ fetchNews: vi.fn(async () => []), getFinnhubNewsHealth: vi.fn(async () => ({})) }));
vi.mock('../api/twelvedata', () => ({ fetchMarketData: vi.fn(async () => []) }));
vi.mock('../api/rss', () => ({ fetchRssFeeds: vi.fn(async () => []), getRssFeedHealth: vi.fn(async () => ({})) }));
vi.mock('../api/international-fred', () => ({ fetchDomesticInputs: vi.fn(async () => ({ events: [], sourceHealth: {} })) }));
vi.mock('../calendar', async importOriginal => ({
  ...await importOriginal<typeof import('../calendar')>(),
  getCalendar: vi.fn(async () => ({ events: [], surprises: [], fetchedAt: new Date().toISOString(), archiveStatus: 'ok' })),
}));
vi.mock('../api/fred-client', () => ({ fetchFredSnapshot: vi.fn() }));
vi.mock('../api/refresh-lease', () => ({ acquireRefreshLease: vi.fn() }));
vi.mock('../redis-client', () => ({ getRedis: () => null }));

const asOf = '2026-11-10T12:00:00.000Z';
const currentRow = { title: 'CPI m/m', country: 'USD', date: '2026-11-10T08:30:00-05:00', impact: 'High', forecast: '0.2%' };
const laterRow = { ...currentRow, date: '2026-11-17T08:30:00-05:00' };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(asOf));
  vi.stubEnv('FRED_API_KEY', undefined);
  vi.mocked(acquireRefreshLease).mockReset().mockResolvedValue(async () => {});
  vi.mocked(fetchMarketData).mockClear();
  vi.mocked(fetchFredSnapshot).mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetModules();
});

describe('weekly calendar reliability', () => {
  it('deduplicates the same release id, keeps the first entry and sorts by time', () => {
    const [first] = parseWeeklyFeed([currentRow]);
    const [later] = parseWeeklyFeed([laterRow]);
    expect(mergeCalendarFeeds([later, first], [{ ...first, forecast: '0.9%' }])).toEqual([first, later]);
  });

  it.each([[v8, [FEED_URL, NEXT_WEEK_FEED_URL]], [v7, [FEED_URL]]] as const)(
    'returns the current week under %s even when next week is unavailable', async (policy, urls) => {
      const fetch = vi.fn(async (url: string) => url === FEED_URL
        ? Response.json([currentRow]) : new Response(null, { status: 503 }));
      vi.stubGlobal('fetch', fetch);
      const result = await fetchWeeklyFeed(policy);
      expect(result).toMatchObject([{ title: 'CPI m/m', time: '2026-11-10T13:30:00.000Z', forecast: '0.2%' }]);
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(urls);
    },
  );
});

describe('retained provider data', () => {
  it.each(['throws', 'returns partial data'])('keeps a complete FRED vintage when its refresh %s', async failure => {
    vi.stubEnv('FRED_API_KEY', 'fixture-only');
    const { fetchFredInputs } = await import('../api/fred');
    const { setCache } = await import('../api/cache');
    const complete = contextFixture();
    await setCache('fred_snapshot_v3:2026-11-09', complete, 1_000, 60_000);
    vi.setSystemTime(new Date(Date.parse(asOf) + 2_000));

    if (failure === 'throws') vi.mocked(fetchFredSnapshot).mockRejectedValueOnce(new Error('FRED unavailable'));
    else vi.mocked(fetchFredSnapshot).mockResolvedValueOnce({ ...complete, failedSeries: ['CPIAUCSL'], series: {} });

    const actual = await fetchFredInputs(asOf);
    expect(fetchFredSnapshot).toHaveBeenCalledTimes(1);
    expect(actual).toMatchObject({ failed: false, context: { complete: true, rateSpread: -1 } });
    expect(actual.events).toContainEqual(expect.objectContaining({ category: 'inflation', seriesId: 'CPIAUCSL' }));
  });

  it('reads and writes merged events under the current policy key after import', async () => {
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v7');
    vi.resetModules();
    const cache = await import('../api/cache');
    const read = vi.spyOn(cache, 'getCacheEntry');
    const write = vi.spyOn(cache, 'setCache');
    const { fetchAllEvents } = await import('../api');
    const marketEvent = {
      id: 'usd-observation', category: 'dollar_strength', value: 'strong', impact: 'high',
      evidenceType: 'market', country: 'US', title: 'Dollar rises', description: 'Dollar rises', timestamp: asOf,
    } as const;
    vi.mocked(fetchMarketData).mockResolvedValueOnce([marketEvent]).mockResolvedValueOnce([marketEvent]);

    expect((await fetchAllEvents()).events).toContainEqual(marketEvent);
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v8');
    expect((await fetchAllEvents()).events).toContainEqual(marketEvent);

    const keys = ['merged_events_v15_international_macro', 'merged_events_v15_international_macro:v8'];
    expect(read.mock.calls.map(([key]) => key)).toEqual(keys);
    expect(write.mock.calls.map(([key]) => key)).toEqual(keys);
  });

  async function retainedEvents(ageMs = 2_000) {
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v8');
    const { fetchAllEvents } = await import('../api');
    const { setCache } = await import('../api/cache');
    const cached = {
      events: [{ id: 'retained', category: 'fed_tone', title: 'Fed policy', description: 'Retained story',
        timestamp: asOf, impact: 'high', value: 'hawkish' }],
      context: unknownContext(asOf), cachedAt: asOf, sourceHealth: { rss: 'ok' }, nextEvent: null,
    };
    await setCache('merged_events_v15_international_macro:v8', cached, 1_000, 60_000);
    vi.setSystemTime(new Date(Date.parse(asOf) + ageMs));
    vi.mocked(acquireRefreshLease).mockResolvedValue(null);
    return { cached, result: await fetchAllEvents() };
  }

  it('serves the retained v8 events with their original timestamp while another caller refreshes', async () => {
    const { cached, result } = await retainedEvents();
    expect(result).toEqual(expect.objectContaining(cached));
    expect(fetchMarketData).not.toHaveBeenCalled();
    expect(fetchFredSnapshot).not.toHaveBeenCalled();
  });

  it('marks a retained events response as stale when the refresh lease is held', async () => {
    const { result } = await retainedEvents();
    expect(result.stale).toBe(true);
    expect(acquireRefreshLease).toHaveBeenCalledWith('merged_events_v15_international_macro:v8');
  });

  it('serves fresh cached events before checking the refresh lease', async () => {
    const { cached, result } = await retainedEvents(999);
    expect(result).toEqual(cached);
    expect(acquireRefreshLease).not.toHaveBeenCalled();
  });
});
