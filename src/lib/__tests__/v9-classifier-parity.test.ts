import { describe, expect, it } from 'vitest';
import { classifyHeadline, classifierOptions } from '../api/classifier';
import { FORECAST_V8_POLICY as v8, FORECAST_V9_POLICY as v9 } from '../scoring-policy';
import golden from './fixtures/headlines-golden.json';

// The legacy classifier suites run with MACROFLOW_FORECAST_POLICY=v7, so they never exercised v9.
// These tests pin v9 to v8 on the same headlines so any unintended v9 classifier drift fails loudly.
const labels = (headline: string, policy: typeof v9) =>
  classifyHeadline(headline, classifierOptions(policy)).map(row => [row.category, row.value, row.symbol].filter(Boolean).join(':'));
const riskLabels = (headline: string, policy: typeof v9) => labels(headline, policy).filter(label => label.startsWith('risk_sentiment'));

describe('v9 foreign-region equity wraps (B1)', () => {
  it.each([
    ['Gulf markets rise as investors assess Iran war', 'risk_sentiment:risk_on'],
    ['Gulf markets slide as investors assess Iran war', 'risk_sentiment:risk_off'],
    ['Asian markets tumble as tariff fears grow', 'risk_sentiment:risk_off'],
    ['European markets fall on weak PMI', 'risk_sentiment:risk_off'],
  ])('emits no US risk_sentiment for "%s"', (headline, wrongLabel) => {
    expect(riskLabels(headline, v8)).toEqual([]);
    expect(riskLabels(headline, v9)).toEqual([]);
    expect(labels(headline, v9)).not.toContain(wrongLabel);
  });

  it('keeps non-risk reads on a foreign wrap: only risk_sentiment is dropped', () => {
    expect(labels('European markets fall on weak PMI', v8)).toEqual(['pmi:miss']);
    expect(labels('European markets fall on weak PMI', v9)).toEqual(['pmi:miss']);
  });

  it.each([
    'Oil markets rally as investors assess Iran war',
    'Oil markets slide as investors assess Iran war',
    'Bond markets tumble as tariff fears grow',
    'Bond markets fall on weak PMI',
  ])('does not treat "oil/bond markets" as a foreign equity wrap: %s', headline => {
    // v8 reads these as US risk sentiment; "<asset> markets" is not a foreign region, so v9 must agree.
    expect(riskLabels(headline, v8).length).toBeGreaterThan(0);
    expect(labels(headline, v9)).toEqual(labels(headline, v8));
  });
});

describe('v9 keeps v8 reads for "what it means" and fiscal-crisis wording (S1)', () => {
  it.each([
    'Gold rallies as Social Security trust fund warning fuels fiscal crisis fears',
    'Fed hikes by 50bp: what it means for investors',
    'CPI hotter than expected: what it means for investors',
    'Dollar slides as US jobs miss: what it means for investors',
  ])('v9 labels equal v8 labels and are non-empty: %s', headline => {
    const v8Labels = labels(headline, v8);
    expect(v8Labels.length).toBeGreaterThan(0);
    expect(labels(headline, v9)).toEqual(v8Labels);
  });

  it('keeps the gold headline directional: asset_sentiment:bullish:XAUUSD and risk_off', () => {
    const result = labels('Gold rallies as Social Security trust fund warning fuels fiscal crisis fears', v9);
    expect(result).toContain('asset_sentiment:bullish:XAUUSD');
    expect(result).toContain('risk_sentiment:risk_off');
  });
});

describe('v9 original live false positives stay suppressed', () => {
  it.each([
    "VIX Today: What Wall Street's Fear Gauge Is Telling Investors",
    'Why the 60/40 portfolio is still doing its job',
    'Bank stocks appear to be pricing in a recession',
  ])('v9 emits nothing for "%s"', headline => {
    expect(labels(headline, v9)).toEqual([]);
  });

  it.each([
    ['U.K. stocks tumble on risk-off mood', true],
    ['UAE stocks slide as Iran strikes oil tankers in the Gulf', true],
    // v8 is already silent here; pinned so v9 never starts reading a bare European wrap as US risk.
    ['European stocks fall', false],
  ])('emits no US risk_sentiment for the foreign equity wrap "%s"', (headline, v8ReadsRisk) => {
    expect(riskLabels(headline, v8).length > 0).toBe(v8ReadsRisk);
    expect(riskLabels(headline, v9)).toEqual([]);
  });
});

// Over-match guards: a foreign/personal-finance phrase appearing alongside a real US catalyst must not
// suppress the US read. v8 reads each of these, so v9 must read exactly the same labels.
const US_CATALYST_OVER_MATCH_GUARDS = [
  'Canada tariffs spark selloff as stocks tumble',
  'Powell hawkish as UK inflation jumps, stocks slide',
  'Germany inflation jumps as Fed hawks send stocks lower',
  'Iran strikes Israel, stocks plunge',
  'Stocks slide after Fed hike; London shares fall too',
  '60/40 portfolio suffers worst day as stocks and bonds sell off on hot CPI',
  '60/40 portfolio hit as Fed hikes by 50bp',
  'CPI hotter than expected as your Social Security COLA rises',
  'Claiming Social Security early: CPI hot print lifts COLA',
];

describe('v9 keeps real US catalysts next to foreign or personal-finance wording', () => {
  // v9 == v8 itself is asserted by the parity corpus below; this makes sure each case can discriminate.
  it.each(US_CATALYST_OVER_MATCH_GUARDS)('v8 reads a US catalyst, so the case is meaningful: %s', headline => {
    expect(labels(headline, v8).length).toBeGreaterThan(0);
  });
});

// Intended v9 suppressions only. Keep literal and small; each entry names its class.
const INTENDED_V9_SUPPRESSIONS = new Set<string>([
  // class: evergreen / explainer / personal-investing title
  "VIX Today: What Wall Street's Fear Gauge Is Telling Investors",
  'Explainer: What is a recession?',
  // class: foreign-only equity wrap
  'UAE stocks slide as Iran strikes oil tankers in the Gulf',
  'S&P/ASX 200 falls as risk sentiment worsens',
  'U.K. stocks tumble on risk-off mood',
  // class: soft "appear/seem to be pricing in a recession" chatter
  'Markets appear to be pricing in a recession',
  'Bank stocks appear to be pricing in a recession',
]);

// Headlines used by the legacy classifier.test.ts, asset-momentum.test.ts, classifier-live and v9 suites.
const GUARDED_HEADLINES = [
  // v8 already suppresses these foreign "<region> markets" wraps (B1); v9 must match it, not diverge.
  'Gulf markets rise as investors assess Iran war',
  'Gulf markets slide as investors assess Iran war',
  'Asian markets tumble as tariff fears grow',
  'European markets fall on weak PMI',
  'Oil markets rally as investors assess Iran war',
  'Bond markets tumble as tariff fears grow',
  'Why the 60/40 portfolio is still doing its job',
  'USD steady ahead of Fed decision',
  'NFP due Friday as traders await jobs data',
  'Treasuries steady before inflation report',
  'Nasdaq awaits earnings from major technology names',
  'Ceasefire holding in eastern Ukraine',
  'Ceasefire deal reached between parties',
  'UK CPI rises 0.3% as BoE holds rates',
  'Nasdaq rallies on tech earnings',
  'Retail sales data surprises us with strong growth',
  'US CPI comes in hot, inflation fears grow',
  'UK inflation cools sharply, pound slides',
  'Fed decision creates some uncertainty ahead of the meeting',
  'panic selling grips markets amid crisis',
  'Gold surges to new highs this week',
  "Bank of England's Mann suggests reduced rate hike bets boost case for action",
  'Fed signals rate hike as inflation persists',
  'South African rand strengthens as dollar tumbles after weak US jobs data',
  'Dollar climbs to two-week high on hawkish Fed comments',
  'USD gains as dollar strength returns',
  'Nonfarm payrolls beat expectations',
  'Treasuries sell off as yield up across curve',
  'Nasdaq rallies as technology shares gain',
  "They Move $800,000 Into a Medicaid Trust at the Market's October Peak",
  'Fed signals rate cut as inflation cools',
  'US CPI comes in hot',
  'Nonfarm payrolls miss expectations',
  'Gold surges to a record high',
  'Stocks plunge as panic grips markets amid crisis',
  'Dow falls as UnitedHealth plunges on Medicaid probe',
  'Treasury yields surge as Senate passes Medicaid cuts bill',
  "Yen surges as Japan's giant retirement savings fund shifts into domestic bonds",
  'Stocks rally on real estate plan',
  'Stocks rally on real estate planning reforms',
  'Hot U.S. CPI – TD Securities',
  'Analysts at U.S. Bank expect hot U.S. CPI',
  'Hot U.S. CPI – Reuters',
  'Should you rebalance your 401(k) as panic grips markets?',
  'Retirement accounts: what to do as stocks slump',
  'U.S. retirement accounts: what to do as stocks slump',
  'Estate planning as panic grips markets',
  'How living trusts protect savings during market turmoil',
  'How irrevocable trusts protect savings during market turmoil',
  'How irrevocable trusts protect retirement accounts during market turmoil',
  'Stocks slump as a couple moves assets into a Medicaid trust',
  'Hot U.S. CPI lifts yields',
  'GDP growth slows in the second quarter',
  'PMI sinks as demand weakens',
  'Fed signals rate hike',
  'ECB cuts rates as growth stalls',
  'European Central Bank cuts rates as growth stalls',
  'Bank of Japan hikes rates for the first time this year',
  'RBA raises cash rate again',
  'Reserve Bank of New Zealand cuts official cash rate',
  'ECB unlikely to cut rates this year',
  "Japan's central bank raises benchmark interest rate in bid to stabilise inflation",
  'Russia inflation pressures keep rate hike risk alive',
  'Russia: Inflation pressures keep rate hike risk alive - Commerzbank',
  'US Dollar: Hawkish Fed supports 3–6 month outlook - Nordea',
  'Gold heads for second straight weekly loss amid hawkish Fed outlook',
  'United States Dollar Index eyes eighth straight weekly gain amid hawkish Fed outlook',
  'Balchunas Likens Bitcoin ETF Slump to QQQ in 2002 as Fed Rattles Stocks',
  'Gold slips on hawkish Fed outlook',
  'Exchange-Traded Funds Lower, Equity Futures Mixed Pre-Bell Friday as Chip Stocks Slip',
  'Markets mixed as Wall Street tumbles',
  'Wall Street tumbles, stocks mixed in Europe',
  'Exchange-Traded Funds Lower Pre-Bell Thursday as Stocks Plunge',
  'Exchange-Traded Funds, Equity Futures Higher Pre-Bell Wednesday as Nvidia Stock Recovers',
  'Fed raises interest rates by 25 bps',
  'Hawkish Fed signals fewer rate cuts',
  'Powell says Fed is in no hurry to cut rates',
  'Fed cuts rates by 50 bps - Reuters',
  'Wall Street tumbles as stocks plunge on tariff shock',
  'Traders price out Fed rate cuts after hot jobs data',
  'This Stock Market Selloff Could Block the Fed’s Rate Hikes',
  'Fed rate hike bets climb after hot CPI',
  'Stocks slash losses as Fed cuts rates',
  'Fed hikes rates by 25 basis points',
  'What are the main events for today?',
  'Ackman urges Fed to cut rates',
  'Fed’s Waller says a December hike is likely',
  'Gold firmed after soft CPI',
  "France's 2027 economic growth forecast of 1% at risk of being downgraded, minister says",
  'UK GDP growth slows to 0.1% in third quarter',
  'US economic growth accelerates to 3.1% in third quarter',
  'S&P 500 falls as yields climb',
  'Economists expect two more rate hikes next year',
  'Nasdaq jumps',
  'Nasdaq soars',
  'QQQ jumps',
  'SPY soars',
  'DIA sinks',
  'Greece stocks higher at close of trade; Athens General Composite up 0.53%',
  'Market angst is driving investors into low-volatility stocks as AI trade stumbles. Anxiety in the U.S. stock market has surged amid a sharp selloff in artificial intelligence names.',
  'US enters recession, investors flee stocks',
  'What is driving gold higher today?',
  'Tariffs on Canada and Mexico rattle markets',
  'Stocks tumble as tariffs on Canada and Mexico stoke risk-off mood',
  'US CPI rises 0.4% in May',
  'Fed hikes rates by 25 basis points',
  'US retail sales jump 0.8% in May',
  'BoJ delays rate hikes',
  'Stocks slump as oil markets tumble on weak demand',
];

const corpus = [
  ...new Set([...golden.map(row => row.text), ...GUARDED_HEADLINES, ...US_CATALYST_OVER_MATCH_GUARDS, ...INTENDED_V9_SUPPRESSIONS]),
];

describe('v9 classifier parity with v8 on the guarded corpus', () => {
  it('guards a meaningful corpus', () => {
    expect(corpus.length).toBeGreaterThanOrEqual(150);
  });

  it.each(corpus.filter(headline => !INTENDED_V9_SUPPRESSIONS.has(headline)))('v9 labels equal v8 labels: %s', headline => {
    expect(labels(headline, v9)).toEqual(labels(headline, v8));
  });

  it.each([...INTENDED_V9_SUPPRESSIONS])('intended suppression still differs from v8 (no stale allow-list entry): %s', headline => {
    expect(labels(headline, v9)).not.toEqual(labels(headline, v8));
  });
});
