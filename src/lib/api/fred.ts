import { buildMacroInputs, completedVintageDate, type FredSnapshot } from '../macro-context';
import { fetchFredSnapshot } from './fred-client';
import { coalesce, getCacheEntry, setCache } from './cache';
import { acquireRefreshLease } from './refresh-lease';

/** A complete snapshot of the same vintage stays usable while another instance refreshes it. */
const RETAIN_MS = 24 * 3_600_000;

async function loadSnapshot(key: string, vintageDate: string, apiKey: string): Promise<FredSnapshot> {
  const entry = await getCacheEntry<FredSnapshot>(key);
  if (entry && Date.now() < entry.freshUntil) return entry.data;
  // The key is per vintage date, so a retained copy is the same data, only older in cache.
  const retained = entry && !entry.data.failedSeries.length ? entry.data : null;
  const release = retained ? await acquireRefreshLease(key) : async () => {};
  if (!release) return retained!;
  try {
    const snapshot = await fetchFredSnapshot(vintageDate, apiKey);
    if (snapshot.failedSeries.length && retained) return retained;
    await setCache(key, snapshot, snapshot.failedSeries.length ? 60_000 : 6 * 3_600_000, snapshot.failedSeries.length ? 60_000 : RETAIN_MS);
    return snapshot;
  } catch (error) {
    if (retained) return retained;
    throw error;
  } finally { await release(); }
}

export async function fetchFredInputs(asOf = new Date().toISOString()) {
  const apiKey = process.env.FRED_API_KEY;
  if (!apiKey) return { ...buildMacroInputs(null, asOf), failed: true };
  const vintageDate = completedVintageDate(asOf);
  const key = `fred_snapshot_v3:${vintageDate}`;
  // Concurrent callers in one process share a refresh; the lease covers other instances.
  const snapshot = await coalesce(key, () => loadSnapshot(key, vintageDate, apiKey));
  return { ...buildMacroInputs(snapshot, asOf), failed: snapshot.failedSeries.length > 0 };
}

export async function fetchFredEvents() {
  return (await fetchFredInputs()).events;
}

/** Daily DGS2 minus daily DFF on a matched observation date. */
export async function fetchRateSpread(): Promise<number | null> {
  return (await fetchFredInputs()).context.rateSpread;
}
