import { api, session } from './api.js';
import { makeMap, stepToward } from './map.js';
import { button, h, itemsLine, poll, renderOnChange, rupees, shortId, statusWord, toast } from './ui.js';

const PING_MS = 5000; // the rate the brief expects
const DRIVE_METRES = 250; // per ping while the simulated ride is on

/**
 * The ride lives outside the screen, so pings continue when the rider looks at another page.
 * A Web Worker keeps time because browsers slow down ordinary timers in hidden tabs.
 */
const ride = { online: false, gps: false, drive: true, position: null, sent: false, ticker: null, watch: null, stops: [], onMove: () => {} };

async function ping() {
  if (!ride.online || !ride.position) return;
  const id = session.user?.id;
  if (!id) return stopRiding();
  // The server can plan a route only once it knows where the rider is.
  if (!ride.gps && ride.drive && ride.sent) {
    ride.stops = (await api(`/api/riders/${id}/route`).catch(() => ({ stops: [] }))).stops;
    if (ride.stops[0]) ride.position = stepToward(ride.position, ride.stops[0], DRIVE_METRES);
  }
  if (!ride.online) return;
  await api(`/api/riders/${id}/location`, { method: 'POST', body: { lat: ride.position.lat, lng: ride.position.lng } });
  ride.sent = true;
  ride.onMove();
}

export function stopRiding() {
  ride.online = false;
  ride.ticker?.terminate();
  ride.ticker = null;
  if (ride.watch !== null) navigator.geolocation.clearWatch(ride.watch);
  ride.watch = null;
  ride.position = null;
  ride.sent = false;
}

function startRiding() {
  ride.online = true;
  const code = `setInterval(() => postMessage(0), ${PING_MS})`;
  ride.ticker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
  ride.ticker.onmessage = () => ping().catch((err) => toast(err.message));
  if (ride.gps) {
    ride.watch = navigator.geolocation.watchPosition(
      (p) => { ride.position = { lat: p.coords.latitude, lng: p.coords.longitude }; },
      () => toast('Location is blocked. Turn off "Use my phone’s GPS" to simulate the ride.'));
  }
  return ping();
}

export async function riderView(root) {
  const id = session.user.id;
  const [me, { restaurants }] = await Promise.all([api(`/api/riders/${id}`), api('/api/restaurants')]);
  const home = restaurants.find((r) => r.name === 'Demo Kitchen') ?? restaurants[0] ?? { lat: 12.9716, lng: 77.5946 };
  ride.position ??= me.location ?? { lat: home.lat + 0.004, lng: home.lng + 0.003 };

  const controls = h('div', { class: 'panel' });
  const offersBox = h('div');
  const activeBox = h('div');
  const mapBox = h('div', { class: 'map' });
  root.append(h('h1', {}, 'Deliveries'), h('div', { class: 'split' },
    h('div', {}, controls, offersBox, activeBox),
    h('div', { class: 'panel' }, mapBox, h('p', { class: 'muted' }, 'R is you, K the pickup, H the drop. While offline or simulating, click the map to move.'))));
  const map = makeMap(mapBox, ride.position, { onClick: (p) => { if (ride.gps) return; ride.position = p; map.set('rider', p); ping().catch((err) => toast(err.message)); } });
  map.set('rider', ride.position);

  const toggle = (label, key, disabled) => h('label', {}, h('input', { type: 'checkbox', style: 'width:auto;margin-right:.5rem', checked: ride[key], disabled, onchange: (e) => { ride[key] = e.target.checked; drawControls(); } }), label);
  function drawControls() {
    controls.replaceChildren(
      h('div', { class: 'row' }, h('h2', {}, ride.online ? 'You are online' : 'You are offline'),
        ride.online
          ? button('Go offline', () => { stopRiding(); ride.position = me.location ?? home; drawControls(); toast('No more pings. The server marks you offline after 60 seconds.'); }, { class: 'plain' })
          : button('Go online', async () => { await startRiding(); drawControls(); await load(); }, { class: 'go' })),
      toggle('Use my phone’s GPS', 'gps', ride.online),
      !ride.gps && toggle('Simulate the ride toward the next stop (faster than real life)', 'drive', false));
  }
  drawControls();

  const act = (path, body) => async () => {
    await api(path, { method: 'POST', body });
    await load();
  };

  const drawOffers = renderOnChange(offersBox, (offers) => offers.map((o) => h('div', { class: 'panel offer' },
    h('div', { class: 'row' }, h('h2', {}, `New delivery ${shortId(o.order_id)}`), h('strong', { 'data-expires': o.expires_at }, '')),
    h('p', {}, `${(o.distance_m / 1000).toFixed(1)} km to pickup. Order value ${rupees(o.total)}.`, o.batched_with ? ' Same route as your current order.' : ''),
    h('div', { class: 'row' },
      button('Accept', act(`/api/riders/${id}/offers/${o.offer_id}/accept`), { class: 'go' }),
      button('Reject', act(`/api/riders/${id}/offers/${o.offer_id}/reject`), { class: 'plain' })))));

  const drawActive = renderOnChange(activeBox, ({ orders, online }) => orders.length
    ? orders.map((o) => h('div', { class: 'panel' },
      h('div', { class: 'row' }, h('h2', {}, `Order ${shortId(o.id)}`), h('span', {}, statusWord(o.status))),
      h('p', {}, o.items),
      o.status === 'READY'
        ? button('Picked up', act(`/api/orders/${o.id}/status`, { status: 'PICKED_UP' }))
        : button('Delivered', act(`/api/orders/${o.id}/status`, { status: 'DELIVERED' }), { class: 'go' })))
    : h('p', { class: 'muted' }, online ? 'Waiting for a delivery offer.' : 'Go online to receive delivery offers.'));

  async function load() {
    const [{ offers }, { orders }] = await Promise.all([api(`/api/riders/${id}/offers`), api('/api/orders')]);
    drawOffers(offers.map(({ offer_id, order_id, expires_at, distance_m, total, batched_with }) => ({ offer_id, order_id, expires_at, distance_m, total, batched_with })));
    const active = orders.filter((o) => o.status === 'READY' || o.status === 'PICKED_UP');
    drawActive({ online: ride.online, orders: active.map((o) => ({ id: o.id, status: o.status, items: itemsLine(o) })) });
    const next = active.find((o) => o.status === 'PICKED_UP') ?? active[0];
    map.set('kitchen', next && next.status === 'READY' ? next.pickup : null);
    map.set('home', next ? next.drop : null);
  }

  ride.onMove = () => map.set('rider', ride.position);
  const stop = poll(load, 2000);
  const countdown = setInterval(() => {
    for (const el of offersBox.querySelectorAll('[data-expires]')) {
      el.textContent = `${Math.max(0, Math.ceil((Date.parse(el.dataset.expires) - Date.now()) / 1000))}s to accept`;
    }
  }, 250);

  return () => {
    stop();
    clearInterval(countdown);
    ride.onMove = () => {};
    map.remove();
  };
}
