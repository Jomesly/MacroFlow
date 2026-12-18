import type { BiasSnapshot } from '../../bias-snapshot';
import { scoreMarketForecast } from '../../forecast';
import { unknownContext } from '../../macro-context';
import type { PriceDataset } from '../../market-evidence';
import { FORECAST_V8_POLICY as v8 } from '../../scoring-policy';
import { gradeSignal } from '../../signal-grade';
import type { SignalDbRow } from '../../signals/types';
import type { MacroEvent } from '../../types';

export const asOf = '2026-12-18T17:30:00.000Z';
export const issuedAt = '2026-12-18T10:05:00.000Z';
export const at = (hour: number) => new Date(Date.UTC(2026, 11, 18, hour)).toISOString();

export const goldPrices: PriceDataset = {
  schemaVersion: 1, instrument: 'GC=F', provider: 'Yahoo', intervalMinutes: 60, fetchedAt: asOf,
  bars: [2000, 1999.2, 1998.9, 2000.9, 2000.4].slice(0, 4).map((open, i) => ({
    openTime: at(11 + i), closeTime: at(12 + i), open,
    high: [2000.3, 1999.5, 2001.2, 2001.2][i], low: [1998.9, 1998.6, 1998.6, 2000.1][i],
    close: [1999.2, 1998.9, 2000.9, 2000.4][i],
  })),
};

export function openGoldSignal(id: string, version: string): SignalDbRow {
  return {
    id, symbol: 'XAUUSD', side: 'long', grade: 'A', forecast_version: version, bias_score: 55, issued_at: issuedAt,
    checks: [], outcome: 'open', entry_at: null, exit_at: null, entry_price: null, exit_price: null, return_bps: null,
  };
}

export function biasSnapshot(): BiasSnapshot {
  const context = unknownContext(asOf);
  const events = [{
    id: 'audit-fed', category: 'fed_tone' as const, value: 'hawkish', impact: 'high' as const,
    timestamp: at(17), title: 'Fed signals tighter policy', description: 'Tighter policy outlook',
  }];
  const results = scoreMarketForecast(events, context, asOf, 'XAUUSD', v8)
    .map(result => ({ ...result, grade: { grade: 'none' as const, side: null, checks: [] } }));
  return {
    asOf, results, meta: { source: 'live', cachedAt: asOf, inputsHealthy: true, sourceHealth: { rss: 'ok' }, nextEvent: null },
    evidence: { events, context, forecastVersion: v8.version },
  };
}

export function gradedGoldSnapshot(): BiasSnapshot {
  const snapshot = biasSnapshot();
  const context = { ...unknownContext(asOf), complete: true, regime: 'growth_sensitive' as const };
  const event = (title: string, category: MacroEvent['category'], value: string, extra: Partial<MacroEvent>): MacroEvent => ({
    id: title, title, description: title, category, value, impact: 'high', timestamp: asOf, country: 'US', ...extra,
  });
  const events = [
    event('Fed signals tighter policy', 'fed_tone', 'hawkish', { sourceName: 'Fixture desk' }),
    event('US inflation rises', 'inflation', 'accelerating', { evidenceType: 'trend', seriesId: 'CPIAUCSL' }),
    event('US hiring improves', 'employment', 'improving', { evidenceType: 'trend', seriesId: 'PAYEMS' }),
    event('Dollar strengthens', 'dollar_strength', 'strong', { evidenceType: 'market', seriesId: 'DXY' }),
    event('US yields rise', 'yields', 'rising', { evidenceType: 'market', seriesId: 'US10Y' }),
  ];
  const results = scoreMarketForecast(events, context, asOf, 'XAUUSD', v8).map(result => ({
    ...result, grade: gradeSignal(result, { asOf, calendar: [], calendarVerified: true, inputsHealthy: true, policy: v8 }),
  }));
  return { ...snapshot, results, evidence: { events, context, forecastVersion: v8.version } };
}
