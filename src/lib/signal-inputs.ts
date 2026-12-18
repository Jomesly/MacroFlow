import { COUNTRY_NAMES, requiredMacroCountries } from './macro-coverage';
import type { ForecastPolicy } from './scoring-policy';
import type { AssetSymbol, CalendarEvent, DataSource, MacroContext, SourceHealth } from './types';

// Only these explicitly scoped providers may be excluded from the shared gate.
// An unknown name (including a misspelled domestic key) retains fail-closed behavior.
const DOMESTIC_PROVIDERS = new Set(Object.keys(COUNTRY_NAMES)
  .filter(country => country !== 'US').map(country => `domestic_${country}`));

/**
 * v8: feeds that serve only some markets. Their failure pauses those markets, never all twelve.
 * Core macro feeds and any unknown name stay fail-closed for every market.
 */
export const SCOPED_FEED_PROVIDERS: Readonly<Record<string, readonly AssetSymbol[]>> = Object.freeze({
  feed_coindesk: ['BTCUSD'],
  feed_investing_gold: ['XAUUSD'],
  feed_yahoo_finance_equities: ['US100', 'US500', 'DJ30'],
});

/**
 * The ForexFactory weekly feed runs Sunday to Saturday (New York). Its coverage is taken to
 * end at 24:00 UTC on the Saturday after its newest event, which is never later than the
 * feed's own week end.
 */
export function calendarWeekEnd(events: { time: string }[]): number | null {
  const latest = Math.max(...events.map(event => Date.parse(event.time)));
  if (!Number.isFinite(latest)) return null;
  const day = new Date(latest);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + (6 - day.getUTCDay()) + 1);
}

interface CalendarEvidence {
  fetchedAt: string;
  archiveStatus: 'ok' | 'failed';
  events: CalendarEvent[];
}

interface SignalInputs {
  asOf: string;
  cachedAt: string;
  source: DataSource;
  stale?: boolean;
  sourceHealth: SourceHealth;
  context: MacroContext;
  calendarEvidence?: CalendarEvidence;
  /** Omit for shared-provider health; FX grading additionally checks its own economy. */
  symbol?: AssetSymbol;
  /** Omit for v7 behavior. */
  policy?: Pick<ForecastPolicy, 'scopedFeeds' | 'calendarWeekEnd'>;
}

/**
 * A fresh weekly schedule that already started is complete for the rest of its own week, so
 * after Friday's last release the window to the week's end is verified empty, not unknown.
 */
function coversRestOfWeek(events: { time: string }[], now: number): boolean {
  const end = calendarWeekEnd(events);
  const earliest = Math.min(...events.map(event => Date.parse(event.time)));
  return end !== null && earliest <= now && now + 4 * 60 * 60_000 <= end;
}

/** Unknown calendar coverage is never evidence that the forecast window is safe. */
export function assessSignalInputs(inputs: SignalInputs) {
  const now = Date.parse(inputs.asOf);
  const age = (timestamp: string) => now - Date.parse(timestamp);
  const fresh = (timestamp: string, maxAge: number) => {
    const elapsed = age(timestamp);
    return Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= maxAge;
  };
  const calendar = inputs.calendarEvidence;
  let calendarIssue: string | undefined;
  if (!calendar) calendarIssue = 'The economic calendar is unavailable.';
  else if (calendar.archiveStatus !== 'ok') calendarIssue = 'The economic calendar archive is unavailable.';
  else if (!fresh(calendar.fetchedAt, 60 * 60_000)) calendarIssue = 'The economic calendar is outdated or has an invalid fetch time.';
  else if (!calendar.events.length || calendar.events.some(event => !Number.isFinite(Date.parse(event.time)))) {
    calendarIssue = 'The economic calendar has no usable schedule.';
  } else if (!calendar.events.some(event => Date.parse(event.time) >= now + 4 * 60 * 60_000)
    && !(inputs.policy?.calendarWeekEnd && coversRestOfWeek(calendar.events, now))) {
    calendarIssue = 'The economic calendar does not cover the full four-hour forecast window.';
  }
  const calendarVerified = !calendarIssue;
  const unavailableDomesticCountry = inputs.symbol
    ? requiredMacroCountries(inputs.symbol).find(country => country !== 'US' && inputs.sourceHealth[`domestic_${country}`] !== 'ok')
    : undefined;
  const symbol = inputs.symbol;
  const scopedFailure = inputs.policy?.scopedFeeds && symbol
    ? Object.entries(SCOPED_FEED_PROVIDERS).find(([name, symbols]) => inputs.sourceHealth[name] === 'failed' && symbols.includes(symbol))?.[0]
    : undefined;
  let inputIssue: string | undefined;
  if (inputs.source !== 'live' || inputs.stale || !fresh(inputs.cachedAt, 5 * 60_000)) {
    inputIssue = 'Live inputs are outdated or unavailable.';
  } else if (!inputs.context.complete || !fresh(inputs.context.asOf, 2 * 86_400_000 - 1)) {
    inputIssue = 'The structured US macro context is incomplete or outdated.';
  } else if (Object.entries(inputs.sourceHealth).some(([name, status]) => status === 'failed' && !DOMESTIC_PROVIDERS.has(name)
    && !(inputs.policy?.scopedFeeds && Object.hasOwn(SCOPED_FEED_PROVIDERS, name)))) {
    inputIssue = 'A configured data provider failed; new signals are paused.';
  } else if (['finnhub', 'rss', 'market_data', 'fred', 'calendar_archive', 'economic_calendar']
    .some(name => !['ok', 'empty'].includes(inputs.sourceHealth[name]))) {
    inputIssue = 'Required provider health could not be verified.';
  } else if (inputs.sourceHealth.fred !== 'ok' || inputs.sourceHealth.market_data !== 'ok'
    || inputs.sourceHealth.calendar_archive !== 'ok'
    || !['finnhub', 'rss'].some(name => inputs.sourceHealth[name] === 'ok')) {
    inputIssue = 'Required macro, market or news data is unavailable.';
  } else if (scopedFailure) {
    inputIssue = `The ${scopedFailure.replace(/^feed_/, '').replace(/_/g, ' ')} news feed failed; new signals for this market are paused.`;
  } else if (unavailableDomesticCountry) {
    inputIssue = `Waiting for ${COUNTRY_NAMES[unavailableDomesticCountry] ?? unavailableDomesticCountry} economic data.`;
  } else if (!calendarVerified) inputIssue = calendarIssue;
  return { inputsHealthy: !inputIssue, calendarVerified, inputIssue, calendarIssue };
}
