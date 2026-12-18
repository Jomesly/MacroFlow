import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarketDrivers } from '../../components/market/MarketAnalysis';
import { scoreMarketForecast } from '../forecast';
import { unknownContext } from '../macro-context';
import { FORECAST_V7_POLICY, FORECAST_V8_POLICY } from '../scoring-policy';
import type { ScoredEvent } from '../types';

const asOf = '2026-12-18T16:00:00.000Z';
const now = Date.parse(asOf);

describe('MarketDrivers headline weight', () => {
  it.each([
    { policy: FORECAST_V8_POLICY, timestamp: '2026-12-18T16:00:02.000Z', weight: 100 },
    { policy: FORECAST_V7_POLICY, timestamp: '2026-12-18T16:00:02.000Z', weight: 100 },
    { policy: FORECAST_V8_POLICY, timestamp: '2026-12-18T11:00:00.000Z', weight: 50 },
    { policy: FORECAST_V7_POLICY, timestamp: '2026-12-18T11:00:00.000Z', weight: 56 },
  ])('renders $weight% for a $policy.id inflation headline from $timestamp', ({ policy, timestamp, weight }) => {
    const [forecast] = scoreMarketForecast([], unknownContext(asOf), asOf, 'XAUUSD', policy);
    const headline: ScoredEvent = {
      id: 'inflation-headline',
      title: 'US CPI comes in hot',
      description: 'Inflation was higher than expected.',
      category: 'inflation',
      impact: 'high',
      scoreChange: -12,
      evidenceType: 'headline',
      timestamp,
    };

    const markup = renderToStaticMarkup(createElement(MarketDrivers, {
      data: { ...forecast, events: [headline] },
      now,
    }));

    expect(markup).toContain(`</time> · counts ${weight}%</span>`);
  });
});
