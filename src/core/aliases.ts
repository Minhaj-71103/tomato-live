import type { FastifyRequest } from 'fastify';

/*
 * The brief leaves some request bodies open, so common spellings are translated to the documented
 * one before validation. Validation itself stays strict.
 */
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function rename(o: Json, to: string, from: string[], accept: (v: unknown) => boolean = () => true) {
  if (o[to] !== undefined) return;
  const found = from.find((k) => o[k] !== undefined && accept(o[k]));
  if (found) {
    o[to] = o[found];
    delete o[found];
  }
}

function point(o: unknown) {
  if (!isObject(o)) return;
  rename(o, 'lat', ['latitude']);
  rename(o, 'lng', ['longitude', 'lon', 'long']);
}

const hook = (fn: (body: Json) => void) => async (req: FastifyRequest) => {
  if (isObject(req.body)) fn(req.body);
};

export const orderAliases = hook((b) => {
  rename(b, 'restaurant_id', ['restaurantId']);
  rename(b, 'drop', ['dropoff', 'delivery', 'delivery_location', 'drop_location', 'delivery_address', 'address', 'location'], isObject);
  point(b.drop);
  if (Array.isArray(b.items)) {
    for (const item of b.items) {
      if (!isObject(item)) continue;
      rename(item, 'quantity', ['qty']);
      rename(item, 'menu_item_id', ['item_id', 'id'], (v) => typeof v === 'string');
    }
  }
});
export const pointAliases = hook(point);
export const statusAliases = hook((b) => {
  rename(b, 'status', ['to']);
  if (typeof b.status === 'string') b.status = b.status.toUpperCase();
});
export const askAliases = hook((b) => {
  rename(b, 'question', ['message', 'query']);
  rename(b, 'order_id', ['orderId']);
});
