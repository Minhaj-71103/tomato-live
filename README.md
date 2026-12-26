# Tomato Live

Backend for a food delivery service: it takes orders, finds the nearest free rider within seconds, and lets the customer watch the rider move with a live ETA. The API is the product; on top of it are simple screens for customers, restaurants, riders and ops, and `/docs` lets you try every endpoint.

- **Live app:** https://tomato-live-82wn.onrender.com

- **API docs:** https://tomato-live-82wn.onrender.com/docs
- **How it works and why:** [ARCHITECTURE.md](ARCHITECTURE.md)
- **Exact request and response rules:** [CONTRACT.md](CONTRACT.md)
- **Module-by-module guide in plain language:** [docs/STUDY-GUIDE.md](docs/STUDY-GUIDE.md)

> The live link runs on a free plan that sleeps after 15 quiet minutes. The first request then takes about a minute; everything after that is fast. Nothing is lost while it sleeps.

## The screens

| Sign in as | What you can do |
|---|---|
| Customer | Pick a restaurant, see dishes and prices, fill a cart, set the delivery point, place and pay, watch the rider and ETA, ask support |
| Restaurant | Accept paid orders, mark food ready, edit the menu and prices |
| Rider | Go online, accept or reject offers, mark picked up and delivered. The ride can be simulated or use GPS |
| Admin | Late orders with reasons, double-assignment and capacity checks |

To see a whole delivery, open the app in three tabs and use the demo buttons for customer, restaurant and rider (each tab keeps its own login). The "Pay" button uses a mock provider that signs an event on the server and sends it through the real webhook.

## Run it

**With Docker** (starts the app, Postgres and Redis):

```bash
docker compose up --build
# open http://localhost:3000
```

**Without Docker** (needs Node 22 or newer, Postgres and Redis):

```bash
npm ci
cp .env.example .env        # fill in JWT_SECRET and WEBHOOK_SECRET
npm run build
node --env-file=.env dist/main.js
```

**On Render's free plan** (with a free Postgres from Neon): in Render choose **New → Blueprint**, pick this repository, and paste the Neon connection string when asked for `DATABASE_URL`. `render.yaml` sets everything else. Redis runs inside the container there; see the trade-offs in ARCHITECTURE.md.

Tables are created on first start. `.env.example` explains every setting.

## Test logins

Created when `DEMO_ACCOUNTS=true`. The password for all four is `tomato-demo-2026`. They are public on purpose and hold no real data.

| Role | Email |
|---|---|
| Customer | `customer@demo.tomato.live` |
| Restaurant | `restaurant@demo.tomato.live` |
| Rider | `rider@demo.tomato.live` |
| Admin | `admin@demo.tomato.live` |

`POST /api/auth/login` returns a token. In `/docs`, press **Authorize** and paste it. With `EVAL_MODE=true`, `POST /api/eval/actors` also creates as many test accounts as you ask for.

## Feature status

| | Feature | Status |
|---|---|---|
| M1 | JWT login, four roles, validation, one error format | Done |
| M2 | Order state machine, cancellation rules, idempotent creation | Done |
| M3 | Rider pings in Redis GEO, offline after 60 seconds | Done |
| M4 | Queue-driven dispatch, 30-second offers, safe in parallel | Done |
| M5 | Live tracking over SSE with an ETA that updates | Done |
| M6 | Signed payment webhook, processed once | Done |
| M7 | Support answers from live order data; delay reasons for ops | Done, see note |
| G1 | Integration tests for dispatch races | Done |
| G2 | Simulator: 200 orders, 100 moving riders | Done |
| Bonus | Batching two orders on one route | Done |
| Bonus | Rate limiting | Done |
| Bonus | Surge-aware assignment | Not built |

**Note on M7.** The deployed version has no AI key, so support answers are written by rules in `src/support/answer.ts`. They use the same two tool functions on live order data that a model would call. Set `ANTHROPIC_API_KEY` and Claude phrases the answers instead; each one is checked against the order, and replaced by the rule-based answer if it does not match. The path with a model has been type-checked but not run against the real API. Every response says which was used in `source`.

**Known limits**
- If a rider accepts and then disappears, the order stays with them; ops sees the reason `RIDER_OFFLINE`, but there is no automatic reassignment.
- ETA uses straight-line distance × 1.3 at 22 km/h, not real roads or traffic.
- Rate limits are counted per API instance.
- Payments are mocked, as the brief asks. Refunds are recorded as `REFUND_PENDING` and not sent anywhere.

## Tests

```bash
npm test                                          # needs Postgres and Redis; uses the tomato_test database
npm run evaluate -- http://localhost:3000         # black-box checks of the whole brief, about 2 minutes
npm run simulate -- http://localhost:3000         # G2: 200 orders, 100 moving riders
npm run simulate -- http://localhost:3000 --evaluator   # 300 orders in 2 minutes, with badly behaved riders
```

`npm test` empties the database it uses, and refuses to run on one whose name does not end in `_test`. `test/dispatch-races.test.ts` is the file to read first: it fills riders past capacity, accepts one offer 20 times at once, races cancellations against accepts, and accepts right on the deadline.

Results on a 4-core machine:

| Check | Result |
|---|---|
| Automated tests | 42 of 42 pass |
| Black-box evaluation | 47 of 47 pass |
| 300 orders, 100 riders, 2 minutes | 300 delivered, 0 double assignments, 0 over capacity |
| READY to offer visible to the rider | median 0.5 s, 95% within 1.7 s (riders poll once a second) |

On the live link (Render's free plan, 24 Dec 2026), the same test delivered 300 of 300 orders with 0 double assignments and 0 over capacity. READY to offer took a median of 0.8 s, 95% within 2.3 s.

**Less processor time makes it slower, not wrong.** The same test in a local container held strictly to each size, on a slightly earlier build. The live free server did much better than the 0.1 CPU row, so read that row as a worst case:

| Size | Orders completed | Double assignments | READY to offer, median |
|---|---|---|---|
| 0.1 CPU | 299 after 220 seconds, when the run was stopped | 0 | 47 s |
| 0.5 CPU | 300 after 163 seconds | 0 | 0.6 s |

## Live tracking

`GET /api/orders/:id/track` is a Server-Sent Events stream.

```bash
curl -N -H "Authorization: Bearer <customer token>" https://<host>/api/orders/<id>/track
```

In a browser: `new EventSource('/api/orders/<id>/track?token=<token>')`. Events are `snapshot`, `status`, `dispatch`, `location` and `eta`, and each carries the full current state.

## AI usage log

This project was built with heavy use of AI, and this log is meant to be accurate.

| Date | Tool | Used for | Human part |
|---|---|---|---|
| 24 Dec 2026 | Claude (Claude Code, Opus 5.6) | Chose the architecture; wrote the backend, tests, Docker setup and these documents. A second Claude session wrote the black-box tests and simulator in `scripts/` from the brief alone. | Minhajul Hossain received the brief from the company and owns the GitHub repo. Minhajul Hossain also directed the AI work (using Kazi Sajjat's Claude account), chose the hosting and put the site live. |
| 26 Dec 2026 | Claude (Sonnet 5.6) | Built the browser screens in `public/`, the mock "Pay" endpoint, two tests for them, and updated these documents. | Minhajul Hossain asked for the screens and directed the work (using Kazi Sajjat's Claude account). |

No AI runs inside the deployed product unless `ANTHROPIC_API_KEY` is set.
