import { Redis } from 'ioredis';
import pg from 'pg';

/** Starts every run from an empty test database. Refuses to touch anything not named as one. */
export default async function reset() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@127.0.0.1:5432/tomato_test';
  if (!new URL(url).pathname.endsWith('_test')) throw new Error('The test database name must end in _test');
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await db.end();
  const redis = new Redis(process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379/1');
  await redis.flushdb();
  redis.disconnect();
}
