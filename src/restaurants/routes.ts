import { Type } from 'typebox';
import type { App } from '../app.js';
import { requireRole } from '../auth/tokens.js';
import { pool, tx } from '../core/db.js';
import { badRequest, forbidden, notFound, requireId } from '../core/errors.js';
import { limitByActor } from '../core/rateLimit.js';
import { bearer, IdParams } from '../core/schemas.js';

export async function restaurantRoutes(app: App) {
  app.get(
    '/api/restaurants',
    {
      onRequest: [requireRole(), limitByActor()],
      schema: { tags: ['Restaurants'], summary: 'Restaurants that have a menu (at most 100)', security: bearer },
    },
    async () => {
      const { rows } = await pool.query(
        `SELECT r.id, u.name, r.lat, r.lng FROM restaurants r JOIN users u ON u.id = r.id
         WHERE EXISTS (SELECT 1 FROM menu_items m WHERE m.restaurant_id = r.id) ORDER BY u.name LIMIT 100`,
      );
      return { restaurants: rows };
    },
  );

  app.get(
    '/api/restaurants/:id/menu',
    { onRequest: [requireRole(), limitByActor()], schema: { tags: ['Restaurants'], summary: 'A menu', security: bearer, params: IdParams } },
    async (req) => {
      const id = requireId(req.params.id, 'Restaurant');
      const { rowCount } = await pool.query('SELECT 1 FROM restaurants WHERE id = $1', [id]);
      if (!rowCount) throw notFound('Restaurant');
      const { rows } = await pool.query<{ menu_item_id: string; name: string; price_paise: number }>(
        'SELECT id AS menu_item_id, name, price_paise FROM menu_items WHERE restaurant_id = $1 ORDER BY name',
        [id],
      );
      return { items: rows.map(({ price_paise, ...m }) => ({ ...m, price: price_paise / 100 })) };
    },
  );

  app.put(
    '/api/restaurants/:id/menu',
    {
      onRequest: [requireRole('restaurant'), limitByActor()],
      schema: {
        tags: ['Restaurants'],
        summary: 'Replace my menu',
        description: 'Orders already placed keep the names and prices they were placed with.',
        security: bearer,
        params: IdParams,
        body: Type.Object({
          items: Type.Array(
            Type.Object({ name: Type.String({ minLength: 1, maxLength: 200 }), price: Type.Number({ minimum: 0, maximum: 100000 }) }),
            { maxItems: 500 },
          ),
        }),
      },
    },
    async (req) => {
      if (req.params.id.toLowerCase() !== req.actor!.id) throw forbidden('A restaurant can only change its own menu');
      const { items } = req.body;
      if (new Set(items.map((i) => i.name.toLowerCase())).size !== items.length) throw badRequest('Each name may appear once');
      await saveMenu(req.actor!.id, items);
      return { ok: true, items: items.length };
    },
  );
}

export async function saveMenu(restaurantId: string, items: { name: string; price: number }[]): Promise<void> {
  await tx(async (c) => {
    await c.query('SELECT 1 FROM restaurants WHERE id = $1 FOR UPDATE', [restaurantId]);
    await c.query('DELETE FROM menu_items WHERE restaurant_id = $1', [restaurantId]);
    await c.query('INSERT INTO menu_items (restaurant_id, name, price_paise) SELECT $1, * FROM unnest($2::text[], $3::int[])', [
      restaurantId, items.map((i) => i.name), items.map((i) => Math.round(i.price * 100)),
    ]);
  });
}
