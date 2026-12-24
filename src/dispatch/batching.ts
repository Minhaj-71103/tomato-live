import { distanceM } from '../core/geo.js';
import { dropOf, type OrderRow, pickupOf } from '../orders/model.js';

const SAME_PICKUP_M = 300;
const MAX_DETOUR = 1.3;

/**
 * Two orders fit one trip when they are collected at practically the same place and the second
 * customer waits at most 30% longer than with a rider of their own, whichever drop comes first.
 */
export function sharesRoute(a: OrderRow, b: OrderRow): boolean {
  if (distanceM(pickupOf(a), pickupOf(b)) > SAME_PICKUP_M) return false;
  const between = distanceM(dropOf(a), dropOf(b));
  const toA = distanceM(pickupOf(a), dropOf(a));
  const toB = distanceM(pickupOf(b), dropOf(b));
  const nearFirst = Math.min(toA, toB) + between;
  return nearFirst <= Math.max(toA, toB) * MAX_DETOUR;
}
