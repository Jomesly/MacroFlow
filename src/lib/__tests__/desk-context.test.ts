import { describe, expect, it, vi } from 'vitest';
import { buildBiasSnapshot } from '../bias-snapshot';
import { getEvents } from '../events';
import { buildDeskContext, formatCountdown } from '../desk-context';
import { scoreMarketForecast } from '../forecast';
import { unknownContext } from '../macro-context';
import { buildMarketEvents, type MarketInstrument, type PriceDataset } from '../market-evidence';
import { convictionLabel, signalCallBadge } from '../market-factors';
import { FORECAST_POLICIES } from '../scoring-policy';
import { gradeBadge, type SignalGradeResult } from '../signal-grade';
import { buildMacroSnapshotRows } from '../signals/snapshots';
import type { CalendarEvent, MacroEvent } from '../types';
import { asOf, biasSnapshot } from './fixtures/v8-signals';

vi.mock('../events', () => ({ getEvents: vi.fn() }));

const now = Date.parse(asOf);
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const dataset = (instrument: MarketInstrument, start: number, end: number): PriceDataset => ({
  schemaVersion: 1, instrument, provider: 'Yahoo', intervalMinutes: 60, fetchedAt: asOf,
  bars: [start, end].map((close, i) => ({
    openTime: at(i * 360 - 450), closeTime: at(i * 360 - 390), close, open: start,
    high: Math.max(start, close), low: Math.min(start, close),
  })),
});
const produce = (dxy = 100.4, zn = 99.33) => buildMarketEvents({
  DXY: dataset('DXY', 100, dxy), ZN: dataset('ZN', 100, zn), US10Y: dataset('US10Y', 4, 3.92),
}, asOf, { baseline: 'rolling-6h' });
const events = produce();
const desk = (overrides: Partial<Parameters<typeof buildDeskContext>[0]> = {}) => buildDeskContext({
  asOf, events, symbol: 'US100', biasScore: 0, calendar: [], calendarVerified: true, ...overrides,
});

describe('completed hourly observations on the desk', () => {
  it('recognizes a USA-tagged DXY bar and its opposition to a bullish US100 lean', () => {
    const dxy = events.find(e => e.seriesId === 'DXY')!;
    const { tape } = desk({ events: [{ ...dxy, country: 'USA' }], biasScore: 40 });
    expect(tape.dxy).toMatchObject({ source: 'DXY', direction: 'strong', change: 0.4, unit: '%', alignment: 'opposes' });
  });

  it.each([
    ['dxy', 'DXY', 'strong', 'DXY: -0.4.5%'],
    ['yields', 'US10Y', 'rising', 'US10Y: -0.4.5 pp implied'],
    // Use a rising label so the sign guard alone cannot hide a parsed positive suffix.
    ['yields', 'US10Y', 'rising', 'US10Y: -0,05 pp implied'],
    ['yields', 'US10Y', 'rising', 'US10Y: - 0.05 pp implied'],
    ['dxy', 'DXY', 'strong', 'DXY: -0.40%'],
    ['dxy', 'DXY', 'weak', 'DXY: +0.40%'],
    ['yields', 'US10Y', 'rising', 'US10Y: -0.05 pp implied'],
    ['yields', 'US10Y', 'falling', 'US10Y: +0.05 pp implied'],
  ] as const)('rejects %s reading %s labelled %s with numeric text "%s"', (leg, seriesId, value, title) => {
    const quote = events.find(e => e.seriesId === seriesId)!;
    const input = { ...quote, value, title, description: title };
    expect(desk({ events: [input], biasScore: 40 }).tape[leg]).toMatchObject({
      direction: 'unavailable', change: null, alignment: 'neutral',
    });
  });

  it('keeps the Unicode minus on negative implied yields in both headline and description', () => {
    const quote = events.find(e => e.seriesId === 'US10Y')!;
    const text = 'US10Y: −0.05 pp implied';
    for (const [title, description] of [[text, ''], ['Treasury futures', text]]) {
      const input = { ...quote, title, description, value: 'falling' };
      expect(desk({ events: [input], biasScore: 40 }).tape.yields).toMatchObject({
        direction: 'falling', change: -0.05, unit: 'pp', alignment: 'supports',
      });
    }
  });

  it.each([[100.4, 'strong', 0.4], [99.7, 'weak', -0.3], [100.05, 'flat', 0.05]] as const)(
    'keeps DXY at %s visible on a neutral day', (close, direction, change) => {
      const { tape } = desk({ events: produce(close) });
      expect(tape.dxy).toEqual({ source: 'DXY', timestamp: at(-30), direction, change, unit: '%', alignment: 'neutral' });
    },
  );

  it.each([[99.33, 'rising', 0.1], [100.67, 'falling', -0.1], [99.933, 'flat', 0.01]] as const)(
    'reads implied pp for ZN=F at %s, including the description-only fallback', (close, direction, change) => {
      const quotes = produce(100, close);
      for (const input of [quotes, quotes.map(e => ({ ...e, title: 'Market update' }))]) {
        expect(desk({ events: input }).tape.yields).toEqual({
          source: 'ZN=F', timestamp: at(-30), direction, change, unit: 'pp', alignment: 'neutral',
        });
      }
    },
  );

  it('falls back to cash ^TNX on a futures roll jump', () => {
    expect(desk({ events: produce(100, 104) }).tape.yields).toMatchObject({
      source: '^TNX', change: -0.08, direction: 'falling', unit: 'pp',
    });
  });

  it.each([
    { timestamp: at(-241), expiresAt: at(60) }, { timestamp: at(1) }, { timestamp: 'invalid' },
    { expiresAt: asOf }, { expiresAt: 'invalid' }, { country: 'GB' }, { evidenceType: 'headline' },
    { title: 'Invalid', description: 'No reading' }, { value: 'bogus' },
  ] satisfies Partial<MacroEvent>[])('fails closed on malformed or ineligible tape %j', patch => {
    const { tape } = desk({ events: events.map(e => ({ ...e, ...patch })) });
    for (const leg of [tape.dxy, tape.yields]) {
      expect(leg).toMatchObject({ direction: 'unavailable', change: null, alignment: 'neutral' });
    }
  });

  it.each(['US100', 'US500', 'DJ30', 'XAUUSD', 'GBPUSD', 'EURUSD', 'USDJPY', 'USDCAD'] as const)(
    'aligns each leg independently with the %s lean', symbol => {
      const usdBase = symbol === 'USDJPY' || symbol === 'USDCAD';
      const biasScore = usdBase ? 40 : -40;
      const both = desk({ symbol, biasScore }).tape;
      expect([both.dxy.alignment, both.yields.alignment]).toEqual(['supports', 'supports']);
      const opposite = desk({ symbol, biasScore: -biasScore }).tape;
      expect([opposite.dxy.alignment, opposite.yields.alignment]).toEqual(['opposes', 'opposes']);
      const mixed = desk({ symbol, biasScore, events: produce(100.05, 100.67) }).tape;
      expect([mixed.dxy.alignment, mixed.yields.alignment]).toEqual(['neutral', 'opposes']);
    },
  );
});

describe('24h room versus a directional block', () => {
  const room = (positionPct: number, roomToHighBps: number, roomToLowBps: number, biasScore: number) => desk({
    biasScore, marketMove: { ticker: 'NQ=F', proxy: true, price: 100, previousClose: 100, sessionChangePercent: 0, recentChangePercent: 0,
      range24h: { high: 110, low: 90, positionPct, roomToHighBps, roomToLowBps } },
  }).room;

  it.each([
    [115, -30, 230, 'high', 1], [-15, 230, -30, 'low', -1],
    [91, 12, 150, 'high', 1], [9, 150, 12, 'low', -1],
    [60, 9.99, 15, 'high', 1], [40, 15, 9.99, 'low', -1],
  ] as const)('keeps %s%% and raw room, blocking only toward the edge', (pct, high, low, edge, sign) => {
    for (const score of [0, 35, -35]) {
      expect(room(pct, high, low, score)).toEqual({
        status: 'extended', positionPct: pct, roomToHighBps: high, roomToLowBps: low,
        edge, extended: true, blockedInDirection: score * sign > 0,
      });
    }
  });

  it('allows exact limits and identifies a narrow range on both sides', () => {
    for (const pct of [10, 90]) expect(room(pct, 10, 10, 40)).toMatchObject({ status: 'open', extended: false, blockedInDirection: false });
    for (const score of [35, -35]) expect(room(50, 5, 5, score)).toMatchObject({ edge: 'both', blockedInDirection: true });
    expect(room(NaN, 10, 10, 40).status).toBe('unavailable');
  });

  it.each(['v7', 'v8'] as const)('keeps missing %s range unavailable', version => {
    const [result] = scoreMarketForecast(events, unknownContext(asOf), asOf, 'US100', FORECAST_POLICIES[version]);
    expect(desk({ marketMove: result.forecast?.marketMove }).room).toMatchObject({
      status: 'unavailable', positionPct: null, extended: false, blockedInDirection: false,
    });
  });
});

describe('scoped calendar window', () => {
  const release = (minutes: number, patch: Partial<CalendarEvent> = {}): CalendarEvent => ({
    id: String(minutes), title: 'US CPI', currency: 'USD', impact: 'high', time: at(minutes), affects: ['US100'],
    actual: null, previous: null, forecast: null, ...patch,
  });

  it('selects the earliest qualifying event from unsorted releases without reordering the input', () => {
    const calendar = [release(180), release(-1), release(20, { affects: ['GBPUSD'] }), release(30, { impact: 'medium' }), release(45)];
    const before = structuredClone(calendar);
    expect(desk({ calendar }).eventRisk).toEqual({
      status: 'event_soon', nextEvent: { title: 'US CPI', currency: 'USD', time: at(45), minutesUntil: 45 }, label: 'US CPI in 45m',
    });
    expect(calendar).toEqual(before);
    expect(desk({ symbol: 'DJ30', calendar }).eventRisk.status).toBe('clear');
    expect(desk({ calendar, calendarVerified: false }).eventRisk).toEqual({ status: 'unverified', label: 'Calendar unverified' });
  });

  it('includes both endpoints, excludes one millisecond later and fails closed with no clock', () => {
    for (const minutes of [0, 240]) expect(desk({ calendar: [release(minutes)] }).eventRisk.status).toBe('event_soon');
    expect(desk({ calendar: [release(240, { time: new Date(Date.parse(at(240)) + 1).toISOString() })] }).eventRisk.status).toBe('clear');
    expect(desk({ asOf: 'bad' }).eventRisk.status).toBe('unverified');
  });

  it.each([[-1, 'now'], [0, 'now'], [45, 'in 45m'], [60, 'in 1h'], [130, 'in 2h 10m'], [240, 'in 4h']] as const)(
    'formats %s minutes', (minutes, label) => expect(formatCountdown(at(minutes), now)).toBe(label),
  );
  it('does not invent a countdown on invalid input', () => {
    expect(formatCountdown('invalid', now)).toBe('');
    expect(formatCountdown(asOf, NaN)).toBe('');
  });
});

describe('display-only context and labels', () => {
  it('attaches neutral tape to the live v10 snapshot without changing the replay digest or outcomes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v10');
    vi.mocked(getEvents).mockResolvedValueOnce({
      events: produce(100.05, 99.933), context: unknownContext(asOf), source: 'live', cachedAt: asOf,
      nextEvent: null, sourceHealth: { market_data: 'ok' },
    });
    const snapshot = await buildBiasSnapshot('US100').finally(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });
    expect(snapshot.results[0]).toMatchObject({
      biasScore: 0, grade: { grade: 'none' },
      forecast: { modelVersion: FORECAST_POLICIES.v10.version, deskContext: {
        tape: { dxy: { change: 0.05, alignment: 'neutral' }, yields: { change: 0.01, alignment: 'neutral' } },
        eventRisk: { status: 'unverified' },
      } },
    });
    const withoutDesk = structuredClone(snapshot);
    delete withoutDesk.results[0].forecast!.deskContext;
    const before = buildMacroSnapshotRows(withoutDesk)!;
    const after = buildMacroSnapshotRows(snapshot)!;
    expect(after.inputs.digest).toBe(before.inputs.digest);
    expect(after.rows[0].inputs_digest).toBe(before.inputs.digest);
    expect(after).toEqual(before);
    expect(buildMacroSnapshotRows({ ...snapshot, evidence: { ...snapshot.evidence!, events: [] } })?.inputs.digest).not.toBe(before.inputs.digest);
  });

  it.each([
    ['A', 'long', 'High · Long', 'High conviction · Long'],
    ['A', 'short', 'High · Short', 'High conviction · Short'],
    ['B', 'long', 'Medium · Long', 'Medium conviction · Long'],
    ['B', 'short', 'Medium · Short', 'Medium conviction · Short'],
    ['none', null, 'No Call', 'Low conviction'],
    ['A', null, 'No Call', 'High conviction'],
    ['B', null, 'No Call', 'Medium conviction'],
  ] as const)('separates call labels from the grade badge for %s / %s', (grade, side, call, badge) => {
    const graded: SignalGradeResult = { grade, side, checks: [] };
    expect(convictionLabel({ ...biasSnapshot().results[0], grade: graded })).toBe(call);
    expect(signalCallBadge(graded)).toBe(call);
    expect(gradeBadge(graded)).toBe(badge);
  });

  it('keeps legacy ungraded conviction and neutral labels', () => {
    const row = { ...biasSnapshot().results[0], grade: undefined };
    expect(convictionLabel({ ...row, direction: 'bullish', conviction: 'high' })).toBe('High conviction');
    expect(convictionLabel({ ...row, direction: 'bearish', conviction: 'medium' })).toBe('Medium conviction');
    expect(convictionLabel({ ...row, direction: 'bullish', conviction: 'low' })).toBe('Low conviction');
    expect(convictionLabel({ ...row, direction: 'neutral', eventCount: 2 })).toBe('Factors are balanced');
    expect(convictionLabel({ ...row, direction: 'neutral', eventCount: 0 })).toBe('No fresh factors');
    expect(gradeBadge(undefined)).toBe('Low conviction');
    expect(signalCallBadge(undefined)).toBe('No Call');
  });
});
