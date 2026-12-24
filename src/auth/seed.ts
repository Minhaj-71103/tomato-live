import { randomUUID } from 'node:crypto';
import { config } from '../core/config.js';
import { pool } from '../core/db.js';
import { saveMenu } from '../restaurants/routes.js';
import { hashPassword, type Role } from './tokens.js';

const DEMO_PASSWORD = 'tomato-demo-2026';
const CITY = { lat: 12.9716, lng: 77.5946 };

/** Creates the account once; later starts leave it as it is. Returns its id if it was just created. */
async function seedUser(role: Role, name: string, email: string, password: string): Promise<string | null> {
  const { rows: found } = await pool.query('SELECT 1 FROM users WHERE email = lower($1)', [email]);
  if (found.length) return null;
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO users (id, role, name, email, password_hash, lat, lng) VALUES ($1, $2, $3, lower($4), $5, $6, $7)
     ON CONFLICT (email) DO NOTHING RETURNING id`,
    [randomUUID(), role, name, email, await hashPassword(password), CITY.lat, CITY.lng],
  );
  return rows[0]?.id ?? null;
}

export async function seedAccounts(): Promise<void> {
  if (config.adminEmail && config.adminPassword) await seedUser('admin', 'Admin', config.adminEmail, config.adminPassword);
  if (!config.demoAccounts) return;

  // Public logins listed in the README. They exist only on a demo deployment, which holds no real data.
  await seedUser('admin', 'Demo Admin', 'admin@demo.tomato.live', DEMO_PASSWORD);
  await seedUser('customer', 'Demo Customer', 'customer@demo.tomato.live', DEMO_PASSWORD);
  const rider = await seedUser('rider', 'Demo Rider', 'rider@demo.tomato.live', DEMO_PASSWORD);
  if (rider) await pool.query('INSERT INTO riders (id, capacity) VALUES ($1, 2)', [rider]);
  const restaurant = await seedUser('restaurant', 'Demo Kitchen', 'restaurant@demo.tomato.live', DEMO_PASSWORD);
  if (restaurant) {
    await pool.query('INSERT INTO restaurants (id, lat, lng) VALUES ($1, $2, $3)', [restaurant, CITY.lat, CITY.lng]);
    await saveMenu(restaurant, [
      { name: 'Paneer Pizza', price: 250 },
      { name: 'Veg Biryani', price: 180 },
      { name: 'Masala Dosa', price: 90 },
    ]);
  }
}
