import type { App } from '../app.js';
import { requireRole } from '../auth/tokens.js';
import { pool } from '../core/db.js';
import { limitByActor } from '../core/rateLimit.js';
import { bearer } from '../core/schemas.js';
import type { OrderRow } from '../orders/model.js';
import { liveState } from '../orders/view.js';
import { type DelayReason, delayOf } from './delays.js';

export async function opsRoutes(app: App) {
  app.get(
    '/api/ops/delays',
    {
      onRequest: [requireRole('admin'), limitByActor()],
      schema: {
        tags: ['Operations'],
        summary: 'Late orders, each with one reason, and counts by reason',
        description: 'Covers open orders plus those delivered late in the last 24 hours, at most 500, most overdue first.',
        security: bearer,
      },
    },
    async () => {
      const { rows } = await pool.query<OrderRow>(
        `SELECT * FROM orders
         WHERE status NOT IN ('DELIVERED','CANCELLED')
            OR (status = 'DELIVERED' AND delivered_at > promised_at AND delivered_at > now() - interval '24 hours')
         ORDER BY promised_at LIMIT 500`,
      );
      const counts: Partial<Record<DelayReason, number>> = {};
      const orders = [];
      for (const o of rows) {
        const live = await liveState(o);
        if (!live.is_late) continue;
        const delay = await delayOf(o, live);
        counts[delay.reason] = (counts[delay.reason] ?? 0) + 1;
        orders.push({ order_id: o.id, status: o.status, promised_at: o.promised_at, eta_at: live.eta_at, reason: delay.reason, explanation: delay.explanation });
      }
      return { late_orders: orders.length, by_reason: counts, orders };
    },
  );

  app.get(
    '/api/ops/integrity',
    {
      onRequest: [requireRole('admin'), limitByActor()],
      schema: { tags: ['Operations'], summary: 'Proof that no order has two riders and no rider is over capacity', security: bearer },
    },
    async () => (await pool.query(INTEGRITY_SQL)).rows[0],
  );
}

/** Recounts everything from the offers and orders themselves, not from the load counter it is checking. */
export const INTEGRITY_SQL = `
  WITH held AS (
    SELECT rider_id, count(*)::int AS n FROM (
      SELECT rider_id FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY','PICKED_UP')
      UNION ALL SELECT rider_id FROM offers WHERE status = 'PENDING') x GROUP BY rider_id)
  SELECT
    (SELECT count(*)::int FROM (SELECT 1 FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) x) AS orders_with_two_riders,
    (SELECT count(*)::int FROM riders r JOIN held h ON h.rider_id = r.id WHERE h.n > r.capacity) AS riders_over_capacity,
    (SELECT count(*)::int FROM riders r LEFT JOIN held h ON h.rider_id = r.id WHERE r.load <> coalesce(h.n, 0)) AS load_counters_wrong,
    (SELECT count(*)::int FROM orders o WHERE rider_id IS NOT NULL AND NOT EXISTS
       (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.rider_id = o.rider_id AND f.status = 'ACCEPTED')) AS riders_without_accepted_offer,
    (SELECT count(*)::int FROM orders WHERE rider_id IS NOT NULL) AS orders_assigned,
    (SELECT count(*)::int FROM orders WHERE status = 'READY' AND rider_id IS NULL) AS orders_waiting`;
