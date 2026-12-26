import { defineConfig } from 'vitest/config';

// Short timers keep the suite fast; everything else is the real server, Postgres and Redis.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    globalSetup: 'test/reset.ts',
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@127.0.0.1:5432/tomato_test',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379/1',
      EVAL_MODE: 'true',
      MOCK_PAYMENTS: 'true',
      LOG_LEVEL: 'error',
      OFFER_TTL_SECONDS: '3',
      RIDER_OFFLINE_SECONDS: '6',
      DISPATCH_RETRY_SECONDS: '1',
      ADMIN_EMAIL: 'admin@test.local',
      ADMIN_PASSWORD: 'admin-password',
      ANTHROPIC_API_KEY: '',
    },
  },
});
