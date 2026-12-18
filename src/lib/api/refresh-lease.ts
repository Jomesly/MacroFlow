import { getRedis } from '../redis-client';

const PREFIX = 'macroflow:cache:v2:';

/**
 * A short shared lease limits refresh fan-out across server instances. Null means another
 * instance is refreshing; without Redis (or when Redis fails) every caller may refresh.
 */
export async function acquireRefreshLease(key: string): Promise<null | (() => Promise<void>)> {
  const redis = getRedis();
  if (!redis) return async () => {};
  const token = crypto.randomUUID();
  const lockKey = `${PREFIX}lease:${key}`;
  try {
    const acquired = await redis.set(lockKey, token, { nx: true, px: 15_000 });
    if (!acquired) return null;
    return async () => {
      try {
        await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", [lockKey], [token]);
      } catch { /* The lease expires independently if release fails. */ }
    };
  } catch {
    // Redis failure must not make otherwise reachable providers unavailable.
    return async () => {};
  }
}
