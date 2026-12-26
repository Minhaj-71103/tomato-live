import { api, session } from './api.js';
import { makeMap, stepToward } from './map.js';
import { badge, button, h, itemsLine, minutes, poll, renderOnChange, routeLine, rupees, shortId, statusBadge, statusWord, toast } from './ui.js';

export async function shopView(root) {
  const { restaurants } = await api('/api/restaurants');
  if (!restaurants.length) {
    root.append(h('h1', {}, 'No kitchens yet'), h('p', {}, 'Sign in as a restaurant and add dishes to the menu.'));
    return;
  }
  // The demo kitchen first: the demo rider starts next to it.
  restaurants.sort((a, b) => (b.name === 'Demo Kitchen') - (a.name === 'Demo Kitchen'));
  let restaurant;
  let drop;
  let map;
  let cart = new Map();
  /** Kept until the order goes through, so retrying after a network error cannot order twice. */
  let key = null;

  const menuBox = h('div', { class: 'panel' });
  const cartBox = h('div');
  const mapBox = h('div', { class: 'map', style: 'height:240px' });

  const change = (item, by) => {
    const quantity = Math.min(50, (cart.get(item.menu_item_id)?.quantity ?? 0) + by);
    if (quantity <= 0) cart.delete(item.menu_item_id);
    else cart.set(item.menu_item_id, { ...item, quantity });
    key = null;
    drawCart();
  };

  const placeOrder = async () => {
    key ??= crypto.randomUUID();
    const order = await api('/api/orders', {
      method: 'POST',
      headers: { 'idempotency-key': key },
      body: { restaurant_id: restaurant.id, items: [...cart.values()].map((i) => ({ menu_item_id: i.menu_item_id, quantity: i.quantity })), drop },
    });
    location.hash = `#/order/${order.id}`;
  };

  function drawCart() {
    const lines = [...cart.values()];
    const total = lines.reduce((sum, i) => sum + i.price * i.quantity, 0);
    cartBox.replaceChildren(
      h('h2', {}, 'Your cart'),
      lines.length ? h('ul', { class: 'list' }, lines.map((i) => h('li', {},
        h('span', {}, i.name),
        h('span', { class: 'row' },
          button('−', () => change(i, -1), { class: 'plain', 'aria-label': `One less ${i.name}` }),
          h('span', {}, String(i.quantity)),
          button('+', () => change(i, 1), { class: 'plain', 'aria-label': `One more ${i.name}` }),
          h('span', { class: 'price' }, rupees(i.price * i.quantity))))))
        : h('p', { class: 'muted' }, 'Add a dish from the menu.'),
      h('div', { class: 'row' }, h('strong', {}, `Total ${rupees(total)}`), button('Place order', placeOrder, { disabled: !lines.length })));
  }

  async function choose(id) {
    restaurant = restaurants.find((r) => r.id === id);
    cart = new Map();
    key = null;
    drop = stepToward(restaurant, { lat: restaurant.lat + 0.02, lng: restaurant.lng + 0.02 }, 1800);
    map.set('kitchen', restaurant);
    map.set('home', drop);
    map.fit();
    const { items } = await api(`/api/restaurants/${restaurant.id}/menu`);
    if (restaurant.id !== id) return;
    menuBox.replaceChildren(h('h2', {}, `${restaurant.name} menu`), h('ul', { class: 'list' }, items.map((item) => h('li', {},
      h('span', {}, item.name),
      h('span', { class: 'row' }, h('span', { class: 'price' }, rupees(item.price)), button('Add', () => change(item, 1), { class: 'plain', 'aria-label': `Add ${item.name}` }))))));
    drawCart();
  }

  const picker = h('select', { onchange: () => choose(picker.value).catch((err) => toast(err.message)) },
    restaurants.map((r) => h('option', { value: r.id }, r.name)));
  root.append(h('h1', {}, 'What would you like to eat?'), h('div', { class: 'split' },
    h('div', {}, h('label', {}, 'Restaurant', picker), menuBox),
    h('div', { class: 'panel' }, cartBox, h('h3', {}, 'Deliver to'), mapBox, h('p', { class: 'muted' }, 'Click the map to move your delivery point (H). K is the kitchen.'))));
  map = makeMap(mapBox, restaurants[0], { onClick: (p) => { drop = p; key = null; map.set('home', p); } });
  await choose(restaurants[0].id);
  return () => map.remove();
}

export async function ordersView(root) {
  const list = h('div', { class: 'panel' });
  root.append(h('h1', {}, 'My orders'), list);
  const draw = renderOnChange(list, (orders) => orders.length
    ? h('ul', { class: 'list' }, orders.map((o) => h('li', {},
      h('div', {}, h('a', { href: `#/order/${o.id}` }, `Order ${shortId(o.id)}`), h('div', { class: 'muted' }, o.items)),
      h('span', { class: 'row' }, statusBadge(o), h('span', { class: 'price' }, rupees(o.total))))))
    : h('p', {}, 'No orders yet. ', h('a', { href: '#/' }, 'Order food')));
  return poll(async () => {
    const { orders } = await api('/api/orders');
    // Only the fields shown: ETAs change every second and would redraw the list each time.
    draw(orders.map((o) => ({ id: o.id, status: o.status, total: o.total, items: itemsLine(o) })));
  }, 5000);
}

export async function orderView(root, id) {
  const first = await api(`/api/orders/${encodeURIComponent(id)}`);
  let order = first;
  const head = h('div', { class: 'panel' });
  const live = h('div');
  const mapBox = h('div', { class: 'map' });
  const chat = h('div', { class: 'chat', 'aria-live': 'polite' });
  const question = h('input', { placeholder: 'Ask about this order', maxlength: 1000, 'aria-label': 'Your question', required: true });

  const ask = async (text) => {
    chat.append(h('p', { class: 'me' }, text));
    const reply = await api('/api/support/ask', { method: 'POST', body: { question: text, order_id: order.id } });
    chat.append(h('p', {}, reply.answer));
    chat.scrollTop = chat.scrollHeight;
  };

  root.append(h('h1', {}, `Order ${shortId(order.id)}`), head, h('div', { class: 'split' },
    h('div', { class: 'panel' }, live, mapBox, h('p', { class: 'muted' }, 'K kitchen, H you, R your rider.')),
    h('div', { class: 'panel' }, h('h2', {}, 'Help with this order'), chat,
      h('div', { class: 'row', style: 'justify-content:flex-start;margin-bottom:.6rem' },
        ['Where is my order?', 'Why is it late?'].map((q) => button(q, () => ask(q), { class: 'plain' }))),
      h('form', { class: 'ask', onsubmit: (e) => { e.preventDefault(); const text = question.value.trim(); question.value = ''; if (text) ask(text).catch((err) => toast(err.message)); } },
        question, h('button', { type: 'submit' }, 'Ask')))));

  const map = makeMap(mapBox, order.pickup);
  map.set('kitchen', order.pickup);
  map.set('home', order.drop);
  map.fit();

  const drawHead = renderOnChange(head, (o) => [
    h('div', { class: 'row' }, h('span', {}, o.items), h('strong', { class: 'price' }, rupees(o.total))),
    routeLine(o),
    h('div', { class: 'row' },
      h('span', {}, o.status === 'CANCELLED' ? badge('Cancelled', 'bad') : o.payment_status === 'PAID' ? badge('Paid', 'good') : badge(`Payment ${o.payment_status.toLowerCase().replace('_', ' ')}`, 'warn')),
      h('span', { class: 'row' },
        o.status === 'PLACED' && o.payment_status !== 'PAID' && button(`Pay ${rupees(o.total)}`, async () => {
          await api('/api/payments/mock/pay', { method: 'POST', body: { order_id: o.id } });
          await refresh();
        }, { class: 'go' }),
        o.status === 'PLACED' && button('Cancel order', async () => {
          await api(`/api/orders/${o.id}/status`, { method: 'POST', body: { status: 'CANCELLED' } });
          await refresh();
        }, { class: 'plain' }))),
  ]);

  const show = (state) => {
    order = { ...order, ...state };
    drawHead({ items: itemsLine(order), total: order.total, status: order.status, payment_status: order.payment_status, rider_id: order.rider_id, id: order.id });
    const waiting = order.status === 'READY' && !order.rider_id;
    live.replaceChildren(
      h('div', { class: 'muted' }, waiting ? 'Looking for a rider' : statusWord(order.status)),
      h('div', { class: 'eta' }, order.status === 'DELIVERED' ? 'Delivered' : order.status === 'CANCELLED' ? 'Cancelled' : minutes(order.eta_seconds)),
      h('p', { class: 'muted' }, ['DELIVERED', 'CANCELLED'].includes(order.status) ? '' : 'Estimated time to your door'));
    map.set('rider', order.riderAt);
  };

  async function refresh() {
    const o = await api(`/api/orders/${order.id}`);
    show(o);
  }

  show(first);
  // EventSource cannot send headers, so the token goes in the address. It reconnects by itself.
  const stream = new EventSource(`/api/orders/${order.id}/track?token=${encodeURIComponent(session.user.token)}`);
  const onEvent = (e) => {
    const data = JSON.parse(e.data);
    const firstSight = !order.riderAt && data.rider?.lat != null;
    show({
      status: data.status,
      payment_status: data.payment_status,
      rider_id: data.rider?.id ?? null,
      riderAt: data.status === 'DELIVERED' || data.status === 'CANCELLED' ? null : data.rider,
      eta_seconds: data.eta_seconds,
    });
    if (firstSight) map.fit();
    // The stream has nothing more to say; without this the browser would keep reconnecting.
    if (data.status === 'DELIVERED' || data.status === 'CANCELLED') stream.close();
  };
  for (const type of ['snapshot', 'status', 'dispatch', 'location', 'eta']) stream.addEventListener(type, onEvent);
  // A payment does not change the status, so it is also checked now and then.
  const stop = poll(async () => { if (order.payment_status === 'PENDING' && order.status === 'PLACED') await refresh(); }, 4000);

  return () => {
    stream.close();
    stop();
    map.remove();
  };
}
