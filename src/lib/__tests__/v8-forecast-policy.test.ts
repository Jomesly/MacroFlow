import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyHeadline, classifierOptions, createEventFromClassification } from '../api/classifier';
import { surpriseZ } from '../calendar/us-actuals';
import { categoryCap } from '../engine';
import { releaseSurpriseZ, scoreMarketForecast } from '../forecast';
import { categoryDecayWeight, decayProfile, surpriseWeight } from '../freshness';
import { unknownContext } from '../macro-context';
import { activeForecastPolicy, FORECAST_V7_POLICY as v7, FORECAST_V8_POLICY as v8, policyCacheKey, policyForVersion } from '../scoring-policy';
import type { AssetSymbol, MacroEvent } from '../types';
import golden from './fixtures/headlines-golden.json';

const asOf = '2026-12-18T16:00:00.000Z';

function event(id: string, category: MacroEvent['category'], value: string, extra: Partial<MacroEvent> = {}): MacroEvent {
  return { id, category, value, title: id, description: id, timestamp: asOf, impact: 'high', country: 'US', ...extra };
}

function release(actual: number): MacroEvent {
  return event('US CPI release', 'inflation', 'high', {
    evidenceType: 'surprise', seriesId: 'release:US:CPI m/m',
    releaseEvidence: {
      actual, estimate: 0.2,
      consensusFirstSeenAt: '2026-12-17T00:00:00.000Z', releasedAt: asOf,
    },
  });
}

const forecast = (events: MacroEvent[], symbol: AssetSymbol, policy = v8) =>
  scoreMarketForecast(events, unknownContext(asOf), asOf, symbol, policy)[0];

describe('forecast policy selection', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([[undefined, v8], ['unknown', v8], ['v8', v8], ['v7', v7]] as const)(
    'uses the matching forecast version for configuration %s', async (setting, policy) => {
      vi.stubEnv('MACROFLOW_FORECAST_POLICY', setting);
      vi.resetModules();
      const { FORECAST_VERSION } = await import('../forecast');
      expect(activeForecastPolicy()).toBe(policy);
      expect(FORECAST_VERSION).toBe(policy.version);
      expect(FORECAST_VERSION === v7.version).toBe(policy.id === 'v7');
    },
  );

  it('reads the active version after the forecast module has loaded', async () => {
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v7');
    vi.resetModules();
    const { forecastVersion } = await import('../forecast');
    expect(forecastVersion()).toBe(v7.version);

    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v8');
    expect(forecastVersion()).toBe(v8.version);

    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v7');
    expect(forecastVersion()).toBe(v7.version);
  });

  it('separates v8 cache entries and looks up the policy on recorded versions', () => {
    expect(policyCacheKey('events', v7)).toBe('events');
    expect(policyCacheKey('events', v8)).toBe('events:v8');
    expect(policyForVersion(v7.version)).toBe(v7);
    expect(policyForVersion(v8.version)).toBe(v8);
    expect(policyForVersion('old-version')).toBeNull();
  });
});

describe('v8 evidence freshness and surprise magnitude', () => {
  it.each([
    ['risk_sentiment', 'headline', 3, 12], ['inflation', 'headline', 5, 12],
    ['inflation', 'surprise', 5, 24], ['fed_tone', 'headline', 12, 24],
    ['geopolitical', 'headline', 12, 24], ['crypto_regulation', 'headline', 12, 24],
  ])('decays %s %s with a %sh half-life and a %sh cutoff', (category, type, halfLifeHours, maxAgeHours) => {
    expect(decayProfile(category, type)).toEqual({ halfLifeHours, maxAgeHours });
    expect(categoryDecayWeight(0, category, type)).toBe(1);
    expect(categoryDecayWeight(halfLifeHours, category, type)).toBe(0.5);
    expect(categoryDecayWeight(maxAgeHours - 0.01, category, type)).toBeGreaterThan(0);
    expect(categoryDecayWeight(maxAgeHours + 0.01, category, type)).toBe(0);
    expect(categoryDecayWeight(-0.01, category, type)).toBe(0);
  });

  it.each([[0, 0], [-0.49, 0], [0.5, 1], [-1.49, 1], [1.5, 1.5], [-2, 1.5], [null, 1], [undefined, 1], [NaN, 1]])(
    'maps a surprise of %s z to weight %s', (z, weight) => expect(surpriseWeight(z)).toBe(weight),
  );

  it('standardizes CPI percentage points and payroll thousands with direction intact', () => {
    expect(surpriseZ('CPI m/m', 0.34, 0.2)).toBe(1.4);
    expect(surpriseZ('Non-Farm Employment Change', 90, 200)).toBe(-2);
    expect(surpriseZ('CPI m/m', NaN, 0.2)).toBeNull();
    expect(surpriseZ('Unknown indicator', 1, 0)).toBeNull();
  });

  it.each(['toString', 'constructor', '__proto__', 'hasOwnProperty'])(
    'rejects the inherited surprise standard deviation key "%s"', title => {
      expect(surpriseZ(title, 1, 0)).toBeNull();
    },
  );

  it('still standardizes a CPI surprise from an own release key', () => {
    expect(surpriseZ('CPI m/m', 0.4, 0.2)).toBe(2);
  });

  it('finds the calendar release title in the series id and requires verified release evidence', () => {
    const input = release(0.4);
    expect(releaseSurpriseZ(input)).toBe(2);
    expect(releaseSurpriseZ({ ...input, seriesId: 'CPI m/m' })).toBeNull();
    expect(releaseSurpriseZ({ ...input, seriesId: 'release:US:Unknown indicator' })).toBeNull();
    expect(releaseSurpriseZ({ ...input, releaseEvidence: undefined })).toBeNull();
  });
});

describe('v8 forecast scoring', () => {
  it.each(['US100', 'US500', 'DJ30'] as const)('weights a US retail sales surprise by regime for %s', symbol => {
    const input = event('US retail sales beat', 'retail_sales', 'beat', {
      evidenceType: 'surprise', seriesId: 'release:US:Retail Sales m/m',
      releaseEvidence: {
        actual: 0.6, estimate: 0.2,
        consensusFirstSeenAt: '2026-12-17T00:00:00.000Z', releasedAt: asOf,
      },
    });
    const context = unknownContext(asOf);
    const cases = [
      { regime: 'growth_sensitive', policy: v8, points: 10 },
      { regime: 'mixed', policy: v8, points: 5 },
      { regime: 'mixed', policy: v7, points: 0 },
      { regime: 'unknown', policy: v8, points: 0 },
      { regime: 'unknown', policy: v7, points: 0 },
    ] as const;

    for (const { regime, policy, points } of cases) {
      const [result] = scoreMarketForecast([input], { ...context, regime }, asOf, symbol, policy);
      expect(result, `${policy.id} in ${regime}`).toMatchObject({
        biasScore: points,
        forecast: { macroBiasScore: points },
        events: points ? [expect.objectContaining({ scoreChange: points })] : [],
      });
    }
  });

  it.each(['US100', 'US500', 'DJ30'] as const)('keeps %s price recaps visible without scoring the two classifier tags', symbol => {
    const recap = event('Index falls', 'asset_sentiment', 'bearish', { symbol });
    const riskTag = { ...recap, id: 'risk-tag', category: 'risk_sentiment', value: 'risk_off' } as const;
    const inputs = [recap, riskTag];
    expect(forecast([riskTag], symbol).biasScore).toBe(0);
    const result = forecast(inputs, symbol);
    expect(result).toMatchObject({ biasScore: 0, events: [], forecast: { modelVersion: v8.version, priceRecaps: [{ title: recap.title }] } });
    expect(result.forecast?.limitations.join(' ')).toMatch(/own price move.*context/i);
    expect(forecast(inputs, 'XAUUSD').forecast?.priceRecaps).toEqual([]);
    expect(forecast(inputs, symbol, v7)).toMatchObject({ biasScore: -45, forecast: { modelVersion: v7.version } });
    expect(forecast(inputs, symbol, v7).forecast).not.toHaveProperty('priceRecaps');
  });

  it('keeps a gold recap scoped to gold across classification and forecasting', () => {
    const title = 'Gold rallies to a fresh record high';
    const inputs = classifyHeadline(title, classifierOptions(v8))
      .map(row => createEventFromClassification(row, 'Fixture news', undefined, asOf));
    expect(forecast(inputs, 'XAUUSD')).toMatchObject({ biasScore: 0, forecast: { priceRecaps: [{ title }] } });
    expect(forecast(inputs, 'BTCUSD').forecast?.priceRecaps).toEqual([]);
    expect(forecast(inputs, 'XAUUSD', v7).biasScore).toBe(45);
  });

  it('scores the causal driver even when its article contains a conflicting price recap', () => {
    const catalyst = event('Gold falls as Fed turns dovish', 'fed_tone', 'dovish');
    const recap = { ...catalyst, id: 'recap', category: 'asset_sentiment', value: 'bearish', symbol: 'XAUUSD' } as const;
    const result = forecast([recap, catalyst], 'XAUUSD');
    expect(result.biasScore).toBeGreaterThan(0);
    expect(result.biasScore).toBe(forecast([catalyst], 'XAUUSD').biasScore);
    expect(result.events.map(row => row.id)).toEqual([catalyst.id]);
    expect(forecast([recap, catalyst], 'XAUUSD', v7).biasScore).toBe(-45);
  });

  it('drops an in-line CPI release from the forecast and alignment while v7 still scores it', () => {
    const input = release(0.23);
    expect(forecast([input], 'US100')).toMatchObject({ biasScore: 0, events: [], forecast: { macroBiasScore: 0 } });
    expect(forecast([input], 'US100', v7).biasScore).toBeLessThan(0);
  });

  it('caps a large CPI shock at the inflation category cap', () => {
    const input = release(1);
    const result = forecast([input], 'US100');
    expect(result.events.map(row => row.scoreChange)).toEqual([-categoryCap('inflation')]);
    expect(result.biasScore).toBe(-categoryCap('inflation'));
    expect(forecast([input], 'US100', v7).biasScore).toBe(-25);
  });

  it('gives a structured trend more influence under v8 than v7', () => {
    const trend = event('US inflation accelerating', 'inflation', 'accelerating', { evidenceType: 'trend' });
    const legacy = forecast([trend], 'EURUSD', v7);
    expect(legacy.biasScore).toBeLessThan(0);
    expect(forecast([trend], 'EURUSD').biasScore).toBeLessThan(legacy.biasScore);
  });
});

const label = ({ category, value, symbol }: { category: string; value: string; symbol?: string }) =>
  [category, value, symbol].filter(Boolean).join(':');
const channel = (key: string) => key.split(':').filter((_, index) => index !== 1).join(':');

describe('v8 headline classification', () => {
  it.each([
    { headline: 'Analysts expect hot U.S. CPI', legacy: [], current: [] },
    { headline: 'If U.S. inflation accelerates, yields climb', legacy: ['inflation:high', 'yields:rising'], current: [] },
    { headline: 'Could U.S. CPI rise further?', legacy: ['inflation:high'], current: [] },
    { headline: 'Hot U.S. CPI lifts yields', legacy: [], current: ['inflation:high'] },
    { headline: 'U.S. CPI rises 0.4% in May', legacy: ['inflation:high'], current: ['inflation:high'] },
    { headline: 'Could U.K. CPI rise further?', legacy: ['inflation:high'], current: [] },
    { headline: 'U.K. CPI rises 0.4% in May', legacy: ['inflation:high'], current: ['inflation:high'] },
    { headline: 'Could E.U. CPI rise further?', legacy: ['inflation:high'], current: [] },
    { headline: 'E.U. CPI rises 0.4% in May', legacy: ['inflation:high'], current: ['inflation:high'] },
  ])('classifies "$headline" under each policy', ({ headline, legacy, current }) => {
    expect(classifyHeadline(headline, classifierOptions(v8)).map(label)).toEqual(current);
    expect(classifyHeadline(headline, classifierOptions(v7)).map(label)).toEqual(legacy);
  });

  it.each([[v8, null], [v7, 29]] as const)('meets its gold-set precision and recall under $id', (policy, truePositives) => {
    const falsePositives: string[] = [];
    const directionFlips: string[] = [];
    let hits = 0;
    let expected = 0;
    for (const item of golden) {
      const actual = classifyHeadline(item.text, classifierOptions(policy)).map(label);
      expected += item.expect.length;
      hits += item.expect.filter(key => actual.includes(key)).length;
      for (const key of actual) {
        if (!item.expect.includes(key)) falsePositives.push(`${item.text} -> ${key}`);
        if (item.expect.some(mark => channel(mark) === channel(key) && mark !== key)) directionFlips.push(`${item.text} -> ${key}`);
      }
    }
    expect(falsePositives).toEqual([]);
    expect(directionFlips).toEqual([]);
    if (truePositives === null) expect(hits / expected).toBeGreaterThanOrEqual(0.7);
    else expect(hits).toBe(truePositives);
  });

  it.each(['CPI did not rise', 'GDP could contract', 'Retail sales may slump', 'Analysts expect retail sales to jump'])(
    'does not classify unasserted data in "%s"', headline => {
      expect(classifyHeadline(headline, classifierOptions(v8))).toEqual([]);
    },
  );

  it.each([
    ['Soft UK flash PMIs weigh on sterling', 'pmi:miss'],
    ['Traders react to hot CPI', 'inflation:high'],
    ['GDP growth slows in May', 'gdp:miss'],
    ['Manufacturing PMI sinks', 'pmi:miss'],
  ])('classifies asserted data in "%s"', (headline, expected) => {
    expect(classifyHeadline(headline, classifierOptions(v8)).map(label)).toContain(expected);
  });
});

it.each([
  ['US CPI 0.4% vs 0.2% expected', 'inflation:high'],
  ['May CPI 0.4% vs 0.2% expected', 'inflation:high'],
  ['US CPI comes in lower than expected', 'inflation:low'],
])('scores an asserted CPI release in "%s"', (headline, expected) => {
  expect(classifyHeadline(headline, classifierOptions(v8)).map(label)).toContain(expected);
});

it.each([
  'Analysts forecast US CPI 0.4% vs 0.2% consensus',
  'US CPI was not 0.4% vs 0.2% expected',
  'US CPI may come in higher than expected',
])('rejects an unasserted numerical release in "%s"', headline => {
  expect(classifyHeadline(headline, classifierOptions(v8))).toEqual([]);
  expect(classifyHeadline(headline, classifierOptions(v7)).map(label)).toContain('inflation:high');
});

it.each([
  ['US100', 'US500'],
  ['US500', 'DJ30'],
  ['DJ30', 'US100'],
] as const)('shows a standalone %s risk tag as context for its own index', (symbol, otherIndex) => {
  const input = event('Index falls', 'risk_sentiment', 'risk_off', { symbol });
  const result = forecast([input], symbol);
  expect(result.forecast?.priceRecaps).toMatchObject([{ title: input.title, value: 'risk_off', timestamp: asOf }]);
  expect(result).toMatchObject({ biasScore: 0, events: [] });
  expect(forecast([input], otherIndex).forecast?.priceRecaps).toEqual([]);
});
