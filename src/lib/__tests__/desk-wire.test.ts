import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../api/cache';
import { stripHtmlMarkup } from '../desk-wire-types';
import {
  assertSafeXml, getDeskWire, parseCentralBankFeed, parseTreasuryAuctions, safeFetchText,
  sanitizeWireText, validateSourceUrl,
} from '../api/desk-wire';

vi.mock('../redis-client', () => ({ getRedis: () => null }));

const now = Date.parse('2026-12-29T17:55:00Z');
const minute = 60_000;
const hour = 60 * minute;
const note = {
  securityType: 'Note', securityTerm: '9-Year 10-Month', reopening: 'Yes',
  originalSecurityTerm: '', competitiveAuctionCloseDate: '2026-12-29T00:00:00',
  closingTimeCompetitive: '01:00 PM ET', offeringAmount: '', cusip: '91282cabc',
};
const bond = {
  ...note, securityType: 'Bond', securityTerm: '29-Year 10-Month',
  competitiveAuctionCloseDate: '2026-12-30', closingTimeCompetitive: '', cusip: '912810ABC',
};

describe('TreasuryDirect upcoming issues', () => {
  it.each(['[{"error":"maintenance"}]', '[123]'])('rejects an unrecognized non-empty schedule %s', json => {
    expect(() => parseTreasuryAuctions(json, now)).toThrow(/no recognized security records/i);
  });

  it('requires both a recognized Treasury type and a non-empty term', () => {
    for (const record of [
      { securityType: 'Unknown', securityTerm: '' },
      { securityType: 'Bill', securityTerm: '' },
      { securityType: 'Unknown', securityTerm: '13-Week' },
    ]) {
      expect(() => parseTreasuryAuctions(JSON.stringify([record]), now)).toThrow(/no recognized security records/i);
    }
  });

  it('accepts an empty schedule and a recognized schedule with no eligible issues', () => {
    expect(parseTreasuryAuctions('[]', now)).toEqual([]);
    expect(parseTreasuryAuctions('[{"securityType":"Bill","securityTerm":"13-Week"}]', now)).toEqual([]);
  });

  it('recognizes live reopenings without original terms, prefers the competitive date and keeps unknown amounts null', () => {
    const rows = parseTreasuryAuctions(JSON.stringify([bond, { ...note, auctionDate: '2026-12-20' }]), now);
    expect(rows).toMatchObject([
      { securityTerm: '10-Year', securityType: 'Note', auctionDate: '2026-12-29', cusip: '91282CABC',
        closeTimeIso: '2026-12-29T18:00:00.000Z', closeTimeEstimated: false, offeringAmount: null, reopening: true },
      { securityTerm: '30-Year', securityType: 'Bond', auctionDate: '2026-12-30',
        closeTimeIso: '2026-12-30T18:00:00.000Z', closeTimeEstimated: true, offeringAmount: null, reopening: true },
    ]);
  });

  it('falls back to auctionDate, deduplicates by date and CUSIP, and sorts with the announced size retained', () => {
    const regular = { ...note, securityTerm: '10-Year', competitiveAuctionCloseDate: '', reopening: 'No', auctionDate: '2026-12-29' };
    const rows = parseTreasuryAuctions(JSON.stringify([
      bond, { ...regular, auctionDate: '2027-01-04' }, regular,
      { ...regular, offeringAmount: '$39,000,000,000' }, regular, bond,
    ]), now);
    expect(rows.map(row => [row.auctionDate, row.offeringAmount])).toEqual([
      ['2026-12-29', 39e9], ['2026-12-30', null], ['2027-01-04', null],
    ]);
  });

  it.each(['inflationProtected', 'tips', 'floatingRate', 'frn'])('excludes issues marked %s', flag => {
    expect(parseTreasuryAuctions(JSON.stringify([{ ...note, [flag]: 'Yes' }]), now)).toEqual([]);
  });

  it('rejects non-reopenings with fractional terms, wrong tenors, invalid dates and non-coupon debt', () => {
    expect(parseTreasuryAuctions(JSON.stringify([
      { ...note, reopening: 'No' }, { ...bond, securityTerm: '20-Year' },
      { ...note, competitiveAuctionCloseDate: '2026-12-32' }, { ...note, securityType: 'Bill' },
    ]), now)).toEqual([]);
  });

  it.each([
    ['2026-03-06', '18'], ['2026-03-09', '17'], ['2026-10-30', '17'], ['2026-11-02', '18'],
  ])('converts Eastern close on %s and drops the auction at the exact cutoff', (date, utcHour) => {
    const close = date + 'T' + utcHour + ':00:00.000Z';
    const json = JSON.stringify([{ ...note, competitiveAuctionCloseDate: date }]);
    expect(parseTreasuryAuctions(json, Date.parse(close) - 1)).toMatchObject([{ closeTimeIso: close }]);
    expect(parseTreasuryAuctions(json, Date.parse(close))).toEqual([]);
  });

  it('uses the ET date for the inclusive fourteen-day window across UTC midnight', () => {
    const json = JSON.stringify([14, 15].map(day => ({ ...note, competitiveAuctionCloseDate: '2027-01-' + day })));
    expect(parseTreasuryAuctions(json, Date.parse('2027-01-01T04:59Z'))).toHaveLength(1);
    expect(parseTreasuryAuctions(json, Date.parse('2027-01-01T05:00Z'))).toHaveLength(2);
  });
});

function rss(...items: string[]) {
  return '<?xml version="1.0"?><rss version="2.0"><channel><title>Releases</title>' + items.join('') + '</channel></rss>';
}

function item(title: string, link = '', date = new Date(now).toUTCString()) {
  return '<item><title>' + title + '</title><link>' + link + '</link><pubDate>' + date + '</pubDate></item>';
}

describe('official releases', () => {
  it.each([
    ['fed', 'www.federalreserve.gov', 'Fed'], ['boe', 'bankofengland.co.uk', 'BoE'], ['ecb', 'www.ecb.europa.eu', 'ECB'],
  ] as const)('reads %s RSS even with whitespace before the XML declaration', async (bank, host, shortLabel) => {
    const url = 'https://' + host + '/news';
    const xml = '  \n' + rss(item('Statement &amp; minutes', url));
    expect(await parseCentralBankFeed(xml, bank, now)).toMatchObject([
      { bankId: bank, title: 'Statement & minutes', url, shortLabel, publishedAt: '2026-12-29T17:55:00.000Z' },
    ]);
  });

  it('keeps distinct BoJ releases as plain text and converts +0900 without upgrading HTTP', async () => {
    const date = 'Wed, 30 Dec 2026 02:00:00 +0900';
    const xml = rss(item('Outlook', 'http://www.boj.or.jp/a', date),
      item('Minutes', 'http://www.boj.or.jp/b', date), item('OUTLOOK', '', date));
    const rows = await parseCentralBankFeed(xml, 'boj', now);
    expect(rows).toMatchObject([
      { title: 'Minutes', url: null, publishedAt: '2026-12-29T17:00:00.000Z' },
      { title: 'Outlook', url: null, publishedAt: '2026-12-29T17:00:00.000Z' },
    ]);
    expect(rows[0].id).not.toEqual(rows[1].id);
  });

  it('reads BIS RDF items dated with dc:date', async () => {
    const xml = `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
      xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <channel><title>BIS</title></channel><item><title>Global outlook</title>
      <link>https://www.bis.org/release</link><dc:date>2026-12-29T16:00:00+01:00</dc:date></item></rdf:RDF>`;
    expect(await parseCentralBankFeed(xml, 'bis', now)).toMatchObject([
      { shortLabel: 'BIS', title: 'Global outlook', url: 'https://www.bis.org/release', publishedAt: '2026-12-29T15:00:00.000Z' },
    ]);
  });

  it('accepts Atom entries with published or only updated', async () => {
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Fed</title>
      <entry><title>Speech</title><published>2026-12-29T12:00:00Z</published></entry>
      <entry><title>Minutes</title><updated>2026-12-29T14:00:00Z</updated></entry></feed>`;
    expect(await parseCentralBankFeed(xml, 'fed', now)).toMatchObject([
      { title: 'Minutes', publishedAt: '2026-12-29T14:00:00.000Z' },
      { title: 'Speech', publishedAt: '2026-12-29T12:00:00.000Z' },
    ]);
  });

  it('decodes entities, strips markup and controls, drops empty titles and deduplicates valid URLs', async () => {
    const url = 'https://www.federalreserve.gov/news';
    const xml = rss(item('<![CDATA[<i>Policy</i>&nbsp;&amp; &#x41; &#66;\u202e today]]>', url),
      item('Other title', url), item('   '), item('<![CDATA[<br/>]]>'));
    expect(await parseCentralBankFeed(xml, 'fed', now)).toMatchObject([{ title: 'Policy & A B today', url }]);
    expect(sanitizeWireText('CPI &lt; 3% &mdash; &quot;target&quot;')).toBe('CPI < 3% - "target"');
  });

  it.each([
    ['an unclosed quote', '">'],
    ['a quoted > at EOF', 'title=">"'],
  ])('avoids repeated scans of unclosed tags ending with %s', (_, suffix) => {
    // A quadratic scan would revisit over 500 million quote pairs on this input.
    const malformed = '<a "" '.repeat(32_768) + suffix;
    const start = performance.now();
    const result = stripHtmlMarkup(malformed);
    const elapsed = performance.now() - start;
    expect(result).toBe(malformed);
    expect(elapsed).toBeLessThan(1000);
  });

  it('strips a quoted opening tag longer than 2,048 characters before truncating the headline', async () => {
    const title = '<a title="' + 'x'.repeat(3000) + ' CPI > 3%" href="https://example.org">Minutes</a> CPI < 3%';
    const xml = rss(item('<![CDATA[' + title + ']]>'));
    expect(await parseCentralBankFeed(xml, 'fed', now)).toMatchObject([{ title: 'Minutes CPI < 3%' }]);
  });

  it('strips tags with quoted angle brackets and Arabic Letter Marks while preserving CPI comparisons', async () => {
    const title = '<a title="CPI > 3%" href="https://example.org">Minutes</a>\u061C '
      + '<span data-x="1 < 2"><b>Rates</b></span> CPI < 3%';
    const xml = rss(item('<![CDATA[' + title + ']]>'));
    expect(await parseCentralBankFeed(xml, 'fed', now)).toMatchObject([{ title: 'Minutes Rates CPI < 3%' }]);
  });

  it('keeps entity-encoded tags out of plain text after decoding', async () => {
    const xml = rss(item('<![CDATA[&lt;b&gt;Rates&lt;/b&gt; &amp; inflation]]>'));
    expect(await parseCentralBankFeed(xml, 'fed', now)).toMatchObject([{ title: 'Rates & inflation' }]);
  });

  it('includes exactly -30d and +5m, dropping invalid dates and values a second beyond', async () => {
    const xml = rss(...[-30 * 24 * hour - 1000, -30 * 24 * hour, 5 * minute, 5 * minute + 1000]
      .map(offset => item(String(offset), '', new Date(now + offset).toUTCString())), item('Unknown date', '', 'invalid'));
    const rows = await parseCentralBankFeed(xml, 'fed', now);
    expect(rows.map(row => row.publishedAt)).toEqual(['2026-12-29T18:00:00.000Z', '2026-11-29T17:55:00.000Z']);
  });
});

describe('XML bounds', () => {
  it.each(['<!DOCTYPE rss>', '<!ENTITY example "test">'])('rejects %s before parsing', async declaration => {
    await expect(parseCentralBankFeed(declaration + '<rss/>', 'fed', now)).rejects.toThrow(/declaration/i);
  });

  it('rejects an HTML error document even when it contains a feed', async () => {
    await expect(parseCentralBankFeed('<html><body>' + rss() + '</body></html>', 'fed', now)).rejects.toThrow(/root/i);
  });

  it('bounds nesting depth and element count including self-closing tags', () => {
    const nested = (levels: number) => '<rss>' + '<a>'.repeat(levels) + '</a>'.repeat(levels) + '</rss>';
    const wide = (count: number) => '<rss>' + '<a/>'.repeat(count) + '</rss>';
    expect(() => assertSafeXml(nested(31))).not.toThrow();
    expect(() => assertSafeXml(nested(32))).toThrow(/depth/i);
    expect(() => assertSafeXml(wide(14999))).not.toThrow();
    expect(() => assertSafeXml(wide(15000))).toThrow(/element limit/i);
  });
});

const fed = 'https://www.federalreserve.gov/feed';
function redirect(location: string, status = 302) {
  return new Response(null, { status, headers: { Location: location } });
}

describe('bounded official-source requests', () => {
  it.each([
    ['treasury', 'treasurydirect.gov'], ['fed', 'federalreserve.gov'], ['ecb', 'ecb.europa.eu'],
    ['boe', 'bankofengland.co.uk'], ['boj', 'boj.or.jp'], ['bis', 'bis.org'],
  ] as const)('allows only the official apex and www HTTPS origins for %s', (source, host) => {
    for (const url of ['https://' + host + '/a', 'https://www.' + host + '/b']) {
      expect(validateSourceUrl(url, source)).toBe(url);
    }
    for (const url of [
      'http://' + host, 'https://user:pass@' + host, 'https://' + host + ':8443',
      'https://news.' + host, 'https://' + host + '.example.org', 'https://fake' + host,
      source === 'fed' ? 'https://www.ecb.europa.eu/' : fed,
    ]) expect(validateSourceUrl(url, source), url).toBeNull();
  });

  it('rejects explicit HTTPS port 443 before URL normalization can erase it', () => {
    expect(validateSourceUrl('https://www.federalreserve.gov:443/news', 'fed')).toBeNull();
  });

  it.each(['javascript:alert(1)', 'data:text/html,test', 'https://127.0.0.1', '//www.federalreserve.gov'])(
    'blocks %s before the first request', async url => {
      const fetchImpl = vi.fn<typeof fetch>();
      await expect(safeFetchText(url, 'fed', 'text/xml', { fetchImpl })).rejects.toThrow(/initial URL/i);
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it('follows up to two manual relative and absolute same-source redirects', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(redirect('/next', 307))
      .mockResolvedValueOnce(redirect('https://federalreserve.gov/final', 301))
      .mockResolvedValueOnce(new Response('feed'));
    await expect(safeFetchText(fed, 'fed', 'text/xml', { fetchImpl })).resolves.toBe('feed');
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.redirect])).toEqual([
      [fed, 'manual'], ['https://www.federalreserve.gov/next', 'manual'], ['https://federalreserve.gov/final', 'manual'],
    ]);
  });

  it.each([
    'https://127.0.0.1/', 'https://example.org/', 'https://www.bis.org/', 'http://www.federalreserve.gov/',
    'https://www.federalreserve.gov:443/feed', '//www.federalreserve.gov:443/feed',
  ])(
    'rejects redirect to %s without following it', async location => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(redirect(location));
      await expect(safeFetchText(fed, 'fed', 'text/xml', { fetchImpl })).rejects.toThrow(/disallowed redirect/i);
      expect(fetchImpl).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [302, undefined, /missing Location/i, 1], [300, '/elsewhere', /unsupported redirect/i, 1],
    [308, '/loop', /too many redirects/i, 3],
  ] as const)('rejects invalid redirect sequence (%i, %s)', async (status, location, message, calls) => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      location ? redirect(location, status) : new Response(null, { status }));
    await expect(safeFetchText(fed, 'fed', 'text/xml', { fetchImpl })).rejects.toThrow(message);
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
  });

  it('charges the redirect and stalled response body against one deadline', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn<typeof fetch>()
        .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(redirect('/slow')), 75)))
        .mockImplementationOnce(async (_, init) => new Response(new ReadableStream({
          start(controller) {
            const signal = init!.signal!;
            signal.addEventListener('abort', () => controller.error(signal.reason));
          },
        })));
      const request = safeFetchText(fed, 'fed', 'text/xml', { fetchImpl, timeoutMs: 100 });
      const failure = expect(request).rejects.toThrow(/timeout/i);
      await vi.advanceTimersByTimeAsync(99);
      const signal = fetchImpl.mock.calls[1][1]!.signal!;
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      await failure;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('cancels oversized bodies (declared length %s)', async declared => {
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        if (!declared) {
          controller.enqueue(new Uint8Array(4));
          controller.enqueue(new Uint8Array(1));
        }
      }, cancel,
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(stream, declared ? { headers: { 'Content-Length': '5' } } : {}),
    );
    await expect(safeFetchText(fed, 'fed', 'text/xml', { fetchImpl, maxBytes: 4 })).rejects.toThrow(/size limit/i);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('accepts an exact-size UTF-8 body', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('€!'));
    await expect(safeFetchText(fed, 'fed', 'text/xml', { fetchImpl, maxBytes: 4 })).resolves.toBe('€!');
  });
});

describe('source caching and fail-soft assembly', () => {
  const treasury = 'www.treasurydirect.gov';
  const federalReserve = 'www.federalreserve.gov';
  const ecb = 'www.ecb.europa.eu';
  const host = (input: Parameters<typeof fetch>[0]) => new URL(input instanceof Request ? input.url : input).hostname;
  const fetchImpl = vi.fn<typeof fetch>();
  const load = () => getDeskWire('XAUUSD', { fetchImpl });
  const requests = () => fetchImpl.mock.calls.map(([url]) => host(url));

  beforeEach(({ task }) => {
    vi.useFakeTimers({ now });
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('VERCEL_URL', task.id);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchImpl.mockReset().mockImplementation(async url => {
      if (host(url) === treasury) return Response.json([note, bond]);
      const aging = new Date(now - 30 * 24 * hour + 4 * minute).toUTCString();
      return new Response(rss(item('Minutes'), item('Aging release', '', aging)));
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('coalesces concurrent refreshes and re-filters both fresh caches without new requests', async () => {
    const [first, second] = await Promise.all([load(), load()]);
    expect(first).toEqual(second);
    expect(first.auctions).toHaveLength(2);
    expect(first.headlines).toHaveLength(2);
    vi.setSystemTime(now + 5 * minute);
    const cached = await load();
    expect(cached.degraded).toBe(false);
    expect(cached.auctions.map(row => row.securityTerm)).toEqual(['30-Year']);
    expect(cached.headlines.map(row => row.title)).toEqual(['Minutes']);
    expect(requests().sort()).toEqual([federalReserve, treasury]);
  });

  it('serves stale data without renewing it and retries only the failed source after two minutes', async () => {
    const first = await load();
    fetchImpl.mockRejectedValue(new Error('offline'));
    vi.setSystemTime(now + 30 * minute);
    const stale = await load();
    expect(stale.degraded).toBe(true);
    expect(stale.headlines.map(row => row.title)).toEqual(['Minutes']);
    expect(stale.sources).toMatchObject([
      { id: 'treasury', status: 'ok' }, { id: 'fed', status: 'stale', fetchedAt: first.sources[1].fetchedAt },
    ]);
    vi.setSystemTime(now + 32 * minute - 1);
    expect((await load()).headlines).toEqual(stale.headlines);
    expect(requests().filter(name => name === federalReserve)).toHaveLength(2);
    vi.setSystemTime(now + 32 * minute);
    expect((await load()).sources[1]).toEqual(stale.sources[1]);
    expect(requests().filter(name => name === federalReserve)).toHaveLength(3);
    expect(requests().filter(name => name === treasury)).toHaveLength(1);

    vi.setSystemTime(now + 6 * hour);
    const expired = await load();
    expect(expired.sources).toMatchObject([
      { id: 'treasury', status: 'stale', fetchedAt: first.sources[0].fetchedAt },
      { id: 'fed', status: 'failed', fetchedAt: null },
    ]);
    expect(expired.headlines).toEqual([]);
    expect(expired.auctions.map(row => row.securityTerm)).toEqual(['30-Year']);
    vi.setSystemTime(now + 24 * hour);
    expect((await load()).auctions).toEqual([]);
  });

  it('retains the stale bond after a Treasury maintenance array and retries after the cooldown', async () => {
    const initial = await load();
    expect(initial.auctions.map(row => row.securityTerm)).toEqual(['10-Year', '30-Year']);
    vi.setSystemTime(now + 6 * hour);
    fetchImpl.mockImplementation(async url => host(url) === treasury
      ? Response.json([{ error: 'maintenance' }])
      : new Response(rss(item('Minutes'))));

    const stale = await load();
    expect(stale.degraded).toBe(true);
    expect(stale.sources).toMatchObject([
      { id: 'treasury', status: 'stale', fetchedAt: initial.sources[0].fetchedAt },
      { id: 'fed', status: 'ok' },
    ]);
    expect(stale.auctions).toEqual([initial.auctions[1]]);

    vi.setSystemTime(now + 6 * hour + minute);
    const retained = await load();
    expect(retained.sources[0]).toEqual(stale.sources[0]);
    expect(retained.auctions).toEqual(stale.auctions);
    expect(requests().filter(name => name === treasury)).toHaveLength(2);

    vi.setSystemTime(now + 6 * hour + 2 * minute);
    fetchImpl.mockImplementation(async () => Response.json([{ ...bond, offeringAmount: '39000000000' }]));
    const recovered = await load();
    expect(recovered.degraded).toBe(false);
    expect(recovered.sources[0]).toMatchObject({ id: 'treasury', status: 'ok' });
    expect(recovered.auctions).toMatchObject([{ securityTerm: '30-Year', offeringAmount: 39e9 }]);
  });

  it('cools down a cold failure without caching it as a successful empty feed', async () => {
    fetchImpl.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    expect((await load()).sources.map(row => row.status)).toEqual(['failed', 'failed']);
    vi.setSystemTime(now + 119999);
    expect((await load()).degraded).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    vi.setSystemTime(now + 120000);
    expect((await load()).sources.map(row => row.status)).toEqual(['ok', 'ok']);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('rechecks a contested cold lease for a peer fill without fetching', async () => {
    vi.spyOn(cache, 'acquireRefreshLease').mockImplementation(async key => {
      if (key.includes('treasury')) {
        setTimeout(() => void cache.setCache(key, parseTreasuryAuctions(JSON.stringify([bond]), now), hour), 50);
      }
      return null;
    });
    const pending = load();
    await vi.advanceTimersByTimeAsync(120);
    const result = await pending;
    expect(result.sources.map(source => source.status)).toEqual(['ok', 'failed']);
    expect(result.auctions).toMatchObject([{ securityTerm: '30-Year' }]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns the stale copy immediately while another worker owns the lease', async () => {
    await load();
    vi.setSystemTime(now + 31 * minute);
    vi.spyOn(cache, 'acquireRefreshLease').mockResolvedValue(null);
    const result = await load();
    expect(result.sources[1].status).toBe('stale');
    expect(result.headlines.map(row => row.title)).toEqual(['Minutes']);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps Fed and Treasury for EURUSD when the ECB serves an HTTP 200 HTML error page', async () => {
    fetchImpl.mockImplementation(async url => {
      if (host(url) === treasury) return Response.json([note]);
      if (host(url) === ecb) return new Response('<html><body>Maintenance</body></html>');
      return new Response(rss(item('Fed statement')));
    });
    const result = await getDeskWire('EURUSD', { fetchImpl });
    expect(requests().sort()).toEqual([ecb, federalReserve, treasury]);
    expect(result).toMatchObject({
      degraded: true, auctions: [{ securityTerm: '10-Year' }], headlines: [{ bankId: 'fed', title: 'Fed statement' }],
      sources: [{ id: 'treasury', status: 'ok' }, { id: 'fed', status: 'ok' }, { id: 'ecb', status: 'failed' }],
    });
  });

  it('keeps the newest six in descending order across both banks', async () => {
    fetchImpl.mockImplementation(async url => {
      if (host(url) === treasury) return Response.json([]);
      const offset = host(url) === ecb ? 1 : 0;
      return new Response(rss(...[6, 4, 2, 0].map(i =>
        item('News ' + (i + offset), '', new Date(now - (i + offset) * minute).toUTCString()))));
    });
    const result = await getDeskWire('EURUSD', { fetchImpl });
    expect(result.degraded).toBe(false);
    expect(result.headlines.map(row => row.title)).toEqual(['News 0', 'News 1', 'News 2', 'News 3', 'News 4', 'News 5']);
  });
});
