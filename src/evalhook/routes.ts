import { randomUUID } from 'node:crypto';
import { Type } from 'typebox';
import type { App } from '../app.js';
import { type Role, signToken } from '../auth/tokens.js';
import { pointAliases } from '../core/aliases.js';
import { tx } from '../core/db.js';
import { offsetPoint, type Point } from '../core/geo.js';
import { limitByIp } from '../core/rateLimit.js';
import { PointSchema } from '../core/schemas.js';
import { recordPing } from '../riders/locations.js';

const between = (min: number, max: number) => min + Math.random() * (max - min);
const around = (p: Point, min: number, max: number) => offsetPoint(p, between(min, max), between(0, 360));

/** Registered only when EVAL_MODE is on, because it hands out ready-made accounts. */
export async function evalRoutes(app: App) {
  const Count = Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 }));

  app.post(
    '/api/eval/actors',
    {
      onRequest: limitByIp('eval', 120),
      preValidation: async (req) => {
        const near = (req.body as { near?: unknown } | null)?.near;
        await pointAliases({ body: near } as typeof req);
      },
      schema: {
        tags: ['Evaluation'],
        summary: 'Create test riders, restaurants and customers with tokens',
        body: Type.Object({
          riders: Count,
          restaurants: Count,
          customers: Count,
          near: Type.Optional(PointSchema),
          rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
        }),
      },
    },
    async (req, reply) => {
      const { riders = 0, restaurants = 0, customers = 0, near = { lat: 12.9716, lng: 77.5946 }, rider_capacity: capacity = 2 } = req.body;
      const make = (n: number, role: Role, place: () => Point) =>
        Promise.all(
          Array.from({ length: n }, async () => {
            const id = randomUUID();
            return { id, role, ...place(), token: await signToken({ id, role }) };
          }),
        );
      const made = {
        riders: await make(riders, 'rider', () => around(near, 300, 2000)),
        restaurants: await make(restaurants, 'restaurant', () => near),
        customers: await make(customers, 'customer', () => around(near, 1000, 4000)),
      };

      const everyone = [...made.riders, ...made.restaurants, ...made.customers];
      const ids = (list: { id: string }[]) => list.map((a) => a.id);
      await tx(async (c) => {
        await c.query(
          `INSERT INTO users (id, role, name, lat, lng)
           SELECT id, role, 'Test ' || role, lat, lng
           FROM unnest($1::uuid[], $2::text[], $3::float8[], $4::float8[]) AS t(id, role, lat, lng)`,
          [ids(everyone), everyone.map((a) => a.role), everyone.map((a) => a.lat), everyone.map((a) => a.lng)],
        );
        await c.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [ids(made.riders), capacity]);
        await c.query('INSERT INTO restaurants (id, lat, lng) SELECT unnest($1::uuid[]), $2, $3', [ids(made.restaurants), near.lat, near.lng]);
      });
      await Promise.all(made.riders.map((r) => recordPing(r.id, r)));

      reply.code(201);
      return {
        riders: made.riders.map(({ id, token, lat, lng }) => ({ id, token, capacity, location: { lat, lng } })),
        restaurants: made.restaurants.map(({ id, token, lat, lng }) => ({ id, token, location: { lat, lng } })),
        customers: made.customers.map(({ id, token, lat, lng }) => ({ id, token, location: { lat, lng } })),
      };
    },
  );
}
