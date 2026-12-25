import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Trade } from '../types';

const h = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn(), rpc: vi.fn() }));
vi.mock('../auth', () => ({ requireJournalAccess: h.auth }));
vi.mock('../journal', () => ({ listTrades: h.list, createTrade: vi.fn(), JournalStorageError: class extends Error {}, JournalValidationError: class extends Error {} }));
vi.mock('../supabase', () => ({ supabase: { rpc: h.rpc } }));

import { describeEntryBias, entryAlignment, hasKnownEntryTime, type EntryBias } from '../entry-bias';
import { GET } from '../../app/api/journal/trade/route';

const OPENED = '2026-12-21T10:30:00.000Z';
const LATER = '2026-12-21T14:00:00.000Z';
function trade(overrides: Partial<Trade> = {}): Trade {
  return {
    id: 't1', timestamp: OPENED, closedAt: null, symbol: 'XAUUSD', direction: 'short', entryPrice: 2000, exitPrice: null,
    result: null, pnlPercent: null, pnlAmount: null, rMultiple: null, brokerAccountId: null, journalAccountId: 'acct', revision: 1,
    setupTags: [], notes: '', ...overrides,
  };
}
const importInfo = (overrides: Partial<NonNullable<Trade['importInfo']>> = {}): Trade['importInfo'] =>
  ({ dateMeaning: 'entry', datePrecision: 'time', closedPrecision: 'time', sourceDate: 'x', timezone: 'UTC', sourceClosedDate: null, ...overrides });

describe('entryAlignment', () => {
  it.each([
    ['A', 'short', -60, 'short', 'with'],
    ['B', 'short', -34, 'short', 'with'],
    ['A', 'long', 60, 'short', 'against'],
    ['B', 'short', -34, 'long', 'against'],
    ['none', null, -30, 'short', 'leaning_with'],
    ['none', null, 30, 'long', 'leaning_with'],
    ['none', null, 75, 'short', 'leaning_against'],
    ['none', null, -30, 'long', 'leaning_against'],
    ['none', null, 29, 'long', 'no_clear_bias'],
    ['none', null, -29, 'long', 'no_clear_bias'],
    ['none', null, 0, 'short', 'no_clear_bias'],
  ] as const)('grade %s %s at %i, trade %s → %s', (grade, side, score, direction, expected) => {
    expect(entryAlignment(direction, { grade, side, score })).toBe(expected);
  });
});

describe('hasKnownEntryTime', () => {
  it('trusts a manual trade logged while open', () => {
    expect(hasKnownEntryTime(trade())).toBe(true);
  });
  it('trusts a manual trade logged while open and closed later', () => {
    expect(hasKnownEntryTime(trade({ closedAt: LATER, result: 'win', revision: 2 }))).toBe(true);
    // An older update path could record a result without a closing time.
    expect(hasKnownEntryTime(trade({ closedAt: null, result: 'win', revision: 2 }))).toBe(true);
  });
  it('rejects a manual trade that was already closed when it was logged', () => {
    // The form stamps entry and close with the same moment; the database may format it differently.
    expect(hasKnownEntryTime(trade({ closedAt: '2026-12-21T10:30:00+00:00', result: 'loss' }))).toBe(false);
    expect(hasKnownEntryTime(trade({ closedAt: null, result: 'loss', revision: 1 }))).toBe(false);
  });
  it('still rejects it after its notes are edited', () => {
    expect(hasKnownEntryTime(trade({ closedAt: OPENED, result: 'loss', revision: 3 }))).toBe(false);
  });
  it('trusts an MT5 entry unless the EA substituted the closing deal for a missing opening deal', () => {
    const synced = { brokerAccountId: 7, result: 'win', exitPrice: 1990 } as const;
    expect(hasKnownEntryTime(trade({ ...synced, closedAt: LATER }))).toBe(true);
    // A real trade can open and close within one second.
    expect(hasKnownEntryTime(trade({ ...synced, closedAt: OPENED }))).toBe(true);
    expect(hasKnownEntryTime(trade({ ...synced, closedAt: OPENED, exitPrice: 2000 }))).toBe(false);
  });
  it('trusts an import only when its file gave a time of entry', () => {
    const imported = { importBatchId: 'b', result: 'win', closedAt: OPENED } as const;
    expect(hasKnownEntryTime(trade({ ...imported, importInfo: importInfo() }))).toBe(true);
    expect(hasKnownEntryTime(trade({ ...imported, importInfo: importInfo({ datePrecision: 'date' }) }))).toBe(false);
    expect(hasKnownEntryTime(trade({ ...imported, importInfo: importInfo({ dateMeaning: 'close' }) }))).toBe(false);
    expect(hasKnownEntryTime(trade({ ...imported, importInfo: null }))).toBe(false);
  });
});

describe('GET /api/journal/trade bias at entry', () => {
  const row = { idx: 1, captured_at: '2026-12-21T10:05:00+00:00', forecast_version: 'macro-factors-v9-4h-2026-12-21', direction: 'weakly_bearish',
    bias_score: -34, grade: 'B', side: 'short', inputs_healthy: true };
  const get = async () => {
    const response = await GET(new NextRequest('http://localhost/api/journal/trade'));
    return { status: response.status, trades: (await response.json()).trades as Trade[] };
  };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.auth.mockResolvedValue({ ok: true, userId: 'u' });
    h.list.mockResolvedValue([trade()]);
    h.rpc.mockResolvedValue({ data: [row], error: null });
  });

  it('attaches the reading at entry', async () => {
    expect((await get()).trades[0].entryBias).toEqual({ status: 'reading', capturedAt: '2026-12-21T10:05:00.000Z',
      version: 'macro-factors-v9-4h-2026-12-21', direction: 'weakly_bearish', score: -34, grade: 'B', side: 'short', alignment: 'with' });
  });
  it('matches readings to the right trades when some have none', async () => {
    h.list.mockResolvedValue([trade({ id: 'late-log', closedAt: OPENED, result: 'win' }), trade({ id: 'gap', symbol: 'GBPUSD' }), trade({ id: 'hit' })]);
    h.rpc.mockResolvedValue({ data: [{ ...row, idx: 2 }], error: null });
    const { trades } = await get();
    expect(trades.map(item => [item.id, item.entryBias?.status])).toEqual([['late-log', 'unknown_entry'], ['gap', 'missing'], ['hit', 'reading']]);
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith('macro_bias_at_entries', { p_symbols: ['GBPUSD', 'XAUUSD'], p_times: [OPENED, OPENED] });
  });
  it('never labels a degraded reading, whatever its score', async () => {
    h.rpc.mockResolvedValue({ data: [{ ...row, bias_score: -90, grade: 'none', side: null, inputs_healthy: false }], error: null });
    expect((await get()).trades[0].entryBias).toEqual({ status: 'unreliable', capturedAt: '2026-12-21T10:05:00.000Z' });
  });
  it('looks up long histories in chunks below the API row cap', async () => {
    h.list.mockResolvedValue(Array.from({ length: 501 }, (_, index) => trade({ id: `t${index}` })));
    h.rpc.mockImplementation(async (_name: string, args: { p_symbols: string[] }) => ({ data: [{ ...row, idx: args.p_symbols.length }], error: null }));
    const { trades } = await get();
    expect(h.rpc.mock.calls.map(call => call[1].p_symbols.length)).toEqual([500, 1]);
    expect(trades.flatMap((item, index) => item.entryBias?.status === 'reading' ? [index] : [])).toEqual([499, 500]);
  });
  it.each([
    ['returns an error', () => h.rpc.mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'function not found' } })],
    ['throws', () => h.rpc.mockRejectedValue(new Error('offline'))],
  ])('still returns trades when the lookup %s', async (_name, fail) => {
    fail();
    const { status, trades } = await get();
    expect(status).toBe(200);
    expect(trades).toEqual([trade()]);
  });
  it('makes no lookup when no trade has a known entry time', async () => {
    h.list.mockResolvedValue([trade({ closedAt: OPENED, result: 'win' })]);
    await get();
    expect(h.rpc).not.toHaveBeenCalled();
  });
});

describe('describeEntryBias', () => {
  const reading = (overrides: object = {}): EntryBias => ({ status: 'reading', capturedAt: '2026-12-21T10:05:00.000Z', version: 'macro-factors-v9-4h-2026-12-21',
    direction: 'weakly_bearish', score: -34, grade: 'B', side: 'short', alignment: 'with', ...overrides });
  it('states the verdict, the reading, its version and its age', () => {
    expect(describeEntryBias(reading(), OPENED)).toEqual({ verdict: 'With the bias', detail: 'leaning bearish −34 · Medium conviction · Short · v9 reading, 25 min before entry' });
  });
  it.each([
    ['against', 'Against the bias'], ['leaning_with', 'Leaning with the bias'], ['leaning_against', 'Leaning against the bias'], ['no_clear_bias', 'No clear bias'],
  ] as const)('labels %s', (alignment, verdict) => {
    expect(describeEntryBias(reading({ alignment, grade: 'none', side: null }), OPENED).verdict).toBe(verdict);
  });
  it.each([
    [{ status: 'unreliable', capturedAt: OPENED }, 'No reliable reading'], [{ status: 'missing' }, 'No reading near entry'], [{ status: 'unknown_entry' }, 'Entry time unknown'],
  ] as [EntryBias, string][])('explains why there is no comparison: %o', (bias, verdict) => {
    const text = describeEntryBias(bias, OPENED);
    expect(text.verdict).toBe(verdict);
    expect(text.detail).not.toMatch(/lean|with|against/i);
  });
});
