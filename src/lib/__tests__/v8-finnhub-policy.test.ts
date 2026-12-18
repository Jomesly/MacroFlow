import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../api/cache', () => ({
  getCached: vi.fn(async () => null),
  setCache: vi.fn(async () => null),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('uses the current policy for Finnhub cache reads, writes and classification after import', async () => {
  vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v7');
  vi.stubEnv('FINNHUB_API_KEY', 'fixture-only');
  vi.resetModules();
  const { fetchNews } = await import('../api/finnhub');
  const { getCached, setCache } = await import('../api/cache');
  const article = {
    category: 'forex', datetime: Math.floor(Date.now() / 1000), headline: 'Could U.S. CPI rise further?',
    id: 1, image: '', related: '', source: 'Fixture desk', summary: '', url: 'https://example.test/cpi',
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    Response.json(new URL(url).searchParams.get('category') === 'forex' ? [article] : []),
  ));

  const legacy = await fetchNews();
  expect(legacy).toMatchObject([{ category: 'inflation', value: 'high' }]);
  vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v8');
  expect(await fetchNews()).toEqual([]);

  expect(vi.mocked(getCached).mock.calls).toEqual([['finnhub_news_v11'], ['finnhub_news_v11:v8']]);
  expect(vi.mocked(setCache).mock.calls).toEqual([
    ['finnhub_news_v11', expect.objectContaining({ events: legacy }), expect.any(Number)],
    ['finnhub_news_v11:v8', expect.objectContaining({ events: [] }), expect.any(Number)],
  ]);
});
