import type { Redis } from 'ioredis';
import { redis } from '../core/redis.js';

export type Listener = (message: { type: string; status?: string }) => void;

/** One Redis subscription per process, shared by every open tracking stream on it. */
class Hub {
  private listeners = new Map<string, Set<Listener>>();
  private connection: Redis | undefined;

  private get subscriber(): Redis {
    if (!this.connection) {
      this.connection = redis.duplicate({ enableAutoPipelining: false, maxRetriesPerRequest: null });
      this.connection.on('error', (err: Error) => console.error('redis subscriber error', err.message));
      this.connection.on('message', (channel: string, raw: string) => {
        const message = JSON.parse(raw) as { type: string };
        for (const fn of this.listeners.get(channel) ?? []) fn(message);
      });
    }
    return this.connection;
  }

  async subscribe(channel: string, fn: Listener): Promise<() => void> {
    let set = this.listeners.get(channel);
    if (!set) this.listeners.set(channel, (set = new Set()));
    set.add(fn);
    if (set.size === 1) await this.subscriber.subscribe(channel);
    return () => {
      set.delete(fn);
      if (set.size === 0 && this.listeners.get(channel) === set) {
        this.listeners.delete(channel);
        this.subscriber.unsubscribe(channel).catch(() => {});
      }
    };
  }

  close() {
    this.connection?.disconnect();
  }
}

export const hub = new Hub();
