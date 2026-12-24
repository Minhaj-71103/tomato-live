import { distanceM, type Point, travelSeconds } from '../core/geo.js';
import { dropOf, type OrderRow, pickupOf } from './model.js';

const PICKUP_STOP_S = 60; // park, collect the bag
const DROP_STOP_S = 45; // find the door
const RIDER_ARRIVAL_S = 300; // typical wait for a rider who is not assigned yet
const MIN_PREP_LEFT_S = 60;

export interface Stop extends Point {
  type: 'pickup' | 'drop';
  order_id: string;
  /** Seconds from now until this stop is completed. */
  eta_seconds: number;
}

/**
 * Orders a rider's stops by always going to the nearest one that is possible next
 * (a drop only after its own pickup). For the one or two orders a rider usually carries,
 * this gives the sensible route, and every ETA includes the stops before it.
 */
export function planRoute(from: Point, orders: OrderRow[]): Stop[] {
  const open: { type: Stop['type']; at: Point; order: OrderRow }[] = orders.map((order) =>
    order.status === 'PICKED_UP' ? { type: 'drop', at: dropOf(order), order } : { type: 'pickup', at: pickupOf(order), order },
  );
  const stops: Stop[] = [];
  let here = from;
  let elapsed = 0;
  while (open.length) {
    open.sort((a, b) => distanceM(here, a.at) - distanceM(here, b.at));
    const next = open.shift()!;
    elapsed += travelSeconds(here, next.at) + (next.type === 'pickup' ? PICKUP_STOP_S : DROP_STOP_S);
    stops.push({ type: next.type, order_id: next.order.id, ...next.at, eta_seconds: Math.round(elapsed) });
    here = next.at;
    if (next.type === 'pickup') open.push({ type: 'drop', at: dropOf(next.order), order: next.order });
  }
  return stops;
}

const secondsSince = (d: Date | null, now: number) => (d ? (now - d.getTime()) / 1000 : 0);

/**
 * Seconds until delivery: 0 once delivered, null once cancelled.
 * riderOrders are all active orders of the assigned rider, including this one.
 */
export function etaSeconds(o: OrderRow, rider: Point | null, riderOrders: OrderRow[], now = Date.now()): number | null {
  if (o.status === 'DELIVERED') return 0;
  if (o.status === 'CANCELLED') return null;

  if (rider && o.rider_id) {
    const drop = planRoute(rider, riderOrders).find((s) => s.type === 'drop' && s.order_id === o.id);
    if (drop) return drop.eta_seconds;
  }

  const trip = travelSeconds(pickupOf(o), dropOf(o)) + DROP_STOP_S;
  if (o.status === 'PICKED_UP') return Math.round(Math.max(60, trip - secondsSince(o.picked_up_at, now)));
  const toPickup = RIDER_ARRIVAL_S + PICKUP_STOP_S;
  if (o.status === 'READY') return Math.round(toPickup + trip);
  const prepLeft = Math.max(MIN_PREP_LEFT_S, o.prep_seconds - secondsSince(o.accepted_at, now));
  return Math.round(prepLeft + toPickup + trip);
}

/** What we promise the customer at checkout: the first estimate plus slack. */
const PROMISE_SLACK_S = 600;
export const promiseSeconds = (pickup: Point, drop: Point, prepSeconds: number) =>
  Math.round(prepSeconds + RIDER_ARRIVAL_S + PICKUP_STOP_S + travelSeconds(pickup, drop) + DROP_STOP_S + PROMISE_SLACK_S);
