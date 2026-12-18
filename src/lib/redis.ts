import { HistoryEntry } from './types';
import { MODEL_VERSION } from './macro-context';
import { getRedis } from './redis-client';

const createClient = getRedis;

const MAX_HISTORY = 7;

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function getHistory(symbol: string, modelVersion = MODEL_VERSION): Promise<HistoryEntry[]> {
  const redis = createClient();
  if (!redis) return [];
  try {
    const raw = await redis.get<HistoryEntry[]>(`macroflow:history:${modelVersion}:${symbol}`);
    return raw ?? [];
  } catch {
    return [];
  }
}

/** Today's entry tracks the latest read, so history always ends on the current score. */
export function upsertDailySnapshot(history: HistoryEntry[], entry: HistoryEntry, limit: number): HistoryEntry[] {
  const earlier = history.at(-1)?.date === entry.date ? history.slice(0, -1) : history;
  return [...earlier, entry].slice(-limit);
}

/**
 * Record today's score and return the resulting history, so a caller needs no second read.
 * Unchanged entries are not rewritten. Null when Redis is unavailable or the read failed.
 */
export async function recordDailySnapshot(symbol: string, direction: HistoryEntry['direction'], biasScore: number, modelVersion = MODEL_VERSION): Promise<HistoryEntry[] | null> {
  const redis = createClient();
  if (!redis) return null;

  const key = `macroflow:history:${modelVersion}:${symbol}`;

  let existing: HistoryEntry[];
  try {
    existing = (await redis.get<HistoryEntry[]>(key)) ?? [];
  } catch {
    return null;
  }
  const latest = existing.at(-1);
  const today = todayKey();
  if (latest?.date === today && latest.biasScore === biasScore && latest.direction === direction) return existing;
  const updated = upsertDailySnapshot(existing, { date: today, direction, biasScore }, MAX_HISTORY);
  try {
    await redis.set(key, updated);
  } catch {
    // non-critical: the history shown is still today's read
  }
  return updated;
}
