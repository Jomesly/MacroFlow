import type { Page } from '@playwright/test';
import type { DeskWireResponse } from '../../../src/lib/desk-wire-types';
import type { AssetSymbol } from '../../../src/lib/types';

export const wireNow = '2026-12-29T14:00:00.000Z';
const auction = {
  issueDate: '2027-01-04', closeTimeEstimated: true, reopening: true,
  sourceUrl: 'https://www.treasurydirect.gov/auctions/auction-announcements/',
};

export function deskWireFixture(symbol: AssetSymbol): DeskWireResponse {
  const wire: DeskWireResponse = {
    symbol, fetchedAt: wireNow, degraded: false,
    auctions: [
      { ...auction, id: 'note', cusip: '91282CABC', securityTerm: '10-Year', securityType: 'Note',
        auctionDate: '2026-12-29', closeTimeIso: '2026-12-29T18:00:00.000Z', offeringAmount: null },
      { ...auction, id: 'bond', cusip: '912810ABC', securityTerm: '30-Year', securityType: 'Bond',
        auctionDate: '2026-12-30', closeTimeIso: '2026-12-30T18:00:00.000Z', offeringAmount: 39e9 },
    ],
    headlines: [
      { id: 'fed-1', bankId: 'fed', shortLabel: 'Fed', source: 'Federal Reserve', region: 'US',
        publishedAt: '2026-12-29T13:45:00.000Z', title: 'Federal Reserve releases meeting minutes',
        url: 'https://www.federalreserve.gov/newsevents/pressreleases/minutes.htm' },
    ],
    sources: [
      { id: 'treasury', name: 'TreasuryDirect', status: 'ok', fetchedAt: wireNow },
      { id: 'fed', name: 'Federal Reserve', status: 'ok', fetchedAt: wireNow },
    ],
  };
  if (symbol === 'USDJPY') {
    // BoJ publishes HTTP links. The API keeps the title and rejects the URL.
    wire.headlines.push({
      id: 'boj-1', bankId: 'boj', shortLabel: 'BoJ', source: 'Bank of Japan', region: 'JP',
      publishedAt: '2026-12-29T12:00:00.000Z', title: 'Bank of Japan publishes outlook report', url: null,
    });
    wire.sources.push({ id: 'boj', name: 'Bank of Japan', status: 'ok', fetchedAt: wireNow });
  }
  return wire;
}

export async function mockDeskWire(page: Page) {
  await page.route('**/api/desk-wire*', route => {
    const symbol = new URL(route.request().url()).searchParams.get('symbol') as AssetSymbol;
    return route.fulfill({ json: deskWireFixture(symbol) });
  });
}

export async function mockMarketExtras(page: Page) {
  await mockDeskWire(page);
  await page.route('**/api/signals/track-record', route => route.fulfill({ json: { available: false } }));
}
