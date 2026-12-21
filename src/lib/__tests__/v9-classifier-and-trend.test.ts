import { describe, expect, it } from 'vitest';
import { classifyHeadline, classifierOptions, createEventFromClassification } from '../api/classifier';
import { scoreMacroAlignment } from '../alignment';
import { scoreMarketForecast } from '../forecast';
import { unknownContext } from '../macro-context';
import { FORECAST_V7_POLICY as v7, FORECAST_V8_POLICY as v8, FORECAST_V9_POLICY as v9 } from '../scoring-policy';
import type { MacroEvent } from '../types';
import golden from './fixtures/headlines-golden.json';

const asOf = '2026-12-21T12:00:00.000Z';
const context = unknownContext(asOf);
// Slow FRED-style trend only: no headline, no release surprise, no fresh market event.
const trend: MacroEvent = { id: 'us-inflation-trend', category: 'inflation', value: 'cooling', title: 'US inflation cooling', description: 'Trend only', timestamp: asOf, impact: 'high', country: 'US', evidenceType: 'trend' };
const score = (events: MacroEvent[], policy: typeof v9) => scoreMarketForecast(events, context, asOf, 'USDJPY', policy)[0];
const hoursBefore = (hours: number) => new Date(Date.parse(asOf) - hours * 3_600_000).toISOString();
const labels = (headline: string, policy: typeof v9) =>
  classifyHeadline(headline, classifierOptions(policy)).map(row => [row.category, row.value, row.symbol].filter(Boolean).join(':'));

describe('v9 trend neutrality and classifier noise families', () => {
  it('discriminates: the same trend-only input is bearish under v8 and neutral under v9', () => {
    expect(score([trend], v8).biasScore).toBeLessThan(0);
    const result = score([trend], v9);
    expect(result.biasScore).toBe(0);
    expect(result.direction).toBe('neutral');
    expect(result.forecast?.modelVersion).toBe(v9.version);
    expect(result.forecast?.limitations).toContain('Only slow economic trends are available; trend-only inputs stay neutral until fresh news, a release surprise, or market confirmation arrives.');
  });

  it('keeps the trend visible in the forecast events and the alignment pass while neutral', () => {
    const result = score([trend], v9);
    expect(result.events).toEqual([expect.objectContaining({ id: 'us-inflation-trend', evidenceType: 'trend', scoreChange: score([trend], v8).events[0].scoreChange })]);
    expect(result.events[0].scoreChange).toBeLessThan(0);
    const [alignment] = scoreMacroAlignment([trend], context, asOf, 'USDJPY', v9.alignment);
    expect(alignment.events.map(event => event.id)).toEqual(['us-inflation-trend']);
    expect(alignment.biasScore).toBeLessThan(0);
  });

  it('keeps v7 and v8 trend-only reads unchanged', () => {
    expect(score([trend], v7).biasScore).toBeLessThan(0);
    expect(score([trend], v8).biasScore).toBe(score([trend], v8).events[0].scoreChange);
  });

  it('stops being neutral as soon as one fresh headline joins the trend', () => {
    // A causal (non-recap) headline: v8+ never scores a recap of the asset's own price move.
    const boj = classifyHeadline('BoJ delays rate hikes').map(row => createEventFromClassification(row, 'Example', 'https://example.com/story', asOf));
    expect(boj).toEqual([expect.objectContaining({ category: 'boj_tone' })]);
    const result = score([trend, ...boj], v9);
    expect(result.biasScore).toBeGreaterThan(0);
    expect(result.forecast?.limitations.join(' ')).not.toContain('trend-only inputs stay neutral');
  });

  it.each([
    ['S&P/ASX 200 falls as risk sentiment worsens', 'foreign benchmark wrap'],
    ['Markets appear to be pricing in a recession', 'soft recession opinion'],
    ['Bank stocks appear to be pricing in a recession', 'soft recession opinion'],
    ['Explainer: What is a recession?', 'evergreen explainer'],
  ])('v9 drops "%s" (%s) where v8 still emits a signal', (headline) => {
    expect(labels(headline, v8).length).toBeGreaterThan(0);
    expect(labels(headline, v9)).toEqual([]);
  });

  it('still emits gdp:miss in both v8 and v9 when a recession is asserted as fact', () => {
    expect(labels('US enters recession, investors flee stocks', v8)).toContain('gdp:miss');
    expect(labels('US enters recession, investors flee stocks', v9)).toContain('gdp:miss');
  });

  it('does not filter a "What is ..." news question that is not an explainer', () => {
    const headline = 'What is driving gold higher today?';
    expect(labels(headline, v8)).toEqual(['asset_sentiment:bullish:XAUUSD']);
    expect(labels(headline, v9)).toEqual(labels(headline, v8));
  });

  it('treats a UK equity wrap as foreign: v8 emits US risk_sentiment, v9 emits none', () => {
    const headline = 'U.K. stocks tumble on risk-off mood';
    expect(labels(headline, v8)).toContain('risk_sentiment:risk_off');
    expect(labels(headline, v9).filter(label => label.startsWith('risk_sentiment'))).toEqual([]);
  });

  it.each([
    'Tariffs on Canada and Mexico rattle markets',
    'Stocks tumble as tariffs on Canada and Mexico stoke risk-off mood',
  ])('keeps the v8 US risk_sentiment read for a tariff story naming Canada and Mexico: %s', headline => {
    const risk = (policy: typeof v9) => labels(headline, policy).filter(label => label.startsWith('risk_sentiment'));
    expect(risk(v9)).toEqual(risk(v8));
  });

  it('keeps the tariff variant discriminating: v8 does emit risk_off, so v9 must too', () => {
    expect(labels('Stocks tumble as tariffs on Canada and Mexico stoke risk-off mood', v8)).toContain('risk_sentiment:risk_off');
    expect(labels('Stocks tumble as tariffs on Canada and Mexico stoke risk-off mood', v9)).toContain('risk_sentiment:risk_off');
  });

  it.each(['US CPI rises 0.4% in May', 'Fed hikes rates by 25 basis points', 'US retail sales jump 0.8% in May'])('keeps asserted macro positive control: %s', headline => {
    expect(classifyHeadline(headline, classifierOptions(v9)).length).toBeGreaterThan(0);
  });

  it('keeps v7 and v8 classifier behavior available', () => {
    expect(classifyHeadline('If US inflation accelerates, yields climb', classifierOptions(v7)).length).toBeGreaterThan(0);
    expect(classifyHeadline('If US inflation accelerates, yields climb', classifierOptions(v8))).toEqual([]);
  });
});

describe('v9 trend neutrality with stale catalysts', () => {
  const boj = (hoursOld: number) => classifyHeadline('BoJ delays rate hikes')
    .map(row => createEventFromClassification(row, 'Example', 'https://example.com/story', hoursBefore(hoursOld)));

  it.each([22, 10])('trend plus a %s h old headline is neutral under v9 but still scored under v8', hoursOld => {
    const events = [trend, ...boj(hoursOld)];
    expect(events).toHaveLength(2);
    expect(score(events, v8).biasScore).not.toBe(0);
    const result = score(events, v9);
    expect(result.biasScore).toBe(0);
    expect(result.direction).toBe('neutral');
  });

  it('trend plus a 2 h old causal headline is directional under v9', () => {
    const result = score([trend, ...boj(2)], v9);
    expect(result.biasScore).not.toBe(0);
    expect(result.direction).not.toBe('neutral');
  });
});

describe('v9 classifier on the golden headline set', () => {
  const label = (row: { category: string; value: string; symbol?: string }) => [row.category, row.value, row.symbol].filter(Boolean).join(':');
  const channel = (key: string) => key.split(':').filter((_, i) => i !== 1).join(':');
  const stats = (policy: typeof v9) => {
    let tp = 0, fp = 0, fn = 0, flips = 0;
    for (const item of golden as { text: string; expect: string[] }[]) {
      const got = classifyHeadline(item.text, classifierOptions(policy)).map(label);
      for (const key of got) {
        if (item.expect.includes(key)) tp++; else fp++;
        if (item.expect.some(expected => channel(expected) === channel(key) && expected !== key)) flips++;
      }
      fn += item.expect.filter(expected => !got.includes(expected)).length;
    }
    return { tp, flips, precision: tp / (tp + fp), recall: tp / (tp + fn) };
  };

  it('has no direction flips, keeps precision >= 0.90 and recall >= 0.70, and never finds fewer true positives than v8', () => {
    const [v8Stats, v9Stats] = [stats(v8), stats(v9)];
    expect(v9Stats.flips).toBe(0);
    expect(v9Stats.precision).toBeGreaterThanOrEqual(0.9);
    expect(v9Stats.recall).toBeGreaterThanOrEqual(0.7);
    expect(v9Stats.tp).toBeGreaterThanOrEqual(v8Stats.tp);
  });
});
