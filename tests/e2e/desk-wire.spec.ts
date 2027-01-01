import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { FORECAST_VERSION_V10 } from '../../src/lib/scoring-policy';
import type { BiasResult } from '../../src/lib/types';
import { deskWireFixture, mockMarketExtras, wireNow } from './fixtures/desk-wire';
import { calendarFixture, fixture, macroFixture } from './fixtures/market';
import { contrast, readColor } from './helpers/colors';

const wireUrl = '**/api/desk-wire*';
const fedTitle = 'Federal Reserve releases meeting minutes';
const bojTitle = 'Bank of Japan publishes outlook report';
const bias = (page: Page) => page.getByRole('region', { name: 'Current market bias' });
const panel = (page: Page) => page.getByRole('region', { name: 'Official wire & Treasury auctions' });

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date(wireNow));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await mockMarketExtras(page);
  await page.route('**/api/calendar/consensus', route => route.fulfill({ json: { events: [], archiveStatus: 'ok' } }));
  await page.route('**/api/calendar', route => route.fulfill({ json: calendarFixture }));
  await page.route('**/api/macro-context', route => route.fulfill({ json: macroFixture }));
  await page.route('**/api/bias*', route => {
    const symbol = new URL(route.request().url()).searchParams.get('symbol');
    const yen = { ...fixture.data[0], symbol: 'USDJPY', name: 'US Dollar / Japanese Yen' };
    const data = [...fixture.data, yen].filter(row => !symbol || row.symbol === symbol);
    return route.fulfill({ json: { ...fixture, data } });
  });
});

async function expectExternal(link: Locator, href: string) {
  await expect(link).toHaveAttribute('href', href);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
}

test('10Y and 30Y auctions show ET urgency, known and pending sizes, and official announcement links', async ({ page }) => {
  await page.goto('/markets/XAUUSD');
  const wire = panel(page);
  const note = wire.locator('.desk-wire-auction').filter({ hasText: '10-Year Note' });
  const bond = wire.locator('.desk-wire-auction').filter({ hasText: '30-Year Bond' });
  await expect(note.locator('.desk-wire-urgency')).toHaveText('Today');
  await expect(bond.locator('.desk-wire-urgency')).toHaveText('Within 48h');
  await expect(note).toContainText('Size TBA');
  await expect(wire.locator('.market-panel-note').filter({ hasText: '1:00 PM ET' })).toContainText('close at 1:00 PM ET');
  await expect(note).toContainText('typical 1:00 PM ET');
  await expect(note).toContainText('Settles 2027-01-04');
  await expect(bond).toContainText('$39.0B');
  for (const auction of [note, bond]) {
    await expectExternal(auction.getByRole('link', { name: 'TreasuryDirect announcements' }),
      'https://www.treasurydirect.gov/auctions/auction-announcements/');
  }
});

test('the panel and copied brief drop a closed auction without a wire refetch', async ({ page }) => {
  const writes = await captureClipboard(page);
  let requests = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/desk-wire') requests++;
  });
  // Move wall time across the close while the five-minute polling timer stays idle.
  await page.clock.setFixedTime(new Date('2026-12-29T17:59:59Z'));
  await page.goto('/markets/XAUUSD');
  const wire = panel(page);
  await expect(wire).toContainText('10-Year Note');
  await expect(wire).toContainText('30-Year Bond');
  expect(requests).toBe(1);

  await page.clock.setFixedTime(new Date('2026-12-29T18:00:01Z'));
  await expect(wire).not.toContainText('10-Year Note');
  await expect(wire).toContainText('30-Year Bond');
  await page.getByRole('button', { name: 'Copy desk brief' }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).not.toContain('10-Year Note');
  expect(writes[0]).toContain('30-Year Bond');
  expect(requests).toBe(1);
});

test('copy uses the live click time 1 ms after close before the next clock tick', async ({ page }) => {
  const writes = await captureClipboard(page);
  const data = deskWireFixture('XAUUSD');
  // Both instants fall within one render second, even if the machine is slow.
  data.auctions[0].closeTimeIso = '2026-12-29T18:00:00.500Z';
  const close = Date.parse(data.auctions[0].closeTimeIso);
  await page.route(wireUrl, route => route.fulfill({ json: data }));
  await page.clock.setFixedTime(new Date(close - 1));
  await page.goto('/markets/XAUUSD');
  const wire = panel(page);
  await expect(wire).toContainText('10-Year Note');
  await page.clock.setFixedTime(new Date(close + 1));
  await expect(wire).toContainText('10-Year Note');
  await page.getByRole('button', { name: 'Copy desk brief' }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).not.toContain('10-Year Note');
  expect(writes[0]).toContain('30-Year Bond');
});

test('copy suppresses the active call 1 ms after forecast expiry before the next clock tick', async ({ page }) => {
  const writes = await captureClipboard(page);
  const issuedAt = '2026-12-29T14:00:00.500Z';
  const expiresAt = '2026-12-29T18:00:00.500Z';
  const gold: BiasResult = {
    ...fixture.data[0], lastUpdated: issuedAt, grade: { grade: 'A', side: 'long', checks: [] },
    forecast: {
      modelVersion: FORECAST_VERSION_V10, issuedAt, expiresAt, horizonHours: 4, basis: 'macro',
      summary: 'Macro only', sourceCount: 1, latestEvidenceAt: issuedAt, latestNewsAt: null,
      macroBiasScore: 42, probability: null, limitations: [],
      deskContext: {
        tape: {
          dxy: { change: -0.2, unit: '%', direction: 'weak', alignment: 'supports' },
          yields: { change: -0.04, unit: 'pp', direction: 'falling', alignment: 'supports' },
        },
        room: { status: 'open', extended: false, positionPct: 50, roomToHighBps: 100, roomToLowBps: 100, blockedInDirection: false },
        eventRisk: { status: 'clear', label: 'Clear for 4h' },
      },
    },
  };
  await page.route('**/api/bias*', route => route.fulfill({ json: { ...fixture, timestamp: issuedAt, data: [gold] } }));
  await page.clock.setFixedTime(new Date(Date.parse(expiresAt) - 1));
  await page.goto('/markets/XAUUSD');
  await expect(page.locator('.research-desk-filter')).toContainText('Clear for 4h');
  await page.clock.setFixedTime(new Date(Date.parse(expiresAt) + 1));
  await expect(bias(page)).toContainText('High · Long');
  await page.getByRole('button', { name: 'Copy desk brief' }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toContain('Status: Outdated');
  expect(writes[0]).toContain('Call Signal: Outdated');
  expect(writes[0]).toContain('4h Event Risk: Outdated');
  expect(writes[0]).not.toMatch(/High · Long|Clear for 4h/);
});

const treasuryMessages = {
  failed: 'Upcoming US Treasury auction schedule is currently unavailable (TreasuryDirect feed failed).',
  stale: 'Cached TreasuryDirect schedule has no remaining upcoming 10Y or 30Y auctions.',
  empty: 'No upcoming 10Y or 30Y US Treasury auctions scheduled in the next 14 days.',
};

for (const status of ['failed', 'stale', 'empty'] as const) {
  test('TreasuryDirect shows the correct schedule message when ' + status, async ({ page }) => {
    const data = deskWireFixture('XAUUSD');
    const treasury = data.sources.find(source => source.id === 'treasury')!;
    treasury.status = status;
    data.degraded = status !== 'empty';
    if (status === 'failed') treasury.fetchedAt = null;
    if (status === 'stale') {
      // The cached note has closed since the feed was last checked.
      data.auctions = data.auctions.slice(0, 1);
      await page.clock.setFixedTime(new Date('2026-12-29T20:00:01Z'));
    } else {
      data.auctions = [];
    }
    await page.route(wireUrl, route => route.fulfill({ json: data }));
    await page.goto('/markets/XAUUSD');
    const wire = panel(page);
    await expect(wire.getByText(treasuryMessages[status], { exact: true })).toBeVisible();
    for (const [other, message] of Object.entries(treasuryMessages)) {
      if (other !== status) await expect(wire).not.toContainText(message);
    }
    await expect(wire.locator('.desk-wire-auction')).toHaveCount(0);
    await expect(wire.getByText(fedTitle)).toBeVisible();
  });
}

test('failed refresh labels a retained schedule as cached after its last auction closes', async ({ page }) => {
  const data = deskWireFixture('XAUUSD');
  data.auctions = data.auctions.slice(0, 1);
  await page.route(wireUrl, route => route.fulfill({ json: data }), { times: 1 });
  await page.goto('/markets/XAUUSD');
  const wire = panel(page);
  await expect(wire).toContainText('10-Year Note');
  await expect(wire).toContainText('TreasuryDirect: ok');
  await page.route(wireUrl, route => route.fulfill({ status: 503, json: {} }));
  await wire.getByRole('button', { name: 'Refresh wire' }).click();
  await expect(wire.getByRole('status')).toContainText('Showing retained wire data');
  await expect(wire).toContainText('10-Year Note');

  await page.clock.setFixedTime(new Date('2026-12-29T18:00:01Z'));
  await expect(wire).toContainText(treasuryMessages.stale);
  await expect(wire).not.toContainText(treasuryMessages.empty);
  await expect(wire.locator('.desk-wire-auction')).toHaveCount(0);
  await expect(wire.getByText(fedTitle)).toBeVisible();
});

test('badges and relative ages distinguish linked Fed news from unlinked BoJ text', async ({ page }) => {
  await page.goto('/markets/USDJPY');
  const items = panel(page).locator('.desk-wire-item');
  const fed = items.filter({ hasText: fedTitle });
  const boj = items.filter({ hasText: bojTitle });
  await expect(fed.locator('.desk-wire-badge')).toHaveText('Fed');
  await expect(fed.locator('time')).toHaveText('15 min ago');
  await expectExternal(fed.getByRole('link', { name: fedTitle }),
    'https://www.federalreserve.gov/newsevents/pressreleases/minutes.htm');
  await expect(boj.locator('.desk-wire-badge')).toHaveText('BoJ');
  await expect(boj.locator('time')).toHaveText('2 h ago');
  await expect(boj.getByText(bojTitle, { exact: true })).toBeVisible();
  await expect(boj.locator('a, [role=link]')).toHaveCount(0);
});

test('partial outage and failed refresh keep the available feed until independent wire recovery', async ({ page }) => {
  const partial = deskWireFixture('USDJPY');
  partial.degraded = true;
  partial.headlines = partial.headlines.filter(row => row.bankId !== 'boj');
  partial.sources[2] = { ...partial.sources[2], status: 'failed', fetchedAt: null };
  let biasRequests = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/bias') biasRequests++;
  });
  await page.route(wireUrl, route => route.fulfill({ json: partial }), { times: 1 });
  await page.goto('/markets/USDJPY');
  const wire = panel(page);
  const refresh = wire.getByRole('button', { name: 'Refresh wire' });
  await expect(wire.getByRole('status')).toContainText('Some official feeds');
  await expect(wire).toContainText('Bank of Japan: failed');
  await expect(wire.getByText(fedTitle)).toBeVisible();
  await expect(bias(page)).toContainText('+42%');
  const initialRequests = biasRequests;

  await page.route(wireUrl, route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await refresh.click();
  await expect(wire.getByRole('status')).toContainText('Showing retained wire data');
  await expect(wire.getByText(fedTitle)).toBeVisible();
  await expect(wire).toContainText('10-Year Note');
  await expect(bias(page)).toContainText('+42%');

  await refresh.click();
  await expect(wire.getByText(bojTitle)).toBeVisible();
  await expect(wire.getByRole('status')).toHaveCount(0);
  await expect(bias(page)).toContainText('+42%');
  expect(biasRequests).toBe(initialRequests);
});

declare global {
  interface Window {
    recordBrief: (value: string) => Promise<void>;
  }
}

// Keep clipboard writes inside the browser context, away from the user's OS clipboard.
async function captureClipboard(page: Page, deny = false) {
  const writes: string[] = [];
  await page.exposeFunction('recordBrief', (text: string) => { writes.push(text); });
  await page.addInitScript(blocked => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(text: string) {
        if (blocked) throw new DOMException('Denied', 'NotAllowedError');
        await window.recordBrief(text);
      },
    } });
    Object.defineProperty(document, 'execCommand', { value: () => false });
  }, deny);
  return writes;
}

test('one click writes the selected brief once and announces Copied politely', async ({ page }) => {
  const writes = await captureClipboard(page);
  await page.goto('/markets/USDJPY');
  await expect(panel(page).getByText(bojTitle)).toBeVisible();
  await page.getByRole('button', { name: 'Copy desk brief' }).click();
  await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  await expect(page.locator('[aria-live="polite"]').filter({ hasText: 'Desk brief copied to clipboard.' })).toHaveCount(1);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain('MACROFLOW DESK BRIEF — USDJPY');
  expect(writes[0]).toContain('Bullish (+42%)');
  expect(writes[0]).toContain('10-Year Note');
  expect(writes[0]).toContain(bojTitle);
  expect(writes[0]).toContain('untrusted third-party text');
});

test('throwing clipboard fallback removes the temporary textarea and returns focus to Copy', async ({ page }) => {
  await page.goto('/markets/XAUUSD');
  const copy = page.getByRole('button', { name: 'Copy desk brief' });
  await expect(copy).toBeEnabled();
  const attempt = await page.evaluateHandle(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined });
    const state = { command: '', selectedBrief: false };
    document.execCommand = command => {
      state.command = command;
      const field = document.activeElement;
      state.selectedBrief = field instanceof HTMLTextAreaElement && field.value.includes('MACROFLOW DESK BRIEF');
      throw new DOMException('Copy blocked', 'NotAllowedError');
    };
    return state;
  });
  await copy.click();
  await expect(page.locator('.research-copy-error')).toBeVisible();
  expect(await attempt.jsonValue()).toEqual({ command: 'copy', selectedBrief: true });
  await expect(page.locator('body > textarea')).toHaveCount(0);
  await expect(copy).toBeFocused();
});

test('clipboard and fallback denial show a retryable error without claiming success', async ({ page }) => {
  const writes = await captureClipboard(page, true);
  await page.goto('/markets/XAUUSD');
  const copy = page.getByRole('button', { name: 'Copy desk brief' });
  await copy.click();
  await expect(page.locator('.research-copy-error[aria-live="polite"]')).toContainText('Check browser clipboard permissions');
  await expect(copy).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Copied', exact: true })).toHaveCount(0);
  expect(writes).toEqual([]);
});

for (const pending of [true, false]) {
  test('copy includes the bias when the wire is ' + (pending ? 'pending' : 'unavailable'), async ({ page }) => {
    const writes = await captureClipboard(page);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(wireUrl, async route => {
      if (pending) await gate;
      await route.fulfill({ status: 503, json: {} });
    });
    try {
      await page.goto('/markets/XAUUSD');
      await expect(panel(page).getByRole('status')).toContainText(pending ? 'Loading official wire' : 'refresh failed');
      await page.getByRole('button', { name: 'Copy desk brief' }).click();
      await expect.poll(() => writes.length).toBe(1);
      expect(writes[0]).toContain('Bullish (+42%)');
      expect(writes[0]).toContain(pending ? 'Pending or unavailable at copy time' : 'Unavailable (wire refresh failed)');
    } finally {
      release();
    }
    await expect(panel(page).getByRole('status')).toContainText('refresh failed');
  });
}

test('copy is disabled without a bias read', async ({ page }) => {
  await page.route('**/api/bias*', route => route.fulfill({ status: 503, json: {} }));
  await page.goto('/markets/XAUUSD');
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Analysis could not be refreshed');
  await expect(page.getByRole('button', { name: 'Copy desk brief' })).toBeDisabled();
});

test('wire requests start on detail and follow the selected market, never the dashboard', async ({ page }) => {
  const symbols: (string | null)[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/desk-wire') symbols.push(url.searchParams.get('symbol'));
  });
  await page.goto('/');
  const gold = page.getByRole('link', { name: /^XAUUSD: .*View full analysis\.$/ });
  await expect(gold).toBeVisible();
  expect(symbols).toEqual([]);
  await gold.click();
  await expect(panel(page).getByText(fedTitle)).toBeVisible();
  expect(symbols).toEqual(['XAUUSD']);
  await page.getByRole('navigation', { name: 'Choose a market' }).getByRole('link', { name: 'USDJPY' }).click();
  await expect(panel(page).getByText(bojTitle)).toBeVisible();
  expect(symbols).toEqual(['XAUUSD', 'USDJPY']);
});

for (const [width, zoom] of [[1440, 100], [900, 100], [375, 100], [375, 200]]) {
  test('WCAG AA, text contrast and reflow at ' + width + 'px and ' + zoom + '% text', async ({ page }) => {
    await page.setViewportSize({ width, height: width === 375 ? 812 : 1000 });
    await page.goto('/markets/USDJPY');
    await expect(panel(page).getByText(bojTitle)).toBeVisible();
    if (zoom === 200) await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const { violations } = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    expect.soft(violations.map(v => ({ rule: v.id, nodes: v.nodes.map(n => n.target) }))).toEqual([]);
    expect.soft(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);

    for (const selector of ['.research-action-secondary', '.desk-wire-urgency', '.desk-wire-badge', '.desk-wire-panel']) {
      const elements = page.locator(selector);
      await expect(elements.first()).toBeVisible();
      for (const element of await elements.all()) {
        const bg = await readColor(element);
        const samples = selector === '.desk-wire-panel'
          ? await element.locator('h2, h3, .market-panel-note, .desk-wire-item time, .desk-wire-item-title a, .desk-wire-sources li').all()
          : [element];
        expect(samples.length).toBeGreaterThan(0);
        for (const sample of samples) {
          expect.soft(contrast(await readColor(sample, 'color'), bg), selector + ' ' + await sample.textContent())
            .toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
}
