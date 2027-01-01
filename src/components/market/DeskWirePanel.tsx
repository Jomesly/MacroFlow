'use client';

import { Broadcast } from '@phosphor-icons/react';
import {
  BANKS_FOR_SYMBOL,
  CENTRAL_BANK_META,
  formatOfferingAmount,
  isUpcomingAuction,
  type DeskWireResponse,
  type TreasuryAuction,
} from '@/lib/desk-wire-types';
import { ageLabel } from '@/lib/freshness';
import type { AssetSymbol } from '@/lib/types';

export interface DeskWirePanelProps {
  symbol: AssetSymbol;
  data: DeskWireResponse | null;
  loading: boolean;
  error: boolean;
  refresh: () => Promise<void>;
  now: number;
}

const ET_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function auctionUrgency(auction: TreasuryAuction, nowMs: number): 'Today' | 'Within 48h' | null {
  if (!Number.isFinite(nowMs) || nowMs <= 0) return null;
  const closeMs = Date.parse(auction.closeTimeIso);
  if (!Number.isFinite(closeMs) || closeMs <= nowMs) return null;
  const todayEt = ET_DATE_FORMATTER.format(new Date(nowMs));
  if (auction.auctionDate === todayEt) return 'Today';
  if (closeMs - nowMs <= 48 * 3_600_000) return 'Within 48h';
  return null;
}

function isSafeExternalHttpsUrl(url: string | null | undefined): url is string {
  return typeof url === 'string' && url.startsWith('https://');
}

function formatBankScope(symbol: AssetSymbol): string {
  const bankIds = BANKS_FOR_SYMBOL[symbol];
  const names = bankIds.map((id) => CENTRAL_BANK_META[id].name);
  if (names.length === 1) return `${names[0]} for ${symbol}`;
  return `${names.join(' & ')} for ${symbol}`;
}

export default function DeskWirePanel({
  symbol,
  data,
  loading,
  error,
  refresh,
  now,
}: DeskWirePanelProps) {
  const effectiveNowMs = now || (data ? Date.parse(data.fetchedAt) : 0);
  const nowIso = effectiveNowMs > 0 ? new Date(effectiveNowMs).toISOString() : '';
  const upcomingAuctions = data
    ? data.auctions.filter((auction) => isUpcomingAuction(auction, effectiveNowMs))
    : [];
  const treasurySource = data?.sources.find((source) => source.id === 'treasury');
  const bankSources = data?.sources.filter((source) => source.id !== 'treasury') ?? [];
  const allBanksFailed =
    bankSources.length > 0 && bankSources.every((source) => source.status === 'failed');

  return (
    <section
      id="desk-wire"
      className="context-panel desk-wire-panel"
      aria-labelledby="desk-wire-title"
      tabIndex={-1}
    >
      <div className="context-heading">
        <Broadcast size={20} aria-hidden="true" />
        <h2 id="desk-wire-title">Official wire &amp; Treasury auctions</h2>
        <button
          type="button"
          className="market-panel-retry"
          disabled={loading}
          onClick={() => void refresh()}
        >
          {loading ? 'Updating wire' : 'Refresh wire'}
        </button>
      </div>
      <p className="market-panel-note">
        Primary-source US Treasury auction schedule and official central bank releases for context.
        These feeds do not change bias scores.
      </p>

      {error && (
        <p className="market-panel-note desk-wire-notice" role="status">
          Official wire refresh failed.{' '}
          {data ? 'Showing retained wire data below.' : 'Try refreshing the wire.'}
        </p>
      )}
      {!error && data?.degraded && (
        <p className="market-panel-note desk-wire-notice" role="status">
          Some official feeds are temporarily unavailable or showing cached reads. Available sources
          are shown below.
        </p>
      )}

      {loading && !data ? (
        <p className="market-panel-note" role="status">
          Loading official wire and Treasury auctions…
        </p>
      ) : !data ? (
        <p className="market-panel-note">
          Official wire data is unavailable right now. Use Refresh wire to try again.
        </p>
      ) : (
        <div className="desk-wire-columns">
          <div className="desk-wire-block">
            <h3>Upcoming 10Y &amp; 30Y US Treasury auctions</h3>
            <p className="market-panel-note">
              US Treasury coupon auctions typically close at 1:00 PM ET and can move yields, DXY,
              and risk assets.
            </p>
            {upcomingAuctions.length > 0 ? (
              <ul className="desk-wire-auctions">
                {upcomingAuctions.map((auction) => {
                  const urgency = auctionUrgency(auction, effectiveNowMs);
                  return (
                    <li
                      key={auction.id}
                      className={`desk-wire-auction${urgency ? ' is-urgent' : ''}`}
                    >
                      <div className="desk-wire-auction-head">
                        <strong>
                          {auction.securityTerm} {auction.securityType}
                          {auction.reopening ? ' · Reopening' : ''}
                        </strong>
                        {urgency && <span className="desk-wire-urgency">{urgency}</span>}
                      </div>
                      <p className="desk-wire-auction-meta">
                        <time dateTime={auction.auctionDate}>{auction.auctionDate}</time>
                        {' · '}
                        {formatOfferingAmount(auction.offeringAmount)}
                        {auction.closeTimeEstimated ? ' · typical 1:00 PM ET' : ''}
                      </p>
                      <p className="desk-wire-auction-sub">
                        {auction.issueDate && <>Settles {auction.issueDate} · </>}
                        {auction.cusip && <>CUSIP {auction.cusip} · </>}
                        {isSafeExternalHttpsUrl(auction.sourceUrl) ? (
                          <a
                            href={auction.sourceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            TreasuryDirect announcements
                          </a>
                        ) : (
                          <span>TreasuryDirect</span>
                        )}
                      </p>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="market-panel-note">
                {treasurySource?.status === 'failed'
                  ? 'Upcoming US Treasury auction schedule is currently unavailable (TreasuryDirect feed failed).'
                  : error || treasurySource?.status === 'stale'
                    ? 'Cached TreasuryDirect schedule has no remaining upcoming 10Y or 30Y auctions.'
                    : 'No upcoming 10Y or 30Y US Treasury auctions scheduled in the next 14 days.'}
              </p>
            )}
          </div>

          <div className="desk-wire-block">
            <h3>Official central bank wire</h3>
            <p className="market-panel-note">Tracking {formatBankScope(symbol)}.</p>
            {data.headlines.length > 0 ? (
              <ul className="desk-wire-list">
                {data.headlines.map((item) => (
                  <li key={item.id} className="desk-wire-item">
                    <div className="desk-wire-item-meta">
                      <span className="desk-wire-badge">{item.shortLabel}</span>
                      <time dateTime={item.publishedAt}>
                        {nowIso ? ageLabel(item.publishedAt, nowIso) : item.publishedAt.slice(0, 10)}
                      </time>
                    </div>
                    <p className="desk-wire-item-title">
                      {isSafeExternalHttpsUrl(item.url) ? (
                        <a href={item.url} target="_blank" rel="noopener noreferrer">
                          {item.title}
                        </a>
                      ) : (
                        <span>{item.title}</span>
                      )}
                    </p>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="market-panel-note">
                {allBanksFailed
                  ? `Official central bank wire is currently unavailable for ${symbol}.`
                  : `No recent official central bank releases available for ${symbol}.`}
              </p>
            )}
          </div>
        </div>
      )}

      {data?.sources && data.sources.length > 0 && (
        <ul className="desk-wire-sources" aria-label="Official wire source status">
          {data.sources.map((source) => (
            <li key={source.id}>
              <span>{source.name}</span>: {source.status}
              {source.fetchedAt && (
                <> · checked {new Date(source.fetchedAt).toLocaleString()}</>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
