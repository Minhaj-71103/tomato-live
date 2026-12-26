import { api, session } from './api.js';
import { badge, button, h, itemsLine, poll, renderOnChange, rupees, shortId, statusBadge, toast } from './ui.js';

export async function kitchenView(root) {
  const board = h('div', { class: 'columns' });
  const past = h('div', { class: 'panel' });
  root.append(h('h1', {}, 'Kitchen'), board, h('h2', {}, 'Finished'), past);

  const move = (o, status) => async () => {
    await api(`/api/orders/${o.id}/status`, { method: 'POST', body: { status } });
    await load();
  };

  const card = (o) => h('div', { class: 'panel' },
    h('div', { class: 'row' }, h('strong', {}, `Order ${shortId(o.id)}`), h('span', { class: 'price' }, rupees(o.total))),
    h('p', {}, o.items),
    h('p', {}, o.payment_status === 'PAID' ? badge('Paid', 'good') : badge('Waiting for payment', 'warn'),
      o.status === 'READY' && [' ', o.rider_id ? badge('Rider on the way', 'good') : badge('Finding a rider', 'warn')]),
    h('div', { class: 'row' },
      o.status === 'PLACED' && button('Accept order', move(o, 'ACCEPTED'), { class: 'go', disabled: o.payment_status !== 'PAID' }),
      o.status === 'ACCEPTED' && button('Food is ready', move(o, 'READY'), { class: 'go' }),
      button('Cancel', move(o, 'CANCELLED'), { class: 'plain' })));

  const column = (title, orders, empty) => h('section', {}, h('h2', {}, `${title} (${orders.length})`), orders.length ? orders.map(card) : h('p', { class: 'muted' }, empty));

  const drawBoard = renderOnChange(board, (orders) => [
    column('New', orders.filter((o) => o.status === 'PLACED'), 'New orders appear here.'),
    column('Cooking', orders.filter((o) => o.status === 'ACCEPTED'), 'Accept an order to start cooking.'),
    column('Waiting for pickup', orders.filter((o) => o.status === 'READY'), 'Ready food waits here for its rider.'),
  ]);
  const drawPast = renderOnChange(past, (orders) => orders.length
    ? h('ul', { class: 'list' }, orders.map((o) => h('li', {}, h('span', {}, `${shortId(o.id)}: ${o.items}`), h('span', { class: 'row' }, statusBadge(o), h('span', { class: 'price' }, rupees(o.total))))))
    : h('p', { class: 'muted' }, 'Nothing yet.'));

  async function load() {
    const { orders } = await api('/api/orders');
    const rows = orders.map((o) => ({ id: o.id, status: o.status, payment_status: o.payment_status, rider_id: o.rider_id, total: o.total, items: itemsLine(o) }));
    drawBoard(rows.filter((o) => ['PLACED', 'ACCEPTED', 'READY'].includes(o.status)));
    drawPast(rows.filter((o) => ['PICKED_UP', 'DELIVERED', 'CANCELLED'].includes(o.status)).slice(0, 10));
  }
  return poll(load, 3000);
}

export async function menuView(root) {
  const id = session.user.id;
  const { items } = await api(`/api/restaurants/${id}/menu`);
  const rows = h('div');

  const addRow = (item = { name: '', price: '' }) => {
    const row = h('div', { class: 'menu-row' },
      h('input', { value: item.name, placeholder: 'Dish name', maxlength: 200, 'aria-label': 'Dish name' }),
      h('input', { value: item.price, placeholder: 'Price ₹', type: 'number', min: 0, max: 100000, 'aria-label': 'Price in rupees' }),
      button('Remove', () => row.remove(), { class: 'plain' }));
    rows.append(row);
  };
  items.forEach(addRow);
  if (!items.length) addRow();

  const save = async () => {
    const list = [...rows.children]
      .map((row) => { const [name, price] = row.querySelectorAll('input'); return { name: name.value.trim(), price: price.value }; })
      .filter((i) => i.name || i.price !== '');
    if (list.some((i) => !i.name || i.price === '')) throw new Error('Every dish needs a name and a price.');
    await api(`/api/restaurants/${id}/menu`, { method: 'PUT', body: { items: list.map((i) => ({ name: i.name, price: Number(i.price) })) } });
    toast('Menu saved');
  };

  root.append(h('h1', {}, 'Menu and prices'), h('div', { class: 'panel' }, rows,
    h('div', { class: 'row' }, button('Add a dish', () => addRow(), { class: 'plain' }), button('Save menu', save))));
}
