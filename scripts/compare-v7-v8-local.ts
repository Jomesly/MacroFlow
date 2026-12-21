/**
 * Local A/B of the production forecast (v7) against this branch's v8 policy on identical inputs.
 * Deterministic by default: every section replays fixtures, so two runs print the same report.
 *
 *   npx tsx scripts/compare-v7-v8-local.ts                      fixtures only
 *   npx tsx scripts/compare-v7-v8-local.ts --zn                 + live ZN=F / ^TNX hourly retrieval (public Yahoo, no keys)
 *   npx tsx scripts/compare-v7-v8-local.ts --live=http://localhost:3000/api/bias   + running local app
 *   ... --out=.artifacts/compare-v7-v8.md                        also write the Markdown report
 *
 * Reads no credentials and prints none. Nothing is written anywhere unless --out is given.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import goldenCases from '../src/lib/__tests__/fixtures/headlines-golden.json';
import { releaseToEvent } from '../src/lib/api/calendar';
import { classifierOptions, classifyHeadline, createEventFromClassification } from '../src/lib/api/classifier';
import { fetchYahooHourly } from '../src/lib/api/intraday';
import { ALL_SYMBOLS } from '../src/lib/engine';
import { evidenceWeight, releaseSurpriseZ, scoreMarketForecast } from '../src/lib/forecast';
import { SURPRISE_DECAY, SURPRISE_NOISE_Z, SURPRISE_SHOCK_Z, surpriseWeight } from '../src/lib/freshness';
import { buildMacroInputs, completedVintageDate, vintageAvailableAt, type FredSnapshot } from '../src/lib/macro-context';
import { COUNTRY_NAMES } from '../src/lib/macro-coverage';
import { buildMarketEvents, type IntradayBar, type PriceDataset } from '../src/lib/market-evidence';
import { FORECAST_V7_POLICY, FORECAST_V8_POLICY, type ForecastPolicy } from '../src/lib/scoring-policy';
import { gradeSignal, MIN_SIGNAL_SCORE, type GradeCheckId } from '../src/lib/signal-grade';
import { assessSignalInputs } from '../src/lib/signal-inputs';
import { outcomeCostBps, resolveSignal } from '../src/lib/signals/resolve';
import type { BiasApiResponse, CalendarEvent, MacroEvent, SourceHealth } from '../src/lib/types';

const POLICIES = [FORECAST_V7_POLICY, FORECAST_V8_POLICY] as const;
const HOUR = 3_600_000;
const lines: string[] = [];
const out = (line = '') => lines.push(line);
const table = (head: string[], rows: (string | number)[][]) => {
  out(`| ${head.join(' | ')} |`);
  out(`|${head.map(() => '---').join('|')}|`);
  for (const row of rows) out(`| ${row.join(' | ')} |`);
  out();
};
const iso = (ms: number) => new Date(ms).toISOString();

// ── 1. Classifier precision / recall on the hand-labelled golden set ──────────────────────────

interface GoldenCase { source: string; publishedAt?: string | null; text: string; expect: string[] }
const golden = goldenCases as GoldenCase[];
const label = (r: { category: string; value: string; symbol?: string }) => [r.category, r.value, r.symbol].filter(Boolean).join(':');
const channel = (key: string) => key.split(':').filter((_, i) => i !== 1).join(':');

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

// ── shared fixture inputs ─────────────────────────────────────────────────────────────────────

const monthly = (values: number[], from: string) => values.map((value, i) => {
  const start = new Date(from);
  return { date: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - i, 1)).toISOString().slice(0, 10), value: String(value) };
});

/** A complete, current FRED vintage for `asOf` (same values for both policies). */
function fredSnapshot(asOf: string): FredSnapshot {
  const vintageDate = completedVintageDate(asOf);
  const rateDate = iso(Date.parse(asOf) - 2 * 86_400_000).slice(0, 10);
  // Monthly series are published with about a month's lag: latest observation is last month's.
  const at = new Date(asOf);
  const latest = iso(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - 1, 1)).slice(0, 10);
  return { schemaVersion: 1, vintageDate, availableAt: vintageAvailableAt(vintageDate), failedSeries: [], series: {
    CPIAUCSL: monthly([313, 312, 311, 310, 307, 304, 301], latest),
    PAYEMS: monthly([160600, 160500, 160400, 160300, 160000, 159700, 159400], latest),
    UNRATE: monthly([4.3, 4.2, 4.1, 4], latest),
    GDPC1: [{ date: '2026-07-01', value: '23000' }, { date: '2026-04-01', value: '22900' }],
    RSXFS: monthly([700, 699, 698, 697], latest),
    DGS2: [{ date: rateDate, value: '3.5' }], DFF: [{ date: rateDate, value: '4.5' }],
  } } as FredSnapshot;
}

function healthySources(overrides: SourceHealth = {}): SourceHealth {
  const domestic = Object.fromEntries(Object.keys(COUNTRY_NAMES).filter(c => c !== 'US').map(c => [`domestic_${c}`, 'ok']));
  return { finnhub: 'ok', rss: 'ok', market_data: 'ok', fred: 'ok', calendar_archive: 'ok', economic_calendar: 'ok', ...domestic, ...overrides } as SourceHealth;
}

const calendarRow = (id: string, time: string, impact: CalendarEvent['impact'] = 'medium'): CalendarEvent =>
  ({ id, title: id, currency: 'USD', time, impact, forecast: null, previous: null, actual: null, affects: [] });

/** Hourly bars with a linear path from `from` to `to`, skipping hours `closed` says the market is shut. */
function bars(start: number, hours: number, from: number, to: number, closed: (openMs: number) => boolean = () => false): IntradayBar[] {
  const rows: IntradayBar[] = [];
  for (let h = 0; h < hours; h++) {
    const openMs = start + h * HOUR;
    if (closed(openMs)) continue;
    const open = from + (to - from) * (h / hours), close = from + (to - from) * ((h + 1) / hours);
    rows.push({ openTime: iso(openMs), closeTime: iso(openMs + HOUR), open, close, high: Math.max(open, close) * 1.0002, low: Math.min(open, close) * 0.9998 });
  }
  return rows;
}
const dataset = (instrument: string, rows: IntradayBar[]): PriceDataset =>
  ({ schemaVersion: 1, instrument, provider: 'fixture', intervalMinutes: 60, fetchedAt: rows.at(-1)?.closeTime ?? '', bars: rows });
/** Cash ^TNX prints only in the US session (about 13:00–21:00 UTC); ZN=F pauses 22:00–23:00 UTC. */
const cashClosed = (ms: number) => { const h = new Date(ms).getUTCHours(); return h < 13 || h >= 21; };
const futuresClosed = (ms: number) => new Date(ms).getUTCHours() === 22;

// ── 2. Signal volume: replay of the captured live headlines, every hour, all 12 markets ───────

function signalVolume(policy: ForecastPolicy) {
  const timed = golden.filter(item => item.publishedAt);
  const times = timed.map(item => Date.parse(item.publishedAt!));
  const first = Math.ceil(Math.min(...times) / HOUR) * HOUR, last = Math.ceil(Math.max(...times) / HOUR) * HOUR;
  const options = classifierOptions(policy);
  const news = timed.flatMap(item => classifyHeadline(item.text, options)
    .map(result => ({ ...createEventFromClassification(result, item.source, undefined, item.publishedAt!), id: `${item.source}:${item.publishedAt}:${label(result)}` })));
  const counts: Record<GradeCheckId | 'A' | 'B' | 'oneFromB' | 'directional' | 'marketHours' | 'recapsHidden', number> =
    { fresh_news: 0, macro_match: 0, two_sources: 0, agreement: 0, market_confirms: 0, no_event_risk: 0, healthy_inputs: 0, room_to_run: 0,
      A: 0, B: 0, oneFromB: 0, directional: 0, marketHours: 0, recapsHidden: 0 };
  for (let at = first; at <= last; at += HOUR) {
    const asOf = iso(at);
    const macro = buildMacroInputs(fredSnapshot(asOf), asOf);
    const events = [...news.filter(event => Date.parse(event.timestamp) <= at), ...macro.events];
    for (const result of scoreMarketForecast(events, macro.context, asOf, undefined, policy)) {
      counts.marketHours++;
      counts.recapsHidden += result.forecast?.priceRecaps?.length ?? 0;
      if (result.direction !== 'neutral') counts.directional++;
      // Health and calendar are held identical (healthy, verified) so only scoring differs.
      const graded = gradeSignal(result, { asOf, calendar: [], inputsHealthy: true, calendarVerified: true, policy });
      for (const check of graded.checks) if (check.passed) counts[check.id]++;
      if (graded.grade !== 'none') counts[graded.grade]++;
      // Directional, strong enough, and every required check passed: one confirmation away from B.
      const required = graded.checks.filter(check => !['two_sources', 'market_confirms'].includes(check.id));
      if (Math.abs(result.biasScore) >= MIN_SIGNAL_SCORE && result.direction !== 'neutral' && required.every(check => check.passed)) counts.oneFromB++;
    }
  }
  return { counts, hours: (last - first) / HOUR + 1, headlines: timed.length, scoredEvents: news.length };
}

// ── 3. Scenarios ───────────────────────────────────────────────────────────────────────────────

const marketSets = (policy: ForecastPolicy, sets: { DXY: PriceDataset; US10Y: PriceDataset; ZN: PriceDataset }) =>
  policy.yieldSource === 'futures' ? sets : { DXY: sets.DXY, US10Y: sets.US10Y };

/** (a) A live yield read through the London and Asia sessions, plus the ZN roll-gap guard. */
function yieldCoverage() {
  const dayStart = Date.parse('2026-12-15T00:00:00.000Z'); // a Tuesday
  const start = dayStart - 2 * 86_400_000;
  const sets = {
    US10Y: dataset('US10Y', bars(start, 72, 4.10, 4.16, cashClosed)),
    ZN: dataset('ZN', bars(start, 72, 110.4, 110.0, futuresClosed)),
    DXY: dataset('DXY', bars(start, 72, 99.0, 99.4, futuresClosed)),
  };
  const hours = Array.from({ length: 24 }, (_, h) => dayStart + h * HOUR + 30 * 60_000);
  const covered = (policy: ForecastPolicy, session: (hour: number) => boolean) => hours.filter(at => session(new Date(at).getUTCHours())
    && buildMarketEvents(marketSets(policy, sets), iso(at), { baseline: policy.marketBaseline }).some(event => event.seriesId === 'US10Y')).length;
  const asia = (h: number) => h < 7, london = (h: number) => h >= 7 && h < 13, all = () => true;
  const asOf = '2026-12-15T08:30:00.000Z';
  const london830 = POLICIES.map(policy => buildMarketEvents(marketSets(policy, sets), asOf, { baseline: policy.marketBaseline }).map(event => event.title));
  // A contract roll: every ZN bar from `rollAt` on is 2.5% higher, so one hourly close-to-close jumps 2.5%.
  const rolled = (rollAt: string) => dataset('ZN', sets.ZN.bars.map(bar => bar.openTime >= rollAt
    ? { ...bar, open: bar.open * 1.025, close: bar.close * 1.025, high: bar.high * 1.025, low: bar.low * 1.025 } : bar));
  const rollEvents = buildMarketEvents({ ...sets, ZN: rolled('2026-12-15T05:00:00.000Z') }, asOf, { baseline: 'rolling-6h' }).map(event => event.title);
  const rollFallback = buildMarketEvents({ ...sets, ZN: rolled('2026-12-15T13:00:00.000Z') }, '2026-12-15T16:30:00.000Z', { baseline: 'rolling-6h' })
    .map(event => event.title);
  return {
    coverage: POLICIES.map(policy => ({ policy: policy.id, asia: covered(policy, asia), london: covered(policy, london), all: covered(policy, all) })),
    london830, rollEvents, rollFallback,
  };
}

/** (b) Friday after the week's last release: is the next four hours verified empty? */
function fridayCalendar() {
  const asOf = '2026-12-18T17:00:00.000Z';
  const events = [calendarRow('Mon PMI', '2026-12-14T14:45:00.000Z'), calendarRow('Wed CPI', '2026-12-16T13:30:00.000Z', 'high'),
    calendarRow('Fri UoM', '2026-12-18T15:00:00.000Z')];
  return POLICIES.map(policy => {
    const quality = assessSignalInputs({ asOf, cachedAt: asOf, source: 'live', sourceHealth: healthySources(),
      context: buildMacroInputs(fredSnapshot(asOf), asOf).context, calendarEvidence: { fetchedAt: asOf, archiveStatus: 'ok', events }, symbol: 'EURUSD', policy });
    return { policy: policy.id, verified: quality.calendarVerified, issue: quality.calendarIssue ?? '—' };
  });
}

/** (c) One market-specific feed fails. */
function scopedOutage() {
  const asOf = '2026-12-16T10:00:00.000Z';
  const context = buildMacroInputs(fredSnapshot(asOf), asOf).context;
  const calendarEvidence = { fetchedAt: asOf, archiveStatus: 'ok' as const, events: [calendarRow('later', '2026-12-17T13:30:00.000Z')] };
  return POLICIES.map(policy => {
    const healthy = ALL_SYMBOLS.filter(symbol => assessSignalInputs({ asOf, cachedAt: asOf, source: 'live', sourceHealth: healthySources({ feed_coindesk: 'failed' }),
      context, calendarEvidence, symbol, policy }).inputsHealthy);
    return { policy: policy.id, healthy: healthy.length, paused: ALL_SYMBOLS.filter(symbol => !healthy.includes(symbol)).join(', ') || '—' };
  });
}

/** (d) In-line prints versus genuine shocks. */
function surprises() {
  const asOf = '2026-12-16T14:00:00.000Z', time = '2026-12-16 13:30:00';
  const cases = [
    { event: 'Unemployment Claims', actual: 221, estimate: 220 },
    { event: 'Retail Sales m/m', actual: 0.5, estimate: 0.4 },
    { event: 'CPI m/m', actual: 0.3, estimate: 0.2 },
    { event: 'CPI m/m', actual: 0.4, estimate: 0.2 },
  ];
  const context = buildMacroInputs(fredSnapshot(asOf), asOf).context;
  return cases.flatMap(item => {
    const base = releaseToEvent({ event: item.event, country: 'US', time, actual: item.actual, estimate: item.estimate, impact: 'high' }, asOf, 'fixture');
    if (!base) return [];
    const event: MacroEvent = { ...base, releaseEvidence: { actual: item.actual, estimate: item.estimate, consensusFirstSeenAt: '2026-12-10T00:00:00.000Z', releasedAt: base.timestamp } };
    const scores = POLICIES.map(policy => scoreMarketForecast([event], context, asOf, 'EURUSD', policy)[0].biasScore);
    return [{ release: `${item.event} ${item.actual} vs ${item.estimate}`, z: releaseSurpriseZ(event) ?? 'n/a',
      v8Multiplier: `${surpriseWeight(releaseSurpriseZ(event))}x`,
      v7Weight: evidenceWeight(event, asOf, FORECAST_V7_POLICY).toFixed(2), v8Weight: evidenceWeight(event, asOf, FORECAST_V8_POLICY).toFixed(2),
      v7: scores[0], v8: scores[1] }];
  });
}

/** (e) A recap of gold's own move versus a policy catalyst; slow trends as a weak prior. */
function recapsAndTrends() {
  const asOf = '2026-12-16T10:00:00.000Z', published = '2026-12-16T09:30:00.000Z';
  const macro = buildMacroInputs(fredSnapshot(asOf), asOf);
  const headlines = (policy: ForecastPolicy, texts: [string, string][]) => texts.flatMap(([text, source]) =>
    classifyHeadline(text, classifierOptions(policy)).map(result => createEventFromClassification(result, source, undefined, published)));
  const recap: [string, string] = ['Gold rallies to a fresh record high as buyers pile in', 'fxstreet'];
  const fed: [string, string] = ['Fed signals rate cuts are coming as inflation cools', 'InvestingLive'];
  return POLICIES.map(policy => {
    const onlyRecap = scoreMarketForecast(headlines(policy, [recap]), macro.context, asOf, 'XAUUSD', policy)[0];
    const withFed = scoreMarketForecast(headlines(policy, [recap, fed]), macro.context, asOf, 'XAUUSD', policy)[0];
    const trendOnly = scoreMarketForecast(macro.events, macro.context, asOf, undefined, policy);
    return { policy: policy.id, recap: onlyRecap.biasScore, recapShown: onlyRecap.forecast?.priceRecaps?.length ?? 0, withFed: withFed.biasScore, trendOnly: (trendOnly.reduce((sum, r) => sum + Math.abs(r.biasScore), 0) / trendOnly.length).toFixed(1) };
  });
}

/** (f) What a recorded row is worth after costs, and how far it ran each way. */
function outcomes() {
  const issuedAt = '2026-12-16T10:05:00.000Z';
  const prices = [2000, 1999.2, 1998.9, 2000.9, 2000.4];
  const rows: IntradayBar[] = prices.slice(0, -1).map((open, i) => ({ openTime: iso(Date.parse('2026-12-16T11:00:00.000Z') + i * HOUR),
    closeTime: iso(Date.parse('2026-12-16T12:00:00.000Z') + i * HOUR), open, close: prices[i + 1],
    high: Math.max(open, prices[i + 1]) + 0.3, low: Math.min(open, prices[i + 1]) - 0.3 }));
  return POLICIES.map(policy => {
    const cost = outcomeCostBps('XAUUSD', policy.version);
    const result = resolveSignal({ issuedAt, side: 'long' }, rows, '2026-12-16T18:00:00.000Z', { costBps: cost, extended: true });
    return { policy: policy.id, cost, outcome: result.outcome, returnBps: result.returnBps, gross: result.grossReturnBps, mae: result.maeBps, mfe: result.mfeBps };
  });
}

// ── 4. Optional live checks ────────────────────────────────────────────────────────────────────

async function liveZn() {
  const asOf = new Date().toISOString();
  const [zn, tnx] = await Promise.allSettled([fetchYahooHourly('ZN', 'ZN=F', '5d'), fetchYahooHourly('US10Y', '^TNX', '5d')]);
  const describe = (result: PromiseSettledResult<PriceDataset>) => result.status === 'rejected'
    ? { bars: 0, lastClose: 'fetch failed', ageHours: 'n/a' }
    : { bars: result.value.bars.length, lastClose: result.value.bars.at(-1)?.closeTime ?? 'none',
      ageHours: result.value.bars.length ? ((Date.parse(asOf) - Date.parse(result.value.bars.at(-1)!.closeTime)) / HOUR).toFixed(1) : 'n/a' };
  const datasets = { ...(zn.status === 'fulfilled' ? { ZN: zn.value } : {}), ...(tnx.status === 'fulfilled' ? { US10Y: tnx.value } : {}) };
  const v8 = buildMarketEvents(datasets, asOf, { baseline: 'rolling-6h' }).find(event => event.seriesId === 'US10Y');
  const v7 = buildMarketEvents(tnx.status === 'fulfilled' ? { US10Y: tnx.value } : {}, asOf).find(event => event.seriesId === 'US10Y');
  return { asOf, zn: describe(zn), tnx: describe(tnx), v7: v7?.title ?? 'no yield read (cash index stale or closed)', v8: v8?.title ?? 'no yield read' };
}

async function liveApp(url: string) {
  const endpoint = new URL(url);
  if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('--live must be an http(s) URL');
  const response = await fetch(endpoint, { signal: AbortSignal.timeout(90_000), cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json() as BiasApiResponse;
  const results = body.data ?? [];
  const passed = (id: GradeCheckId) => results.filter(result => result.grade?.checks.some(check => check.id === id && check.passed)).length;
  return {
    model: results[0]?.forecast?.modelVersion ?? 'unknown', markets: results.length, source: body.source, stale: !!body.stale,
    grades: { A: results.filter(r => r.grade?.grade === 'A').length, B: results.filter(r => r.grade?.grade === 'B').length },
    checks: (['fresh_news', 'two_sources', 'macro_match', 'agreement', 'market_confirms', 'no_event_risk', 'healthy_inputs'] as GradeCheckId[]).map(id => `${id} ${passed(id)}`),
    priceRecaps: results.reduce((sum, r) => sum + (r.forecast?.priceRecaps?.length ?? 0), 0),
    yields: results.flatMap(r => r.events).find(event => event.category === 'yields' && event.evidenceType === 'market')?.title ?? 'none scored',
    failedSources: Object.entries(body.sourceHealth ?? {}).filter(([, status]) => status === 'failed').map(([name]) => name),
  };
}

// ── report ─────────────────────────────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const liveUrl = args.find(arg => arg.startsWith('--live='))?.slice(7);
  const outFile = args.find(arg => arg.startsWith('--out='))?.slice(6);

  out('# MacroFlow v7 (production) vs v8 (branch): local comparison');
  out();
  out(`v7 = \`${FORECAST_V7_POLICY.version}\`, v8 = \`${FORECAST_V8_POLICY.version}\`. Same inputs for both unless stated.`);
  out();

  out('## 1. Classifier (hand-labelled golden set)');
  out();
  const cls = POLICIES.map(policy => ({ policy, ...classifierScores(policy) }));
  table(['policy', 'cases', 'true pos', 'false pos', 'missed', 'direction flips', 'precision', 'recall'],
    cls.map(r => [r.policy.id, golden.length, r.tp, r.fp, r.fn, r.flips, r.precision.toFixed(3), r.recall.toFixed(3)]));

  out('## 2. Signal volume (captured live headlines replayed hourly, 12 markets)');
  out();
  const volume = POLICIES.map(policy => ({ policy, ...signalVolume(policy) }));
  out(`${volume[0].headlines} timestamped headlines, ${volume[0].hours} hourly evaluations x 12 markets = ${volume[0].counts.marketHours} market-hours. `
    + 'Inputs are held healthy and the calendar verified for both, so only scoring differs. No price fixtures here, so market_confirms (and grade A) cannot pass in this replay; see 3a.');
  out();
  const v = volume.map(r => r.counts);
  table(['metric (market-hours)', 'v7', 'v8', 'change'], ([
    ['classified headline events', volume[0].scoredEvents, volume[1].scoredEvents],
    ['directional bias', v[0].directional, v[1].directional],
    ['fresh_news passes', v[0].fresh_news, v[1].fresh_news],
    ['two_sources passes', v[0].two_sources, v[1].two_sources],
    ['agreement passes', v[0].agreement, v[1].agreement],
    ['macro_match passes', v[0].macro_match, v[1].macro_match],
    ['all required checks pass, score >= 30 (B with one confirmation)', v[0].oneFromB, v[1].oneFromB],
    ['grade A', v[0].A, v[1].A],
    ['grade B', v[0].B, v[1].B],
    ['price recaps shown, not scored', v[0].recapsHidden, v[1].recapsHidden],
  ] as [string, number, number][]).map(([name, a, b]) => [name, a, b, b - a >= 0 ? `+${b - a}` : `${b - a}`]));

  out('## 3. Scenarios');
  out();
  const y = yieldCoverage();
  out('### a. Yield read by session (Tuesday, hourly at :30; fixture bars with real trading hours)');
  out();
  table(['policy', 'Asia 00-07 UTC', 'London 07-13 UTC', 'whole day'], y.coverage.map(r => [r.policy, `${r.asia}/7`, `${r.london}/6`, `${r.all}/24`]));
  out(`London 08:30 UTC market events, v7: ${y.london830[0].join('; ') || 'none'}`);
  out();
  out(`London 08:30 UTC market events, v8: ${y.london830[1].join('; ') || 'none'}`);
  out();
  out(`ZN=F roll jump (+2.5% in one hour) inside the window at 08:30, v8: ${y.rollEvents.join('; ') || 'none'} (futures rejected; cash index closed, so no yield read rather than a false one)`);
  out();
  out(`ZN=F roll jump inside the window during the US session (16:30 UTC), v8: ${y.rollFallback.join('; ') || 'none'} (falls back to ^TNX)`);
  out();

  out('### b. Friday 17:00 UTC, after the week\'s last release');
  out();
  table(['policy', 'calendar verified', 'issue'], fridayCalendar().map(r => [r.policy, r.verified ? 'yes' : 'no', r.issue]));

  out('### c. CoinDesk feed outage');
  out();
  table(['policy', 'markets allowed to signal', 'paused'], scopedOutage().map(r => [r.policy, `${r.healthy}/12`, r.paused]));

  out('### d. Release surprises (EURUSD, 30 min after release)');
  out();
  table(['release', 'z', 'v8 size multiplier', 'v7 weight', 'v8 weight (multiplier x 30-min decay)', 'v7 score', 'v8 score'], surprises().map(r => [r.release, r.z, r.v8Multiplier, r.v7Weight, r.v8Weight, r.v7, r.v8]));
  out(`v8 multiplier: 0 below |z| ${SURPRISE_NOISE_Z}, 1x up to |z| ${SURPRISE_SHOCK_Z}, 1.5x above. Weight also includes the ${SURPRISE_DECAY.halfLifeHours} h surprise half-life (30 min = 0.93), so 1.5x shows as 1.40.`);
  out('ForexFactory prints CPI to one decimal, so the smallest possible CPI miss is 1 sigma; an in-line CPI print is z = 0.');
  out();

  out('### e. Price recap vs catalyst (XAUUSD), and slow FRED trends alone (all 12 markets)');
  out();
  table(['policy', 'recap only', 'recaps shown', 'recap + Fed cut signal', 'FRED trends only: mean abs score'],
    recapsAndTrends().map(r => [r.policy, r.recap, r.recapShown, r.withFed, r.trendOnly]));

  out('### f. Outcome of one XAUUSD long (entry 2000.0, exit 2000.4)');
  out();
  table(['policy', 'cost bps', 'outcome', 'return bps', 'gross bps', 'MAE bps', 'MFE bps'],
    outcomes().map(r => [r.policy, r.cost, r.outcome, r.returnBps ?? 'n/a', r.gross ?? 'n/a', r.mae ?? 'n/a', r.mfe ?? 'n/a']));
  out('v7 rows keep gross scoring (cost 0), so the existing track record keeps one meaning. Extended fields reach the database only with MACROFLOW_EXTENDED_OUTCOMES=true.');
  out();

  if (args.includes('--zn')) {
    out('## 4. Live ZN=F / ^TNX hourly retrieval (Yahoo, no keys)');
    out();
    try {
      const zn = await liveZn();
      table(['series', 'bars (5d)', 'last bar close', 'age h'], [['ZN=F', zn.zn.bars, zn.zn.lastClose, zn.zn.ageHours], ['^TNX', zn.tnx.bars, zn.tnx.lastClose, zn.tnx.ageHours]]);
      out(`At ${zn.asOf}: v7 yield read: ${zn.v7}; v8 yield read: ${zn.v8}`);
    } catch (error) { out(`Live ZN check failed: ${error instanceof Error ? error.message : 'unknown error'}`); }
    out();
  }
  if (liveUrl) {
    out('## 5. Running local app');
    out();
    try {
      const app = await liveApp(liveUrl);
      out(`model \`${app.model}\`, ${app.markets} markets, source ${app.source}${app.stale ? ' (stale)' : ''}; grades A ${app.grades.A}, B ${app.grades.B}; `
        + `checks passed: ${app.checks.join(', ')}; price recaps shown ${app.priceRecaps}; yield read: ${app.yields}; failed sources: ${app.failedSources.join(', ') || 'none'}`);
    } catch (error) { out(`Live app check failed: ${error instanceof Error ? error.message : 'unknown error'}`); }
    out();
  }

  const report = lines.join('\n');
  console.log(report);
  if (outFile) {
    const target = path.resolve(outFile);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, report + '\n');
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : 'Comparison failed.'); process.exitCode = 1; });
