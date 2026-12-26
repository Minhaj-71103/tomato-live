import { api, session } from './api.js';
import { makeMap } from './map.js';
import { button, h, routeLine, toast } from './ui.js';

const DEMO_PASSWORD = 'tomato-demo-2026'; // public demo logins, listed in the README
const CITY = { lat: 12.9716, lng: 77.5946 };

export async function welcomeView(root, refresh) {
  const { demo } = await api('/api/web/config');
  let map;

  const signIn = async (email, password) => {
    const user = await api('/api/auth/login', { method: 'POST', body: { email, password } });
    session.user = user;
    await refresh();
  };

  const field = (label, props) => h('label', {}, label, h('input', { required: true, ...props }));
  const email = h('input', { type: 'email', required: true, autocomplete: 'username' });
  const password = h('input', { type: 'password', required: true, autocomplete: 'current-password' });
  const loginForm = h('form', {
    onsubmit: (e) => {
      e.preventDefault();
      signIn(email.value, password.value).catch((err) => toast(err.message));
    },
  }, h('label', {}, 'Email', email), h('label', {}, 'Password', password), h('button', { type: 'submit' }, 'Sign in'));

  let point = CITY;
  const role = h('select', {}, ['customer', 'restaurant', 'rider'].map((r) => h('option', { value: r }, r[0].toUpperCase() + r.slice(1))));
  const name = field('Name', { maxlength: 100 });
  const newEmail = field('Email', { type: 'email' });
  const newPassword = field('Password (8 characters or more)', { type: 'password', minlength: 8, autocomplete: 'new-password' });
  const mapBox = h('div', { class: 'map', style: 'height:220px' });
  const registerForm = h('form', {
    onsubmit: (e) => {
      e.preventDefault();
      const value = (label) => label.querySelector('input').value;
      api('/api/auth/register', { method: 'POST', body: { role: role.value, name: value(name), email: value(newEmail), password: value(newPassword), location: point } })
        .then(async (user) => {
          session.user = user;
          await refresh();
        })
        .catch((err) => toast(err.message));
    },
  }, h('label', {}, 'I am a', role), name, newEmail, newPassword,
    h('p', { class: 'muted' }, 'Click the map to set your address or kitchen.'), mapBox,
    h('button', { type: 'submit' }, 'Create account'));

  const register = h('details', {
    ontoggle: () => {
      if (!register.open || map) return;
      map = makeMap(mapBox, CITY, { onClick: (p) => { point = p; map.set('home', p); } });
      map.set('home', point);
    },
  }, h('summary', {}, 'Create a new account'), registerForm);

  root.append(h('div', { class: 'hero' },
    h('div', {},
      h('h1', {}, 'From the kitchen to your door, watched all the way'),
      h('p', {}, 'Order food, cook it, carry it and track it. One order, seen live by everyone who handles it.'),
      routeLine({ status: 'PICKED_UP', payment_status: 'PAID', rider_id: 'sample' }),
      demo && h('p', { class: 'muted' }, 'To see a whole delivery, open this page in three tabs and sign in as customer, restaurant and rider.')),
    h('div', { class: 'panel' },
      demo && [h('h2', {}, 'Try a demo account'), h('div', { class: 'roles' },
        ['customer', 'restaurant', 'rider', 'admin'].map((r) => button(r[0].toUpperCase() + r.slice(1), () => signIn(`${r}@demo.tomato.live`, DEMO_PASSWORD), { class: r === 'customer' ? '' : 'plain' })))],
      h('h2', {}, 'Sign in'), loginForm, h('hr'), register)));
  return () => map?.remove();
}
