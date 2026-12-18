import { getRedis } from '../redis-client';

export interface CacheEntry<T> {
  data: T;
  fetchedAt: number;
  freshUntil: number;
  staleUntil: number;
}

const memory = new Map<string, CacheEntry<unknown>>();
const pending = new Map<string, Promise<unknown>>();
const MAX_ENTRIES = 200;
const PREFIX = 'macroflow:cache:v2:';

/** The shared process client; one per credential set instead of one per operation. */
const createClient = getRedis;

function remember(key: string, entry: CacheEntry<unknown>) {
  memory.delete(key);
  memory.set(key, entry);
  while (memory.size > MAX_ENTRIES) memory.delete(memory.keys().next().value!);
}

function isEntry(value: unknown): value is CacheEntry<unknown> {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<CacheEntry<unknown>>;
  return 'data' in entry && Number.isFinite(entry.fetchedAt)
    && Number.isFinite(entry.freshUntil) && Number.isFinite(entry.staleUntil)
    && entry.fetchedAt! <= entry.freshUntil! && entry.freshUntil! <= entry.staleUntil!;
}

/** Read last-known data without extending its original freshness or retention. */
export async function getCacheEntry<T>(key: string): Promise<CacheEntry<T> | null> {
  let entry: unknown = memory.get(key);
  if (!isEntry(entry) || Date.now() >= entry.freshUntil) {
    const redis = createClient();
    if (redis) {
      try {
        const shared = await redis.get<unknown>(`${PREFIX}${key}`);
        if (isEntry(shared)) entry = shared;
      } catch { /* Retain the bounded local copy when Redis is unavailable. */ }
    }
  }
  if (!isEntry(entry) || Date.now() >= entry.staleUntil) {
    memory.delete(key);
    return null;
  }
  remember(key, entry);
  return entry as CacheEntry<T>;
}

export async function getCached<T>(key: string): Promise<T | null> {
  const entry = await getCacheEntry<T>(key);
  return entry && Date.now() < entry.freshUntil ? entry.data : null;
}

/** maxAgeMs includes the fresh window; Redis physically expires retained data. */
export async function setCache<T>(key: string, data: T, ttlMs: number, maxAgeMs = ttlMs): Promise<CacheEntry<T> | null> {
  if (ttlMs <= 0 || maxAgeMs < ttlMs) return null;
  const now = Date.now();
  const entry: CacheEntry<T> = { data, fetchedAt: now, freshUntil: now + ttlMs, staleUntil: now + maxAgeMs };
  remember(key, entry);
  const redis = createClient();
  if (redis) {
    try { await redis.set(`${PREFIX}${key}`, entry, { px: maxAgeMs }); }
    catch { /* Process-local caching still bounds provider traffic. */ }
  }
  return entry;
}

/** Concurrent callers in this process share one refresh, including failures. */
export async function coalesce<T>(key: string, load: () => Promise<T>): Promise<T> {
  const existing = pending.get(key);
  if (existing) return existing as Promise<T>;
  const task = Promise.resolve().then(load);
  pending.set(key, task);
  try { return await task; }
  finally { if (pending.get(key) === task) pending.delete(key); }
}

/** A short shared lease limits refresh fan-out across server instances. */
export { acquireRefreshLease } from './refresh-lease';
