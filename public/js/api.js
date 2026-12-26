/** The session lives per tab, so one tab can be the customer while another is the rider. */
export const session = {
  get user() {
    try {
      return JSON.parse(sessionStorage.getItem('tomato-user'));
    } catch {
      return null;
    }
  },
  set user(value) {
    if (value) sessionStorage.setItem('tomato-user', JSON.stringify(value));
    else sessionStorage.removeItem('tomato-user');
  },
};

export async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const token = session.user?.token;
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('Cannot reach the server. Check your connection and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  if (res.status === 401 && token) {
    session.user = null;
    location.hash = '#/';
  }
  throw new Error(data.error?.message ?? `The server answered ${res.status}`);
}
