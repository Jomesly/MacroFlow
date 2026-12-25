import { directionLabel } from './market/symbols';
import { gradeBadge, type SignalGradeResult } from './signal-grade';
import type { Direction, Trade, TradeDirection } from './types';

/**
 * with / against        – MacroFlow had a graded (A or B) call
 * leaning_with/_against – no call, but a score of at least 30; always reported apart from calls
 * no_clear_bias         – anything weaker
 */
export type EntryAlignment = 'with' | 'against' | 'leaning_with' | 'leaning_against' | 'no_clear_bias';

/** What MacroFlow showed for the market when the trade was entered. Absent when it could not be looked up. */
export type EntryBias =
  | { status: 'reading'; capturedAt: string; version: string; direction: Direction; score: number;
      grade: SignalGradeResult['grade']; side: SignalGradeResult['side']; alignment: EntryAlignment }
  /** Inputs were degraded that hour, so the score is withheld rather than compared. */
  | { status: 'unreliable'; capturedAt: string }
  | { status: 'missing' }
  | { status: 'unknown_entry' };

/** Reporting threshold for past trades. Independent of the live signal rules, which must not move with it. */
const LEANING_MIN_SCORE = 30;

export function entryAlignment(trade: TradeDirection, reading: { grade: SignalGradeResult['grade']; side: SignalGradeResult['side']; score: number }): EntryAlignment {
  if (reading.grade !== 'none' && reading.side) return reading.side === trade ? 'with' : 'against';
  if (Math.abs(reading.score) < LEANING_MIN_SCORE) return 'no_clear_bias';
  return (reading.score > 0 ? 'long' : 'short') === trade ? 'leaning_with' : 'leaning_against';
}

/** False only when the stored time is clearly not the moment of entry. */
export function hasKnownEntryTime(trade: Trade): boolean {
  if (trade.importBatchId || trade.importInfo) {
    return trade.importInfo?.dateMeaning === 'entry' && trade.importInfo.datePrecision === 'time';
  }
  const closedAtEntry = trade.closedAt !== null && Date.parse(trade.closedAt) === Date.parse(trade.timestamp);
  // Without the opening deal, the EA sends the closing time and price as the entry.
  if (trade.brokerAccountId !== null) return !(closedAtEntry && trade.entryPrice === trade.exitPrice);
  // The log form stamps a finished trade's entry and close with the moment it was logged. A trade
  // logged live and closed later has a later close, or a revision from the update that closed it.
  return !closedAtEntry && !(trade.result !== null && trade.closedAt === null && (trade.revision ?? 1) === 1);
}

const VERDICTS: Record<EntryAlignment, string> = {
  with: 'With the bias', against: 'Against the bias',
  leaning_with: 'Leaning with the bias', leaning_against: 'Leaning against the bias', no_clear_bias: 'No clear bias',
};

export function describeEntryBias(bias: EntryBias, enteredAt: string): { verdict: string; detail: string } {
  if (bias.status === 'unreliable') return { verdict: 'No reliable reading', detail: 'MacroFlow’s data was incomplete at the time.' };
  if (bias.status === 'missing') return { verdict: 'No reading near entry', detail: 'Nothing was recorded in the 75 minutes before this trade.' };
  if (bias.status === 'unknown_entry') return { verdict: 'Entry time unknown', detail: 'The bias at entry can’t be checked for this trade.' };
  const score = `${bias.score > 0 ? '+' : bias.score < 0 ? '−' : ''}${Math.abs(bias.score)}`;
  const version = /-(v\d+)-/.exec(bias.version)?.[1] ?? bias.version;
  const minutes = Math.max(0, Math.floor((Date.parse(enteredAt) - Date.parse(bias.capturedAt)) / 60_000));
  const conviction = gradeBadge({ grade: bias.grade, side: bias.side, checks: [] });
  return { verdict: VERDICTS[bias.alignment],
    detail: `${directionLabel(bias.direction)} ${score} · ${conviction} · ${version} reading, ${minutes} min before entry` };
}
