import { sleep, freshZone, offset, ok, show, until } from './client.mjs';

/** One test's private world: its own map zone, actors, pinging riders and streams. */
export class Scene {
  constructor(api) { this.api = api; this.near = freshZone(); this.timers = []; this.streams = []; }

  async setup({ riders = 0, restaurants = 1, customers = 1, capacity = 2 } = {}) {
    const a = await this.api.actors({ riders, restaurants, customers, near: this.near, capacity });
    Object.assign(this, { riders: a.riders ?? [], restaurants: a.restaurants ?? [], customers: a.customers ?? [] });
    this.dropoff = offset(this.near, 1500, 0);
    return this;
  }

  get rest() { return this.restaurants[0]; }
  get cust() { return this.customers[0]; }

  /** Put a rider at a position and keep pinging every 5 s, as the brief says riders do. */
  async online(rider, pos) {
    rider.pos = pos;
    const r = await this.api.ping(rider, pos);
    if (!ok(r)) throw new Error(`rider location ping gave ${show(r)}`);
    this.silent(rider);
    rider.timer = setInterval(() => this.api.ping(rider, rider.pos), 5000);
    this.timers.push(rider.timer);
  }

  silent(rider) { clearInterval(rider.timer); }

  async order() {
    const r = await this.api.createOrder(this.cust, this.rest, this.dropoff);
    if (!ok(r)) throw new Error(`POST /api/orders gave ${show(r)}`);
    return r.json.order ?? r.json;
  }

  async must(promise, what) {
    const r = await promise;
    if (!ok(r)) throw new Error(`${what} gave ${show(r)}`);
    return r;
  }

  async status(order) {
    const r = await this.api.getOrder(this.cust, order.id);
    return (r.json?.order ?? r.json)?.status;
  }

  async accepted(order) {
    order ??= await this.order();
    await this.must(this.api.pay(order), 'signed payment webhook');
    // Allow for a backend that settles the payment, or accepts the order, just after the 200.
    const done = await until(async () => {
      if ((await this.status(order)) === 'ACCEPTED') return true;
      this.last = await this.api.setStatus(this.rest, order.id, 'ACCEPTED');
      return ok(this.last);
    }, 3000);
    if (!done) throw new Error(`restaurant accepting a paid order gave ${show(this.last)}`);
    return order;
  }

  async ready(order) {
    order = await this.accepted(order);
    await this.must(this.api.setStatus(this.rest, order.id, 'READY'), 'restaurant marking READY');
    order.readyAt = Date.now();
    return order;
  }

  offerFor(rider, order, ms = 6000) {
    return until(async () => (await this.api.offers(rider)).find((o) => o.order_id === order.id), ms);
  }

  async assigned(rider, order) {
    order = await this.ready(order);
    const offer = await this.offerFor(rider, order);
    if (!offer) throw new Error('no offer reached the only nearby rider within 6 s of READY');
    await this.must(this.api.accept(rider, offer.offer_id), 'rider accepting the offer');
    order.offerId = offer.offer_id;
    return order;
  }

  async track(actor, order) {
    const s = await this.api.track(actor, order.id);
    this.streams.push(s);
    return s;
  }

  async close() {
    this.timers.forEach(clearInterval);
    this.streams.forEach((s) => s.close());
    await sleep(0);
  }
}
