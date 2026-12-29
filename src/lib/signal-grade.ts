import { canonicalCountryCode, categoryCap, US_EQUITY_INDICES } from './engine';
import { corroboratedCategorySides, normalizeSourceName } from './forecast';
import { FRESH_NEWS_HOURS } from './freshness';
import { assessMacroCoverage, COUNTRY_NAMES } from './macro-coverage';
import { isPriceRecap, releaseSurpriseZ } from './release-evidence';
import type { ForecastPolicy } from './scoring-policy';
import type { BiasResult, CalendarEvent, Conviction, EventCategory, ScoredEvent, TradeSignal } from './types';

export type GradeCheckId = 'fresh_news' | 'macro_match' | 'two_sources' | 'agreement' | 'market_confirms' | 'no_event_risk' | 'healthy_inputs' | 'room_to_run';
export interface GradeCheck { id: GradeCheckId; passed: boolean; label: string; detail?: string }
export interface SignalGradeResult { grade: 'A' | 'B' | 'none'; side: 'long' | 'short' | null; checks: GradeCheck[] }

/**
 * Thresholds fixed before any outcomes were recorded (docs/plans/2026-11-23-macro-matched-signals.md).
 * Changing one changes what a signal is: bump FORECAST_VERSION so the track record restarts.
 */
export const MIN_SIGNAL_SCORE = 30;
/** One data series is a data point, not a backdrop. */
const MIN_ECONOMIC_SERIES = 2;
const MIN_AGREEMENT = 0.7;
const EVENT_WINDOW_HOURS = 4;
const MIN_SURPRISE_CATALYST_Z = 1.0;
const LONG_MAX_RANGE_PCT = 90;
const SHORT_MIN_RANGE_PCT = 10;
const MIN_ROOM_BPS = 10;

const BASE_CHECK_IDS: GradeCheckId[] = ['fresh_news', 'macro_match', 'two_sources', 'agreement', 'market_confirms', 'no_event_risk', 'healthy_inputs'];

const LABELS: Record<GradeCheckId, string> = {
  fresh_news: 'Fresh news (under 6 h) supports it',
  macro_match: 'Macro backdrop points the same way',
  two_sources: 'Two or more news sources agree',
  agreement: 'At least 70% of the evidence agrees',
  market_confirms: 'Dollar and yield moves confirm',
  no_event_risk: 'Verified calendar: no high-impact release in the next 4 h',
  healthy_inputs: 'Required data is fresh and healthy',
  room_to_run: '24h range leaves room to run',
};
const V9_FRESH_CATALYST_LABEL = 'Fresh non-recap news or >=1σ release surprise (under 6 h) supports it';
const V10_MARKET_CONFIRMS_LABEL = 'Dollar or yield move confirms (without opposing tape)';
/** Every signal needs these; an A signal also needs both of the others, a B signal one of them. */
const REQUIRED: GradeCheckId[] = ['fresh_news', 'macro_match', 'agreement', 'no_event_risk', 'healthy_inputs'];
const CONFIRMING: GradeCheckId[] = ['two_sources', 'market_confirms'];

const isHeadline = (event: ScoredEvent) => !event.evidenceType || event.evidenceType === 'headline';
const isUsCountry = (country: string | undefined) => {
  const upper = country?.trim().toUpperCase();
  return upper === 'US' || upper === 'UNITED STATES';
};

/** True when `timestamp` is at most `hours` old at `asOf`, and never in the future. */
function freshAt(timestamp: string | null | undefined, asOf: string, hours: number): boolean {
  const age = Date.parse(asOf) - Date.parse(timestamp ?? '');
  return Number.isFinite(age) && age >= 0 && age <= hours * 3_600_000;
}

function roomToRunFailure(side: 'longs' | 'shorts', positionPct: number, roomBps: number, overextended: boolean, tightRoom: boolean): string {
  const edge = side === 'longs' ? 'high' : 'low';
  const bound = side === 'longs' ? '<=90%' : '>=10%';
  const limit = side === 'longs' ? 'above the 90% limit' : 'below the 10% floor';
  if (overextended && tightRoom) {
    return `Price sits at ${positionPct.toFixed(0)}% of its 24h range with ${roomBps.toFixed(1)} bps to the ${edge} (${side} need ${bound} and >=10 bps).`;
  }
  if (overextended) return `Price sits at ${positionPct.toFixed(0)}% of its 24h range (${limit} for ${side}).`;
  return `Only ${roomBps.toFixed(1)} bps of room to the 24h ${edge} (${side} need at least 10 bps).`;
}

function evaluateRoomToRun(result: BiasResult, sign: number): { passed: boolean; detail?: string } {
  const range = result.forecast?.marketMove?.range24h;
  if (!range || !Number.isFinite(range.high) || !Number.isFinite(range.low) || !Number.isFinite(range.positionPct)
    || !Number.isFinite(range.roomToHighBps) || !Number.isFinite(range.roomToLowBps) || range.high <= range.low) {
    return { passed: false, detail: '24h completed hourly range is unavailable; room to run failed closed.' };
  }
  if (sign === 0) return { passed: false, detail: 'No directional lean to measure room to run.' };
  const isLong = sign > 0;
  const overextended = isLong ? range.positionPct > LONG_MAX_RANGE_PCT : range.positionPct < SHORT_MIN_RANGE_PCT;
  const roomBps = isLong ? range.roomToHighBps : range.roomToLowBps;
  const tightRoom = roomBps < MIN_ROOM_BPS;
  if (!overextended && !tightRoom) return { passed: true };
  return { passed: false, detail: roomToRunFailure(isLong ? 'longs' : 'shorts', range.positionPct, roomBps, overextended, tightRoom) };
}

function boundedAgreementTotals(events: readonly ScoredEvent[], sign: number): { total: number; agreeing: number } {
  const headlines = events.filter(event => isHeadline(event) && event.scoreChange !== 0);
  const nonHeadlines = events.filter(event => !isHeadline(event) && event.scoreChange !== 0);
  let total = 0;
  let agreeing = 0;
  for (const { pos, neg } of corroboratedCategorySides(headlines).values()) {
    total += pos + neg;
    if (sign > 0) agreeing += pos;
    else if (sign < 0) agreeing += neg;
  }
  const macroSides = new Map<EventCategory, { pos: number; neg: number }>();
  for (const event of nonHeadlines) {
    const current = macroSides.get(event.category) ?? { pos: 0, neg: 0 };
    if (event.scoreChange > 0) current.pos = Math.max(current.pos, event.scoreChange);
    else if (event.scoreChange < 0) current.neg = Math.max(current.neg, Math.abs(event.scoreChange));
    macroSides.set(event.category, current);
  }
  for (const [category, { pos, neg }] of macroSides) {
    const cap = categoryCap(category);
    const cappedPos = Math.min(cap, pos);
    const cappedNeg = Math.min(cap, neg);
    total += cappedPos + cappedNeg;
    if (sign > 0) agreeing += cappedPos;
    else if (sign < 0) agreeing += cappedNeg;
  }
  return { total, agreeing };
}

/** A buy/sell signal only where fresh news and the macro backdrop point the same way. */
export function gradeSignal(result: BiasResult, ctx: { asOf: string; calendar: CalendarEvent[]; inputsHealthy: boolean;
  calendarVerified?: boolean; inputIssue?: string; calendarIssue?: string;
  policy?: Pick<ForecastPolicy, 'marketConfirms'> & Partial<Pick<ForecastPolicy,
    'catalystRule' | 'blockOpposingMarket' | 'roomToRun' | 'ratesSensitiveEquityMacroMatch'
    | 'minSignalScore' | 'freshSourceConfirm' | 'dedupedAgreement'>> }): SignalGradeResult {
  const sign = Math.sign(result.biasScore);
  const supports = (score: number) => score * sign > 0;
  const v9Catalyst = ctx.policy?.catalystRule === 'non-recap-or-surprise';
  const blockOpposingMarket = ctx.policy?.blockOpposingMarket === true;
  const checkRoomToRun = ctx.policy?.roomToRun === true;
  const v10MacroMatch = ctx.policy?.ratesSensitiveEquityMacroMatch === true;
  const freshSourceConfirm = ctx.policy?.freshSourceConfirm === true;
  const dedupedAgreement = ctx.policy?.dedupedAgreement === true;
  const directAnyMarket = ctx.policy?.marketConfirms === 'direct-any';
  const minSignalScore = ctx.policy?.minSignalScore ?? MIN_SIGNAL_SCORE;
  // Defensive: v9+'s priceRecaps: 'context-only' already keeps recaps out of result.events.
  const supportingNews = result.events.filter(event => isHeadline(event) && supports(event.scoreChange) && (!v9Catalyst || !isPriceRecap(event)));
  const hasFreshHeadline = freshAt(result.forecast?.latestNewsAt, ctx.asOf, FRESH_NEWS_HOURS)
    && supportingNews.some(event => freshAt(event.timestamp, ctx.asOf, FRESH_NEWS_HOURS));
  const hasFreshSurprise = v9Catalyst && result.events.some(event => {
    if (event.evidenceType !== 'surprise' || !supports(event.scoreChange)) return false;
    if (!freshAt(event.timestamp, ctx.asOf, FRESH_NEWS_HOURS)) return false;
    const z = releaseSurpriseZ(event);
    return z !== null && Math.abs(z) >= MIN_SURPRISE_CATALYST_Z;
  });
  const isUsMarket = (country: string | undefined) => (directAnyMarket || v10MacroMatch)
    ? canonicalCountryCode(country) === 'US'
    : isUsCountry(country);
  const coverage = assessMacroCoverage(result.symbol, result.events, ctx.asOf, result.biasScore);
  const economic = result.events.filter(event => event.evidenceType === 'trend' || event.evidenceType === 'surprise');
  const economicNet = economic.reduce((sum, event) => sum + event.scoreChange, 0);
  const supportingSeries = v10MacroMatch
    ? new Set(
      economic
        .filter(event => supports(event.scoreChange))
        .map(event => {
          const country = canonicalCountryCode(event.country);
          return country && coverage.requiredCountries.includes(country)
            ? `${country}:${event.seriesId ?? event.category}`
            : null;
        })
        .filter((key): key is string => key !== null),
    ).size
    : economic.filter(event => supports(event.scoreChange)).length;
  const usIndexRatesSuppressed = v10MacroMatch
    && US_EQUITY_INDICES.has(result.symbol)
    && result.alignment?.context.complete === true
    && result.alignment.context.regime === 'rates_sensitive'
    && (result.forecast?.ratesSensitiveSuppressedCount ?? 0) >= 1;
  const minEconomicSeries = usIndexRatesSuppressed ? 1 : MIN_ECONOMIC_SERIES;
  const countryNames = (countries: string[]) => countries.map(country => COUNTRY_NAMES[country] ?? country).join(', ');
  const agreementTotals = dedupedAgreement
    ? boundedAgreementTotals(result.events, sign)
    : {
        total: result.events.reduce((sum, event) => sum + Math.abs(event.scoreChange), 0),
        agreeing: result.events.filter(event => supports(event.scoreChange)).reduce((sum, event) => sum + Math.abs(event.scoreChange), 0),
      };
  const { total, agreeing } = agreementTotals;
  const start = Date.parse(ctx.asOf), end = start + EVENT_WINDOW_HOURS * 3_600_000;
  const opposingMarket = sign === 0 ? [] : result.events.filter(event =>
    (event.category === 'dollar_strength' || event.category === 'yields')
    && event.evidenceType === 'market' && isUsMarket(event.country)
    && event.scoreChange * sign < 0 && freshAt(event.timestamp, ctx.asOf, 4));
  const blockedByOpposingMarket = blockOpposingMarket && opposingMarket.length > 0;
  const opposingDollar = opposingMarket.some(event => event.category === 'dollar_strength');
  const opposingYields = opposingMarket.some(event => event.category === 'yields');
  const opposingMarketDetail = !blockedByOpposingMarket ? undefined
    : opposingDollar && opposingYields ? 'Fresh US dollar and yield moves oppose this direction, blocking both A and B signals.'
    : opposingDollar ? 'Fresh US dollar move opposes this direction, blocking both A and B signals.'
    : 'Fresh US yield move opposes this direction, blocking both A and B signals.';
  const room = checkRoomToRun ? evaluateRoomToRun(result, sign) : { passed: true };
  const confirmingMarketCategory = (category: 'dollar_strength' | 'yields') => result.events.some(event => event.category === category
    && event.evidenceType === 'market' && (blockOpposingMarket ? isUsMarket(event.country) : event.country === 'US') && supports(event.scoreChange)
    && freshAt(event.timestamp, ctx.asOf, 4));
  const marketLegsPass = directAnyMarket
    ? (['dollar_strength', 'yields'] as const).some(confirmingMarketCategory)
    : (['dollar_strength', 'yields'] as const).every(confirmingMarketCategory);

  const passed: Record<GradeCheckId, boolean> = {
    fresh_news: v9Catalyst ? (hasFreshHeadline || hasFreshSurprise) : hasFreshHeadline,
    // Economic data only: dollar and yield moves are judged once, in market_confirms.
    macro_match: supports(economicNet) && supportingSeries >= minEconomicSeries
      && result.alignment?.context.complete === true && coverage.missingCountries.length === 0
      && coverage.supportingCountries.length === coverage.requiredCountries.length,
    two_sources: freshSourceConfirm
      ? new Set(supportingNews
        .filter(event => freshAt(event.timestamp, ctx.asOf, FRESH_NEWS_HOURS))
        .map(event => normalizeSourceName(event.sourceName))
        .filter((name): name is string => name !== null)).size >= 2
      : new Set(supportingNews.map(event => event.sourceName).filter(Boolean)).size >= 2,
    agreement: total > 0 && agreeing / total >= MIN_AGREEMENT,
    // v7 additionally required the separate alignment score to agree; v8/v9 require both fresh US
    // dollar and yield moves; v10 accepts either fresh US move provided neither opposes.
    market_confirms: !blockedByOpposingMarket
      && (ctx.policy?.marketConfirms === 'direct' || directAnyMarket
        || (result.alignment?.marketConfirmation === 'confirming' && supports(result.forecast?.macroBiasScore ?? 0)))
      && marketLegsPass,
    no_event_risk: ctx.calendarVerified === true && !ctx.calendar.some(event => event.impact === 'high' && event.affects.includes(result.symbol)
      && Date.parse(event.time) >= start && Date.parse(event.time) <= end),
    healthy_inputs: ctx.inputsHealthy,
    room_to_run: room.passed,
  };
  const details: Partial<Record<GradeCheckId, string | undefined>> = {
    fresh_news: v9Catalyst && !passed.fresh_news
      ? 'Requires a fresh (<=6 h) supporting non-recap headline or verified release surprise with |z| >= 1.0.'
      : undefined,
    macro_match: coverage.missingCountries.length
      ? `Structured macro data is missing for: ${countryNames(coverage.missingCountries)}.`
      : coverage.supportingCountries.length !== coverage.requiredCountries.length
        ? 'Structured evidence from each relevant economy must support this direction.'
        : supportingSeries < minEconomicSeries || !supports(economicNet)
          ? (minEconomicSeries === 1
            ? 'At least one net-supporting US economic data series is required while rates-sensitive activity series are held neutral; dollar and yield moves are checked separately.'
            : 'At least two economic data series must support this direction; dollar and yield moves are checked separately.')
          : result.alignment?.context.complete !== true ? 'The economic context is incomplete.' : undefined,
    market_confirms: opposingMarketDetail,
    no_event_risk: !ctx.calendarVerified ? ctx.calendarIssue ?? 'The calendar could not be verified.' : undefined,
    healthy_inputs: ctx.inputIssue,
    room_to_run: room.detail,
  };
  const checkIds = checkRoomToRun ? [...BASE_CHECK_IDS, 'room_to_run' as const] : BASE_CHECK_IDS;
  const required = checkRoomToRun ? [...REQUIRED, 'room_to_run' as const] : REQUIRED;
  const checks = checkIds.map(id => ({ id, passed: passed[id],
    label: id === 'fresh_news' && v9Catalyst ? V9_FRESH_CATALYST_LABEL
      : id === 'market_confirms' && directAnyMarket ? V10_MARKET_CONFIRMS_LABEL
      : LABELS[id],
    ...(details[id] ? { detail: details[id] } : {}) }));
  const directional = result.direction !== 'neutral' && sign !== 0 && Math.abs(result.biasScore) >= minSignalScore;
  const missing = CONFIRMING.filter(id => !passed[id]).length;
  const grade = !directional || blockedByOpposingMarket || !required.every(id => passed[id])
    ? 'none' : missing === 0 ? 'A' : missing === 1 ? 'B' : 'none';
  return { grade, side: grade === 'none' ? null : sign > 0 ? 'long' : 'short', checks };
}

/**
 * One scale for traders: passing every check (seven in v7/v8, eight with room_to_run in v9)
 * is high conviction (strong call), missing one confirming check is medium (call), anything else is low (no call).
 */
export function convictionFromGrade(graded: SignalGradeResult | undefined): Conviction {
  return graded?.grade === 'A' ? 'high' : graded?.grade === 'B' ? 'medium' : 'low';
}

/** "High conviction · Long", "Medium conviction · Short" or "Low conviction": the words on cards and market pages. */
export function gradeBadge(graded: SignalGradeResult | undefined): string {
  const level = convictionFromGrade(graded);
  const label = `${level.charAt(0).toUpperCase()}${level.slice(1)} conviction`;
  return level === 'low' || !graded?.side ? label : `${label} · ${graded.side === 'long' ? 'Long' : 'Short'}`;
}

/** The buy/sell call shown to traders: A is strong, B is plain, anything else is no call. */
export function signalFromGrade(graded: SignalGradeResult): TradeSignal {
  if (graded.grade === 'none' || !graded.side) return 'neutral';
  if (graded.grade === 'A') return graded.side === 'long' ? 'strong_buy' : 'strong_sell';
  return graded.side === 'long' ? 'buy' : 'sell';
}
