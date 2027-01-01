import type { AssetSymbol } from './types';

export type CentralBankId = 'fed' | 'ecb' | 'boe' | 'boj' | 'bis';
export type DeskWireSourceId = 'treasury' | CentralBankId;
export type DeskWireSourceState = 'ok' | 'stale' | 'empty' | 'failed';
export type CentralBankRegion = 'US' | 'EU' | 'GB' | 'JP' | 'GLOBAL';
export type CentralBankShortLabel = 'Fed' | 'ECB' | 'BoE' | 'BoJ' | 'BIS';

export interface DeskWireSourceStatus {
  id: DeskWireSourceId;
  name: string;
  status: DeskWireSourceState;
  fetchedAt: string | null;
}

export interface TreasuryAuction {
  id: string;
  cusip: string;
  securityType: 'Note' | 'Bond';
  securityTerm: '10-Year' | '30-Year';
  /** Auction close calendar date in US Eastern Time (YYYY-MM-DD). */
  auctionDate: string;
  /** Expected competitive close timestamp in UTC ISO-8601. */
  closeTimeIso: string;
  /** True when the official feed omitted a close time and the typical 1:00 PM ET close was used. */
  closeTimeEstimated: boolean;
  issueDate: string | null;
  /** Announced offering amount in USD, or null when not yet announced (TBA). */
  offeringAmount: number | null;
  reopening: boolean;
  sourceUrl: string;
}

export interface CentralBankHeadline {
  id: string;
  bankId: CentralBankId;
  source: string;
  shortLabel: CentralBankShortLabel;
  region: CentralBankRegion;
  title: string;
  /** Strictly validated https:// URL on the source's allowlisted host, or null when omitted/rejected. */
  url: string | null;
  publishedAt: string;
}

export interface DeskWireResponse {
  symbol: AssetSymbol;
  fetchedAt: string;
  auctions: TreasuryAuction[];
  headlines: CentralBankHeadline[];
  sources: DeskWireSourceStatus[];
  degraded: boolean;
}

export const CENTRAL_BANK_META: Readonly<
  Record<CentralBankId, { name: string; shortLabel: CentralBankShortLabel; region: CentralBankRegion }>
> = {
  fed: { name: 'Federal Reserve', shortLabel: 'Fed', region: 'US' },
  ecb: { name: 'European Central Bank', shortLabel: 'ECB', region: 'EU' },
  boe: { name: 'Bank of England', shortLabel: 'BoE', region: 'GB' },
  boj: { name: 'Bank of Japan', shortLabel: 'BoJ', region: 'JP' },
  bis: { name: 'Bank for International Settlements', shortLabel: 'BIS', region: 'GLOBAL' },
};

/** Official central bank feeds relevant to each MacroFlow market. */
export const BANKS_FOR_SYMBOL: Readonly<Record<AssetSymbol, readonly CentralBankId[]>> = {
  US100: ['fed'],
  US500: ['fed'],
  DJ30: ['fed'],
  XAUUSD: ['fed'],
  BTCUSD: ['fed'],
  EURUSD: ['fed', 'ecb'],
  GBPUSD: ['fed', 'boe'],
  USDJPY: ['fed', 'boj'],
  USDCHF: ['fed', 'bis'],
  AUDUSD: ['fed', 'bis'],
  USDCAD: ['fed', 'bis'],
  NZDUSD: ['fed', 'bis'],
};

/** ASCII/C1 controls, Unicode line/paragraph separators, and all Unicode bidi directional controls. */
export const CONTROL_AND_BIDI_RE =
  /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Linear, quote-aware HTML markup stripper. Removes HTML comments and opening/closing
 * tags of any length (including quoted attributes containing `<` or `>`), while preserving
 * legitimate comparisons like `CPI < 3%`.
 */
export function stripHtmlMarkup(text: string): string {
  if (!text || !text.includes('<')) return text;
  const len = text.length;
  const lastGt = text.lastIndexOf('>');
  // Lazily allocated only if a malformed tag with an unclosed quote fails to close,
  // guaranteeing strict O(n) worst-case time across all adversarial inputs.
  let failedOutsideQuote: Uint8Array | null = null;
  let out = '';
  let i = 0;

  while (i < len) {
    const ch = text[i];
    if (ch !== '<') {
      out += ch;
      i++;
      continue;
    }

    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      out += ' ';
      i = end === -1 ? len : end + 3;
      continue;
    }

    if (i > lastGt) {
      out += text.slice(i);
      break;
    }

    let nameStart = i + 1;
    if (nameStart < len && text[nameStart] === '/') nameStart++;
    if (nameStart < len && isAsciiLetter(text.charCodeAt(nameStart))) {
      let j = nameStart + 1;
      let closedAt = -1;
      const visited: number[] = [];

      while (j < len) {
        if (failedOutsideQuote && failedOutsideQuote[j]) {
          break;
        }
        visited.push(j);
        const c = text[j];
        if (c === '"' || c === "'") {
          const closeQuote = text.indexOf(c, j + 1);
          if (closeQuote === -1) {
            break;
          }
          j = closeQuote + 1;
          continue;
        }
        if (c === '>') {
          closedAt = j;
          break;
        }
        j++;
      }

      if (closedAt !== -1) {
        out += ' ';
        i = closedAt + 1;
        continue;
      }
      // Memoize every visited outside-quote position on ANY non-closing path (including EOF).
      failedOutsideQuote ??= new Uint8Array(len);
      for (const pos of visited) {
        failedOutsideQuote[pos] = 1;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

/** True when an auction's expected close timestamp is strictly in the future relative to `nowMs`. */
export function isUpcomingAuction(auction: TreasuryAuction, nowMs: number): boolean {
  if (!Number.isFinite(nowMs) || nowMs <= 0) return true;
  const closeMs = Date.parse(auction.closeTimeIso);
  return Number.isFinite(closeMs) && closeMs > nowMs;
}

/** Format USD offering size compactly (e.g., 39000000000 -> "$39.0B"). */
export function formatOfferingAmount(amount: number | null): string {
  if (amount === null || !Number.isFinite(amount) || amount <= 0) return 'Size TBA';
  if (amount >= 1_000_000_000) {
    return `$${(amount / 1_000_000_000).toFixed(1)}B`;
  }
  if (amount >= 1_000_000) {
    return `$${Math.round(amount / 1_000_000)}M`;
  }
  return `$${Math.round(amount).toLocaleString('en-US')}`;
}
