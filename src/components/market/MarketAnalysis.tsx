import type { CSSProperties } from 'react';
import type { BiasResult, HistoryEntry, ScoredEvent } from '@/lib/types';
import { directionLabel, signed } from '@/lib/market/symbols';
import { ageHours, ageLabel, categoryDecayWeight, DATA_DECAY, FAST_DECAY, FAST_DECAY_V10_HALF_LIFE_HOURS, POLICY_DECAY, SURPRISE_DECAY, weightLeftPercent } from '@/lib/freshness';
import { policyForVersion } from '@/lib/scoring-policy';

/** True when the result was scored with per-category decay (v8+); v7 and legacy results use one half-life. */
const categoryDecay = (data: BiasResult) => !!data.forecast && policyForVersion(data.forecast.modelVersion)?.decay === 'category';
/** Fast-category half-life override (4.5h in v10, undefined/3h in v8-v9). */
const fastHalfLife = (data: BiasResult) => (data.forecast ? policyForVersion(data.forecast.modelVersion)?.fastDecayHalfLifeHours : undefined);
/** True when the result uses the registered v10 policy. Check before isV9Forecast. */
const isV10Forecast = (data: BiasResult) => !!data.forecast && policyForVersion(data.forecast.modelVersion)?.id === 'v10';
/** True when the result uses v9 grading and methodology (including room_to_run). */
const isV9Forecast = (data: BiasResult) => !isV10Forecast(data) && ((!!data.forecast && policyForVersion(data.forecast.modelVersion)?.roomToRun === true)
  || !!data.grade?.checks.some((check) => check.id === 'room_to_run'));

const AXIS_ZONES = [
  { direction: 'bearish', label: 'Bearish', span: 50 },
  { direction: 'weakly_bearish', label: 'Leaning', span: 35 },
  { direction: 'neutral', label: 'Neutral', span: 30 },
  { direction: 'weakly_bullish', label: 'Leaning', span: 35 },
  { direction: 'bullish', label: 'Bullish', span: 50 },
];

export function MarketBiasAxis({ data }: { data: BiasResult }) {
  const score = Math.max(-100, Math.min(100, data.biasScore));
  return (
    <div className="research-axis" role="img" aria-label={`Bias score ${signed(data.biasScore)} on a scale from -100 to +100, in the ${directionLabel(data.direction)} zone.`}>
      <div className="research-axis-track">
        <span className={`research-axis-fill ${score < 0 ? 'is-down' : 'is-up'}`} style={{ '--magnitude': Math.abs(score) / 100 } as CSSProperties} />
        <i className="research-axis-marker" style={{ '--score': score } as CSSProperties} />
      </div>
      <div className="research-axis-zones" aria-hidden="true">
        {AXIS_ZONES.map((zone) => <span key={zone.direction} style={{ flex: zone.span }} className={zone.direction === data.direction ? 'is-active' : undefined}>{zone.label}</span>)}
      </div>
    </div>
  );
}

type Side = 'bull' | 'bear';

/** "3 h ago · counts 71%": how old a driver is and how much of its weight is left. Headlines fade; data does not. */
function DriverAge({ event, now, byCategory = false, fastHalfLifeHours }: { event: ScoredEvent; now: number; byCategory?: boolean; fastHalfLifeHours?: number }) {
  if (!now || !event.timestamp) return null;
  const at = new Date(now).toISOString();
  const headline = !event.evidenceType || event.evidenceType === 'headline';
  // Clamp clock skew: a driver stamped a second ahead of the client clock is new, not expired.
  const age = Math.max(0, ageHours(event.timestamp, at));
  const left = byCategory ? Math.round(categoryDecayWeight(age, event.category, 'headline', fastHalfLifeHours) * 100) : weightLeftPercent(age);
  return (
    <span className="research-driver-age">
      <time dateTime={event.timestamp}>{ageLabel(event.timestamp, at)}</time>
      {headline ? ` · counts ${left}%` : ''}
    </span>
  );
}

function DriverGroup({ title, events, empty, side, strongest = 1, lead = false, now = 0, byCategory = false, fastHalfLifeHours }: { title: string; events: ScoredEvent[]; empty: string; side?: Side; strongest?: number; lead?: boolean; now?: number; byCategory?: boolean; fastHalfLifeHours?: number }) {
  return (
    <div className={`research-driver-group${lead ? ' is-lead' : ''}`}>
      <h3>{title} <span>({events.length})</span></h3>
      {events.length ? <ul className="research-drivers">{[...events].sort((a, b) => Math.abs(b.scoreChange) - Math.abs(a.scoreChange)).map((event, order) => (
        <li key={event.id}>
          <details>
            <summary>
              {side && <span aria-hidden="true" className={`research-driver-bar is-${side}`} style={{ '--strength': Math.max(0.08, Math.abs(event.scoreChange) / strongest), '--order': order } as CSSProperties} />}
              <span className="research-driver-title">{event.title}<span>{event.impact} impact</span><DriverAge event={event} now={now} byCategory={byCategory} fastHalfLifeHours={fastHalfLifeHours} /></span>
              <span className="research-contribution">{signed(event.scoreChange)}<span>score input</span></span>
            </summary>
            <div className="research-driver-body">
              <p>{event.description}</p>
              <p className="research-note">{event.sourceName || 'Source not supplied'}</p>
              {event.url && <a href={event.url} target="_blank" rel="noopener noreferrer">Read source article</a>}
            </div>
          </details>
        </li>
      ))}</ul> : <p className="research-note">{empty}</p>}
    </div>
  );
}

export function MarketDrivers({ data, now = 0 }: { data: BiasResult; now?: number }) {
  const bullish = data.events.filter((event) => event.scoreChange > 0);
  const bearish = data.events.filter((event) => event.scoreChange < 0);
  const unscored = data.events.filter((event) => event.scoreChange === 0);
  const neutral = data.direction === 'neutral';
  const negative = data.direction.includes('bearish');
  const bullishTotal = bullish.reduce((sum, event) => sum + event.scoreChange, 0);
  const bearishTotal = bearish.reduce((sum, event) => sum + event.scoreChange, 0);
  const strongest = Math.max(1, ...data.events.map((event) => Math.abs(event.scoreChange)));
  const byCategory = categoryDecay(data);
  const fastHours = fastHalfLife(data);
  const recaps = data.forecast?.priceRecaps ?? [];
  const at = now ? new Date(now).toISOString() : '';
  return (
    <section id="market-drivers" className="research-section" aria-labelledby="market-drivers-title">
      <h2 id="market-drivers-title">Why this bias</h2>
      <p className="research-note">Open a driver to read the evidence. Inputs reflect scoring rules; the final score is capped between -100 and +100.</p>
      {bullish.length + bearish.length > 0 && (
        <div className="research-balance" role="img" aria-label={`Bearish inputs total ${signed(bearishTotal)}. Bullish inputs total ${signed(bullishTotal)}.`}>
          <div className="research-balance-labels" aria-hidden="true">
            <span>Bearish inputs<strong>{signed(bearishTotal)}</strong></span>
            <span>Bullish inputs<strong>{signed(bullishTotal)}</strong></span>
          </div>
          <div className="research-balance-bar" aria-hidden="true">
            <span className="is-bear" style={{ flexGrow: Math.abs(bearishTotal) }} />
            <span className="is-bull" style={{ flexGrow: bullishTotal }} />
          </div>
        </div>
      )}
      {/* Bearish sits left and bullish right, matching the score axis above. */}
      <div className="research-driver-columns">
        <DriverGroup now={now} byCategory={byCategory} fastHalfLifeHours={fastHours} title={neutral ? 'Bearish drivers' : negative ? 'Supporting drivers' : 'Opposing drivers'} events={bearish} side="bear" strongest={strongest} lead={negative} empty={neutral ? 'No bearish drivers in this read.' : negative ? 'No drivers support the current direction.' : 'No opposing drivers in this read.'} />
        <DriverGroup now={now} byCategory={byCategory} fastHalfLifeHours={fastHours} title={neutral ? 'Bullish drivers' : negative ? 'Opposing drivers' : 'Supporting drivers'} events={bullish} side="bull" strongest={strongest} lead={!negative} empty={neutral ? 'No bullish drivers in this read.' : negative ? 'No opposing drivers in this read.' : 'No drivers support the current direction.'} />
      </div>
      {unscored.length > 0 && <DriverGroup title="Unscored context" events={unscored} empty="" />}
      {recaps.length > 0 && (
        <details className="research-driver-group research-recaps">
          <summary><h3>Price recaps <span>({recaps.length})</span></h3></summary>
          <p className="research-note">Reports of {data.symbol}&rsquo;s own price move. Shown for context only: they describe the move rather than cause it, so they are not scored.</p>
          <ul className="research-drivers">{recaps.map((recap) => (
            <li key={`${recap.timestamp}:${recap.title}`} className="research-driver-title">
              {recap.url ? <a href={recap.url} target="_blank" rel="noopener noreferrer">{recap.title}</a> : recap.title}
              <span>{recap.sourceName || 'Source not supplied'}{at && <> · <time dateTime={recap.timestamp}>{ageLabel(recap.timestamp, at)}</time></>}</span>
            </li>
          ))}</ul>
        </details>
      )}
    </section>
  );
}

// Use calendar dates, not equally spaced array indices: missing days leave gaps.
function recentHistory(history: HistoryEntry[]) {
  const entries = [...new Map(history.filter((entry) => /^\d{4}-\d{2}-\d{2}$/.test(entry.date) && Number.isFinite(Date.parse(entry.date)) && Number.isFinite(entry.biasScore)).map((entry) => [entry.date, entry])).values()].sort((a, b) => a.date.localeCompare(b.date));
  const end = entries.length ? Date.parse(entries.at(-1)!.date) : 0;
  return { entries: entries.filter((entry) => end - Date.parse(entry.date) <= 6 * 86_400_000), end };
}

export function MarketBiasHistory({ data }: { data: BiasResult }) {
  const { entries, end } = recentHistory(data.history);
  const x = (date: string) => 48 + ((Date.parse(date) - (end - 6 * 86_400_000)) / (6 * 86_400_000)) * 440;
  const y = (score: number) => 106 - Math.max(-100, Math.min(100, score)) * .8;
  const latest = entries.at(-1);
  return (
    <section id="market-history" className="research-section" aria-labelledby="market-history-title">
      <h2 id="market-history-title">{data.forecast ? 'Model strength history' : 'Bias history'}</h2>
      <p className="research-note">Seven daily snapshots on a fixed internal score scale. These are historical model scores, not direction percentages or market prices.</p>
      {entries.length && latest ? <div className="research-history-layout">
        <div>
          <svg className="research-history-chart" viewBox="0 0 540 220" role="img" aria-label={`${data.symbol} bias history, score range minus 100 to plus 100. Values are listed in the table below.`}>
            {[-100, 0, 100].map((score) => <g key={score}><text x="0" y={y(score) + 4}>{signed(score)}</text><path className={score === 0 ? 'research-zero' : 'research-gridline'} d={`M48 ${y(score)}H512`} /></g>)}
            {entries.map((entry, order) => <rect key={entry.date} className={`research-history-bar is-${entry.biasScore < 0 ? 'bear' : 'bull'}`} style={{ '--order': order } as CSSProperties} x={x(entry.date) - 14} y={Math.min(y(entry.biasScore), y(0))} width="28" height={Math.abs(y(entry.biasScore) - y(0))} />)}
            {entries.map((entry, i) => <g key={entry.date}>
              {i > 0 && Date.parse(entry.date) - Date.parse(entries[i - 1].date) === 86_400_000 && <path className="research-history-line" d={`M${x(entries[i - 1].date)} ${y(entries[i - 1].biasScore)}L${x(entry.date)} ${y(entry.biasScore)}`} />}
              <circle className="research-history-point" cx={x(entry.date)} cy={y(entry.biasScore)} r={entry === latest ? 5 : 3} />
            </g>)}
            <text className="research-history-latest" x={x(latest.date) + 12} y={y(latest.biasScore) + 6}>{signed(latest.biasScore)}</text>
            <text x="48" y="212">{new Date(end - 6 * 86_400_000).toISOString().slice(5, 10)}</text><text x="488" y="212" textAnchor="end">{latest.date.slice(5)}</text>
          </svg>
          {entries.length === 1 && <p className="research-note">One daily snapshot available. More points will appear as history builds.</p>}
        </div>
        <div className="research-history-table" tabIndex={0} role="region" aria-label="Scrollable daily bias history"><table>
          <caption>Daily bias history for {data.symbol}</caption>
          <thead><tr><th scope="col">Date</th><th scope="col">Direction</th><th scope="col">Score</th></tr></thead>
          <tbody>{entries.map((entry) => <tr key={entry.date}><th scope="row"><time dateTime={entry.date}>{entry.date}</time></th><td>{directionLabel(entry.direction)}</td><td>{signed(entry.biasScore)}</td></tr>)}</tbody>
        </table></div>
      </div> : <p className="research-empty">No daily snapshots yet. History builds as this market is observed.</p>}
    </section>
  );
}

const h = (profile: { halfLifeHours: number }) => `${profile.halfLifeHours}-hour`;
const DECAY_COPY = `News fades at a rate set by its kind: a ${h(FAST_DECAY)} half-life for market and risk headlines, ${h(DATA_DECAY)} for economic-data headlines, ${h(SURPRISE_DECAY)} for release surprises (kept for up to ${SURPRISE_DECAY.maxAgeHours} hours) and ${h(POLICY_DECAY)} for central-bank and geopolitical news. A release surprise counts by its size against the usual miss for that release: in-line prints are ignored and large misses count up to one and a half times. Reports of this market's own price move are shown as context and not scored.`;
const DECAY_COPY_V10 = `News fades at a rate set by its kind: a ${FAST_DECAY_V10_HALF_LIFE_HOURS}-hour half-life for market and risk headlines, ${h(DATA_DECAY)} for economic-data headlines, ${h(SURPRISE_DECAY)} for release surprises (kept for up to ${SURPRISE_DECAY.maxAgeHours} hours) and ${h(POLICY_DECAY)} for central-bank and geopolitical news. A release surprise counts by its size against the usual miss for that release: in-line prints are ignored and large misses count up to one and a half times. Reports of this market's own price move are shown as context and not scored.`;

export function MarketMethodology({ data, outdated = false }: { data: BiasResult; outdated?: boolean }) {
  const bullish = data.events.filter((event) => event.scoreChange > 0).length;
  const bearish = data.events.filter((event) => event.scoreChange < 0).length;
  const v10 = isV10Forecast(data);
  const v9 = isV9Forecast(data);
  return (
    <section className="research-section research-methodology" aria-labelledby="score-method-title">
      <h2 id="score-method-title">{data.forecast ? "How to read the bias" : "How to read macro bias strength"}</h2>
      <details>
        <summary>{data.forecast ? 'Factors, weights and conviction' : 'Score breakdown and methodology'}</summary>
                <dl className="research-breakdown">
          <div><dt>Raw score</dt><dd>{signed(data.biasScore)} / [-100, +100]</dd></div>
          {data.scoring && <div><dt>Net points / capacity</dt><dd>{signed(data.scoring.netPoints)} / {data.scoring.maxPoints}</dd></div>}
          <div><dt>{data.forecast ? "Forecast call" : "Signal"}</dt><dd>{outdated && data.grade ? 'outdated (paused)' : data.signal.replaceAll('_', ' ')}</dd></div>
          <div><dt>Strength</dt><dd>{data.strength}</dd></div>
          <div><dt>Agreement</dt><dd>{data.confirmationRatio}%</dd></div>
          <div><dt>Signal coverage</dt><dd>{data.confidenceCount} / {data.totalPossibleSignals} {data.forecast ? "components" : "categories"}</dd></div>
          <div><dt>Scored events</dt><dd>{data.eventCount}</dd></div>
          <div><dt>Bullish / bearish</dt><dd>{bullish} / {bearish}</dd></div>
          <div><dt>High-impact events</dt><dd>{data.events.filter((event) => event.impact === 'high').length}</dd></div>
        </dl>
        {data.forecast ? <p>The bias uses only news and macro factors. Price action is not scored, so it stays independent of your technical analysis. Fresh news, including central-bank headlines, carries 70% of the weight and slower economic data and market observations 30%; when only one is available it gets full weight. {v10 ? DECAY_COPY_V10 : categoryDecay(data) ? DECAY_COPY : 'News decays with a six-hour half-life.'} {v10 || v9 ? 'Slow economic trends stay visible as backdrop and count toward macro alignment, but trend-only inputs stay neutral until fresh news, a release surprise, or market confirmation arrives. For US indices in a rates-sensitive regime, strong US activity data flips bearish only when fresh rising US yields (ZN=F) confirm it.' : ''} {v10 ? 'Each story contributes one net vote; up to three distinct identified outlets in the same news category add bounded corroboration (1, 0.5, 0.25) capped at the category limit, while repeated stories from a single outlet do not stack.' : 'Each story contributes one net vote, and repeated stories in a category cannot manufacture confirmation.'} The signed score is capped between -100 and +100. It is a four-hour fundamental lean, not a win probability or price target.</p> : <p>The displayed percentage is 100 × net category-capped points ÷ the sum of this market’s category caps, rounded to a whole percent. Categories without evidence contribute no points; they remain in the fixed capacity. It measures directional macro strength, not confidence, a win probability or a price return. The raw score is separately capped at ±100 points and determines the direction zone.</p>}
        {data.forecast ? (v10 ? <><p>A buy or sell call needs a score magnitude of at least 25 and eight evidence checks. These cover a fresh supporting catalyst within 6 hours (non-recap news or a verified release surprise with |z| ≥ 1.0), matching distinct economic data series (or at least one net-supporting US series for US equity indices while rates-sensitive activity series are held neutral), two fresh supporting news outlets, at least 70% bounded evidence agreement, a fresh (≤4 h) confirming US dollar or 10Y yield move without opposing tape, a verified calendar clear of high-impact releases over four hours, healthy inputs, and room to run inside the completed 24-hour hourly range (longs at or below 90% with at least 10 bps to the high; shorts at or above 10% with at least 10 bps to the low, failing closed if hourly bars are missing). Currency pairs need structured economic evidence from both economies.</p><p>All eight checks give high conviction. Medium conviction allows exactly one missing confirmation — either two fresh supporting news sources or non-opposing missing/flat dollar and yield moves — while the other six required checks (including room to run) must pass. Fresh US dollar or yield moves opposing the forecast direction block both high- and medium-conviction calls. Anything else shows No Macro Call · Trade Technicals, with no buy or sell call. Conviction describes evidence quality, not the chance of winning.</p></> : v9 ? <><p>A buy or sell call needs a score magnitude of at least 30 and eight evidence checks. These cover a fresh supporting catalyst within 6 hours (non-recap news or a verified release surprise with |z| ≥ 1.0), matching economic data, supporting news sources, at least 70% weighted evidence agreement, dollar and yield confirmation, a verified calendar clear of high-impact releases over four hours, healthy inputs, and room to run inside the completed 24-hour hourly range (longs at or below 90% with at least 10 bps to the high; shorts at or above 10% with at least 10 bps to the low, failing closed if hourly bars are missing). Currency pairs need structured economic evidence from both economies.</p><p>All eight checks give high conviction. Medium conviction allows exactly one missing confirmation — either two supporting news sources or non-opposing missing/flat dollar and yield moves — while the other six required checks (including room to run) must pass. Fresh US dollar or yield moves opposing the forecast direction block both high- and medium-conviction calls. Anything else stays low conviction, with no buy or sell call. Conviction describes evidence quality, not the chance of winning.</p></> : <><p>A buy or sell call needs a score magnitude of at least 30 and seven evidence checks. These cover fresh supporting news, matching economic data, supporting news sources, at least 70% weighted evidence agreement, dollar and yield confirmation, a verified calendar clear of high-impact releases over four hours, and healthy inputs. Currency pairs need structured economic evidence from both economies.</p><p>All seven checks give high conviction. Medium conviction allows exactly one missing confirmation: either two supporting news sources or dollar and yield moves. The other five checks must pass. Anything else stays low conviction, with no buy or sell call. Conviction describes evidence quality, not the chance of winning.</p></>) : <p>High conviction requires a displayed magnitude of at least 50% in either direction, three net-supporting categories, supporting high-impact evidence and at least 60% event agreement. The live alignment checks also require fresh macro context, net-supporting structured economic evidence and confirming market observations. Missing, flat or conflicting confirmation can keep conviction low even when the percentage is large.</p>}
        <p>{data.forecast ? 'The agreement figure above counts scored events pointing the same way as the final score; the signal check uses their weighted score contributions.' : 'Agreement measures the share of scored events pointing the same way as the final score.'} Coverage counts available contributing components or categories. Driver inputs are shown before aggregation and component weighting, so their sum can differ from the final score. The technical-direction selector compares your chosen trade direction with the bias; it does not change the score or establish a win rate.</p>
      </details>
    </section>
  );
}
