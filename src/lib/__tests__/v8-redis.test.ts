import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), eval: vi.fn() }));
vi.mock('@upstash/redis', () => ({
  Redis: class {
    get = redis.get;
    set = redis.set;
    eval = redis.eval;
  },
}));

import { acquireRefreshLease } from '../api/refresh-lease';
import { recordDailySnapshot } from '../redis';
import { getRedis } from '../redis-client';
import { FORECAST_V8_POLICY as v8 } from '../scoring-policy';

describe('Redis configuration and refresh leases', () => {
  beforeEach(() => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis-a.example.test');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'fixture-a');
    redis.get.mockReset();
    redis.set.mockReset();
    redis.eval.mockReset();
  });

  afterEach(() => vi.unstubAllEnvs());

  it('reuses the client for the current credential pair and replaces it when either value changes', () => {
    const first = getRedis();
    expect(first).not.toBeNull();
    expect(getRedis()).toBe(first);
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'fixture-b');
    const second = getRedis();
    expect(second).not.toBe(first);
    expect(getRedis()).toBe(second);
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis-b.example.test');
    expect(getRedis()).not.toBe(second);
  });

  it.each(['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'])('returns no client or daily snapshot without %s', async variable => {
    vi.stubEnv(variable, undefined);
    expect(getRedis()).toBeNull();
    expect(await recordDailySnapshot('XAUUSD', 'neutral', 0)).toBeNull();
  });

  it('deletes only the token of the caller that acquired the lease', async () => {
    const key = 'macroflow:cache:v2:lease:events';
    let heldToken: string | undefined;
    redis.set.mockImplementation(async (_key: string, token: string) => {
      heldToken = token;
      return 'OK';
    });
    redis.eval.mockImplementation(async (_script: string, _keys: string[], [token]: string[]) => {
      if (heldToken !== token) return 0;
      heldToken = undefined;
      return 1;
    });

    // Simulate expiry followed by another worker acquiring the same key.
    const firstRelease = await acquireRefreshLease('events');
    const firstToken = heldToken;
    heldToken = undefined;
    const currentRelease = await acquireRefreshLease('events');
    const currentToken = heldToken;
    expect(firstToken).toEqual(expect.any(String));
    expect(currentToken).toEqual(expect.any(String));
    expect(currentToken).not.toBe(firstToken);
    expect(redis.set.mock.calls).toEqual([
      [key, firstToken, { nx: true, px: 15_000 }],
      [key, currentToken, { nx: true, px: 15_000 }],
    ]);

    await firstRelease!();
    expect(heldToken).toBe(currentToken);
    await currentRelease!();
    expect(heldToken).toBeUndefined();
    const compareAndDelete = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
    expect(redis.eval.mock.calls).toEqual([
      [compareAndDelete, [key], [firstToken]],
      [compareAndDelete, [key], [currentToken]],
    ]);
  });

  it('keeps a release safe if Redis fails after acquisition', async () => {
    redis.set.mockResolvedValue('OK');
    redis.eval.mockRejectedValue(new Error('Redis unavailable'));

    const release = await acquireRefreshLease('events');
    expect(release).toBeTypeOf('function');
    await expect(release!()).resolves.toBeUndefined();
    expect(redis.eval).toHaveBeenCalledTimes(1);
  });

  it('offers no release callback when the lease is held', async () => {
    redis.set.mockResolvedValue(null);
    expect(await acquireRefreshLease('events')).toBeNull();
    expect(redis.set).toHaveBeenCalledWith(expect.stringContaining('lease:events'), expect.any(String), expect.objectContaining({ nx: true }));
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('returns a safe release callback without Redis', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', undefined);
    const release = await acquireRefreshLease('events');
    expect(release).toBeTypeOf('function');
    await expect(release!()).resolves.toBeUndefined();
    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.eval).not.toHaveBeenCalled();
  });

  describe('daily history', () => {
    const key = `macroflow:history:${v8.version}:XAUUSD`;
    const yesterday = { date: '2026-12-17', direction: 'neutral', biasScore: 0 };
    const today = { date: '2026-12-18', direction: 'weakly_bullish', biasScore: 25 };

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-18T17:30:00.000Z'));
    });

    afterEach(() => vi.useRealTimers());

    it('returns the updated history with one read when today changes', async () => {
      redis.get.mockResolvedValue([yesterday, { date: today.date, direction: 'neutral', biasScore: 0 }]);

      expect(await recordDailySnapshot('XAUUSD', 'weakly_bullish', 25, v8.version)).toEqual([yesterday, today]);
      expect(redis.get.mock.calls).toEqual([[key]]);
      expect(redis.set.mock.calls).toEqual([[key, [yesterday, today]]]);
    });

    it('uses just one Redis call when today is unchanged', async () => {
      redis.get.mockResolvedValue([yesterday, today]);

      expect(await recordDailySnapshot('XAUUSD', 'weakly_bullish', 25, v8.version)).toEqual([yesterday, today]);
      expect(redis.get.mock.calls).toEqual([[key]]);
      expect(redis.set).not.toHaveBeenCalled();
    });

    it('returns null without rewriting history if its read fails', async () => {
      redis.get.mockRejectedValue(new Error('Redis unavailable'));

      expect(await recordDailySnapshot('XAUUSD', 'weakly_bullish', 25, v8.version)).toBeNull();
      expect(redis.get.mock.calls).toEqual([[key]]);
      expect(redis.set).not.toHaveBeenCalled();
    });
  });
});
