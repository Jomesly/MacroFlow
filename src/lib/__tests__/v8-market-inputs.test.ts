import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchAssetMomentum } from '../api/asset-momentum';
import { fetchYahooHourly } from '../api/intraday';
import { ALL_SYMBOLS } from '../engine';
import { scoreMarketForecast } from '../forecast';
import { unknownContext } from '../macro-context';
import { buildMarketEvents, type MarketInstrument, type PriceDataset } from '../market-evidence';
import { FORECAST_V7_POLICY as v7, FORECAST_V8_POLICY as v8 } from '../scoring-policy';
import { gradeSignal } from '../signal-grade';
import { assessSignalInputs, calendarWeekEnd } from '../signal-inputs';
import type { CalendarEvent, SourceHealth } from '../types';

vi.mock('../api/asset-momentum', () => ({ fetchAssetMomentum: vi.fn() }));
vi.mock('../api/intraday', () => ({ fetchYahooHourly: vi.fn() }));
vi.mock('../redis-client', () => ({ getRedis: () => null }));

afterEach(() => vi.useRealTimers());

const asOf = '2026-12-18T17:30:00.000Z';
const at = (hours: number) => new Date(Date.parse('2026-12-18T17:00:00.000Z') + hours * 3_600_000).toISOString();

function price(instrument: MarketInstrument, quotes: [hours: number, close: number][]): PriceDataset {
  return {
    schemaVersion: 1, instrument, provider: 'Yahoo', intervalMinutes: 60, fetchedAt: asOf,
    bars: quotes.map(([hour, close], i) => {
      const open = quotes[i - 1]?.[1] ?? close;
      return { openTime: at(hour - 1), closeTime: at(hour), open, close, high: Math.max(open, close), low: Math.min(open, close) };
    }),
  };
}

const dxy = price('DXY', [[-17, 101], [-6, 100], [0, 100.3]]);
const cash = price('US10Y', [[-17, 3.9], [-6, 4.1], [0, 4]]);
const rolling = { baseline: v8.marketBaseline };

describe('v8 market evidence', () => {
  it('uses a rolling six-hour anchor for DXY and converts falling note prices into rising yields', () => {
    const zn = price('ZN', [[-17, 99], [-6, 100], [-1, 99.6], [0, 99.33]]);
    const events = buildMarketEvents({ DXY: dxy, ZN: zn, US10Y: cash }, asOf, rolling);
    expect(events).toMatchObject([
      { seriesId: 'DXY', value: 'strong', title: 'DXY: +0.30% versus 6 h earlier' },
      { seriesId: 'US10Y', value: 'rising', title: 'US10Y (ZN=F futures): +0.10 pp implied versus 6 h earlier' },
    ]);
  });

  it('falls back to fresh cash yields when a futures roll jumps over 2% in one hour', () => {
    const rolled = price('ZN', [[-6, 100], [-2, 100], [-1, 102.5], [0, 102.2]]);
    expect(buildMarketEvents({ ZN: rolled, US10Y: cash }, asOf, rolling)).toMatchObject([
      { seriesId: 'US10Y', value: 'falling', title: 'US10Y: -0.10 pp versus 6 h earlier' },
    ]);
    const staleCash = price('US10Y', [[-11, 4.1], [-5, 4]]);
    expect(buildMarketEvents({ ZN: rolled, US10Y: staleCash }, asOf, rolling)).toEqual([]);
  });

  it('falls back to fresh cash yields when the most recent futures bar is stale', () => {
    const staleZn = price('ZN', [[-11, 100], [-5, 99.5]]);
    expect(buildMarketEvents({ ZN: staleZn, US10Y: cash }, asOf, rolling)).toMatchObject([
      { seriesId: 'US10Y', value: 'falling', timestamp: at(0) },
    ]);
  });

  it('retains prior UTC session titles and directions by default', () => {
    expect(buildMarketEvents({ DXY: dxy, US10Y: cash }, asOf).map(event => event.title)).toEqual([
      'DXY: -0.69% versus prior UTC session', 'US10Y: +0.10 pp versus prior UTC session',
    ]);
  });
});

describe('v8 input health', () => {
  const lastRelease: CalendarEvent = {
    id: 'last-release', title: 'CPI', currency: 'USD', time: at(-2),
    impact: 'high', forecast: '0.2%', previous: '0.3%', actual: '0.2%', affects: ALL_SYMBOLS,
  };
  const sourceHealth: SourceHealth = {
    finnhub: 'ok', rss: 'ok', market_data: 'ok', fred: 'ok', calendar_archive: 'ok', economic_calendar: 'ok',
    domestic_GB: 'ok', domestic_JP: 'ok', domestic_EU: 'ok', domestic_CH: 'ok', domestic_CA: 'ok', domestic_AU: 'ok', domestic_NZ: 'ok',
  };
  const inputs = {
    asOf, cachedAt: asOf, source: 'live' as const, context: { ...unknownContext(asOf), complete: true }, sourceHealth,
    calendarEvidence: { fetchedAt: asOf, archiveStatus: 'ok' as const, events: [lastRelease] },
  };

  it('uses the latest release to find the UTC end of the week', () => {
    expect(calendarWeekEnd([{ time: lastRelease.time }, { time: '2026-12-10T09:00:00.000Z' }]))
      .toBe(Date.parse('2026-12-20T00:00:00.000Z'));
    expect(calendarWeekEnd([])).toBeNull();
    expect(calendarWeekEnd([{ time: 'invalid' }])).toBeNull();
  });

  it('verifies Friday after the last release only under v8', () => {
    expect(assessSignalInputs({ ...inputs, policy: v8 })).toMatchObject({ calendarVerified: true, inputsHealthy: true });
    expect(assessSignalInputs({ ...inputs, policy: v7 })).toMatchObject({ calendarVerified: false, inputsHealthy: false });
  });

  it.each([
    ['feed_coindesk', v8, ['BTCUSD']],
    ['feed_coindesk', v7, ALL_SYMBOLS],
    ['feed_unknown', v8, ALL_SYMBOLS],
  ] as const)('pauses the appropriate markets after %s fails under %j', (provider, policy, expected) => {
    const calendarEvidence = { ...inputs.calendarEvidence, events: [{ ...lastRelease, time: at(6) }] };
    const paused = ALL_SYMBOLS.filter(symbol => !assessSignalInputs({
      ...inputs, calendarEvidence, symbol, policy, sourceHealth: { ...sourceHealth, [provider]: 'failed' },
    }).inputsHealthy);
    expect(paused).toEqual(expected);
  });
});

describe('direct market confirmation', () => {
  it('accepts fresh supporting US dollar and yield observations even if alignment lags', () => {
    const risingCash = price('US10Y', [[-6, 4], [0, 4.1]]);
    const events = buildMarketEvents({ DXY: dxy, US10Y: risingCash }, asOf, rolling);
    const [scored] = scoreMarketForecast(events, unknownContext(asOf), asOf, 'XAUUSD', v8);
    expect(scored.biasScore).toBeLessThan(0);
    const result = { ...scored, alignment: { ...scored.alignment!, marketConfirmation: 'flat' as const } };
    const check = (policy: typeof v8, market = result) =>
      gradeSignal(market, { asOf, calendar: [], calendarVerified: true, inputsHealthy: true, policy })
        .checks.find(row => row.id === 'market_confirms')?.passed;
    expect(check(v8)).toBe(true);
    expect(check(v7)).toBe(false);
    expect(check(v8, { ...result, events: result.events.filter(event => event.category !== 'yields') })).toBe(false);
    expect(check(v8, { ...result, events: result.events.map(event => event.category === 'yields'
      ? { ...event, timestamp: at(-5) } : event) })).toBe(false);
  });
});

describe('hourly market input fallback', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(asOf));
    const zn = price('ZN', [[-6, 100], [0, 99.33]]);
    vi.mocked(fetchAssetMomentum).mockRejectedValue(new Error('Asset quotes unavailable'));
    vi.mocked(fetchYahooHourly).mockImplementation(async (_instrument, ticker) => {
      if (ticker === 'ZN=F') return zn;
      throw new Error('Other market quotes unavailable');
    });
  });

  it('keeps a valid ZN=F yield observation when all the other market inputs fail', async () => {
    const { fetchMarketData } = await import('../api/twelvedata');
    await expect(fetchMarketData(v8)).resolves.toMatchObject([
      { seriesId: 'US10Y', category: 'yields', value: 'rising', timestamp: at(0), title: expect.stringContaining('ZN=F') },
    ]);
  });

  it('rejects under v7 when DXY, cash yields and asset momentum all fail', async () => {
    const { fetchMarketData } = await import('../api/twelvedata');
    await expect(fetchMarketData(v7)).rejects.toThrow('Hourly market confirmation unavailable');
  });

  it('rejects under v8 when all four market inputs fail', async () => {
    vi.mocked(fetchYahooHourly).mockRejectedValue(new Error('Market quotes unavailable'));
    const { fetchMarketData } = await import('../api/twelvedata');
    await expect(fetchMarketData(v8)).rejects.toThrow('Hourly market confirmation unavailable');
  });
});
