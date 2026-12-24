import { buildApp } from './app.js';
import { seedAccounts } from './auth/seed.js';
import { config } from './core/config.js';
import { migrate, pool } from './core/db.js';
import { redis } from './core/redis.js';
import { closeQueue, startWorker } from './dispatch/queue.js';
import { hub } from './tracking/hub.js';

await migrate();
await seedAccounts();

// One deployable. PROCESS_ROLE=api or worker runs the two halves as separate processes when load grows.
const worker = config.role === 'api' ? null : startWorker();
const app = config.role === 'worker' ? null : await buildApp();
if (app) await app.listen({ port: config.port, host: '0.0.0.0' });
else console.log('dispatch worker running');

let stopping = false;
async function stop(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: finishing current work`);
  setTimeout(() => process.exit(1), 10_000).unref();
  await app?.close();
  await worker?.stop();
  await closeQueue();
  hub.close();
  redis.disconnect();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
