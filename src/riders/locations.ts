import { config } from '../core/config.js';
import type { Point } from '../core/geo.js';
import { channels, publish, redis } from '../core/redis.js';

/**
 * Live rider positions, held only in Redis:
 *   riders:geo   GEO set of online riders, answers "who is near this restaurant"
 *   riders:seen  sorted set of last ping times, answers "who went silent"
 *   riders:loc   hash of the exact last position, kept after going offline
 *
 * Each ping overwrites the previous one, so memory grows with riders, not with pings,
 * and Postgres sees no ping traffic at all.
 */
const GEO = 'riders:geo';
const SEEN = 'riders:seen';
const LOC = 'riders:loc';

export interface RiderLocation extends Point {
  updatedAt: Date;
  online: boolean;
}

export async function recordPing(riderId: string, p: Point, at = Date.now()): Promise<void> {
  await redis
    .multi()
    .geoadd(GEO, p.lng, p.lat, riderId)
    .zadd(SEEN, at, riderId)
    .hset(LOC, riderId, `${p.lat},${p.lng},${at}`)
    .publish(channels.rider(riderId), '{"type":"location"}')
    .exec();
}

const staleBefore = () => Date.now() - config.riderOfflineSeconds * 1000;

export async function getLocation(riderId: string): Promise<RiderLocation | null> {
  const raw = await redis.hget(LOC, riderId);
  if (!raw) return null;
  const [lat, lng, at] = raw.split(',').map(Number) as [number, number, number];
  return { lat, lng, updatedAt: new Date(at), online: at > staleBefore() };
}

export interface NearbyRider {
  id: string;
  distanceM: number;
}

/** Online riders within the radius, nearest first. */
export async function nearbyRiders(p: Point, radiusM: number): Promise<NearbyRider[]> {
  const hits = (await redis.geosearch(
    GEO, 'FROMLONLAT', p.lng, p.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', 1000, 'WITHDIST',
  )) as [string, string][];
  if (!hits.length) return [];
  // The sweeper removes silent riders every few seconds. Checking the ping time here too
  // means a rider is never offered work after the offline deadline, however late the sweep is.
  const seen = await redis.zmscore(SEEN, ...hits.map(([id]) => id));
  const cutoff = staleBefore();
  return hits
    .filter((_, i) => seen[i] != null && Number(seen[i]) > cutoff)
    .map(([id, d]) => ({ id, distanceM: Math.round(Number(d)) }));
}

/** Re-checks the score inside Redis, so a ping that lands mid-sweep keeps the rider online. */
const SWEEP = `
local gone = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 500)
if #gone > 0 then
  redis.call('ZREM', KEYS[1], unpack(gone))
  redis.call('ZREM', KEYS[2], unpack(gone))
end
return {gone, redis.call('ZCARD', KEYS[1])}`;

export async function sweepOffline(): Promise<{ gone: string[]; online: number }> {
  const [gone, online] = (await redis.eval(SWEEP, 2, SEEN, GEO, staleBefore())) as [string[], number];
  await Promise.all(gone.map((id) => publish(channels.rider(id), { type: 'offline' })));
  return { gone, online };
}
