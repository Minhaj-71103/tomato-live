import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import type { App } from '../app.js';
import { config } from '../core/config.js';
import { tx } from '../core/db.js';
import { ApiError, badRequest, conflict, isUuid, notFound } from '../core/errors.js';
import { channels, publish } from '../core/redis.js';
import { logEvent } from '../orders/events.js';
import type { OrderRow } from '../orders/model.js';

const Event = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 200 }),
  type: Type.String({ minLength: 1, maxLength: 100 }),
  data: Type.Object({
    order_id: Type.Optional(Type.String()),
    amount: Type.Optional(Type.Number()),
  }),
});

/** Header: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")> */
export function verifySignature(header: unknown, rawBody: Buffer, now = Date.now()): void {
  const invalid = () => new ApiError(401, 'INVALID_SIGNATURE', 'The webhook signature is missing or wrong');
  if (typeof header !== 'string') throw invalid();
  const parts = header.split(',').map((p) => p.trim().split('=') as [string, string?]);
  const t = parts.find(([k]) => k === 't')?.[1];
  if (!t || !/^\d{1,12}$/.test(t)) throw invalid();

  const expected = createHmac('sha256', config.webhookSecret).update(`${t}.`).update(rawBody).digest();
  const ok = parts.some(([k, v]) => k === 'v1' && v && /^[0-9a-f]{64}$/i.test(v) && timingSafeEqual(Buffer.from(v, 'hex'), expected));
  if (!ok) throw invalid();

  // Checked after the signature, so only someone who knows the secret can learn that t was the problem.
  if (Math.abs(now / 1000 - Number(t)) > config.webhookToleranceSeconds) {
    throw new ApiError(401, 'STALE_SIGNATURE', 'This webhook was signed too long ago and may be a replay');
  }
}

/** Builds the header a provider would send. Used by the demo "Pay" button. */
export function signPayload(body: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', config.webhookSecret).update(`${t}.${body}`).digest('hex')}`;
}

export async function paymentRoutes(app: App) {
  // The signature covers the exact bytes sent, so this route takes the body unparsed.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Signed payment events from the provider',
        description:
          'Body: `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`. Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.',
        headers: Type.Object({ 'x-signature': Type.Optional(Type.String()) }),
      },
    },
    async (req) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      verifySignature(req.headers['x-signature'], raw);

      let event: unknown;
      try {
        event = JSON.parse(raw.toString('utf8'));
      } catch {
        throw new ApiError(400, 'INVALID_JSON', 'The body is not valid JSON');
      }
      if (!Value.Check(Event, event)) throw badRequest('The event needs id, type and data');
      const { id, type, data } = event;
      if (type !== 'payment.succeeded' && type !== 'payment.failed') return { received: true, duplicate: false, ignored: true };

      const { order_id: orderId, amount } = data;
      if (!orderId || (type === 'payment.succeeded' && amount === undefined)) throw badRequest('data needs order_id and amount');
      if (!isUuid(orderId)) throw notFound('Order');
      const bodyHash = createHash('sha256').update(raw).digest('hex');

      const duplicate = await tx(async (c) => {
        const { rows } = await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
        const order = rows[0];
        if (!order) throw notFound('Order');

        const paise = amount === undefined ? null : Math.round(amount * 100);
        // The primary key makes each event id count once, even when two copies arrive together.
        // Any error below rolls this row back too, so a corrected event can still come in.
        const { rowCount: isNew } = await c.query(
          `INSERT INTO payment_events (id, body_hash, type, order_id, amount_paise) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
          [id, bodyHash, type, orderId, paise],
        );
        if (!isNew) {
          const seen = await c.query<{ body_hash: string }>('SELECT body_hash FROM payment_events WHERE id = $1', [id]);
          if (seen.rows[0]?.body_hash !== bodyHash) throw conflict('EVENT_ID_REUSED', 'This event id was already used with different content');
          return true;
        }

        if (type === 'payment.failed') {
          await c.query(`UPDATE orders SET payment_status = 'FAILED' WHERE id = $1 AND payment_status = 'PENDING'`, [orderId]);
          await logEvent(c, orderId, 'PAYMENT_FAILED', null, { event_id: id });
          return false;
        }
        if (paise !== order.total_paise) {
          throw new ApiError(422, 'AMOUNT_MISMATCH', 'The amount paid is not the order total', { expected: order.total_paise / 100, received: amount });
        }
        // Money that arrives after a cancellation is owed back, not lost.
        await c.query(
          `UPDATE orders SET paid_at = clock_timestamp(),
             payment_status = CASE WHEN status = 'CANCELLED' THEN 'REFUND_PENDING' ELSE 'PAID' END
           WHERE id = $1 AND payment_status IN ('PENDING', 'FAILED')`,
          [orderId],
        );
        await logEvent(c, orderId, 'PAYMENT_SUCCEEDED', null, { event_id: id, amount });
        return false;
      });
      if (!duplicate) await publish(channels.order(orderId), { type: 'payment' });
      return { received: true, duplicate };
    },
  );
}
