import { describe, expect, it } from 'vitest';
import { scoreMacroAlignment } from '../alignment';
import { computeRange24h } from '../asset-momentum';
import { buildMacroInputs, unknownContext } from '../macro-context';
import { buildMarketEvents, type IntradayBar, type MarketInstrument, type PriceDataset } from '../market-evidence';
import { FORECAST_V8_POLICY as v8, FORECAST_V9_POLICY as v9 } from '../scoring-policy';
import { gradeSignal } from '../signal-grade';
import type { AssetSymbol, BiasResult, CalendarEvent, MacroEvent, ScoredEvent } from '../types';
import { contextFixture } from './fixtures/macro';

const asOf = '2026-12-21T12:00:00.000Z';
const at = (hours: number) => new Date(Date.parse(asOf) + hours * 3_600_000).toISOString();

/** A non-recap causal headline: counts as fresh news under every policy. */
const headline = (id: string, scoreChange: number, sourceName: string, hoursAgo: number, patch: Partial<ScoredEvent> = {}): ScoredEvent => ({
  id, category: 'fed_tone', country: 'US', title: id, description: id, impact: 'medium', scoreChange, sourceName,
  evidenceType: 'headline', timestamp: at(-hoursAgo), ...patch,
});

/** A verified release; CPI m/m has a frozen standard deviation of 0.1, so z = (actual - 0.2) / 0.1. */
const surprise = (id: string, scoreChange: number, actual: number, hoursAgo: number, patch: Partial<ScoredEvent> = {}): ScoredEvent => ({
  id, category: 'inflation', country: 'US', title: id, description: id, impact: 'high', scoreChange, sourceName: 'BLS',
  evidenceType: 'surprise', timestamp: at(-hoursAgo), seriesId: 'release:US:CPI m/m',
  releaseEvidence: { actual, estimate: 0.2, consensusFirstSeenAt: at(-48), releasedAt: at(-hoursAgo) }, ...patch,
});

const marketEvent = (id: string, category: 'dollar_strength' | 'yields', scoreChange: number, hoursAgo: number, country = 'US'): ScoredEvent => ({
  id, category, country, title: id, description: id, impact: 'medium', scoreChange, evidenceType: 'market', timestamp: at(-hoursAgo),
});

const range = (positionPct: number, roomToHighBps: number, roomToLowBps: number) =>
  ({ high: 110, low: 90, positionPct, roomToHighBps, roomToLowBps });

/** GBPUSD where every v9 check passes; `sign` mirrors it to a bearish setup. */
function base(sign: 1 | -1 = 1, rangeFixture: ReturnType<typeof range> | null = range(50, 500, 500)): BiasResult {
  return {
    symbol: 'GBPUSD', name: 'British Pound / US Dollar', biasScore: 55 * sign, biasPercent: 55 * sign,
    direction: sign > 0 ? 'bullish' : 'bearish', strength: 'strong', conviction: 'high', signal: sign > 0 ? 'strong_buy' : 'strong_sell',
    dailyLabel: '', drivers: [], confirmationRatio: 100, eventCount: 6, confidenceCount: 2, totalPossibleSignals: 2, history: [], lastUpdated: asOf,
    events: [
      headline('reuters', 20 * sign, 'Reuters', 1),
      headline('fxstreet', 15 * sign, 'FXStreet', 2),
      { id: 'us-trend', category: 'inflation', country: 'US', title: 'US trend', description: 'US trend', impact: 'high', scoreChange: 5 * sign, evidenceType: 'trend', timestamp: at(-3) },
      { id: 'gb-trend', category: 'inflation', country: 'GB', title: 'UK trend', description: 'UK trend', impact: 'high', scoreChange: 5 * sign, evidenceType: 'trend', timestamp: at(-3) },
      marketEvent('dxy', 'dollar_strength', 5 * sign, 1),
      marketEvent('yield', 'yields', 5 * sign, 1),
    ],
    alignment: { modelVersion: 'test', horizonHours: 4, status: 'aligned', marketConfirmation: 'confirming', reasons: [],
      context: { ...unknownContext(asOf), complete: true }, probability: null, validation: 'unvalidated' },
    forecast: { modelVersion: v9.version, horizonHours: 4, issuedAt: asOf, expiresAt: at(4), basis: 'mixed',
      components: { news: { score: 50 * sign, weight: 0.7 }, macro: { score: 12 * sign, weight: 0.3 } },
      summary: '', limitations: [], sourceCount: 2, latestEvidenceAt: at(-1), latestNewsAt: at(-1), macroBiasScore: 20 * sign, probability: null,
      ...(rangeFixture ? { marketMove: { ticker: 'GBPUSD=X', proxy: false, price: 100, previousClose: 99, sessionChangePercent: 1, recentChangePercent: 0.1, range24h: rangeFixture } } : {}) },
  };
}

const ctx = { asOf, calendar: [] as CalendarEvent[], calendarVerified: true, inputsHealthy: true };
const grade9 = (result: BiasResult) => gradeSignal(result, { ...ctx, policy: v9 });
const check = (result: ReturnType<typeof gradeSignal>, id: string) => result.checks.find(c => c.id === id);
const withEvents = (result: BiasResult, events: ScoredEvent[], latestNewsAt: string | null = result.forecast!.latestNewsAt): BiasResult =>
  ({ ...result, events, forecast: { ...result.forecast!, latestNewsAt } });
const nonHeadlines = (result: BiasResult) => result.events.filter(event => event.evidenceType !== 'headline');

describe('v9 fresh_news catalyst rule', () => {
  it('passes on a supporting non-recap headline and grades A', () => {
    const result = grade9(base());
    expect(result).toMatchObject({ grade: 'A', side: 'long' });
    expect(check(result, 'fresh_news')).toMatchObject({ passed: true, label: expect.stringContaining('release surprise') });
  });

  it.each([[0.5, true], [6, true], [6.01, false]])('headline %s h old: fresh_news passed=%s (6 h boundary is inclusive)', (hoursAgo, passed) => {
    const aged = withEvents(base(), [headline('reuters', 20, 'Reuters', hoursAgo), ...nonHeadlines(base())], at(-hoursAgo));
    expect(check(grade9(aged), 'fresh_news')?.passed).toBe(passed);
  });

  it('does not count a headline that opposes the direction', () => {
    const opposing = withEvents(base(), [headline('opposing', -20, 'Reuters', 1), ...nonHeadlines(base())]);
    expect(check(grade9(opposing), 'fresh_news')?.passed).toBe(false);
  });

  it.each([[0.3, true], [0.35, true], [0.29, false]])('release surprise with actual %s vs estimate 0.2: passed=%s (|z| >= 1.0 inclusive)', (actual, passed) => {
    // No fresh headline at all: the surprise alone must carry the check.
    const result = withEvents(base(), [surprise('cpi', 12, actual, 1), ...nonHeadlines(base())], null);
    expect(check(grade9(result), 'fresh_news')?.passed).toBe(passed);
  });

  it('counts a bearish surprise by its absolute z for a short setup', () => {
    const short = withEvents(base(-1), [surprise('cpi', -12, 0.1, 1), ...nonHeadlines(base(-1))], null);
    expect(check(grade9(short), 'fresh_news')?.passed).toBe(true);
  });

  it('rejects a fresh surprise that opposes the direction, and one without verified release evidence', () => {
    const opposing = withEvents(base(), [surprise('cpi', -12, 0.5, 1), ...nonHeadlines(base())], null);
    expect(check(grade9(opposing), 'fresh_news')?.passed).toBe(false);
    const unverified = withEvents(base(), [surprise('cpi', 12, 0.5, 1, { releaseEvidence: undefined }), ...nonHeadlines(base())], null);
    expect(check(grade9(unverified), 'fresh_news')?.passed).toBe(false);
  });

  it('rejects a strong surprise older than 6 hours', () => {
    const stale = withEvents(base(), [surprise('cpi', 12, 0.5, 6.5), ...nonHeadlines(base())], null);
    const result = grade9(stale);
    expect(check(result, 'fresh_news')).toMatchObject({ passed: false, detail: expect.stringContaining('|z| >= 1.0') });
    expect(result.grade).toBe('none');
  });

  it.each([
    ['asset-specific recap', { category: 'asset_sentiment' as const, symbol: 'GBPUSD' as AssetSymbol }],
    ['index risk recap', { category: 'risk_sentiment' as const, symbol: 'US500' as AssetSymbol }],
  ])('rejects a %s as the only fresh headline', (_name, patch) => {
    const recapOnly = withEvents(base(), [headline('recap-a', 20, 'Reuters', 1, patch), headline('recap-b', 15, 'FXStreet', 1, patch), ...nonHeadlines(base())]);
    const result = grade9(recapOnly);
    expect(check(result, 'fresh_news')?.passed).toBe(false);
    expect(result.grade).toBe('none');
    // v8 still counts the same recap as news, so the rule is a v9 behavior, not a fixture artifact.
    expect(check(gradeSignal(recapOnly, { ...ctx, policy: v8 }), 'fresh_news')?.passed).toBe(true);
  });

  it('keeps fresh_news passing when a recap sits beside a genuine causal headline', () => {
    const mixed = withEvents(base(), [headline('recap', 20, 'Reuters', 1, { category: 'asset_sentiment' }), ...base().events]);
    expect(check(grade9(mixed), 'fresh_news')?.passed).toBe(true);
  });

  it('rejects slow FRED trend-only input even when it is fresh and supportive', () => {
    const trendOnly = withEvents(base(), nonHeadlines(base()), null);
    expect(trendOnly.events.some(event => event.evidenceType === 'trend' && event.scoreChange > 0)).toBe(true);
    const result = grade9(trendOnly);
    expect(check(result, 'fresh_news')).toMatchObject({ passed: false, detail: expect.stringContaining('non-recap headline') });
    expect(result.grade).toBe('none');
  });
});

describe('v9 opposing-tape veto', () => {
  it.each([
    ['dollar_strength' as const, 'Fresh US dollar move opposes this direction'],
    ['yields' as const, 'Fresh US yield move opposes this direction'],
  ])('a fresh opposing US %s event blocks the signal even beside a supporting one', (category, text) => {
    const result = grade9({ ...base(), events: [...base().events, marketEvent('opposing', category, -5, 2)] });
    expect(result).toMatchObject({ grade: 'none', side: null });
    expect(check(result, 'market_confirms')).toMatchObject({ passed: false, detail: expect.stringContaining(text) });
    expect(check(result, 'market_confirms')?.detail).toContain('blocking both A and B signals');
  });

  it('names both markets when dollar and yields oppose together', () => {
    const events = [...base().events.filter(event => event.evidenceType !== 'market'), marketEvent('dxy-opp', 'dollar_strength', -5, 1), marketEvent('y-opp', 'yields', -5, 1)];
    expect(check(grade9({ ...base(), events }), 'market_confirms')?.detail).toBe('Fresh US dollar and yield moves oppose this direction, blocking both A and B signals.');
  });

  it('turns what v8 would grade B into no signal, so the veto is not only a market_confirms miss', () => {
    const opposed = { ...base(), events: base().events.map(event => event.id === 'yield' ? { ...event, scoreChange: -5 } : event) };
    expect(gradeSignal(opposed, { ...ctx, policy: v8 }).grade).toBe('B');
    expect(grade9(opposed).grade).toBe('none');
  });

  it('mirrors for a short setup against a rising dollar', () => {
    const result = grade9({ ...base(-1), events: [...base(-1).events, marketEvent('opposing', 'dollar_strength', 5, 1)] });
    expect(result.grade).toBe('none');
    expect(check(result, 'market_confirms')?.detail).toContain('US dollar move opposes');
  });

  it.each([[4, 'none'], [4.01, 'A']])('opposing event %s h old: grade %s (4 h boundary is inclusive)', (hoursAgo, expected) => {
    expect(grade9({ ...base(), events: [...base().events, marketEvent('opposing', 'yields', -5, hoursAgo)] }).grade).toBe(expected);
  });

  it.each([
    ['a non-US observation', marketEvent('gb-yield', 'yields', -5, 1, 'GB')],
    ['a headline with an opposing yields tag', { ...headline('y-headline', -5, 'Reuters', 1), category: 'yields' as const }],
  ])('does not veto on %s', (_name, opposing) => {
    const result = grade9({ ...base(), events: [...base().events, opposing] });
    expect(result.grade).toBe('A');
    expect(check(result, 'market_confirms')?.detail).toBeUndefined();
  });
});

describe('v9 room_to_run', () => {
  const room = (rangeFixture: ReturnType<typeof range> | null, sign: 1 | -1 = 1) => check(grade9(base(sign, rangeFixture)), 'room_to_run');

  it('is an eighth, required check under v9', () => {
    const result = grade9(base());
    expect(result.checks.map(c => c.id)).toEqual(['fresh_news', 'macro_match', 'two_sources', 'agreement', 'market_confirms', 'no_event_risk', 'healthy_inputs', 'room_to_run']);
    expect(grade9(base(1, range(95, 500, 500)))).toMatchObject({ grade: 'none', side: null });
  });

  it.each([
    ['mid-range', range(50, 500, 500), true],
    ['position exactly 90', range(90, 500, 500), true],
    ['position just over 90', range(90.01, 500, 500), false],
    ['room to high exactly 10 bps', range(50, 10, 500), true],
    ['room to high just under 10 bps', range(50, 9.99, 500), false],
    ['near the 24h low is fine for a long', range(5, 500, 5), true],
  ])('long, %s', (_name, fixture, passed) => {
    expect(room(fixture)?.passed).toBe(passed);
  });

  it.each([
    ['mid-range', range(50, 500, 500), true],
    ['position exactly 10', range(10, 500, 500), true],
    ['position just under 10', range(9.99, 500, 500), false],
    ['room to low exactly 10 bps', range(50, 500, 10), true],
    ['room to low just under 10 bps', range(50, 500, 9.99), false],
    ['near the 24h high is fine for a short', range(95, 5, 500), true],
  ])('short, %s', (_name, fixture, passed) => {
    expect(room(fixture, -1)?.passed).toBe(passed);
  });

  describe('from a live price outside the completed-bar range', () => {
    /** 18 completed hourly bars spanning 90..110, so only the live price moves position and room. */
    const bars: IntradayBar[] = Array.from({ length: 18 }, (_, i) => {
      const open = Date.parse(asOf) - (i + 1) * 3_600_000;
      return { openTime: new Date(open).toISOString(), closeTime: new Date(open + 3_600_000).toISOString(), open: 100, high: i === 1 ? 110 : 108, low: i === 1 ? 90 : 92, close: 100 };
    });
    const graded = (live: number | undefined, sign: 1 | -1) => grade9(base(sign, computeRange24h(bars, asOf, live)));

    it('blocks a long priced above the 24h high even though the last completed close had room', () => {
      expect(graded(undefined, 1)).toMatchObject({ grade: 'A', side: 'long' });
      const result = graded(120, 1);
      expect(computeRange24h(bars, asOf, 120)).toMatchObject({ positionPct: 150 });
      expect(check(result, 'room_to_run')?.passed).toBe(false);
      expect(result).toMatchObject({ grade: 'none', side: null });
    });

    it('blocks a short priced below the 24h low, mirroring the long', () => {
      expect(graded(undefined, -1)).toMatchObject({ grade: 'A', side: 'short' });
      const result = graded(80, -1);
      expect(check(result, 'room_to_run')?.passed).toBe(false);
      expect(result).toMatchObject({ grade: 'none', side: null });
    });

    it('still passes a long whose live price sits mid-range', () => {
      expect(graded(100, 1)).toMatchObject({ grade: 'A', side: 'long' });
    });
  });

  it('explains a long that has run to the top of its range', () => {
    const result = grade9(base(1, range(95, 40, 960)));
    expect(check(result, 'room_to_run')).toMatchObject({ passed: false, detail: expect.stringContaining('95% of its 24h range') });
    expect(result.grade).toBe('none');
  });

  it('explains a short that has no room to the low', () => {
    expect(room(range(50, 500, 4), -1)?.detail).toContain('4.0 bps of room to the 24h low');
  });

  it('fails closed when the 24h range is missing, so no signal is issued', () => {
    const result = grade9(base(1, null));
    expect(check(result, 'room_to_run')).toMatchObject({ passed: false, detail: expect.stringContaining('unavailable') });
    expect(result).toMatchObject({ grade: 'none', side: null });
  });

  it('fails closed on a degenerate range', () => {
    expect(room({ high: 100, low: 100, positionPct: 50, roomToHighBps: 500, roomToLowBps: 500 })?.passed).toBe(false);
    expect(room({ ...range(50, 500, 500), positionPct: Number.NaN })?.passed).toBe(false);
  });
});

describe('v9 rates_sensitive yields gate', () => {
  const context = { ...buildMacroInputs(contextFixture(), asOf).context, regime: 'rates_sensitive' as const };
  const indices: AssetSymbol[] = ['US100', 'US500', 'DJ30'];
  const activity: [MacroEvent['category'], string][] = [['employment', 'strong'], ['gdp', 'beat'], ['pmi', 'beat'], ['retail_sales', 'beat']];

  const dataset = (instrument: MarketInstrument, quotes: [hours: number, close: number][]): PriceDataset => ({
    schemaVersion: 1, instrument, provider: 'Yahoo', intervalMinutes: 60, fetchedAt: asOf,
    bars: quotes.map(([hour, close], i) => {
      const open = quotes[i - 1]?.[1] ?? close;
      return { openTime: at(hour - 1), closeTime: at(hour), open, close, high: Math.max(open, close), low: Math.min(open, close) };
    }),
  });
  /** Real producer output: ZN futures falling 100 -> 99.33 means rising yields; the cash series rises 4.0 -> 4.1. */
  const zn = dataset('ZN', [[-6, 100], [-1, 99.6], [0, 99.33]]);
  const cash = dataset('US10Y', [[-6, 4.0], [-1, 4.05], [0, 4.1]]);
  const rolling = { baseline: v8.marketBaseline };
  const futuresYield = () => buildMarketEvents({ ZN: zn, US10Y: cash }, at(0.5), rolling).find(event => event.category === 'yields')!;
  const cashYield = () => buildMarketEvents({ US10Y: cash }, at(0.5), rolling).find(event => event.category === 'yields')!;

  const strongActivity = (category: MacroEvent['category'], value: string): MacroEvent => ({
    id: `activity:${category}`, category, value, evidenceType: 'surprise', title: `US ${category} ${value}`, description: `US ${category} ${value}`,
    country: 'US', impact: 'high', timestamp: at(-1),
  });
  /** Score of the activity event itself, so a yields event's own contribution cannot mask the result. */
  const activityScore = (symbol: AssetSymbol, category: MacroEvent['category'], value: string, extra: MacroEvent[], policy = v9.alignment, now = at(0.5)) =>
    scoreMacroAlignment([strongActivity(category, value), ...extra], context, now, symbol, policy)[0]
      .events.find(event => event.id === `activity:${category}`)?.scoreChange ?? 0;

  it('produces ZN=F and cash events the gate can tell apart', () => {
    expect(futuresYield()).toMatchObject({ value: 'rising', country: 'US', evidenceType: 'market', sourceName: 'Yahoo (ZN=F)' });
    expect(cashYield()).toMatchObject({ value: 'rising', country: 'US', evidenceType: 'market', sourceName: 'Yahoo' });
  });

  it.each(indices.flatMap(symbol => activity.map(([category, value]) => [symbol, category, value] as const)))(
    '%s: strong %s activity is not bearish without a fresh rising ZN=F yield, and is with one', (symbol, category, value) => {
      expect(activityScore(symbol, category, value, [])).toBe(0);
      expect(activityScore(symbol, category, value, [futuresYield()])).toBeLessThan(0);
      // v8 has no gate: the same input is bearish with no yields evidence at all.
      expect(activityScore(symbol, category, value, [], v8.alignment)).toBeLessThan(0);
    });

  it.each(indices)('%s: a ^TNX cash-fallback yield event does not unlock the bearish flip', symbol => {
    expect(activityScore(symbol, 'employment', 'strong', [cashYield()])).toBe(0);
  });

  it.each(indices)('%s: a stale (>4 h) ZN=F event does not unlock it, but one exactly 4 h old does', symbol => {
    const aged = (hours: number): MacroEvent => ({ ...futuresYield(), timestamp: at(0.5 - hours), expiresAt: at(0.5 - hours + 8) });
    expect(activityScore(symbol, 'employment', 'strong', [aged(4.1)])).toBe(0);
    expect(activityScore(symbol, 'employment', 'strong', [aged(4)])).toBeLessThan(0);
  });

  it('only a rising reading unlocks it, and only a US one', () => {
    expect(activityScore('US500', 'employment', 'strong', [{ ...futuresYield(), value: 'falling' }])).toBe(0);
    expect(activityScore('US500', 'employment', 'strong', [{ ...futuresYield(), country: 'GB' }])).toBe(0);
  });

  it('leaves weak activity alone: it stays bullish in a rates-sensitive regime with or without the yield', () => {
    expect(activityScore('US500', 'employment', 'weak', [])).toBeGreaterThan(0);
    expect(activityScore('US500', 'employment', 'weak', [futuresYield()])).toBeGreaterThan(0);
  });
});

describe('v8 parity', () => {
  const grade8 = (result: BiasResult) => gradeSignal(result, { ...ctx, policy: v8 });

  it('still grades on the original seven checks with no room_to_run, even when the range is missing', () => {
    const result = grade8(base(1, null));
    expect(result.checks.map(c => c.id)).toEqual(['fresh_news', 'macro_match', 'two_sources', 'agreement', 'market_confirms', 'no_event_risk', 'healthy_inputs']);
    expect(result).toMatchObject({ grade: 'A', side: 'long' });
    expect(check(result, 'fresh_news')?.label).toBe('Fresh news (under 6 h) supports it');
  });

  it('ignores an exhausted 24h range, and a conflicting dollar move does not veto while supporting ones still confirm', () => {
    expect(grade8(base(1, range(99, 1, 990))).grade).toBe('A');
    const opposed = grade8({ ...base(), events: [...base().events, marketEvent('opposing', 'dollar_strength', -5, 1)] });
    expect(opposed.grade).toBe('A');
    expect(check(opposed, 'market_confirms')?.detail).toBeUndefined();
  });

  it('keeps the v8 headline rule: trend-only input without a headline still fails fresh_news', () => {
    expect(check(grade8(withEvents(base(), nonHeadlines(base()), null)), 'fresh_news')?.passed).toBe(false);
  });
});
