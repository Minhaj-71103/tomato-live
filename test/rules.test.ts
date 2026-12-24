import { describe, expect, it } from 'vitest';
import { offsetPoint } from '../src/core/geo.js';
import { classifyDelay } from '../src/ops/delays.js';
import { etaSeconds, planRoute } from '../src/orders/eta.js';
import type { OrderRow } from '../src/orders/model.js';
import { matchesFacts } from '../src/support/answer.js';
import type { OrderFacts } from '../src/support/facts.js';

const now = Date.parse('2026-12-24T12:00:00Z');
const ago = (min: number) => new Date(now - min * 60_000);
const kitchen = { lat: 19, lng: 72 };
const home = offsetPoint(kitchen, 3000, 90);

const order = (o: Partial<OrderRow>): OrderRow => ({
  id: 'o1', customer_id: 'c', restaurant_id: 'r', rider_id: null, status: 'PLACED', payment_status: 'PAID', items: [], total_paise: 100,
  pickup_lat: kitchen.lat, pickup_lng: kitchen.lng, drop_lat: home.lat, drop_lng: home.lng, prep_seconds: 900, request_hash: '', cancel_reason: null,
  promised_at: ago(0), placed_at: ago(60), paid_at: null, accepted_at: null, ready_at: null, assigned_at: null, picked_up_at: null, delivered_at: null,
  cancelled_at: null, dispatch_round: 1, ...o,
});

describe('ETA', () => {
  it('falls as the order moves on, and is 0 or null at the end', () => {
    const at = (o: Partial<OrderRow>) => etaSeconds(order(o), null, [], now)!;
    const steps = [at({}), at({ status: 'ACCEPTED', accepted_at: ago(5) }), at({ status: 'READY' }), at({ status: 'PICKED_UP', picked_up_at: ago(0) })];
    expect(steps).toEqual([...steps].sort((a, b) => b - a));
    expect(at({ status: 'DELIVERED' })).toBe(0);
    expect(at({ status: 'CANCELLED' })).toBeNull();
  });

  it('counts the stops before yours when a rider carries two orders', () => {
    const near = order({ id: 'near', rider_id: 'd', status: 'PICKED_UP', drop_lat: offsetPoint(kitchen, 1000, 90).lat, drop_lng: offsetPoint(kitchen, 1000, 90).lng });
    const far = order({ id: 'far', rider_id: 'd', status: 'PICKED_UP' });
    expect(planRoute(kitchen, [far, near]).map((s) => s.order_id)).toEqual(['near', 'far']);
    expect(etaSeconds(far, kitchen, [far, near], now)!).toBeGreaterThan(etaSeconds(far, kitchen, [far], now)!);
  });
});

describe('delay reasons', () => {
  const online = { lat: 0, lng: 0, updatedAt: ago(0), online: true };
  const reason = (o: Partial<OrderRow>, { late = true, rider = null as any, unanswered = 0 } = {}) =>
    classifyDelay(order(o), { is_late: late, rider }, unanswered, now).reason;

  it('blames the stage that overran the most', () => {
    expect(reason({}, { late: false })).toBe('ON_TIME');
    expect(reason({ status: 'CANCELLED' })).toBe('CANCELLED');
    expect(reason({ payment_status: 'PENDING' })).toBe('PAYMENT_PENDING');
    expect(reason({ paid_at: ago(59) })).toBe('RESTAURANT_NOT_ACCEPTED');
    expect(reason({ status: 'ACCEPTED', paid_at: ago(59), accepted_at: ago(58) })).toBe('KITCHEN_SLOW');
    const ready = { status: 'READY', paid_at: ago(59), accepted_at: ago(58), ready_at: ago(45) } as const;
    expect(reason(ready)).toBe('NO_RIDER_AVAILABLE');
    expect(reason(ready, { unanswered: 3 })).toBe('RIDERS_NOT_RESPONDING');
    const assigned = { ...ready, rider_id: 'd', assigned_at: ago(44) };
    expect(reason(assigned, { rider: online })).toBe('RIDER_SLOW_TO_PICKUP');
    expect(reason(assigned, { rider: { ...online, online: false } })).toBe('RIDER_OFFLINE');
    expect(reason({ ...assigned, status: 'PICKED_UP', picked_up_at: ago(40) }, { rider: online })).toBe('SLOW_TRANSIT');
  });
});

describe('model answers are checked against the order', () => {
  const facts: OrderFacts = {
    order_id: 'o1', status: 'ACCEPTED', payment_status: 'PAID', dispatch_status: 'NOT_STARTED', rider_assigned: false, eta_minutes: 20,
    cancel_reason: null, delay: { is_late: false, reason: 'ON_TIME', explanation: '' },
  };
  it.each([
    ['The restaurant is preparing your order. It should arrive in about 20 minutes.', true],
    ['Your order was delivered.', false],
    ['Your rider has picked up the food.', false],
    ['It will arrive in 5 minutes.', false],
    ['Expect it at 7:45 pm.', false],
    ['Sorry, your order is running late.', false],
    ['Your order is not late.', true],
  ])('%s', (answer, ok) => expect(matchesFacts(answer, facts)).toBe(ok));
});
