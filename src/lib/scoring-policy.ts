/** Explicit research policies. Live callers omit this argument and keep current behavior. */
export interface ScoringPolicy {
  id: string;
  scale: 'category-capacity' | 'fixed-100';
  activitySigns: 'regime' | 'reference';
  trendWeight: 0.5 | 1;
  economicHeadlines: boolean;
  /**
   * US activity data for US indices when the growth/rate regime is `mixed`. Zero starves
   * `macro_match` in ordinary regimes; an `unknown` regime always stays at zero.
   */
  mixedActivityWeight?: 0 | 0.5;
  /**
   * v9: for US100/US500/DJ30 in `rates_sensitive`, strong US activity data only flips bearish
   * when confirmed by a fresh <=4h rising US yields market event from ZN=F (not ^TNX cash fallback);
   * otherwise dampened to zero.
   */
  ratesSensitiveYieldsConfirm?: boolean;
  /**
   * v10: evaluate rising US yields confirmation on the already-selected (deduplicated, unexpired)
   * event set rather than raw inputs so a newer flat/falling ZN=F bar overrides an older rising one.
   */
  selectedYieldsGate?: boolean;
  /**
   * v10: canonicalize country aliases (e.g. USA -> US, UK -> GB) during engine/alignment rule
   * matching so USA-tagged yields and economic inputs are never silently dropped before grading.
   */
  canonicalCountries?: boolean;
}

export const CURRENT_SCORING: Readonly<ScoringPolicy> = Object.freeze({
  id: 'current-repair', scale: 'category-capacity', activitySigns: 'regime', trendWeight: 0.5, economicHeadlines: false,
});

/** Frozen before the outcome comparison; no result-driven tuning. */
export const RESEARCH_POLICIES: Readonly<Record<string, Readonly<ScoringPolicy>>> = Object.freeze({
  currentRepair: CURRENT_SCORING,
  referenceScale: Object.freeze({ ...CURRENT_SCORING, id: 'reference-scale', scale: 'fixed-100' }),
  referenceSigns: Object.freeze({ ...CURRENT_SCORING, id: 'reference-signs', activitySigns: 'reference' }),
  fullTrendWeight: Object.freeze({ ...CURRENT_SCORING, id: 'full-trend-weight', trendWeight: 1 }),
  economicHeadlines: Object.freeze({ ...CURRENT_SCORING, id: 'economic-headlines', economicHeadlines: true }),
  restoration: Object.freeze({ ...CURRENT_SCORING, id: 'restoration-v1', scale: 'fixed-100', activitySigns: 'reference' }),
});

// ── Four-hour forecast policies ─────────────────────────────────────

export const FORECAST_VERSION_V7 = 'macro-factors-v7-4h-2026-11-24';
export const FORECAST_VERSION_V8 = 'macro-factors-v8-4h-2026-12-18';
export const FORECAST_VERSION_V9 = 'macro-factors-v9-4h-2026-12-21';
export const FORECAST_VERSION_V10 = 'macro-factors-v10-4h-2026-12-29';

/**
 * Everything that differs between the production v7 forecast and newer candidate policies.
 * A signal recorded under one policy carries that policy's version, so track records never
 * mix. Changing any field changes what a signal is: bump the version.
 */
export interface ForecastPolicy {
  id: 'v7' | 'v8' | 'v9' | 'v10';
  version: string;
  /** Engine scoring for the per-event forecast pass. */
  engine: Readonly<ScoringPolicy>;
  /** Engine scoring for the separate macro-alignment pass. */
  alignment: Readonly<ScoringPolicy>;
  /** The one multiplier applied to slow economic trends in the forecast blend. */
  trendWeight: number;
  /** v7 lets a price recap of the asset override causal drivers in the same story; v8+ shows it as context only. */
  priceRecaps: 'scored' | 'context-only';
  /** v7 scores any nonzero surprise in full; v8+ scales by the standardized surprise. */
  surprises: 'binary' | 'z-score';
  /** v7: one six-hour half-life for every headline; v8+: half-life by category. */
  decay: 'uniform' | 'category';
  /** v7 gives non-direct headlines 80% base weight; v8+ starts every causal driver at 100%. */
  headlineBaseWeight: 'direct-priority' | 'equal';
  /** US 10-year yield source: v7 cash ^TNX only; v8+ 23-hour ZN=F futures with ^TNX fallback. */
  yieldSource: 'cash-index' | 'futures';
  /** v7 compares with the prior UTC day's last bar; v8+ with the bar six hours earlier. */
  marketBaseline: 'prior-utc-day' | 'rolling-6h';
  /** v7 also requires the alignment pass to agree; v8/v9 require both US dollar & yields; v10 accepts either non-opposed leg. */
  marketConfirms: 'alignment-gated' | 'direct' | 'direct-any';
  /** v8+ treats a fresh weekly calendar as covering the rest of its own week. */
  calendarWeekEnd: boolean;
  /** v8+ pauses only the markets an asset-specific feed serves when that feed fails. */
  scopedFeeds: boolean;
  /** v8+ extends negation, speculation and analyst-view guards to every rule category. */
  classifierGuards: 'policy-only' | 'all';
  /** v8+ deducts a per-asset round-trip spread from recorded outcomes. */
  outcomeCosts: 'gross' | 'spread';
  /** v9: slow trends stay visible in events/alignment and macro_match, but trend-only inputs stay neutral (0). */
  trendOnlyNeutral?: boolean;
  /** v9: fresh_news requires a fresh <=6h supporting non-recap headline OR fresh <=6h supporting surprise with |z| >= 1.0. */
  catalystRule?: 'headline-only' | 'non-recap-or-surprise';
  /** v9: fresh <=4h opposing US dollar_strength or yields market evidence blocks both A and B signals. */
  blockOpposingMarket?: boolean;
  /** v9: attach completed-bar 24h range to price_momentum.marketMove and require room_to_run for A and B signals. */
  roomToRun?: boolean;
  /** v9: harden foreign-equity wraps, soft recession chatter, and evergreen/personal-investing noise without altering v7/v8 guards. */
  classifierNoiseFilter?: boolean;
  /** v10: allow US indices in rates_sensitive to pass macro_match with 1 net-supporting series when strong activity series were actively suppressed. */
  ratesSensitiveEquityMacroMatch?: boolean;
  /** v10: bounded distinct-source diminishing corroboration ([1, 0.5, 0.25] capped at categoryCap) for newsRows only. */
  newsCorroboration?: boolean;
  /** v10: calibrated fast-category half-life in hours (4.5h vs 3h in v8/v9). */
  fastDecayHalfLifeHours?: number;
  /** v10: calibrated minimum signal score magnitude (25 vs 30 in v7-v9). */
  minSignalScore?: number;
  /** v10: require >=2 distinct canonical outlets from fresh <=6h supporting headlines for two_sources. */
  freshSourceConfirm?: boolean;
  /** v10: compute weighted agreement on deduplicated, per-category bounded contributions so spam cannot inflate agreement. */
  dedupedAgreement?: boolean;
  /** v10: block single-stock retrospective and historical-trivia/past-event-stats headline leaks without altering v7-v9. */
  classifierV10NoiseFilter?: boolean;
  /** v10: isolate RSS feed health cache key under :v10 so interleaved fetches never leak health state. */
  scopedRssHealth?: boolean;
  /** v10: scope signal_outcomes IDs and recent-signal spacing queries to v10 so rollout never collides with v9. */
  scopedSignalId?: boolean;
}

export const FORECAST_V7_POLICY: Readonly<ForecastPolicy> = Object.freeze({
  id: 'v7', version: FORECAST_VERSION_V7,
  engine: CURRENT_SCORING, alignment: CURRENT_SCORING,
  // calculateBias already halves trends (CURRENT_SCORING.trendWeight), so v7's effective weight is 0.175.
  trendWeight: 0.35,
  priceRecaps: 'scored', surprises: 'binary', decay: 'uniform', headlineBaseWeight: 'direct-priority',
  yieldSource: 'cash-index', marketBaseline: 'prior-utc-day', marketConfirms: 'alignment-gated',
  calendarWeekEnd: false, scopedFeeds: false, classifierGuards: 'policy-only', outcomeCosts: 'gross',
});

const V8_ALIGNMENT: Readonly<ScoringPolicy> = Object.freeze({ ...CURRENT_SCORING, id: 'forecast-v8', mixedActivityWeight: 0.5 });

export const FORECAST_V8_POLICY: Readonly<ForecastPolicy> = Object.freeze({
  id: 'v8', version: FORECAST_VERSION_V8,
  // The engine leaves trends at full rule weight; forecast.ts applies the single 0.5 multiplier.
  engine: Object.freeze({ ...V8_ALIGNMENT, trendWeight: 1 }), alignment: V8_ALIGNMENT,
  trendWeight: 0.5,
  priceRecaps: 'context-only', surprises: 'z-score', decay: 'category', headlineBaseWeight: 'equal',
  yieldSource: 'futures', marketBaseline: 'rolling-6h', marketConfirms: 'direct',
  calendarWeekEnd: true, scopedFeeds: true, classifierGuards: 'all', outcomeCosts: 'spread',
});

const V9_ALIGNMENT: Readonly<ScoringPolicy> = Object.freeze({
  ...V8_ALIGNMENT,
  id: 'forecast-v9',
  ratesSensitiveYieldsConfirm: true,
});

export const FORECAST_V9_POLICY: Readonly<ForecastPolicy> = Object.freeze({
  ...FORECAST_V8_POLICY,
  id: 'v9', version: FORECAST_VERSION_V9,
  engine: Object.freeze({ ...V9_ALIGNMENT, trendWeight: 1 }), alignment: V9_ALIGNMENT,
  trendOnlyNeutral: true,
  catalystRule: 'non-recap-or-surprise',
  blockOpposingMarket: true,
  roomToRun: true,
  classifierNoiseFilter: true,
});

const V10_ALIGNMENT: Readonly<ScoringPolicy> = Object.freeze({
  ...V9_ALIGNMENT,
  id: 'forecast-v10',
  selectedYieldsGate: true,
  canonicalCountries: true,
});

export const FORECAST_V10_POLICY: Readonly<ForecastPolicy> = Object.freeze({
  ...FORECAST_V9_POLICY,
  id: 'v10', version: FORECAST_VERSION_V10,
  engine: Object.freeze({ ...V10_ALIGNMENT, trendWeight: 1 }), alignment: V10_ALIGNMENT,
  marketConfirms: 'direct-any',
  ratesSensitiveEquityMacroMatch: true,
  newsCorroboration: true,
  fastDecayHalfLifeHours: 4.5,
  minSignalScore: 25,
  freshSourceConfirm: true,
  dedupedAgreement: true,
  classifierV10NoiseFilter: true,
  scopedRssHealth: true,
  scopedSignalId: true,
});

export const FORECAST_POLICIES: Readonly<Record<ForecastPolicy['id'], Readonly<ForecastPolicy>>> = Object.freeze({
  v7: FORECAST_V7_POLICY, v8: FORECAST_V8_POLICY, v9: FORECAST_V9_POLICY, v10: FORECAST_V10_POLICY,
});

/**
 * The live policy, chosen by MACROFLOW_FORECAST_POLICY ('v7', 'v8', 'v9', or 'v10'). Defaults to
 * v8; an unrecognized value falls back to the default rather than guessing.
 */
export function activeForecastPolicy(value: string | undefined = process.env.MACROFLOW_FORECAST_POLICY): Readonly<ForecastPolicy> {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'v7') return FORECAST_V7_POLICY;
  if (normalized === 'v9') return FORECAST_V9_POLICY;
  if (normalized === 'v10') return FORECAST_V10_POLICY;
  return FORECAST_V8_POLICY;
}

/**
 * Cache key for data whose content depends on the policy (classified headlines, market
 * confirmation). v7 keeps its production key, so switching policies never reads the other's data.
 */
export function policyCacheKey(base: string, policy: Pick<ForecastPolicy, 'id'>): string {
  return policy.id === 'v7' ? base : `${base}:${policy.id}`;
}

/** The policy that produced a recorded signal, or null for an unknown version. */
export function policyForVersion(version: string): Readonly<ForecastPolicy> | null {
  return Object.values(FORECAST_POLICIES).find(policy => policy.version === version) ?? null;
}
