/** Applied in order at startup. Never edit a released entry; append a new one. */
export const migrations: string[] = [
  `
  CREATE TABLE users (
    id            uuid PRIMARY KEY,
    role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
    name          text NOT NULL,
    email         text UNIQUE,
    password_hash text,
    lat           double precision,
    lng           double precision,
    created_at    timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE restaurants (
    id           uuid PRIMARY KEY REFERENCES users(id),
    lat          double precision NOT NULL,
    lng          double precision NOT NULL,
    prep_seconds int NOT NULL DEFAULT 900 CHECK (prep_seconds > 0)
  );

  CREATE TABLE menu_items (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    restaurant_id uuid NOT NULL REFERENCES restaurants(id),
    name          text NOT NULL,
    price_paise   int NOT NULL CHECK (price_paise >= 0)
  );
  CREATE UNIQUE INDEX menu_items_name ON menu_items (restaurant_id, lower(name));

  -- load = active orders + offers awaiting an answer. The CHECK is the last line of
  -- defence: even buggy code cannot put a rider over capacity.
  CREATE TABLE riders (
    id       uuid PRIMARY KEY REFERENCES users(id),
    capacity int NOT NULL CHECK (capacity BETWEEN 1 AND 10),
    load     int NOT NULL DEFAULT 0,
    CONSTRAINT rider_never_over_capacity CHECK (load BETWEEN 0 AND capacity)
  );

  CREATE TABLE orders (
    id               uuid PRIMARY KEY,
    customer_id      uuid NOT NULL REFERENCES users(id),
    restaurant_id    uuid NOT NULL REFERENCES restaurants(id),
    rider_id         uuid REFERENCES riders(id),
    status           text NOT NULL DEFAULT 'PLACED'
                     CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
    payment_status   text NOT NULL DEFAULT 'PENDING'
                     CHECK (payment_status IN ('PENDING','PAID','FAILED','REFUND_PENDING')),
    items            jsonb NOT NULL,
    total_paise      int NOT NULL CHECK (total_paise >= 0),
    pickup_lat       double precision NOT NULL,
    pickup_lng       double precision NOT NULL,
    drop_lat         double precision NOT NULL,
    drop_lng         double precision NOT NULL,
    prep_seconds     int NOT NULL,
    idempotency_key  text NOT NULL,
    request_hash     text NOT NULL,
    cancel_reason    text,
    promised_at      timestamptz NOT NULL,
    placed_at        timestamptz NOT NULL DEFAULT now(),
    paid_at          timestamptz,
    accepted_at      timestamptz,
    ready_at         timestamptz,
    assigned_at      timestamptz,
    picked_up_at     timestamptz,
    delivered_at     timestamptz,
    cancelled_at     timestamptz,
    dispatch_round   int NOT NULL DEFAULT 1,
    next_dispatch_at timestamptz,
    CONSTRAINT one_order_per_key UNIQUE (customer_id, idempotency_key),
    CONSTRAINT on_the_road_needs_rider CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)
  );
  CREATE INDEX orders_customer   ON orders (customer_id, placed_at DESC);
  CREATE INDEX orders_restaurant ON orders (restaurant_id, placed_at DESC);
  CREATE INDEX orders_rider      ON orders (rider_id, status) WHERE rider_id IS NOT NULL;
  CREATE INDEX orders_open       ON orders (promised_at) WHERE status NOT IN ('DELIVERED','CANCELLED');
  CREATE INDEX orders_waiting    ON orders (next_dispatch_at) WHERE status = 'READY' AND rider_id IS NULL;

  CREATE TABLE offers (
    id           uuid PRIMARY KEY,
    order_id     uuid NOT NULL REFERENCES orders(id),
    rider_id     uuid NOT NULL REFERENCES riders(id),
    status       text NOT NULL DEFAULT 'PENDING'
                 CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED','WITHDRAWN')),
    round        int NOT NULL,
    distance_m   int NOT NULL,
    batched_with uuid REFERENCES orders(id),
    created_at   timestamptz NOT NULL DEFAULT now(),
    expires_at   timestamptz NOT NULL,
    resolved_at  timestamptz
  );
  -- The database itself refuses a second live offer or a second winner for one order.
  CREATE UNIQUE INDEX one_live_offer_per_order ON offers (order_id) WHERE status = 'PENDING';
  CREATE UNIQUE INDEX one_winner_per_order     ON offers (order_id) WHERE status = 'ACCEPTED';
  CREATE INDEX offers_rider_pending ON offers (rider_id) WHERE status = 'PENDING';
  CREATE INDEX offers_order ON offers (order_id);

  CREATE TABLE payment_events (
    id           text PRIMARY KEY,
    body_hash    text NOT NULL,
    type         text NOT NULL,
    order_id     uuid REFERENCES orders(id),
    amount_paise bigint,
    received_at  timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE order_events (
    id         bigserial PRIMARY KEY,
    order_id   uuid NOT NULL REFERENCES orders(id),
    type       text NOT NULL,
    actor_id   uuid,
    actor_role text NOT NULL,
    data       jsonb NOT NULL DEFAULT '{}',
    at         timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX order_events_order ON order_events (order_id, id);
  `,
];
