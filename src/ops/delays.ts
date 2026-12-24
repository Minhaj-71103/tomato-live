import { type Db, pool } from '../core/db.js';
import type { OrderRow } from '../orders/model.js';
import { travelSeconds } from '../core/geo.js';
import { dropOf, pickupOf } from '../orders/model.js';
import { type LiveState, liveState } from '../orders/view.js';

export const DELAY_REASONS = [
  'ON_TIME', 'PAYMENT_PENDING', 'RESTAURANT_NOT_ACCEPTED', 'KITCHEN_SLOW', 'NO_RIDER_AVAILABLE',
  'RIDERS_NOT_RESPONDING', 'RIDER_SLOW_TO_PICKUP', 'RIDER_OFFLINE', 'SLOW_TRANSIT', 'CANCELLED',
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

export interface Delay {
  is_late: boolean;
  reason: DelayReason;
  explanation: string;
}

const EXPLANATION: Record<DelayReason, string> = {
  ON_TIME: 'The order is within its promised time.',
  PAYMENT_PENDING: 'The payment has not been confirmed quickly enough.',
  RESTAURANT_NOT_ACCEPTED: 'The restaurant took too long to accept the order.',
  KITCHEN_SLOW: 'The kitchen is taking longer than usual to prepare the food.',
  NO_RIDER_AVAILABLE: 'No free rider was available near the restaurant.',
  RIDERS_NOT_RESPONDING: 'Nearby riders were asked but did not take the order in time.',
  RIDER_SLOW_TO_PICKUP: 'The rider is taking long to reach the restaurant.',
  RIDER_OFFLINE: "The rider's phone has stopped sending its location.",
  SLOW_TRANSIT: 'The trip from the restaurant is taking longer than expected.',
  CANCELLED: 'The order was cancelled.',
};

/** What each stage may take before it counts as the cause of a delay, in seconds. */
const LIMIT = { payment: 120, accept: 180, assign: 60, pickup: 480 };

/**
 * Fixed rules over recorded times: for a late order, the stage that overran the most is the reason.
 * The same data always gives the same answer, so ops can trust the counts.
 */
export function classifyDelay(
  o: OrderRow,
  live: Pick<LiveState, 'is_late' | 'rider'>,
  unansweredOffers: number,
  now = Date.now(),
): Delay {
  const answer = (reason: DelayReason, is_late = live.is_late): Delay => ({ is_late, reason, explanation: EXPLANATION[reason] });
  if (o.status === 'CANCELLED') return answer('CANCELLED', false);
  if (!live.is_late) return answer('ON_TIME');

  const stages: { reason: DelayReason; overrun: number }[] = [];
  const stage = (reason: DelayReason, start: Date | null, end: Date | null, limit: number) => {
    if (start) stages.push({ reason, overrun: ((end?.getTime() ?? now) - start.getTime()) / 1000 - limit });
  };
  const riderSilent = live.rider !== null && !live.rider.online;
  stage('PAYMENT_PENDING', o.placed_at, o.paid_at, LIMIT.payment);
  stage('RESTAURANT_NOT_ACCEPTED', o.paid_at, o.accepted_at, LIMIT.accept);
  stage('KITCHEN_SLOW', o.accepted_at, o.ready_at, o.prep_seconds);
  stage(unansweredOffers > 0 ? 'RIDERS_NOT_RESPONDING' : 'NO_RIDER_AVAILABLE', o.ready_at, o.assigned_at, LIMIT.assign);
  stage(riderSilent && !o.picked_up_at ? 'RIDER_OFFLINE' : 'RIDER_SLOW_TO_PICKUP', o.assigned_at, o.picked_up_at, LIMIT.pickup);
  stage(riderSilent ? 'RIDER_OFFLINE' : 'SLOW_TRANSIT', o.picked_up_at, o.delivered_at, travelSeconds(pickupOf(o), dropOf(o)) * 1.5);

  // If nothing has overrun yet, the lateness is a forecast, and the stage it is in now is what will cause it.
  const worst = stages.reduce((a, b) => (b.overrun > a.overrun ? b : a));
  return answer(worst.overrun > 0 ? worst.reason : stages.at(-1)!.reason);
}

export async function unansweredOffers(orderId: string, db: Db = pool): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status IN ('EXPIRED','REJECTED')`,
    [orderId],
  );
  return rows[0]!.n;
}

export async function delayOf(o: OrderRow, live?: LiveState): Promise<Delay> {
  const [state, unanswered] = await Promise.all([live ?? liveState(o), unansweredOffers(o.id)]);
  return classifyDelay(o, state, unanswered);
}
