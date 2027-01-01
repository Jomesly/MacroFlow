'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, Check, Copy, Minus, X } from '@phosphor-icons/react';
import { formatCountdown, type DeskTapeLeg } from '@/lib/desk-context';
import { formatDeskBrief } from '@/lib/desk-brief';
import type { DeskWireResponse } from '@/lib/desk-wire-types';
import { policyForVersion } from '@/lib/scoring-policy';
import { PROVEN_MIN_DAYS, PROVEN_MIN_LOWER_BOUND, PROVEN_MIN_SIGNALS, type TrackRecordResponse } from '@/lib/signals/track-record';
import type { AssetSymbol, BiasApiResponse, BiasResult } from '@/lib/types';
import { consistentBiasReading } from '@/lib/bias-reading';
import { referenceCharts } from '@/lib/market/instruments';
import { directionLabel, marketSymbols, signed } from '@/lib/market/symbols';
import { marketIsOpen } from '@/lib/marketIsOpen';
import { marketFeatures } from '@/lib/market/features';
import { useMarketResource } from './useMarketResource';
import { useMarketClock } from './useMarketClock';
import { biasWord, convictionLabel, factorCounts, marketFactors, signalCallBadge } from '@/lib/market-factors';
import FactorList from './FactorList';
import { MarketBiasAxis, MarketBiasHistory, MarketDrivers, MarketMethodology } from './MarketAnalysis';
import EconomicCalendar from './EconomicCalendar';
import MacroContext from './MacroContext';
import DeskWirePanel from './DeskWirePanel';
import PanelErrorBoundary from './PanelErrorBoundary';

function formatTapeValue(leg: DeskTapeLeg): string {
  if (leg.change === null || leg.direction === 'unavailable') return 'Unavailable';
  const sign = leg.change > 0 ? '+' : '';
  return `${sign}${leg.change.toFixed(2)}${leg.unit}`;
}

function formatTapeMeta(leg: DeskTapeLeg, windowLabel: string): string {
  if (leg.direction === 'unavailable') return `No completed ${windowLabel} reading`;
  const dirLabel = leg.direction.charAt(0).toUpperCase() + leg.direction.slice(1);
  const alignLabel = leg.alignment === 'supports' ? 'supports lean' : leg.alignment === 'opposes' ? 'opposes lean' : 'neutral to lean';
  return `${dirLabel} · ${alignLabel}`;
}

async function copyBriefToClipboard(params: {
  data: BiasResult;
  deskWire: DeskWireResponse | null;
  deskWireError: boolean;
  outdated: boolean;
}): Promise<boolean> {
  const clickNowMs = Date.now();
  const forecastExpiresMs = params.data.forecast ? Date.parse(params.data.forecast.expiresAt) : NaN;
  const clickOutdated =
    params.outdated || (Number.isFinite(forecastExpiresMs) && clickNowMs > forecastExpiresMs);
  const text = formatDeskBrief({
    ...params,
    nowMs: clickNowMs,
    outdated: clickOutdated,
  });
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback below.
  }

  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const helper = document.createElement('textarea');
  helper.value = text;
  helper.setAttribute('readonly', '');
  helper.style.position = 'fixed';
  helper.style.opacity = '0';
  helper.style.pointerEvents = 'none';
  try {
    document.body.appendChild(helper);
    helper.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    helper.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}

export default function MarketDetailPage({ symbol }: { symbol: AssetSymbol }) {
  const [technicalSide, setTechnicalSide] = useState('none');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const copyResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { data: response, loading, error, refresh } = useMarketResource<BiasApiResponse>(`/api/bias?symbol=${symbol}`, 300_000, 'no-store');
  const now = useMarketClock();
  const { data: trackRecord } = useMarketResource<TrackRecordResponse>('/api/signals/track-record', 900_000);
  const {
    data: deskWire,
    loading: deskWireLoading,
    error: deskWireError,
    refresh: refreshDeskWire,
  } = useMarketResource<DeskWireResponse>(`/api/desk-wire?symbol=${symbol}`, 300_000);

  useEffect(() => {
    return () => {
      if (copyResetTimer.current) clearTimeout(copyResetTimer.current);
    };
  }, []);
  const data = response?.data.map(consistentBiasReading).find((entry) => entry.symbol === symbol);
  const reference = referenceCharts[symbol];
  const degraded = response?.sourceHealth && Object.values(response.sourceHealth).some((status) => status === 'failed');
  const expiresMs = data?.forecast ? Date.parse(data.forecast.expiresAt) : NaN;
  const expired = !!now && Number.isFinite(expiresMs) && now > expiresMs;
  const outdated = !!error || !!response?.stale || expired;
  const tone = data?.direction.includes('bullish') ? 'positive' : data?.direction.includes('bearish') ? 'negative' : 'neutral';
  const counts = data ? factorCounts(data) : { bullish: 0, bearish: 0 };
  const DirectionIcon = tone === 'positive' ? ArrowUpRight : tone === 'negative' ? ArrowDownRight : Minus;
  const policy = data?.forecast ? policyForVersion(data.forecast.modelVersion) : null;
  const isV10 = policy?.id === 'v10';
  const tapeWindow = policy?.marketBaseline === 'prior-utc-day' ? 'prior UTC day' : '6h';
  const desk = data?.forecast?.deskContext;
  const matchedTrackRecord = trackRecord && data?.forecast?.modelVersion && trackRecord.version === data.forecast.modelVersion
    ? trackRecord
    : null;
  const countdownNowMs = now || (data?.forecast ? Date.parse(data.forecast.issuedAt) : 0);
  const callBadge = data?.grade
    ? (outdated ? 'Outdated read · refresh before trading' : signalCallBadge(data.grade))
    : null;

  const handleCopyBrief = async () => {
    if (!data) return;
    const ok = await copyBriefToClipboard({
      data,
      deskWire,
      deskWireError,
      outdated,
    });
    if (copyResetTimer.current) clearTimeout(copyResetTimer.current);
    setCopyState(ok ? 'copied' : 'error');
    if (ok) {
      copyResetTimer.current = setTimeout(() => {
        setCopyState('idle');
        copyResetTimer.current = null;
      }, 2500);
    }
  };
  return (
    <div className={`market-research research-tone-${tone}`} data-conviction={data?.conviction}>
      <header className="research-navigation">
        <Link href="/" className="research-back">Back to markets</Link>
        <span>MacroFlow</span>
      </header>
      <nav className="research-markets" aria-label="Choose a market">
        {marketSymbols.map((market) => <Link key={market} href={`/markets/${market}`} aria-current={market === symbol ? 'page' : undefined} title={referenceCharts[market].name}>{market}</Link>)}
      </nav>
      <main id="main-content">
        {error && <p role="alert" className="research-notice">Analysis could not be refreshed. {data ? 'The last successful read is shown below and may be outdated.' : 'Try refreshing the analysis.'}</p>}
        <div className="research-hero">
          <header className="research-heading">
            <div><h1>{symbol}</h1><p>{reference.name}</p></div>
            <div className="research-heading-actions">
              <button
                type="button"
                className="research-action-secondary"
                onClick={() => void handleCopyBrief()}
                disabled={!data}
              >
                {copyState === 'copied'
                  ? <><Check size={16} weight="bold" aria-hidden="true" /><span>Copied</span></>
                  : <><Copy size={16} weight="bold" aria-hidden="true" /><span>Copy desk brief</span></>}
              </button>
              <button type="button" className="research-action" onClick={() => void refresh()} disabled={loading}>{loading ? 'Updating analysis' : 'Refresh analysis'}</button>
              <span className="sr-only" aria-live="polite">
                {copyState === 'copied'
                  ? 'Desk brief copied to clipboard.'
                  : copyState === 'error'
                    ? 'Could not copy desk brief. Clipboard permission was blocked.'
                    : ''}
              </span>
            </div>
          </header>
          {copyState === 'error' && (
            <p className="research-copy-error" aria-live="polite">
              Could not copy desk brief. Check browser clipboard permissions and try again.
            </p>
          )}
          {data && <section className="research-read" aria-label="Current market bias">
            <div className="research-bias">
              <p>{data.forecast ? 'News and macro bias / next 4h' : 'Macro bias strength'}</p>
              {data.forecast
                ? <strong>{biasWord(data.direction)}</strong>
                : <strong aria-label={`${signed(data.biasPercent)}% macro bias strength`}>{signed(data.biasPercent)}<span>%</span></strong>}
              <p className="research-direction"><DirectionIcon size={24} weight="bold" aria-hidden="true" />{data.forecast ? (outdated && data.grade ? 'Outdated read' : convictionLabel(data)) : directionLabel(data.direction)}</p>
            </div>
            <div className="research-assessment">
              <p>{data.forecast ? data.forecast.summary : data.direction === 'neutral' ? 'No dominant fundamental direction in this read.' : `The scored evidence is ${directionLabel(data.direction)} with ${data.conviction} conviction.`}</p>
              <p className="research-note">{data.forecast ? 'These are the news and macro factors that may move this chart. Price action is not scored: use the bias to filter your technical setups, and trade it when your chart agrees.' : 'The percentage measures directional macro strength, not a win probability. High conviction requires at least 50% magnitude plus supporting evidence and market confirmation.'}</p>
              <dl>
                <div><dt>Strength</dt><dd>{data.direction === 'neutral' ? '—' : `${Math.abs(Math.round(data.biasPercent))}%`}</dd></div>
                <div><dt>Conviction</dt><dd>{callBadge ?? data.conviction}</dd></div>
                <div><dt>Drivers</dt><dd>{counts.bullish} bullish / {counts.bearish} bearish</dd></div>
                <div><dt>News sources</dt><dd>{data.forecast?.sourceCount ?? '—'}</dd></div>
                <div><dt>Session</dt><dd>{marketIsOpen(symbol, new Date(now)) ? 'Market open' : 'Market closed'}</dd></div>
              </dl>
            </div>
            {data.forecast ? <FactorList factors={marketFactors(data, 8)} detailed now={now} /> : <MarketBiasAxis data={data} />}
          </section>}
        </div>
        {loading && !response && <div className="research-loading" role="status"><span>Loading {symbol} analysis</span><div /><div /><div /></div>}
        {!loading && !data && <p className="research-empty">Analysis for {symbol} is unavailable. Use Refresh analysis to try again, or choose another market.</p>}
        {data && <>
          <div className="research-freshness" aria-live="polite">
            <p>Calculated <time dateTime={data.lastUpdated}>{new Date(data.lastUpdated).toLocaleString()}</time></p>
            <p>Source mode: {response!.source}. {outdated ? 'Outdated read.' : 'Latest available read.'}{degraded && ' Some providers are unavailable.'}{response!.source === 'baseline' && ' Baseline inputs; live confirmation is unavailable.'}</p>
            <p>Inputs fetched <time dateTime={response!.timestamp}>{new Date(response!.timestamp).toLocaleString()}</time></p>
          </div>
          {desk && <section className="research-fact research-desk-filter" aria-labelledby="pre-trade-filter-title">
            <h2 id="pre-trade-filter-title">Daily pre-trade filter</h2>
            <p className="research-note">
              {outdated
                ? 'This read is outdated. Refresh analysis before relying on tape, range, or event clearance.'
                : data.grade?.grade === 'none'
                  ? 'No actionable 4-hour macro call right now. Use live tape, 24h range room, and event risk below to filter your technical setups.'
                  : 'Live macro tape, 24h range room, and 4-hour event-risk snapshot alongside the active call.'}
            </p>
            <dl className="research-desk-grid">
              <div>
                <dt>US Dollar (DXY · {tapeWindow})</dt>
                <dd>{formatTapeValue(desk.tape.dxy)}</dd>
                <dd className="research-note">{formatTapeMeta(desk.tape.dxy, tapeWindow)}</dd>
              </div>
              <div>
                <dt>US 10Y Yields ({desk.tape.yields.source ?? 'ZN=F / ^TNX'} · {tapeWindow})</dt>
                <dd>{formatTapeValue(desk.tape.yields)}</dd>
                <dd className="research-note">{formatTapeMeta(desk.tape.yields, tapeWindow)}</dd>
              </div>
              <div>
                <dt>24h Range &amp; Room</dt>
                <dd>{desk.room.status === 'unavailable' || desk.room.positionPct === null ? 'Unavailable' : `${Math.round(desk.room.positionPct)}% of 24h range`}</dd>
                <dd className="research-note">
                  {desk.room.status === 'unavailable' || desk.room.roomToHighBps === null || desk.room.roomToLowBps === null
                    ? 'Completed 24h hourly range is unavailable on this policy or feed.'
                    : `${desk.room.roomToHighBps.toFixed(1)} bps to high · ${desk.room.roomToLowBps.toFixed(1)} bps to low${desk.room.blockedInDirection ? ' · Extended in lean direction' : desk.room.extended ? ` · Near 24h ${desk.room.edge === 'both' ? 'range limits' : desk.room.edge}` : ' · Room open'}`}
                </dd>
              </div>
              <div>
                <dt>4h Event Risk</dt>
                <dd>
                  {outdated
                    ? 'Outdated read'
                    : desk.eventRisk.status === 'clear'
                      ? 'Clear for 4h'
                      : desk.eventRisk.status === 'unverified'
                        ? 'Calendar unverified'
                        : desk.eventRisk.nextEvent
                          ? `${desk.eventRisk.nextEvent.title} ${formatCountdown(desk.eventRisk.nextEvent.time, countdownNowMs)}`
                          : desk.eventRisk.label}
                </dd>
                <dd className="research-note">
                  {outdated
                    ? 'Refresh analysis to verify upcoming high-impact releases.'
                    : desk.eventRisk.status === 'clear'
                      ? `Verified calendar: no high-impact ${symbol} release in the next 4 hours.`
                      : desk.eventRisk.status === 'unverified'
                        ? 'Economic calendar coverage could not be verified.'
                        : desk.eventRisk.nextEvent
                          ? `${desk.eventRisk.nextEvent.currency} high-impact release at ${new Date(desk.eventRisk.nextEvent.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
                          : 'High-impact release scheduled within 4 hours.'}
                </dd>
              </div>
            </dl>
          </section>}
          {data.forecast && <section className="research-fact" aria-labelledby="forecast-title">
            <h2 id="forecast-title">Four-hour bias window</h2>
            <p>Issued <time dateTime={data.forecast.issuedAt}>{new Date(data.forecast.issuedAt).toLocaleString()}</time>. Valid until <time dateTime={data.forecast.expiresAt}>{new Date(data.forecast.expiresAt).toLocaleString()}</time>.</p>
            <p>{data.forecast.basis} inputs / {data.forecast.sourceCount} news sources / separate macro score {signed(data.forecast.macroBiasScore)}</p>
            {data.forecast.marketMove && <p>Price context (not scored), session move: {signed(Number(data.forecast.marketMove.sessionChangePercent.toFixed(2)))}%. Latest hour: {data.forecast.marketMove.recentChangePercent === null ? 'unavailable' : `${signed(Number(data.forecast.marketMove.recentChangePercent.toFixed(2)))}%`}.{data.forecast.marketMove.range24h && ` 24h range: ${data.forecast.marketMove.range24h.positionPct.toFixed(0)}% (${data.forecast.marketMove.range24h.roomToHighBps.toFixed(1)} bps to high, ${data.forecast.marketMove.range24h.roomToLowBps.toFixed(1)} bps to low).`}{data.forecast.marketMove.proxy && (symbol === 'XAUUSD' ? ' Gold futures proxy.' : ' Futures proxy.')}</p>}
            {data.forecast.components && <dl className="research-breakdown">
              {Object.entries(data.forecast.components).map(([name, component]) => <div key={name}><dt>{name === 'news' ? 'News' : 'Macro data'}</dt><dd>{component ? `${signed(component.score)} / 100, ${Math.round(component.weight * 100)}% weight` : 'Unavailable'}</dd></div>)}
              <div><dt>Bias call</dt><dd>{outdated && data.grade ? 'outdated (paused)' : data.signal.replaceAll('_', ' ')}</dd></div>
            </dl>}
            <ul>{data.forecast.limitations.map(limitation => <li key={limitation}>{limitation}</li>)}</ul>
          </section>}
          {data.grade && <section className="research-fact" aria-labelledby="signal-checks-title">
            <h2 id="signal-checks-title">Signal checks</h2>
            <p><strong>{callBadge}</strong></p>
            <p className="research-note">{isV10
              ? <>Conviction comes from these eight checks (minimum score magnitude 25). All eight give high conviction (strong buy or sell); missing only one of &ldquo;two fresh sources&rdquo; or &ldquo;dollar or yield move&rdquo; gives medium conviction (buy or sell), provided fresh US dollar or yield moves do not oppose the direction and the 24h range leaves room to run. Anything else shows &ldquo;No Call&rdquo;: the lean is shown, with no buy or sell call.</>
              : data.grade.checks.some(check => check.id === 'room_to_run')
                ? <>Conviction comes from these eight checks. All eight give high conviction (strong buy or sell); missing only one of &ldquo;two sources&rdquo; or &ldquo;dollar and yield moves&rdquo; gives medium conviction (buy or sell), provided fresh US dollar or yield moves do not oppose the direction and the 24h range leaves room to run. Anything else shows &ldquo;No Call&rdquo;: the lean is shown, with no buy or sell call.</>
                : <>Conviction comes from these checks. All seven give high conviction (strong buy or sell); missing only one of &ldquo;two sources&rdquo; or &ldquo;dollar and yield moves&rdquo; gives medium conviction (buy or sell). Anything else shows &ldquo;No Call&rdquo;: the lean is shown, with no buy or sell call.</>}</p>
            <ul className="signal-checks">{data.grade.checks.map(check => (
              <li key={check.id} className={check.passed ? 'is-passed' : 'is-failed'}>
                {check.passed ? <Check size={14} weight="bold" aria-hidden="true" /> : <X size={14} weight="bold" aria-hidden="true" />}
                <span><span className="sr-only">{check.passed ? 'Passed: ' : 'Not met: '}</span>{check.label}
                  {check.detail && <small className="signal-check-detail">{check.detail}</small>}
                </span>
              </li>
            ))}</ul>
          </section>}
          {matchedTrackRecord && <section className="research-fact" aria-labelledby="track-record-title">
            <h2 id="track-record-title">Track record</h2>
            <p className="research-note">Every medium- and high-conviction call is recorded hourly and checked four hours later against the price. &ldquo;High probability&rdquo; appears only after {PROVEN_MIN_SIGNALS} results on {PROVEN_MIN_DAYS} different days, with the 95% range still at least {Math.round(PROVEN_MIN_LOWER_BOUND * 100)}% right.{!matchedTrackRecord.available && ' Results are not available yet.'}</p>
            <div className="research-history-table" tabIndex={0} role="region" aria-label="Signal results"><table>
              <caption>Signal results for this model version</caption>
              <thead><tr><th scope="col">Signals</th><th scope="col">Results</th><th scope="col">Right</th><th scope="col">95% range</th><th scope="col">Average move</th></tr></thead>
              <tbody>{([['All markets', matchedTrackRecord.overall], [symbol, matchedTrackRecord.bySymbol[symbol]]] as const).flatMap(([scope, grades]) => (['A', 'B'] as const).map(grade => {
                const stats = grades?.[grade];
                return <tr key={`${scope}-${grade}`}><th scope="row">{scope} / {grade === 'A' ? 'High' : 'Medium'} conviction</th><td>{stats?.n ?? 0}</td>
                  <td>{stats?.hitRate == null ? '—' : `${Math.round(stats.hitRate * 100)}%`}</td>
                  <td>{stats?.interval95 ? `${Math.round(stats.interval95[0] * 100)}–${Math.round(stats.interval95[1] * 100)}%` : '—'}</td>
                  <td>{stats?.avgReturnBps == null ? '—' : `${signed(stats.avgReturnBps)} bps`}</td></tr>;
              }))}</tbody>
            </table></div>
          </section>}
          {data.alignment && <section className="research-fact" aria-labelledby="alignment-title">
            <h2 id="alignment-title">Four-hour macro alignment</h2>
            <p>{data.alignment.status.replaceAll('_', ' ')} / {data.forecast ? `separate macro signal: ${outdated && data.grade ? 'outdated (paused)' : data.forecast.macroSignal?.replaceAll('_', ' ') ?? 'neutral'}` : `${data.conviction} conviction`}</p>
            <p className="research-note">Regime: {data.alignment.context.regime.replaceAll('_', ' ')}.</p>
            <p className="research-note">Market confirmation: {data.alignment.marketConfirmation ?? 'unavailable'}.</p>
            {data.alignment.reasons.length > 0 && <ul>{data.alignment.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>}
          </section>}
          <section className="research-fact" aria-labelledby="technical-title">
            <h2 id="technical-title">Compare with your technical setup</h2>
            <label htmlFor="technical-side">Your technical direction </label>
            <select id="technical-side" value={technicalSide} onChange={event => setTechnicalSide(event.target.value)}>
              <option value="none">Choose a direction</option><option value="long">Long / buy</option><option value="short">Short / sell</option>
            </select>
            <p role="status">{technicalSide === 'none' ? 'Choose the direction from your chart analysis.'
              : outdated && data.grade ? 'This read is outdated. Refresh analysis before comparing against your technical setup.'
              : data.direction === 'neutral' ? 'Macro evidence has no directional lean to compare.'
              : (technicalSide === 'long') === data.direction.includes('bullish')
                ? `Aligned: your ${technicalSide} setup agrees with the ${biasWord(data.direction).toLowerCase()} bias (${data.conviction} conviction).`
                : `Conflict: your ${technicalSide} setup trades against the ${biasWord(data.direction).toLowerCase()} bias. Consider waiting or reducing size.`}</p>
            <p className="research-note">The bias covers fundamentals only. Your entry, stop loss and profit target come from your chart.</p>
          </section>
          <nav className="research-section-links" aria-label="Analysis sections"><a href="#market-drivers">Drivers</a><a href="#market-history">History</a>{marketFeatures.calendar && <a href="#economic-calendar">Upcoming releases</a>}<a href="#desk-wire">Official wire</a></nav>
          <MarketDrivers data={data} now={now} />
          <MarketBiasHistory data={data} />
          <div className="research-facts">
            <section className="research-fact" aria-labelledby="reference-chart-title"><h2 id="reference-chart-title">Price reference</h2><a className="research-fact-link" href={reference.url} target="_blank" rel="noopener noreferrer">Open chart on TradingView</a><p className="research-note">{reference.note}</p></section>
            {response?.dxy && <section className="research-fact" aria-labelledby="dollar-context-title"><h2 id="dollar-context-title">US dollar context</h2><p className="research-figure">{response.dxy.price || 'Unavailable'}</p><p>DXY {signed(response.dxy.percentChange)}% versus its previous close ({response.dxy.status}).</p><p className="research-note">Observation from the bias input feed, fetched {new Date(response.timestamp).toLocaleString()}. Broader dollar context is not an additional score input on this page.</p></section>}
          </div>
          <div className="research-context-grid">
            {marketFeatures.calendar && <PanelErrorBoundary name="Economic calendar"><EconomicCalendar symbol={symbol} /></PanelErrorBoundary>}
            {marketFeatures.macro && <PanelErrorBoundary name="Macro context"><MacroContext /></PanelErrorBoundary>}
          </div>
          <div className="research-wire-wrap">
            <PanelErrorBoundary name="Official wire & Treasury auctions">
              <DeskWirePanel
                symbol={symbol}
                data={deskWire}
                loading={deskWireLoading}
                error={deskWireError}
                refresh={refreshDeskWire}
                now={now}
              />
            </PanelErrorBoundary>
          </div>
          <MarketMethodology data={data} outdated={outdated} />
          <footer className="research-footer"><p>{response!.disclaimer}</p><Link href="/">Back to markets</Link></footer>
        </>}
      </main>
    </div>
  );
}
