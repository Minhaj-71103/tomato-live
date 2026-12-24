import { createHash, randomUUID } from 'node:crypto';
import type { Actor } from '../auth/tokens.js';
import { config } from '../core/config.js';
import { pool, tx } from '../core/db.js';
import { ApiError, badRequest, conflict, forbidden, notFound, requireId } from '../core/errors.js';
import type { Point } from '../core/geo.js';
import { channels, publish } from '../core/redis.js';
import { withdrawLiveOffer } from '../dispatch/service.js';
import { enqueueDispatch } from '../dispatch/queue.js';
import { promiseSeconds } from './eta.js';
import { logEvent } from './events.js';
import { allowedRoles, nextStatuses, type OrderItem, type OrderRow, type Status } from './model.js';
import { findOrder } from './view.js';

export function isParty(o: OrderRow, a: Actor): boolean {
  return a.role === 'admin' || a.id === o.customer_id || a.id === o.restaurant_id || a.id === o.rider_id;
}

/** Outsiders get the same 404 as for an id that does not exist, so ids do not leak. */
export async function getOrderFor(id: string, actor: Actor): Promise<OrderRow> {
  const order = await findOrder(requireId(id, 'Order'));
  if (!order || !isParty(order, actor)) throw notFound('Order');
  return order;
}

// ---------------------------------------------------------------- create

export interface NewOrder {
  restaurant_id: string;
  items: { name?: string; menu_item_id?: string; price?: number; quantity?: number }[];
  drop?: Point;
}

/** Key order in the JSON must not matter when comparing a retry with the original. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    entries.sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
const hashOf = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');

async function priceItems(restaurantId: string, items: NewOrder['items']) {
  const { rows } = await pool.query<{ id: string; name: string; price_paise: number }>(
    'SELECT id, name, price_paise FROM menu_items WHERE restaurant_id = $1',
    [restaurantId],
  );
  const byId = new Map(rows.map((m) => [m.id, m]));
  const byName = new Map(rows.map((m) => [m.name.toLowerCase(), m]));
  let totalPaise = 0;
  const priced: OrderItem[] = items.map((item, i) => {
    const quantity = item.quantity ?? 1;
    const menu = (item.menu_item_id && byId.get(item.menu_item_id)) || (item.name && byName.get(item.name.toLowerCase()));
    let paise: number;
    if (menu) {
      paise = menu.price_paise;
    } else if (config.evalMode) {
      // Restaurants made by the eval hook have no menu the caller could know about.
      paise = Math.round((item.price ?? 100) * 100);
    } else {
      throw new ApiError(422, 'UNKNOWN_MENU_ITEM', `items[${i}] is not on this restaurant's menu`);
    }
    totalPaise += paise * quantity;
    return { name: menu ? menu.name : (item.name ?? item.menu_item_id ?? 'Item'), quantity, price: paise / 100 };
  });
  if (totalPaise > 100_000_000) throw badRequest('Order total is too large');
  return { priced, totalPaise };
}

/**
 * Idempotent by the UNIQUE (customer_id, idempotency_key) constraint, not by a lookup first:
 * two identical requests in the same millisecond still produce exactly one row.
 */
export async function createOrder(customer: Actor, key: string, input: NewOrder): Promise<{ order: OrderRow; replay: boolean }> {
  const requestHash = hashOf(input);

  const existing = await pool.query<OrderRow>('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customer.id, key]);
  if (existing.rows[0]) return replayOf(existing.rows[0], requestHash);

  const restaurantId = requireId(input.restaurant_id, 'Restaurant');
  const { rows: rs } = await pool.query<{ lat: number; lng: number; prep_seconds: number }>(
    'SELECT lat, lng, prep_seconds FROM restaurants WHERE id = $1',
    [restaurantId],
  );
  const restaurant = rs[0];
  if (!restaurant) throw notFound('Restaurant');

  const { rows: us } = await pool.query<{ lat: number | null; lng: number | null }>('SELECT lat, lng FROM users WHERE id = $1', [customer.id]);
  if (!us[0]) throw new ApiError(401, 'UNAUTHENTICATED', 'This account no longer exists');
  const saved = us[0].lat !== null && us[0].lng !== null ? { lat: us[0].lat, lng: us[0].lng } : undefined;
  const drop = input.drop ?? saved;
  if (!drop) throw badRequest('drop is required because this account has no saved location');

  const { priced, totalPaise } = await priceItems(restaurantId, input.items);

  const created = await tx(async (c) => {
    const { rows } = await c.query<OrderRow>(
      `INSERT INTO orders (id, customer_id, restaurant_id, items, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng,
                           prep_seconds, idempotency_key, request_hash, promised_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now() + make_interval(secs => $13))
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [
        randomUUID(), customer.id, restaurantId, JSON.stringify(priced), totalPaise,
        restaurant.lat, restaurant.lng, drop.lat, drop.lng, restaurant.prep_seconds, key, requestHash,
        promiseSeconds(restaurant, drop, restaurant.prep_seconds),
      ],
    );
    if (rows[0]) await logEvent(c, rows[0].id, 'PLACED', customer);
    return rows[0];
  });
  if (created) return { order: created, replay: false };

  // Lost the race to an identical request: hand back the winner's order.
  const { rows } = await pool.query<OrderRow>('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customer.id, key]);
  return replayOf(rows[0]!, requestHash);
}

function replayOf(order: OrderRow, requestHash: string) {
  if (order.request_hash !== requestHash) {
    throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
  }
  return { order, replay: true };
}

// ---------------------------------------------------------------- status

const TIMESTAMP: Partial<Record<Status, string>> = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

/** The row lock makes parallel requests take turns, so each one sees the status the last one left. */
export async function changeStatus(id: string, to: Status, actor: Actor, reason?: string): Promise<OrderRow> {
  const orderId = requireId(id, 'Order');
  const order = await tx(async (c) => {
    const { rows } = await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const o = rows[0];
    if (!o || !isParty(o, actor)) throw notFound('Order');

    const roles = allowedRoles(o.status, to);
    if (!roles) {
      const allowed = nextStatuses(o.status);
      throw conflict('ILLEGAL_TRANSITION', `An order cannot go from ${o.status} to ${to}`, { from: o.status, to, allowed });
    }
    if (!roles.includes(actor.role)) throw forbidden(`${to} can only be set by: ${roles.join(', ')}`);
    if (to === 'ACCEPTED' && o.payment_status !== 'PAID') {
      throw conflict('PAYMENT_REQUIRED', 'The order can be accepted only after its payment succeeds', { payment_status: o.payment_status });
    }
    if (to === 'PICKED_UP' && !o.rider_id) {
      throw conflict('RIDER_NOT_ASSIGNED', 'No rider has accepted this order yet');
    }

    if (to === 'CANCELLED') await withdrawLiveOffer(c, orderId);
    if (o.rider_id && (to === 'DELIVERED' || to === 'CANCELLED')) {
      await c.query('UPDATE riders SET load = load - 1 WHERE id = $1', [o.rider_id]);
    }

    const { rows: updated } = await c.query<OrderRow>(
      `UPDATE orders SET status = $2, ${TIMESTAMP[to]} = clock_timestamp(),
         cancel_reason = $3,
         payment_status = CASE WHEN $2 = 'CANCELLED' AND payment_status = 'PAID' THEN 'REFUND_PENDING' ELSE payment_status END,
         -- Dispatch is queued right after commit. If the process dies in between, the sweeper sees this time pass and does it.
         next_dispatch_at = CASE WHEN $2 = 'READY' THEN clock_timestamp() + interval '2 seconds' END
       WHERE id = $1 RETURNING *`,
      [orderId, to, to === 'CANCELLED' ? (reason ?? `Cancelled by ${actor.role}`) : null],
    );
    await logEvent(c, orderId, to, actor, reason ? { reason } : {});
    return updated[0]!;
  });

  if (to === 'READY') await enqueueDispatch(orderId);
  await publish(channels.order(orderId), { type: 'status', status: to });
  return order;
}
