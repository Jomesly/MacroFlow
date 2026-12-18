import { Redis } from '@upstash/redis';

let shared: { url: string; token: string; redis: Redis } | null = null;

/**
 * One Upstash client per process, rebuilt only if its credentials change (as they do between
 * tests). Null when Redis is not configured; callers then fall back to process memory.
 */
export function getRedis(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  if (!shared || shared.url !== url || shared.token !== token) shared = { url, token, redis: new Redis({ url, token }) };
  return shared.redis;
}
