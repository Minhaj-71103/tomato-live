import { describe, expect, it } from 'vitest';
import { offsetPoint } from '../src/core/geo.js';
import { pool } from '../src/core/db.js';
import { startWorker } from '../src/dispatch/queue.js';
import { dispatchStep } from '../src/dispatch/service.js';
import {
  accept, actors, call, expectIntegrity, getOrder, offerFor, offersOf, ping, place, readyOrder, setStatus, sleep, somewhere, until, useServer, webhook, payment,
} from './helpers.js';

useServer();
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

describe('dispatch under concurrency', () => {
  it('fills riders exactly to capacity when far more orders than slots become ready at once', async () => {
    const a = await actors(somewhere(), { riders: 15, customers: 5, rider_capacity: 2 });
    const ids = await Promise.all(range(50).map((i) => readyOrder(a.customers[i % 5]!, a.restaurants[0]!)));

    const taken = new Map<string, string[]>();
    await until('all 30 slots to be taken', async () => {
      await Promise.all(
        a.riders.map(async (r) => {
          for (const o of await offersOf(r)) {
            if ((await accept(r, o.offer_id)).status === 200) taken.set(r.id, [...(taken.get(r.id) ?? []), o.order_id]);
          }
        }),
      );
      return [...taken.values()].flat().length >= 30;
    });
    await sleep(1500); // give the worker every chance to overfill
    const orders = [...taken.values()].flat();
    expect(orders).toHaveLength(30);
    expect(new Set(orders).size).toBe(30);
    for (const mine of taken.values()) expect(mine).toHaveLength(2);
    expect((await Promise.all(a.riders.map(offersOf))).flat()).toHaveLength(0);
    const states = await Promise.all(ids.map((id) => getOrder(id, a.restaurants[0]!)));
    expect(states.filter((o) => o.rider_id)).toHaveLength(30);
    await expectIntegrity();
  });

  it('makes one offer when many workers dispatch the same order together', async () => {
    const a = await actors(somewhere(), { riders: 10 });
    const id = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    await Promise.all(range(40).map(() => dispatchStep(id)));
    expect((await Promise.all(a.riders.map(offersOf))).flat()).toHaveLength(1);
    await expectIntegrity();
  });

  it('assigns once when the same offer is accepted 20 times in parallel', async () => {
    const a = await actors(somewhere(), { riders: 1 });
    const [rider] = a.riders;
    const id = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const offer = await offerFor(rider!, id);
    const results = await Promise.all(range(20).map(() => accept(rider!, offer.offer_id)));
    expect(new Set(results.map((r) => r.status))).toEqual(new Set([200]));
    const { history } = await getOrder(id, rider!);
    expect(history.filter((h: any) => h.type === 'ASSIGNED')).toHaveLength(1);
    expect((await call('GET', `/api/riders/${rider!.id}`, rider)).body.load).toBe(1);
  });

  it('gives the slot back when a cancellation races with an accept', async () => {
    const a = await actors(somewhere(), { riders: 12, rider_capacity: 1 });
    const ids = await Promise.all(range(12).map(() => readyOrder(a.customers[0]!, a.restaurants[0]!)));
    const offers = await until('all offers', async () => {
      const found = (await Promise.all(a.riders.map(async (r) => (await offersOf(r)).map((o) => ({ r, o }))))).flat();
      return found.length === 12 && found;
    });
    const results = await Promise.all(offers.flatMap(({ r, o }) => [accept(r, o.offer_id), setStatus(o.order_id, a.restaurants[0]!, 'CANCELLED')]));
    expect(results.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    for (const id of ids) expect((await getOrder(id, a.restaurants[0]!)).status).toBe('CANCELLED');
    for (const r of a.riders) expect((await call('GET', `/api/riders/${r.id}`, r)).body.load).toBe(0);
    await expectIntegrity();
  });

  it('rejects an accept after the timeout, moves on, and never lets the first rider back in', async () => {
    const near = somewhere();
    const a = await actors(near, { riders: 2 });
    const [first, second] = a.riders;
    await ping(first!, offsetPoint(near, 50, 0));
    await ping(second!, offsetPoint(near, 900, 0));
    const id = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const old = await offerFor(first!, id);
    const next = await offerFor(second!, id);

    const late = await accept(first!, old.offer_id);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');
    expect((await accept(second!, next.offer_id)).status).toBe(200);
    expect((await getOrder(id, second!)).rider_id).toBe(second!.id);
    await expectIntegrity();
  });

  it('stays consistent when accepts land right on the deadline', async () => {
    const a = await actors(somewhere(), { riders: 10, rider_capacity: 1 });
    await Promise.all(range(10).map(() => readyOrder(a.customers[0]!, a.restaurants[0]!)));
    const offers = await until('all offers', async () => {
      const { rows } = await pool.query(`SELECT id, rider_id, expires_at FROM offers WHERE rider_id = ANY($1) AND status = 'PENDING'`, [a.riders.map((r) => r.id)]);
      return rows.length === 10 && rows;
    });
    const results = await Promise.all(
      offers.map(async (o, i) => {
        await sleep(o.expires_at.getTime() - Date.now() + (i - 5) * 12); // from 60 ms early to 48 ms late
        return accept(a.riders.find((r) => r.id === o.rider_id)!, o.id);
      }),
    );
    expect(results.every((r) => r.status === 200 || r.body.error.code === 'OFFER_EXPIRED')).toBe(true);
    await expectIntegrity();
  });

  it('hands over many orders at once without deadlocks when every offer expires together', async () => {
    const deadlocks = async () => {
      await sleep(1200); // Postgres publishes its statistics about once a second
      return Number((await pool.query('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()')).rows[0].deadlocks);
    };
    const before = await deadlocks();
    const a = await actors(somewhere(), { riders: 20, rider_capacity: 2 });
    const ids = await Promise.all(range(40).map(() => readyOrder(a.customers[0]!, a.restaurants[0]!)));
    await until('two rounds of expiry', async () => {
      const { rows } = await pool.query(`SELECT count(*)::int AS n FROM offers WHERE order_id = ANY($1) AND status = 'EXPIRED'`, [ids]);
      return rows[0].n >= 80;
    }, 15_000);
    expect(await deadlocks()).toBe(before);
    await expectIntegrity();
  });

  it('recovers an order whose queue job was lost', async () => {
    const a = await actors(somewhere(), { riders: 1 });
    const { body } = await place(a.customers[0]!, a.restaurants[0]!);
    // READY written straight to the database: the same state a crash between commit and enqueue leaves.
    await pool.query(`UPDATE orders SET status = 'READY', payment_status = 'PAID', ready_at = now(), next_dispatch_at = now() WHERE id = $1`, [body.id]);
    const worker = startWorker(); // a restarted process begins with a sweep
    await offerFor(a.riders[0]!, body.id);
    await worker.stop();
  });
});

describe('the sweeper sleeps only when there is nothing to do', () => {
  it('wakes for an abandoned order when a rider appears, and expires on time after a quiet spell', async () => {
    await pool.query(`UPDATE orders SET status = 'CANCELLED', next_dispatch_at = NULL WHERE status = 'READY' AND rider_id IS NULL`);
    const near = somewhere();
    const a = await actors(near, { riders: 2 });
    await sleep(9000); // every rider silent for longer than the 6 s offline window plus a sweep
    const id = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    await sleep(2000);

    await ping(a.riders[0]!, near);
    const old = await offerFor(a.riders[0]!, id, 5000);
    await ping(a.riders[1]!, near);
    await offerFor(a.riders[1]!, id, 6000);
    expect((await accept(a.riders[0]!, old.offer_id)).body.error.code).toBe('OFFER_EXPIRED');
  });
});

describe('races outside dispatch', () => {
  it('creates one order from 20 identical parallel requests', async () => {
    const a = await actors(somewhere(), {});
    const results = await Promise.all(range(20).map(() => place(a.customers[0]!, a.restaurants[0]!, {}, 'same-key')));
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(19);
  });

  it('counts one payment from 20 copies of the same webhook', async () => {
    const a = await actors(somewhere(), {});
    const { body } = await place(a.customers[0]!, a.restaurants[0]!);
    const event = payment(body.id);
    const results = await Promise.all(range(20).map(() => webhook(event)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => !r.body.duplicate)).toHaveLength(1);
  });

  it('lets one of two parallel identical status changes win', async () => {
    const a = await actors(somewhere(), {});
    const { body } = await place(a.customers[0]!, a.restaurants[0]!);
    await webhook(payment(body.id));
    const results = await Promise.all(range(10).map(() => setStatus(body.id, a.restaurants[0]!, 'ACCEPTED')));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(9);
  });
});
