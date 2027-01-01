import { test, expect } from '@playwright/test';
import { fixture, calendarFixture, macroFixture } from './fixtures/market';
import { mockMarketExtras } from './fixtures/desk-wire';
import type { BiasApiResponse } from '../../src/lib/types';

let body: BiasApiResponse;
test.beforeEach(async ({page}) => {
  body = structuredClone(fixture);
  await page.route('**/api/bias*', route => {
    const symbol = new URL(route.request().url()).searchParams.get('symbol');
    return route.fulfill({json: {...body, data: symbol ? body.data.filter(r => r.symbol === symbol) : body.data}});
  });
  await page.route('**/api/calendar/consensus', route => route.fulfill({json: {events: [], archiveStatus: 'ok'}}));
  await page.route('**/api/calendar', route => route.fulfill({json: calendarFixture}));
  await page.route('**/api/macro-context', route => route.fulfill({json: macroFixture}));
  await mockMarketExtras(page);
});

test('signed bias percentages and low conviction remain visible without calibration', async ({page}) => {
  body = {...body, data: body.data.map(r => ({...r, biasScore: -98, biasPercent: -98, probability: undefined, direction: 'bearish', conviction: 'low'}))};
  await page.goto('/');
  await expect(page.locator('.market-card')).toHaveCount(5);
  await expect(page.locator('.market-score').first()).toHaveText('Bearish');
  await expect(page.locator('.market-percent').first()).toHaveText('98%');
  await expect(page.locator('.market-direction').first()).toHaveText('Low conviction');
  await expect(page.locator('.market-grid')).not.toContainText('Probability unavailable');
  await page.goto('/markets/XAUUSD');
  await expect(page.locator('.research-bias strong')).toHaveText('-98%');
  await expect(page.getByRole('region', {name: 'Current market bias'})).toContainText('High conviction requires at least 50% magnitude');
});

for (const sign of [1, -1]) {
  test(`an older high-conviction payload at ${sign * 26}% is guarded on both surfaces`, async ({ page }) => {
    // Cards show the sign as the bias word, so the direction has to agree with the percentage.
    body.data = body.data.map(r => ({ ...r, biasPercent: sign * 26, direction: sign > 0 ? 'bullish' : 'bearish', conviction: 'high' }));
    await page.goto('/');
    await expect(page.locator('.market-card')).toHaveCount(5);
    await expect(page.locator('.market-direction').first()).toHaveText('Low conviction');
    await expect(page.locator('.market-card[data-conviction="high"]')).toHaveCount(0);
    await expect(page.locator('.market-score').first()).toHaveText(sign > 0 ? 'Bullish' : 'Bearish');
    await expect(page.locator('.market-percent').first()).toHaveText('26%');
    await page.goto('/markets/XAUUSD');
    await expect(page.locator('.research-bias strong')).toHaveText(`${sign > 0 ? '+' : '-'}26%`);
    await expect(page.locator('.market-research')).toHaveAttribute('data-conviction', 'low');
    await page.route('**/api/bias*', route => route.fulfill({ status: 503, json: {} }));
    await page.getByRole('button', {name: 'Refresh analysis', exact: true}).click();
    await expect(page.getByRole('main').getByRole('alert')).toBeVisible();
    await expect(page.locator('.market-research')).toHaveAttribute('data-conviction', 'low');
  });
  test(`refresh updates the percentage and conviction together for sign ${sign}`, async ({ page }) => {
    body.data = body.data.map(r => ({ ...r, biasPercent: sign * 49, conviction: 'low' }));
    await page.goto('/markets/XAUUSD');
    await expect(page.locator('.research-bias strong')).toHaveText(`${sign > 0 ? '+' : '-'}49%`);
    await expect(page.locator('.market-research')).toHaveAttribute('data-conviction', 'low');
    body.data = body.data.map(r => ({ ...r, biasPercent: sign * 50, conviction: 'high' }));
    await page.getByRole('button', {name: 'Refresh analysis', exact: true}).click();
    await expect(page.locator('.research-bias strong')).toHaveText(`${sign > 0 ? '+' : '-'}50%`);
    await expect(page.locator('.market-research')).toHaveAttribute('data-conviction', 'high');
    body.data = body.data.map(r => ({ ...r, biasPercent: sign * 49, conviction: 'low' }));
    await page.getByRole('button', {name: 'Refresh analysis', exact: true}).click();
    await expect(page.locator('.research-bias strong')).toHaveText(`${sign > 0 ? '+' : '-'}49%`);
    await expect(page.locator('.market-research')).toHaveAttribute('data-conviction', 'low');
  });
}

test('both signs at the 50 threshold rank above weaker readings', async ({page}) => {
  body.data = body.data.map((r, i) => {
    const value = [-50, 49, 50, 0, -80][i];
    return {...r, biasScore: value, biasPercent: value, direction: value < 0 ? 'bearish' : value > 0 ? 'bullish' : 'neutral'};
  });
  await page.goto('/');
  await expect(page.locator('.market-card h3')).toHaveText(['BTCUSD', 'US100', 'XAUUSD', 'GBPUSD', 'DJ30']);
  await expect(page.locator('.market-score')).toHaveText(['Bearish', 'Bullish', 'Bearish', 'Bullish', 'Neutral']);
  await expect(page.locator('.market-percent')).toHaveText(['80%', '50%', '50%', '49%', '—']);
});

test('technical comparison preserves the bias and failed refresh retains a labeled previous read', async ({page}) => {
  await page.goto('/markets/BTCUSD');
  await expect(page.locator('.research-bias strong')).toHaveText('-55%');
  await page.getByLabel('Your technical direction').selectOption('short');
  await expect(page.getByRole('status').filter({hasText: 'Aligned: your short setup agrees with the bearish bias'})).toBeVisible();
  await page.getByLabel('Your technical direction').selectOption('long');
  await expect(page.getByRole('status').filter({hasText: 'Conflict: your long setup trades against the bearish bias'})).toBeVisible();
  await expect(page.locator('.research-bias strong')).toHaveText('-55%');
  await page.route('**/api/bias*', route => route.fulfill({status: 503, json: {error: 'Unavailable'}}));
  await page.getByRole('button', {name: 'Refresh analysis', exact: true}).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('last successful read');
  await expect(page.locator('.research-bias strong')).toHaveText('-55%');
  await expect(page.locator('.research-freshness')).toContainText('Outdated read.');
});
