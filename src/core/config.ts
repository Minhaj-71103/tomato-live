function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return n;
}
const flag = (name: string) => ['1', 'true', 'yes'].includes((process.env[name] ?? '').toLowerCase());
const production = process.env.NODE_ENV === 'production';

function secret(name: string, devValue: string): string {
  const v = process.env[name];
  if (v) return v;
  if (production) throw new Error(`${name} must be set in production`);
  return devValue;
}

export type ProcessRole = 'all' | 'api' | 'worker';

export const config = {
  production,
  port: int('PORT', 3000),
  role: (process.env.PROCESS_ROLE ?? 'all') as ProcessRole,
  logLevel: process.env.LOG_LEVEL ?? 'info',

  databaseUrl: secret('DATABASE_URL', 'postgres://tomato:tomato@127.0.0.1:5432/tomato'),
  databasePool: int('DATABASE_POOL', 20),
  redisUrl: secret('REDIS_URL', 'redis://127.0.0.1:6379'),

  jwtSecret: secret('JWT_SECRET', 'dev-only-secret-change-me-please-32b'),
  webhookSecret: secret('WEBHOOK_SECRET', 'whsec_aiopen_r2_test'),
  webhookToleranceSeconds: 300,
  evalMode: flag('EVAL_MODE'),
  demoAccounts: flag('DEMO_ACCOUNTS'),
  // The "Pay" button of the demo. A real deployment leaves both this and DEMO_ACCOUNTS off.
  mockPayments: process.env.MOCK_PAYMENTS ? flag('MOCK_PAYMENTS') : flag('DEMO_ACCOUNTS'),
  rateLimitEnabled: process.env.RATE_LIMIT !== 'off',
  // Test scripts register many accounts from one address, so eval mode is roomier.
  authRatePerMinute: int('AUTH_RATE_PER_MINUTE', flag('EVAL_MODE') ? 600 : 30),
  adminEmail: process.env.ADMIN_EMAIL,
  adminPassword: process.env.ADMIN_PASSWORD,

  offerTtlSeconds: int('OFFER_TTL_SECONDS', 30),
  riderOfflineSeconds: int('RIDER_OFFLINE_SECONDS', 60),
  dispatchRadiusM: int('DISPATCH_RADIUS_M', 8000),
  dispatchRetrySeconds: int('DISPATCH_RETRY_SECONDS', 3),
  dispatchConcurrency: int('DISPATCH_CONCURRENCY', 10),

  anthropicApiKey: process.env.ANTHROPIC_API_KEY || undefined,
  anthropicModel: process.env.ANTHROPIC_MODEL || 'claude-opus-5-6',
};
