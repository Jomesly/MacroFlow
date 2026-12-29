import type { MarketMove } from './asset-momentum';
import { canonicalCountryCode } from './engine';
import { biasRules } from './rules';
import type { AssetSymbol, CalendarEvent, MacroEvent } from './types';

export type TapeAlignment = 'supports' | 'opposes' | 'neutral';
export type DeskDxyDirection = 'strong' | 'weak' | 'flat' | 'unavailable';
export type DeskYieldsDirection = 'rising' | 'falling' | 'flat' | 'unavailable';

export interface DeskTapeLeg<D extends string = string> {
  /** Latest completed bar change: % for DXY, pp (or implied pp for ZN=F) for US10Y; null when unavailable. */
  change: number | null;
  unit: '%' | 'pp';
  direction: D;
  /** Whether this leg currently supports, opposes, or is neutral for the market's directional lean. */
  alignment: TapeAlignment;
  source?: string;
  timestamp?: string;
}

export interface DeskRoomContext {
  status: 'open' | 'extended' | 'unavailable';
  positionPct: number | null;
  roomToHighBps: number | null;
  roomToLowBps: number | null;
  /** True when price sits near either 24h boundary (>90%, <10%, or <10 bps to high/low). */
  extended: boolean;
  edge?: 'high' | 'low' | 'both';
  /** True only when the market has a directional lean AND room-to-run fails in that lean direction. */
  blockedInDirection: boolean;
}

export interface DeskEventRiskContext {
  status: 'clear' | 'event_soon' | 'unverified';
  nextEvent?: {
    title: string;
    currency: string;
    time: string;
    minutesUntil: number;
  };
  label: string;
}

export interface DeskContext {
  tape: {
    dxy: DeskTapeLeg<DeskDxyDirection>;
    yields: DeskTapeLeg<DeskYieldsDirection>;
  };
  room: DeskRoomContext;
  eventRisk: DeskEventRiskContext;
}

const MARKET_MAX_AGE_MS = 4 * 3_600_000;
const EVENT_WINDOW_MS = 4 * 3_600_000;
const LONG_MAX_RANGE_PCT = 90;
const SHORT_MIN_RANGE_PCT = 10;
const MIN_ROOM_BPS = 10;
const ZN_FUTURES_MARKER = /\bZN=F\b/i;

function isUsCountry(country: string | undefined): boolean {
  return canonicalCountryCode(country) === 'US';
}

function isFreshMarketEvent(event: MacroEvent, asOfMs: number): boolean {
  if (event.evidenceType !== 'market' || !isUsCountry(event.country)) return false;
  const ts = Date.parse(event.timestamp);
  if (!Number.isFinite(ts)) return false;
  const age = asOfMs - ts;
  if (age < 0 || age > MARKET_MAX_AGE_MS) return false;
  if (event.expiresAt) {
    const expires = Date.parse(event.expiresAt);
    if (!Number.isFinite(expires) || expires <= asOfMs) return false;
  }
  return true;
}

function normalizeNumericText(text: string): string {
  return text.replace(/[\u2212\u2013\u2014]/g, '-');
}

function parseSignedNumber(text: string | undefined, pattern: RegExp): number | null {
  if (!text) return null;
  const normalized = normalizeNumericText(text);
  const match = pattern.exec(normalized);
  if (!match) return null;
  // Reject separated signs ("- 0.05 pp") or comma-decimal prefixes ("-0,05 pp") so malformed numbers fail closed.
  const numberOffset = match.index + match[0].indexOf(match[1]);
  const before = normalized.slice(0, numberOffset);
  if (/(?:^|[\s:(])[+-]\s+$/.test(before) || /\d,$/.test(before)) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function tapeAlignmentForSymbol(
  symbol: AssetSymbol,
  category: 'dollar_strength' | 'yields',
  value: string,
  biasScore: number,
): TapeAlignment {
  const sign = Math.sign(biasScore);
  if (sign === 0 || value === 'neutral' || value === 'flat' || value === 'unavailable') return 'neutral';
  const rule = biasRules.find(
    r => r.symbol === symbol && r.eventCategory === category && r.eventValue === value && (!r.country || r.country === 'US'),
  );
  if (!rule || rule.scoreChange === 0) return 'neutral';
  return rule.scoreChange * sign > 0 ? 'supports' : 'opposes';
}

/** Compact countdown from `nowMs` to an ISO event timestamp (e.g. "in 45m", "in 2h 10m", "now"). */
export function formatCountdown(targetIso: string, nowMs: number): string {
  const targetMs = Date.parse(targetIso);
  if (!Number.isFinite(targetMs) || !Number.isFinite(nowMs)) return '';
  const minutes = Math.max(0, Math.round((targetMs - nowMs) / 60_000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem > 0 ? `in ${hours}h ${rem}m` : `in ${hours}h`;
}

function buildDxyLeg(events: readonly MacroEvent[], symbol: AssetSymbol, biasScore: number, asOfMs: number): DeskTapeLeg<DeskDxyDirection> {
  const dxyEvent = events.find(
    e => e.seriesId === 'DXY' && e.category === 'dollar_strength' && isFreshMarketEvent(e, asOfMs),
  );
  if (!dxyEvent) {
    return { change: null, unit: '%', direction: 'unavailable', alignment: 'neutral' };
  }
  const change = parseSignedNumber(dxyEvent.title, /(?:^|[\s:(])([+-]?\d+(?:\.\d+)?)%(?=$|[\s),.;])/)
    ?? parseSignedNumber(dxyEvent.description, /\(([+-]?\d+(?:\.\d+)?)%\)/);
  const direction: DeskDxyDirection | null =
    dxyEvent.value === 'strong' ? 'strong'
      : dxyEvent.value === 'weak' ? 'weak'
        : dxyEvent.value === 'neutral' ? 'flat'
          : null;
  const signConsistent = direction === 'strong' ? (change !== null && change > 0)
    : direction === 'weak' ? (change !== null && change < 0)
      : direction === 'flat';
  if (change === null || direction === null || !signConsistent) {
    return { change: null, unit: '%', direction: 'unavailable', alignment: 'neutral' };
  }
  return {
    change,
    unit: '%',
    direction,
    alignment: tapeAlignmentForSymbol(symbol, 'dollar_strength', dxyEvent.value, biasScore),
    source: 'DXY',
    timestamp: dxyEvent.timestamp,
  };
}

function buildYieldsLeg(events: readonly MacroEvent[], symbol: AssetSymbol, biasScore: number, asOfMs: number): DeskTapeLeg<DeskYieldsDirection> {
  const yieldEvent = events.find(
    e => e.seriesId === 'US10Y' && e.category === 'yields' && isFreshMarketEvent(e, asOfMs),
  );
  if (!yieldEvent) {
    return { change: null, unit: 'pp', direction: 'unavailable', alignment: 'neutral' };
  }
  // Explicitly match bounded `pp` tokens (space/colon/paren/start only, never bare comma) so ZN=F's price `%` or malformed decimals are never misread.
  const change = parseSignedNumber(yieldEvent.title, /(?:^|[\s:(])([+-]?\d+(?:\.\d+)?)\s*pp\b/i)
    ?? parseSignedNumber(yieldEvent.description, /(?:^|[\s:(])([+-]?\d+(?:\.\d+)?)\s*pp\b/i);
  const direction: DeskYieldsDirection | null =
    yieldEvent.value === 'rising' ? 'rising'
      : yieldEvent.value === 'falling' ? 'falling'
        : yieldEvent.value === 'neutral' ? 'flat'
          : null;
  const signConsistent = direction === 'rising' ? (change !== null && change > 0)
    : direction === 'falling' ? (change !== null && change < 0)
      : direction === 'flat';
  if (change === null || direction === null || !signConsistent) {
    return { change: null, unit: 'pp', direction: 'unavailable', alignment: 'neutral' };
  }
  const source = ZN_FUTURES_MARKER.test(yieldEvent.sourceName ?? '') || ZN_FUTURES_MARKER.test(yieldEvent.title)
    ? 'ZN=F'
    : '^TNX';
  return {
    change,
    unit: 'pp',
    direction,
    alignment: tapeAlignmentForSymbol(symbol, 'yields', yieldEvent.value, biasScore),
    source,
    timestamp: yieldEvent.timestamp,
  };
}

function buildRoomContext(marketMove: MarketMove | undefined, biasScore: number): DeskRoomContext {
  const range = marketMove?.range24h;
  if (!range || !Number.isFinite(range.high) || !Number.isFinite(range.low)
    || !Number.isFinite(range.positionPct) || !Number.isFinite(range.roomToHighBps)
    || !Number.isFinite(range.roomToLowBps) || range.high <= range.low) {
    return {
      status: 'unavailable',
      positionPct: null,
      roomToHighBps: null,
      roomToLowBps: null,
      extended: false,
      blockedInDirection: false,
    };
  }
  const nearHigh = range.positionPct > LONG_MAX_RANGE_PCT || range.roomToHighBps < MIN_ROOM_BPS;
  const nearLow = range.positionPct < SHORT_MIN_RANGE_PCT || range.roomToLowBps < MIN_ROOM_BPS;
  const extended = nearHigh || nearLow;
  const edge = nearHigh && nearLow ? 'both' : nearHigh ? 'high' : nearLow ? 'low' : undefined;
  const sign = Math.sign(biasScore);
  const blockedInDirection = sign > 0 ? nearHigh : sign < 0 ? nearLow : false;
  return {
    status: extended ? 'extended' : 'open',
    positionPct: range.positionPct,
    roomToHighBps: range.roomToHighBps,
    roomToLowBps: range.roomToLowBps,
    extended,
    ...(edge ? { edge } : {}),
    blockedInDirection,
  };
}

function buildEventRiskContext(
  symbol: AssetSymbol,
  calendar: readonly CalendarEvent[],
  calendarVerified: boolean,
  asOfMs: number,
): DeskEventRiskContext {
  if (!calendarVerified) {
    return { status: 'unverified', label: 'Calendar unverified' };
  }
  const endMs = asOfMs + EVENT_WINDOW_MS;
  const upcoming = calendar
    .filter(event => {
      if (event.impact !== 'high' || !event.affects.includes(symbol)) return false;
      const timeMs = Date.parse(event.time);
      return Number.isFinite(timeMs) && timeMs >= asOfMs && timeMs <= endMs;
    })
    .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  const next = upcoming[0];
  if (!next) {
    return { status: 'clear', label: 'Clear for 4h' };
  }
  const minutesUntil = Math.max(0, Math.round((Date.parse(next.time) - asOfMs) / 60_000));
  const countdown = formatCountdown(next.time, asOfMs);
  return {
    status: 'event_soon',
    nextEvent: { title: next.title, currency: next.currency, time: next.time, minutesUntil },
    label: countdown ? `${next.title} ${countdown}` : next.title,
  };
}

/**
 * Pure non-scoring Daily Pre-Trade Filter builder. Reuses already-fetched market events,
 * completed-bar 24h range, and verified calendar schedule without mutating inputs or
 * making any upstream API calls.
 */
export function buildDeskContext(params: {
  symbol: AssetSymbol;
  biasScore: number;
  events: readonly MacroEvent[];
  marketMove?: MarketMove;
  calendar: readonly CalendarEvent[];
  calendarVerified: boolean;
  asOf: string;
}): DeskContext {
  const asOfMs = Date.parse(params.asOf);
  return {
    tape: {
      dxy: Number.isFinite(asOfMs)
        ? buildDxyLeg(params.events, params.symbol, params.biasScore, asOfMs)
        : { change: null, unit: '%', direction: 'unavailable', alignment: 'neutral' },
      yields: Number.isFinite(asOfMs)
        ? buildYieldsLeg(params.events, params.symbol, params.biasScore, asOfMs)
        : { change: null, unit: 'pp', direction: 'unavailable', alignment: 'neutral' },
    },
    room: buildRoomContext(params.marketMove, params.biasScore),
    eventRisk: Number.isFinite(asOfMs)
      ? buildEventRiskContext(params.symbol, params.calendar, params.calendarVerified, asOfMs)
      : { status: 'unverified', label: 'Calendar unverified' },
  };
}
