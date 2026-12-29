import { scoreMacroAlignment } from './alignment';
import { calculateBias, categoryCap, countRatesSensitiveSuppressedActivity, hasFreshRisingUsYields } from './engine';
import { selectEventsAsOf } from './macro-context';
import { categoryDecayWeight, FRESH_NEWS_HOURS, headlineWeight, surpriseWeight } from './freshness';
import { assessMacroCoverage, COUNTRY_NAMES } from './macro-coverage';
import { isPriceRecap, releaseSurpriseZ } from './release-evidence';
import { activeForecastPolicy, type ForecastPolicy } from './scoring-policy';
import type { AssetSymbol, BiasResult, Direction, EventCategory, MacroContext, MacroEvent, ScoredEvent } from './types';

export { FORECAST_VERSION_V7, FORECAST_VERSION_V8, FORECAST_VERSION_V9, FORECAST_VERSION_V10 } from './scoring-policy';
export { isPriceRecap, releaseSurpriseZ } from './release-evidence';

/** The live model version: always the active policy's, so v8 can never record under v7's name. */
export const FORECAST_VERSION = activeForecastPolicy().version;
/** The active policy's version, read per request so a route never stamps a stale module-load value. */
export const forecastVersion = (): string => activeForecastPolicy().version;

const FRESH_MARKET_HOURS = 4;

/** True when a directional contribution is fresh enough to lead a v9 read (<=6h headline/surprise, <=4h market). */
function isFreshDirectionalContribution(event: MacroEvent, asOf: string): boolean {
  if (event.evidenceType === 'trend') return false;
  const ageMs = Date.parse(asOf) - Date.parse(event.timestamp);
  if (!Number.isFinite(ageMs) || ageMs < 0) return false;
  const maxHours = event.evidenceType === 'market' ? FRESH_MARKET_HOURS : FRESH_NEWS_HOURS;
  return ageMs <= maxHours * 3_600_000;
}

/** An in-line release (under half a standard deviation from consensus) is not a surprise. */
function isInLineRelease(event: MacroEvent): boolean {
  return event.evidenceType === 'surprise' && surpriseWeight(releaseSurpriseZ(event)) === 0;
}

function articleKey(event: MacroEvent): string {
  if (event.url) {
    try {
      const url = new URL(event.url);
      return `${url.hostname.replace(/^www\./, '')}${url.pathname.replace(/\/$/, '')}`;
    } catch { /* Fall back to the headline when a provider supplies an invalid URL. */ }
  }
  return event.description.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const SOURCE_ALIAS_PATTERNS: readonly [RegExp, string][] = [
  [/^(?:finance\.)?yahoo(?:\s+finance)?(?:\s+(?:equities|fx|news|markets))?$/, 'yahoo finance'],
  [/^marketwatch(?:\s+market\s+pulse)?$/, 'marketwatch'],
  [/^investing\s*[-–]?\s*gold$/, 'investing-gold'],
];

/** Canonical outlet identifier shared by v10 corroboration, agreement, sourceCount, and two_sources. */
export function normalizeSourceName(name: string | undefined): string | null {
  let cleaned = (name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!cleaned) return null;
  // Normalize hostnames / domain-credited outlet names (e.g. "MarketWatch.com", "finance.yahoo.com").
  cleaned = cleaned.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')
    .replace(/\.(?:com|co\.uk|org|net|io)$/, '');
  for (const [pattern, canonical] of SOURCE_ALIAS_PATTERNS) {
    if (pattern.test(cleaned)) return canonical;
  }
  return cleaned;
}

const CORROBORATION_WEIGHTS = [1, 0.5, 0.25] as const;

/**
 * v10 bounded distinct-source corroboration per category and direction.
 * Each identified outlet votes at most once per category/side (strongest story wins); unnamed
 * stories share a single bucket so they cannot stack. Up to 3 distinct outlets contribute with
 * geometric weights [1, 0.5, 0.25], strictly capped at categoryCap(category).
 */
export function corroboratedCategorySides(
  rows: readonly { category: EventCategory; scoreChange: number; sourceName?: string }[],
): Map<EventCategory, { pos: number; neg: number }> {
  const buckets = new Map<EventCategory, { pos: Map<string, number>; neg: Map<string, number> }>();
  for (const row of rows) {
    if (!row.scoreChange) continue;
    let bucket = buckets.get(row.category);
    if (!bucket) {
      bucket = { pos: new Map(), neg: new Map() };
      buckets.set(row.category, bucket);
    }
    const outlet = normalizeSourceName(row.sourceName) ?? '__unnamed__';
    const mag = Math.abs(row.scoreChange);
    const side = row.scoreChange > 0 ? bucket.pos : bucket.neg;
    const prev = side.get(outlet) ?? 0;
    if (mag > prev) side.set(outlet, mag);
  }
  const result = new Map<EventCategory, { pos: number; neg: number }>();
  for (const [category, { pos, neg }] of buckets) {
    const cap = categoryCap(category);
    const sumSide = (values: Map<string, number>) => {
      const sorted = [...values.values()].sort((a, b) => b - a).slice(0, CORROBORATION_WEIGHTS.length);
      const raw = sorted.reduce((acc, value, i) => acc + value * CORROBORATION_WEIGHTS[i], 0);
      return Math.min(cap, Math.round(raw));
    };
    result.set(category, { pos: sumSide(pos), neg: sumSide(neg) });
  }
  return result;
}

/** Math.round sends halves up (-22.5 → -22), which made bearish reads a point weaker than bullish ones. */
function roundSymmetric(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value));
}

function forecastDirection(score: number): Direction {
  if (score >= 50) return 'bullish';
  if (score > 0) return 'weakly_bullish';
  if (score <= -50) return 'bearish';
  if (score < 0) return 'weakly_bearish';
  return 'neutral';
}

/** How much one input counts now, under the given policy. */
export function evidenceWeight(event: MacroEvent, asOf: string, policy: Readonly<ForecastPolicy>): number {
  const ageHours = (Date.parse(asOf) - Date.parse(event.timestamp)) / 3_600_000;
  const headline = !event.evidenceType || event.evidenceType === 'headline';
  if (headline) {
    // v7: news has a six-hour half-life and direct asset reporting starts ahead of causal channels.
    if (policy.decay === 'uniform') return headlineWeight(ageHours, event.category === 'asset_sentiment');
    const base = policy.headlineBaseWeight === 'equal' || event.category === 'asset_sentiment' ? 1 : 0.8;
    return base * categoryDecayWeight(ageHours, event.category, 'headline', policy.fastDecayHalfLifeHours);
  }
  // Slow economic trends serve as a weak prior, weighted here and only here in v8.
  if (event.evidenceType === 'trend') return policy.trendWeight;
  if (event.evidenceType === 'surprise' && policy.surprises === 'z-score') {
    return surpriseWeight(releaseSurpriseZ(event)) * categoryDecayWeight(ageHours, event.category, 'surprise');
  }
  return 1;
}

/**
 * Four-hour macro and news bias. Price action is deliberately not scored: the
 * dashboard lists the fundamental factors, and traders confirm with technicals.
 * Omit `policy` for the live (active) policy; pass FORECAST_V7_POLICY or
 * FORECAST_V8_POLICY to compare both on identical inputs.
 */
export function scoreMarketForecast(events: MacroEvent[], context: MacroContext, asOf: string, symbol?: AssetSymbol,
  policy: Readonly<ForecastPolicy> = activeForecastPolicy()): BiasResult[] {
  // v8: an in-line release must not manufacture direction anywhere, including the alignment pass.
  const inputs = policy.surprises === 'z-score' ? events.filter(event => !isInLineRelease(event)) : events;
  const selected = selectEventsAsOf(inputs, asOf, policy.engine.selectedYieldsGate ? { canonicalCountry: true } : undefined);
  const risingUsYieldsConfirmed = policy.engine.ratesSensitiveYieldsConfirm === true
    ? hasFreshRisingUsYields(policy.engine.selectedYieldsGate ? selected : inputs, asOf, policy.engine.selectedYieldsGate ? { canonicalCountry: true } : undefined)
    : false;
  return scoreMacroAlignment(inputs, context, asOf, symbol, policy.alignment).map(macro => {
    const price = selected.find(event => event.category === 'price_momentum' && event.symbol === macro.symbol && event.marketMove);
    const stories = new Map<string, { event: MacroEvent; scored: ScoredEvent }[]>();
    const titles = new Map<string, string>();
    const priceRecaps = new Map<string, NonNullable<NonNullable<BiasResult['forecast']>['priceRecaps']>[number]>();
    for (const event of selected) {
      if (event.category === 'price_momentum') continue;
      if (policy.priceRecaps === 'context-only' && isPriceRecap(event)) {
        // A recap of this market's move is context for the trader, never a vote.
        if (event.symbol === macro.symbol && !priceRecaps.has(event.title)) {
          priceRecaps.set(event.title, { title: event.title, value: event.value, timestamp: event.timestamp,
            ...(event.sourceName ? { sourceName: event.sourceName } : {}), ...(event.url ? { url: event.url } : {}) });
        }
        continue;
      }
      const [result] = calculateBias([event], macro.symbol, macro.alignment?.context ?? context, policy.engine, { risingUsYieldsConfirmed });
      const localYields: Partial<Record<AssetSymbol, string>> = { GBPUSD: 'GB', USDJPY: 'JP' };
      const localYieldSign = macro.symbol === 'USDJPY' ? -1 : 1;
      const narrativeScore = event.symbol && event.symbol !== macro.symbol ? null
        : event.category === 'asset_sentiment' && event.symbol === macro.symbol ? (event.value === 'bullish' ? 30 : event.value === 'bearish' ? -30 : null)
        : event.category === 'yen_strength' && macro.symbol === 'USDJPY' ? (event.value === 'weak' ? 25 : event.value === 'strong' ? -25 : null)
        : event.category === 'yields' && event.country && event.country === localYields[macro.symbol] ? (event.value === 'rising' ? 20 : event.value === 'falling' ? -20 : 0) * localYieldSign
        : null;
      const scored: ScoredEvent | undefined = narrativeScore !== null ? { ...event, scoreChange: narrativeScore } : result.events[0];
      if (!scored) continue;
      const headline = !event.evidenceType || event.evidenceType === 'headline';
      const weight = evidenceWeight(event, asOf, policy);
      let magnitude = Math.round(Math.abs(scored.scoreChange) * weight);
      // A 1.5x shock is still bounded by its category's cap.
      if (event.evidenceType === 'surprise' && policy.surprises === 'z-score') magnitude = Math.min(magnitude, categoryCap(event.category));
      const scoreChange = Math.sign(scored.scoreChange) * magnitude;
      if (!scoreChange) continue;
      const title = event.title.toLowerCase().replace(/[^a-z0-9]/g, '');
      const key = headline ? titles.get(title) ?? articleKey(event) : event.id;
      if (headline) titles.set(title, key);
      stories.set(key, [...(stories.get(key) ?? []), { event, scored: { ...scored, scoreChange } }]);
    }

    // One story gets one net vote, even when the classifier finds several channels.
    const contributions = [...stories.values()].flatMap(rows => {
      // v7: direct reporting about this asset takes precedence over generic causal mappings
      // from the same article. v8 never scores those recaps, so causal drivers carry the story.
      const direct = rows.filter(row => row.event.category === 'asset_sentiment');
      const votes = direct.length ? direct : rows;
      const positive = votes.filter(row => row.scored.scoreChange > 0).sort((a, b) => b.scored.scoreChange - a.scored.scoreChange)[0];
      const negative = votes.filter(row => row.scored.scoreChange < 0).sort((a, b) => a.scored.scoreChange - b.scored.scoreChange)[0];
      const net = (positive?.scored.scoreChange ?? 0) + (negative?.scored.scoreChange ?? 0);
      const representative = net > 0 ? positive : negative;
      return net && representative ? [{ event: representative.event, scored: { ...representative.scored, scoreChange: net } }] : [];
    });
    // Keep macro background in one bounded channel so several slow economic series
    // cannot overwhelm the current asset trend merely by being counted separately.
    const categoryScore = (rows: typeof contributions) => {
      const totals = new Map<string, number[]>();
      for (const { scored } of rows) totals.set(scored.category, [...(totals.get(scored.category) ?? []), scored.scoreChange]);
      return Math.max(-100, Math.min(100, [...totals.values()].reduce((sum, values) => sum + Math.max(0, ...values) + Math.min(0, ...values), 0)));
    };
    const newsCategoryScore = (rows: typeof contributions) => {
      if (!policy.newsCorroboration) return categoryScore(rows);
      const sides = corroboratedCategorySides(rows.map(({ event, scored }) => ({
        category: scored.category,
        scoreChange: scored.scoreChange,
        sourceName: event.sourceName,
      })));
      const total = [...sides.values()].reduce((sum, { pos, neg }) => sum + pos - neg, 0);
      return Math.max(-100, Math.min(100, total));
    };
    const news = contributions.filter(({ event }) => !event.evidenceType || event.evidenceType === 'headline');
    // Every headline is a news factor (asset moves, central banks, risk, geopolitics).
    // Structured releases and economic trends form the slower macro backdrop.
    const newsRows = news;
    const macroRows = contributions.filter(row => !newsRows.includes(row));
    const components = {
      news: newsRows.length ? { score: Math.max(-100, Math.min(100, roundSymmetric(newsCategoryScore(newsRows) * 1.5))), weight: 0 } : null,
      macro: macroRows.length ? { score: categoryScore(macroRows), weight: 0 } : null,
    };
    // v9: slow economic trends stay visible in events/alignment and count for macro_match,
    // but trends and stale headlines cannot manufacture a directional bias without a fresh
    // directional contribution (headline/surprise <=6h or market <=4h).
    const trendOnlyNeutral = policy.trendOnlyNeutral === true
      && contributions.length > 0
      && !contributions.some(({ event }) => isFreshDirectionalContribution(event, asOf));
    // Fresh news leads; slower macro data and policy background set the backdrop.
    if (trendOnlyNeutral) {
      for (const component of Object.values(components)) if (component) component.weight = 0;
    } else if (components.news && components.macro) {
      components.news.weight = 0.7; components.macro.weight = 0.3;
    } else {
      for (const component of Object.values(components)) if (component) component.weight = 1;
    }
    const score = trendOnlyNeutral
      ? 0
      : roundSymmetric(Object.values(components).reduce((sum, component) => sum + (component ? component.score * component.weight : 0), 0));
    const direction = forecastDirection(score);
    const sourceCount = policy.freshSourceConfirm
      ? new Set(newsRows.map(({ event }) => normalizeSourceName(event.sourceName)).filter((name): name is string => name !== null)).size
      : new Set(newsRows.map(({ event }) => event.sourceName).filter(Boolean)).size;
    const allContributions = contributions;
    const supporting = allContributions.filter(({ scored }) => scored.scoreChange * score > 0);
    const confirmationRatio = score && allContributions.length ? Math.round(supporting.length / allContributions.length * 100) : 0;
    const basis = !allContributions.length ? 'unavailable' : !news.length ? 'macro' : news.length === contributions.length ? 'news' : 'mixed';
    const limitations = ['Price action is not scored. Confirm the bias with your own technical analysis.'];
    if (basis === 'news') limitations.push('Based on news narratives without structured economic data.');
    if (news.length && sourceCount < 2) limitations.push('Fewer than two identified news sources.');
    if (macro.alignment?.status !== 'aligned') limitations.push('Macro alignment is unconfirmed.');
    if (!allContributions.length) limitations.push('No fresh directional inputs are available.');
    if (trendOnlyNeutral) limitations.push('Only slow economic trends are available; trend-only inputs stay neutral until fresh news, a release surprise, or market confirmation arrives.');
    if (priceRecaps.size) limitations.push('Reports of this market\'s own price move are shown as context and are not scored.');
    if (!trendOnlyNeutral && (allContributions.some(({ scored }) => scored.scoreChange * score < 0) || (!score && allContributions.length))) limitations.push('Fresh inputs disagree on direction.');
    const latestNewsAt = news.map(({ event }) => event.timestamp).sort().at(-1) ?? null;
    if (latestNewsAt && Date.parse(asOf) - Date.parse(latestNewsAt) > FRESH_NEWS_HOURS * 3_600_000) {
      limitations.push('No news in the last 6 hours; this read leans on older stories and the macro backdrop.');
    }
    // A trader's conviction: a strong lean, backed by more than one outlet, that
    // the slower macro backdrop does not contradict.
    const macroAgrees = !components.macro || components.macro.score * score >= 0;
    const macroSupports = !!components.macro && components.macro.score * score > 0;
    const mediumFloor = policy.minSignalScore ?? 30;
    const conviction = Math.abs(score) >= 60 && sourceCount >= 2 && macroAgrees ? 'high'
      : Math.abs(score) >= mediumFloor && (sourceCount >= 2 || macroSupports) ? 'medium' : 'low';
    const label = direction === 'neutral' ? 'No directional forecast' : `${direction.includes('bullish') ? 'Bullish' : 'Bearish'} lean for the next 4 hours`;
    const scoredEvents = allContributions.map(({ scored }) => scored).sort((a, b) => Math.abs(b.scoreChange) - Math.abs(a.scoreChange) || a.id.localeCompare(b.id));
    const macroCoverage = assessMacroCoverage(macro.symbol, scoredEvents, asOf, score);
    const ratesSensitiveSuppressedCount = policy.ratesSensitiveEquityMacroMatch
      ? countRatesSensitiveSuppressedActivity(selected, macro.symbol, macro.alignment?.context ?? context, policy.engine, risingUsYieldsConfirmed)
      : undefined;
    if (macroCoverage.missingCountries.length) {
      limitations.push(`Structured macro data is missing for: ${macroCoverage.missingCountries.map(country => COUNTRY_NAMES[country] ?? country).join(', ')}. Macro confirmation is unavailable.`);
    }
    return {
      ...macro, scoring: undefined, probability: { status: 'unavailable', target: 'macro-direction-close-4h', horizonHours: 4, direction: score > 0 ? 'up' : score < 0 ? 'down' : null, value: null, interval95: null, calibrationSamples: 0, validationSamples: 0, modelId: null, validUntil: null, reason: 'Experimental narrative forecast has no calibrated probability.' }, biasScore: score, biasPercent: score, direction,
      strength: Math.abs(score) > 50 ? 'strong' : Math.abs(score) > 25 ? 'moderate' : 'weak',
      conviction, signal: score > 0 ? (conviction === 'high' ? 'strong_buy' : 'buy') : score < 0 ? (conviction === 'high' ? 'strong_sell' : 'sell') : 'neutral', dailyLabel: label,
      events: scoredEvents, eventCount: scoredEvents.length, confirmationRatio,
      confidenceCount: Object.values(components).filter(component => component && component.score !== 0).length, totalPossibleSignals: 2,
      drivers: scoredEvents.map(event => `${event.scoreChange > 0 ? 'Bullish' : event.scoreChange < 0 ? 'Bearish' : 'Neutral'}: ${event.title}`),
      forecast: { modelVersion: policy.version, horizonHours: 4, issuedAt: asOf,
        expiresAt: new Date(Date.parse(asOf) + 4 * 3_600_000).toISOString(), basis, summary: label, limitations, sourceCount,
        components, macroCoverage, marketMove: price?.marketMove, macroSignal: macro.signal,
        latestEvidenceAt: allContributions.map(({ event }) => event.timestamp).sort().at(-1) ?? null, latestNewsAt,
        macroBiasScore: macro.biasScore, probability: null,
        ...(policy.ratesSensitiveEquityMacroMatch ? { ratesSensitiveSuppressedCount } : {}),
        ...(policy.priceRecaps === 'context-only' ? { priceRecaps: [...priceRecaps.values()].sort((a, b) => b.timestamp.localeCompare(a.timestamp)) } : {}) },
    };
  });
}
