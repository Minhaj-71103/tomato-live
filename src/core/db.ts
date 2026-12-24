import pg from 'pg';
import { config } from './config.js';
import { migrations } from './migrations.js';

export type Db = pg.Pool | pg.PoolClient;

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.databasePool });
// An idle connection dropped by the server must not crash the process; the pool opens a new one.
pool.on('error', (err) => console.error('postgres idle client error', err.message));

/**
 * Runs fn in one transaction.
 *
 * Lock order everywhere: one order row, then its offer, then at most one rider row, always last.
 * With a single rider per transaction, nobody can hold one rider while waiting for another,
 * which is why these paths cannot deadlock.
 */
export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e: Error) => (broken = e));
    throw err;
  } finally {
    client.release(broken);
  }
}

export async function migrate(): Promise<void> {
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(727001)'); // one instance migrates at a time
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (id int PRIMARY KEY, applied_at timestamptz DEFAULT now())');
    const { rows } = await c.query<{ id: number }>('SELECT id FROM schema_migrations');
    const done = new Set(rows.map((r) => r.id));
    for (const [i, sql] of migrations.entries()) {
      if (done.has(i + 1)) continue;
      await c.query(sql);
      await c.query('INSERT INTO schema_migrations (id) VALUES ($1)', [i + 1]);
    }
  });
}
