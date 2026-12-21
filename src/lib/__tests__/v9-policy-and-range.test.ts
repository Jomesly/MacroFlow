import { describe, expect, it } from 'vitest';
import { computeRange24h } from '../asset-momentum';
import type { IntradayBar } from '../market-evidence';
import { FORECAST_V7_POLICY as v7, FORECAST_V8_POLICY as v8, FORECAST_V9_POLICY as v9, activeForecastPolicy, policyCacheKey, policyForVersion } from '../scoring-policy';
import { parseHourlyAssetMomentum } from '../api/asset-momentum';
import { eventSchema } from '../api/index';

const asOf = '2026-12-21T12:00:00.000Z';
const bar = (hour: number, low = 90, high = 110, close = 100): IntradayBar => {
  const open = new Date(Date.parse(asOf) - hour * 3_600_000);
  return { openTime: open.toISOString(), closeTime: new Date(open.getTime() + 3_600_000).toISOString(), open: 100, high, low, close };
};

describe('v9 policy contract', () => {
  it('selects v9, defaults to v8, registers versions, and freezes policy objects', () => {
    expect(activeForecastPolicy('v9')).toBe(v9);
    expect(activeForecastPolicy('')).toBe(v8);
    expect(activeForecastPolicy('nonsense')).toBe(v8);
    expect(policyForVersion(v7.version)).toBe(v7);
    expect(policyForVersion(v8.version)).toBe(v8);
    expect(policyForVersion(v9.version)).toBe(v9);
    expect(Object.isFrozen(v9)).toBe(true);
    expect(Object.isFrozen(v9.engine)).toBe(true);
    expect(policyCacheKey('events', v9)).toBe('events:v9');
    expect(policyCacheKey('events', v7)).toBe('events');
    expect(policyCacheKey('events', v8)).toBe('events:v8');
    expect(v9.trendOnlyNeutral).toBe(true);
  });

  it('pins the v7 and v8 fields v9 must not disturb', () => {
    expect([v7.id, v7.version, v7.classifierGuards, v7.yieldSource, v7.surprises]).toEqual(['v7', 'macro-factors-v7-4h-2026-11-24', 'policy-only', 'cash-index', 'binary']);
    expect([v8.id, v8.version, v8.classifierGuards, v8.yieldSource, v8.surprises]).toEqual(['v8', 'macro-factors-v8-4h-2026-12-18', 'all', 'futures', 'z-score']);
    for (const old of [v7, v8]) {
      expect(old.trendOnlyNeutral).toBeFalsy();
      expect(old.roomToRun).toBeFalsy();
      expect(old.blockOpposingMarket).toBeFalsy();
      expect(old.classifierNoiseFilter).toBeFalsy();
      expect(old.alignment.ratesSensitiveYieldsConfirm).toBeFalsy();
    }
  });

  it('keeps the policy cache keys distinct per version', () => {
    expect([v7, v8, v9].map(policy => policyCacheKey('events', policy))).toEqual(['events', 'events:v8', 'events:v9']);
  });
});

describe('v9 completed hourly range', () => {
  // 18 completed bars is the minimum: hours 1..18 before asOf, extremes 90 / 110, latest close 100.
  const recent = [bar(1, 95, 105, 100), bar(2, 90, 110, 100), ...Array.from({ length: 16 }, (_, i) => bar(i + 3, 92, 108, 100))];
  const range = (bars: IntradayBar[], livePrice?: number) => computeRange24h(bars, asOf, livePrice);

  it('reports position and room from the latest completed close inside the range', () => {
    expect(range(recent)).toEqual({ high: 110, low: 90, positionPct: 50, roomToHighBps: 1000, roomToLowBps: 1000 });
  });

  it('needs at least 18 completed bars inside the window', () => {
    expect(range(recent.slice(0, 17))).toBeUndefined();
    expect(range(recent.slice(0, 18))).toBeDefined();
  });

  // Narrow bars for hours `from`..`to` before asOf, to pad `recent` out to a full 24-bar window without moving the extremes.
  const narrow = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => bar(from + i, 92, 108, 100));

  it('uses the trailing 24 completed bars: the 24th counts and an older 25th is excluded even inside the lookback', () => {
    // Hours 1..23 plus bar(24): 24 bars, so the oldest one widens the range.
    expect(range([...recent, ...narrow(19, 23), bar(24, 50, 120, 100)])).toMatchObject({ high: 120, low: 50 });
    // Hours 1..24 are the trailing 24 bars; bar(25) and bar(26) are older, within 96h, yet excluded.
    expect(range([...recent, ...narrow(19, 24), bar(25, 1, 999, 100), bar(26, 2, 888, 100)])).toMatchObject({ high: 110, low: 90 });
  });

  it('spans a weekend gap: 4 Monday bars plus 20 Friday bars form one 24-bar range', () => {
    const monday = [bar(1, 96, 104, 100), bar(2, 98, 115, 100), bar(3, 96, 104, 100), bar(4, 96, 104, 100)];
    // Friday bars close 52h..71h before asOf (a 48h gap after hour 4 up to hour 53), all inside the 96h lookback.
    const friday = Array.from({ length: 20 }, (_, i) => bar(53 + i, i === 7 ? 85 : 96, 104, 100));
    // Highest high is on Monday (115), lowest low is on Friday (85): both must be present.
    expect(range([...monday, ...friday])).toEqual({ high: 115, low: 85, positionPct: 50, roomToHighBps: 1500, roomToLowBps: 1500 });
    // Monday alone is only 4 bars: not enough, so the gap bars are what make the range valid.
    expect(range(monday)).toBeUndefined();
  });

  it('limits the lookback to 96h: a bar closing exactly 96h before asOf is excluded, one opening then is included', () => {
    // bar(97) opens asOf-97h and closes asOf-96h: excluded, so it cannot reach the 18-bar minimum.
    expect(range([...recent.slice(0, 17), bar(97, 1, 999, 100)])).toBeUndefined();
    // bar(96) opens asOf-96h and closes asOf-95h: included, reaching 18 bars and widening the range.
    expect(range([...recent.slice(0, 17), bar(96, 50, 120, 100)])).toMatchObject({ high: 120, low: 50 });
    // With a valid range already, the excluded bar's extremes are ignored.
    expect(range([...recent, bar(97, 1, 999, 100)])).toMatchObject({ high: 110, low: 90 });
  });

  it('excludes an incomplete bar that closes after asOf, so it cannot move the range or the price', () => {
    const open = new Date(Date.parse(asOf) - 30 * 60_000);
    const incomplete: IntradayBar = { openTime: open.toISOString(), closeTime: new Date(open.getTime() + 3_600_000).toISOString(), open: 100, high: 999, low: 1, close: 500 };
    expect(Date.parse(incomplete.closeTime)).toBeGreaterThan(Date.parse(asOf));
    expect(range([...recent, incomplete])).toEqual(range(recent));
  });

  it('fails closed for stale, flat, or malformed bars', () => {
    // Latest close 3h old is usable; 4h old is not.
    const shifted = (hours: number) => recent.map((_, i) => bar(i + 1 + hours));
    expect(range(shifted(3))).toBeDefined();
    expect(range(shifted(4))).toBeUndefined();
    expect(range(recent.map((_, i) => bar(i + 1, 100, 100, 100)))).toBeUndefined();
  });

  it('requires a fresh latest bar even when a valid live price is passed', () => {
    const shifted = (hours: number) => recent.map((_, i) => bar(i + 1 + hours));
    expect(range(shifted(3))).toBeDefined();
    expect(range(shifted(3), 105)).toBeDefined();
    expect(range(shifted(4), 105)).toBeUndefined();
    expect(range(shifted(30), 105)).toBeUndefined();
  });

  it('ignores a bar that does not span exactly one hour instead of counting it toward the minimum', () => {
    // Opens off the hourly grid (asOf-18.5h) so it cannot be confused with, or replace, a valid bar.
    const open = Date.parse(asOf) - 18.5 * 3_600_000;
    const twoHour: IntradayBar = { openTime: new Date(open).toISOString(), closeTime: new Date(open + 2 * 3_600_000).toISOString(), open: 100, high: 110, low: 90, close: 100 };
    expect(Date.parse(twoHour.closeTime) - Date.parse(twoHour.openTime)).toBe(2 * 3_600_000);
    // 17 valid hourly bars plus the two-hour bar: still 17 usable bars, so no range.
    expect(range([...recent.slice(0, 17), twoHour])).toBeUndefined();
    // With 18 valid bars the two-hour bar is ignored: its extremes (2 / 500) do not widen the range.
    expect(range([...recent, { ...twoHour, high: 500, low: 2 }])).toEqual(range(recent));
  });

  describe('with a live price', () => {
    it('uses it for position and room while high and low still come from completed bars', () => {
      const live = range(recent, 105)!;
      expect(live).toMatchObject({ high: 110, low: 90, positionPct: 75 });
      expect(live.roomToHighBps).toBeCloseTo(476.19, 2);
      expect(live.roomToLowBps).toBeCloseTo(1428.57, 2);
    });

    it('does not clamp a live price above the high or below the low', () => {
      const above = range(recent, 120)!;
      expect(above).toMatchObject({ high: 110, low: 90, positionPct: 150 });
      expect(above.roomToHighBps).toBeLessThan(0);
      const below = range(recent, 80)!;
      expect(below).toMatchObject({ high: 110, low: 90, positionPct: -50 });
      expect(below.roomToLowBps).toBeLessThan(0);
    });

    it.each([Number.NaN, Infinity, 0, -5])('falls back to the latest completed close for live price %s', live => {
      expect(range(recent, live)).toEqual(range(recent));
    });

    it('keeps the completed-bar window and minimum: a live price never rescues too few bars', () => {
      expect(range(recent.slice(0, 17), 105)).toBeUndefined();
    });
  });

  it('serializes range24h through the hourly parser and event schema', () => {
    const hours = Array.from({ length: 18 }, (_, i) => i + 2);
    const timestamps = hours.map(h => (Date.parse(asOf) - h * 3_600_000) / 1000);
    const series = (value: (i: number) => number) => hours.map((_, i) => value(i));
    const raw = { chart: { result: [{ meta: { regularMarketTime: Date.parse(asOf) / 1000 - 60, regularMarketPrice: 100, previousClose: 99 }, timestamp: timestamps, indicators: { quote: [{ open: series(() => 100), high: series(i => 101 + i % 4), low: series(i => 90 + i % 4), close: series(i => 95 + i % 5) }] } }] } };
    const event = parseHourlyAssetMomentum(raw, 'US500', asOf, 'ES=F');
    expect(event?.marketMove?.range24h).toBeDefined();
    expect(eventSchema.parse(event).marketMove?.range24h).toEqual(event?.marketMove?.range24h);
  });
});
