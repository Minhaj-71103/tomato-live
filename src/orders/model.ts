import type { Role } from '../auth/tokens.js';
import type { Point } from '../core/geo.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];
export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED' | 'REFUND_PENDING';

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: Status;
  payment_status: PaymentStatus;
  items: OrderItem[];
  total_paise: number;
  pickup_lat: number;
  pickup_lng: number;
  drop_lat: number;
  drop_lng: number;
  prep_seconds: number;
  request_hash: string;
  cancel_reason: string | null;
  promised_at: Date;
  placed_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  dispatch_round: number;
}

export const pickupOf = (o: OrderRow): Point => ({ lat: o.pickup_lat, lng: o.pickup_lng });
export const dropOf = (o: OrderRow): Point => ({ lat: o.drop_lat, lng: o.drop_lng });
export const isFinal = (s: Status) => s === 'DELIVERED' || s === 'CANCELLED';

/** The whole state machine: for each status, where it may go and who may move it there. */
const TRANSITIONS: Record<Status, Partial<Record<Status, readonly Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export const allowedRoles = (from: Status, to: Status) => TRANSITIONS[from][to];
export const nextStatuses = (from: Status) => Object.keys(TRANSITIONS[from]) as Status[];
