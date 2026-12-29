import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { buildBiasSnapshot } from '@/lib/bias-snapshot';
import { fetchYahooHourly } from '@/lib/api/intraday';
import { activeForecastPolicy } from '@/lib/scoring-policy';
import { selectNewSignals, SIGNAL_SPACING_MS } from '@/lib/signals/record';
import { outcomeCostBps, RESOLUTION_TICKERS, resolveSignal } from '@/lib/signals/resolve';
import { buildMacroSnapshotRows, extendedOutcomesEnabled } from '@/lib/signals/snapshots';
import { fromDbRow, toDbRow, type SignalDbRow } from '@/lib/signals/types';
import type { AssetSymbol } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Called hourly by Supabase pg_cron (supabase/signal-schedule.sql) with its own secret, not a login. */
function authorized(request: NextRequest): boolean {
  const secret = process.env.SIGNALS_CRON_SECRET ?? '';
  const match = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '');
  if (secret.length < 32 || !match) return false;
  const given = Buffer.from(match[1]), expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Price fetches run a few at a time: a full sequence can outlast the 60 s function limit. */
const FETCH_CONCURRENCY = 4;

async function mapLimited<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const index = next++; results[index] = await run(items[index]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const failure = (step: string, error: { message: string }) => {
  console.error('[signals] run failed', step, error.message);
  return NextResponse.json({ error: `Could not ${step}.` }, { status: 500 });
};

/**
 * Record each new A/B signal, then score signals whose four hours have passed.
 * Recording needs healthy inputs; resolving always runs, so an outage never strands old signals.
 */
export async function POST(request: NextRequest) {
  if (!authorized(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const { supabase } = await import('@/lib/supabase');
  const snapshot = await buildBiasSnapshot();
  const { asOf, results, meta } = snapshot;
  // Off by default: the extra tables and columns exist only after supabase/macro-snapshots.sql is applied.
  const extended = extendedOutcomesEnabled();
  const windowStart = new Date(Date.parse(asOf) - SIGNAL_SPACING_MS).toISOString();

  let recorded = 0;
  if (meta.inputsHealthy) {
    const policy = activeForecastPolicy();
    const version = policy.version;
    const baseQuery = supabase.from('signal_outcomes').select('symbol, issued_at, forecast_version').gt('issued_at', windowStart);
    const recent = policy.scopedSignalId ? await baseQuery.eq('forecast_version', version) : await baseQuery;
    if (recent.error) return failure('read recent signals', recent.error);
    const rows = selectNewSignals(
      results,
      (recent.data ?? []).map(row => ({
        symbol: row.symbol as AssetSymbol,
        issuedAt: row.issued_at as string,
        ...(typeof row.forecast_version === 'string' ? { forecastVersion: row.forecast_version } : {}),
      })),
      asOf,
      version,
    );
    if (rows.length) {
      const insert = await supabase.from('signal_outcomes').upsert(rows.map(toDbRow), { onConflict: 'id', ignoreDuplicates: true });
      if (insert.error) return failure('record signals', insert.error);
    }
    recorded = rows.length;
  }

  if (extended) {
    // The snapshot log is diagnostic: a failed write is logged and never blocks recording or resolving.
    const log = buildMacroSnapshotRows(snapshot);
    if (log) {
      const inputs = await supabase.from('macro_snapshot_inputs').upsert([log.inputs], { onConflict: 'digest', ignoreDuplicates: true });
      const rows = inputs.error ? inputs : await supabase.from('macro_snapshots').upsert(log.rows, { onConflict: 'id', ignoreDuplicates: true });
      if (rows.error) console.error('[signals] snapshot log failed', rows.error.message);
    }
  }

  const open = await supabase.from('signal_outcomes').select('*').eq('outcome', 'open').lt('issued_at', windowStart);
  if (open.error) return failure('read open signals', open.error);
  const bySymbol = new Map<AssetSymbol, SignalDbRow[]>();
  for (const row of (open.data ?? []) as SignalDbRow[]) bySymbol.set(row.symbol, [...(bySymbol.get(row.symbol) ?? []), row]);

  // A price outage leaves the signal open for the next run rather than guessing. The ticker
  // doubles as the instrument name, so index futures are not cut to cash-session hours.
  const groups = [...bySymbol];
  const priced = await mapLimited(groups, FETCH_CONCURRENCY, async ([symbol]) => {
    const ticker = RESOLUTION_TICKERS[symbol];
    return ticker ? fetchYahooHourly(ticker, ticker, '5d').then(dataset => dataset.bars, () => null) : null;
  });

  let resolved = 0, voided = 0;
  for (const [index, [, rows]] of groups.entries()) {
    const bars = priced[index];
    if (!bars) continue;
    for (const row of rows) {
      // v8 rows are scored net of spread; v7 rows stay gross so one track record never mixes the two.
      const result = resolveSignal(fromDbRow(row), bars, asOf, { costBps: outcomeCostBps(row.symbol, row.forecast_version), extended });
      if (result.outcome === 'open') continue;
      const values = { outcome: result.outcome, entry_at: result.entryAt, exit_at: result.exitAt,
        entry_price: result.entryPrice, exit_price: result.exitPrice, return_bps: result.returnBps,
        ...(extended ? { gross_return_bps: result.grossReturnBps ?? null, net_return_bps: result.netReturnBps ?? null,
          mae_bps: result.maeBps ?? null, mfe_bps: result.mfeBps ?? null } : {}) };
      const update = await supabase.from('signal_outcomes').update(values).eq('id', row.id).eq('outcome', 'open');
      if (update.error) return failure('save an outcome', update.error);
      if (result.outcome === 'void') voided++; else resolved++;
    }
  }
  return NextResponse.json({ recorded, resolved, voided, asOf });
}
