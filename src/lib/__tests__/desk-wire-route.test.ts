import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '../../app/api/desk-wire/route';
import { TRADE_SYMBOLS } from '../types';
import type { DeskWireResponse } from '../desk-wire-types';

vi.mock('../redis-client', () => ({ getRedis: () => null }));

const upstream = vi.fn<typeof fetch>();
const request = (query: string) => GET(new NextRequest('http://localhost/api/desk-wire' + query));
const healthy = (url: Parameters<typeof fetch>[0]) => String(url).includes('treasurydirect.gov')
  ? Response.json([])
  : new Response('<rss version="2.0"><channel><title>Official</title></channel></rss>');

beforeEach(({ task }) => {
  vi.stubEnv('VERCEL_ENV', 'preview');
  vi.stubEnv('VERCEL_URL', task.id);
  vi.stubGlobal('fetch', upstream.mockReset().mockImplementation(async url => healthy(url)));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('GET /api/desk-wire', () => {
  it.each(TRADE_SYMBOLS)('serves a cacheable, nosniff response for %s', async symbol => {
    const response = await request('?symbol=' + symbol);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('public, s-maxage=300, stale-while-revalidate=600');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await response.json()).toMatchObject({ symbol, degraded: false, headlines: [], auctions: [] });
  });

  it.each([
    '', '?symbol=', '?symbol=UNKNOWN', '?symbol=eurusd', '?symbol=%20EURUSD', '?symbol=EURUSD+',
    '?symbol=%09', '?symbol=EURUSD&symbol=EURUSD', '?symbol=XAUUSD&symbol=USDJPY',
  ])('rejects invalid query "%s" before any upstream work', async query => {
    const response = await request(query);
    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ error: 'Invalid symbol' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(['partial', 'total'])('returns a non-cacheable 200 during a %s outage', async outage => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    upstream.mockImplementation(async url => {
      if (outage === 'total') throw new Error('Offline');
      return String(url).includes('ecb.europa.eu') ? new Response(null, { status: 503 }) : healthy(url);
    });
    const response = await request('?symbol=EURUSD');
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const wire: DeskWireResponse = await response.json();
    expect(wire.degraded).toBe(true);
    expect(wire.sources.filter(source => source.status === 'failed').map(source => source.id))
      .toEqual(outage === 'total' ? ['treasury', 'fed', 'ecb'] : ['ecb']);
  });
});
