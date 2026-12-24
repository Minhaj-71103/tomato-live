import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { ApiError } from './errors.js';

/**
 * Fixed one-minute windows, counted in this process. A shared counter in Redis would cost a round
 * trip on every request, pings included; the price of this choice is that each API instance
 * counts separately, so with N instances the effective limit is up to N times higher.
 */
const WINDOW_MS = 60_000;
let windowEnds = 0;
let counts = new Map<string, number>();

export function consume(who: string, bucket: string, limit: number, reply: FastifyReply): void {
  if (!config.rateLimitEnabled) return;
  const now = Date.now();
  if (now >= windowEnds) {
    windowEnds = now + WINDOW_MS;
    counts = new Map(); // forgets everyone at once, so memory cannot grow without bound
  }
  const key = `${bucket}:${who}`;
  const count = (counts.get(key) ?? 0) + 1;
  counts.set(key, count);
  reply.header('RateLimit-Limit', limit).header('RateLimit-Remaining', Math.max(0, limit - count));
  if (count > limit) {
    const wait = Math.ceil((windowEnds - now) / 1000);
    reply.header('Retry-After', wait);
    throw new ApiError(429, 'RATE_LIMITED', `Too many requests, try again in ${wait} seconds`, { limit, window_seconds: 60 });
  }
}

export const limitByIp = (bucket: string, limit: number) => async (req: FastifyRequest, reply: FastifyReply) =>
  consume(req.ip, bucket, limit, reply);

/** Place after an auth hook. */
export const limitByActor =
  (bucket = 'general', limit = 1200) =>
  async (req: FastifyRequest, reply: FastifyReply) =>
    consume(req.actor!.id, bucket, limit, reply);
