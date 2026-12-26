# Tomato Live API contract (v1)

Items marked **[brief]** are fixed by the problem statement. Everything else is our decision where the brief is silent.

## Conventions
- JSON everywhere. Auth: `Authorization: Bearer <JWT>`. Roles: `customer`, `restaurant`, `rider`, `admin`.
- An actor's `id` is also its user id: rider id = rider's user id, restaurant id = restaurant's user id. Ids are UUIDs.
- Money (`total`, `price`, `amount`) is in rupees, with at most 2 decimals.
- One error format for every failure:
  `{"error": {"code": "ILLEGAL_TRANSITION", "message": "...", "details": <optional>, "request_id": "..."}}`

| HTTP | When (codes) |
|---|---|
| 400 | `VALIDATION_ERROR`, `INVALID_JSON`, `IDEMPOTENCY_KEY_REQUIRED` |
| 401 | `UNAUTHENTICATED`, `INVALID_SIGNATURE`, `STALE_SIGNATURE` (webhook) |
| 403 | `FORBIDDEN`: wrong role, or acting as someone else |
| 404 | `NOT_FOUND`: also returned for an order you are not a party to, so ids do not leak |
| 409 | `ILLEGAL_TRANSITION`, `PAYMENT_REQUIRED`, `RIDER_NOT_ASSIGNED`, `OFFER_EXPIRED`, `OFFER_NOT_AVAILABLE`, `EVENT_ID_REUSED`, `EMAIL_TAKEN` |
| 422 | `IDEMPOTENCY_KEY_REUSED` (same key, different body), `AMOUNT_MISMATCH`, `UNKNOWN_MENU_ITEM` |
| 429 | `RATE_LIMITED`, with a `Retry-After` header |

## Auth
- `POST /api/auth/register` `{"role": "customer|restaurant|rider", "name", "email", "password" (8+), "location"?: {"lat","lng"} (required for restaurant), "capacity"?: 1..10 (rider)}` returns 201 `{"id","role","token"}`. Registering as admin is refused (400).
- `POST /api/auth/login` `{"email","password"}` returns 200 `{"id","role","token"}`.
- The admin account is seeded from env `ADMIN_EMAIL` / `ADMIN_PASSWORD`.

## Orders
### `POST /api/orders` [brief] (customer)
Header `Idempotency-Key` is required (1 to 200 characters).
```json
{"restaurant_id": "<uuid>",
 "items": [{"name": "Paneer Pizza", "price": 250, "quantity": 2}],
 "drop": {"lat": 12.97, "lng": 77.6}}
```
- `quantity` is an integer 1..50, default 1. 1 to 50 items. `price` is 0 or more.
- Items that match the restaurant's menu (by name or `menu_item_id`) always use the server's price. Off-menu items with a client price are accepted only when eval mode is on; otherwise 422.
- In eval mode an off-menu item without a price costs 100.
- Spellings accepted besides the documented ones: `restaurantId`; `qty`; `dropoff`, `delivery`, `delivery_location`, `drop_location`, `delivery_address`, `address`, `location` (as objects with `lat`/`lng`); `latitude`/`longitude`, `lon`; on status, `to`; on support, `message` or `query`.
- `drop` is optional and defaults to the customer's saved location; 400 if there is none.
- First call: 201 with the order. Same key and same body: **200 with the same order** and header `Idempotent-Replay: true`. Same key and different body: 422.

Order JSON, returned by create, get, status and accept:
```json
{"id","status","total","payment_status","customer_id","restaurant_id","rider_id",
 "dispatch_status","items","pickup":{"lat","lng"},"drop":{"lat","lng"},
 "eta_seconds","eta_at","promised_at","is_late","cancel_reason",
 "timestamps":{"placed_at","paid_at","accepted_at","ready_at","assigned_at","picked_up_at","delivered_at","cancelled_at"}}
```
- `payment_status`: `PENDING | PAID | FAILED | REFUND_PENDING`
- `dispatch_status`: `NOT_STARTED | SEARCHING | OFFERED | ASSIGNED`. Rider assignment is **not** an order status: the order stays `READY` until pickup.

### `GET /api/orders/:id` [brief]
For the order's customer, restaurant, assigned rider, or an admin. Adds `history`.

### `GET /api/orders` : the caller's own orders, newest first (max 50)

### `POST /api/orders/:id/status` [brief]
Body `{"status": "ACCEPTED", "reason"?: "..."}`. Returns 200 with the order.

| From | To | Who |
|---|---|---|
| PLACED | ACCEPTED | its restaurant, and only once `payment_status` is PAID (else 409 `PAYMENT_REQUIRED`) |
| ACCEPTED | READY | its restaurant (this starts dispatch) |
| READY | PICKED_UP | the assigned rider (nobody assigned: 409 `RIDER_NOT_ASSIGNED`) |
| PICKED_UP | DELIVERED | the assigned rider |
| PLACED | CANCELLED | customer, restaurant, admin |
| ACCEPTED, READY | CANCELLED | restaurant, admin |

- Everything else, including repeating the current status, returns 409 `ILLEGAL_TRANSITION`.
- Order of checks: party to the order (404), then legal transition (409), then role (403), then payment (409).
- Admin may also perform any legal forward step.
- Cancelling a paid order sets `payment_status` to `REFUND_PENDING`. Cancelling a READY order withdraws its offer and frees the rider.

## Restaurants
`GET /api/restaurants`, `GET /api/restaurants/:id/menu`, and `PUT /api/restaurants/:id/menu` with `{"items": [{"name","price"}]}` (that restaurant only).

## Riders
### `POST /api/riders/:id/location` [brief] (that rider)
Body `{"lat": -85..85, "lng": -180..180}`. Returns 200 `{"ok": true, "online": true, "recorded_at"}`. 60 seconds of silence means offline.

### `GET /api/riders/:id/offers` [brief] (that rider)
Returns `{"offers": [{"offer_id","order_id","expires_at","distance_m","pickup","drop","total","batched_with"}]}`. Only offers that can still be accepted are listed.

### `POST /api/riders/:id/offers/:offerId/accept` [brief] (that rider)
- 200 with the order JSON plus `offer_id`. Repeating a successful accept returns 200 again.
- After 30 seconds: 409 `OFFER_EXPIRED`, even if the next rider has not been asked yet.
- Withdrawn or rejected offer: 409 `OFFER_NOT_AVAILABLE`. Someone else's offer: 404.

### `POST /api/riders/:id/offers/:offerId/reject` : 200 `{"ok": true}`; the next rider is asked at once
### `GET /api/riders/:id` : `{"id","online","capacity","load","location","last_seen_at"}` (that rider or admin)
### `GET /api/riders/:id/route` : ordered pickup and drop stops for the rider's active orders

Dispatch looks for riders within 8 km of the restaurant (env `DISPATCH_RADIUS_M`), nearest first.

Capacity counts active orders **plus** offers awaiting an answer.

## Tracking: `GET /api/orders/:id/track` [brief] (SSE)
Auth by header, or `?token=<JWT>` for browsers' EventSource. Each event has a name and a `data:` JSON line of one shape:
```
event: location
data: {"type":"location","order_id","status","dispatch_status","rider":{"id","lat","lng","updated_at"}|null,"eta_seconds","eta_at","at"}
```
Types: `snapshot` (immediately on connect), `status`, `dispatch`, `location`, `eta` (every 15 seconds). `eta_seconds` is 0 once delivered and null once cancelled.

## Payments: `POST /api/payments/webhook` [brief]
Signature exactly as in the brief, over the **raw** body. Tolerance is 300 seconds either way.
- Valid: 200 `{"received": true, "duplicate": false}`
- Same event id and same body again: 200 `{"received": true, "duplicate": true}` with no effect (a provider retries until it gets a 2xx)
- Same event id, different body: 409. Bad, missing or old signature: 401. Amount differs from `total`: 422. Unknown order: 404.
- `payment.failed` is supported. Other types: 200 with `"ignored": true`.

`POST /api/payments/mock/pay` (demo only, env `MOCK_PAYMENTS`, follows `DEMO_ACCOUNTS`): the customer sends `{"order_id"}` for their own order. The server signs a `payment.succeeded` event and delivers it to the webhook above.

## AI support
### `POST /api/support/ask` [brief] (customer, or admin with `order_id`)
Body `{"question": "where is my order?", "order_id"?: "<uuid>"}`. Without `order_id` it uses the customer's latest active order, else the latest order.
```json
{"answer","order_id","status","eta_seconds","delay":{"is_late","reason","explanation"},"tool_calls":[{"name","result"}],"source":"llm|rules"}
```
Someone else's order: 404. No orders at all: 200 with `order_id: null`.

### `GET /api/ops/delays` (admin): late orders with a reason, and counts by reason
Reasons: `ON_TIME, PAYMENT_PENDING, RESTAURANT_NOT_ACCEPTED, KITCHEN_SLOW, NO_RIDER_AVAILABLE, RIDERS_NOT_RESPONDING, RIDER_SLOW_TO_PICKUP, RIDER_OFFLINE, SLOW_TRANSIT, CANCELLED`

## Eval hook: `POST /api/eval/actors` [brief]
Works only with env `EVAL_MODE=true`, otherwise 404. Returns 201 in the shape of the brief. Restaurants sit exactly at `near`. Riders start online, 300 m to 2 km away, and go offline after 60 seconds unless they ping. Customers get a saved location 1 to 4 km away. `rider_capacity` defaults to 2. Up to 1000 of each.

## Other
`GET /health` says the service is up without touching the database. `GET /health/deep` checks Postgres and Redis. `GET /docs` is Swagger UI and `GET /docs/json` the OpenAPI document.

## Rate limits (bonus)
Per signed-in user, per minute: support 30, orders 600, location 600, everything else 1200. Login and register: 30 per minute per IP (600 in eval mode, env `AUTH_RATE_PER_MINUTE`). Actor hook: 120 per minute per IP. Responses carry `RateLimit-Limit` and `RateLimit-Remaining`.
