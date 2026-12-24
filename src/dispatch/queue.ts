import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { config } from '../core/config.js';
import { queueConnection } from '../core/redis.js';
import { sweepOffline } from '../riders/locations.js';
import { claimDueOrders, dispatchStep, hasWaitingOrders } from './service.js';
import { Watch } from './watch.js';

/*
 * The queue only says "look at this order now". What to do is decided from the database, so a lost,
 * late or repeated job is harmless: the sweeper finds anything overdue within a second or two.
 *
 * The sweeper reads the database only while there is something it could do (see watch.ts), so a
 * quiet service lets a serverless Postgres go to sleep.
 */
const watch = new Watch(config.role === 'all');

const NAME = 'dispatch';
const KEEP = { removeOnComplete: true, removeOnFail: 1000 } as const;

const connection = queueConnection();
export const dispatchQueue = new Queue<{ orderId: string }>(NAME, { connection });
dispatchQueue.on('error', (err) => console.error('dispatch queue error', err.message));

async function add(orderId: string, delay = 0): Promise<void> {
  watch.orderWaiting();
  try {
    await dispatchQueue.add('step', { orderId }, { ...KEEP, delay });
  } catch (err) {
    // The change that asked for this is already committed; next_dispatch_at brings the order back.
    console.error('enqueue failed, sweeper will recover', orderId, (err as Error).message);
  }
}

export const enqueueDispatch = (orderId: string) => add(orderId);
export const enqueueOfferTimeout = (orderId: string) => add(orderId, config.offerTtlSeconds * 1000 + 50);

/** Runs fn again and again with a pause in between, never overlapping itself. */
function every(ms: number, name: string, fn: () => Promise<unknown>): () => Promise<void> {
  let stopped = false;
  let wake = () => {};
  const loop = (async () => {
    while (!stopped) {
      await fn().catch((err: Error) => console.error(`${name} failed`, err.message));
      if (!stopped) await new Promise<void>((resolve) => ((wake = resolve), setTimeout(resolve, ms)));
    }
  })();
  return () => ((stopped = true), wake(), loop);
}

export function startWorker(): { stop: () => Promise<void> } {
  const workerConnection: Redis = queueConnection();
  const worker = new Worker<{ orderId: string }>(NAME, (job) => dispatchStep(job.data.orderId), {
    connection: workerConnection,
    concurrency: config.dispatchConcurrency,
  });
  worker.on('error', (err) => console.error('dispatch worker error', err.message));
  worker.on('failed', (job, err) => console.error('dispatch step failed', job?.data.orderId, err.message));

  watch.orderWaiting(); // begin with a sweep: the last process may have died with work in hand
  const stopSweeper = every(1000, 'dispatch sweep', async () => {
    if (!watch.awake) return;
    for (const id of await claimDueOrders()) await enqueueDispatch(id);
    await watch.checkOrders(hasWaitingOrders);
  });
  const stopOffline = every(2000, 'offline sweep', async () => {
    watch.ridersOnline = (await sweepOffline()).online > 0;
  });

  return {
    async stop() {
      await Promise.all([stopSweeper(), stopOffline(), worker.close()]);
      workerConnection.disconnect();
    },
  };
}

export async function closeQueue(): Promise<void> {
  await dispatchQueue.close();
  connection.disconnect();
}
