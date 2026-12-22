import type { SupabaseClient } from '@supabase/supabase-js';
import { entryAlignment, hasKnownEntryTime, type EntryBias } from './entry-bias';
import type { Direction, Trade } from './types';

/** Below the Data API's 1,000-row response cap. */
const CHUNK = 500;

interface ReadingRow {
  idx: number; captured_at: string; forecast_version: string; direction: Direction;
  bias_score: number; grade: 'A' | 'B' | 'none'; side: 'long' | 'short' | null; inputs_healthy: boolean;
}

function toEntryBias(trade: Trade, row: ReadingRow): EntryBias {
  const capturedAt = new Date(row.captured_at).toISOString();
  if (row.inputs_healthy !== true) return { status: 'unreliable', capturedAt };
  const reading = { score: row.bias_score, grade: row.grade, side: row.side };
  return { status: 'reading', capturedAt, version: row.forecast_version, direction: row.direction, ...reading,
    alignment: entryAlignment(trade.direction, reading) };
}

/**
 * Adds MacroFlow's reading at entry to each trade (supabase/trade-entry-bias.sql). The bias is
 * extra context: if the lookup fails, trades are returned unchanged rather than not at all.
 */
export async function attachEntryBias(sb: Pick<SupabaseClient, 'rpc'>, trades: Trade[]): Promise<Trade[]> {
  const known = trades.filter(hasKnownEntryTime);
  const chunks = Array.from({ length: Math.ceil(known.length / CHUNK) }, (_, index) => known.slice(index * CHUNK, (index + 1) * CHUNK));
  const readings = new Map<string, EntryBias>();
  try {
    await Promise.all(chunks.map(async chunk => {
      const { data, error } = await sb.rpc('macro_bias_at_entries', { p_symbols: chunk.map(trade => trade.symbol), p_times: chunk.map(trade => trade.timestamp) });
      if (error) throw new Error(error.message);
      for (const row of (data ?? []) as ReadingRow[]) {
        const trade = chunk[row.idx - 1]; // SQL ordinality starts at 1.
        if (trade) readings.set(trade.id, toEntryBias(trade, row));
      }
    }));
  } catch (error) {
    console.warn('[journal] bias at entry unavailable', error instanceof Error ? error.message : String(error));
    return trades;
  }
  const knownIds = new Set(known.map(trade => trade.id));
  return trades.map(trade => ({ ...trade,
    entryBias: readings.get(trade.id) ?? { status: knownIds.has(trade.id) ? 'missing' : 'unknown_entry' } }));
}
