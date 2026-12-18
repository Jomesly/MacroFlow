import { getCached, setCache } from '../api/cache';
import type { CalendarEvent, CalendarImpact } from '../types';
import { ALL_SYMBOLS } from '../engine';
import { activeForecastPolicy, policyCacheKey, type ForecastPolicy } from '../scoring-policy';

export const FEED_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
export const NEXT_WEEK_FEED_URL = 'https://nfs.faireconomy.media/ff_calendar_nextweek.json';

const IMPACTS: Record<string, CalendarImpact> = { High: 'high', Medium: 'medium', Low: 'low', Holiday: 'holiday' };
const AFFECTS: Record<string, string[]> = {
  USD: ALL_SYMBOLS,
  GBP: ['GBPUSD'],
  EUR: ['EURUSD'], JPY: ['USDJPY'], CHF: ['USDCHF'], AUD: ['AUDUSD'], CAD: ['USDCAD'], NZD: ['NZDUSD'],
};

const text = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/** Validate the public weekly feed row by row; one bad row never drops the rest. */
export function parseWeeklyFeed(raw: unknown): CalendarEvent[] {
  if (!Array.isArray(raw)) throw new Error('Calendar feed is not a list');
  const events: CalendarEvent[] = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const { title, country, date, impact, forecast, previous } = row as Record<string, unknown>;
    const name = text(title);
    const currency = text(country)?.toUpperCase();
    const level = typeof impact === 'string' ? IMPACTS[impact] : undefined;
    const parsed = typeof date === 'string' ? Date.parse(date) : NaN;
    if (!name || !currency || !level || !Number.isFinite(parsed)) continue;
    const time = new Date(parsed).toISOString();
    events.push({ id: `${currency}:${name}:${time}`, title: name, currency, time, impact: level,
      forecast: text(forecast), previous: text(previous), actual: null, affects: AFFECTS[currency] ?? [] });
  }
  return events.sort((a, b) => a.time.localeCompare(b.time));
}

async function fetchFeed(url: string): Promise<CalendarEvent[]> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000), cache: 'no-store',
    headers: { 'User-Agent': 'MacroFlow dashboard' } });
  if (!response.ok) throw new Error(`Calendar feed HTTP ${response.status}`);
  return parseWeeklyFeed(await response.json());
}

/** Merge feeds by event id; the earlier list wins, and the result stays in time order. */
export function mergeCalendarFeeds(...feeds: CalendarEvent[][]): CalendarEvent[] {
  const byId = new Map<string, CalendarEvent>();
  for (const feed of feeds) for (const event of feed) if (!byId.has(event.id)) byId.set(event.id, event);
  return [...byId.values()].sort((a, b) => a.time.localeCompare(b.time));
}

/**
 * This week's schedule. v8 also merges next week's feed when it is published, so Friday
 * afternoon and the weekend still see the next scheduled releases. Next week is best effort:
 * its failure never fails this week's feed.
 */
export async function fetchWeeklyFeed(policy: Pick<ForecastPolicy, 'id' | 'calendarWeekEnd'> = activeForecastPolicy()): Promise<CalendarEvent[]> {
  const cacheKey = policyCacheKey('calendar_feed_v2', policy);
  const cached = await getCached<CalendarEvent[]>(cacheKey);
  if (cached) return cached;
  const [thisWeek, nextWeek] = await Promise.all([
    fetchFeed(FEED_URL),
    policy.calendarWeekEnd ? fetchFeed(NEXT_WEEK_FEED_URL).catch(() => [] as CalendarEvent[]) : Promise.resolve([] as CalendarEvent[]),
  ]);
  if (!thisWeek.length) throw new Error('Calendar feed returned no usable events');
  const events = mergeCalendarFeeds(thisWeek, nextWeek);
  await setCache(cacheKey, events, 3_600_000);
  return events;
}
