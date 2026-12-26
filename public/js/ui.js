/**
 * Builds elements. Text is always added as text nodes, never as HTML, so a restaurant or dish
 * named "<img onerror=...>" shows as those characters and runs nothing.
 */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export function toast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.textContent = ''), 4500);
}

/** A button that is disabled while its action runs, so a double click sends one request. */
export function button(label, action, props = {}) {
  return h('button', {
    type: 'button',
    ...props,
    onclick: async (event) => {
      const el = event.currentTarget;
      el.disabled = true;
      try {
        await action();
      } catch (err) {
        toast(err.message);
      } finally {
        el.disabled = false;
      }
    },
  }, label);
}

export const rupees = (n) => `₹${Number(n).toLocaleString('en-IN')}`;
export const shortId = (id) => `#${id.slice(0, 6).toUpperCase()}`;
export const minutes = (seconds) => (seconds === null || seconds === undefined ? '–' : seconds === 0 ? '0 min' : `${Math.max(1, Math.round(seconds / 60))} min`);

const WORDS = { PLACED: 'Placed', ACCEPTED: 'Cooking', READY: 'Food ready', PICKED_UP: 'On the way', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };
export const statusWord = (s) => WORDS[s] ?? s;
export const badge = (text, tone = '') => h('span', { class: `badge ${tone}` }, text);
export const statusBadge = (o) => badge(statusWord(o.status), o.status === 'DELIVERED' ? 'good' : o.status === 'CANCELLED' ? 'bad' : 'warn');
export const itemsLine = (o) => o.items.map((i) => `${i.quantity} × ${i.name}`).join(', ');

export function routeLine(order) {
  const paid = order.payment_status === 'PAID';
  const at = order.status;
  const past = (...states) => states.includes(at);
  const steps = [
    ['Placed', true],
    ['Paid', paid],
    ['Cooking', past('ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED')],
    ['Ready', past('READY', 'PICKED_UP', 'DELIVERED')],
    ['Rider', Boolean(order.rider_id || order.rider)],
    ['On the way', past('PICKED_UP', 'DELIVERED')],
    ['Delivered', past('DELIVERED')],
  ];
  const last = steps.map(([, done]) => done).lastIndexOf(true);
  return h('ol', { class: 'route', 'aria-label': 'Order progress' },
    steps.map(([name, done], i) => h('li', { class: `${done ? 'done' : ''} ${i === last && at !== 'CANCELLED' ? 'now' : ''}`, 'aria-current': i === last ? 'step' : null }, name)));
}

/** Calls fn now and then every few seconds while the tab is visible. Returns a stop function. */
export function poll(fn, ms) {
  let stopped = false;
  let timer;
  const run = async () => {
    if (!document.hidden) await fn().catch((err) => toast(err.message));
    if (!stopped) timer = setTimeout(run, ms);
  };
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** Redraws only when the data changed, so buttons do not vanish under the pointer on every poll. */
export function renderOnChange(target, draw) {
  let previous;
  return (data) => {
    const next = JSON.stringify(data);
    if (next === previous) return;
    previous = next;
    target.replaceChildren(...[draw(data)].flat());
  };
}
