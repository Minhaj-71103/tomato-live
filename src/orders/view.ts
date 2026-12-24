import { type Db, pool } from '../core/db.js';
import { getLocation, type RiderLocation } from '../riders/locations.js';
import { etaSeconds } from './eta.js';
import { dropOf, isFinal, type OrderRow, pickupOf } from './model.js';

export async function findOrder(id: string, db: Db = pool): Promise<OrderRow | null> {
  const { rows } = await db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
  return rows[0] ?? null;
}

export async function activeOrdersOf(riderId: string, db: Db = pool): Promise<OrderRow[]> {
  const { rows } = await db.query<OrderRow>(
    `SELECT * FROM orders WHERE rider_id = $1 AND status IN ('READY','PICKED_UP') ORDER BY assigned_at`,
    [riderId],
  );
  return rows;
}

export type DispatchStatus = 'NOT_STARTED' | 'SEARCHING' | 'OFFERED' | 'ASSIGNED';

export interface LiveState {
  dispatch_status: DispatchStatus;
  rider: RiderLocation | null;
  eta_seconds: number | null;
  eta_at: string | null;
  is_late: boolean;
}

async function dispatchStatus(o: OrderRow): Promise<DispatchStatus> {
  if (o.rider_id) return 'ASSIGNED';
  if (o.status !== 'READY') return 'NOT_STARTED';
  const { rowCount } = await pool.query(
    `SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > now()`,
    [o.id],
  );
  return rowCount ? 'OFFERED' : 'SEARCHING';
}

/** Everything about an order that depends on "now". */
export async function liveState(o: OrderRow): Promise<LiveState> {
  const tracked = o.rider_id && !isFinal(o.status) ? o.rider_id : null;
  const [dispatch_status, rider, riderOrders] = await Promise.all([
    dispatchStatus(o),
    tracked ? getLocation(tracked) : null,
    tracked ? activeOrdersOf(tracked) : [],
  ]);
  const eta = etaSeconds(o, rider, riderOrders);
  const finish = o.delivered_at?.getTime() ?? (eta === null ? null : Date.now() + eta * 1000);
  return {
    dispatch_status,
    rider,
    eta_seconds: eta,
    eta_at: finish === null ? null : new Date(finish).toISOString(),
    is_late: finish !== null && finish > o.promised_at.getTime(),
  };
}

export async function orderJson(o: OrderRow) {
  const live = await liveState(o);
  return {
    id: o.id,
    status: o.status,
    total: o.total_paise / 100,
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    dispatch_status: live.dispatch_status,
    items: o.items,
    pickup: pickupOf(o),
    drop: dropOf(o),
    eta_seconds: live.eta_seconds,
    eta_at: live.eta_at,
    promised_at: o.promised_at,
    is_late: live.is_late,
    cancel_reason: o.cancel_reason,
    timestamps: {
      placed_at: o.placed_at,
      paid_at: o.paid_at,
      accepted_at: o.accepted_at,
      ready_at: o.ready_at,
      assigned_at: o.assigned_at,
      picked_up_at: o.picked_up_at,
      delivered_at: o.delivered_at,
      cancelled_at: o.cancelled_at,
    },
  };
}
