import { randomUUID } from 'node:crypto';
import { Type } from 'typebox';
import type { App } from '../app.js';
import { config } from '../core/config.js';
import { pool, tx } from '../core/db.js';
import { ApiError, badRequest, conflict } from '../core/errors.js';
import { consume, limitByIp } from '../core/rateLimit.js';
import { PointSchema } from '../core/schemas.js';
import { hashPassword, passwordMatches, type Role, signToken } from './tokens.js';

export async function seedAdmin(): Promise<void> {
  if (!config.adminEmail || !config.adminPassword) return;
  await pool.query(
    `INSERT INTO users (id, role, name, email, password_hash) VALUES ($1, 'admin', 'Admin', lower($2), $3)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash WHERE users.role = 'admin'`,
    [randomUUID(), config.adminEmail, await hashPassword(config.adminPassword)],
  );
}

export async function authRoutes(app: App) {
  const Email = Type.String({ minLength: 3, maxLength: 200, pattern: '^[^@\\s]+@[^@\\s]+$' });

  app.post(
    '/api/auth/register',
    {
      onRequest: limitByIp('auth', config.authRatePerMinute),
      schema: {
        tags: ['Auth'],
        summary: 'Create a customer, restaurant or rider account',
        body: Type.Object({
          role: Type.Union([Type.Literal('customer'), Type.Literal('restaurant'), Type.Literal('rider')]),
          name: Type.String({ minLength: 1, maxLength: 100 }),
          email: Email,
          password: Type.String({ minLength: 8, maxLength: 200 }),
          location: Type.Optional(PointSchema),
          capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
        }),
      },
    },
    async (req, reply) => {
      const b = req.body;
      if (b.role === 'restaurant' && !b.location) throw badRequest('A restaurant needs a location');
      const id = randomUUID();
      const hash = await hashPassword(b.password);
      await tx(async (c) => {
        const { rowCount } = await c.query(
          `INSERT INTO users (id, role, name, email, password_hash, lat, lng)
           VALUES ($1, $2, $3, lower($4), $5, $6, $7) ON CONFLICT (email) DO NOTHING`,
          [id, b.role, b.name, b.email, hash, b.location?.lat, b.location?.lng],
        );
        if (!rowCount) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
        if (b.role === 'restaurant') {
          await c.query('INSERT INTO restaurants (id, lat, lng) VALUES ($1, $2, $3)', [id, b.location!.lat, b.location!.lng]);
        }
        if (b.role === 'rider') {
          await c.query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [id, b.capacity ?? 2]);
        }
      });
      reply.code(201);
      return { id, role: b.role, token: await signToken({ id, role: b.role }) };
    },
  );

  app.post(
    '/api/auth/login',
    {
      onRequest: limitByIp('auth', config.authRatePerMinute),
      schema: {
        tags: ['Auth'],
        summary: 'Exchange email and password for a token',
        body: Type.Object({ email: Email, password: Type.String({ minLength: 1, maxLength: 200 }) }),
      },
    },
    async (req, reply) => {
      // Per account as well: an attacker can change address, but not the account being guessed.
      await consume(req.body.email.toLowerCase(), 'login', 20, reply);
      const { rows } = await pool.query<{ id: string; role: Role; password_hash: string | null }>(
        'SELECT id, role, password_hash FROM users WHERE email = lower($1)',
        [req.body.email],
      );
      const user = rows[0];
      if (!user?.password_hash || !(await passwordMatches(req.body.password, user.password_hash))) {
        throw new ApiError(401, 'UNAUTHENTICATED', 'Wrong email or password');
      }
      return { id: user.id, role: user.role, token: await signToken(user) };
    },
  );
}
