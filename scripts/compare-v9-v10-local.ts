/**
 * Local A/B of MacroFlow v9 against v10 (macro-factors-v10-4h-2026-12-29) on identical inputs.
 * Deterministic by default: replays fixtures and asserts every v10 invariant (exits nonzero on failure).
 *
 *   npm run compare:v9-v10
 *   npm run compare:v9-v10 -- --out=.artifacts/compare-v9-v10.md
 *
 * Reads no credentials, makes no paid API calls, and writes nothing unless --out is passed.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import goldenCases from '../src/lib/__tests__/fixtures/headlines-golden.json';
import { articleText, classifierOptions, classifyHeadline, createEventFromClassification } from '../src/lib/api/classifier';
import { computeRange24h, momentumEvent } from '../src/lib/asset-momentum';
import { buildDeskContext } from '../src/lib/desk-context';
import { scoreMarketForecast } from '../src/lib/forecast';
import { buildMacroInputs, completedVintageDate, selectEventsAsOf, vintageAvailableAt, type FredSnapshot } from '../src/lib/macro-context';
import { buildMarketEvents, type IntradayBar, type PriceDataset } from '../src/lib/market-evidence';
import {
  activeForecastPolicy,
  FORECAST_V7_POLICY,
  FORECAST_V8_POLICY,
  FORECAST_V9_POLICY,
  FORECAST_V10_POLICY,
  FORECAST_VERSION_V10,
  policyCacheKey,
  policyForVersion,
  type ForecastPolicy,
} from '../src/lib/scoring-policy';
import { gradeSignal, MIN_SIGNAL_SCORE } from '../src/lib/signal-grade';
import { outcomeCostBps, SPREAD_BPS } from '../src/lib/signals/resolve';
import type { AssetSymbol, MacroEvent } from '../src/lib/types';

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

interface GoldenCase { source: string; publishedAt?: string | null; text: string; expect: string[] }
const golden = goldenCases as GoldenCase[];
const label = (r: { category: string; value: string; symbol?: string }) => [r.category, r.value, r.symbol].filter(Boolean).join(':');
const channel = (key: string) => key.split(':').filter((_, i) => i !== 1).join(':');

const monthly = (values: number[], from: string) => values.map((value, i) => {
  const start = new Date(from);
  return { date: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - i, 1)).toISOString().slice(0, 10), value: String(value) };
});

/**
 * Live 2026-12-29 US FRED backdrop:
 * - CPI accelerating (bearish US100/US500, bullish USDJPY)
 * - Payroll growth weakening (bullish US100/US500 in rates_sensitive, bearish USDJPY)
 * - Unemployment improving, GDP expanding, Retail sales expanding (strong US activity -> dampened to 0 in rates_sensitive when ZN=F yields are not rising!)
 * - Rate spread negative -> regime = rates_sensitive
 */
function fredSnapshot20261229(asOf: string): FredSnapshot {
  const vintageDate = completedVintageDate(asOf);
  const rateDate = iso(Date.parse(asOf) - 2 * 86_400_000).slice(0, 10);
  const at = new Date(asOf);
  const latest = iso(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - 1, 1)).slice(0, 10);
  return {
    schemaVersion: 1, vintageDate, availableAt: vintageAvailableAt(vintageDate), failedSeries: [],
    series: {
      CPIAUCSL: monthly([317, 315.5, 314, 312.5, 311.5, 310.5, 309.5], latest), // accelerating
      PAYEMS: monthly([160120, 160080, 160040, 160000, 159800, 159600, 159400], latest), // weakening pace (+40k vs +200k), still > 0
      UNRATE: monthly([3.9, 4.0, 4.0, 4.1], latest), // improving (-0.2pp) -> strong activity
      GDPC1: [{ date: '2026-07-01', value: '23400' }, { date: '2026-04-01', value: '23250' }], // expanding -> strong activity
      RSXFS: monthly([720, 717, 714, 710], latest), // expanding -> strong activity
      DGS2: [{ date: rateDate, value: '3.60' }], DFF: [{ date: rateDate, value: '4.25' }], // spread -0.65 -> rates_sensitive
    },
  } as FredSnapshot;
}

function hourlyBars(asOf: string, low: number, high: number, lastClose: number, count = 24): IntradayBar[] {
  const endMs = Math.floor(Date.parse(asOf) / HOUR) * HOUR;
  const mid = (low + high) / 2;
  return Array.from({ length: count }, (_, idx) => {
    const i = count - idx;
    const openMs = endMs - i * HOUR;
    const isLast = i === 1;
    const open = mid;
    const close = isLast ? lastClose : mid;
    const barHigh = i === 2 ? high : Math.max(open, close);
    const barLow = i === 3 ? low : Math.min(open, close);
    return { openTime: iso(openMs), closeTime: iso(openMs + HOUR), open, high: barHigh, low: barLow, close };
  });
}

function makeRangeMomentum(symbol: AssetSymbol, asOf: string, low: number, high: number, price: number): MacroEvent {
  const range24h = computeRange24h(hourlyBars(asOf, low, high, price), asOf, price)!;
  return momentumEvent(symbol, {
    ticker: symbol, proxy: false, price, previousClose: (low + high) / 2,
    sessionChangePercent: 0.25, recentChangePercent: 0.05, range24h,
  }, iso(Date.parse(asOf) - 5 * 60_000));
}

function marketDataset(instrument: 'DXY' | 'ZN' | 'US10Y', asOf: string, priorClose: number, latestClose: number): PriceDataset {
  const endMs = Math.floor(Date.parse(asOf) / HOUR) * HOUR;
  return {
    schemaVersion: 1, instrument, provider: 'Yahoo Finance', intervalMinutes: 60, fetchedAt: asOf,
    bars: [
      { openTime: iso(endMs - 7 * HOUR), closeTime: iso(endMs - 6 * HOUR), open: priorClose, high: priorClose, low: priorClose, close: priorClose },
      { openTime: iso(endMs - HOUR), closeTime: iso(endMs), open: latestClose, high: latestClose, low: latestClose, close: latestClose },
    ],
  };
}

function classifyForPolicy(articles: { title: string; body?: string; source: string; url: string; publishedAt: string }[], policy: ForecastPolicy): MacroEvent[] {
  const baseOpts = classifierOptions(policy);
  return articles.flatMap((article, idx) => {
    const text = articleText(article.title, article.body);
    const opts = baseOpts.v10NoiseFilter ? { ...baseOpts, title: article.title } : baseOpts;
    return classifyHeadline(text, opts).map((classified, cIdx) => ({
      ...createEventFromClassification(classified, article.source, article.url, article.publishedAt),
      id: `news-${policy.id}-${idx}-${cIdx}`,
    }));
  });
}

function classifierScores(policy: ForecastPolicy) {
  let tp = 0, fp = 0, fn = 0, flips = 0;
  const perCase: string[][] = [];
  for (const item of golden) {
    const got = classifyHeadline(item.text, classifierOptions(policy)).map(label);
    perCase.push(got);
    for (const key of got) {
      if (item.expect.includes(key)) tp++; else fp++;
      if (item.expect.some(expected => channel(expected) === channel(key) && expected !== key)) flips++;
    }
    fn += item.expect.filter(expected => !got.includes(expected)).length;
  }
  return { tp, fp, fn, flips, precision: tp / (tp + fp), recall: tp / (tp + fn), perCase };
}

async function main() {
  const args = process.argv.slice(2);
  const outFile = args.find(arg => arg.startsWith('--out='))?.slice(6);
  const asOf = '2026-12-29T01:11:00.000Z';

  out('# MacroFlow v9 vs v10: local comparison and invariant audit');
  out();
  out(`v7 = \`${FORECAST_V7_POLICY.version}\`, v8 = \`${FORECAST_V8_POLICY.version}\`, v9 = \`${FORECAST_V9_POLICY.version}\`, v10 = \`${FORECAST_V10_POLICY.version}\`.`);
  out();

  // ── 1. Policy registry, defaults, cache keys & outcome costs ─────────────────────────────────
  out('## 1. Policy registry, defaults, cache keys, and outcome costs');
  out();
  invariant('v10 version constant & frozen policy',
    FORECAST_VERSION_V10 === 'macro-factors-v10-4h-2026-12-29'
    && FORECAST_V10_POLICY.version === FORECAST_VERSION_V10
    && Object.isFrozen(FORECAST_V10_POLICY) && Object.isFrozen(FORECAST_V10_POLICY.engine),
    `version=${FORECAST_V10_POLICY.version}`);
  invariant('default policy stays v8 (Production stays on v9 via env var)',
    activeForecastPolicy('') === FORECAST_V8_POLICY && activeForecastPolicy('unknown') === FORECAST_V8_POLICY,
    `default=${activeForecastPolicy('').id}`);
  invariant('MACROFLOW_FORECAST_POLICY=v10 selects v10 & policyForVersion resolves',
    activeForecastPolicy('v10') === FORECAST_V10_POLICY && policyForVersion(FORECAST_VERSION_V10) === FORECAST_V10_POLICY,
    `v10=${activeForecastPolicy('v10').version}`);
  invariant('policy cache keys isolate v7/v8/v9/v10',
    [FORECAST_V7_POLICY, FORECAST_V8_POLICY, FORECAST_V9_POLICY, FORECAST_V10_POLICY]
      .map(p => policyCacheKey('events', p)).join(',') === 'events,events:v8,events:v9,events:v10',
    [FORECAST_V7_POLICY, FORECAST_V8_POLICY, FORECAST_V9_POLICY, FORECAST_V10_POLICY].map(p => policyCacheKey('events', p)).join(' / '));
  invariant('v7/v8/v9 policies untouched & MIN_SIGNAL_SCORE constant preserved at 30',
    MIN_SIGNAL_SCORE === 30
    && !FORECAST_V9_POLICY.ratesSensitiveEquityMacroMatch
    && !FORECAST_V9_POLICY.newsCorroboration
    && FORECAST_V9_POLICY.marketConfirms === 'direct'
    && !FORECAST_V9_POLICY.classifierV10NoiseFilter,
    `MIN_SIGNAL_SCORE=${MIN_SIGNAL_SCORE}, v9.marketConfirms=${FORECAST_V9_POLICY.marketConfirms}`);
  invariant('v10 outcome spread costs match registered per-asset spread',
    outcomeCostBps('US100', FORECAST_VERSION_V10) === SPREAD_BPS.US100
    && outcomeCostBps('USDJPY', FORECAST_VERSION_V10) === SPREAD_BPS.USDJPY
    && outcomeCostBps('US100', FORECAST_V7_POLICY.version) === 0,
    `US100 v10=${outcomeCostBps('US100', FORECAST_VERSION_V10)} bps, v7=${outcomeCostBps('US100', FORECAST_V7_POLICY.version)} bps`);

  // ── 2. (a) Live 2026-12-29 Cuba-strike fixture (US100, US500, USDJPY) ───────────────────────
  out('## 2. Live 2026-12-29 Cuba-strike fixture (US100, US500, USDJPY)');
  out();
  const macro = buildMacroInputs(fredSnapshot20261229(asOf), asOf);
  const jpTrends: MacroEvent[] = [
    { id: 'trend:JP_CPI:2026-12-28', seriesId: 'JP_CPI', category: 'inflation', value: 'cooling', country: 'JP', title: 'Japan inflation trend: cooling', description: 'JP CPI cooling', timestamp: macro.context.asOf, expiresAt: iso(Date.parse(macro.context.asOf) + 2 * 86_400_000), impact: 'high', sourceName: 'FRED/ALFRED', evidenceType: 'trend' },
    { id: 'trend:JP_GDP:2026-12-28', seriesId: 'JP_GDP', category: 'gdp', value: 'contracting', country: 'JP', title: 'Japan GDP trend: contracting', description: 'JP GDP contracting', timestamp: macro.context.asOf, expiresAt: iso(Date.parse(macro.context.asOf) + 2 * 86_400_000), impact: 'high', sourceName: 'FRED/ALFRED', evidenceType: 'trend' },
  ];
  const cubaArticles = [
    { title: 'Wall Street tumbles as US strikes Cuba, sparking risk-off mood', body: 'Global investors flee equities after overnight military action.', source: 'Reuters', url: 'https://reuters.example/cuba-1', publishedAt: iso(Date.parse(asOf) - 2 * HOUR) },
    { title: 'Stocks plunge in risk-off selloff after US strike on Cuba', body: 'Equity futures slide sharply while safe-haven demand jumps.', source: 'MarketWatch Market Pulse', url: 'https://mw.example/cuba-2', publishedAt: iso(Date.parse(asOf) - 3 * HOUR) },
    // Live noise headlines that polluted v9 on 2026-12-29:
    { title: 'The US Struck Cuba. Stocks Rose In The Week After 11 Of 16 Past Strikes', body: 'Historical look at past market reactions.', source: 'Yahoo Finance equities', url: 'https://yahoo.example/cuba-trivia', publishedAt: iso(Date.parse(asOf) - 1 * HOUR) },
    { title: 'Chipotle Made Long-Term Investors a Fortune but the Last 5 Years Tell a Different Story', body: 'Stocks rally in consumer chains over the decade.', source: 'Yahoo Finance equities', url: 'https://yahoo.example/chipotle', publishedAt: iso(Date.parse(asOf) - 1 * HOUR) },
  ];
  const usdjpyArticles = [
    { title: 'US dollar surges broadly against G10 peers on firm US backdrop', body: 'Greenback climbs steadily through early session trade.', source: 'Reuters', url: 'https://reuters.example/usd-1', publishedAt: iso(Date.parse(asOf) - 3 * HOUR) },
    { title: 'Dollar gains as traders brace for tight liquidity', body: 'USD index climbs during early Asia trade.', source: 'fxstreet', url: 'https://fxstreet.example/usd-2', publishedAt: iso(Date.parse(asOf) - 3 * HOUR) },
  ];
  // Tape scenarios:
  // (1) Flat tape (neither DXY nor ZN=F crosses threshold -> tests Grade B on US100/US500/USDJPY)
  const flatTape = buildMarketEvents({
    DXY: marketDataset('DXY', asOf, 100.0, 100.06), // +0.06% neutral
    ZN: marketDataset('ZN', asOf, 110.0, 109.95), // +0.007 pp implied neutral
  }, asOf, { baseline: 'rolling-6h' });
  // (2) Single-leg strong DXY (+0.30%), flat ZN=F (+0.007 pp) -> confirms US100/US500 short AND USDJPY long!
  const oneLegDxyTape = buildMarketEvents({
    DXY: marketDataset('DXY', asOf, 100.0, 100.30), // +0.30% strong
    ZN: marketDataset('ZN', asOf, 110.0, 109.95), // +0.007 pp neutral
  }, asOf, { baseline: 'rolling-6h' });

  const momentumMid = [
    makeRangeMomentum('US100', asOf, 21000, 21400, 21200),
    makeRangeMomentum('US500', asOf, 5900, 6000, 5950),
    makeRangeMomentum('USDJPY', asOf, 155.0, 157.0, 156.0),
  ];

  const evalScenario = (symbol: AssetSymbol, articles: typeof cubaArticles, tape: MacroEvent[], policy: ForecastPolicy) => {
    const news = classifyForPolicy(articles, policy);
    const events = [...macro.events, ...(symbol === 'USDJPY' ? jpTrends : []), ...news, ...tape, ...momentumMid];
    const result = scoreMarketForecast(events, macro.context, asOf, symbol, policy)[0];
    const graded = gradeSignal(result, { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy });
    return { result, graded };
  };

  const cubaRows: (string | number)[][] = [];
  for (const [sym, articles] of [['US100', cubaArticles], ['US500', cubaArticles], ['USDJPY', usdjpyArticles]] as const) {
    const v9Flat = evalScenario(sym, articles, flatTape, FORECAST_V9_POLICY);
    const v10Flat = evalScenario(sym, articles, flatTape, FORECAST_V10_POLICY);
    const v9OneLeg = evalScenario(sym, articles, oneLegDxyTape, FORECAST_V9_POLICY);
    const v10OneLeg = evalScenario(sym, articles, oneLegDxyTape, FORECAST_V10_POLICY);
    invariant(`${sym} 2026-12-29 flat tape: v9=none, v10=B`,
      v9Flat.graded.grade === 'none' && v10Flat.graded.grade === 'B',
      `v9=${v9Flat.result.biasScore}(${v9Flat.graded.grade}), v10=${v10Flat.result.biasScore}(${v10Flat.graded.grade})`);
    invariant(`${sym} 2026-12-29 1-leg DXY tape: v9=none, v10=A`,
      v9OneLeg.graded.grade === 'none' && v10OneLeg.graded.grade === 'A',
      `v9=${v9OneLeg.result.biasScore}(${v9OneLeg.graded.grade}), v10=${v10OneLeg.result.biasScore}(${v10OneLeg.graded.grade})`);
    cubaRows.push(
      [`${sym} (flat tape)`, v9Flat.result.biasScore, v9Flat.graded.grade, v10Flat.result.biasScore, v10Flat.graded.grade,
        String(v10Flat.graded.checks.find(c => c.id === 'macro_match')?.passed), String(v10Flat.graded.checks.find(c => c.id === 'market_confirms')?.passed)],
      [`${sym} (1-leg DXY +0.30%)`, v9OneLeg.result.biasScore, v9OneLeg.graded.grade, v10OneLeg.result.biasScore, v10OneLeg.graded.grade,
        String(v10OneLeg.graded.checks.find(c => c.id === 'macro_match')?.passed), String(v10OneLeg.graded.checks.find(c => c.id === 'market_confirms')?.passed)],
    );
  }
  table(['scenario', 'v9 score', 'v9 grade', 'v10 score', 'v10 grade', 'v10 macro_match', 'v10 market_confirms'], cubaRows);

  // ── 3. (b) Quiet holiday / slow-FRED-only & single-outlet spam ──────────────────────────────
  out('## 3. Quiet holiday (slow FRED only) & single-outlet spam rejection');
  out();
  const quietV9 = scoreMarketForecast(macro.events, macro.context, asOf, undefined, FORECAST_V9_POLICY);
  const quietV10 = scoreMarketForecast(macro.events, macro.context, asOf, undefined, FORECAST_V10_POLICY);
  const quietAllZero = quietV9.every(r => r.biasScore === 0 && r.direction === 'neutral')
    && quietV10.every(r => r.biasScore === 0 && r.direction === 'neutral');
  const quietGradesNone = quietV10.every(r => gradeSignal(r, { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy: FORECAST_V10_POLICY }).grade === 'none');
  invariant('quiet slow-FRED-only stays 0 / neutral / none across all 12 markets in v9 and v10',
    quietAllZero && quietGradesNone,
    `v9 non-zero=${quietV9.filter(r => r.biasScore !== 0).length}, v10 non-zero=${quietV10.filter(r => r.biasScore !== 0).length}`);

  const singleOutletSpam = Array.from({ length: 5 }, (_, i) => ({
    title: `US dollar gains in quiet session update ${i + 1}`,
    body: 'Greenback climbs modestly.',
    source: 'FXStreet',
    url: `https://fxstreet.example/spam-${i}`,
    publishedAt: iso(Date.parse(asOf) - 2 * HOUR),
  }));
  const spamV9 = evalScenario('USDJPY', singleOutletSpam, flatTape, FORECAST_V9_POLICY);
  const spamV10 = evalScenario('USDJPY', singleOutletSpam, flatTape, FORECAST_V10_POLICY);
  invariant('single-outlet 5x repeated spam stays grade none under v9 and v10',
    spamV9.graded.grade === 'none' && spamV10.graded.grade === 'none' && !(spamV10.graded.checks.find(c => c.id === 'two_sources')?.passed ?? true),
    `v9=${spamV9.result.biasScore}(${spamV9.graded.grade}), v10=${spamV10.result.biasScore}(${spamV10.graded.grade})`);
  table(['quiet/spam test', 'v9', 'v10'], [
    ['Slow FRED only (12 markets non-neutral)', quietV9.filter(r => r.biasScore !== 0).length, quietV10.filter(r => r.biasScore !== 0).length],
    ['USDJPY 1-outlet 5x spam (flat tape)', `${spamV9.result.biasScore} (${spamV9.graded.grade})`, `${spamV10.result.biasScore} (${spamV10.graded.grade})`],
  ]);

  // ── 4. (c) Opposing DXY or yield tape veto ──────────────────────────────────────────────────
  out('## 4. Opposing DXY or US10Y tape blocks both A and B in v9 and v10');
  out();
  // US100 bearish setup, DXY confirms (+0.30% strong -> -10), ZN=F yields OPPOSING (falling -0.05 pp -> +30)!
  const opposingYieldsTape = buildMarketEvents({
    DXY: marketDataset('DXY', asOf, 100.0, 100.30), // strong (+0.30%) confirms short US100
    ZN: marketDataset('ZN', asOf, 110.0, 110.37), // price +0.34% -> yields -0.05 pp falling (opposes short US100!)
  }, asOf, { baseline: 'rolling-6h' });
  const opposingDxyTape = buildMarketEvents({
    DXY: marketDataset('DXY', asOf, 100.0, 99.65), // weak (-0.35%) opposes short US100
    ZN: marketDataset('ZN', asOf, 110.0, 109.63), // yields +0.05 pp rising (confirms short US100)
  }, asOf, { baseline: 'rolling-6h' });
  const oppYieldsV9 = evalScenario('US100', cubaArticles, opposingYieldsTape, FORECAST_V9_POLICY);
  const oppYieldsV10 = evalScenario('US100', cubaArticles, opposingYieldsTape, FORECAST_V10_POLICY);
  const oppDxyV9 = evalScenario('US100', cubaArticles, opposingDxyTape, FORECAST_V9_POLICY);
  const oppDxyV10 = evalScenario('US100', cubaArticles, opposingDxyTape, FORECAST_V10_POLICY);
  invariant('opposing US10Y yields blocks A and B in both v9 and v10 even when DXY confirms',
    oppYieldsV9.graded.grade === 'none' && oppYieldsV10.graded.grade === 'none',
    `v9=${oppYieldsV9.graded.grade}, v10=${oppYieldsV10.graded.grade}`);
  invariant('opposing DXY blocks A and B in both v9 and v10 even when yields confirm',
    oppDxyV9.graded.grade === 'none' && oppDxyV10.graded.grade === 'none',
    `v9=${oppDxyV9.graded.grade}, v10=${oppDxyV10.graded.grade}`);
  table(['opposing tape scenario (US100 short)', 'v9 grade', 'v10 grade', 'v10 market_confirms detail'], [
    ['DXY confirms, ZN=F yields oppose', oppYieldsV9.graded.grade, oppYieldsV10.graded.grade, oppYieldsV10.graded.checks.find(c => c.id === 'market_confirms')?.detail ?? '—'],
    ['ZN=F yields confirm, DXY opposes', oppDxyV9.graded.grade, oppDxyV10.graded.grade, oppDxyV10.graded.checks.find(c => c.id === 'market_confirms')?.detail ?? '—'],
  ]);

  // ── 5. (d) Overextended 24h range ───────────────────────────────────────────────────────────
  out('## 5. Overextended 24h range blocks A and B in both v9 and v10');
  out();
  const extendedLowUs100 = makeRangeMomentum('US100', asOf, 21000, 21400, 21020); // 5% (< 10% for short!)
  const extendedHighUsdjpy = makeRangeMomentum('USDJPY', asOf, 155.0, 157.0, 156.90); // 95% (> 90% for long!)
  const evalWithMomentum = (symbol: AssetSymbol, articles: typeof cubaArticles, momentum: MacroEvent, policy: ForecastPolicy) => {
    const news = classifyForPolicy(articles, policy);
    const events = [...macro.events, ...(symbol === 'USDJPY' ? jpTrends : []), ...news, ...oneLegDxyTape, momentum];
    const result = scoreMarketForecast(events, macro.context, asOf, symbol, policy)[0];
    return gradeSignal(result, { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy });
  };
  const extShortV9 = evalWithMomentum('US100', cubaArticles, extendedLowUs100, FORECAST_V9_POLICY);
  const extShortV10 = evalWithMomentum('US100', cubaArticles, extendedLowUs100, FORECAST_V10_POLICY);
  const extLongV9 = evalWithMomentum('USDJPY', usdjpyArticles, extendedHighUsdjpy, FORECAST_V9_POLICY);
  const extLongV10 = evalWithMomentum('USDJPY', usdjpyArticles, extendedHighUsdjpy, FORECAST_V10_POLICY);
  invariant('overextended 24h range blocks both shorts (<10%) and longs (>90%) in v9 and v10',
    extShortV9.grade === 'none' && extShortV10.grade === 'none' && extLongV9.grade === 'none' && extLongV10.grade === 'none',
    `short v9=${extShortV9.grade}/v10=${extShortV10.grade}, long v9=${extLongV9.grade}/v10=${extLongV10.grade}`);
  table(['overextended range case', 'v9 grade', 'v10 grade', 'v10 room_to_run'], [
    ['US100 short at 5% of 24h range', extShortV9.grade, extShortV10.grade, String(extShortV10.checks.find(c => c.id === 'room_to_run')?.passed)],
    ['USDJPY long at 95% of 24h range', extLongV9.grade, extLongV10.grade, String(extLongV10.checks.find(c => c.id === 'room_to_run')?.passed)],
  ]);

  // ── 6. (e) Live noise leaks + positive controls ─────────────────────────────────────────────
  out('## 6. Live non-macro headline leaks blocked in v10 + positive controls preserved');
  out();
  const noiseCases: { group: string; title: string; body?: string; assertV10: (got: string[]) => boolean; expect: string }[] = [
    { group: 'live-leak-cuba-trivia', title: 'The US Struck Cuba. Stocks Rose In The Week After 11 Of 16 Past Strikes',
      assertV10: got => got.length === 0, expect: '[] (blocks fake risk_on)' },
    { group: 'live-leak-chipotle', title: 'Chipotle Made Long-Term Investors a Fortune but the Last 5 Years Tell a Different Story',
      body: 'Stocks rise as optimism grows across consumer chains.',
      assertV10: got => got.length === 0, expect: '[] (blocks single-stock retrospective)' },
    { group: 'live-positive-strikes', title: 'US stocks fall after 3 of 4 strikes hit oil facilities',
      assertV10: got => got.includes('risk_sentiment:risk_off'), expect: 'keeps risk_sentiment:risk_off' },
    { group: 'live-positive-cuba', title: 'US strikes Cuba, sparking global market turmoil and safe-haven demand',
      assertV10: got => got.includes('risk_sentiment:risk_off'), expect: 'keeps risk_sentiment:risk_off' },
    { group: 'live-positive-earnings', title: 'Apple earnings beat estimates as iPhone revenue climbs',
      assertV10: got => got.includes('earnings:positive'), expect: 'keeps earnings:positive' },
    { group: 'live-positive-cpi', title: 'US CPI rises 0.4% in May',
      assertV10: got => got.includes('inflation:high'), expect: 'keeps inflation:high' },
  ];
  const noiseTable = noiseCases.map(c => {
    const text = articleText(c.title, c.body);
    const v9Got = classifyHeadline(text, classifierOptions(FORECAST_V9_POLICY)).map(label);
    const v10Got = classifyHeadline(text, { ...classifierOptions(FORECAST_V10_POLICY), title: c.title }).map(label);
    invariant(`classifier [${c.group}]`, c.assertV10(v10Got), `v9=[${v9Got.join(', ')}], v10=[${v10Got.join(', ')}]`);
    return [c.group, c.title.slice(0, 52), v9Got.join(', ') || '[]', v10Got.join(', ') || '[]', c.expect];
  });
  table(['group', 'headline', 'v9', 'v10', 'expected v10'], noiseTable);

  // ── 7. (f) Golden headline parity (v7 / v8 / v9 / v10) ──────────────────────────────────────
  out('## 7. Golden headline parity (v7 / v8 / v9 / v10)');
  out();
  const goldenStats = [FORECAST_V7_POLICY, FORECAST_V8_POLICY, FORECAST_V9_POLICY, FORECAST_V10_POLICY].map(policy => ({
    policy, ...classifierScores(policy),
  }));
  const v9v10ExactParity = goldenStats[2].perCase.every((row, i) => JSON.stringify(row) === JSON.stringify(goldenStats[3].perCase[i]));
  table(['policy', 'cases', 'true pos', 'false pos', 'missed', 'flips', 'precision', 'recall'],
    goldenStats.map(r => [r.policy.id, golden.length, r.tp, r.fp, r.fn, r.flips, r.precision.toFixed(3), r.recall.toFixed(3)]));
  invariant('v7 golden baseline pinned (29 tp, 0 fp, 0 flips)',
    goldenStats[0].tp === 29 && goldenStats[0].fp === 0 && goldenStats[0].flips === 0,
    `tp=${goldenStats[0].tp}, fp=${goldenStats[0].fp}, flips=${goldenStats[0].flips}`);
  invariant('v8 & v9 golden baselines unchanged (0 fp, 0 flips)',
    goldenStats[1].fp === 0 && goldenStats[1].flips === 0 && goldenStats[2].fp === 0 && goldenStats[2].flips === 0 && goldenStats[2].tp === goldenStats[1].tp,
    `v8 tp=${goldenStats[1].tp}, v9 tp=${goldenStats[2].tp}`);
  invariant('v10 exact per-headline parity with v9 on golden set (0 flips, 0 fp)',
    v9v10ExactParity && goldenStats[3].fp === 0 && goldenStats[3].flips === 0,
    `v10 tp=${goldenStats[3].tp}, fp=${goldenStats[3].fp}, flips=${goldenStats[3].flips}, exactParity=${v9v10ExactParity}`);

  // ── 8. Daily Pre-Trade Filter deskContext check (neutral-day visibility & ZN=F sign) ────────
  out('## 8. Daily Pre-Trade Filter deskContext verification');
  out();
  const selectedOneLeg = selectEventsAsOf([...oneLegDxyTape], asOf);
  const neutralDesk = buildDeskContext({
    symbol: 'US100', biasScore: 0, events: selectedOneLeg,
    marketMove: momentumMid[0].marketMove, calendar: [], calendarVerified: true, asOf,
  });
  invariant('deskContext keeps live DXY & ZN=F visible with neutral alignment when biasScore === 0',
    neutralDesk.tape.dxy.change === 0.3 && neutralDesk.tape.dxy.direction === 'strong' && neutralDesk.tape.dxy.alignment === 'neutral'
    && neutralDesk.tape.yields.source === 'ZN=F' && neutralDesk.tape.yields.direction === 'flat' && neutralDesk.tape.yields.alignment === 'neutral'
    && neutralDesk.room.positionPct === 50 && neutralDesk.eventRisk.status === 'clear',
    JSON.stringify(neutralDesk));

  // ── Summary ─────────────────────────────────────────────────────────────────────────────────
  out('## Invariant summary');
  out();
  table(['invariant', 'status', 'detail'], checkRows);
  const report = lines.join('\n') + '\n';
  if (outFile) {
    await mkdir(path.dirname(outFile), { recursive: true });
    await writeFile(outFile, report, 'utf8');
  }
  process.stdout.write(report);
  if (failures.length) {
    process.stderr.write(`\nFAILED (${failures.length}):\n- ${failures.join('\n- ')}\n`);
    process.exit(1);
  }
}

void main();
