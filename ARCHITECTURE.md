# Architecture

## Overview

One Node.js process contains the API, the dispatch worker and the realtime gateway as separate modules. `PROCESS_ROLE=api` or `worker` splits them into separate processes without code changes.

```mermaid
flowchart LR
  C[Customer] -->|orders, support| API
  R[Restaurant] -->|accept, ready| API
  D[Rider] -->|pings, accepts| API
  P[Payment provider] -->|signed webhook| API

  subgraph Service[Tomato Live service]
    API[Order API]
    W[Dispatch worker + sweeper]
    T[Tracking gateway SSE]
  end

  API <--> PG[(PostgreSQL<br/>orders, offers, load)]
  API -->|"pings"| GEO[(Redis GEO<br/>rider positions)]
  API -->|"order is READY"| Q[[Redis queue]]
  Q --> W
  W <--> PG
  W -->|nearest online riders| GEO
  API -.->|changes| PS((Redis pub/sub))
  W -.->|changes| PS
  PS -.-> T
  T -->|live events| C
```

The rule that shapes everything: **PostgreSQL is the truth; Redis is speed.** If Redis is wiped, no order, payment or assignment is lost. Riders reappear with their next ping, and the sweeper restarts any dispatch that was waiting.

## Order states

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant, only after payment
  ACCEPTED --> READY: restaurant, starts dispatch
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED: customer, restaurant, admin
  ACCEPTED --> CANCELLED: restaurant, admin
  READY --> CANCELLED: restaurant, admin
```

The table lives in one place, `src/orders/model.ts`. Every change locks the order row first, so parallel requests take turns and each sees what the previous one did.

## Data model

```mermaid
erDiagram
  users ||--o| riders : "is a"
  users ||--o| restaurants : "is a"
  restaurants ||--o{ menu_items : offers
  users ||--o{ orders : places
  restaurants ||--o{ orders : prepares
  riders ||--o{ orders : carries
  orders ||--o{ offers : "is offered through"
  riders ||--o{ offers : receives
  orders ||--o{ order_events : "has history"
  orders ||--o{ payment_events : "is paid by"
```

| Table | Why it matters |
|---|---|
| `riders` | `capacity`, and `load` = active orders + offers awaiting an answer. `CHECK (load BETWEEN 0 AND capacity)` |
| `orders` | Status, payment, a timestamp per step. `UNIQUE (customer_id, idempotency_key)` |
| `offers` | One row per time a rider was asked. Unique indexes: one `PENDING` and one `ACCEPTED` per order |
| `payment_events` | The provider's event id is the primary key, so each event counts once |
| `order_events` | History, written in the same transaction as the change |

Rider positions are only in Redis: `riders:geo` (who is near), `riders:seen` (who went silent), `riders:loc` (exact last position).

## The three questions that matter most

### 1. How is double assignment prevented?

Three layers. Each would be enough for most cases; together they cover mistakes in each other.

1. **Take turns.** Every decision about an order begins with `SELECT … FOR UPDATE` on its row.
2. **Reserve before asking.** Making an offer runs `UPDATE riders SET load = load + 1 WHERE id = … AND load < capacity`. If two orders race for a rider's last slot, exactly one update succeeds and the other order moves to the next rider. The slot is held while the rider decides, so accepting can never push them over capacity.
3. **The database refuses.** Unique indexes and the `CHECK` make a second winner or an overloaded rider impossible to store, even if the code above had a bug.

Transactions lock one order, then its offer, then at most one rider. An order that moves from one rider to the next does so in two transactions, because a load test showed that holding both riders at once lets crossing hand-overs deadlock.

### 2. What happens when a rider accepts after the timeout?

They get `409 OFFER_EXPIRED`, and nothing changes. The check compares `expires_at` with the database clock **after** getting the lock, so it does not depend on the timeout job having run, on the rider's phone clock, or on how long the request waited. If accept and timeout arrive together, whichever locks the order first wins, and the other sees the result.

### 3. How do location writes scale?

100 riders pinging every 5 seconds is 20 writes a second; 10,000 riders is 2,000. A ping is one small Redis transaction that overwrites the previous position, with no Postgres write at all. Memory grows with the number of riders, not pings. Past one Redis, the keys can be split by city, because a dispatch never looks outside its own city.

## Dispatch, step by step

1. The restaurant marks an order READY. The status commits to Postgres, then a job goes on the queue. The HTTP request ends there.
2. The worker asks Redis for online riders within 8 km, nearest first, and drops any silent for 60 seconds.
3. Under the order lock, it reserves a slot on the first rider with room and stores the offer with a 30-second deadline.
4. A delayed job looks at the order again just after the deadline. If the offer is unanswered, it is closed, the slot is returned, and the next rider is asked. A reject does the same at once.
5. If nobody is free, it tries again every 3 seconds. When everyone has been asked, a new round begins.

**Lost jobs.** Each waiting order also stores `next_dispatch_at`. A sweeper picks up anything overdue every second. This covers a crash between the commit and the queue, a wiped Redis, and the free host going to sleep. Running a step twice is harmless, because it reads the current state under the lock and does only what is due.

**Quiet times.** The sweeper reads the database only while an order is waiting and a rider is online, since otherwise no step could achieve anything. A quiet service therefore sends no queries, and a serverless Postgres can go to sleep. The first sweep after a start always runs, so work left by a crash is found. `GET /health` does not touch the database either; `GET /health/deep` does. With `PROCESS_ROLE=worker` the sweeper never pauses, because new orders are reported inside another process.

**Batching.** Before going by distance, the worker checks for a rider already on the way to collect an order from the same place (within 300 m) whose drop is on the same route: the farther drop may be at most 30% longer than going there directly. Such a rider is asked first, but only if they are at most 500 m farther from the restaurant than the nearest free rider, so nobody waits long for the saving. `GET /api/riders/:id/route` shows the combined trip.

## Tracking and ETA

A ping or status change is published on Redis pub/sub; the gateway holds one subscription per process and forwards to the open streams. Each stream also re-reads the database every 15 seconds, so a lost message delays an update but never hides it.

ETA = remaining kitchen time + rider to restaurant + restaurant to customer, plus a short stop at each. If the rider carries two orders, the stops before yours are included. Lateness is measured against the time promised at checkout.

## AI support

Questions are answered through two tools, `get_order_status` and `get_delay_reason`, which run as the customer who is asking and read live data. Nothing in the wording of a question can reach another customer's order. Status and ETA in the response always come from the database, not from generated text. With a model enabled, its sentence is compared with those facts, and replaced if it claims another status or time.

Delay reasons for ops come from fixed rules over recorded timestamps: the stage that overran its limit the most is the reason. The same data always gives the same answer.

## Trade-offs

| Choice | Gained | Given up |
|---|---|---|
| Row locks in Postgres rather than locks in Redis | Lock, check and write succeed or fail together | Decisions on one order are serial, which is what we want anyway |
| Hold a slot while an offer is open | Accepting is always safe | An ignored offer occupies the rider for up to 30 seconds |
| Ask one rider at a time | Simple and fair, no "someone was faster" | Slower than asking several when riders ignore offers |
| One service | One thing to deploy, fits a free host | API and worker share a CPU until split with `PROCESS_ROLE` |
| SSE rather than WebSocket | Plain HTTP, reconnects by itself | One direction only, which is all tracking needs |
| Redis inside the container on the free host | One account fewer; its loss is harmless | Must move to a shared Redis before running two instances |
| Rate limits in process memory | No extra round trip per request | Each instance counts separately |
| Replayed webhook answers 200 with `duplicate: true` | The provider stops retrying | Someone reading only the status code may not notice the replay was ignored |
| Fixed rules for delay reasons | Predictable, free, testable | Cannot see causes that leave no timestamp, such as rain |

## With more time

Reassign when a rider vanishes after accepting, real road distances, surge-aware assignment, and metrics with alerts.

## Browser screens

`public/` holds plain HTML, CSS and JavaScript modules, served by the same app (`src/web/routes.ts`). There is no build step and no second deployment, and the screens use only the public API. Trade-off: no framework, which keeps every file readable but would become repetitive if the screens grew much. Live tracking uses the SSE stream; the kitchen, rider and ops screens poll every few seconds. Text is inserted as text nodes, never HTML. The token is kept in `sessionStorage`, per tab. Map tiles come from OpenStreetMap's public server, which is fine for a demo but not for heavy traffic.
