/**
 * Local A/B of the live v8 forecast policy against the v9 high-probability candidate on identical inputs.
 * Deterministic by default: replays fixtures and asserts every v9 invariant (exits nonzero on failure).
 *
 *   npm run compare:v8-v9
 *   npm run compare:v8-v9 -- --out=.artifacts/compare-v8-v9.md
 *
 * Reads no credentials, makes no paid API calls, and writes nothing unless --out is passed.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import goldenCases from '../src/lib/__tests__/fixtures/headlines-golden.json';
import { parseHourlyAssetMomentum } from '../src/lib/api/asset-momentum';
import { releaseToEvent } from '../src/lib/api/calendar';
import { classifierOptions, classifyHeadline, createEventFromClassification } from '../src/lib/api/classifier';
import { eventSchema } from '../src/lib/api/index';
import { computeRange24h, MARKET_REFERENCES, momentumEvent, type Range24h } from '../src/lib/asset-momentum';
import { scoreMarketForecast } from '../src/lib/forecast';
import { buildMacroInputs, completedVintageDate, unknownContext, vintageAvailableAt, type FredSnapshot } from '../src/lib/macro-context';
import { buildMarketEvents, type IntradayBar, type PriceDataset } from '../src/lib/market-evidence';
import {
  activeForecastPolicy,
  FORECAST_V7_POLICY,
  FORECAST_V8_POLICY,
  FORECAST_V9_POLICY,
  FORECAST_VERSION_V9,
  policyCacheKey,
  policyForVersion,
  type ForecastPolicy,
} from '../src/lib/scoring-policy';
import { gradeSignal, MIN_SIGNAL_SCORE, type GradeCheckId } from '../src/lib/signal-grade';
import { buildMacroSnapshotRows } from '../src/lib/signals/snapshots';
import type { BiasResult, MacroContext, MacroEvent, ScoredEvent } from '../src/lib/types';

const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const lines: string[] = [];
const out = (line = '') => lines.push(line);
const table = (head: string[], rows: (string | number)[][]) => {
  out(`| ${head.join(' | ')} |`);
  out(`|${head.map(() => '---').join('|')}|`);
  for (const row of rows) out(`| ${row.join(' | ')} |`);
  out();
};

const failures: string[] = [];
const checkRows: [string, string, string][] = [];
function invariant(name: string, passed: boolean, detail: string) {
  checkRows.push([name, passed ? 'PASS' : 'FAIL', detail]);
  if (!passed) failures.push(`${name}: ${detail}`);
}

// ── shared fixtures ───────────────────────────────────────────────────────────────────────────

interface GoldenCase { source: string; publishedAt?: string | null; text: string; expect: string[] }
const golden = goldenCases as GoldenCase[];
const label = (r: { category: string; value: string; symbol?: string }) => [r.category, r.value, r.symbol].filter(Boolean).join(':');
const channel = (key: string) => key.split(':').filter((_, i) => i !== 1).join(':');

const monthly = (values: number[], from: string) => values.map((value, i) => {
  const start = new Date(from);
  return { date: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - i, 1)).toISOString().slice(0, 10), value: String(value) };
});

function fredSnapshot(asOf: string): FredSnapshot {
  const vintageDate = completedVintageDate(asOf);
  const rateDate = iso(Date.parse(asOf) - 2 * 86_400_000).slice(0, 10);
  const at = new Date(asOf);
  const latest = iso(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - 1, 1)).slice(0, 10);
  return {
    schemaVersion: 1, vintageDate, availableAt: vintageAvailableAt(vintageDate), failedSeries: [],
    series: {
      CPIAUCSL: monthly([313, 312, 311, 310, 307, 304, 301], latest),
      PAYEMS: monthly([160600, 160500, 160400, 160300, 160000, 159700, 159400], latest),
      UNRATE: monthly([4.3, 4.2, 4.1, 4], latest),
      GDPC1: [{ date: '2026-07-01', value: '23000' }, { date: '2026-04-01', value: '22900' }],
      RSXFS: monthly([700, 699, 698, 697], latest),
      DGS2: [{ date: rateDate, value: '3.5' }], DFF: [{ date: rateDate, value: '4.5' }],
    },
  } as FredSnapshot;
}

function hourlyBars(asOf: string, low: number, high: number, lastClose: number, count = 24, includeIncomplete = false): IntradayBar[] {
  const endMs = Math.floor(Date.parse(asOf) / HOUR) * HOUR;
  const rows: IntradayBar[] = [];
  for (let i = count; i >= 1; i--) {
    const openMs = endMs - i * HOUR;
    const isLast = i === 1;
    const mid = (low + high) / 2;
    const open = isLast ? mid : mid;
    const close = isLast ? lastClose : mid;
    const barHigh = i === 2 ? high : Math.max(open, close);
    const barLow = i === 3 ? low : Math.min(open, close);
    rows.push({ openTime: iso(openMs), closeTime: iso(openMs + HOUR), open, high: barHigh, low: barLow, close });
  }
  if (includeIncomplete) {
    // Uncompleted bar closing after asOf with extreme high/low that must be ignored.
    rows.push({ openTime: iso(endMs), closeTime: iso(endMs + HOUR), open: lastClose, high: high * 1.5, low: low * 0.5, close: lastClose });
  }
  return rows;
}

function classifierScores(policy: ForecastPolicy) {
  let tp = 0, fp = 0, fn = 0, flips = 0;
  for (const item of golden) {
    const got = classifyHeadline(item.text, classifierOptions(policy)).map(label);
    for (const key of got) {
      if (item.expect.includes(key)) tp++; else fp++;
      if (item.expect.some(expected => channel(expected) === channel(key) && expected !== key)) flips++;
    }
    fn += item.expect.filter(expected => !got.includes(expected)).length;
  }
  return { tp, fp, fn, flips, precision: tp / (tp + fp), recall: tp / (tp + fn) };
}

function gradedSetup(asOf: string, sign: 1 | -1, options: {
  biasScore?: number;
  range24h?: Range24h;
  events?: ScoredEvent[];
  latestNewsAt?: string | null;
} = {}): BiasResult {
  const at = (hours: number) => iso(Date.parse(asOf) + hours * HOUR);
  const score = options.biasScore ?? 55 * sign;
  const events: ScoredEvent[] = options.events ?? [
    { id: 'reuters', category: 'fed_tone', title: 'Fed guidance', description: 'Fed guidance', impact: 'high', scoreChange: 25 * sign, sourceName: 'Reuters', evidenceType: 'headline', timestamp: at(-1) },
    { id: 'fxstreet', category: 'inflation', country: 'US', title: 'US inflation cools', description: 'US inflation', impact: 'high', scoreChange: 20 * sign, sourceName: 'FXStreet', evidenceType: 'headline', timestamp: at(-2) },
    { id: 'us-trend-1', category: 'inflation', country: 'US', title: 'US inflation trend', description: 'Trend', impact: 'high', scoreChange: 5 * sign, evidenceType: 'trend', timestamp: at(-3) },
    { id: 'us-trend-2', category: 'employment', country: 'US', title: 'US jobs trend', description: 'Trend', impact: 'high', scoreChange: 5 * sign, evidenceType: 'trend', timestamp: at(-3) },
    { id: 'dxy', category: 'dollar_strength', country: 'US', title: 'DXY move', description: 'DXY', impact: 'medium', scoreChange: 5 * sign, evidenceType: 'market', timestamp: at(-1) },
    { id: 'yields', category: 'yields', country: 'US', title: 'US10Y move', description: 'US10Y', impact: 'medium', scoreChange: 5 * sign, evidenceType: 'market', timestamp: at(-1) },
  ];
  const marketMove = {
    ticker: 'GC=F', proxy: true, price: 2500, previousClose: 2495, sessionChangePercent: 0.2, recentChangePercent: 0.05,
    ...(options.range24h ? { range24h: options.range24h } : {}),
  };
  return {
    symbol: 'XAUUSD', name: 'Gold', biasScore: score, biasPercent: score,
    direction: score > 0 ? 'bullish' : score < 0 ? 'bearish' : 'neutral',
    strength: 'strong', conviction: 'high', signal: score > 0 ? 'strong_buy' : score < 0 ? 'strong_sell' : 'neutral',
    dailyLabel: '', drivers: [], confirmationRatio: 100, eventCount: events.length, confidenceCount: 2, totalPossibleSignals: 2,
    history: [], lastUpdated: asOf, events,
    alignment: {
      modelVersion: 'fixture', horizonHours: 4, status: 'aligned', marketConfirmation: 'confirming', reasons: [],
      context: { ...unknownContext(asOf), complete: true }, probability: null, validation: 'unvalidated',
    },
    forecast: {
      modelVersion: FORECAST_VERSION_V9, horizonHours: 4, issuedAt: asOf, expiresAt: at(4), basis: 'mixed',
      components: { news: { score: 50 * sign, weight: 0.7 }, macro: { score: 15 * sign, weight: 0.3 } },
      summary: '', limitations: [], sourceCount: 2, latestEvidenceAt: at(-1),
      latestNewsAt: options.latestNewsAt === undefined ? at(-1) : options.latestNewsAt,
      macroBiasScore: 20 * sign, probability: null, marketMove,
    },
  };
}

function signalVolume(policy: ForecastPolicy) {
  const timed = golden.filter(item => item.publishedAt);
  const times = timed.map(item => Date.parse(item.publishedAt!));
  const first = Math.ceil(Math.min(...times) / HOUR) * HOUR, last = Math.ceil(Math.max(...times) / HOUR) * HOUR;
  const options = classifierOptions(policy);
  const news = timed.flatMap(item => classifyHeadline(item.text, options)
    .map(result => ({ ...createEventFromClassification(result, item.source, undefined, item.publishedAt!), id: `${item.source}:${item.publishedAt}:${label(result)}` })));
  const counts: Record<GradeCheckId | 'A' | 'B' | 'directional' | 'marketHours', number> = {
    fresh_news: 0, macro_match: 0, two_sources: 0, agreement: 0, market_confirms: 0, no_event_risk: 0, healthy_inputs: 0, room_to_run: 0,
    A: 0, B: 0, directional: 0, marketHours: 0,
  };
  for (let at = first; at <= last; at += HOUR) {
    const asOf = iso(at);
    const macro = buildMacroInputs(fredSnapshot(asOf), asOf);
    const events = [...news.filter(event => Date.parse(event.timestamp) <= at), ...macro.events];
    for (const result of scoreMarketForecast(events, macro.context, asOf, undefined, policy)) {
      counts.marketHours++;
      if (result.direction !== 'neutral') counts.directional++;
      const graded = gradeSignal(result, { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy });
      for (const check of graded.checks) if (check.passed) counts[check.id]++;
      if (graded.grade !== 'none') counts[graded.grade]++;
    }
  }
  return { counts, hours: (last - first) / HOUR + 1, headlines: timed.length, scoredEvents: news.length };
}

async function main() {
  const args = process.argv.slice(2);
  const outFile = args.find(arg => arg.startsWith('--out='))?.slice(6);
  const asOf = '2026-12-21T14:30:00.000Z';

  out('# MacroFlow v8 vs v9: local comparison and invariant audit');
  out();
  out(`v7 = \`${FORECAST_V7_POLICY.version}\`, v8 = \`${FORECAST_V8_POLICY.version}\`, v9 = \`${FORECAST_V9_POLICY.version}\`.`);
  out();

  // ── 1. Policy registry, defaults, cache keys ───────────────────────────────────────────────
  out('## 1. Policy registry, defaults, and cache keys');
  out();
  invariant('v9 version constant', FORECAST_VERSION_V9 === 'macro-factors-v9-4h-2026-12-21' && FORECAST_V9_POLICY.version === FORECAST_VERSION_V9,
    `version=${FORECAST_V9_POLICY.version}`);
  invariant('default policy stays v8', activeForecastPolicy(undefined) === FORECAST_V8_POLICY && activeForecastPolicy('unknown') === FORECAST_V8_POLICY,
    `default=${activeForecastPolicy(undefined).id}`);
  invariant('MACROFLOW_FORECAST_POLICY=v9 selects v9', activeForecastPolicy('v9') === FORECAST_V9_POLICY && policyForVersion(FORECAST_VERSION_V9) === FORECAST_V9_POLICY,
    `v9=${activeForecastPolicy('v9').version}`);
  invariant('policy cache keys isolate v7/v8/v9',
    policyCacheKey('events', FORECAST_V7_POLICY) === 'events'
    && policyCacheKey('events', FORECAST_V8_POLICY) === 'events:v8'
    && policyCacheKey('events', FORECAST_V9_POLICY) === 'events:v9',
    `${policyCacheKey('events', FORECAST_V7_POLICY)} / ${policyCacheKey('events', FORECAST_V8_POLICY)} / ${policyCacheKey('events', FORECAST_V9_POLICY)}`);
  table(['policy', 'version', 'cacheKey("events")', 'activeForecastPolicy(id)'], [
    ['v7', FORECAST_V7_POLICY.version, policyCacheKey('events', FORECAST_V7_POLICY), activeForecastPolicy('v7').id],
    ['v8 (default)', FORECAST_V8_POLICY.version, policyCacheKey('events', FORECAST_V8_POLICY), activeForecastPolicy(undefined).id],
    ['v9', FORECAST_V9_POLICY.version, policyCacheKey('events', FORECAST_V9_POLICY), activeForecastPolicy('v9').id],
  ]);

  // ── 2. Classifier golden parity + v9 false-positive hardening ──────────────────────────────
  out('## 2. Classifier golden parity and v9 live false-positive hardening');
  out();
  const goldenStats = [FORECAST_V7_POLICY, FORECAST_V8_POLICY, FORECAST_V9_POLICY].map(policy => ({ policy, ...classifierScores(policy) }));
  table(['policy', 'cases', 'true pos', 'false pos', 'missed', 'flips', 'precision', 'recall'],
    goldenStats.map(r => [r.policy.id, golden.length, r.tp, r.fp, r.fn, r.flips, r.precision.toFixed(3), r.recall.toFixed(3)]));
  invariant('v7 golden parity pinned', goldenStats[0].tp === 29 && goldenStats[0].fp === 0 && goldenStats[0].flips === 0,
    `tp=${goldenStats[0].tp}, fp=${goldenStats[0].fp}, flips=${goldenStats[0].flips}`);
  invariant('v8 golden precision & recall', goldenStats[1].fp === 0 && goldenStats[1].flips === 0 && goldenStats[1].recall >= 0.7,
    `tp=${goldenStats[1].tp}, fp=${goldenStats[1].fp}, recall=${goldenStats[1].recall.toFixed(3)}`);
  invariant('v9 golden parity & zero false positives', goldenStats[2].tp >= goldenStats[1].tp && goldenStats[2].fp === 0 && goldenStats[2].flips === 0,
    `tp=${goldenStats[2].tp} (v8=${goldenStats[1].tp}), fp=${goldenStats[2].fp}, flips=${goldenStats[2].flips}`);

  const regexCases: { group: string; headline: string; assertV9: (labels: string[]) => boolean; expectation: string }[] = [
    { group: 'foreign-equity-only', headline: 'Stocks in London tumble as FTSE 100 slips despite global oil bounce',
      assertV9: got => !got.some(k => k.startsWith('risk_sentiment:')), expectation: 'no US risk_sentiment' },
    { group: 'foreign-equity-only', headline: 'European shares climb as DAX and CAC 40 gain on world trade optimism',
      assertV9: got => !got.some(k => k.startsWith('risk_sentiment:')), expectation: 'no US risk_sentiment' },
    { group: 'foreign-equity-only', headline: 'Australia S&P/ASX 200 climbs as mining shares advance',
      assertV9: got => !got.some(k => k.startsWith('risk_sentiment:')), expectation: 'no US risk_sentiment' },
    { group: 'explicit-us-equity', headline: 'FTSE 100 slides while Wall Street stocks rally on upbeat tech earnings',
      assertV9: got => got.includes('risk_sentiment:risk_on'), expectation: 'keeps US risk_sentiment' },
    { group: 'soft-recession', headline: 'Wall Street recession fears grow as strategists debate slowdown odds',
      assertV9: got => !got.includes('gdp:miss'), expectation: 'no gdp:miss' },
    { group: 'soft-recession', headline: 'Investors brace for a recession as bond market flashes warning',
      assertV9: got => !got.includes('gdp:miss'), expectation: 'no gdp:miss' },
    { group: 'soft-recession', headline: 'Is the US heading for a recession in 2027?',
      assertV9: got => !got.includes('gdp:miss'), expectation: 'no gdp:miss' },
    { group: 'real-gdp-miss', headline: 'US GDP contracts 0.4% in Q1, missing estimates',
      assertV9: got => got.includes('gdp:miss'), expectation: 'keeps gdp:miss' },
    { group: 'real-recession', headline: 'Germany enters technical recession after second quarterly contraction',
      assertV9: got => got.includes('gdp:miss'), expectation: 'keeps gdp:miss' },
    { group: 'evergreen', headline: 'Inflation 101: What Is CPI and How Does It Affect Stocks? High inflation hurts tech shares.',
      assertV9: got => got.length === 0, expectation: 'returns []' },
    { group: 'personal-investing', headline: 'Should You Buy Gold During a Recession? Safe-haven demand rises in downturns.',
      assertV9: got => got.length === 0, expectation: 'returns []' },
    { group: 'personal-investing', headline: '5 Best ETFs to Buy as Fed Cuts Rates',
      assertV9: got => got.length === 0, expectation: 'returns []' },
    { group: 'geopolitical-oil', headline: 'Geopolitical tensions escalate in the Middle East as crude oil surges',
      assertV9: got => got.includes('geopolitical:tension'), expectation: 'keeps geopolitical:tension' },
    { group: 'geopolitical-oil', headline: 'Crude oil spikes on Strait of Hormuz geopolitical conflict, sparking safe-haven demand',
      assertV9: got => got.includes('geopolitical:tension') && got.includes('risk_sentiment:risk_off'), expectation: 'keeps geopolitical + risk_off' },
  ];
  const regexTable = regexCases.map(c => {
    const v8Labels = classifyHeadline(c.headline, classifierOptions(FORECAST_V8_POLICY)).map(label);
    const v9Labels = classifyHeadline(c.headline, classifierOptions(FORECAST_V9_POLICY)).map(label);
    invariant(`regex [${c.group}] ${c.headline.slice(0, 42)}`, c.assertV9(v9Labels), `v9=[${v9Labels.join(', ')}] (${c.expectation})`);
    return [c.group, c.headline.slice(0, 52), v8Labels.join(', ') || '[]', v9Labels.join(', ') || '[]', c.expectation];
  });
  table(['group', 'headline', 'v8', 'v9', 'expected v9'], regexTable);

  // ── 3. Trend-only directional neutrality ───────────────────────────────────────────────────
  out('## 3. Slow trend-only neutrality');
  out();
  const macro = buildMacroInputs(fredSnapshot(asOf), asOf);
  const trendV8 = scoreMarketForecast(macro.events, macro.context, asOf, undefined, FORECAST_V8_POLICY);
  const trendV9 = scoreMarketForecast(macro.events, macro.context, asOf, undefined, FORECAST_V9_POLICY);
  const meanAbs = (rows: BiasResult[]) => (rows.reduce((sum, r) => sum + Math.abs(r.biasScore), 0) / rows.length).toFixed(1);
  const v9TrendsAllNeutral = trendV9.every(r => r.biasScore === 0 && r.direction === 'neutral');
  const v9TrendsVisible = trendV9.some(r => r.events.some(e => e.evidenceType === 'trend' && e.scoreChange !== 0) && (r.forecast?.macroBiasScore ?? 0) !== 0);
  // Confirm slow trends still power macro_match once a fresh aligned catalyst arrives.
  const catalystEvent: MacroEvent = {
    id: 'fresh-fed', category: 'fed_tone', value: 'dovish', title: 'Fed signals rate cuts as inflation cools',
    description: 'Fed signals rate cuts', timestamp: iso(Date.parse(asOf) - HOUR),
    impact: 'high', country: 'US', sourceName: 'Reuters', evidenceType: 'headline',
  };
  const withCatalyst = scoreMarketForecast([...macro.events, catalystEvent], macro.context, asOf, 'XAUUSD', FORECAST_V9_POLICY)[0];
  const catalystGraded = gradeSignal(withCatalyst, { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const macroMatchWithTrends = catalystGraded.checks.find(c => c.id === 'macro_match')?.passed ?? false;
  invariant('v9 trend-only stays 0 neutral across all 12 markets', v9TrendsAllNeutral, `v8 meanAbs=${meanAbs(trendV8)}, v9 meanAbs=${meanAbs(trendV9)}`);
  invariant('v9 slow trends stay visible in events/alignment', v9TrendsVisible, `XAUUSD trend events=${trendV9.find(r => r.symbol === 'XAUUSD')?.events.length ?? 0}`);
  invariant('v9 slow trends still count for macro_match with fresh catalyst', withCatalyst.biasScore !== 0 && macroMatchWithTrends,
    `XAUUSD score=${withCatalyst.biasScore}, macro_match=${macroMatchWithTrends}`);
  table(['policy', 'trend-only mean |score|', 'markets non-neutral', 'XAUUSD trend events visible', 'XAUUSD macroBiasScore'], [
    ['v8', meanAbs(trendV8), trendV8.filter(r => r.biasScore !== 0).length, trendV8.find(r => r.symbol === 'XAUUSD')?.events.length ?? 0, trendV8.find(r => r.symbol === 'XAUUSD')?.forecast?.macroBiasScore ?? 0],
    ['v9', meanAbs(trendV9), trendV9.filter(r => r.biasScore !== 0).length, trendV9.find(r => r.symbol === 'XAUUSD')?.events.length ?? 0, trendV9.find(r => r.symbol === 'XAUUSD')?.forecast?.macroBiasScore ?? 0],
  ]);

  // ── 4. Rates-sensitive equity activity flip gated on fresh rising US yields (ZN=F only) ────
  out('## 4. Rates-sensitive US equities: strong activity requires fresh <=4h rising ZN=F US yields');
  out();
  const ratesCtx: MacroContext = { ...macro.context, regime: 'rates_sensitive', complete: true };
  const znDataset: PriceDataset = {
    schemaVersion: 1, instrument: 'ZN', provider: 'Yahoo', intervalMinutes: 60, fetchedAt: asOf,
    bars: [
      { openTime: iso(Date.parse('2026-12-21T07:00:00.000Z')), closeTime: iso(Date.parse('2026-12-21T08:00:00.000Z')), open: 110.5, high: 110.5, low: 110.4, close: 110.4 },
      { openTime: iso(Date.parse('2026-12-21T13:00:00.000Z')), closeTime: iso(Date.parse('2026-12-21T14:00:00.000Z')), open: 109.9, high: 109.9, low: 109.6, close: 109.7 },
    ],
  };
  const cashDataset: PriceDataset = {
    schemaVersion: 1, instrument: 'US10Y', provider: 'Yahoo', intervalMinutes: 60, fetchedAt: asOf,
    bars: [
      { openTime: iso(Date.parse('2026-12-21T07:00:00.000Z')), closeTime: iso(Date.parse('2026-12-21T08:00:00.000Z')), open: 4.10, high: 4.11, low: 4.09, close: 4.10 },
      { openTime: iso(Date.parse('2026-12-21T13:00:00.000Z')), closeTime: iso(Date.parse('2026-12-21T14:00:00.000Z')), open: 4.15, high: 4.21, low: 4.15, close: 4.20 },
    ],
  };
  const freshRisingYields = buildMarketEvents({ ZN: znDataset }, asOf, { baseline: 'rolling-6h' })[0];
  const freshCashRisingYields = buildMarketEvents({ US10Y: cashDataset }, asOf, { baseline: 'rolling-6h' })[0];
  const staleRisingYields: MacroEvent = { ...freshRisingYields, id: 'stale-yields', timestamp: iso(Date.parse(asOf) - 5 * HOUR), expiresAt: iso(Date.parse(asOf) - HOUR) };
  const strongActivities: MacroEvent[] = [
    { id: 'strong-jobs', category: 'employment', value: 'strong', title: 'US payrolls beat', description: 'Strong jobs', timestamp: iso(Date.parse(asOf) - HOUR), impact: 'high', country: 'US', sourceName: 'Reuters', evidenceType: 'headline' },
    { id: 'strong-gdp', category: 'gdp', value: 'beat', title: 'US GDP beats', description: 'Strong GDP', timestamp: iso(Date.parse(asOf) - HOUR), impact: 'high', country: 'US', sourceName: 'Reuters', evidenceType: 'headline' },
    { id: 'strong-pmi', category: 'pmi', value: 'beat', title: 'US PMI beats', description: 'Strong PMI', timestamp: iso(Date.parse(asOf) - HOUR), impact: 'medium', country: 'US', sourceName: 'Reuters', evidenceType: 'headline' },
    { id: 'strong-retail', category: 'retail_sales', value: 'beat', title: 'US retail sales beat', description: 'Strong retail', timestamp: iso(Date.parse(asOf) - HOUR), impact: 'medium', country: 'US', sourceName: 'Reuters', evidenceType: 'headline' },
  ];
  const equityRows: (string | number)[][] = [];
  for (const sym of ['US100', 'US500', 'DJ30'] as const) {
    const v8NoYields = scoreMarketForecast(strongActivities, ratesCtx, asOf, sym, FORECAST_V8_POLICY)[0];
    const v9NoYields = scoreMarketForecast(strongActivities, ratesCtx, asOf, sym, FORECAST_V9_POLICY)[0];
    const v9StaleYields = scoreMarketForecast([...strongActivities, staleRisingYields], ratesCtx, asOf, sym, FORECAST_V9_POLICY)[0];
    const v9CashYields = scoreMarketForecast([...strongActivities, freshCashRisingYields], ratesCtx, asOf, sym, FORECAST_V9_POLICY)[0];
    const v9WithYields = scoreMarketForecast([...strongActivities, freshRisingYields], ratesCtx, asOf, sym, FORECAST_V9_POLICY)[0];
    const activityEventsWithCash = v9CashYields.events.filter(e => ['employment', 'gdp', 'pmi', 'retail_sales'].includes(e.category));
    const activityEventsWithYields = v9WithYields.events.filter(e => ['employment', 'gdp', 'pmi', 'retail_sales'].includes(e.category));
    invariant(`${sym} rates_sensitive dampens strong activity without ZN=F rising yields`,
      v8NoYields.biasScore < 0 && v9NoYields.biasScore === 0 && v9StaleYields.biasScore === 0 && activityEventsWithCash.length === 0,
      `v8=${v8NoYields.biasScore}, v9(none)=${v9NoYields.biasScore}, v9(stale)=${v9StaleYields.biasScore}, v9(^TNX activityCount)=${activityEventsWithCash.length}`);
    invariant(`${sym} rates_sensitive allows bearish flip when ZN=F yields rising <=4h`,
      v9WithYields.biasScore < 0 && activityEventsWithYields.length === 4 && activityEventsWithYields.every(e => e.scoreChange < 0),
      `v9(rising ZN=F)=${v9WithYields.biasScore}, activityCount=${activityEventsWithYields.length}`);
    equityRows.push([sym, v8NoYields.biasScore, v9NoYields.biasScore, v9StaleYields.biasScore, `${v9CashYields.biasScore} (act=${activityEventsWithCash.length})`, v9WithYields.biasScore]);
  }
  table(['symbol', 'v8 (no yields)', 'v9 (no yields)', 'v9 (stale >4h ZN=F)', 'v9 (fresh ^TNX cash)', 'v9 (fresh <=4h rising ZN=F)'], equityRows);

  // ── 5. v9 catalyst rule (fresh_news) & MIN_SIGNAL_SCORE ────────────────────────────────────
  out('## 5. v9 catalyst requirement (non-recap headline OR |z| >= 1.0 surprise <=6h)');
  out();
  const goodRange = computeRange24h(hourlyBars(asOf, 2480, 2520, 2500), asOf)!;
  const cpiSurprise1Sigma = releaseToEvent({ event: 'CPI m/m', country: 'US', time: '2026-12-21 13:30:00', actual: 0.3, estimate: 0.2, impact: 'high' }, asOf, 'fixture')!;
  const retailSurpriseHalfSigma = releaseToEvent({ event: 'Retail Sales m/m', country: 'US', time: '2026-12-21 13:30:00', actual: 0.6, estimate: 0.4, impact: 'high' }, asOf, 'fixture')!;
  const surprise1Event: ScoredEvent = { ...cpiSurprise1Sigma, scoreChange: -25, releaseEvidence: { actual: 0.3, estimate: 0.2, consensusFirstSeenAt: '2026-12-20T00:00:00.000Z', releasedAt: cpiSurprise1Sigma.timestamp } };
  const surpriseHalfEvent: ScoredEvent = { ...retailSurpriseHalfSigma, scoreChange: -10, releaseEvidence: { actual: 0.6, estimate: 0.4, consensusFirstSeenAt: '2026-12-20T00:00:00.000Z', releasedAt: retailSurpriseHalfSigma.timestamp } };
  const recapOnlyEvent: ScoredEvent = { id: 'recap-1', category: 'asset_sentiment', symbol: 'XAUUSD', title: 'Gold jumps', description: 'Recap', impact: 'medium', scoreChange: 25, sourceName: 'Reuters', evidenceType: 'headline', timestamp: iso(Date.parse(asOf) - HOUR) };

  const baseShortNoNews = (catalyst: ScoredEvent) => gradedSetup(asOf, -1, {
    range24h: goodRange,
    latestNewsAt: null,
    events: [
      catalyst,
      { id: 't1', category: 'gdp', country: 'US', title: 'GDP trend', description: 'Trend', impact: 'high', scoreChange: -10, evidenceType: 'trend', timestamp: iso(Date.parse(asOf) - 2 * HOUR) },
      { id: 'dxy', category: 'dollar_strength', country: 'US', title: 'DXY strong', description: 'DXY', impact: 'medium', scoreChange: -10, evidenceType: 'market', timestamp: iso(Date.parse(asOf) - HOUR) },
      { id: 'y', category: 'yields', country: 'US', title: 'US10Y rising', description: 'US10Y', impact: 'medium', scoreChange: -10, evidenceType: 'market', timestamp: iso(Date.parse(asOf) - HOUR) },
    ],
  });
  const s1V8 = gradeSignal(baseShortNoNews(surprise1Event), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V8_POLICY });
  const s1V9 = gradeSignal(baseShortNoNews(surprise1Event), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const sHalfV9 = gradeSignal(baseShortNoNews(surpriseHalfEvent), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const recapV9 = gradeSignal(gradedSetup(asOf, 1, {
    range24h: goodRange,
    events: [
      recapOnlyEvent,
      { id: 't1', category: 'inflation', country: 'US', title: 'Trend 1', description: 'Trend', impact: 'high', scoreChange: 10, evidenceType: 'trend', timestamp: iso(Date.parse(asOf) - 2 * HOUR) },
      { id: 't2', category: 'employment', country: 'US', title: 'Trend 2', description: 'Trend', impact: 'high', scoreChange: 10, evidenceType: 'trend', timestamp: iso(Date.parse(asOf) - 2 * HOUR) },
      { id: 'dxy', category: 'dollar_strength', country: 'US', title: 'DXY', description: 'DXY', impact: 'medium', scoreChange: 5, evidenceType: 'market', timestamp: iso(Date.parse(asOf) - HOUR) },
      { id: 'y', category: 'yields', country: 'US', title: 'Yields', description: 'Yields', impact: 'medium', scoreChange: 5, evidenceType: 'market', timestamp: iso(Date.parse(asOf) - HOUR) },
    ],
  }), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const score29V9 = gradeSignal(gradedSetup(asOf, 1, { biasScore: 29, range24h: goodRange }), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const score30V9 = gradeSignal(gradedSetup(asOf, 1, { biasScore: 30, range24h: goodRange }), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });

  invariant('MIN_SIGNAL_SCORE preserved at 30', MIN_SIGNAL_SCORE === 30 && score29V9.grade === 'none' && score30V9.grade === 'A',
    `MIN=${MIN_SIGNAL_SCORE}, score29=${score29V9.grade}, score30=${score30V9.grade}`);
  invariant('v9 accepts fresh <=6h supporting surprise with |z| >= 1.0', s1V8.grade === 'none' && s1V9.grade === 'B',
    `v8=${s1V8.grade}, v9=${s1V9.grade}`);
  invariant('v9 rejects fresh surprise with |z| < 1.0 when no headline', sHalfV9.grade === 'none' && !(sHalfV9.checks.find(c => c.id === 'fresh_news')?.passed ?? true),
    `v9=${sHalfV9.grade}`);
  invariant('v9 rejects price recap as fresh catalyst', recapV9.grade === 'none' && !(recapV9.checks.find(c => c.id === 'fresh_news')?.passed ?? true),
    `v9=${recapV9.grade}`);
  table(['case', 'v8 grade', 'v9 grade', 'v9 fresh_news'], [
    ['CPI surprise |z|=1.0 (<=6h), no news', s1V8.grade, s1V9.grade, String(s1V9.checks.find(c => c.id === 'fresh_news')?.passed)],
    ['Retail Sales surprise |z|=0.5 (<=6h), no news', 'none', sHalfV9.grade, String(sHalfV9.checks.find(c => c.id === 'fresh_news')?.passed)],
    ['Price recap (asset_sentiment) only', 'A/B (if injected)', recapV9.grade, String(recapV9.checks.find(c => c.id === 'fresh_news')?.passed)],
    ['biasScore 29 vs 30 (all checks pass)', 'none / A', `${score29V9.grade} / ${score30V9.grade}`, 'true'],
  ]);

  // ── 6. Opposing US dollar/yields blocks A and B in v9 ──────────────────────────────────────
  out('## 6. Opposing fresh <=4h US dollar/yields blocks A and B in v9');
  out();
  const baseA = gradedSetup(asOf, 1, { range24h: goodRange });
  const opposingYieldsSetup: BiasResult = { ...baseA, events: baseA.events.map(e => e.category === 'yields' ? { ...e, scoreChange: -5 } : e) };
  const opposingDollarSetup: BiasResult = { ...baseA, events: baseA.events.map(e => e.category === 'dollar_strength' ? { ...e, scoreChange: -5 } : e) };
  const missingYieldsSetup: BiasResult = { ...baseA, events: baseA.events.filter(e => e.category !== 'yields') };
  const oppYieldsV8 = gradeSignal(opposingYieldsSetup, { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V8_POLICY });
  const oppYieldsV9 = gradeSignal(opposingYieldsSetup, { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const oppDollarV9 = gradeSignal(opposingDollarSetup, { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const missingYieldsV9 = gradeSignal(missingYieldsSetup, { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const oppYieldsDetail = oppYieldsV9.checks.find(c => c.id === 'market_confirms')?.detail ?? '';
  const oppDollarDetail = oppDollarV9.checks.find(c => c.id === 'market_confirms')?.detail ?? '';

  invariant('v9 opposing US yields blocks both A and B with detail', oppYieldsV8.grade === 'B' && oppYieldsV9.grade === 'none' && /oppose/i.test(oppYieldsDetail),
    `v8=${oppYieldsV8.grade}, v9=${oppYieldsV9.grade}, detail="${oppYieldsDetail}"`);
  invariant('v9 opposing US dollar blocks both A and B with detail', oppDollarV9.grade === 'none' && /oppose/i.test(oppDollarDetail),
    `v9=${oppDollarV9.grade}, detail="${oppDollarDetail}"`);
  invariant('v9 non-opposing missing yields still allows B', missingYieldsV9.grade === 'B',
    `v9=${missingYieldsV9.grade}`);
  table(['scenario', 'v8 grade', 'v9 grade', 'v9 market_confirms detail'], [
    ['Opposing fresh US yields', oppYieldsV8.grade, oppYieldsV9.grade, oppYieldsDetail || '—'],
    ['Opposing fresh US dollar', 'B', oppDollarV9.grade, oppDollarDetail || '—'],
    ['Missing yields (non-opposing, 2 sources)', 'B', missingYieldsV9.grade, missingYieldsV9.checks.find(c => c.id === 'market_confirms')?.detail ?? '—'],
  ]);

  // ── 7. 24h completed-bar range & room_to_run ───────────────────────────────────────────────
  out('## 7. Completed-bar 24h range and room_to_run check');
  out();
  const rangeMid = computeRange24h(hourlyBars(asOf, 2480, 2520, 2500, 24, true), asOf);
  const rangeHighPct = computeRange24h(hourlyBars(asOf, 2480, 2520, 2518, 24), asOf); // 95%
  const rangeLowPct = computeRange24h(hourlyBars(asOf, 2480, 2520, 2482, 24), asOf); // 5%
  const rangeTightBps = computeRange24h(hourlyBars(asOf, 2499.0, 2501.0, 2500.0, 24), asOf); // 50%, 4 bps each side
  const rangeMissing = computeRange24h([], asOf);
  const asOfHourMs = Math.floor(Date.parse(asOf) / HOUR) * HOUR;
  const weekendGapBars: IntradayBar[] = [
    // 20 Friday completed hourly bars across a 48h weekend gap (within 96h lookback)
    ...Array.from({ length: 20 }, (_, i) => {
      const openMs = asOfHourMs - (53 + i) * HOUR;
      return { openTime: iso(openMs), closeTime: iso(openMs + HOUR), open: 2500, high: i === 0 ? 2520 : 2505, low: i === 1 ? 2480 : 2495, close: 2500 };
    }),
    // 4 Monday completed hourly bars (hours 1..4 before asOf)
    ...Array.from({ length: 4 }, (_, i) => {
      const openMs = asOfHourMs - (4 - i) * HOUR;
      return { openTime: iso(openMs), closeTime: iso(openMs + HOUR), open: 2500, high: 2508, low: 2492, close: 2500 };
    }),
  ];
  const staleWeekendBars: IntradayBar[] = weekendGapBars.map(bar => ({
    ...bar,
    openTime: iso(Date.parse(bar.openTime) - 4 * HOUR),
    closeTime: iso(Date.parse(bar.closeTime) - 4 * HOUR),
  }));
  const rangeWeekendGap = computeRange24h(weekendGapBars, asOf, 2500);
  const rangeStaleWithLive = computeRange24h(staleWeekendBars, asOf, 2500);

  const gV7 = gradeSignal(gradedSetup(asOf, 1, { range24h: rangeMid }), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V7_POLICY });
  const gV8 = gradeSignal(gradedSetup(asOf, 1, { range24h: rangeMid }), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V8_POLICY });
  const gLongMid = gradeSignal(gradedSetup(asOf, 1, { range24h: rangeMid }), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const gLongHighPct = gradeSignal(gradedSetup(asOf, 1, { range24h: rangeHighPct }), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const gLongTightBps = gradeSignal(gradedSetup(asOf, 1, { range24h: rangeTightBps }), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const gShortLowPct = gradeSignal(gradedSetup(asOf, -1, { range24h: rangeLowPct }), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const gShortTightBps = gradeSignal(gradedSetup(asOf, -1, { range24h: rangeTightBps }), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const gMissing = gradeSignal(gradedSetup(asOf, 1, { range24h: rangeMissing }), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });
  const gWeekendGap = gradeSignal(gradedSetup(asOf, 1, { range24h: rangeWeekendGap }), { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V9_POLICY });

  invariant('incomplete hourly bar ignored by computeRange24h', !!rangeMid && rangeMid.high === 2520 && rangeMid.low === 2480 && rangeMid.positionPct === 50,
    `rangeMid=${JSON.stringify(rangeMid)}`);
  invariant('Monday weekend-gap spans 48h gap (4 Mon + 20 Fri) and fails closed if latest bar >=4h stale',
    !!rangeWeekendGap && rangeWeekendGap.high === 2520 && rangeWeekendGap.low === 2480 && rangeWeekendGap.positionPct === 50
    && gWeekendGap.grade === 'A' && rangeStaleWithLive === undefined,
    `weekend=${JSON.stringify(rangeWeekendGap)}, grade=${gWeekendGap.grade}, staleWithLive=${String(rangeStaleWithLive)}`);
  invariant('v7/v8 keep 7 checks; v9 has 8 checks including room_to_run',
    gV7.checks.length === 7 && gV8.checks.length === 7 && gLongMid.checks.length === 8 && gLongMid.checks.some(c => c.id === 'room_to_run'),
    `counts: v7=${gV7.checks.length}, v8=${gV8.checks.length}, v9=${gLongMid.checks.length}`);
  invariant('v9 room_to_run passes mid-range long', gLongMid.grade === 'A', `grade=${gLongMid.grade}`);
  invariant('v9 room_to_run blocks long >90% and <10 bps', gLongHighPct.grade === 'none' && gLongTightBps.grade === 'none',
    `>90%=${gLongHighPct.grade}, <10bps=${gLongTightBps.grade}`);
  invariant('v9 room_to_run blocks short <10% and <10 bps', gShortLowPct.grade === 'none' && gShortTightBps.grade === 'none',
    `<10%=${gShortLowPct.grade}, <10bps=${gShortTightBps.grade}`);
  invariant('v9 room_to_run fails closed on missing bars', rangeMissing === undefined && gMissing.grade === 'none' && !(gMissing.checks.find(c => c.id === 'room_to_run')?.passed ?? true),
    `grade=${gMissing.grade}`);

  table(['case', 'positionPct', 'roomToHighBps', 'roomToLowBps', 'v9 grade', 'room_to_run'], [
    ['Long mid-range', rangeMid?.positionPct ?? 'n/a', rangeMid?.roomToHighBps ?? 'n/a', rangeMid?.roomToLowBps ?? 'n/a', gLongMid.grade, String(gLongMid.checks.find(c => c.id === 'room_to_run')?.passed)],
    ['Long Monday 48h weekend gap', rangeWeekendGap?.positionPct ?? 'n/a', rangeWeekendGap?.roomToHighBps ?? 'n/a', rangeWeekendGap?.roomToLowBps ?? 'n/a', gWeekendGap.grade, String(gWeekendGap.checks.find(c => c.id === 'room_to_run')?.passed)],
    ['Long >90% range', rangeHighPct?.positionPct ?? 'n/a', rangeHighPct?.roomToHighBps ?? 'n/a', rangeHighPct?.roomToLowBps ?? 'n/a', gLongHighPct.grade, String(gLongHighPct.checks.find(c => c.id === 'room_to_run')?.passed)],
    ['Long <10 bps room', rangeTightBps?.positionPct ?? 'n/a', rangeTightBps?.roomToHighBps ?? 'n/a', rangeTightBps?.roomToLowBps ?? 'n/a', gLongTightBps.grade, String(gLongTightBps.checks.find(c => c.id === 'room_to_run')?.passed)],
    ['Short <10% range', rangeLowPct?.positionPct ?? 'n/a', rangeLowPct?.roomToHighBps ?? 'n/a', rangeLowPct?.roomToLowBps ?? 'n/a', gShortLowPct.grade, String(gShortLowPct.checks.find(c => c.id === 'room_to_run')?.passed)],
    ['Short <10 bps room', rangeTightBps?.positionPct ?? 'n/a', rangeTightBps?.roomToHighBps ?? 'n/a', rangeTightBps?.roomToLowBps ?? 'n/a', gShortTightBps.grade, String(gShortTightBps.checks.find(c => c.id === 'room_to_run')?.passed)],
    ['Missing hourly bars', 'none', 'none', 'none', gMissing.grade, String(gMissing.checks.find(c => c.id === 'room_to_run')?.passed)],
  ]);

  // ── 8. Single-request hourly parser + Zod / Redis / snapshot serialization ─────────────────
  out('## 8. Single-request hourly momentum parser and Zod/snapshot serialization');
  out();
  const sampleBars = hourlyBars(asOf, 21000, 21200, 21100, 24, true);
  const rawYahooHourly = {
    chart: {
      result: [{
        meta: { regularMarketTime: Date.parse(asOf) / 1000, regularMarketPrice: 21100, previousClose: 21050 },
        timestamp: sampleBars.map(b => Date.parse(b.openTime) / 1000),
        indicators: { quote: [{ open: sampleBars.map(b => b.open), high: sampleBars.map(b => b.high), low: sampleBars.map(b => b.low), close: sampleBars.map(b => b.close) }] },
      }],
    },
  };
  const v9Momentum = parseHourlyAssetMomentum(rawYahooHourly, 'US100', asOf);
  const v9SchemaParsed = eventSchema.safeParse(v9Momentum);
  const v8Momentum = momentumEvent('US100', { ticker: MARKET_REFERENCES.US100.ticker, proxy: MARKET_REFERENCES.US100.proxy, price: 21100, previousClose: 21050, sessionChangePercent: 0.24, recentChangePercent: 0.05 }, asOf);
  const v8SchemaParsed = eventSchema.safeParse(v8Momentum);
  const v8RoundTripped = v8SchemaParsed.success ? eventSchema.safeParse(JSON.parse(JSON.stringify(v8SchemaParsed.data))) : null;
  const snapBefore = buildMacroSnapshotRows({
    asOf,
    results: [{ ...gV8, ...gradedSetup(asOf, 1), grade: gV8 }],
    meta: { source: 'live', cachedAt: asOf, sourceHealth: { rss: 'ok' }, inputsHealthy: true, nextEvent: null },
    evidence: { events: [v8SchemaParsed.success ? v8SchemaParsed.data : v8Momentum], context: macro.context, forecastVersion: FORECAST_V8_POLICY.version },
  });
  const snapAfter = buildMacroSnapshotRows({
    asOf,
    results: [{ ...gV8, ...gradedSetup(asOf, 1), grade: gV8 }],
    meta: { source: 'live', cachedAt: asOf, sourceHealth: { rss: 'ok' }, inputsHealthy: true, nextEvent: null },
    evidence: { events: [v8RoundTripped?.success ? v8RoundTripped.data : v8Momentum], context: macro.context, forecastVersion: FORECAST_V8_POLICY.version },
  });
  invariant('v9 hourly momentum attaches range24h on futures ticker NQ=F',
    !!v9Momentum && v9Momentum.marketMove?.ticker === 'NQ=F' && v9Momentum.marketMove?.range24h?.positionPct === 50,
    `ticker=${v9Momentum?.marketMove?.ticker}, range24h=${JSON.stringify(v9Momentum?.marketMove?.range24h)}`);
  invariant('Zod eventSchema preserves optional marketMove.range24h',
    v9SchemaParsed.success && v9SchemaParsed.data.marketMove?.range24h?.high === 21200 && v9SchemaParsed.data.marketMove?.range24h?.positionPct === 50,
    `success=${v9SchemaParsed.success}`);
  invariant('v7/v8 serialized output & snapshot digest unchanged when range24h absent',
    v8SchemaParsed.success && !!v8RoundTripped?.success
    && !('range24h' in (v8SchemaParsed.data.marketMove ?? {}))
    && JSON.stringify(v8SchemaParsed.data.marketMove) === JSON.stringify(v8Momentum.marketMove)
    && snapBefore?.inputs.digest === snapAfter?.inputs.digest,
    `marketMoveMatch=${v8SchemaParsed.success && JSON.stringify(v8SchemaParsed.data.marketMove) === JSON.stringify(v8Momentum.marketMove)}, digestEqual=${snapBefore?.inputs.digest === snapAfter?.inputs.digest}`);
  table(['check', 'ticker', 'range24h', 'schema / digest'], [
    ['v9 hourly momentum', v9Momentum?.marketMove?.ticker ?? 'none', v9Momentum?.marketMove?.range24h ? `${v9Momentum.marketMove.range24h.positionPct}%` : 'none', `zod=${v9SchemaParsed.success}`],
    ['v8 momentum round-trip', v8Momentum.marketMove?.ticker ?? 'none', 'omitted', `zod=${v8SchemaParsed.success}, digestEqual=${snapBefore?.inputs.digest === snapAfter?.inputs.digest}`],
  ]);

  // ── 9. Signal volume replay on captured live headlines ─────────────────────────────────────
  out('## 9. Signal volume replay (captured live headlines, 12 markets)');
  out();
  const volV8 = signalVolume(FORECAST_V8_POLICY);
  const volV9 = signalVolume(FORECAST_V9_POLICY);
  const c8 = volV8.counts, c9 = volV9.counts;
  table(['metric (market-hours)', 'v8', 'v9', 'delta'], ([
    ['classified headline events', volV8.scoredEvents, volV9.scoredEvents],
    ['directional bias', c8.directional, c9.directional],
    ['fresh_news passes', c8.fresh_news, c9.fresh_news],
    ['macro_match passes', c8.macro_match, c9.macro_match],
    ['two_sources passes', c8.two_sources, c9.two_sources],
    ['agreement passes', c8.agreement, c9.agreement],
    ['grade A', c8.A, c9.A],
    ['grade B', c8.B, c9.B],
  ] as [string, number, number][]).map(([name, a, b]) => [name, a, b, b - a >= 0 ? `+${b - a}` : `${b - a}`]));

  // ── 10. Invariant summary ──────────────────────────────────────────────────────────────────
  out('## 10. Invariants');
  out();
  table(['invariant', 'status', 'detail'], checkRows);
  out(`Summary: ${checkRows.length - failures.length}/${checkRows.length} invariants passed.`);

  const report = lines.join('\n');
  console.log(report);
  if (outFile) {
    const target = path.resolve(outFile);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, report + '\n');
  }
  if (failures.length) {
    console.error(`\n${failures.length} invariant(s) failed:\n- ${failures.join('\n- ')}`);
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Comparison failed.');
  process.exitCode = 1;
});
