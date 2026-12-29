import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../../app/api/signals/run/route';
import { buildBiasSnapshot } from '../bias-snapshot';
import { fetchRssFeeds, getRssFeedHealth } from '../api/rss';
import { categoryCap } from '../engine';
import { corroboratedCategorySides, evidenceWeight, normalizeSourceName, scoreMarketForecast } from '../forecast';
import { DATA_DECAY, POLICY_DECAY, SURPRISE_DECAY, decayProfile } from '../freshness';
import { buildMacroInputs } from '../macro-context';
import { activeForecastPolicy, FORECAST_POLICIES, FORECAST_VERSION_V10, policyCacheKey, policyForVersion } from '../scoring-policy';
import { MIN_SIGNAL_SCORE } from '../signal-grade';
import { selectNewSignals, signalId } from '../signals/record';
import { outcomeCostBps } from '../signals/resolve';
import type { MacroEvent } from '../types';
import { contextFixture } from './fixtures/macro';
import { gradedGoldSnapshot } from './fixtures/v8-signals';

const { v7, v8, v9, v10 } = FORECAST_POLICIES;
const asOf = '2026-11-10T12:00:00.000Z';
const ago = (hours: number) => new Date(Date.parse(asOf) - hours * 3_600_000).toISOString();
const { events: trends, context } = buildMacroInputs(contextFixture(), asOf);

const dbFrom = vi.hoisted(() => vi.fn());
vi.mock('../supabase', () => ({ supabase: { from: dbFrom } }));
vi.mock('../bias-snapshot', () => ({ buildBiasSnapshot: vi.fn() }));
vi.mock('../api/intraday', () => ({ fetchYahooHourly: vi.fn() }));

const { cache, parseURL } = vi.hoisted(() => ({ cache: new Map<string, unknown>(), parseURL: vi.fn() }));
vi.mock('rss-parser', () => ({ default: class { parseURL = parseURL; } }));
vi.mock('../api/cache', () => ({
  getCached: async (key: string) => cache.get(key),
  getCacheEntry: async (key: string) => ({ data: cache.get(key) }),
  setCache: async (key: string, value: unknown) => { cache.set(key, value); },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  cache.clear();
});

describe('v10 rollout boundaries', () => {
  it('registers an opt-in frozen policy and leaves the default on v8', () => {
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', undefined);
    expect(activeForecastPolicy()).toBe(v8);
    expect(activeForecastPolicy('unknown')).toBe(v8);
    expect(activeForecastPolicy('v10')).toBe(v10);
    expect(activeForecastPolicy(' V10 ')).toBe(v10);
    expect(FORECAST_VERSION_V10).toBe('macro-factors-v10-4h-2026-12-29');
    expect(policyForVersion(FORECAST_VERSION_V10)).toBe(v10);
    expect(policyForVersion('unregistered')).toBeNull();
    expect(Object.isFrozen(FORECAST_POLICIES)).toBe(true);
    for (const policy of [v7, v8, v9, v10]) {
      expect(policyForVersion(policy.version)).toBe(policy);
      for (const layer of [policy, policy.engine, policy.alignment]) expect(Object.isFrozen(layer)).toBe(true);
    }
    expect([v7, v8, v9, v10].map(p => policyCacheKey('events', p))).toEqual(['events', 'events:v8', 'events:v9', 'events:v10']);
  });

  it('only enables the new fields on v10', () => {
    const flags = {
      newsCorroboration: true, freshSourceConfirm: true, dedupedAgreement: true, classifierV10NoiseFilter: true,
      scopedSignalId: true, scopedRssHealth: true, ratesSensitiveEquityMacroMatch: true, fastDecayHalfLifeHours: 4.5, minSignalScore: 25,
    };
    expect(v10).toMatchObject({ ...flags, marketConfirms: 'direct-any', outcomeCosts: 'spread', roomToRun: true,
      engine: { selectedYieldsGate: true }, alignment: { selectedYieldsGate: true } });
    expect(MIN_SIGNAL_SCORE).toBe(30);
    for (const policy of [v7, v8, v9]) {
      for (const key of Object.keys(flags)) expect(policy).not.toHaveProperty(key);
      expect(policy.engine).not.toHaveProperty('selectedYieldsGate');
      expect(policy.alignment).not.toHaveProperty('selectedYieldsGate');
    }
    expect([v7, v8, v9].map(p => [p.version, p.marketConfirms, p.outcomeCosts, p.trendOnlyNeutral, p.engine.ratesSensitiveYieldsConfirm])).toEqual([
      ['macro-factors-v7-4h-2026-11-24', 'alignment-gated', 'gross', undefined, undefined],
      ['macro-factors-v8-4h-2026-12-18', 'direct', 'spread', undefined, undefined],
      ['macro-factors-v9-4h-2026-12-21', 'direct', 'spread', true, true],
    ]);
  });

  it('isolates interleaved RSS health writes, reads and cached event hits', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const healthy = { items: [{ title: 'US CPI rises 0.4% in May', isoDate: new Date().toISOString() }] };
    parseURL.mockResolvedValue(healthy);
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v9');
    await fetchRssFeeds();
    const key = 'rss_feed_health_v1';
    const legacy = await getRssFeedHealth(v9);
    expect(legacy.feed_marketwatch_market_pulse).toBe('ok');
    expect(cache.get(key)).toEqual(legacy);
    expect(await getRssFeedHealth(v10)).toEqual({});
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v10');
    parseURL.mockRejectedValue(new Error('offline'));
    await fetchRssFeeds();
    const candidate = await getRssFeedHealth();
    expect(candidate.feed_marketwatch_market_pulse).toBe('failed');
    expect(cache.get(key + ':v10')).toEqual(candidate);
    for (const policy of [v7, v8, v9]) expect(await getRssFeedHealth(policy)).toEqual(legacy);
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v8');
    parseURL.mockResolvedValue(healthy);
    await fetchRssFeeds();
    expect(await getRssFeedHealth()).toEqual(legacy);
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v10');
    await fetchRssFeeds();
    expect(await getRssFeedHealth()).toEqual(candidate);
  });

  it('isolates v10 spacing in both directions through selection and the hourly recording route', async () => {
    const snapshot = gradedGoldSnapshot();
    const issuedAt = new Date(Date.parse(snapshot.asOf) - 3_600_000).toISOString();
    const auth = randomUUID();
    vi.stubEnv('SIGNALS_CRON_SECRET', auth);
    vi.stubEnv('MACROFLOW_EXTENDED_OUTCOMES', undefined);
    vi.mocked(buildBiasSnapshot).mockResolvedValue(snapshot);

    // Run the same cases directly and through the DB projection, including the unscoped rollback query.
    for (const [previous, active, expected] of [
      [v9, v10, 1], [v10, v9, 1], [v8, v9, 0], [v9, v8, 0], [undefined, v9, 0], [v10, v10, 0],
    ] as const) {
      const scenario = (previous?.id ?? 'untagged') + ' -> ' + active.id;
      const recent = { symbol: 'XAUUSD' as const, issuedAt, forecastVersion: previous?.version };
      const selected = selectNewSignals(snapshot.results, [recent], snapshot.asOf, active.version);
      expect(selected, scenario).toHaveLength(expected);

      vi.stubEnv('MACROFLOW_FORECAST_POLICY', active.id);
      const row = { symbol: recent.symbol, issued_at: issuedAt, forecast_version: previous?.version ?? null };
      const upsert = vi.fn(async () => ({ error: null }));
      const filterVersion = vi.fn(async (column: string, version: string) => {
        expect(column).toBe('forecast_version');
        return { data: row.forecast_version === version ? [row] : [], error: null };
      });
      dbFrom.mockImplementation((table: string) => {
        expect(table).toBe('signal_outcomes');
        return {
          select: (columns: string) => {
            if (columns === '*') return { eq: () => ({ lt: async () => ({ data: [], error: null }) }) };
            expect(columns.split(',').map(key => key.trim())).toContain('forecast_version');
            return { gt: () => ({ data: [row], error: null, eq: filterVersion }) };
          },
          upsert,
        };
      });

      const response = await POST(new NextRequest('http://localhost/api/signals/run', {
        method: 'POST', headers: { authorization: 'Bearer ' + auth },
      }));
      expect(response.status, scenario).toBe(200);
      expect(await response.json(), scenario).toMatchObject({ recorded: expected, resolved: 0, voided: 0 });
      if (active === v10) expect(filterVersion).toHaveBeenCalledWith('forecast_version', v10.version);
      else expect(filterVersion).not.toHaveBeenCalled();
      expect(upsert, scenario).toHaveBeenCalledTimes(expected);
      if (expected) {
        const id = 'XAUUSD:2026-12-18T17' + (active === v10 ? ':v10' : '');
        expect(selected[0]).toMatchObject({ id, forecastVersion: active.version });
        expect(upsert).toHaveBeenCalledWith([expect.objectContaining({ id, forecast_version: active.version })],
          { onConflict: 'id', ignoreDuplicates: true });
      }
    }
  });

  it('scopes recorded IDs by the issued version while preserving spacing and legacy IDs', () => {
    const { results } = gradedGoldSnapshot();
    const base = 'XAUUSD:2026-11-10T12';
    expect(signalId('XAUUSD', asOf)).toBe(base);
    expect(signalId('XAUUSD', asOf, { id: 'v10', scopedSignalId: false })).toBe(base);
    for (const policy of [v7, v8, v9, v10]) {
      const id = policy === v10 ? base + ':v10' : base;
      expect(signalId('XAUUSD', asOf, policy)).toBe(id);
      const recent = (hours: number) => [{ symbol: 'XAUUSD' as const, issuedAt: ago(hours) }];
      expect(selectNewSignals(results, recent(4.99), asOf, policy.version)).toEqual([]);
      expect(selectNewSignals(results, recent(5), asOf, policy.version)).toMatchObject([{ id, forecastVersion: policy.version }]);
    }
  });

  it.each([['EURUSD', 1.5], ['US500', 2], ['XAUUSD', 3], ['BTCUSD', 8]] as const)('%s charges only registered spread policies', (symbol, cost) => {
    expect([v7.version, v8.version, v9.version, v10.version, 'future'].map(v => outcomeCostBps(symbol, v))).toEqual([0, cost, cost, cost, 0]);
  });
});

const story = (id: string, sourceName?: string, value = 'risk_on'): MacroEvent => ({
  id, title: id, description: id, category: 'risk_sentiment', value, impact: 'medium', evidenceType: 'headline', timestamp: asOf, sourceName,
});
const forecast = (events: MacroEvent[], policy = v10) => scoreMarketForecast(events, context, asOf, 'GBPUSD', policy)[0];

describe('legacy country tags', () => {
  it.each(['v7', 'v8', 'v9'] as const)('%s leaves a USA-tagged inflation surprise unscored for GBPUSD', version => {
    const policy = FORECAST_POLICIES[version];
    const cpi: MacroEvent = {
      id: 'cpi', title: 'CPI m/m', description: 'US inflation above consensus', seriesId: 'release:US:CPI m/m',
      category: 'inflation', value: 'high', country: 'USA', impact: 'high', evidenceType: 'surprise', timestamp: asOf,
      releaseEvidence: { actual: 0.4, estimate: 0.2, releasedAt: asOf, consensusFirstSeenAt: ago(24) },
    };
    expect(forecast([cpi], policy)).toMatchObject({ biasScore: 0, direction: 'neutral', events: [] });
    expect(forecast([{ ...cpi, country: 'US' }], policy).biasScore).toBeLessThan(0);
  });
});

describe('v10 category scoring', () => {
  it.each([
    ['Yahoo Finance equities', 'Yahoo Finance FX', 'yahoo finance'],
    ['MarketWatch Market Pulse', 'marketwatch', 'marketwatch'],
    ['MarketWatch Market Pulse', 'MarketWatch.com', 'marketwatch'],
    ['Yahoo Finance FX', 'finance.yahoo.com', 'yahoo finance'],
  ])('treats %s and %s as a single outlet from normalization through the forecast', (first, second, canonical) => {
    expect([first, second].map(normalizeSourceName)).toEqual([canonical, canonical]);
    const rows = [first, second].map((sourceName, i) => ({
      sourceName, category: 'risk_sentiment' as const, scoreChange: i === 0 ? 8 : 10,
    }));
    expect(corroboratedCategorySides(rows).get('risk_sentiment')).toEqual({ pos: 10, neg: 0 });

    const stories = [story('equities report', first), story('currency report', second)];
    const result = forecast(stories);
    expect(result.events).toHaveLength(2);
    expect(result).toMatchObject({ biasScore: 15, forecast: { sourceCount: 1 } });
    expect(forecast([...stories, story('independent report', 'Reuters')])).toMatchObject({
      biasScore: 23, forecast: { sourceCount: 2 },
    });
    expect(forecast(stories, v9).forecast?.sourceCount).toBe(2);
  });

  it('ranks the strongest per outlet, weights only three votes and caps both sides', () => {
    const sides = (scores: number[]) => corroboratedCategorySides(scores.flatMap((score, i) =>
      [score, -score].map(scoreChange => ({ category: 'risk_sentiment' as const, sourceName: String(i), scoreChange })),
    )).get('risk_sentiment');
    expect(sides([4, 12, 8, 3])).toEqual({ pos: 17, neg: 17 });
    const cap = categoryCap('risk_sentiment');
    expect(cap).toBe(30);
    expect(sides([25, 25, 25])).toEqual({ pos: cap, neg: cap });
  });

  it('applies diminishing returns before the news multiplier and cancels equal opposition', () => {
    const events = ['A', 'B', 'C', 'D'].map(name => story(name, name));
    // GBPUSD risk-on is +10. Round the category first, then multiply by 1.5.
    expect([1, 2, 3, 4].map(n => forecast(events.slice(0, n)).biasScore)).toEqual([15, 23, 27, 27]);
    expect(forecast(events, v9).biasScore).toBe(15);
    const down = events.map(e => story('down' + e.id, e.sourceName, 'risk_off'));
    expect(forecast(down).biasScore).toBe(-27);
    expect(forecast([...down, ...events]).biasScore).toBe(0);
  });

  it.each([
    { names: ['News Desk', ' NEWS  desk ', 'news\tdesk'], count: 1 },
    { names: [undefined, ' ', ''], count: 0 },
  ])('does not stack aliases or unnamed outlets ($count identified)', ({ names, count }) => {
    const events = names.map((name, i) => story('article' + i, name));
    events[0].timestamp = ago(4.5);
    const result = forecast(events);
    expect(result.events).toHaveLength(3);
    expect(result.forecast?.sourceCount).toBe(count);
    expect(result.biasScore).toBe(15);
  });

  it('keeps independent macro series in the same category at the strongest single weight', () => {
    const events = ['A', 'B', 'C'].map((name): MacroEvent => ({
      ...story(name, name), evidenceType: 'trend', country: 'US', seriesId: name, category: 'inflation', value: 'accelerating',
    }));
    const one = forecast(events.slice(0, 1));
    expect(one.forecast?.components?.macro?.score).toBeLessThan(0);
    expect(forecast(events).events).toHaveLength(3);
    expect(forecast(events).forecast?.components?.macro).toEqual(one.forecast?.components?.macro);
  });

  it('retains real slow FRED evidence without creating calls on any of the 12 markets', () => {
    expect(trends.length).toBeGreaterThan(0);
    expect(trends.every(e => e.evidenceType === 'trend')).toBe(true);
    const results = scoreMarketForecast(trends, context, asOf, undefined, v10);
    expect(new Set(results.map(r => r.symbol)).size).toBe(12);
    for (const result of results) {
      expect(result).toMatchObject({ biasScore: 0, direction: 'neutral', signal: 'neutral' });
      expect(result.events.length).toBeGreaterThan(0);
    }
  });

  it.each(['risk_sentiment', 'dollar_strength', 'yields', 'asset_sentiment'] as const)('decays %s at the policy half-life', category => {
    const event = { ...story('fast'), category, timestamp: ago(4.5) };
    const base = category === 'asset_sentiment' ? 1 : 0.8;
    expect(evidenceWeight(event, asOf, v7)).toBeCloseTo(base * 0.5 ** (4.5 / 6));
    for (const policy of [v8, v9]) expect(evidenceWeight(event, asOf, policy)).toBeCloseTo(0.5 ** (4.5 / 3));
    expect(evidenceWeight(event, asOf, v10)).toBeCloseTo(0.5);
    expect(evidenceWeight({ ...event, timestamp: ago(12) }, asOf, v10)).toBe(0);
  });

  it.each([
    ['inflation', 'headline', DATA_DECAY, 5, 12],
    ['employment', 'surprise', SURPRISE_DECAY, 5, 24],
    ['fed_tone', 'headline', POLICY_DECAY, 12, 24],
  ] as const)('preserves the %s %s profile', (category, type, profile, halfLifeHours, maxAgeHours) => {
    expect(profile).toEqual({ halfLifeHours, maxAgeHours });
    expect(decayProfile(category, type, v10.fastDecayHalfLifeHours)).toBe(profile);
    const event = { ...story('slow'), category, evidenceType: type, timestamp: ago(halfLifeHours) };
    for (const policy of [v8, v9, v10]) expect(evidenceWeight(event, asOf, policy)).toBeCloseTo(0.5);
  });
});
