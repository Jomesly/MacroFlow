import { describe, expect, it } from 'vitest';
import { articleText, classifyHeadline, classifierOptions, regexHeadlineExtractor } from '../api/classifier';
import { FORECAST_POLICIES as policies } from '../scoring-policy';
import golden from './fixtures/headlines-golden.json';

const { v7, v8, v9, v10 } = policies;
const options = classifierOptions(v10);
const chipotle = 'Chipotle Made Long-Term Investors a Fortune but the Last 5 Years Tell a Different Story';
const cuba = 'The US Struck Cuba. Stocks Rose In The Week After 11 Of 16 Past Strikes';
const body = 'Stocks rise as optimism grows';

describe('v10 retrospective headlines', () => {
  it.each([
    'Stocks rallied after 8 of the last 12 rate cuts',
    chipotle, cuba, chipotle.replace('Long-Term', 'Long‑Term'), '“' + cuba + '”',
    // Omit the second trigger so a failure to normalize the hyphen cannot hide behind it.
    '“Chipotle Made Long–Term Investors a Fortune”',
  ])('suppresses "%s" with or without a separate feed title', title => {
    for (const text of [title, articleText(title, body, 400)]) {
      expect(classifyHeadline(text, options)).toEqual([]);
      expect(classifyHeadline(text, { ...options, title })).toEqual([]);
    }
  });

  it('distinguishes live coverage from the same words in historical comparisons', () => {
    expect(classifyHeadline(body, options)).toContainEqual(expect.objectContaining({ value: 'risk_on' }));
    for (const title of [chipotle, cuba]) {
      expect(classifyHeadline(articleText(title, body, 400), classifierOptions(v9))).not.toHaveLength(0);
    }
  });

  it.each([
    ['US stocks fall after 3 of 4 strikes hit oil facilities', 'risk_sentiment', 'risk_off'],
    ['US strikes Cuba, sparking global market turmoil and safe-haven demand', 'risk_sentiment', 'risk_off'],
    ['Apple earnings beat estimates', 'earnings', 'positive'],
    ['US CPI rises 0.4% in May', 'inflation', 'high'],
    ['US CPI rises 0.4% in May after easing in 3 of the last 4 months', 'inflation', 'high'],
  ])('preserves the live catalyst in "%s"', (title, category, value) => {
    for (const opts of [options, { ...options, title }]) {
      expect(classifyHeadline(title, opts)).toContainEqual(expect.objectContaining({ category, value }));
    }
  });

  it('isolates regex extractor caches and applies the matching guard', async () => {
    const old = regexHeadlineExtractor(classifierOptions(v9));
    const candidate = regexHeadlineExtractor(options);
    expect([old.id, candidate.id]).toEqual(['regex-all-v9', 'regex-all-v10']);
    const text = articleText(chipotle, body, 400);
    expect(await old.extract(text)).not.toHaveLength(0);
    expect(await candidate.extract(text)).toEqual([]);
  });
});

describe('frozen golden headline corpus', () => {
  it.each([[v7, 29], [v8, 38], [v9, 38], [v10, 38]] as const)('%s preserves exact labelled results', (policy, expectedTp) => {
    expect(golden).toHaveLength(65);
    let tp = 0, fp = 0, flips = 0;
    for (const item of golden) {
      for (const { category, value, symbol } of classifyHeadline(item.text, classifierOptions(policy))) {
        const key = [category, value, symbol].filter(Boolean).join(':');
        if (item.expect.includes(key)) tp++;
        else fp++;
        if (item.expect.some(label => {
          const [channel, direction, asset] = label.split(':');
          return channel === category && asset === symbol && direction !== value;
        })) flips++;
      }
    }
    expect({ tp, fp, flips }).toEqual({ tp: expectedTp, fp: 0, flips: 0 });
  });

  it.each(golden)('v10 keeps every v9 classification for $text', ({ text }) => {
    expect(classifyHeadline(text, options)).toStrictEqual(classifyHeadline(text, classifierOptions(v9)));
  });
});
