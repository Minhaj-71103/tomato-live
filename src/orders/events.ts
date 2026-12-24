import type { PoolClient } from 'pg';
import type { Actor } from '../auth/tokens.js';

/** The order's history, written in the same transaction as the change it records. */
export async function logEvent(c: PoolClient, orderId: string, type: string, actor: Actor | null, data: object = {}) {
  await c.query(
    'INSERT INTO order_events (order_id, type, actor_id, actor_role, data) VALUES ($1, $2, $3, $4, $5)',
    [orderId, type, actor?.id ?? null, actor?.role ?? 'system', data],
  );
}
