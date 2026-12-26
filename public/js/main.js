import { session } from './api.js';
import { opsView } from './admin.js';
import { welcomeView } from './auth.js';
import { orderView, ordersView, shopView } from './customer.js';
import { kitchenView, menuView } from './restaurant.js';
import { riderView, stopRiding } from './rider.js';
import { button, h, toast } from './ui.js';

const PAGES = {
  customer: [['#/', 'Order food', shopView], ['#/orders', 'My orders', ordersView]],
  restaurant: [['#/', 'Kitchen', kitchenView], ['#/menu', 'Menu and prices', menuView]],
  rider: [['#/', 'Deliveries', riderView]],
  admin: [['#/', 'Operations', opsView]],
};

let cleanup = () => {};
let turn = 0;

async function render() {
  const mine = ++turn;
  cleanup();
  cleanup = () => {};
  const user = session.user;
  const view = document.getElementById('view');
  const nav = document.getElementById('nav');
  const hash = location.hash || '#/';
  const pages = user ? PAGES[user.role] : [];

  nav.replaceChildren(
    ...pages.map(([href, label]) => h('a', { href, 'aria-current': href === hash ? 'page' : null }, label)),
    h('a', { href: '/docs' }, 'API docs'),
    ...(user ? [button(`Sign out (${user.role})`, async () => {
      stopRiding();
      session.user = null;
      if (location.hash === '#/' || !location.hash) await render();
      else location.hash = '#/';
    })] : []),
  );

  const screen = h('div');
  view.replaceChildren(screen);
  try {
    let done;
    if (!user) done = await welcomeView(screen, render);
    else if (user.role === 'customer' && hash.startsWith('#/order/')) done = await orderView(screen, hash.slice('#/order/'.length));
    else done = await (pages.find(([href]) => href === hash) ?? pages[0])[2](screen);
    // The person may have moved on while this screen was loading.
    if (mine === turn) cleanup = done ?? cleanup;
    else done?.();
  } catch (err) {
    toast(err.message);
    screen.replaceChildren(h('p', { class: 'error' }, err.message), button('Try again', render));
  }
}

window.addEventListener('hashchange', render);
void render();
