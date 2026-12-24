import { createHmac, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect } from 'vitest';
import { buildApp } from '../src/app.js';
import { seedAccounts } from '../src/auth/seed.js';
import { config } from '../src/core/config.js';
import { migrate, pool } from '../src/core/db.js';
import type { Point } from '../src/core/geo.js';
import { redis } from '../src/core/redis.js';
import { closeQueue, startWorker } from '../src/dispatch/queue.js';
import { INTEGRITY_SQL } from '../src/ops/routes.js';
import { hub } from '../src/tracking/hub.js';

export let base = '';

export interface Actor {
  id: string;
  token: string;
}

/** Runs the real server, and the real dispatch worker unless a test wants to drive dispatch by hand. */
export function useServer({ worker = true } = {}) {
  let stop: () => Promise<void>;
  beforeAll(async () => {
    await migrate();
    await seedAccounts();
    const app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const w = worker ? startWorker() : null;
    stop = async () => {
      await app.close();
      await w?.stop();
      await closeQueue();
      hub.close();
      redis.disconnect();
      await pool.end();
    };
  });
  afterAll(() => stop());
}

export async function call(method: string, path: string, who?: Actor | null, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(who ? { authorization: `Bearer ${who.token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
}

/** Each test gets its own corner of the map, so riders of one test never see orders of another. */
export const somewhere = (): Point => ({ lat: Math.random() * 120 - 60, lng: Math.random() * 340 - 170 });

export async function actors(near: Point, n: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number }) {
  const res = await call('POST', '/api/eval/actors', null, { restaurants: 1, customers: 1, ...n, near });
  expect(res.status).toBe(201);
  return res.body as { riders: (Actor & { capacity: number })[]; restaurants: Actor[]; customers: Actor[] };
}

export const place = (customer: Actor, restaurant: Actor, extra: object = {}, key: string = randomUUID()) =>
  call('POST', '/api/orders', customer, { restaurant_id: restaurant.id, items: [{ name: 'Pizza', price: 250, quantity: 2 }], ...extra }, { 'idempotency-key': key });

export const setStatus = (id: string, who: Actor, status: string) => call('POST', `/api/orders/${id}/status`, who, { status });

export function signed(body: string, { t = Math.floor(Date.now() / 1000), secret = config.webhookSecret } = {}) {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

export async function webhook(event: object, signature?: string) {
  const body = JSON.stringify(event);
  const res = await fetch(`${base}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': signature ?? signed(body) },
    body,
  });
  return { status: res.status, body: (await res.json()) as any };
}

export const payment = (orderId: string, amount = 500, id: string = randomUUID()) => ({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });

/** Places an order and takes it to READY, which starts dispatch. */
export async function readyOrder(customer: Actor, restaurant: Actor, extra: object = {}): Promise<string> {
  const { body } = await place(customer, restaurant, extra);
  expect((await webhook(payment(body.id, body.total))).status).toBe(200);
  expect((await setStatus(body.id, restaurant, 'ACCEPTED')).status).toBe(200);
  expect((await setStatus(body.id, restaurant, 'READY')).status).toBe(200);
  return body.id;
}

export const offersOf = async (r: Actor) =>
  (await call('GET', `/api/riders/${r.id}/offers`, r)).body.offers as { offer_id: string; order_id: string; batched_with: string | null }[];
export const accept = (r: Actor, offerId: string) => call('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, r);
export const ping = (r: Actor, p: Point) => call('POST', `/api/riders/${r.id}/location`, r, p);
export const getOrder = async (id: string, who: Actor) => (await call('GET', `/api/orders/${id}`, who)).body;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until<T>(what: string, fn: () => Promise<T | undefined | null | false>, ms = 8000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error(`Timed out waiting for ${what}`);
}
export const offerFor = (r: Actor, orderId: string, ms?: number) =>
  until('an offer', async () => (await offersOf(r)).find((o) => o.order_id === orderId), ms);

export async function admin(): Promise<Actor> {
  return (await call('POST', '/api/auth/login', null, { email: 'admin@test.local', password: 'admin-password' })).body;
}

/** The rules of the brief, recounted from raw offers and orders after a race. */
export async function expectIntegrity() {
  const { rows } = await pool.query(INTEGRITY_SQL);
  expect(rows[0]).toMatchObject({ orders_with_two_riders: 0, riders_over_capacity: 0, load_counters_wrong: 0, riders_without_accepted_offer: 0 });
}
