import type { Actor } from '../auth/tokens.js';
import { pool } from '../core/db.js';
import { type Delay, delayOf } from '../ops/delays.js';
import type { OrderRow, PaymentStatus, Status } from '../orders/model.js';
import { getOrderFor } from '../orders/service.js';
import { type DispatchStatus, liveState } from '../orders/view.js';

/** The only things the assistant may state as fact. All of it is read from the database at question time. */
export interface OrderFacts {
  order_id: string;
  status: Status;
  payment_status: PaymentStatus;
  dispatch_status: DispatchStatus;
  rider_assigned: boolean;
  eta_minutes: number | null;
  cancel_reason: string | null;
  delay: Delay;
}

export interface ToolCall {
  name: string;
  result: unknown;
}

/** Tools run as the person asking, so no wording of a question can reach another customer's order. */
export class SupportTools {
  readonly calls: ToolCall[] = [];
  private loaded: Promise<{ facts: OrderFacts; etaSeconds: number | null }> | undefined;

  constructor(
    private readonly actor: Actor,
    private readonly orderId: string,
  ) {}

  load() {
    return (this.loaded ??= (async () => {
      const o: OrderRow = await getOrderFor(this.orderId, this.actor);
      const live = await liveState(o);
      const facts: OrderFacts = {
        order_id: o.id,
        status: o.status,
        payment_status: o.payment_status,
        dispatch_status: live.dispatch_status,
        rider_assigned: o.rider_id !== null,
        eta_minutes: live.eta_seconds === null || o.status === 'DELIVERED' ? null : Math.max(1, Math.round(live.eta_seconds / 60)),
        cancel_reason: o.cancel_reason,
        delay: await delayOf(o, live),
      };
      return { facts, etaSeconds: live.eta_seconds };
    })());
  }

  async getOrderStatus() {
    const { delay: _, ...status } = (await this.load()).facts;
    this.calls.push({ name: 'get_order_status', result: status });
    return status;
  }

  async getDelayReason() {
    const { delay } = (await this.load()).facts;
    this.calls.push({ name: 'get_delay_reason', result: delay });
    return delay;
  }
}

/** The order a customer most likely means: their newest active one, else their newest. */
export async function likelyOrder(customerId: string): Promise<string | null> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM orders WHERE customer_id = $1
     ORDER BY (status NOT IN ('DELIVERED','CANCELLED')) DESC, placed_at DESC LIMIT 1`,
    [customerId],
  );
  return rows[0]?.id ?? null;
}
