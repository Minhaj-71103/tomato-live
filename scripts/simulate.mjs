#!/usr/bin/env node
// City simulator (G2). Default: 200 orders, 100 moving riders.
//   node simulate.mjs <base-url>               200 orders, 100 riders, over 60 s
//   node simulate.mjs <base-url> --evaluator   300 orders, 100 riders, over 120 s, with hostile riders
// Exits 1 if any order went to two riders, any rider went over capacity, or an order was not delivered.
import { parseArgs } from 'node:util';
import { writeFileSync } from 'node:fs';
import { Api, sleep, ok, show, offset, percentile, freshZone, until } from './lib/client.mjs';
import { contract } from './contract.mjs';

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    evaluator: { type: 'boolean' }, riders: { type: 'string' }, orders: { type: 'string' }, window: { type: 'string' },
    capacity: { type: 'string', default: '2' }, drain: { type: 'string', default: '180' }, json: { type: 'string' },
    secret: { type: 'string' },
  },
});
const base = positionals[0] ?? process.env.BASE_URL ?? 'http://localhost:3000';
const RIDERS = Number(opt.riders ?? 100);
const ORDERS = Number(opt.orders ?? (opt.evaluator ? 300 : 200));
const WINDOW = Number(opt.window ?? (opt.evaluator ? 120 : 60)) * 1000;
const CAPACITY = Number(opt.capacity);
const HOSTILE = Boolean(opt.evaluator); // double-taps, stolen offers and ignored offers
const POLL_MS = 1000;
const STEP_M = 400; // sped up: metres covered per 5 s ping

const api = new Api(base, { secret: opt.secret ?? process.env.WEBHOOK_SECRET });
const near = freshZone();
const actors = await api.actors({ riders: RIDERS, restaurants: 10, customers: 50, near, capacity: CAPACITY });

const orders = new Map(); // id -> { winners:Set, readyAt, offeredAt, assignedAt, deliveredAt }
const violations = [];
const problems = [];
const stats = { doubleTaps: 0, steals: 0, stealsWon: 0, ignored: 0, lateOrLost: 0 };
let running = true;

const problem = (what, r) => { problems.push(`${what}: ${show(r)}`); };
const scatter = (m) => offset(near, (Math.random() * 2 - 1) * m, (Math.random() * 2 - 1) * m);

// ---------------------------------------------------------------- riders
class Rider {
  constructor(a, i) {
    Object.assign(this, a);
    this.i = i; this.pos = scatter(1500); this.goal = scatter(1500);
    this.held = new Map(); // orders this rider definitely holds, by our own ledger
    this.seen = new Set();
  }

  move() {
    const dN = (this.goal.lat - this.pos.lat) * 111320;
    const dE = (this.goal.lng - this.pos.lng) * 111320 * Math.cos((this.pos.lat * Math.PI) / 180);
    const d = Math.hypot(dN, dE);
    if (d <= STEP_M) { this.pos = this.goal; this.goal = scatter(1500); } else this.pos = offset(this.pos, (dN / d) * STEP_M, (dE / d) * STEP_M);
  }

  async pingLoop() {
    await sleep(Math.random() * 5000);
    while (running) {
      this.move();
      const r = await api.ping(this, this.pos);
      if (!ok(r)) problem('ping', r);
      await sleep(5000);
    }
  }

  async offerLoop() {
    await sleep(Math.random() * POLL_MS);
    while (running) {
      const list = await api.offers(this);
      await Promise.all(list.filter((o) => !this.seen.has(o.offer_id)).map((o) => this.consider(o)));
      await sleep(POLL_MS);
    }
  }

  async consider({ offer_id: offerId, order_id: orderId }) {
    this.seen.add(offerId);
    const o = orders.get(orderId);
    if (!o) { violations.push(`offer for unknown order ${orderId}`); return; }
    o.offeredAt ??= Date.now();
    if (HOSTILE && Math.random() < 0.02) { stats.ignored++; return; } // phone in pocket: must expire and move on
    await sleep(Math.random() * 1500);
    const calls = [[this, api.accept(this, offerId)]];
    if (HOSTILE && Math.random() < 0.3) { stats.doubleTaps++; calls.push([this, api.accept(this, offerId)]); }
    if (HOSTILE && Math.random() < 0.3) {
      stats.steals++;
      const thief = riders[(this.i + 1 + Math.floor(Math.random() * (riders.length - 1))) % riders.length];
      calls.push([thief, api.accept(thief, offerId)]);
    }
    const rs = await Promise.all(calls.map(async ([who, p]) => [who, await p]));
    for (const [who, r] of rs) {
      if (r.status >= 500 || r.status === 0) problem('accept', r);
      if (ok(r)) this.record(who, orderId, o);
    }
    if (o.winners.has(this.id)) this.deliver(orderId, o).catch((e) => problems.push(e.message));
    else stats.lateOrLost++;
  }

  record(who, orderId, o) {
    if (who !== this) stats.stealsWon++;
    o.assignedAt ??= Date.now();
    o.winners.add(who.id);
    if (o.winners.size > 1) violations.push(`order ${orderId} assigned to ${o.winners.size} riders`);
    who.held.set(orderId, true);
    who.peak = Math.max(who.peak ?? 0, who.held.size);
    if (who.held.size > CAPACITY) violations.push(`rider ${who.id} holds ${who.held.size}, capacity ${CAPACITY}`);
  }

  async deliver(orderId, o) {
    if (o.started) return;
    o.started = true;
    await sleep(2000 + Math.random() * 3000);
    let r = await api.setStatus(this, orderId, 'PICKED_UP');
    if (!ok(r)) return problem('PICKED_UP', r);
    await sleep(4000 + Math.random() * 6000);
    // Freed only as the DELIVERED call goes out, so the capacity ledger never over-counts.
    this.held.delete(orderId);
    r = await api.setStatus(this, orderId, 'DELIVERED');
    if (!ok(r)) return problem('DELIVERED', r);
    o.deliveredAt = Date.now();
  }
}
const riders = actors.riders.map((a, i) => new Rider(a, i));

// ---------------------------------------------------------------- orders
async function placeOrder(i) {
  await sleep((i / ORDERS) * WINDOW + Math.random() * 300);
  const customer = actors.customers[i % actors.customers.length];
  const restaurant = actors.restaurants[Math.floor(Math.random() * actors.restaurants.length)];
  const r = await api.createOrder(customer, restaurant, scatter(2500));
  if (!ok(r)) return problem('create order', r);
  const o = { id: r.json.id, customer, winners: new Set() };
  orders.set(o.id, o);
  const paid = await api.pay(r.json);
  if (!ok(paid)) return problem('payment', paid);
  let last;
  const accepted = await until(async () => ok(last = await api.setStatus(restaurant, o.id, 'ACCEPTED')), 5000);
  if (!accepted) return problem('ACCEPTED', last);
  await sleep(500 + Math.random() * 1500);
  const ready = await api.setStatus(restaurant, o.id, 'READY');
  if (!ok(ready)) return problem('READY', ready);
  o.readyAt = Date.now();
}

console.log(`${base}: ${ORDERS} orders over ${WINDOW / 1000} s, ${RIDERS} moving riders, capacity ${CAPACITY}${HOSTILE ? ', hostile riders on' : ''}`);
const started = Date.now();
await Promise.all(riders.map((r) => api.ping(r, r.pos)));
riders.forEach((r) => { r.pingLoop(); r.offerLoop(); });
const done = () => [...orders.values()].filter((o) => o.deliveredAt).length;
const ticker = setInterval(() => {
  const all = [...orders.values()];
  console.log(`${String(Math.round((Date.now() - started) / 1000)).padStart(4)} s  created ${all.length}  ready ${all.filter((o) => o.readyAt).length}  assigned ${all.filter((o) => o.winners.size).length}  delivered ${done()}  violations ${violations.length}`);
}, 10_000);
await Promise.all(Array.from({ length: ORDERS }, (_, i) => placeOrder(i)));
await until(() => done() >= orders.size, Number(opt.drain) * 1000, 500);
running = false;
clearInterval(ticker);

// ---------------------------------------------------------------- final audit against the server's own records
const queue = [...orders.values()];
let audited = 0;
await Promise.all(Array.from({ length: 20 }, async () => {
  for (let o = queue.pop(); o; o = queue.pop()) {
    const r = await api.getOrder(o.customer, o.id);
    const rid = contract.riderIdOf(r.json);
    if (rid) audited++;
    if (rid && o.winners.size && !o.winners.has(rid)) violations.push(`order ${o.id}: server names rider ${rid}, but another rider got the success`);
    if (o.deliveredAt && r.json?.status !== 'DELIVERED') violations.push(`order ${o.id} is ${r.json?.status} after delivery`);
  }
}));

const all = [...orders.values()];
const lat = (from, to) => all.filter((o) => o[from] && o[to]).map((o) => Math.max(0, o[to] - o[from]));
const line = (name, xs) => `${name.padEnd(24)} median ${percentile(xs, 50)} ms, 95% ${percentile(xs, 95)} ms, worst ${percentile(xs, 100)} ms`;
const undelivered = ORDERS - done();
const report = {
  base, orders: ORDERS, riders: RIDERS, seconds: Math.round((Date.now() - started) / 1000),
  delivered: done(), doubleAssignments: all.filter((o) => o.winners.size > 1).length,
  overCapacity: violations.filter((v) => v.includes('capacity')).length,
  peakHeld: Math.max(...riders.map((r) => r.peak ?? 0)), audited,
  readyToOffer: { p50: percentile(lat('readyAt', 'offeredAt'), 50), p95: percentile(lat('readyAt', 'offeredAt'), 95) },
  readyToAssigned: { p50: percentile(lat('readyAt', 'assignedAt'), 50), p95: percentile(lat('readyAt', 'assignedAt'), 95) },
  stats, violations, problems: problems.slice(0, 20), problemCount: problems.length, serverErrors: api.serverErrors.length,
};
console.log(`
Delivered                ${report.delivered} of ${ORDERS} in ${report.seconds} s
Double assignments       ${report.doubleAssignments}
Over-capacity events     ${report.overCapacity} (most held by one rider: ${report.peakHeld} of ${CAPACITY})
${line('READY to offer seen', lat('readyAt', 'offeredAt'))}
${line('READY to assigned', lat('readyAt', 'assignedAt'))}
Hostile traffic          ${stats.doubleTaps} double-taps, ${stats.steals} steal attempts (${stats.stealsWon} succeeded), ${stats.ignored} ignored offers
Server errors            ${report.serverErrors}
Other problems           ${problems.length}${problems.length ? `\n  ${problems.slice(0, 5).join('\n  ')}` : ''}${violations.length ? `\nVIOLATIONS\n  ${violations.slice(0, 10).join('\n  ')}` : ''}`);
if (opt.json) writeFileSync(opt.json, JSON.stringify(report, null, 2));
const pass = !violations.length && !undelivered && !api.serverErrors.length;
console.log(`\n${pass ? 'PASS' : 'FAIL'}`);
process.exit(pass ? 0 : 1);
