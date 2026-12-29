import { describe, expect, it } from 'vitest';
import { scoreMacroAlignment } from '../alignment';
import { scoreMarketForecast } from '../forecast';
import { unknownContext } from '../macro-context';
import { FORECAST_POLICIES } from '../scoring-policy';
import { gradeSignal, type GradeCheckId } from '../signal-grade';
import type { AssetSymbol, BiasResult, MacroEvent, ScoredEvent } from '../types';

const { v7, v8, v9, v10 } = FORECAST_POLICIES;
const asOf = '2026-12-29T14:00:00.000Z';
const ago = (hours: number) => new Date(Date.parse(asOf) - hours * 3_600_000).toISOString();
const context = { ...unknownContext(asOf), complete: true, regime: 'rates_sensitive' as const };
const indices = ['US100', 'US500', 'DJ30'] as const;
const grade = (result: BiasResult, policy = v10) => gradeSignal(result, {
  asOf, policy, calendar: [], calendarVerified: true, inputsHealthy: true,
});
const check = (result: ReturnType<typeof grade>, id: GradeCheckId) => result.checks.find(c => c.id === id)!;
const event = (id: string, scoreChange: number, patch: Partial<ScoredEvent> = {}): ScoredEvent => ({
  id, title: id, description: id, category: 'fed_tone', impact: 'high', scoreChange,
  timestamp: ago(1), country: 'US', sourceName: id, evidenceType: 'headline', ...patch,
});
const trend = (seriesId: string, scoreChange = 5, country = 'US') => event(seriesId, scoreChange, {
  seriesId, category: 'inflation', evidenceType: 'trend', country,
});
const tape = (id: 'DXY' | 'US10Y', score: number, age = 1) => event(id, score, {
  evidenceType: 'market', category: id === 'DXY' ? 'dollar_strength' : 'yields', seriesId: id, timestamp: ago(age),
});
const news = [event('News Desk', 15), event('Reuters', 10)];
const economic = [trend('CPI'), trend('PCE')];
const confirming = [tape('DXY', 4), tape('US10Y', 4)];

function setup({
  symbol = 'US500', macro = economic, stories = news, market = confirming, suppressed = 0, score = 55,
}: { symbol?: AssetSymbol; macro?: ScoredEvent[]; stories?: ScoredEvent[]; market?: ScoredEvent[]; suppressed?: number; score?: number } = {}): BiasResult {
  const [base] = scoreMarketForecast([], context, asOf, symbol, v10);
  const events = [...stories, ...macro, ...market];
  return {
    ...base, biasScore: score, biasPercent: score, direction: score > 0 ? 'bullish' : 'bearish', events, eventCount: events.length,
    alignment: { ...base.alignment!, marketConfirmation: 'confirming' },
    forecast: { ...base.forecast!, latestNewsAt: ago(1), macroBiasScore: score, ratesSensitiveSuppressedCount: suppressed,
      marketMove: { ticker: 'ES=F', proxy: true, price: 100, previousClose: 100, sessionChangePercent: 0, recentChangePercent: 0,
        range24h: { high: 110, low: 90, positionPct: 50, roomToHighBps: 1000, roomToLowBps: 1000 } } },
  };
}

describe('rates-sensitive equity macro match', () => {
  it('deduplicates a US series reported under both country spellings', () => {
    const cpi = trend('CPI', 5, 'US');
    const duplicate = { ...trend('CPI', 5, 'United States'), id: 'second-report' };
    const result = grade(setup({ macro: [cpi, duplicate] }));
    expect(check(result, 'macro_match')).toMatchObject({ passed: false, detail: expect.stringContaining('two economic') });
    expect(result.grade).toBe('none');
    expect(grade(setup({ macro: [cpi, { ...duplicate, seriesId: 'PCE' }] })).grade).toBe('A');
  });

  it('rejects a countryless copy of the US CPI series as the second economic series', () => {
    const cpi = trend('CPI');
    const duplicate = { ...cpi, id: 'unattributed-cpi', country: undefined };
    const result = grade(setup({ macro: [cpi, duplicate] }));
    expect(result.grade).toBe('none');
    expect(result.checks.filter(c => !c.passed).map(c => c.id)).toEqual(['macro_match']);
    expect(check(result, 'macro_match').detail).toContain('two economic data series');
    expect(grade(setup({ macro: [cpi, duplicate, trend('PCE')] })).grade).toBe('A');
  });

  it.each(indices)('%s needs complete context and active suppression for a one-series pass', symbol => {
    const result = setup({ symbol, macro: [trend('CPI')], suppressed: 1 });
    expect(grade(result)).toMatchObject({ grade: 'A', side: 'long' });
    expect(check(grade(result, v9), 'macro_match').passed).toBe(false);
    result.alignment!.context = { ...context, complete: false };
    expect(check(grade(result), 'macro_match').passed).toBe(false);
    result.alignment!.context = context;
    for (const count of [0, undefined]) {
      result.forecast!.ratesSensitiveSuppressedCount = count;
      expect(check(grade(result), 'macro_match')).toMatchObject({ passed: false, detail: expect.stringContaining('At least two') });
    }
  });

  it.each(indices)('%s rejects offsetting or opposing evidence even under suppression', symbol => {
    for (const score of [-5, -8]) {
      const result = grade(setup({ symbol, macro: [trend('CPI'), trend('PCE', score)], suppressed: 2 }));
      expect(check(result, 'macro_match').passed).toBe(false);
      expect(result.grade).toBe('none');
    }
  });

  it('explains the reduced threshold when US support is outweighed by other evidence', () => {
    const result = setup({ macro: [trend('CPI'), trend('PMI', -8, 'GB')], suppressed: 1 });
    expect(check(grade(result), 'macro_match')).toMatchObject({ passed: false, detail: expect.stringContaining('one net-supporting US') });
    result.forecast!.ratesSensitiveSuppressedCount = 0;
    expect(check(grade(result), 'macro_match').detail).toContain('two economic data series');
  });

  it.each(['growth_sensitive', 'mixed', 'unknown'] as const)('requires two series in %s', regime => {
    const result = setup({ macro: [trend('CPI')], suppressed: 1 });
    result.alignment!.context = { ...context, regime };
    expect(check(grade(result), 'macro_match')).toMatchObject({ passed: false, detail: expect.stringContaining('two economic') });
  });

  it.each(['XAUUSD', 'BTCUSD', 'GBPUSD', 'EURUSD', 'USDJPY'] as const)('does not waive the second series for %s', symbol => {
    const local = { GBPUSD: 'GB', EURUSD: 'EU', USDJPY: 'JP', XAUUSD: 'US', BTCUSD: 'US' }[symbol];
    const single = setup({ symbol, macro: [trend('CPI')], suppressed: 1 });
    expect(check(grade(single), 'macro_match').passed).toBe(false);
    const second = trend(local === 'US' ? 'PCE' : 'CPI', 5, local);
    expect(check(grade(setup({ symbol, macro: [trend('CPI'), second] })), 'macro_match').passed).toBe(true);
  });

  it('counts distinct country/series keys, falling back to category only when necessary', () => {
    const first = trend('CPI');
    const duplicate = { ...first, id: 'second', country: ' us ', evidenceType: 'surprise' as const };
    const pair = setup({ macro: [first, duplicate] });
    expect(check(grade(pair), 'macro_match').passed).toBe(false);
    expect(check(grade(pair, v9), 'macro_match').passed).toBe(true);
    const unnamed = [first, duplicate].map(row => ({ ...row, seriesId: undefined }));
    expect(check(grade(setup({ macro: unnamed })), 'macro_match').passed).toBe(false);
    unnamed[1].category = 'employment';
    expect(check(grade(setup({ macro: unnamed })), 'macro_match').passed).toBe(true);
  });
});

describe('the selected ZN=F reading controls both scoring passes', () => {
  const jobs: MacroEvent = {
    id: 'jobs', category: 'employment', value: 'strong', seriesId: 'PAYEMS', country: 'US', title: 'Payrolls beat',
    description: 'Payrolls beat', timestamp: ago(1), evidenceType: 'surprise', impact: 'high',
  };
  const yields = (value: string, hours: number): MacroEvent => ({
    ...jobs, id: value, seriesId: 'US10Y', category: 'yields', value, evidenceType: 'market', timestamp: ago(hours),
    sourceName: 'Yahoo (ZN=F)', title: 'US10Y (ZN=F futures)', description: value,
  });
  const jobsScore = (r: BiasResult) => r.events.find(e => e.id === jobs.id)?.scoreChange ?? 0;

  it.each(indices)('%s cannot relax macro match on a countryless activity surprise', symbol => {
    const cpi: MacroEvent = { ...jobs, id: 'cpi', seriesId: 'CPI', category: 'inflation', value: 'low' };
    const forecast = (country?: string) => scoreMarketForecast([cpi, { ...jobs, country }], context, asOf, symbol, v10)[0];
    const missing = forecast();
    expect(missing.forecast?.ratesSensitiveSuppressedCount).toBe(0);
    expect(check(grade(missing), 'macro_match').passed).toBe(false);
    const identified = forecast('United States');
    expect(identified.forecast?.ratesSensitiveSuppressedCount).toBe(1);
    expect(check(grade(identified), 'macro_match').passed).toBe(true);
  });

  it.each(indices)('%s ignores older rising yields after a flat or falling bar, regardless of input order', symbol => {
    const rising = yields('rising', 3);
    for (const value of ['neutral', 'falling']) {
      const latest = yields(value, 1);
      for (const events of [[jobs, rising, latest], [latest, rising, jobs]]) {
        const [result] = scoreMarketForecast(events, context, asOf, symbol, v10);
        expect(result.forecast?.ratesSensitiveSuppressedCount).toBe(1);
        expect(jobsScore(result)).toBe(0);
        expect(jobsScore(scoreMacroAlignment(events, context, asOf, symbol, v10.alignment)[0])).toBe(0);
        expect(jobsScore(scoreMarketForecast(events, context, asOf, symbol, v9)[0])).toBeLessThan(0);
        expect(jobsScore(scoreMacroAlignment(events, context, asOf, symbol, v9.alignment)[0])).toBeLessThan(0);
      }
    }
  });

  it.each(indices)('%s replaces rising US yields with the newer United States observation in both scoring passes', symbol => {
    const rising = yields('rising', 3);
    const falling = { ...yields('falling', 1), country: 'United States' };
    for (const input of [[jobs, rising, falling], [falling, rising, jobs]]) {
      const [forecast] = scoreMarketForecast(input, context, asOf, symbol, v10);
      const [alignment] = scoreMacroAlignment(input, context, asOf, symbol, v10.alignment);
      expect(forecast.forecast?.ratesSensitiveSuppressedCount).toBe(1);
      for (const result of [forecast, alignment]) {
        expect(result.events.filter(e => e.category === 'yields').map(e => e.id)).toEqual([falling.id]);
        expect(jobsScore(result)).toBe(0);
      }
    }
  });

  it.each(indices)('%s uses one series only when the forecast actually suppressed strong activity', symbol => {
    const cpi: MacroEvent = { ...jobs, id: 'cpi', seriesId: 'CPI', category: 'inflation', value: 'low' };
    const [held] = scoreMarketForecast([cpi, jobs, { ...jobs, id: 'duplicate' }], context, asOf, symbol, v10);
    expect(held.forecast?.ratesSensitiveSuppressedCount).toBe(1);
    expect(check(grade(held), 'macro_match').passed).toBe(true);
    const events = [jobs, yields('rising', 1)];
    const [flipped] = scoreMarketForecast(events, context, asOf, symbol, v10);
    expect(flipped.forecast?.ratesSensitiveSuppressedCount).toBe(0);
    expect(jobsScore(flipped)).toBeLessThan(0);
    expect(jobsScore(scoreMacroAlignment(events, context, asOf, symbol, v10.alignment)[0])).toBeLessThan(0);
    expect(check(grade(flipped), 'macro_match')).toMatchObject({ passed: false, detail: expect.stringContaining('two economic') });
  });
});

describe('fresh distinct outlets and bounded agreement', () => {
  it.each([
    ['Yahoo Finance equities', 'Yahoo Finance FX'],
    ['MarketWatch Market Pulse', 'marketwatch'],
  ])('does not turn %s and %s into independent votes for either check', (first, second) => {
    const stories = [event('first', 10, { sourceName: first }), event('second', 10, { sourceName: second })];
    const aliases = grade(setup({ stories }));
    expect(check(aliases, 'two_sources').passed).toBe(false);
    expect(aliases.grade).toBe('B');

    // With one outlet, support is 10 news + 5 macro + 8 tape against 11 opposing points.
    // A truly independent second outlet adds 5, taking agreement from 23/34 to 28/39.
    const counter = event('counter', -11, { category: 'risk_sentiment' });
    const disputed = grade(setup({ stories: [...stories, counter] }));
    expect(check(disputed, 'agreement').passed).toBe(false);
    expect(disputed.grade).toBe('none');
    const independent = grade(setup({ stories: [stories[0], { ...stories[1], sourceName: 'Reuters' }, counter] }));
    expect(check(independent, 'agreement').passed).toBe(true);
    expect(check(independent, 'two_sources').passed).toBe(true);
    expect(independent.grade).toBe('A');
  });

  it.each([
    ['Wire', 6, true], ['Wire', 6.001, false], ['Wire', -1, false],
    ['  NEWS   desk ', 1, false], [' ', 1, false],
  ] as const)('second outlet "%s", age %s h', (source, age, passed) => {
    const result = setup({ stories: [news[0], event('other', 10, { timestamp: ago(age), sourceName: source })] });
    expect(check(grade(result), 'two_sources').passed).toBe(passed);
    expect(grade(result).grade).toBe(passed ? 'A' : 'B');
    expect(check(grade(result, v9), 'two_sources').passed).toBe(true);
  });

  it('cannot turn disagreement into 70% agreement by repeating the same outlet or trend', () => {
    const spam = Array.from({ length: 30 }, (_, i) => event(String(i), 10, { sourceName: i % 2 ? 'Desk' : ' desk ' }));
    const stories = [...spam, event('counter', -20, { category: 'risk_sentiment' })];
    const result = setup({ stories, macro: [...economic, ...Array.from({ length: 20 }, (_, i) => trend('CPI' + i))] });
    expect(check(grade(result, v9), 'agreement').passed).toBe(true);
    expect(check(grade(result), 'agreement').passed).toBe(false);
    expect(grade(result).grade).toBe('none');
  });

  it.each([[7, true], [6, false]] as const)('checks the inclusive 70%% boundary at %s points for vs 3 against', (score, passed) => {
    const result = setup({ stories: [event('a', score), event('b', -3)], market: [], macro: [] });
    expect(check(grade(result), 'agreement').passed).toBe(passed);
  });
});

describe('direct-any market confirmation', () => {
  it('scores raw USA tape in both passes and vetoes a US100 long for either opposing leg', () => {
    const raw = (id: string, category: MacroEvent['category'], value: string, extra: Partial<MacroEvent>): MacroEvent => ({
      id, title: id, description: id, category, value, country: 'US', impact: 'high', timestamp: asOf, ...extra,
    });
    // Keep agreement above 70% even with both legs opposing. Only the tape veto should fail.
    const backdrop = [
      raw('Fed eases', 'fed_tone', 'dovish', { evidenceType: 'headline', sourceName: 'Reuters' }),
      raw('Risk appetite improves', 'risk_sentiment', 'risk_on', { evidenceType: 'headline', sourceName: 'MarketWatch' }),
      raw('Earnings beat', 'earnings', 'positive', { evidenceType: 'headline', sourceName: 'Yahoo Finance' }),
      raw('CPI cools', 'inflation', 'cooling', { evidenceType: 'trend', seriesId: 'CPI' }),
      raw('Hiring slows', 'employment', 'weakening', { evidenceType: 'trend', seriesId: 'PAYEMS' }),
      raw('range', 'price_momentum', 'neutral', {
        evidenceType: 'market', symbol: 'US100', marketMove: {
          ticker: 'NQ=F', proxy: true, price: 100, previousClose: 100, sessionChangePercent: 0, recentChangePercent: 0,
          range24h: { high: 110, low: 90, positionPct: 50, roomToHighBps: 1000, roomToLowBps: 1000 },
        },
      }),
    ];
    const score = (country: string, dollar: string, yieldMove: string, policy = v10) => {
      const events = [
        ...backdrop,
        raw('DXY', 'dollar_strength', dollar, { country, evidenceType: 'market', seriesId: 'DXY' }),
        raw('US10Y', 'yields', yieldMove, { country, evidenceType: 'market', seriesId: 'US10Y', sourceName: 'Yahoo (ZN=F)' }),
      ];
      const [forecast] = scoreMarketForecast(events, context, asOf, 'US100', policy);
      const [alignment] = scoreMacroAlignment(events, context, asOf, 'US100', policy.alignment);
      const legs = (result: BiasResult) => Object.fromEntries(result.events
        .filter(e => e.evidenceType === 'market').map(e => [e.seriesId, e.scoreChange]));
      return { forecast: legs(forecast), alignment: legs(alignment), bias: forecast.biasScore, graded: grade(forecast, policy) };
    };

    for (const country of ['US', 'United States', 'USA']) {
      expect(score(country, 'weak', 'falling').graded).toMatchObject({ grade: 'A', side: 'long' });
      for (const [dollar, yieldMove, DXY, US10Y] of [
        ['strong', 'falling', -10, 30], ['weak', 'rising', 10, -30], ['strong', 'rising', -10, -30],
      ] as const) {
        const result = score(country, dollar, yieldMove);
        expect(result.forecast, country).toEqual({ DXY, US10Y });
        expect(result.alignment, country).toEqual({ DXY, US10Y });
        expect(result.bias).toBeGreaterThanOrEqual(25);
        expect(result.graded.checks.filter(c => !c.passed).map(c => c.id)).toEqual(['market_confirms']);
        expect(result.graded).toMatchObject({ grade: 'none', side: null });
      }
    }

    // Legacy US100 accepts generic DXY, but its US yield rule did not recognize the USA alias.
    for (const policy of [v7, v8, v9]) {
      const legacy = score('USA', 'strong', 'rising', policy);
      expect(legacy.forecast, policy.id).toEqual({ DXY: -10 });
      expect(legacy.alignment, policy.id).toEqual({ DXY: -10 });
      expect(legacy.graded.grade).toBe('B');
      expect(score('US', 'strong', 'rising', policy).forecast).toEqual({ DXY: -10, US10Y: -30 });
    }
  });

  it('vetoes an otherwise grade A read when a USA-tagged DXY move opposes confirming yields', () => {
    const yields = tape('US10Y', 4);
    expect(grade(setup({ market: [yields] })).grade).toBe('A');
    const dxy = { ...tape('DXY', -4), country: 'USA' };
    const result = grade(setup({ market: [dxy, yields] }));
    expect(result).toMatchObject({ grade: 'none', side: null });
    expect(check(result, 'market_confirms')).toMatchObject({ passed: false, detail: expect.stringContaining('US dollar move opposes') });
    expect(result.checks.filter(c => !c.passed).map(c => c.id)).toEqual(['market_confirms']);
  });

  it.each(['DXY', 'US10Y'] as const)('%s alone confirms through 4h, and fresh opposition vetoes A and B', leg => {
    const other = leg === 'DXY' ? 'US10Y' : 'DXY';
    for (const rest of [[], [tape(other, 0)]]) {
      const result = setup({ market: [tape(leg, 4, 4), ...rest] });
      expect(grade(result)).toMatchObject({ grade: 'A', side: 'long' });
      expect(check(grade(result), 'market_confirms').passed).toBe(true);
      expect(grade(setup({ market: [tape(leg, 4, 4.001), ...rest] })).grade).toBe('B');
    }
    for (const rest of [[], [tape(other, 4)]]) {
      const vetoed = grade(setup({ market: [tape(leg, -4, 4), ...rest] }));
      expect(vetoed).toMatchObject({ grade: 'none', side: null });
      expect(check(vetoed, 'market_confirms')).toMatchObject({ passed: false, detail: expect.stringContaining('blocking both A and B') });
      expect(check(vetoed, 'agreement').passed).toBe(true);
      expect(grade(setup({ market: [tape(leg, -4, 4.001), ...rest] })).grade).toBe(rest.length ? 'A' : 'B');
    }
  });

  it('allows B with two sources and no confirmation, ignoring non-US tape', () => {
    for (const market of [[], [tape('DXY', 0), tape('US10Y', 0)], [{ ...tape('US10Y', 5), country: 'GB' }]]) {
      expect(grade(setup({ market })).grade).toBe('B');
      expect(grade(setup({ market, stories: [news[0]] })).grade).toBe('none');
    }
  });

  it.each([1, -1])('applies the absolute score floor for sign %s', sign => {
    const result = setup({ score: 25 * sign });
    result.events = result.events.map(e => ({ ...e, scoreChange: sign * e.scoreChange }));
    expect(grade(result)).toMatchObject({ grade: 'A', side: sign > 0 ? 'long' : 'short' });
    expect(grade({ ...result, biasScore: 24 * sign }).grade).toBe('none');
    for (const policy of [v7, v8, v9]) {
      expect(grade(result, policy).grade).toBe('none');
      expect(grade({ ...result, biasScore: 30 * sign }, policy).grade).toBe('A');
    }
  });

  it('pins the v7 alignment gate, v8 two-leg rule and v9 veto and range check', () => {
    const grades = (result: BiasResult) => [v7, v8, v9, v10].map(p => grade(result, p).grade);
    const result = setup();
    expect(grades(result)).toEqual(['A', 'A', 'A', 'A']);
    expect(grades(setup({ market: [tape('DXY', 4)] }))).toEqual(['B', 'B', 'B', 'A']);
    expect(grades(setup({ market: [tape('DXY', 4), tape('US10Y', -4)] }))).toEqual(['B', 'B', 'none', 'none']);
    result.alignment!.marketConfirmation = 'flat';
    expect(grades(result)).toEqual(['B', 'A', 'A', 'A']);
    result.forecast!.marketMove = undefined;
    expect(grades(result)).toEqual(['B', 'A', 'none', 'none']);
  });
});
