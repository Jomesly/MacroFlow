import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FORECAST_V7_POLICY as v7, FORECAST_V8_POLICY as v8 } from '../scoring-policy';
import type { SignalDbRow } from '../signals/types';
import { asOf, biasSnapshot, goldPrices, gradedGoldSnapshot, openGoldSignal } from './fixtures/v8-signals';

const db = vi.hoisted(() => ({
  open: [] as SignalDbRow[],
  settledFilter: vi.fn(),
  upsert: vi.fn<(table: string, rows: unknown[], options: unknown) => Promise<{ error: { message: string } | null }>>(),
  update: vi.fn<(table: string, id: string, values: Record<string, unknown>) => void>(),
}));

vi.mock('../supabase', () => ({
  supabase: {
    from: (table: string) => ({
      select: (columns: string) => columns === '*'
        ? { eq: (column: string, value: string) => ({
          lt: async () => ({ data: db.open, error: null }),
          in: () => ({ range: async () => {
            db.settledFilter(table, column, value);
            return { data: [], error: null };
          } }),
        }) }
        : { gt: async () => ({ data: [], error: null }) },
      upsert: (rows: unknown[], options: unknown) => db.upsert(table, rows, options),
      update: (values: Record<string, unknown>) => ({ eq: (_column: string, id: string) => ({ eq: async () => {
        db.update(table, id, values);
        return { error: null };
      } }) }),
    }),
  },
}));
vi.mock('../bias-snapshot', () => ({ buildBiasSnapshot: vi.fn() }));
vi.mock('../api/intraday', () => ({ fetchYahooHourly: vi.fn() }));
vi.mock('../redis', () => ({ getHistory: vi.fn(async () => []), recordDailySnapshot: vi.fn(async () => null) }));

import { buildBiasSnapshot } from '../bias-snapshot';
import { fetchYahooHourly } from '../api/intraday';
import { getHistory, recordDailySnapshot } from '../redis';
import { GET } from '../../app/api/bias/route';
import { POST } from '../../app/api/signals/run/route';

const testSecret = 'fixture-only-cron-authorization-value';
const run = (post = POST) => post(new NextRequest('http://localhost/api/signals/run', {
  method: 'POST', headers: { authorization: `Bearer ${testSecret}` },
}));

describe('signals run with v8 outcomes', () => {
  beforeEach(() => {
    vi.stubEnv('SIGNALS_CRON_SECRET', testSecret);
    vi.stubEnv('MACROFLOW_EXTENDED_OUTCOMES', undefined);
    vi.mocked(buildBiasSnapshot).mockResolvedValue(biasSnapshot());
    vi.mocked(fetchYahooHourly).mockResolvedValue(goldPrices);
    db.open = [openGoldSignal('v7-row', v7.version), openGoldSignal('v8-row', v8.version)];
    db.upsert.mockReset().mockResolvedValue({ error: null });
    db.update.mockClear();
    db.settledFilter.mockClear();
    vi.mocked(getHistory).mockClear();
    vi.mocked(recordDailySnapshot).mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it.each([undefined, 'true'])('records a v8 grade B short after switching policy with extended outcomes set to %j', async flag => {
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v7');
    vi.resetModules();
    const { POST: post } = await import('../../app/api/signals/run/route');
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v8');
    vi.stubEnv('MACROFLOW_EXTENDED_OUTCOMES', flag);
    vi.mocked(buildBiasSnapshot).mockResolvedValue(gradedGoldSnapshot());
    db.open = [];

    const response = await run(post);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ recorded: 1, resolved: 0, voided: 0, asOf });
    const version = 'macro-factors-v8-4h-2026-12-18';
    const [insert, ...replayWrites] = db.upsert.mock.calls;
    expect(insert).toEqual(['signal_outcomes', [expect.objectContaining({
      id: 'XAUUSD:2026-12-18T17', symbol: 'XAUUSD', side: 'short', grade: 'B', forecast_version: version,
      outcome: 'open', issued_at: asOf,
    })], { onConflict: 'id', ignoreDuplicates: true }]);

    if (!flag) {
      const [row] = insert[1];
      for (const column of ['gross_return_bps', 'net_return_bps', 'mae_bps', 'mfe_bps']) {
        expect(row).not.toHaveProperty(column);
      }
      expect(replayWrites).toEqual([]);
    } else {
      const digest = expect.stringMatching(/^[a-f0-9]{64}$/);
      expect(replayWrites).toEqual([
        ['macro_snapshot_inputs', [expect.objectContaining({ digest, forecast_version: version })],
          { onConflict: 'digest', ignoreDuplicates: true }],
        ['macro_snapshots', [expect.objectContaining({
          id: `XAUUSD:2026-12-18T17:${version}`, symbol: 'XAUUSD', grade: 'B', side: 'short',
          forecast_version: version, inputs_digest: digest,
        })], { onConflict: 'id', ignoreDuplicates: true }],
      ]);
      const [input] = replayWrites[0][1] as { digest: string }[];
      expect(replayWrites[1][1]).toMatchObject([{ inputs_digest: input.digest }]);
    }
  });

  it('uses the active policy for bias history after the route has loaded', async () => {
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v7');
    vi.resetModules();
    const { GET: get } = await import('../../app/api/bias/route');
    const request = new NextRequest('http://localhost/api/bias?symbol=XAUUSD');
    expect((await get(request)).status).toBe(200);

    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v8');
    expect((await get(request)).status).toBe(200);

    expect(vi.mocked(recordDailySnapshot).mock.calls.map(args => args[3])).toEqual([v7.version, v8.version]);
    expect(vi.mocked(getHistory).mock.calls).toEqual([['XAUUSD', v7.version], ['XAUUSD', v8.version]]);
  });

  it('queries and returns the active track-record version after the route has loaded', async () => {
    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v7');
    vi.resetModules();
    const { GET: get } = await import('../../app/api/signals/track-record/route');
    expect(await (await get()).json()).toMatchObject({ available: true, version: v7.version });

    vi.stubEnv('MACROFLOW_FORECAST_POLICY', 'v8');
    expect(await (await get()).json()).toMatchObject({ available: true, version: v8.version });
    expect(db.settledFilter.mock.calls).toEqual([
      ['signal_outcomes', 'forecast_version', v7.version],
      ['signal_outcomes', 'forecast_version', v8.version],
    ]);
  });

  it('resolves both versions with the legacy payload when the extended flag is unset', async () => {
    const response = await run();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ recorded: 0, resolved: 2, voided: 0, asOf });
    expect(db.upsert).not.toHaveBeenCalled();
    const prices = { entry_at: '2026-12-18T11:00:00.000Z', exit_at: '2026-12-18T15:00:00.000Z', entry_price: 2000, exit_price: 2000.4 };
    expect(db.update.mock.calls).toEqual([
      ['signal_outcomes', 'v7-row', { ...prices, outcome: 'win', return_bps: 2 }],
      ['signal_outcomes', 'v8-row', { ...prices, outcome: 'loss', return_bps: -1 }],
    ]);
  });

  it('writes replay inputs and grade-none rows and stores gross and net returns when opted in', async () => {
    vi.stubEnv('MACROFLOW_EXTENDED_OUTCOMES', 'true');
    const response = await run();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ resolved: 2 });
    expect(db.upsert.mock.calls).toEqual([
      ['macro_snapshot_inputs', [expect.objectContaining({ digest: expect.stringMatching(/^[a-f0-9]{64}$/), forecast_version: v8.version })],
        { onConflict: 'digest', ignoreDuplicates: true }],
      ['macro_snapshots', [expect.objectContaining({ id: `XAUUSD:2026-12-18T17:${v8.version}`, grade: 'none', side: null })],
        { onConflict: 'id', ignoreDuplicates: true }],
    ]);
    expect(db.update.mock.calls).toEqual([
      ['signal_outcomes', 'v7-row', expect.objectContaining({ outcome: 'win', return_bps: 2, gross_return_bps: 2, net_return_bps: 2, mae_bps: -7, mfe_bps: 6 })],
      ['signal_outcomes', 'v8-row', expect.objectContaining({ outcome: 'loss', return_bps: -1, gross_return_bps: 2, net_return_bps: -1, mae_bps: -7, mfe_bps: 6 })],
    ]);
  });

  it.each(['macro_snapshot_inputs', 'macro_snapshots'])('logs a %s write error and still resolves open signals', async table => {
    vi.stubEnv('MACROFLOW_EXTENDED_OUTCOMES', 'true');
    db.upsert.mockImplementation(async target => ({ error: target === table ? { message: 'fixture write error' } : null }));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await run();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ resolved: 2 });
    expect(log).toHaveBeenCalledWith('[signals] snapshot log failed', 'fixture write error');
    if (table === 'macro_snapshot_inputs') expect(db.upsert.mock.calls.map(([target]) => target)).toEqual([table]);
  });
});

it('serves forecasts from /api/bias without exposing the replay evidence', async () => {
  const snapshot = biasSnapshot();
  expect(snapshot.evidence?.events).toHaveLength(1);
  vi.mocked(buildBiasSnapshot).mockResolvedValue(snapshot);
  const response = await GET(new NextRequest('http://localhost/api/bias?symbol=XAUUSD'));
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.data).toMatchObject([{ symbol: 'XAUUSD', forecast: { modelVersion: v8.version } }]);
  expect(body).not.toHaveProperty('evidence');
  expect(body.data[0]).not.toHaveProperty('evidence');
  expect(body).not.toHaveProperty('meta.evidence');
});
