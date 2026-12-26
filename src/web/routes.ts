import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { Type } from 'typebox';
import type { App } from '../app.js';
import { requireRole } from '../auth/tokens.js';
import { config } from '../core/config.js';
import { ApiError, conflict } from '../core/errors.js';
import { limitByActor } from '../core/rateLimit.js';
import { bearer } from '../core/schemas.js';
import { getOrderFor } from '../orders/service.js';
import { signPayload } from '../payments/routes.js';

/** Resolved from this file, so it works both from src/ (tests) and dist/ (production). */
const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/** The browser screens, served by the same app as the API: one deployable, no CORS. */
export async function webRoutes(app: App) {
  await app.register(fastifyStatic, { root: path('../../public/'), prefix: '/' });
  const vendor = [
    ['../../node_modules/leaflet/dist/', '/vendor/leaflet/'],
    ['../../node_modules/@fontsource-variable/figtree/', '/vendor/figtree/'],
    ['../../node_modules/@fontsource-variable/bricolage-grotesque/', '/vendor/bricolage/'],
  ] as const;
  for (const [root, prefix] of vendor) {
    await app.register(fastifyStatic, { root: path(root), prefix, decorateReply: false });
  }

  /** Tells the screens which demo helpers to show. Holds nothing secret. */
  app.get('/api/web/config', { schema: { hide: true } }, async () => ({ demo: config.demoAccounts, mockPayments: config.mockPayments }));

  if (!config.mockPayments) return;

  /**
   * The mock payment provider behind the "Pay" button. It has no shortcut into the orders table:
   * it signs an event and sends it to the real webhook, so the same checks apply as for any provider.
   * The signing secret stays on the server.
   */
  app.post(
    '/api/payments/mock/pay',
    {
      onRequest: [requireRole('customer'), limitByActor()],
      schema: {
        tags: ['Payments'],
        summary: 'Demo only: pay my order through the mock provider',
        security: bearer,
        body: Type.Object({ order_id: Type.String() }),
      },
    },
    async (req, reply) => {
      const order = await getOrderFor(req.body.order_id, req.actor!);
      if (order.status === 'CANCELLED') throw conflict('ORDER_CANCELLED', 'A cancelled order cannot be paid');
      if (order.payment_status === 'PAID') return { received: true, duplicate: true };
      const body = JSON.stringify({ id: `mock_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total_paise / 100 } });
      const res = await app.inject({
        method: 'POST',
        url: '/api/payments/webhook',
        headers: { 'content-type': 'application/json', 'x-signature': signPayload(body) },
        payload: body,
      });
      if (res.statusCode >= 400) throw new ApiError(502, 'PAYMENT_FAILED', 'The mock provider could not deliver the payment');
      return reply.code(res.statusCode).send(res.json());
    },
  );
}
