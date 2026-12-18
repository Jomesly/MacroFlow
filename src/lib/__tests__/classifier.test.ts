import { describe, expect, it } from 'vitest';
import { articleText, classifyHeadline, classifierOptions, createEventFromClassification } from '../api/classifier';
import { FORECAST_V7_POLICY, FORECAST_V8_POLICY } from '../scoring-policy';

function hasSignal(text: string, category: string, value: string): boolean {
  return classifyHeadline(text).some((result) => result.category === category && result.value === value);
}

describe('classifyHeadline', () => {
  it('does not classify bare USD mentions as dollar strength or weakness', () => {
    const results = classifyHeadline('USD steady ahead of Fed decision');

    expect(results.filter((result) => result.category === 'dollar_strength')).toHaveLength(0);
  });

  it('does not classify bare NFP mentions as both strong and weak employment', () => {
    const results = classifyHeadline('NFP due Friday as traders await jobs data');

    expect(results.filter((result) => result.category === 'employment')).toHaveLength(0);
  });

  it('does not classify bare treasuries mentions as yield direction', () => {
    const results = classifyHeadline('Treasuries steady before inflation report');

    expect(results.filter((result) => result.category === 'yields')).toHaveLength(0);
  });

  it('does not classify bare Nasdaq mentions as risk-on or risk-off', () => {
    const results = classifyHeadline('Nasdaq awaits earnings from major technology names');

    expect(results.filter((result) => result.category === 'risk_sentiment')).toHaveLength(0);
  });

  it('does not classify bare ceasefire mentions as geopolitical easing', () => {
    const results = classifyHeadline('Ceasefire holding in eastern Ukraine');
    expect(results.filter((result) => result.category === 'geopolitical' && result.value === 'easing')).toHaveLength(0);
  });

  it('classifies ceasefire deal as geopolitical easing', () => {
    expect(hasSignal('Ceasefire deal reached between parties', 'geopolitical', 'easing')).toBe(true);
  });

  it('infers country from headline text for sensitive categories', () => {
    const results = classifyHeadline('UK CPI rises 0.3% as BoE holds rates');
    const inflation = results.find((r) => r.category === 'inflation');
    expect(inflation?.country).toBe('GB');
  });

  it('does not infer country for non-sensitive categories', () => {
    const results = classifyHeadline('Nasdaq rallies on tech earnings');
    const risk = results.find((r) => r.category === 'risk_sentiment');
    expect(risk?.country).toBeUndefined();
  });

  it('does not infer US from the pronoun "us" in lowercase text', () => {
    const results = classifyHeadline('Retail sales data surprises us with strong growth');
    const retail = results.find((r) => r.category === 'retail_sales');
    expect(retail?.country).toBeUndefined();
  });

  it('still infers US from capitalized "US" in headline', () => {
    const results = classifyHeadline('US CPI comes in hot, inflation fears grow');
    const inflation = results.find((r) => r.category === 'inflation');
    expect(inflation?.country).toBe('US');
  });

  it('still infers GB from "UK" in headline', () => {
    const results = classifyHeadline('UK inflation cools sharply, pound slides');
    const inflation = results.find((r) => r.category === 'inflation');
    expect(inflation?.country).toBe('GB');
  });

  it('does not classify standalone "uncertainty" as risk_off', () => {
    const results = classifyHeadline('Fed decision creates some uncertainty ahead of the meeting');
    expect(results.filter((r) => r.category === 'risk_sentiment' && r.value === 'risk_off')).toHaveLength(0);
  });

  it('still classifies "panic selling grips markets amid crisis" as risk_off', () => {
    expect(hasSignal('panic selling grips markets amid crisis', 'risk_sentiment', 'risk_off')).toBe(true);
  });

  it('does not classify "Gold surges to new highs this week" as risk_off', () => {
    const results = classifyHeadline('Gold surges to new highs this week');
    expect(results.filter((r) => r.category === 'risk_sentiment' && r.value === 'risk_off')).toHaveLength(0);
  });

  it('does not classify BoE rate hike mention as fed_tone hawkish', () => {
    const results = classifyHeadline("Bank of England's Mann suggests reduced rate hike bets boost case for action");
    expect(results.filter((r) => r.category === 'fed_tone' && r.value === 'hawkish')).toHaveLength(0);
  });

  it('still classifies Fed rate hike mention as fed_tone hawkish', () => {
    expect(hasSignal('Fed signals rate hike as inflation persists', 'fed_tone', 'hawkish')).toBe(true);
  });

  it('does not produce contradictory dollar signals from cross-clause text', () => {
    const results = classifyHeadline('South African rand strengthens as dollar tumbles after weak US jobs data');
    const dollarStrong = results.filter((r) => r.category === 'dollar_strength' && r.value === 'strong');
    const dollarWeak = results.filter((r) => r.category === 'dollar_strength' && r.value === 'weak');
    expect(dollarStrong).toHaveLength(0);
    expect(dollarWeak.length).toBeGreaterThanOrEqual(1);
  });

  it('still classifies same-clause dollar climb as dollar_strength strong', () => {
    expect(hasSignal('Dollar climbs to two-week high on hawkish Fed comments', 'dollar_strength', 'strong')).toBe(true);
  });

  it('still classifies clear directional headlines', () => {
    expect(hasSignal('USD gains as dollar strength returns', 'dollar_strength', 'strong')).toBe(true);
    expect(hasSignal('Nonfarm payrolls beat expectations', 'employment', 'strong')).toBe(true);
    expect(hasSignal('Treasuries sell off as yield up across curve', 'yields', 'rising')).toBe(true);
    expect(hasSignal('Nasdaq rallies as technology shares gain', 'risk_sentiment', 'risk_on')).toBe(true);
  });

  it('ignores personal-finance and estate-planning stories that mention market risk', () => {
    const headline = "They Move $800,000 Into a Medicaid Trust at the Market's October Peak";
    const leads = [
      'The couple feared a market crash could derail retirement, so they moved assets into a Medicaid trust as part of their estate plan.',
      'With stocks falling and panic gripping markets, this retired couple asks whether a trust can protect their savings and help pay for Medicaid.',
      'A financial adviser explains how retirement accounts and estate planning can help families navigate market turmoil and preserve wealth.',
    ];

    expect(classifyHeadline(headline)).toEqual([]);
    for (const lead of leads) {
      expect(classifyHeadline(`${headline}. ${lead}`)).toEqual([]);
    }
    expect(classifyHeadline('Should you rebalance your 401(k) as panic grips markets?')).toEqual([]);
    expect(classifyHeadline('How irrevocable trusts protect retirement accounts during market turmoil')).toEqual([]);
  });

  it('preserves macro and market risk signals including overlapping policy or real-estate terms', () => {
    expect(hasSignal('Fed signals rate cut as inflation cools', 'fed_tone', 'dovish')).toBe(true);
    expect(hasSignal('US CPI comes in hot', 'inflation', 'high')).toBe(true);
    expect(hasSignal('Nonfarm payrolls miss expectations', 'employment', 'weak')).toBe(true);
    expect(hasSignal('Gold surges to a record high', 'asset_sentiment', 'bullish')).toBe(true);
    expect(hasSignal('Stocks plunge as panic grips markets amid crisis', 'risk_sentiment', 'risk_off')).toBe(true);
    expect(hasSignal('Dow falls as UnitedHealth plunges on Medicaid probe', 'risk_sentiment', 'risk_off')).toBe(true);
    expect(hasSignal('Treasury yields surge as Senate passes Medicaid cuts bill', 'yields', 'rising')).toBe(true);
    expect(hasSignal('Gold rallies as Social Security trust fund warning fuels fiscal crisis fears', 'asset_sentiment', 'bullish')).toBe(true);
    expect(hasSignal("Yen surges as Japan's giant retirement savings fund shifts into domestic bonds", 'yen_strength', 'strong')).toBe(true);
    expect(hasSignal('Stocks rally on real estate plan', 'risk_sentiment', 'risk_on')).toBe(true);
  });
});

describe('classifyHeadline under v8', () => {
  const v7Options = classifierOptions(FORECAST_V7_POLICY);
  const v8Options = classifierOptions(FORECAST_V8_POLICY);

  it.each([
    ['Hot U.S. CPI – TD Securities', []],
    ['Analysts at U.S. Bank expect hot U.S. CPI', []],
    ['Hot U.S. CPI – Reuters', ['inflation:high']],
  ])('distinguishes analyst views from news reports with "U.S." in "%s"', (headline, expectedV8) => {
    expect(classifyHeadline(headline, v8Options).map(({ category, value }) => `${category}:${value}`)).toEqual(expectedV8);
    expect(classifyHeadline(headline, v7Options)).toEqual([]);
  });

  it.each([
    'Should you rebalance your 401(k) as panic grips markets?',
    'Retirement accounts: what to do as stocks slump',
    'U.S. retirement accounts: what to do as stocks slump',
    'Estate planning as panic grips markets',
    'How living trusts protect savings during market turmoil',
    'How irrevocable trusts protect savings during market turmoil',
    'Stocks slump as a couple moves assets into a Medicaid trust',
  ])('filters market language in the personal-finance headline "%s"', (headline) => {
    expect(classifyHeadline(headline, v8Options)).toEqual([]);
  });

  it('preserves the v7 risk signal after the "U.S." headline split', () => {
    expect(classifyHeadline('U.S. retirement accounts: what to do as stocks slump', v7Options)).toEqual([
      expect.objectContaining({ category: 'risk_sentiment', value: 'risk_off' }),
    ]);
  });

  it.each([
    ['Fed signals rate cut as inflation cools', 'fed_tone', 'dovish'],
    ['Dow falls as UnitedHealth plunges on Medicaid probe', 'risk_sentiment', 'risk_off'],
    ['Treasury yields surge as Senate passes Medicaid cuts bill', 'yields', 'rising'],
    ['Gold rallies as Social Security trust fund warning fuels fiscal crisis fears', 'asset_sentiment', 'bullish'],
    ["Yen surges as Japan's giant retirement savings fund shifts into domestic bonds", 'yen_strength', 'strong'],
    ['Stocks rally on real estate plan', 'risk_sentiment', 'risk_on'],
    ['Stocks rally on real estate planning reforms', 'risk_sentiment', 'risk_on'],
  ])('preserves the macro or market signal in "%s"', (headline, category, value) => {
    expect(classifyHeadline(headline, v8Options)).toContainEqual(expect.objectContaining({ category, value }));
  });

  it.each([
    ['Hot U.S. CPI lifts yields', 'inflation', 'high'],
    ['GDP growth slows in the second quarter', 'gdp', 'miss'],
    ['PMI sinks as demand weakens', 'pmi', 'miss'],
  ])('recognizes economic-data wording in "%s"', (headline, category, value) => {
    expect(classifyHeadline(headline, v8Options)).toContainEqual(expect.objectContaining({ category, value }));
  });
});

describe('createEventFromClassification', () => {
  it('uses the passed publishedAt timestamp when provided', () => {
    const classified = classifyHeadline('Fed signals rate hike')[0];
    const fixedDate = '2025-01-15T10:30:00.000Z';
    const event = createEventFromClassification(classified, 'test', undefined, fixedDate);
    expect(event.timestamp).toBe(fixedDate);
  });

  it('falls back to current time when no publishedAt is provided', () => {
    const classified = classifyHeadline('Fed signals rate hike')[0];
    const before = Date.now();
    const event = createEventFromClassification(classified, 'test');
    const after = Date.now();
    const eventTime = new Date(event.timestamp).getTime();
    expect(eventTime).toBeGreaterThanOrEqual(before);
    expect(eventTime).toBeLessThanOrEqual(after);
  });
});

describe('other central banks', () => {
  const categories = (text: string) => classifyHeadline(text).map((r) => `${r.category}:${r.value}`);

  it('assigns a named bank move to that bank, never to the Fed', () => {
    expect(categories('ECB cuts rates as growth stalls')).toContain('ecb_tone:dovish');
    expect(categories('European Central Bank cuts rates as growth stalls')).not.toContain('fed_tone:dovish');
    expect(categories('Bank of Japan hikes rates for the first time this year')).toContain('boj_tone:hawkish');
    expect(categories('RBA raises cash rate again')).toContain('rba_tone:hawkish');
    expect(categories('Reserve Bank of New Zealand cuts official cash rate')).toEqual(['rbnz_tone:dovish']);
  });

  it('ignores a move that is being ruled out', () => {
    expect(categories('ECB unlikely to cut rates this year')).not.toContain('ecb_tone:dovish');
  });
});

describe.each([
  ['v7', classifierOptions(FORECAST_V7_POLICY)],
  ['v8', classifierOptions(FORECAST_V8_POLICY)],
] as const)('live headline regressions under %s', (_policy, options) => {
  const signals = (text: string, category: string) =>
    classifyHeadline(text, options).filter((row) => row.category === category).map((row) => row.value);

  it.each([
    "Japan's central bank raises benchmark interest rate in bid to stabilise inflation",
    'Russia inflation pressures keep rate hike risk alive',
    'Russia: Inflation pressures keep rate hike risk alive - Commerzbank',
  ])('does not treat foreign policy as Fed policy: %s', (headline) => {
    expect(signals(headline, 'fed_tone')).toEqual([]);
  });

  it('recognizes a Japan central bank rate increase as BoJ hawkish', () => {
    expect(signals("Japan's central bank raises benchmark interest rate in bid to stabilise inflation", 'boj_tone')).toContain('hawkish');
  });

  it.each(['Nordea', 'Commerzbank', 'ING', 'Rabobank'])
    ('ignores an ASCII-hyphen bank view credited to %s', (bank) => {
      expect(signals(`US Dollar: Hawkish Fed supports 3–6 month outlook - ${bank}`, 'fed_tone')).toEqual([]);
    });

  it.each([
    'Gold heads for second straight weekly loss amid hawkish Fed outlook',
    'United States Dollar Index eyes eighth straight weekly gain amid hawkish Fed outlook',
    'Balchunas Likens Bitcoin ETF Slump to QQQ in 2002 as Fed Rattles Stocks',
    'Gold slips on hawkish Fed outlook',
  ])('ignores background Fed policy in a market headline: %s', (headline) => {
    expect(signals(headline, 'fed_tone')).toEqual([]);
  });

  it('does not borrow Fed tone from an ETF comparison article summary', () => {
    const text = articleText(
      'Balchunas Likens Bitcoin ETF Slump to QQQ in 2002 as Fed Rattles Stocks',
      'The hawkish Fed rate path rattles stocks as investors brace for continued tightening. ETF analyst Eric Balchunas compared the Bitcoin fund decline with QQQ in 2002.',
      400,
    );
    expect(signals(text, 'fed_tone')).toEqual([]);
  });

  it('does not score a mixed pre-bell ETF and futures recap as broad risk-off', () => {
    expect(signals('Exchange-Traded Funds Lower, Equity Futures Mixed Pre-Bell Friday as Chip Stocks Slip', 'risk_sentiment')).not.toContain('risk_off');
  });

  it.each([
    ['Markets mixed as Wall Street tumbles', 'risk_off'],
    ['Wall Street tumbles, stocks mixed in Europe', 'risk_off'],
    ['Exchange-Traded Funds Lower Pre-Bell Thursday as Stocks Plunge', 'risk_off'],
    ['Exchange-Traded Funds, Equity Futures Higher Pre-Bell Wednesday as Nvidia Stock Recovers', 'risk_on'],
  ])('keeps broad market direction in a mixed or pre-bell headline: %s', (headline, sentiment) => {
    expect(signals(headline, 'risk_sentiment')).toContain(sentiment);
  });

  it.each([
    ['Fed raises interest rates by 25 bps', 'hawkish'],
    ['Hawkish Fed signals fewer rate cuts', 'hawkish'],
    ['Powell says Fed is in no hurry to cut rates', 'hawkish'],
    ['Fed cuts rates by 50 bps - Reuters', 'dovish'],
  ])('keeps direct Fed policy news: %s', (headline, tone) => {
    expect(signals(headline, 'fed_tone')).toContain(tone);
  });

  it.each(['Reuters', 'Bloomberg', 'CNBC', 'FXStreet', 'Wall Street Journal'])
    ('keeps an ASCII-hyphen news agency credit from %s', (agency) => {
      expect(signals(`Fed cuts rates by 50 bps - ${agency}`, 'fed_tone')).toContain('dovish');
    });

  it('keeps a broad equity selloff as risk-off', () => {
    expect(signals('Wall Street tumbles as stocks plunge on tariff shock', 'risk_sentiment')).toContain('risk_off');
  });
});
