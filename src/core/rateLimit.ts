import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { ApiError } from './errors.js';
import { redis } from './redis.js';

const WINDOW_SECONDS = 60;

/** Count and expiry are set in one step, so a crash between them cannot leave a counter that never resets. */
const SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return {n, redis.call('TTL', KEYS[1])}`;

/** Fixed window in Redis, so the limit holds across every API instance. */
export async function consume(who: string, bucket: string, limit: number, reply: FastifyReply) {
  if (!config.rateLimitEnabled) return;
  let count: number, ttl: number;
  try {
    [count, ttl] = (await redis.eval(SCRIPT, 1, `rl:${bucket}:${who}`, WINDOW_SECONDS)) as [number, number];
  } catch {
    return; // Fail open: a Redis blip should not take ordering down with it.
  }
  reply.header('RateLimit-Limit', limit).header('RateLimit-Remaining', Math.max(0, limit - count));
  if (count > limit) {
    reply.header('Retry-After', ttl);
    throw new ApiError(429, 'RATE_LIMITED', `Too many requests, try again in ${ttl} seconds`, { limit, window_seconds: WINDOW_SECONDS });
  }
}

export const limitByIp = (bucket: string, limit: number) => (req: FastifyRequest, reply: FastifyReply) =>
  consume(req.ip, bucket, limit, reply);

/** Place after an auth hook. */
export const limitByActor =
  (bucket = 'general', limit = 1200) =>
  (req: FastifyRequest, reply: FastifyReply) =>
    consume(req.actor!.id, bucket, limit, reply);
