import { NextRequest, NextResponse } from 'next/server';
import { getDeskWire } from '@/lib/api/desk-wire';
import { TRADE_SYMBOLS, type AssetSymbol } from '@/lib/types';

export const dynamic = 'force-dynamic';

const HEALTHY_CACHE_CONTROL = 'public, s-maxage=300, stale-while-revalidate=600';
const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function parseValidSymbol(request: NextRequest | Request): AssetSymbol | null {
  const url = new URL(request.url);
  const values = url.searchParams.getAll('symbol');
  if (values.length !== 1) return null;
  const candidate = values[0];
  if (!candidate || candidate !== candidate.trim()) return null;
  return (TRADE_SYMBOLS as readonly string[]).includes(candidate) ? (candidate as AssetSymbol) : null;
}

export async function GET(request: NextRequest) {
  const symbol = parseValidSymbol(request);
  if (!symbol) {
    return NextResponse.json({ error: 'Invalid symbol' }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const wire = await getDeskWire(symbol);
  return NextResponse.json(wire, {
    status: 200,
    headers: {
      'Cache-Control': wire.degraded ? 'no-store' : HEALTHY_CACHE_CONTROL,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
