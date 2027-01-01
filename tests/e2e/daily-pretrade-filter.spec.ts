import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { FORECAST_VERSION_V7, FORECAST_VERSION_V9, FORECAST_VERSION_V10 } from '../../src/lib/scoring-policy';
import type { BiasApiResponse } from '../../src/lib/types';
import { calendarFixture, fixture, macroFixture } from './fixtures/market';
import { mockDeskWire } from './fixtures/desk-wire';
import { contrast } from './helpers/colors';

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
  await mockDeskWire(page);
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
  expect.soft(violations.map(v => ({ rule: v.id, nodes: v.nodes.map(n => n.target) }))).toEqual([]);
}

// Apply the card's CSS filter to both colors, including the desaturated outdated state.
async function auditContrast(surface: Locator, selector: string, state: string) {
  const { background, samples } = await surface.evaluate((element, selector) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d')!;
    const style = getComputedStyle(element);
    context.filter = style.filter;
    function rgb(color: string) {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
    }
    return {
      background: rgb(style.backgroundColor),
      samples: Array.from(element.querySelectorAll(selector), node => ({
        text: node.textContent, color: rgb(getComputedStyle(node).color),
      })),
    };
  }, selector);
  expect(samples.length).toBeGreaterThan(0);
  for (const { text, color } of samples) {
    expect(contrast(color, background), state + ' ' + text).toBeGreaterThanOrEqual(4.5);
  }
}

const calls = [
  { symbol: 'US500', name: 'S&P 500', grade: 'A', side: 'long', signal: 'strong_buy', label: 'High · Long', level: '3' },
  { symbol: 'BTCUSD', name: 'Bitcoin', grade: 'A', side: 'short', signal: 'strong_sell', label: 'High · Short', level: '3' },
  { symbol: 'EURUSD', name: 'Euro / US Dollar', grade: 'B', side: 'long', signal: 'buy', label: 'Medium · Long', level: '2' },
  { symbol: 'USDJPY', name: 'US Dollar / Japanese Yen', grade: 'B', side: 'short', signal: 'sell', label: 'Medium · Short', level: '2' },
] as const;

function mixedBoard() {
  const body = board();
  for (const { symbol, name, grade, side, signal } of calls) {
    const template = body.data.find(row => row.symbol === (side === 'long' ? 'US100' : 'GBPUSD'))!;
    body.data.push({
      ...template, symbol, name, grade: { grade, side, checks: [] }, signal,
      conviction: grade === 'A' ? 'high' : 'medium',
    });
  }
  return body;
}

const cardText = 'h3, .market-name > span, .market-score, .market-percent, .market-percent small, .market-direction';
const removedCopy = /trade technicals|no news in 6 h|unproven|no macro call|clear (?:for )?4h|US CPI|DXY|10Y|24h/i;

async function expectSignal(card: Locator, label: string, level: string, accessibleName: string) {
  const direction = card.locator('.market-direction');
  await expect(direction).toBeVisible();
  await expect(direction).toHaveText(label);
  const meter = direction.locator('.conviction-meter');
  await expect(meter).toBeVisible();
  await expect(meter).toHaveAttribute('data-level', level);
  const link = card.locator('.market-card-main');
  await expect(link).toHaveAttribute('aria-label', accessibleName);
  await expect(link).toHaveAccessibleName(accessibleName);
  await expect(link).toHaveAccessibleDescription('');
  await expect(card).not.toContainText(removedCopy);
}

for (const [width, zoom] of [[900, 100], [1440, 100], [375, 100], [375, 200]]) {
  test.describe(`graded cards at ${width} CSS pixels and ${zoom}% scale`, () => {
    // Emulate the effective viewport and pixel ratio after zoom, and enlarge the root text too.
    test.use({ viewport: { width, height: 1000 }, deviceScaleFactor: zoom / 100 });
    test('fresh and outdated calls stay readable and accessible', async ({ page }) => {
      await checkBoard(page, width, zoom);
    });
  });
}

async function checkBoard(page: Page, width: number, zoom: number) {
  const body = mixedBoard();
  await mockDesk(page, body);
  const cards = page.locator('.market-card');
  const small = page.locator('.market-card[data-size="sm"]');
  const records: string[] = [];
  page.on('request', request => {
    if (request.url().endsWith('/api/signals/track-record')) records.push(request.url());
  });
  for (const stale of [false, true]) {
    body.stale = stale;
    await page.goto('/');
    if (zoom === 200) {
      await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
      await expect(page.locator('html')).toHaveCSS('font-size', '32px');
    }
    await expect(cards).toHaveCount(body.data.length);
    await expect(small).toHaveCount(4);
    await expect(cards.locator('.market-desk-strip, .market-meta, .market-window, .bias-history, .bias-history-empty')).toHaveCount(0);
    await expect(page.locator('.market-card[data-outdated="true"]')).toHaveCount(stale ? body.data.length : 0);
    await page.evaluate(() => document.fonts.ready);
    if (width >= 900) {
      const positions = await small.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().left));
      expect(new Set(positions).size).toBe(4);
    }
    await page.mouse.move(0, 0);
    for (const { symbol, name, biasPercent } of body.data) {
      const card = cards.filter({ has: page.getByRole('heading', { name: symbol, exact: true }) });
      const link = card.locator('.market-card-main');
      const call = calls.find(item => item.symbol === symbol);
      const label = stale ? 'Outdated' : call?.label ?? 'No Call';
      const level = stale ? '0' : call?.level ?? '0';
      const bias = biasPercent > 0 ? 'Bullish' : biasPercent < 0 ? 'Bearish' : 'Neutral';
      const strength = biasPercent ? Math.abs(biasPercent) + '%' : '—';
      const status = label.toLowerCase().replace(' · ', ' ');
      const read = biasPercent ? `${bias}, ${strength} strength` : bias;
      await expectSignal(card, label, level, `${symbol}: ${read}, ${status}. View full analysis.`);
      await expect(card.locator('.market-name > span').first()).toHaveText(name);
      await expect(card.locator('.market-score')).toHaveText(bias);
      await expect(card.locator('.market-percent')).toHaveText(strength);
      const layout = await link.evaluate(el => {
        const score = el.querySelector('.market-score')!;
        const percent = el.querySelector('.market-percent')!.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(score);
        const bias = range.getBoundingClientRect();
        return {
          overflow: el.scrollWidth - el.clientWidth,
          overlap: bias.bottom > percent.top && bias.right > percent.left,
        };
      });
      expect.soft(layout, symbol + ' card layout').toEqual({ overflow: 0, overlap: false });
      await auditContrast(card, cardText, symbol + ' normal');
      await link.focus();
      await expect(link).toBeFocused();
      await auditContrast(card, cardText, symbol + ' focus');
      await link.blur();
      await link.hover();
      expect(await card.evaluate(el => el.matches(':hover'))).toBe(true);
      await auditContrast(card, cardText, symbol + ' hover');
      await page.mouse.move(0, 0);
    }
    await audit(page);
    expect(records).toEqual([]);
  }
}

test('legacy forecasts retain news age while graded cards without forecasts omit history', async ({ page }) => {
  const body = board();
  for (const row of body.data) {
    if (row.symbol === 'XAUUSD' || row.symbol === 'GBPUSD') {
      delete row.grade;
      if (row.symbol === 'XAUUSD') row.forecast!.latestNewsAt = '2026-12-29T13:15:00.000Z';
    } else {
      delete row.forecast;
      // Exercise both the sparkline and empty-history fallback paths.
      if (row.symbol === 'DJ30') row.history = [];
    }
  }
  await mockDesk(page, body);
  await page.goto('/');
  const card = (symbol: string) => page.locator('.market-card').filter({
    has: page.getByRole('heading', { name: symbol, exact: true }),
  });
  for (const [symbol, age] of [['XAUUSD', 'Newest news 45 min ago'], ['GBPUSD', 'No news in 6 h']]) {
    const legacy = card(symbol);
    await expect(legacy.locator('.market-window')).toBeVisible();
    await expect(legacy.locator('.market-window')).toHaveText('4h');
    await expect(legacy.locator('.market-meta')).toBeVisible();
    await expect(legacy.locator('.market-meta')).toHaveText(age);
    await expect(legacy.locator('.market-desk-strip')).toHaveCount(0);
  }
  for (const symbol of ['US100', 'DJ30']) {
    const graded = card(symbol);
    await expect(graded.locator('.market-direction')).toHaveText('No Call');
    await expect(graded.locator('.bias-history, .bias-history-empty, .market-window, .market-meta')).toHaveCount(0);
  }
});

test('a graded direction change updates the call without a flip notice', async ({ page }) => {
  const body = mixedBoard();
  const row = body.data.find(item => item.symbol === 'US500')!;
  await mockDesk(page, body);
  await page.goto('/');
  const card = page.locator('.market-card').filter({ has: page.getByRole('heading', { name: 'US500', exact: true }) });
  await expect(card.locator('.market-score')).toHaveText('Bullish');
  await expectSignal(card, 'High · Long', '3', 'US500: Bullish, 65% strength, high long. View full analysis.');

  row.direction = 'bearish';
  row.biasScore = row.biasPercent = -58;
  row.signal = 'strong_sell';
  row.grade = { grade: 'A', side: 'short', checks: [] };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();

  await expect(card.locator('.market-score')).toHaveText('Bearish');
  await expect(card.locator('.market-percent')).toHaveText('58%');
  await expectSignal(card, 'High · Short', '3', 'US500: Bearish, 58% strength, high short. View full analysis.');
  await expect(card.locator('.flip-notice')).toHaveCount(0);
  await expect(card).not.toContainText(/bias changed from|\b(?:changed|bullish|long)\b/i);
  await expect(card.getByRole('link')).toHaveCount(1);
  expect(await page.evaluate(key => sessionStorage.getItem(key), `mf-direction-${FORECAST_VERSION_V10}-US500`)).toBeNull();
});

test('a failed refresh pauses graded calls until the next successful read', async ({ page }) => {
  await mockDesk(page, mixedBoard());
  await page.goto('/');
  const highCount = page.locator('.summary-facts > span').filter({ hasText: 'high conviction' }).locator('strong');
  await expect(highCount).toHaveText('2/8');
  const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
  await page.route('**/api/bias', route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await refresh.click();
  await expect(highCount).toHaveText('0/8');
  await expect(page.locator('.market-card[data-outdated="true"]')).toHaveCount(8);
  const card = page.locator('.market-card').filter({ has: page.getByRole('heading', { name: 'US500', exact: true }) });
  await expectSignal(card, 'Outdated', '0', 'US500: Bullish, 65% strength, outdated. View full analysis.');
  await refresh.click();
  await expect(highCount).toHaveText('2/8');
  await expectSignal(card, 'High · Long', '3', 'US500: Bullish, 65% strength, high long. View full analysis.');
});

async function auditDetail(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await auditContrast(page.locator('.research-hero'), '.research-direction, .research-assessment dt, .research-assessment dd', 'bias');
  await auditContrast(page.locator('.research-desk-filter'), 'h2, dt, dd, .research-note', 'filter');
  await auditContrast(page.getByRole('region', { name: 'Signal checks' }), 'strong, .research-note, li', 'checks');
  await expect(page.getByRole('main')).not.toContainText(/trade technicals|no macro call/i);
  await audit(page);
}

test('detail shows the complete pre-trade filter, badge and matching record, then hides it for v9', async ({ page }) => {
  const body = board();
  const checksData = body.data.find(row => row.symbol === 'XAUUSD')!.grade!.checks;
  checksData.push(
    { id: 'macro_match', label: 'Macro backdrop', passed: true },
    { id: 'two_sources', label: 'Two fresh sources', passed: false },
    { id: 'agreement', label: 'Evidence agreement', passed: true },
    { id: 'market_confirms', label: 'Tape confirmation', passed: false },
    { id: 'no_event_risk', label: 'Event clearance', passed: false },
    { id: 'healthy_inputs', label: 'Healthy inputs', passed: true },
    { id: 'room_to_run', label: 'Room to run', passed: false, detail: 'Near the 24h high' },
  );
  await mockDesk(page, body);
  await page.goto('/markets/XAUUSD');
  const panel = page.getByRole('region', { name: 'Daily pre-trade filter' });
  await expect(panel).toBeVisible();
  await expect(panel.locator('dt')).toHaveText(['US Dollar (DXY · 6h)', 'US 10Y Yields (ZN=F · 6h)', '24h Range & Room', '4h Event Risk']);
  await expect(panel.locator('dt + dd')).toHaveText(['+0.35%', '-0.06pp', '97% of 24h range', 'US CPI in 45m']);
  await expect(panel).toContainText('Strong · opposes lean');
  await expect(panel).toContainText('Falling · supports lean');
  await expect(panel).toContainText('6.0 bps to high · 194.0 bps to low · Extended in lean direction');
  const checks = page.getByRole('region', { name: 'Signal checks' });
  await expect(checks.locator('strong')).toHaveText('No Call');
  await expect(checks.getByRole('listitem')).toHaveText(checksData.map(check =>
    (check.passed ? 'Passed: ' : 'Not met: ') + check.label + (check.detail ?? ''),
  ));
  await expect(checks.locator('.signal-check-detail')).toHaveText('Near the 24h high');
  await expect(page.locator('.research-direction')).toHaveText('No Call');
  await expect(page.locator('.research-assessment dt:text-is("Conviction") + dd')).toHaveText('No Call');
  const record = page.getByRole('region', { name: 'Track record', exact: true });
  await expect(record).toContainText('75%');
  const method = page.locator('.research-methodology');
  await method.locator('summary').click();
  await expect(method).toContainText('4.5-hour half-life for market and risk headlines');
  await expect(method).toContainText('score magnitude of at least 25');
  await expect(method).toContainText('distinct identified outlets');
  await expect(method).not.toContainText('score magnitude of at least 30');
  await auditDetail(page);

  // Keep the already-rendered v10 track record in memory and refresh only the bias.
  for (const row of body.data) row.forecast!.modelVersion = FORECAST_VERSION_V9;
  await page.getByRole('button', { name: 'Refresh analysis', exact: true }).click();
  await expect(method).toContainText('3-hour half-life for market and risk headlines');
  await expect(method).toContainText('score magnitude of at least 30');
  await expect(method).not.toContainText(/4\.5-hour|score magnitude of at least 25|distinct identified outlets/);
  await expect(record).toHaveCount(0);
  await expect(checks.locator('strong')).toHaveText('No Call');
  await auditDetail(page);
});

async function expectPausedBadges(page: Page) {
  const warning = 'Outdated read · refresh before trading';
  await expect(page.locator('.research-direction')).toHaveText('Outdated read');
  await expect(page.locator('.research-assessment dt:text-is("Conviction") + dd')).toHaveText(warning);
  await expect(page.getByRole('region', { name: 'Signal checks' }).locator('strong')).toHaveText(warning);
  const panel = page.getByRole('region', { name: 'Daily pre-trade filter' });
  await expect(panel.locator('dt:text-is("4h Event Risk") + dd')).toHaveText('Outdated read');
  await expect(panel).toContainText('Refresh analysis to verify upcoming high-impact releases.');
  await expect(panel).not.toContainText(/Clear for 4h|Verified calendar|US CPI/);
}

test('outdated detail replaces calendar clearance with a refresh warning', async ({ page }) => {
  const body = board();
  await mockDesk(page, body);
  await page.goto('/markets/DJ30');
  const panel = page.getByRole('region', { name: 'Daily pre-trade filter' });
  await expect(panel).toContainText('Clear for 4h');
  body.stale = true;
  await page.getByRole('button', { name: 'Refresh analysis', exact: true }).click();
  await expectPausedBadges(page);
  await auditDetail(page);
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
      const link = card.locator('.market-card-main');
      const read = high ? 'US100: Bullish, 65% strength' : 'GBPUSD: Bearish, 28% strength';
      const label = high ? 'High · Long' : 'Medium · Short';
      await expectSignal(card, label, high ? '3' : '2', read + (high ? ', high long' : ', medium short') + '. View full analysis.');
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
      await expectSignal(card, 'Outdated', '0', read + ', outdated. View full analysis.');
      const callWords = /\b(?:high|medium|buy|sell|long|short|call)\b/i;
      await expect(card).not.toContainText(callWords);
      await expect(link).not.toHaveAccessibleName(callWords);
      await auditContrast(card, cardText, reason);

      await link.click();
      await expect(page).toHaveURL(new RegExp('/markets/' + symbol + '$'));
      await expectPausedBadges(page);
      await expect(page.locator('dt:text-is("Bias call") + dd')).toHaveText('outdated (paused)');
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

      await auditDetail(page);
      // A fresh response must restore the separate signal and re-enable the selected comparison.
      body.stale = false;
      if (reason === 'expired') {
        body.timestamp = row.forecast!.issuedAt = '2026-12-29T18:01:00.000Z';
        row.forecast!.expiresAt = '2026-12-29T22:01:00.000Z';
      }
      await page.getByRole('button', { name: 'Refresh analysis', exact: true }).click();
      await expect(alignment).toContainText(high ? 'separate macro signal: strong buy' : 'separate macro signal: sell');
      await expect(status).toContainText(high ? 'Aligned: your long setup' : 'Conflict: your long setup');
      await expect(page.locator('.research-direction')).toHaveText(label);
      await expect(page.getByRole('region', { name: 'Signal checks' }).locator('strong')).toHaveText(label);
      await expect(page.locator('dt:text-is("4h Event Risk") + dd')).toHaveText('Clear for 4h');
    });
  }
}

test('the detail countdown advances between refreshes even when the issued forecast never changes', async ({ page }) => {
  await mockDesk(page, board(), 'ticking');
  await page.goto('/markets/XAUUSD');
  const risk = page.getByRole('region', { name: 'Daily pre-trade filter' }).locator('dt:text-is("4h Event Risk") + dd');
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
  await auditDetail(page);
});
