import { Type } from 'typebox';
import type { App } from '../app.js';
import { requireRole } from '../auth/tokens.js';
import { orderAliases, statusAliases } from '../core/aliases.js';
import { pool } from '../core/db.js';
import { ApiError } from '../core/errors.js';
import { limitByActor } from '../core/rateLimit.js';
import { bearer, IdParams, PointSchema } from '../core/schemas.js';
import { type OrderRow, STATUSES } from './model.js';
import { changeStatus, createOrder, getOrderFor } from './service.js';
import { orderJson } from './view.js';

export async function orderRoutes(app: App) {
  app.post(
    '/api/orders',
    {
      onRequest: [requireRole('customer'), limitByActor('orders', 600)],
      preValidation: orderAliases,
      schema: {
        tags: ['Orders'],
        summary: 'Place an order',
        description:
          'Needs an `Idempotency-Key` header. Repeating the same request returns the same order with status 200 and `Idempotent-Replay: true`.',
        security: bearer,
        headers: Type.Object({ 'idempotency-key': Type.Optional(Type.String({ description: 'Required, 1 to 200 characters' })) }),
        body: Type.Object(
          {
            restaurant_id: Type.String({ minLength: 1 }),
            items: Type.Array(
              Type.Object({
                name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
                menu_item_id: Type.Optional(Type.String({ maxLength: 200 })),
                price: Type.Optional(Type.Number({ minimum: 0, maximum: 100000 })),
                quantity: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
              }),
              { minItems: 1, maxItems: 50 },
            ),
            drop: Type.Optional(PointSchema),
          },
          {
            examples: [
              {
                restaurant_id: '00000000-0000-4000-8000-000000000000',
                items: [{ name: 'Paneer Pizza', price: 250, quantity: 2 }],
                drop: { lat: 12.97, lng: 77.6 },
              },
            ],
          },
        ),
      },
    },
    async (req, reply) => {
      const key = req.headers['idempotency-key']?.trim();
      if (!key || key.length > 200) {
        throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header of 1 to 200 characters');
      }
      const { order, replay } = await createOrder(req.actor!, key, req.body);
      if (replay) reply.header('Idempotent-Replay', 'true');
      else reply.code(201);
      return orderJson(order);
    },
  );

  app.get(
    '/api/orders',
    { onRequest: [requireRole(), limitByActor()], schema: { tags: ['Orders'], summary: 'My orders, newest first', security: bearer } },
    async (req) => {
      const { id, role } = req.actor!;
      const column = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[role];
      const { rows } = await pool.query<OrderRow>(
        `SELECT * FROM orders ${column ? `WHERE ${column} = $1` : ''} ORDER BY placed_at DESC LIMIT 50`,
        column ? [id] : [],
      );
      return { orders: await Promise.all(rows.map(orderJson)) };
    },
  );

  app.get(
    '/api/orders/:id',
    {
      onRequest: [requireRole(), limitByActor()],
      schema: { tags: ['Orders'], summary: 'One order with its live ETA and history', security: bearer, params: IdParams },
    },
    async (req) => {
      const order = await getOrderFor(req.params.id, req.actor!);
      const { rows: history } = await pool.query(
        'SELECT type, actor_role, data, at FROM order_events WHERE order_id = $1 ORDER BY id',
        [order.id],
      );
      return { ...(await orderJson(order)), history };
    },
  );

  app.post(
    '/api/orders/:id/status',
    {
      onRequest: [requireRole(), limitByActor()],
      preValidation: statusAliases,
      schema: {
        tags: ['Orders'],
        summary: 'Move an order to its next status',
        description:
          'PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. The restaurant accepts (after payment) and marks ready; the assigned rider picks up and delivers. Customers may cancel while PLACED; the restaurant or an admin until pickup.',
        security: bearer,
        params: IdParams,
        body: Type.Object({
          status: Type.Enum([...STATUSES]),
          reason: Type.Optional(Type.String({ maxLength: 500 })),
        }),
      },
    },
    async (req) => orderJson(await changeStatus(req.params.id, req.body.status, req.actor!, req.body.reason)),
  );
}
