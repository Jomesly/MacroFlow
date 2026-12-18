import { createHash } from 'node:crypto';
import type { BiasSnapshot } from '../bias-snapshot';
import type { AssetSymbol } from '../types';

/**
 * Replayable record of every hourly forecast, written only when MACROFLOW_EXTENDED_OUTCOMES=true
 * (tables in supabase/macro-snapshots.sql). Every market is logged, including grade 'none', so
 * no-call hours form the control group a track record of A/B calls alone cannot provide.
 */
export interface MacroSnapshotInputsRow {
  digest: string;
  captured_at: string;
  forecast_version: string;
  events: unknown;
  context: unknown;
  source_health: unknown;
}

export interface MacroSnapshotRow {
  id: string;
  symbol: AssetSymbol;
  captured_at: string;
  forecast_version: string;
  direction: string;
  bias_score: number;
  grade: 'A' | 'B' | 'none';
  side: 'long' | 'short' | null;
  checks: unknown;
  inputs_digest: string;
}

/** True only when the operator has applied supabase/macro-snapshots.sql and opted in. */
export function extendedOutcomesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.MACROFLOW_EXTENDED_OUTCOMES === 'true';
}

/** One id per market, UTC hour and model version, so a repeated scheduler run writes nothing new. */
export function snapshotId(symbol: string, asOf: string, version: string): string {
  return `${symbol}:${asOf.slice(0, 13)}:${version}`;
}

/** Null when the snapshot carries no scored inputs (for example a mocked or partial snapshot). */
export function buildMacroSnapshotRows(snapshot: Pick<BiasSnapshot, 'asOf' | 'results' | 'meta' | 'evidence'>):
  { inputs: MacroSnapshotInputsRow; rows: MacroSnapshotRow[] } | null {
  const evidence = snapshot.evidence;
  if (!evidence) return null;
  const payload = { events: evidence.events, context: evidence.context };
  // The digest names the exact scored inputs; identical inputs in two hours share one stored copy.
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const version = evidence.forecastVersion;
  return {
    inputs: { digest, captured_at: snapshot.asOf, forecast_version: version, ...payload, source_health: snapshot.meta.sourceHealth },
    rows: snapshot.results.map(result => ({
      id: snapshotId(result.symbol, snapshot.asOf, version), symbol: result.symbol, captured_at: snapshot.asOf,
      forecast_version: version, direction: result.direction, bias_score: result.biasScore,
      grade: result.grade.grade, side: result.grade.side, checks: result.grade.checks, inputs_digest: digest,
    })),
  };
}
