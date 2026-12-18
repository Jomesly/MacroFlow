import { describe, expect, it } from 'vitest';
import { FORECAST_V7_POLICY as v7, FORECAST_V8_POLICY as v8 } from '../scoring-policy';
import { outcomeCostBps, resolveSignal, SPREAD_BPS } from '../signals/resolve';
import { buildMacroSnapshotRows, extendedOutcomesEnabled } from '../signals/snapshots';
import { asOf, at, biasSnapshot, goldPrices, issuedAt } from './fixtures/v8-signals';

describe('versioned outcomes', () => {
  const signal = { issuedAt, side: 'long' as const };
  const legacyOutcome = {
    outcome: 'win', entryAt: at(11), exitAt: at(15), entryPrice: 2000, exitPrice: 2000.4, returnBps: 2,
  };

  it('uses the asset spread only for v8 outcomes', () => {
    expect(outcomeCostBps('XAUUSD', v8.version)).toBe(SPREAD_BPS.XAUUSD);
    expect(outcomeCostBps('BTCUSD', v8.version)).toBe(8);
    expect(outcomeCostBps('XAUUSD', v7.version)).toBe(0);
    expect(outcomeCostBps('XAUUSD', 'older-version')).toBe(0);
  });

  it.each([
    ['EURUSD', 1.5], ['GBPUSD', 1.5], ['USDJPY', 1.5], ['USDCHF', 1.5],
    ['AUDUSD', 1.5], ['USDCAD', 1.5], ['NZDUSD', 1.5],
    ['US100', 2], ['US500', 2], ['DJ30', 2], ['XAUUSD', 3], ['BTCUSD', 8],
  ] as const)('looks up %s spread using its recorded version', (symbol, spread) => {
    expect(outcomeCostBps(symbol, v8.version)).toBe(spread);
    for (const version of [v7.version, 'unknown-version', '']) {
      expect(outcomeCostBps(symbol, version)).toBe(0);
    }
  });

  it('returns the original gross result and field set without options', () => {
    expect(resolveSignal(signal, goldPrices.bars, asOf)).toEqual(legacyOutcome);
  });

  it('makes a 2 bps gross win a 1 bps net loss at a 3 bps spread', () => {
    expect(resolveSignal(signal, goldPrices.bars, asOf, { costBps: 3 })).toEqual({
      ...legacyOutcome, outcome: 'loss', returnBps: -1,
    });
  });

  it('exposes gross, net and signed excursions when requested', () => {
    expect(resolveSignal(signal, goldPrices.bars, asOf, { costBps: 3, extended: true })).toEqual({
      ...legacyOutcome, outcome: 'loss', returnBps: -1, grossReturnBps: 2, netReturnBps: -1, maeBps: -7, mfeBps: 6,
    });
    expect(resolveSignal({ ...signal, side: 'short' }, goldPrices.bars, asOf, { extended: true }))
      .toMatchObject({ grossReturnBps: -2, maeBps: -6, mfeBps: 7 });
  });
});

describe('replay snapshots', () => {
  it.each([[undefined, false], ['TRUE', false], ['1', false], ['true ', false], ['false', false], ['true', true]])(
    'enables extended outcomes for %j only when it is the exact flag value', (value, enabled) => {
      expect(extendedOutcomesEnabled({ MACROFLOW_EXTENDED_OUTCOMES: value })).toBe(enabled);
    },
  );

  it('cannot build a replay row without evidence', () => {
    expect(buildMacroSnapshotRows({ ...biasSnapshot(), evidence: undefined })).toBeNull();
  });

  it('includes grade-none snapshots and reuses the same input digest across hours', () => {
    const snapshot = biasSnapshot();
    const first = buildMacroSnapshotRows(snapshot)!;
    const sameHour = buildMacroSnapshotRows({ ...snapshot, asOf: '2026-12-18T17:55:00.000Z' })!;
    const nextHour = buildMacroSnapshotRows({ ...snapshot, asOf: at(18) })!;
    expect(first.inputs.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.inputs).toMatchObject({ captured_at: asOf, forecast_version: v8.version, source_health: { rss: 'ok' } });
    expect(first.rows).toMatchObject([{
      id: `XAUUSD:2026-12-18T17:${v8.version}`, grade: 'none', side: null, inputs_digest: first.inputs.digest,
    }]);
    expect(sameHour.rows[0].id).toBe(first.rows[0].id);
    expect(nextHour.rows[0].id).toBe(`XAUUSD:2026-12-18T18:${v8.version}`);
    expect(nextHour.inputs.digest).toBe(first.inputs.digest);
    const changed = buildMacroSnapshotRows({ ...snapshot, evidence: { ...snapshot.evidence!, events: [] } })!;
    expect(changed.inputs.digest).not.toBe(first.inputs.digest);
  });
});
