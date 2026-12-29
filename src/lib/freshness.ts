/** News loses half its weight every six hours; see docs/news-forecast.md. */
export const NEWS_HALF_LIFE_HOURS = 6;
/** Older headlines have mostly been priced in for a four-hour forecast and are dropped. */
export const MAX_HEADLINE_AGE_HOURS = 12;
/** A read without a headline this recent is flagged as leaning on older news. */
export const FRESH_NEWS_HOURS = 6;

/**
 * A headline's scoring weight: direct reporting on the asset starts at full weight,
 * other channels at 80%, and both halve every six hours until the 12-hour cut-off.
 */
export function headlineWeight(ageHours: number, direct: boolean): number {
  if (!(ageHours >= 0 && ageHours < MAX_HEADLINE_AGE_HOURS)) return 0;
  return (direct ? 1 : 0.8) * 0.5 ** (ageHours / NEWS_HALF_LIFE_HOURS);
}

/** Hours between `timestamp` and `now`; NaN when either is not a valid time. */
export function ageHours(timestamp: string, now: string): number {
  return (Date.parse(now) - Date.parse(timestamp)) / 3_600_000;
}

/** "45 min ago", "3 h ago": how old an input is, in words a trader scans quickly. */
export function ageLabel(timestamp: string | undefined, now: string): string {
  const hours = timestamp ? ageHours(timestamp, now) : NaN;
  if (!Number.isFinite(hours)) return 'time unknown';
  const minutes = hours * 60;
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${Math.floor(minutes)} min ago`;
  if (hours < 48) return `${Math.floor(hours)} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

/** Share of a headline's original weight that is left after `ageHours`, as a whole percent. */
export function weightLeftPercent(ageHours: number): number {
  return Math.round(100 * 0.5 ** (Math.max(0, ageHours) / NEWS_HALF_LIFE_HOURS));
}

// ── v8: category-aware decay ────────────────────────────────────────

/** How fast a kind of evidence is priced in, and when it stops counting at all. */
export interface DecayProfile { halfLifeHours: number; maxAgeHours: number }

/** Risk mood, price narratives, and dollar/yield chatter are priced within hours. */
export const FAST_DECAY: Readonly<DecayProfile> = Object.freeze({ halfLifeHours: 3, maxAgeHours: 12 });
/** v10 calibrated half-life for fast categories: avoids crushing 2-3h catalysts before the 4h window ends. */
export const FAST_DECAY_V10_HALF_LIFE_HOURS = 4.5;
/** Economic data headlines move the next few sessions. */
export const DATA_DECAY: Readonly<DecayProfile> = Object.freeze({ halfLifeHours: 5, maxAgeHours: 12 });
/** A verified release surprise keeps a five-hour half-life for a full day. */
export const SURPRISE_DECAY: Readonly<DecayProfile> = Object.freeze({ halfLifeHours: 5, maxAgeHours: 24 });
/** Policy shifts, geopolitics, and regulation reprice slowly. */
export const POLICY_DECAY: Readonly<DecayProfile> = Object.freeze({ halfLifeHours: 12, maxAgeHours: 24 });

const DATA_CATEGORIES = new Set(['inflation', 'employment', 'gdp', 'pmi', 'retail_sales', 'earnings']);
const SLOW_CATEGORIES = new Set(['fed_tone', 'boe_tone', 'ecb_tone', 'boj_tone', 'snb_tone', 'rba_tone', 'boc_tone', 'rbnz_tone',
  'geopolitical', 'crypto_regulation']);

/** The v8+ decay profile for one piece of evidence. Trends and market observations do not decay here. */
export function decayProfile(category: string, evidenceType?: string, fastHalfLifeHours?: number): Readonly<DecayProfile> {
  if (evidenceType === 'surprise') return SURPRISE_DECAY;
  if (SLOW_CATEGORIES.has(category)) return POLICY_DECAY;
  if (DATA_CATEGORIES.has(category)) return DATA_DECAY;
  if (typeof fastHalfLifeHours === 'number' && Number.isFinite(fastHalfLifeHours) && fastHalfLifeHours > 0) {
    return { halfLifeHours: fastHalfLifeHours, maxAgeHours: FAST_DECAY.maxAgeHours };
  }
  return FAST_DECAY;
}

/** v8+ weight left after `ageHours`: full at publication, halving per the category's half-life, zero past its cut-off. */
export function categoryDecayWeight(ageHours: number, category: string, evidenceType?: string, fastHalfLifeHours?: number): number {
  const { halfLifeHours, maxAgeHours } = decayProfile(category, evidenceType, fastHalfLifeHours);
  if (!(ageHours >= 0 && ageHours < maxAgeHours)) return 0;
  return 0.5 ** (ageHours / halfLifeHours);
}

// ── v8: standardized surprise magnitude ─────────────────────────────

/** Below half a standard deviation a release is in line: it carries no direction. */
export const SURPRISE_NOISE_Z = 0.5;
/** From one and a half standard deviations a release is a shock and counts half again. */
export const SURPRISE_SHOCK_Z = 1.5;

/**
 * Weight for a release surprise of `z` standard deviations. Unknown magnitude (no frozen
 * standard deviation for the indicator) keeps the standard weight.
 */
export function surpriseWeight(z: number | null | undefined): number {
  if (z === null || z === undefined || !Number.isFinite(z)) return 1;
  const size = Math.abs(z);
  return size < SURPRISE_NOISE_Z ? 0 : size < SURPRISE_SHOCK_Z ? 1 : 1.5;
}
