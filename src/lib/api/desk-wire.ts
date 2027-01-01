import 'server-only';
import { DateTime } from 'luxon';
import Parser from 'rss-parser';
import type { AssetSymbol } from '../types';
import {
  BANKS_FOR_SYMBOL,
  CENTRAL_BANK_META,
  CONTROL_AND_BIDI_RE,
  stripHtmlMarkup,
  type CentralBankHeadline,
  type CentralBankId,
  type DeskWireResponse,
  type DeskWireSourceId,
  type DeskWireSourceState,
  type DeskWireSourceStatus,
  type TreasuryAuction,
} from '../desk-wire-types';
import { acquireRefreshLease, coalesce, getCacheEntry, getCached, setCache } from './cache';

export const TREASURY_UPCOMING_FEED_URL =
  'https://www.treasurydirect.gov/TA_WS/securities/upcoming?format=json';
export const TREASURY_ANNOUNCEMENTS_URL =
  'https://www.treasurydirect.gov/auctions/auction-announcements/';

export const CENTRAL_BANK_FEED_URLS: Readonly<Record<CentralBankId, string>> = {
  fed: 'https://www.federalreserve.gov/feeds/press_all.xml',
  ecb: 'https://www.ecb.europa.eu/rss/press.html',
  boe: 'https://www.bankofengland.co.uk/rss/news',
  boj: 'https://www.boj.or.jp/en/rss/whatsnew.xml',
  bis: 'https://www.bis.org/doclist/all_pressrels.rss',
};

export const SOURCE_HOST_ALLOWLIST: Readonly<Record<DeskWireSourceId, ReadonlySet<string>>> = {
  treasury: new Set(['treasurydirect.gov', 'www.treasurydirect.gov']),
  fed: new Set(['federalreserve.gov', 'www.federalreserve.gov']),
  ecb: new Set(['ecb.europa.eu', 'www.ecb.europa.eu']),
  boe: new Set(['bankofengland.co.uk', 'www.bankofengland.co.uk']),
  boj: new Set(['boj.or.jp', 'www.boj.or.jp']),
  bis: new Set(['bis.org', 'www.bis.org']),
};

const SOURCE_DISPLAY_NAMES: Readonly<Record<DeskWireSourceId, string>> = {
  treasury: 'TreasuryDirect',
  fed: CENTRAL_BANK_META.fed.name,
  ecb: CENTRAL_BANK_META.ecb.name,
  boe: CENTRAL_BANK_META.boe.name,
  boj: CENTRAL_BANK_META.boj.name,
  bis: CENTRAL_BANK_META.bis.name,
};

const DESK_WIRE_UA = 'MacroFlow/0.1 (market context)';
export const FETCH_TIMEOUT_MS = 8_000;
export const MAX_RESPONSE_BYTES = 1_048_576; // 1 MiB
const MAX_REDIRECTS = 2;
const MAX_XML_ELEMENTS = 15_000;
const MAX_XML_DEPTH = 32;
const MAX_TITLE_CHARS = 220;
const MAX_URL_CHARS = 2_048;
const MAX_HEADLINES_PER_BANK = 12;
const MAX_MERGED_HEADLINES = 6;
const AUCTION_WINDOW_DAYS = 14;
const MAX_HEADLINE_AGE_MS = 30 * 86_400_000;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;

export const TREASURY_FRESH_TTL_MS = 6 * 3_600_000; // 6h fresh
export const TREASURY_MAX_RETENTION_MS = 24 * 3_600_000; // 24h total retention (18h stale window)
export const BANK_FRESH_TTL_MS = 30 * 60_000; // 30m fresh
export const BANK_MAX_RETENTION_MS = 6 * 3_600_000; // 6h total retention (5.5h stale window)
export const FAILURE_COOLDOWN_MS = 2 * 60_000; // 2m negative cooldown
const LEASE_RECHECK_DELAY_MS = 120;

const ALLOWED_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_FEED_ROOTS = new Set(['rss', 'feed', 'rdf:rdf', 'rdf']);
const ET_ZONE = 'America/New_York';

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '-',
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  hellip: '...',
};

const xmlParser = new Parser({
  customFields: {
    item: [
      ['dc:date', 'dcDate'],
      ['published', 'atomPublished'],
      ['updated', 'atomUpdated'],
    ],
  },
});

interface CachedSourceResult<T> {
  items: T[];
  status: DeskWireSourceState;
  fetchedAt: string | null;
}

function hasExplicitAuthorityPortOrCreds(rawUrl: string): boolean {
  const authorityMatch = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/([^/?#]*)/.exec(rawUrl);
  if (!authorityMatch) return false;
  const authority = authorityMatch[1];
  return authority.includes(':') || authority.includes('@');
}

/**
 * Strictly validate an outbound URL: https: only, no credentials, no explicit port (including :443),
 * and exact lowercase hostname match against the specific source's allowlist.
 */
export function validateSourceUrl(rawUrl: unknown, sourceId: DeskWireSourceId): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_CHARS) return null;
  if (!/^https:\/\//i.test(trimmed) || hasExplicitAuthorityPortOrCreds(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.port !== '') return null;
  const host = parsed.hostname.toLowerCase();
  if (!SOURCE_HOST_ALLOWLIST[sourceId].has(host)) return null;
  return parsed.toString();
}

/** Decode safe HTML/XML entities and strip markup and control/bidi characters into plain text. */
export function sanitizeWireText(raw: unknown, maxLength = MAX_TITLE_CHARS): string {
  if (typeof raw !== 'string') return '';
  const withoutRawTags = stripHtmlMarkup(raw);
  const decoded = withoutRawTags.replace(/&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|([a-zA-Z]{2,10}));/g, (full, hex, dec, name) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return isSafeScalar(code) ? String.fromCodePoint(code) : ' ';
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return isSafeScalar(code) ? String.fromCodePoint(code) : ' ';
    }
    if (name) {
      const mapped = NAMED_ENTITIES[name.toLowerCase()];
      return mapped ?? full;
    }
    return full;
  });

  // Strip entity-encoded HTML tags revealed after decoding while preserving comparisons like "CPI < 3%".
  const withoutDecodedTags = stripHtmlMarkup(decoded);

  // Remove ASCII controls, Unicode line/paragraph separators, and all Unicode bidi directional controls.
  const cleaned = withoutDecodedTags
    .replace(CONTROL_AND_BIDI_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1).trimEnd()}…` : cleaned;
}

function isSafeScalar(code: number): boolean {
  if (!Number.isInteger(code)) return false;
  if (code < 0x20 || code > 0x10ffff) return false;
  if (code >= 0x7f && code <= 0x9f) return false;
  if (code >= 0xd800 && code <= 0xdfff) return false;
  return true;
}

/**
 * Bounded XML pre-validator: rejects DOCTYPE/ENTITY declarations, non-feed roots (e.g. HTML 200 error pages),
 * excessive nesting depth, and excessive element counts before handing off to rss-parser.
 */
export function assertSafeXml(xml: string): void {
  const trimmed = xml.replace(/^\uFEFF/, '').trim();
  if (!trimmed || !trimmed.startsWith('<')) {
    throw new Error('Feed payload is not XML');
  }
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(trimmed)) {
    throw new Error('Disallowed XML declaration');
  }

  let i = 0;
  const len = trimmed.length;
  let depth = 0;
  let elements = 0;
  let rootTag: string | null = null;

  while (i < len) {
    const lt = trimmed.indexOf('<', i);
    if (lt === -1) break;

    if (trimmed.startsWith('<!--', lt)) {
      const end = trimmed.indexOf('-->', lt + 4);
      if (end === -1) throw new Error('Unterminated XML comment');
      i = end + 3;
      continue;
    }
    if (trimmed.startsWith('<![CDATA[', lt)) {
      const end = trimmed.indexOf(']]>', lt + 9);
      if (end === -1) throw new Error('Unterminated XML CDATA');
      i = end + 3;
      continue;
    }
    if (trimmed.startsWith('<?', lt)) {
      const end = trimmed.indexOf('?>', lt + 2);
      if (end === -1) throw new Error('Unterminated XML processing instruction');
      i = end + 2;
      continue;
    }
    if (trimmed.startsWith('<!', lt)) {
      throw new Error('Unsupported XML declaration');
    }

    // Scan to matching '>' while skipping quoted attribute values.
    let gt = lt + 1;
    let quote: string | null = null;
    while (gt < len) {
      const ch = trimmed[gt];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      gt++;
    }
    if (gt >= len) throw new Error('Unterminated XML tag');

    const rawTag = trimmed.slice(lt + 1, gt).trim();
    if (!rawTag) throw new Error('Empty XML tag');

    if (rawTag.startsWith('/')) {
      depth--;
      if (depth < 0) throw new Error('Unbalanced XML closing tag');
    } else {
      const selfClosing = rawTag.endsWith('/');
      const nameMatch = /^([A-Za-z_][\w:.-]*)/.exec(rawTag);
      if (!nameMatch) throw new Error('Invalid XML tag name');
      const tagName = nameMatch[1].toLowerCase();
      if (rootTag === null) {
        rootTag = tagName;
        if (!ALLOWED_FEED_ROOTS.has(rootTag)) {
          throw new Error(`Unexpected XML root element: ${rootTag}`);
        }
      }
      elements++;
      if (elements > MAX_XML_ELEMENTS) {
        throw new Error('XML element limit exceeded');
      }
      if (!selfClosing) {
        depth++;
        if (depth > MAX_XML_DEPTH) {
          throw new Error('XML nesting depth exceeded');
        }
      }
    }

    i = gt + 1;
  }

  if (rootTag === null) {
    throw new Error('Missing XML root element');
  }
  if (depth !== 0) {
    throw new Error('Unbalanced XML document');
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null) {
    const numeric = Number(declaredLength);
    if (Number.isFinite(numeric) && numeric > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Upstream response exceeds size limit');
    }
  }

  let text: string;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error('Upstream response stream exceeds size limit');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder('utf-8', { fatal: false }).decode(merged);
  } else {
    const buf = await response.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new Error('Upstream response exceeds size limit');
    }
    text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  }

  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error('Decoded upstream payload exceeds size limit');
  }
  return text;
}

/**
 * Fetch an official upstream feed with a single shared timeout deadline across all redirects
 * and body streaming, manual per-source allowlisted redirect validation, and a hard byte cap.
 */
export async function safeFetchText(
  initialUrl: string,
  sourceId: DeskWireSourceId,
  acceptHeader: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number },
): Promise<string> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = options?.maxBytes ?? MAX_RESPONSE_BYTES;

  const validatedInitial = validateSourceUrl(initialUrl, sourceId);
  if (!validatedInitial) {
    throw new Error(`Disallowed initial URL for source ${sourceId}`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Upstream timeout after ${timeoutMs}ms`));
  }, timeoutMs);

  let currentUrl = validatedInitial;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const response = await fetchImpl(currentUrl, {
        method: 'GET',
        cache: 'no-store',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': DESK_WIRE_UA,
          Accept: acceptHeader,
        },
      });

      if (ALLOWED_REDIRECT_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => {});
        if (hop >= MAX_REDIRECTS) {
          throw new Error('Too many redirects');
        }
        const location = response.headers.get('location')?.trim();
        if (!location) {
          throw new Error('Redirect response missing Location header');
        }
        if (hasExplicitAuthorityPortOrCreds(location)) {
          throw new Error('Disallowed redirect authority');
        }
        let resolved: string;
        try {
          resolved = new URL(location, currentUrl).toString();
        } catch {
          throw new Error('Invalid redirect Location URL');
        }
        const validatedRedirect = validateSourceUrl(resolved, sourceId);
        if (!validatedRedirect) {
          throw new Error('Disallowed redirect target');
        }
        currentUrl = validatedRedirect;
        continue;
      }

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Unsupported redirect status ${response.status}`);
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Upstream HTTP ${response.status}`);
      }

      return await readBoundedText(response, maxBytes);
    }
    throw new Error('Redirect loop exceeded');
  } finally {
    clearTimeout(timer);
  }
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function extractIsoDate(raw: unknown): string | null {
  const s = asTrimmedString(raw);
  const match = /^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/.exec(s);
  if (!match) return null;
  const candidate = match[1];
  const dt = DateTime.fromISO(candidate, { zone: ET_ZONE });
  if (!dt.isValid || dt.toISODate() !== candidate) return null;
  return candidate;
}

function parseEasternCloseTime(
  auctionDate: string,
  closingTimeRaw: unknown,
): { closeTimeIso: string; closeTimeEstimated: boolean } {
  const raw = asTrimmedString(closingTimeRaw);
  let hour = 13;
  let minute = 0;
  let estimated = true;

  if (raw) {
    const ampm = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)(?:\s*(?:ET|EST|EDT))?$/i.exec(raw);
    const h24 = /^(\d{1,2}):(\d{2})(?::\d{2})?(?:\s*(?:ET|EST|EDT))?$/i.exec(raw);
    if (ampm) {
      const h = Number(ampm[1]);
      const m = Number(ampm[2]);
      const meridiem = ampm[3].toUpperCase();
      if (h >= 1 && h <= 12 && m >= 0 && m <= 59) {
        hour = meridiem === 'PM' ? (h === 12 ? 12 : h + 12) : (h === 12 ? 0 : h);
        minute = m;
        estimated = false;
      }
    } else if (h24) {
      const h = Number(h24[1]);
      const m = Number(h24[2]);
      if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
        hour = h;
        minute = m;
        estimated = false;
      }
    }
  }

  const dt = DateTime.fromISO(auctionDate, { zone: ET_ZONE }).set({
    hour,
    minute,
    second: 0,
    millisecond: 0,
  });
  return {
    closeTimeIso: dt.toUTC().toISO() ?? `${auctionDate}T18:00:00.000Z`,
    closeTimeEstimated: estimated,
  };
}

function normalizeAuctionTerm(
  securityType: 'Note' | 'Bond',
  securityTerm: string,
  originalSecurityTerm: string,
  reopening: boolean,
): '10-Year' | '30-Year' | null {
  if (/\b(?:TIPS|FRN)\b/i.test(securityTerm) || /\b(?:TIPS|FRN)\b/i.test(originalSecurityTerm)) {
    return null;
  }
  if (securityType === 'Note') {
    if (
      /^10-Year$/i.test(securityTerm)
      || /^10-Year$/i.test(originalSecurityTerm)
      || (reopening && /^9-Year\s+(?:10|11)-Month$/i.test(securityTerm))
    ) {
      return '10-Year';
    }
    return null;
  }
  if (
    /^30-Year$/i.test(securityTerm)
    || /^30-Year$/i.test(originalSecurityTerm)
    || (reopening && /^29-Year\s+(?:10|11)-Month$/i.test(securityTerm))
  ) {
    return '30-Year';
  }
  return null;
}

function parseOfferingAmount(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  const cleaned = asTrimmedString(raw).replace(/[$,\s]/g, '');
  if (!cleaned || !/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Reapply upcoming window & completion filters on fresh or cached Treasury auctions. */
export function filterActiveTreasuryAuctions(
  auctions: readonly TreasuryAuction[],
  nowMs: number,
): TreasuryAuction[] {
  const nowEt = DateTime.fromMillis(nowMs, { zone: ET_ZONE });
  const todayEt = nowEt.toISODate();
  const windowEndEt = nowEt.plus({ days: AUCTION_WINDOW_DAYS }).toISODate();
  if (!todayEt || !windowEndEt) return [];

  return auctions
    .filter((auction) => {
      const closeMs = Date.parse(auction.closeTimeIso);
      if (!Number.isFinite(closeMs) || closeMs <= nowMs) return false;
      return auction.auctionDate >= todayEt && auction.auctionDate <= windowEndEt;
    })
    .sort((a, b) =>
      a.auctionDate.localeCompare(b.auctionDate)
      || a.securityTerm.localeCompare(b.securityTerm)
      || a.cusip.localeCompare(b.cusip),
    );
}

const KNOWN_TREASURY_SECURITY_TYPES = new Set(['bill', 'note', 'bond', 'cmb', 'tips', 'frn']);

/**
 * Parse official TreasuryDirect upcoming securities JSON into upcoming 10-Year Notes and
 * 30-Year Bonds (including reopenings such as 9-Year 10-Month / 29-Year 10-Month).
 */
export function parseTreasuryAuctions(rawJson: string, nowMs = Date.now()): TreasuryAuction[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('TreasuryDirect payload is not valid JSON');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('TreasuryDirect payload is not an array');
  }

  const deduped = new Map<string, TreasuryAuction>();
  let recognizedRecords = 0;
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;

    const typeRaw = asTrimmedString(record.securityType);
    const termRaw = asTrimmedString(record.securityTerm);
    const origTermRaw = asTrimmedString(record.originalSecurityTerm);
    if (
      KNOWN_TREASURY_SECURITY_TYPES.has(typeRaw.toLowerCase())
      && (termRaw.length > 0 || origTermRaw.length > 0)
    ) {
      recognizedRecords++;
    }
    if (typeRaw !== 'Note' && typeRaw !== 'Bond') continue;

    // Exclude inflation-protected (TIPS) and floating-rate notes (FRN).
    if (
      asTrimmedString(record.inflationProtected).toLowerCase() === 'yes'
      || asTrimmedString(record.tips).toLowerCase() === 'yes'
      || asTrimmedString(record.floatingRate).toLowerCase() === 'yes'
      || asTrimmedString(record.frn).toLowerCase() === 'yes'
    ) {
      continue;
    }

    const reopening = asTrimmedString(record.reopening).toLowerCase() === 'yes';
    const securityTerm = normalizeAuctionTerm(
      typeRaw,
      asTrimmedString(record.securityTerm),
      asTrimmedString(record.originalSecurityTerm),
      reopening,
    );
    if (!securityTerm) continue;

    const auctionDate =
      extractIsoDate(record.competitiveAuctionCloseDate)
      ?? extractIsoDate(record.auctionDate);
    if (!auctionDate) continue;

    const { closeTimeIso, closeTimeEstimated } = parseEasternCloseTime(
      auctionDate,
      record.closingTimeCompetitive,
    );

    const cusipRaw = asTrimmedString(record.cusip).toUpperCase();
    const cusip = /^[A-Z0-9]{1,16}$/.test(cusipRaw) ? cusipRaw : '';
    const issueDate = extractIsoDate(record.issueDate);
    const offeringAmount = parseOfferingAmount(record.offeringAmount);

    const dedupeKey = `${auctionDate}:${cusip || `${securityTerm}:${typeRaw}`}`;
    const auction: TreasuryAuction = {
      id: dedupeKey,
      cusip,
      securityType: typeRaw,
      securityTerm,
      auctionDate,
      closeTimeIso,
      closeTimeEstimated,
      issueDate,
      offeringAmount,
      reopening,
      sourceUrl: TREASURY_ANNOUNCEMENTS_URL,
    };

    const existing = deduped.get(dedupeKey);
    if (
      !existing
      || (existing.offeringAmount === null && auction.offeringAmount !== null)
      || (!existing.cusip && Boolean(auction.cusip))
    ) {
      deduped.set(dedupeKey, auction);
    }
  }

  if (parsed.length > 0 && recognizedRecords === 0) {
    throw new Error('TreasuryDirect payload contains no recognized security records');
  }

  return filterActiveTreasuryAuctions([...deduped.values()], nowMs);
}

interface ParsedFeedItem {
  title?: unknown;
  link?: unknown;
  isoDate?: unknown;
  pubDate?: unknown;
  dcDate?: unknown;
  atomPublished?: unknown;
  atomUpdated?: unknown;
}

function parseHeadlineTimestamp(item: ParsedFeedItem, nowMs: number): string | null {
  const candidates = [
    item.isoDate,
    item.pubDate,
    item.dcDate,
    item.atomPublished,
    item.atomUpdated,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const ms = Date.parse(candidate.trim());
    if (!Number.isFinite(ms)) continue;
    if (ms > nowMs + MAX_FUTURE_SKEW_MS) return null;
    if (nowMs - ms > MAX_HEADLINE_AGE_MS) return null;
    return new Date(ms).toISOString();
  }
  return null;
}

/** Reapply age and skew filters on fresh or cached central bank headlines. */
export function filterActiveCentralBankHeadlines(
  headlines: readonly CentralBankHeadline[],
  nowMs: number,
): CentralBankHeadline[] {
  return headlines
    .filter((item) => {
      const ms = Date.parse(item.publishedAt);
      if (!Number.isFinite(ms)) return false;
      if (ms > nowMs + MAX_FUTURE_SKEW_MS) return false;
      if (nowMs - ms > MAX_HEADLINE_AGE_MS) return false;
      return item.title.length > 0;
    })
    .sort((a, b) =>
      Date.parse(b.publishedAt) - Date.parse(a.publishedAt)
      || a.bankId.localeCompare(b.bankId)
      || a.title.localeCompare(b.title)
      || a.id.localeCompare(b.id),
    );
}

/**
 * Parse an official central bank RSS 2.0, Atom, or RDF feed into plain-text headlines
 * with strictly allowlisted https:// URLs.
 */
export async function parseCentralBankFeed(
  xml: string,
  bankId: CentralBankId,
  nowMs = Date.now(),
): Promise<CentralBankHeadline[]> {
  assertSafeXml(xml);
  const parsed = await xmlParser.parseString(xml);
  const items = Array.isArray(parsed?.items) ? parsed.items : [];
  const meta = CENTRAL_BANK_META[bankId];

  const deduped = new Map<string, CentralBankHeadline>();
  for (const rawItem of items.slice(0, 100)) {
    const item: ParsedFeedItem = rawItem;
    const title = sanitizeWireText(item.title, MAX_TITLE_CHARS);
    if (!title) continue;

    const publishedAt = parseHeadlineTimestamp(item, nowMs);
    if (!publishedAt) continue;

    const url = validateSourceUrl(item.link, bankId);
    const dedupeKey = url
      ? `url:${url}`
      : `title:${title.toLowerCase()}:${publishedAt.slice(0, 10)}`;
    if (deduped.has(dedupeKey)) continue;

    const id = `${bankId}:${publishedAt}:${url ?? title.toLowerCase()}`;
    deduped.set(dedupeKey, {
      id,
      bankId,
      source: meta.name,
      shortLabel: meta.shortLabel,
      region: meta.region,
      title,
      url,
      publishedAt,
    });
  }

  return filterActiveCentralBankHeadlines([...deduped.values()], nowMs).slice(0, MAX_HEADLINES_PER_BANK);
}

function cacheScope(): string {
  if (process.env.VERCEL_ENV === 'preview') {
    return `preview:${process.env.VERCEL_URL ?? 'unknown'}`;
  }
  return process.env.VERCEL_ENV === 'production' ? 'production' : 'local';
}

async function loadCachedSource<T>(options: {
  key: string;
  ttlMs: number;
  maxAgeMs: number;
  nowMs: number;
  load: () => Promise<T[]>;
  filterActive: (items: readonly T[], nowMs: number) => T[];
}): Promise<CachedSourceResult<T>> {
  const scopedKey = `desk_wire:${cacheScope()}:${options.key}`;
  const cooldownKey = `${scopedKey}:cooldown`;

  return coalesce(`load:${scopedKey}`, async () => {
    const cached = await getCacheEntry<T[]>(scopedKey);
    const hasCached = cached !== null && Array.isArray(cached.data);
    const cachedItems = hasCached ? options.filterActive(cached.data, options.nowMs) : [];
    const cachedFetchedAt = hasCached ? new Date(cached.fetchedAt).toISOString() : null;

    if (hasCached && options.nowMs < cached.freshUntil) {
      return {
        items: cachedItems,
        status: cachedItems.length > 0 ? 'ok' : 'empty',
        fetchedAt: cachedFetchedAt,
      };
    }

    const fallback = (): CachedSourceResult<T> => {
      if (hasCached) {
        return { items: cachedItems, status: 'stale', fetchedAt: cachedFetchedAt };
      }
      return { items: [], status: 'failed', fetchedAt: null };
    };

    if (await getCached<boolean>(cooldownKey)) {
      return fallback();
    }

    const release = await acquireRefreshLease(scopedKey);
    if (!release) {
      if (hasCached) return fallback();
      await new Promise((resolve) => setTimeout(resolve, LEASE_RECHECK_DELAY_MS));
      const refreshed = await getCacheEntry<T[]>(scopedKey);
      if (refreshed && Array.isArray(refreshed.data)) {
        const items = options.filterActive(refreshed.data, options.nowMs);
        return {
          items,
          status: options.nowMs < refreshed.freshUntil ? (items.length > 0 ? 'ok' : 'empty') : 'stale',
          fetchedAt: new Date(refreshed.fetchedAt).toISOString(),
        };
      }
      return fallback();
    }

    try {
      const freshItems = options.filterActive(await options.load(), options.nowMs);
      const stored = await setCache(scopedKey, freshItems, options.ttlMs, options.maxAgeMs);
      const fetchedAt = new Date(stored?.fetchedAt ?? options.nowMs).toISOString();
      return {
        items: freshItems,
        status: freshItems.length > 0 ? 'ok' : 'empty',
        fetchedAt,
      };
    } catch (error) {
      console.warn(
        '[desk-wire] source failed',
        options.key,
        error instanceof Error ? error.message : String(error),
      );
      await setCache(cooldownKey, true, FAILURE_COOLDOWN_MS);
      return fallback();
    } finally {
      await release();
    }
  });
}

async function loadTreasuryAuctions(
  nowMs: number,
  fetchImpl?: typeof fetch,
): Promise<CachedSourceResult<TreasuryAuction>> {
  return loadCachedSource({
    key: 'treasury:v1',
    ttlMs: TREASURY_FRESH_TTL_MS,
    maxAgeMs: TREASURY_MAX_RETENTION_MS,
    nowMs,
    filterActive: filterActiveTreasuryAuctions,
    load: async () => {
      const json = await safeFetchText(
        TREASURY_UPCOMING_FEED_URL,
        'treasury',
        'application/json, text/plain;q=0.5',
        { fetchImpl },
      );
      return parseTreasuryAuctions(json, nowMs);
    },
  });
}

async function loadCentralBankWire(
  bankId: CentralBankId,
  nowMs: number,
  fetchImpl?: typeof fetch,
): Promise<CachedSourceResult<CentralBankHeadline>> {
  return loadCachedSource({
    key: `bank:${bankId}:v1`,
    ttlMs: BANK_FRESH_TTL_MS,
    maxAgeMs: BANK_MAX_RETENTION_MS,
    nowMs,
    filterActive: filterActiveCentralBankHeadlines,
    load: async () => {
      const xml = await safeFetchText(
        CENTRAL_BANK_FEED_URLS[bankId],
        bankId,
        'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9',
        { fetchImpl },
      );
      return parseCentralBankFeed(xml, bankId, nowMs);
    },
  });
}

/**
 * Fetch non-scoring upcoming US 10Y/30Y Treasury auctions and official central bank wire
 * releases relevant to `symbol`. Never throws on upstream outages.
 */
export async function getDeskWire(
  symbol: AssetSymbol,
  options?: { nowMs?: number; fetchImpl?: typeof fetch },
): Promise<DeskWireResponse> {
  const nowMs = options?.nowMs ?? Date.now();
  const bankIds = BANKS_FOR_SYMBOL[symbol];

  const [treasuryResult, ...bankResults] = await Promise.all([
    loadTreasuryAuctions(nowMs, options?.fetchImpl),
    ...bankIds.map((bankId) => loadCentralBankWire(bankId, nowMs, options?.fetchImpl)),
  ]);

  const sources: DeskWireSourceStatus[] = [
    {
      id: 'treasury',
      name: SOURCE_DISPLAY_NAMES.treasury,
      status: treasuryResult.status,
      fetchedAt: treasuryResult.fetchedAt,
    },
    ...bankIds.map((bankId, index): DeskWireSourceStatus => ({
      id: bankId,
      name: SOURCE_DISPLAY_NAMES[bankId],
      status: bankResults[index].status,
      fetchedAt: bankResults[index].fetchedAt,
    })),
  ];

  const mergedHeadlines = filterActiveCentralBankHeadlines(
    bankResults.flatMap((result) => result.items),
    nowMs,
  ).slice(0, MAX_MERGED_HEADLINES);

  const degraded = sources.some((source) => source.status === 'failed' || source.status === 'stale');

  return {
    symbol,
    fetchedAt: new Date(nowMs).toISOString(),
    auctions: treasuryResult.items,
    headlines: mergedHeadlines,
    sources,
    degraded,
  };
}
