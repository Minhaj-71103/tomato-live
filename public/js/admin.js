import { api } from './api.js';
import { h, itemsLine, poll, renderOnChange, rupees, shortId, statusBadge } from './ui.js';

export async function opsView(root) {
  const figures = h('div', { class: 'panel' });
  const delays = h('div', { class: 'panel' });
  const recent = h('div', { class: 'panel' });
  root.append(h('h1', {}, 'Operations'), figures, h('h2', {}, 'Late orders'), delays, h('h2', {}, 'Latest orders'), recent);

  const figure = (value, label) => h('div', {}, h('strong', {}, String(value)), h('span', { class: 'muted' }, label));
  const drawFigures = renderOnChange(figures, (c) => h('div', { class: 'figures' },
    figure(c.orders_assigned, 'orders given to a rider'),
    figure(c.orders_waiting, 'waiting for a rider'),
    figure(c.orders_with_two_riders, 'orders with two riders'),
    figure(c.riders_over_capacity, 'riders over capacity')));
  const drawDelays = renderOnChange(delays, (rows) => rows.length
    ? h('ul', { class: 'list' }, rows.map((o) => h('li', {}, h('div', {}, h('strong', {}, shortId(o.order_id)), h('div', { class: 'muted' }, o.explanation)), h('span', { class: 'badge bad' }, o.reason.replaceAll('_', ' ').toLowerCase()))))
    : h('p', { class: 'muted' }, 'No order is late.'));
  const drawRecent = renderOnChange(recent, (rows) => rows.length
    ? h('ul', { class: 'list' }, rows.map((o) => h('li', {}, h('span', {}, `${shortId(o.id)}: ${o.items}`), h('span', { class: 'row' }, statusBadge(o), h('span', { class: 'price' }, rupees(o.total))))))
    : h('p', { class: 'muted' }, 'No orders yet.'));

  return poll(async () => {
    const [check, late, { orders }] = await Promise.all([api('/api/ops/integrity'), api('/api/ops/delays'), api('/api/orders')]);
    drawFigures(check);
    drawDelays(late.orders.slice(0, 30).map(({ order_id, explanation, reason }) => ({ order_id, explanation, reason })));
    drawRecent(orders.slice(0, 15).map((o) => ({ id: o.id, status: o.status, total: o.total, items: itemsLine(o) })));
  }, 5000);
}
