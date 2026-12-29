import type { GradedResult } from '../bias-snapshot';
import { policyForVersion, type ForecastPolicy } from '../scoring-policy';
import type { SignalRow } from './types';

/** One signal per market per window: the next can start only after the last one's four hours (plus entry) end. */
export const SIGNAL_SPACING_MS = 5 * 3_600_000;

/**
 * One id per market and UTC hour, so a repeated scheduler run cannot record a second row.
 * Policies with `scopedSignalId` (v10+) append `:v10` so a rollout never collides with legacy rows.
 */
export function signalId(symbol: string, asOf: string, policy?: Pick<ForecastPolicy, 'id' | 'scopedSignalId'>): string {
  const base = `${symbol}:${asOf.slice(0, 13)}`;
  return policy?.scopedSignalId ? `${base}:${policy.id}` : base;
}

/**
 * The A/B signals to record now, skipping any market whose previous signal window is still running.
 * Scoped policies (v10+) are isolated symmetrically: v10 spacing ignores legacy rows, and legacy
 * rollback spacing ignores v10 rows while preserving legacy-to-legacy spacing.
 */
export function selectNewSignals(
  results: GradedResult[],
  recent: (Pick<SignalRow, 'symbol' | 'issuedAt'> & { forecastVersion?: string })[],
  asOf: string,
  version: string,
): SignalRow[] {
  const now = Date.parse(asOf);
  const policy = policyForVersion(version) ?? undefined;
  const scoped = policy?.scopedSignalId === true;
  const relevantRecent = recent.filter(row => {
    if (!row.forecastVersion) return true;
    if (scoped) return row.forecastVersion === version;
    return policyForVersion(row.forecastVersion)?.scopedSignalId !== true;
  });
  return results.flatMap(result => {
    const { grade, side, checks } = result.grade;
    if (grade === 'none' || !side) return [];
    if (relevantRecent.some(row => row.symbol === result.symbol && now - Date.parse(row.issuedAt) < SIGNAL_SPACING_MS)) return [];
    return [{ id: signalId(result.symbol, asOf, policy), symbol: result.symbol, side, grade, forecastVersion: version,
      biasScore: result.biasScore, issuedAt: asOf, checks, outcome: 'open' as const,
      entryAt: null, exitAt: null, entryPrice: null, exitPrice: null, returnBps: null }];
  });
}
