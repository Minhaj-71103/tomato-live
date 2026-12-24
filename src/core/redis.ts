import { Redis } from 'ioredis';
import { config } from './config.js';

/** Commands issued in the same tick share one round trip, which is what keeps pings cheap. */
export const redis = new Redis(config.redisUrl, { enableAutoPipelining: true, maxRetriesPerRequest: 3 });
redis.on('error', (err: Error) => console.error('redis error', err.message));

/** BullMQ blocks on its connections, so each queue or worker gets its own. */
export function queueConnection(): Redis {
  const c = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  c.on('error', (err: Error) => console.error('redis queue error', err.message));
  return c;
}

export const channels = {
  order: (id: string) => `order:${id}`,
  rider: (id: string) => `rider:${id}`,
};

/** Best effort: the database is the truth, and trackers re-read it every few seconds anyway. */
export async function publish(channel: string, message: object): Promise<void> {
  try {
    await redis.publish(channel, JSON.stringify(message));
  } catch (err) {
    console.error('publish failed', channel, (err as Error).message);
  }
}
