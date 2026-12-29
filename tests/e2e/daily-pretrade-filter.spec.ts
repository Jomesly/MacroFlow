import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { FORECAST_VERSION_V7, FORECAST_VERSION_V9, FORECAST_VERSION_V10 } from '../../src/lib/scoring-policy';
import type { BiasApiResponse } from '../../src/lib/types';
import { calendarFixture, fixture, macroFixture } from './fixtures/market';
import { contrast, readColor } from './helpers/colors';

const issuedAt = '2026-12-29T14:00:00.000Z';
const release = { title: 'US CPI', currency: 'USD', time: '2026-12-29T14:45:00.000Z', minutesUntil: 45 };
const tags = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'];

function board(): BiasApiResponse {
  return {
    ...fixture, timestamp: issuedAt, nextEvent: null,
    data: fixture.data.slice(0, 4).map(row => {
      const alert = row.symbol === 'XAUUSD';
      const neutral = row.biasScore === 0;
      return {
        ...row, lastUpdated: issuedAt, signal: 'neutral', conviction: 'low',
        grade: { grade: 'none', side: null, checks: [{ id: 'fresh_news', label: 'Fresh catalyst', passed: false }] },
        forecast: {
          modelVersion: FORECAST_VERSION_V10, issuedAt, expiresAt: '2026-12-29T18:00:00.000Z', horizonHours: 4,
          basis: 'macro', summary: 'Macro only', sourceCount: 0, latestEvidenceAt: issuedAt, latestNewsAt: null,
          macroBiasScore: row.biasScore, probability: null, limitations: [],
          deskContext: {
            tape: {
              dxy: { change: 0.35, unit: '%', direction: 'strong', source: 'DXY', alignment: neutral ? 'neutral' : row.biasScore > 0 ? 'opposes' : 'supports' },
              yields: { change: -0.06, unit: 'pp', direction: 'falling', source: 'ZN=F', alignment: neutral ? 'neutral' : row.biasScore > 0 ? 'supports' : 'opposes' },
            },
            room: alert
              ? { status: 'extended', extended: true, edge: 'high', positionPct: 97, roomToHighBps: 6, roomToLowBps: 194, blockedInDirection: true }
              : { status: 'open', extended: false, positionPct: 50, roomToHighBps: 100, roomToLowBps: 100, blockedInDirection: false },
            eventRisk: alert ? { status: 'event_soon', nextEvent: release, label: 'US CPI in 45m' } : { status: 'clear', label: 'Clear for 4h' },
          },
        },
      };
    }),
  };
}

async function mockDesk(page: Page, body: BiasApiResponse, clock: 'fixed' | 'ticking' = 'fixed') {
  if (clock === 'ticking') await page.clock.install({ time: new Date(issuedAt) });
  else await page.clock.setFixedTime(new Date(issuedAt));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/api/calendar/consensus', route => route.fulfill({ json: { events: [], archiveStatus: 'ok' } }));
  await page.route('**/api/calendar', route => route.fulfill({ json: calendarFixture }));
  await page.route('**/api/macro-context', route => route.fulfill({ json: macroFixture }));
  await page.route('**/api/bias*', route => {
    const symbol = new URL(route.request().url()).searchParams.get('symbol');
    return route.fulfill({ json: { ...body, data: body.data.filter(row => !symbol || row.symbol === symbol) } });
  });
  const record = { n: 12, wins: 9, hitRate: 0.75, interval95: [0.47, 0.91], days: 8, avgReturnBps: 3, proven: false };
  await page.route('**/api/signals/track-record', route => route.fulfill({
    json: { available: true, version: FORECAST_VERSION_V10, overall: { A: record, B: record }, bySymbol: {} },
  }));
}

async function audit(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  const { violations } = await new AxeBuilder({ page }).withTags(tags).analyze();
  expect(violations.map(v => ({ rule: v.id, nodes: v.nodes.map(n => n.target) }))).toEqual([]);
}

async function auditContrast(card: Locator, stale: boolean, state: string) {
  const background = await readColor(card);
  const text = card.locator('.market-desk-strip, .market-desk-item, .market-window.is-outdated');
  await expect(text).toHaveCount(stale ? 6 : 5);
  for (const node of await text.all()) {
    const ratio = contrast(await readColor(node, 'color'), background);
    expect(ratio, state + ' ' + await node.textContent()).toBeGreaterThanOrEqual(4.5);
  }
}

for (const [width, zoom] of [[900, 100], [1440, 100], [375, 100], [375, 200]]) {
  test(`four small no-call tiles at ${width}px and ${zoom}% text size`, async ({ page }) => {
    const body = board();
    await mockDesk(page, body);
    await page.setViewportSize({ width, height: 1000 });
    const cards = page.locator('.market-card[data-size="sm"]');
    for (const stale of [false, true]) {
      body.stale = stale;
      await page.goto('/');
      if (zoom === 200) {
        await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
        await expect(page.locator('html')).toHaveCSS('font-size', '32px');
      }
      await expect(cards).toHaveCount(4);
      await expect(cards.locator('.market-desk-strip')).toHaveCount(4);
      await expect(cards.locator('.market-window.is-outdated')).toHaveCount(stale ? 4 : 0);
      await page.evaluate(() => document.fonts.ready);
      if (width >= 900) {
        const positions = await cards.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().left));
        expect(new Set(positions).size).toBe(4);
      }
      await page.mouse.move(0, 0);
      for (const card of await cards.all()) {
        const symbol = await card.locator('h3').innerText();
        const alert = symbol === 'XAUUSD';
        const link = card.locator('.market-card-main');
        await expect(card.locator('.market-direction')).toContainText(stale ? 'Outdated read' : 'No Macro Call');
        await expect(link).toHaveAccessibleName(stale ? /outdated read, refresh before trading/i : /no macro call, trade technicals/i);
        await expect(card.locator('.conviction-meter')).toHaveAttribute('data-level', '0');
        await expect(link).toHaveAccessibleDescription(/DXY.*10Y.*24h/);
        await expect(card.locator('.market-desk-item')).toHaveText([
          /DXY \+0\.35%/, /10Y -0\.06pp/, alert ? '24h 97% · High ext.' : '24h 50%',
          stale ? 'Events outdated' : alert ? 'US CPI in 45m' : 'Clear 4h',
        ]);
        if (stale) {
          await expect(card).not.toContainText(/Clear 4h|Trade technicals/i);
          await expect(card.locator('.market-meta')).toContainText('refresh before trading');
        } else {
          await expect(card.locator('.market-meta')).toContainText('Trade technicals');
        }
        const strip = card.locator('.market-desk-strip');
        await expect(strip).toBeVisible();
        expect(await strip.evaluate(el => {
          const bounds = el.closest('.market-card')!.getBoundingClientRect();
          return [...el.children].every(item => {
            const box = item.getBoundingClientRect();
            return box.left >= bounds.left && box.right <= bounds.right && box.bottom <= bounds.bottom;
          });
        }), symbol + ' strip fits inside the card').toBe(true);
        await auditContrast(card, stale, 'normal');
        await link.focus();
        await expect(link).toBeFocused();
        await auditContrast(card, stale, 'focus');
        await link.blur();
        await link.hover();
        expect(await card.evaluate(el => el.matches(':hover'))).toBe(true);
        await auditContrast(card, stale, 'hover');
        await page.mouse.move(0, 0);
      }
      await audit(page);
    }
  });
}

test('detail shows the complete pre-trade filter, badge and matching record, then hides it for v9', async ({ page }) => {
  const body = board();
  await mockDesk(page, body);
  await page.goto('/markets/XAUUSD');
  const panel = page.getByRole('region', { name: 'Daily pre-trade filter' });
  await expect(panel).toBeVisible();
  await expect(panel.locator('dt')).toHaveText(['US Dollar (DXY · 6h)', 'US 10Y Yields (ZN=F · 6h)', '24h Range & Room', '4h Event Risk']);
  await expect(panel.locator('dd')).toHaveText(['+0.35%', '-0.06pp', '97% of 24h range', 'US CPI in 45m']);
  await expect(panel).toContainText('Strong · opposes lean');
  await expect(panel).toContainText('Falling · supports lean');
  await expect(panel).toContainText('6.0 bps to high · 194.0 bps to low · Extended in lean direction');
  const checks = page.getByRole('region', { name: 'Signal checks' });
  await expect(checks.locator('strong')).toHaveText('No Macro Call · Trade Technicals');
  const record = page.getByRole('region', { name: 'Track record', exact: true });
  await expect(record).toContainText('75%');
  const method = page.locator('.research-methodology');
  await method.locator('summary').click();
  await expect(method).toContainText('4.5-hour half-life for market and risk headlines');
  await expect(method).toContainText('score magnitude of at least 25');
  await expect(method).toContainText('distinct identified outlets');
  await expect(method).not.toContainText('score magnitude of at least 30');

  // Keep the already-rendered v10 track record in memory and refresh only the bias.
  for (const row of body.data) row.forecast!.modelVersion = FORECAST_VERSION_V9;
  await page.getByRole('button', { name: 'Refresh analysis', exact: true }).click();
  await expect(method).toContainText('3-hour half-life for market and risk headlines');
  await expect(method).toContainText('score magnitude of at least 30');
  await expect(method).not.toContainText(/4\.5-hour|score magnitude of at least 25|distinct identified outlets/);
  await expect(record).toHaveCount(0);
});

async function expectPausedBadges(page: Page) {
  const warning = 'Outdated read · refresh before trading';
  await expect(page.locator('.research-direction')).toHaveText('Outdated read');
  await expect(page.locator('.research-assessment dt:text-is("Conviction") + dd')).toHaveText(warning);
  await expect(page.getByRole('region', { name: 'Signal checks' }).locator('strong')).toHaveText(warning);
}

test('outdated detail replaces calendar clearance with a refresh warning', async ({ page }) => {
  const body = board();
  await mockDesk(page, body);
  await page.goto('/markets/DJ30');
  const panel = page.getByRole('region', { name: 'Daily pre-trade filter' });
  await expect(panel).toContainText('Clear for 4h');
  body.stale = true;
  await page.getByRole('button', { name: 'Refresh analysis', exact: true }).click();
  await expect(panel).toContainText('Outdated read');
  await expect(panel).toContainText('Refresh analysis');
  await expect(panel).not.toContainText('Clear for 4h');
  await expectPausedBadges(page);
});

for (const grade of ['A', 'B'] as const) {
  for (const reason of ['stale', 'expired'] as const) {
    test(`${reason} grade ${grade} pauses both the card and the detailed call`, async ({ page }) => {
      const body = board();
      const high = grade === 'A';
      const symbol = high ? 'US100' : 'GBPUSD';
      const row = body.data.find(item => item.symbol === symbol)!;
      row.grade = { grade, side: high ? 'long' : 'short', checks: [] };
      row.signal = high ? 'strong_buy' : 'sell';
      row.conviction = high ? 'high' : 'medium';
      row.alignment = {
        modelVersion: 'macro-test', horizonHours: 4, status: 'aligned', marketConfirmation: 'confirming',
        context: {
          asOf: issuedAt, regime: 'growth_sensitive', rateSpread: 0, rateObservationDate: issuedAt.slice(0, 10),
          inflation: 'cooling', growth: 'expanding', labor: 'improving', complete: true, reasons: [],
        },
        reasons: [], probability: null, validation: 'unvalidated',
      };
      row.forecast!.macroSignal = row.signal;
      row.forecast!.components = { news: null, macro: { score: row.biasScore, weight: 1 } };
      body.stale = false;
      await mockDesk(page, body);
      await page.goto('/');
      const card = page.locator('.market-card').filter({ has: page.getByRole('heading', { name: symbol, exact: true }) });
      const meter = card.locator('.conviction-meter');
      const link = card.locator('.market-card-main');
      await expect(meter).toHaveAttribute('data-level', high ? '3' : '2');
      await expect(card.locator('.market-direction')).toContainText(high ? 'High conviction' : 'Medium conviction');
      await expect(card).toContainText('Clear 4h');
      const highCount = page.locator('.summary-facts > span').filter({ hasText: 'high conviction' }).locator('strong');
      await expect(highCount).toHaveText(high ? '1/4' : '0/4');

      if (reason === 'stale') {
        body.stale = true;
        await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      } else {
        // No stale flag or new response. The on-screen call must expire as the local clock moves.
        await page.clock.setFixedTime(new Date(Date.parse(row.forecast!.expiresAt) + 60_000));
      }

      await expect(card).toHaveAttribute('data-outdated', 'true');
      await expect(highCount).toHaveText('0/4');
      await expect(meter).toHaveAttribute('data-level', '0');
      await expect(card.locator('.market-direction')).toContainText('Outdated read');
      await expect(card.locator('.market-meta')).toContainText('refresh before trading');
      await expect(card).toContainText('Events outdated');
      const callWords = /high conviction|medium conviction|trade technicals|clear 4h|high probability|unproven|\b(?:buy|sell|long|short)\b/i;
      await expect(card).not.toContainText(callWords);
      await expect(link).toHaveAccessibleName(/outdated read, refresh before trading/i);
      await expect(link).not.toHaveAccessibleName(callWords);

      await link.click();
      await expect(page).toHaveURL(new RegExp('/markets/' + symbol + '$'));
      await expectPausedBadges(page);
      await expect(page.locator('dt:text-is("Bias call") + dd')).toHaveText('outdated (paused)');
      const panel = page.getByRole('region', { name: 'Daily pre-trade filter' });
      await expect(panel).toContainText('Outdated read');
      await expect(panel).not.toContainText('Clear for 4h');
      await page.locator('.research-methodology summary').click();
      await expect(page.locator('dt:text-is("Forecast call") + dd')).toHaveText('outdated (paused)');

      const alignment = page.getByRole('region', { name: 'Four-hour macro alignment' });
      await expect(alignment).toContainText('separate macro signal: outdated (paused)');
      await expect(alignment).not.toContainText(/\b(buy|sell)\b/i);
      const comparison = page.getByRole('region', { name: 'Compare with your technical setup' });
      const direction = comparison.getByLabel('Your technical direction');
      const status = comparison.getByRole('status');
      for (const side of ['short', 'long']) {
        await direction.selectOption(side);
        await expect(status).toHaveText('This read is outdated. Refresh analysis before comparing against your technical setup.');
      }

      // A fresh response must restore the separate signal and re-enable the selected comparison.
      body.stale = false;
      if (reason === 'expired') {
        body.timestamp = row.forecast!.issuedAt = '2026-12-29T18:01:00.000Z';
        row.forecast!.expiresAt = '2026-12-29T22:01:00.000Z';
      }
      await page.getByRole('button', { name: 'Refresh analysis', exact: true }).click();
      await expect(alignment).toContainText(high ? 'separate macro signal: strong buy' : 'separate macro signal: sell');
      await expect(status).toContainText(high ? 'Aligned: your long setup' : 'Conflict: your long setup');
    });
  }
}

test('the card countdown advances between refreshes even when the issued forecast never changes', async ({ page }) => {
  await mockDesk(page, board(), 'ticking');
  await page.goto('/');
  const risk = page.locator('#desk-XAUUSD .market-desk-item').last();
  await expect(risk).toHaveText('US CPI in 45m');
  // The first jump is shorter than the five-minute poll, and the second crosses it.
  await page.clock.fastForward(2 * 60_000);
  await expect(risk).toHaveText('US CPI in 43m');
  await page.clock.fastForward(4 * 60_000);
  await expect(risk).toHaveText('US CPI in 39m');
});

test('v7 detail uses the prior UTC day for both cash tape legs', async ({ page }) => {
  const body = board();
  const forecast = body.data.find(row => row.symbol === 'XAUUSD')!.forecast!;
  forecast.modelVersion = FORECAST_VERSION_V7;
  forecast.deskContext!.tape.yields.source = '^TNX';
  await mockDesk(page, body);
  await page.goto('/markets/XAUUSD');
  const panel = page.getByRole('region', { name: 'Daily pre-trade filter' });
  await expect(panel.locator('dt')).toHaveText([
    'US Dollar (DXY · prior UTC day)', 'US 10Y Yields (^TNX · prior UTC day)', '24h Range & Room', '4h Event Risk',
  ]);
  await expect(panel).not.toContainText('6h');
});
