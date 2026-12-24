import { randomUUID } from 'node:crypto';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Fastify, { type FastifyError, LogController } from 'fastify';
import { authRoutes } from './auth/routes.js';
import { config } from './core/config.js';
import { pool } from './core/db.js';
import { ApiError } from './core/errors.js';
import { redis } from './core/redis.js';
import { evalRoutes } from './evalhook/routes.js';
import { opsRoutes } from './ops/routes.js';
import { orderRoutes } from './orders/routes.js';
import { paymentRoutes } from './payments/routes.js';
import { restaurantRoutes } from './restaurants/routes.js';
import { riderRoutes } from './riders/routes.js';
import { supportRoutes } from './support/routes.js';
import { trackingRoutes } from './tracking/routes.js';

function create() {
  return Fastify({
    trustProxy: true, // hosting platforms sit in front, so the client's address is in X-Forwarded-For
    bodyLimit: 256 * 1024,
    logController: new LogController({ disableRequestLogging: true }), // two lines per ping would drown the log; failures are still logged
    genReqId: () => randomUUID(),
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, allErrors: true } },
    logger: {
      level: config.logLevel,
      // Tracking accepts ?token=, which must not end up in logs.
      serializers: { req: (r) => ({ method: r.method, url: r.url?.split('?')[0] }) },
    },
  }).withTypeProvider<TypeBoxTypeProvider>();
}
export type App = ReturnType<typeof create>;

const CLIENT_ERRORS: Record<number, string> = { 404: 'NOT_FOUND', 413: 'BODY_TOO_LARGE', 415: 'UNSUPPORTED_MEDIA_TYPE' };

function toApiError(err: FastifyError | ApiError): ApiError {
  if (err instanceof ApiError) return err;
  if (err.validation) {
    return new ApiError(400, 'VALIDATION_ERROR', err.message, err.validation.map((v) => ({
      field: `${err.validationContext ?? 'body'}${v.instancePath}`,
      problem: v.message ?? 'is invalid',
    })));
  }
  if (err.statusCode === 400) return new ApiError(400, 'INVALID_JSON', 'The request body is not valid JSON');
  if (err.statusCode && err.statusCode < 500) return new ApiError(err.statusCode, CLIENT_ERRORS[err.statusCode] ?? 'BAD_REQUEST', err.message);
  return new ApiError(500, 'INTERNAL_ERROR', 'Something went wrong on our side');
}

export async function buildApp(): Promise<App> {
  const app = create();

  app.setErrorHandler((err: FastifyError | ApiError, req, reply) => {
    const e = toApiError(err);
    if (e.status >= 500) req.log.error({ err }, 'request failed');
    return reply
      .code(e.status)
      .send({ error: { code: e.code, message: e.message, ...(e.details === undefined ? {} : { details: e.details }), request_id: req.id } });
  });
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: `No route ${req.method} ${req.url.split('?')[0]}`, request_id: req.id } }),
  );

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live',
        version: '1.0.0',
        description: 'Order dispatch and live tracking. Every error has the shape `{"error": {"code", "message", "details"?, "request_id"}}`.',
      },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs', uiConfig: { persistAuthorization: true } });

  app.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/docs'));
  // Hosts and uptime monitors call this every few seconds or minutes. It must not touch Postgres:
  // a serverless database would then never sleep, and a free one would run out of hours.
  app.get('/health', { schema: { tags: ['Health'], summary: 'Is the service up? Does not touch the database' } }, async () => ({ status: 'ok' }));
  app.get('/health/deep', { schema: { tags: ['Health'], summary: 'Are Postgres and Redis reachable?' } }, async (_req, reply) => {
    const up = (p: Promise<unknown>) => p.then(() => 'up', () => 'down');
    const [postgres, redisState] = await Promise.all([up(pool.query('SELECT 1')), up(redis.ping())]);
    const ok = postgres === 'up' && redisState === 'up';
    return reply.code(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', postgres, redis: redisState });
  });

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(restaurantRoutes);
  await app.register(riderRoutes);
  await app.register(trackingRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  await app.register(opsRoutes);
  if (config.evalMode) await app.register(evalRoutes);
  return app;
}
