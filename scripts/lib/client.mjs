import { createHmac, randomUUID } from 'node:crypto';
import { contract } from '../contract.mjs';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uuid = randomUUID;
export const ok = (r) => r.status >= 200 && r.status < 300;
export const rejected = (r) => r.status >= 400 && r.status < 500;

/** Move a point by metres north / east. */
export const offset = (p, north, east) => ({
  lat: p.lat + north / 111320,
  lng: p.lng + east / (111320 * Math.cos((p.lat * Math.PI) / 180)),
});

/** A fresh patch of map per test, so parallel tests never share riders. */
export const freshZone = () => ({
  lat: +(8 + Math.random() * 24).toFixed(5),
  lng: +(70 + Math.random() * 18).toFixed(5),
});

export function sign(raw, secret, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
}

export class Api {
  constructor(base, { secret = 'whsec_aiopen_r2_test', timeoutMs = 15000 } = {}) {
    // Several comma-separated servers are treated as one service, like a load balancer would.
    this.bases = base.split(',').map((b) => b.trim().replace(/\/+$/, ''));
    this.secret = secret;
    this.timeoutMs = timeoutMs;
    this.errors = []; // every 4xx body seen, for the "one error format" check
    this.serverErrors = []; // every 5xx seen, for the "never 500" check
  }

  get base() { return this.bases[Math.floor(Math.random() * this.bases.length)]; }

  async call(method, path, { token, body, raw, headers = {} } = {}) {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    if (payload !== undefined) h['content-type'] ??= 'application/json';
    const started = performance.now();
    let res;
    try {
      const r = await fetch(this.base + path, {
        method, headers: h, body: payload, signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      res = { status: r.status, text, json, headers: r.headers };
    } catch (e) {
      res = { status: 0, text: String(e.cause?.code ?? e.message), json: null, headers: new Headers() };
    }
    res.ms = performance.now() - started;
    res.label = `${method} ${path}`;
    if (rejected(res)) this.errors.push(res);
    if (res.status >= 500 || res.status === 0) this.serverErrors.push(res);
    return res;
  }

  // ---- hooks fixed by the brief ----
  async actors({ riders = 0, restaurants = 0, customers = 0, near, capacity = 2 }) {
    const r = await this.call('POST', '/api/eval/actors', {
      body: { riders, restaurants, customers, near, rider_capacity: capacity },
    });
    if (!ok(r)) throw new Error(`POST /api/eval/actors gave ${show(r)}`);
    return r.json;
  }

  webhook(event, { t, secret = this.secret, signature, raw = JSON.stringify(event) } = {}) {
    return this.call('POST', '/api/payments/webhook', {
      raw, headers: { 'x-signature': signature ?? sign(raw, secret, t) },
    });
  }

  createOrder(customer, restaurant, dropoff, { key = uuid(), body } = {}) {
    return this.call('POST', '/api/orders', {
      token: customer.token,
      headers: key ? { 'idempotency-key': key } : {},
      body: body ?? contract.orderBody({ restaurantId: restaurant.id, dropoff }),
    });
  }

  getOrder(actor, id) { return this.call('GET', `/api/orders/${id}`, { token: actor.token }); }

  setStatus(actor, id, status) {
    return this.call('POST', `/api/orders/${id}/status`, { token: actor?.token, body: contract.statusBody(status) });
  }

  ping(rider, pos, as = rider) {
    return this.call('POST', `/api/riders/${rider.id}/location`, { token: as?.token, body: contract.locationBody(pos) });
  }

  async offers(rider) {
    const r = await this.call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    return Array.isArray(r.json?.offers) ? r.json.offers : [];
  }

  accept(rider, offerId, as = rider) {
    return this.call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, { token: as?.token, body: {} });
  }

  ask(actor, orderId, question) {
    return this.call('POST', '/api/support/ask', { token: actor?.token, body: contract.supportBody({ orderId, question }) });
  }

  payEvent(order, extra = {}) {
    return { id: `evt_${uuid()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total, ...extra } };
  }

  pay(order) { return this.webhook(this.payEvent(order)); }

  /** Server-sent events reader. Collects parsed events with arrival times. */
  async track(actor, orderId) {
    const ctl = new AbortController();
    // Headers must arrive promptly, even before the first event.
    const slow = setTimeout(() => ctl.abort(new Error('tracking stream sent no response headers within 8 s')), 8000);
    const r = await fetch(`${this.base}/api/orders/${orderId}/track`, {
      headers: { accept: 'text/event-stream', ...(actor ? { authorization: `Bearer ${actor.token}` } : {}) },
      signal: ctl.signal,
    }).finally(() => clearTimeout(slow));
    const stream = {
      status: r.status, type: r.headers.get('content-type') ?? '', events: [], ended: false,
      close: () => ctl.abort(),
    };
    if (!r.ok) { stream.text = await r.text(); ctl.abort(); return stream; }
    (async () => {
      const dec = new TextDecoder();
      let buf = '';
      try {
        for await (const chunk of r.body) {
          buf = (buf + dec.decode(chunk, { stream: true })).replace(/\r\n/g, '\n');
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const lines = buf.slice(0, i).split('\n');
            buf = buf.slice(i + 2);
            const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
            if (!data) continue; // heartbeat comment
            let json = null;
            try { json = JSON.parse(data); } catch { /* keep raw */ }
            stream.events.push({
              at: Date.now(), data, json,
              event: lines.find((l) => l.startsWith('event:'))?.slice(6).trim() ?? 'message',
            });
          }
        }
      } catch { /* aborted */ }
      stream.ended = true;
    })();
    return stream;
  }
}

export const show = (r) => `HTTP ${r.status} ${String(r.text ?? '').slice(0, 160)}`;

/** Poll until fn returns something truthy; null on timeout. */
export async function until(fn, ms, every = 300) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= end) return null;
    await sleep(every);
  }
}

/** Depth-first search for the first key matching re whose value passes test. */
export function findKey(obj, re, test = (v) => v !== null && v !== undefined) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const [k, v] of Object.entries(obj)) if (re.test(k) && test(v)) return { key: k, value: v };
  for (const v of Object.values(obj)) {
    const hit = findKey(v, re, test);
    if (hit) return hit;
  }
  return undefined;
}

/** ETA in seconds from whatever shape the event uses. */
export function etaSeconds(json, now = Date.now()) {
  const hit = findKey(json, /eta/i, (v) => typeof v === 'number' || (typeof v === 'string' && v !== ''));
  if (!hit) return undefined;
  const { key, value } = hit;
  if (typeof value === 'string' && Number.isNaN(Number(value))) {
    const t = Date.parse(value);
    return Number.isNaN(t) ? undefined : (t - now) / 1000;
  }
  const n = Number(value);
  if (/min/i.test(key)) return n * 60;
  if (/ms$|milli/i.test(key)) return n / 1000;
  return n; // eta_seconds, or a bare "eta" read as seconds
}

export function percentile(list, p) {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}
