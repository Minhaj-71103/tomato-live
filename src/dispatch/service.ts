import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Actor } from '../auth/tokens.js';
import { batched } from '../core/batch.js';
import { config } from '../core/config.js';
import { pool, tx } from '../core/db.js';
import { conflict, notFound, requireId } from '../core/errors.js';
import { distanceM } from '../core/geo.js';
import { channels, publish } from '../core/redis.js';
import { dropOf, type OrderRow, pickupOf } from '../orders/model.js';
import { findOrder } from '../orders/view.js';
import { logEvent } from '../orders/events.js';
import { type NearbyRider, nearbyRiders } from '../riders/locations.js';
import { sharesRoute } from './batching.js';
import { enqueueDispatch, enqueueOfferTimeout } from './queue.js';

/*
 * How double assignment is prevented, from the outside in:
 *  1. Every decision about an order starts by locking its row, so decisions happen one at a time.
 *  2. A rider's slot is reserved when the offer is made: UPDATE ... WHERE load < capacity.
 *     Two orders racing for the last slot cannot both get it.
 *  3. Unique indexes allow one live offer and one accepted offer per order, and a CHECK keeps
 *     load within capacity. If the code above were wrong, Postgres would still refuse.
 */

interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REJECTED' | 'WITHDRAWN';
  expired: boolean;
}

const lockOrder = async (c: PoolClient, id: string) =>
  (await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id])).rows[0];

// clock_timestamp() is the real time after any wait for a lock; now() would be frozen at the
// start of the transaction and could let a late accept through.
const OFFER_COLUMNS = 'id, order_id, rider_id, status, expires_at <= clock_timestamp() AS expired';

/** Ends a pending offer and gives the rider the reserved slot back. The caller holds the order lock. */
async function closeOffer(c: PoolClient, offer: OfferRow, status: 'EXPIRED' | 'REJECTED' | 'WITHDRAWN') {
  await c.query(`UPDATE offers SET status = $2, resolved_at = clock_timestamp() WHERE id = $1`, [offer.id, status]);
  await c.query('UPDATE riders SET load = load - 1 WHERE id = $1', [offer.rider_id]);
  await logEvent(c, offer.order_id, `OFFER_${status}`, null, { offer_id: offer.id, rider_id: offer.rider_id });
}

export async function withdrawLiveOffer(c: PoolClient, orderId: string): Promise<void> {
  const { rows } = await c.query<OfferRow>(`SELECT ${OFFER_COLUMNS} FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
  if (rows[0]) await closeOffer(c, rows[0], 'WITHDRAWN');
}

interface Candidate extends NearbyRider {
  batchedWith: string | null;
}

/** How much farther than the nearest free rider a batching rider may be. */
const BATCH_EXTRA_M = 500;

/**
 * Nearest first, with one exception: a rider about to collect an order that shares this one's
 * route goes to the front, so one trip serves both customers. That rider must be about as near as
 * the nearest free one; otherwise the saved trip would cost this customer a longer wait.
 */
async function rankCandidates(c: PoolClient, order: OrderRow, nearby: NearbyRider[]): Promise<Candidate[]> {
  if (!nearby.length) return [];
  const { rows: free } = await c.query<{ id: string }>(
    `SELECT id FROM riders WHERE id = ANY($1) AND load < capacity
       AND id NOT IN (SELECT rider_id FROM offers WHERE order_id = $2 AND round = $3)`,
    [nearby.map((r) => r.id), order.id, order.dispatch_round],
  );
  const freeIds = new Set(free.map((r) => r.id));
  const { rows: carrying } = await c.query<OrderRow>(
    `SELECT * FROM orders WHERE rider_id = ANY($1) AND status = 'READY'`,
    [[...freeIds]],
  );
  const partner = new Map<string, string>();
  for (const other of carrying) if (sharesRoute(order, other)) partner.set(other.rider_id!, other.id);

  const available = nearby.filter((r) => freeIds.has(r.id));
  const limit = (available[0]?.distanceM ?? 0) + BATCH_EXTRA_M;
  const ranked = available.map((r) => ({ ...r, batchedWith: r.distanceM <= limit ? (partner.get(r.id) ?? null) : null }));
  return [...ranked.filter((r) => r.batchedWith), ...ranked.filter((r) => !r.batchedWith)];
}

/** First half of a hand-over: close the unanswered offer and free that rider. */
async function closeExpiredOffer(orderId: string): Promise<void> {
  await tx(async (c) => {
    await lockOrder(c, orderId);
    const { rows } = await c.query<OfferRow>(`SELECT ${OFFER_COLUMNS} FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    if (rows[0]?.expired) await closeOffer(c, rows[0], 'EXPIRED');
  });
}

type OfferResult = 'offered' | 'nothing-due' | 'nobody-free' | 'slot-taken';

/** Second half: reserve the best free rider and store the offer. */
async function offerToNext(orderId: string, nearby: NearbyRider[]): Promise<OfferResult> {
  return tx(async (c) => {
    const order = await lockOrder(c, orderId);
    if (!order || order.status !== 'READY' || order.rider_id) return 'nothing-due';
    const { rowCount: alreadyOffered } = await c.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    if (alreadyOffered) return 'nothing-due';

    const [rider] = await rankCandidates(c, order, nearby);
    if (!rider) {
      // Nobody left to ask. Try again shortly, and let riders who passed earlier be asked again.
      await c.query(
        `UPDATE orders SET next_dispatch_at = clock_timestamp() + make_interval(secs => $2),
           dispatch_round = dispatch_round + (EXISTS (SELECT 1 FROM offers WHERE order_id = $1 AND round = dispatch_round))::int
         WHERE id = $1`,
        [orderId, config.dispatchRetrySeconds],
      );
      return 'nobody-free';
    }

    const reserved = await c.query('UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity', [rider.id]);
    if (!reserved.rowCount) return 'slot-taken';
    const id = randomUUID();
    await c.query(
      `INSERT INTO offers (id, order_id, rider_id, round, distance_m, batched_with, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + make_interval(secs => $7))`,
      [id, orderId, rider.id, order.dispatch_round, rider.distanceM, rider.batchedWith, config.offerTtlSeconds],
    );
    // Backstop for the timeout job: the sweeper picks the order up if that job is ever lost.
    await c.query(`UPDATE orders SET next_dispatch_at = clock_timestamp() + make_interval(secs => $2) WHERE id = $1`, [
      orderId, config.offerTtlSeconds + 2,
    ]);
    await logEvent(c, orderId, 'OFFERED', null, { offer_id: id, rider_id: rider.id, distance_m: rider.distanceM, batched_with: rider.batchedWith });
    return 'offered';
  });
}

/**
 * One dispatch step. Safe to run any number of times, in parallel, for the same order: it looks at
 * the current state under the order lock and does whatever is due, or nothing.
 *
 * No transaction here ever touches two riders. When many offers expire together, orders swap
 * riders with each other, and transactions holding one rider while waiting for another would
 * deadlock. If the process dies between two transactions, next_dispatch_at brings the order back.
 */
export async function dispatchStep(orderId: string): Promise<void> {
  const before = await findOrder(orderId);
  if (!before || before.status !== 'READY' || before.rider_id) return;
  const nearby = await nearbyRiders(pickupOf(before), config.dispatchRadiusM); // Redis call, so before taking locks

  await closeExpiredOffer(orderId);
  let result: OfferResult;
  do {
    result = await offerToNext(orderId, nearby);
  } while (result === 'slot-taken'); // another order got that slot first, so rank again without that rider

  if (result === 'offered') await enqueueOfferTimeout(orderId);
  if (result !== 'nothing-due') await publish(channels.order(orderId), { type: 'dispatch' });
}

/** Orders whose next step is overdue. The UPDATE claims them, so parallel sweepers do not repeat work. */
export async function claimDueOrders(): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `UPDATE orders SET next_dispatch_at = clock_timestamp() + interval '5 seconds'
     WHERE id IN (SELECT id FROM orders WHERE status = 'READY' AND rider_id IS NULL AND next_dispatch_at <= clock_timestamp()
                  ORDER BY ready_at LIMIT 200 FOR UPDATE SKIP LOCKED)
     RETURNING id`,
  );
  return rows.map((r) => r.id);
}

export async function hasWaitingOrders(): Promise<boolean> {
  const { rowCount } = await pool.query(`SELECT 1 FROM orders WHERE status = 'READY' AND rider_id IS NULL LIMIT 1`);
  return rowCount === 1;
}

/** Locks the order, then reads the rider's offer. Someone else's offer looks like one that does not exist. */
async function lockOffer(c: PoolClient, rider: Actor, rawOfferId: string) {
  const offerId = requireId(rawOfferId, 'Offer');
  const found = await c.query<{ order_id: string }>('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, rider.id]);
  if (!found.rows[0]) throw notFound('Offer');
  const order = (await lockOrder(c, found.rows[0].order_id))!;
  const { rows } = await c.query<OfferRow>(`SELECT ${OFFER_COLUMNS} FROM offers WHERE id = $1`, [offerId]);
  return { order, offer: rows[0]! };
}

const expiredError = () =>
  conflict('OFFER_EXPIRED', `This offer was not accepted within ${config.offerTtlSeconds} seconds, so it has moved on`);

export async function acceptOffer(rider: Actor, offerId: string): Promise<OrderRow> {
  const result = await tx(async (c) => {
    const { order, offer } = await lockOffer(c, rider, offerId);
    if (offer.status === 'ACCEPTED') return { order, fresh: false }; // the rider's app retried
    if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.expired)) throw expiredError();
    if (offer.status !== 'PENDING') throw conflict('OFFER_NOT_AVAILABLE', `This offer was ${offer.status.toLowerCase()}`);

    // The slot reserved with the offer now becomes the slot of the order, so load does not change.
    await c.query(`UPDATE offers SET status = 'ACCEPTED', resolved_at = clock_timestamp() WHERE id = $1`, [offer.id]);
    const { rows } = await c.query<OrderRow>(
      `UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp(), next_dispatch_at = NULL
       WHERE id = $1 AND rider_id IS NULL AND status = 'READY' RETURNING *`,
      [order.id, rider.id],
    );
    if (!rows[0]) throw conflict('OFFER_NOT_AVAILABLE', 'This order is no longer waiting for a rider');
    await logEvent(c, order.id, 'ASSIGNED', rider, { offer_id: offer.id });
    return { order: rows[0], fresh: true };
  });
  if (result.fresh) await publish(channels.order(result.order.id), { type: 'dispatch' });
  return result.order;
}

export async function rejectOffer(rider: Actor, offerId: string): Promise<void> {
  const orderId = await tx(async (c) => {
    const { offer } = await lockOffer(c, rider, offerId);
    if (offer.status === 'REJECTED') return null;
    if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.expired)) throw expiredError();
    if (offer.status !== 'PENDING') throw conflict('OFFER_NOT_AVAILABLE', `This offer was ${offer.status.toLowerCase()}`);
    await closeOffer(c, offer, 'REJECTED');
    await c.query(`UPDATE orders SET next_dispatch_at = clock_timestamp() + interval '2 seconds' WHERE id = $1`, [offer.order_id]);
    return offer.order_id;
  });
  if (orderId) await enqueueDispatch(orderId);
}

type OfferedOrder = OrderRow & { offered_to: string; offer_id: string; expires_at: Date; distance_m: number; batched_with: string | null };

/** Every rider's app polls this, so polls that arrive together share one query. */
const offersByRider = batched(async (riderIds) => {
  const { rows } = await pool.query<OfferedOrder>({
    name: 'live-offers',
    text: `SELECT o.*, f.rider_id AS offered_to, f.id AS offer_id, f.expires_at, f.distance_m, f.batched_with
           FROM offers f JOIN orders o ON o.id = f.order_id
           WHERE f.rider_id = ANY($1::uuid[]) AND f.status = 'PENDING' AND f.expires_at > now() ORDER BY f.created_at`,
    values: [riderIds],
  });
  return Map.groupBy(rows, (r) => r.offered_to);
});

export async function liveOffers(riderId: string) {
  return ((await offersByRider(riderId)) ?? []).map((r) => ({
    offer_id: r.offer_id,
    order_id: r.id,
    expires_at: r.expires_at,
    distance_m: r.distance_m,
    trip_m: Math.round(distanceM(pickupOf(r), dropOf(r))),
    pickup: pickupOf(r),
    drop: dropOf(r),
    total: r.total_paise / 100,
    batched_with: r.batched_with,
  }));
}
