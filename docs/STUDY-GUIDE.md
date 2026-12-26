# Study guide: Tomato Live in plain language

Read this next to the code. Each part says **what** it does, **how**, and **why**, and names the file. Start with the story, then the three walkthrough questions, then the modules.

## The story of one order

Think of a wedding caterer with one manager who writes everything in a register.

1. A customer places an order. It goes in the register as **PLACED**.
2. The payment company sends a sealed letter saying "paid". We check the seal.
3. The restaurant says **ACCEPTED**, cooks, then says **READY**.
4. READY rings a bell. A dispatcher in another room hears it and looks at the map for the nearest free rider.
5. That rider gets 30 seconds to say yes. No answer? The next rider is asked.
6. The rider says yes, then **PICKED_UP**, then **DELIVERED**. The customer watches the whole way.

| In the story | In the system | Its job |
|---|---|---|
| Register | PostgreSQL | Permanent, correct record of everything |
| Map with pins | Redis GEO | Where each rider is right now |
| Bell | Queue | Tells the dispatcher there is work, without making the restaurant wait |
| Dispatcher | Worker | Picks the rider |
| Radio | SSE | Pushes live updates to the customer |

## The three walkthrough questions

### "How do you prevent double assignment?"

**Say it in one breath:** "Only one decision about an order can happen at a time, the rider's slot is reserved before we even ask them, and the database refuses to store a second winner."

- **One at a time:** before touching an order we lock its row, like holding the only pen for that page of the register.
- **Reserve first:** when we offer an order, we count it against the rider straight away. A rider with room for 2 who has 1 order and 1 open offer is full. If two orders want the last place, the database lets one in.
- **Database refuses:** a unique index allows one accepted offer per order. Even a bug in our code could not save two.

*Where:* `dispatchStep` and `acceptOffer` in `src/dispatch/service.ts`; the rules in `src/core/migrations.ts`.

*Likely follow-up: "Why not lock in Redis?"* Because the lock and the data would be in two places. If the lock expired while we were still working, two riders could get in. In Postgres the lock and the change succeed or fail together.

### "What happens when a rider accepts after the timeout?"

**One breath:** "They get a clear 409 error, OFFER_EXPIRED, and nothing changes. We compare with the database's clock at that moment, so it does not matter whether the timer has fired yet."

*Likely follow-up: "What if the accept and the timeout happen at the same instant?"* Both need the pen for that order. Whoever gets it first decides; the other sees the result. `test/dispatch-races.test.ts` tests accepts from 60 ms before to 48 ms after the deadline.

### "How do location writes scale?"

**One breath:** "Pings never touch the main database. Each one replaces the old position in Redis memory, so storage grows with riders, not with pings."

100 riders every 5 seconds is 20 writes per second. 10,000 riders is 2,000 per second, which one Redis can handle. Beyond that, split by city.

*Where:* `recordPing` in `src/riders/locations.ts`.

### A true story worth telling: the bug that testing found

The first version handed an order from rider A to rider B in one transaction, holding both riders' records. When 40 offers expired together, one order held A and waited for B while another held B and waited for A. Neither could move: a **deadlock**. Postgres noticed and cancelled one of them, so nothing was ever assigned wrongly, but some orders waited longer. The fix: free A first, finish, then reserve B. `hands over many orders at once` in `test/dispatch-races.test.ts` checks that it stays fixed.

## Module by module

### `src/orders/`: orders and their life
- `model.ts` has the table of legal moves. It is the whole state machine in about ten lines: from this status, you may go to these, if you have this role.
- `service.ts` creates orders and changes status. **Idempotent** means doing it twice has the effect of once. If the customer's phone retries, the same `Idempotency-Key` returns the same order, because the database allows one order per customer and key.
- `eta.ts` works out the ETA: kitchen time left + rider to restaurant + restaurant to customer. Straight-line distance is multiplied by 1.3 because roads bend.
- `view.ts` builds the JSON that the API returns.
- `events.ts` writes the order's history.

### `src/dispatch/`: choosing the rider
- `service.ts` does the choosing, and accept and reject.
- `queue.ts` is the bell. It also has the **sweeper**, a safety check every second: "is any order waiting longer than it should?" If a bell is missed, the sweeper catches it. *Why both?* The bell is fast, the sweeper is certain. The sweeper rests when no order is waiting or no rider is online, so the free database can sleep (`watch.ts`).
- `batching.ts` is a bonus feature. If a rider is already going to a restaurant for one order and a second goes the same way, they get both, as long as the route is at most 30% longer and they are about as close as the nearest free rider.

### `src/riders/`: riders
- `locations.ts` keeps the map. A rider silent for 60 seconds is taken off it.
- `routes.ts` has the rider's API calls.

### `src/payments/`: the sealed letter
The sender mixes the message with a secret only they and we know, and gets a fingerprint (HMAC). We do the same. Same fingerprint means genuine.
- **Forged:** the fingerprint does not match, so 401.
- **Replayed later:** the letter's time is part of the fingerprint. Older than 5 minutes means 401.
- **Same letter twice:** we remember each letter's id. The second has no effect.
- **Wrong amount:** 422. Paying ₹1 for a ₹500 order does not count.

### `src/tracking/`: the live view
SSE is a web request that stays open so the server can keep sending. `hub.ts` listens for changes; `routes.ts` sends them out. *Why not WebSocket?* The customer only listens, so one direction is enough, and SSE reconnects by itself.

### `src/support/`: AI support
- `facts.ts` has the two **tools** that read the real order. Every answer starts there.
- `answer.ts` writes the answer by rules, and checks any AI answer against the facts.
- `model.ts` uses Claude if a key is set.

**Be honest here:** "The live version has no AI key, so it answers by rules using the same tools. With a key, Claude phrases the answer, and we reject it if it does not match the order." Do not say an AI model is answering when it is not. The `source` field in each response shows it.

### `src/ops/`: for the operations team
`delays.ts` names one reason for each late order: it finds the stage that overran the most. `/api/ops/integrity` recounts everything and should always show zeros for double assignments and overloaded riders. It is a good thing to show live.

### `src/core/` and `src/auth/`: shared parts
- `db.ts` connects to Postgres; `migrations.ts` creates the tables.
- `rateLimit.ts` is a bonus feature: too many requests in a minute gets 429.
- `aliases.ts` accepts common spellings such as `qty` for `quantity`.
- `batch.ts` answers many riders' "any offers for me?" with one database query.
- `tokens.ts` handles login tokens (JWT): a signed card that says who you are and your role.

## Words to know

| Word | Meaning |
|---|---|
| Race condition | Two things happen together and the result depends on luck. Our locks remove the luck |
| Transaction | Several changes that all happen or none happen |
| Row lock | Only one request may work on this record now |
| Queue | A to-do list between two parts of the system |
| Idempotent | Safe to repeat |
| Webhook | Another company's server calling ours |
| Source of truth | The one place we believe when two places disagree. Here: Postgres |

## Practise: do this once before the walkthrough

Open `/docs`, log in with the test logins, and take one order from placed to delivered yourself. Then try to break it: accept before payment, deliver before pickup, accept an offer after 30 seconds. Read each error. If you can explain why each one was refused, you can explain the system.

Then try these without looking:
1. Redis crashes and loses everything. What do we lose? *(No orders. Riders reappear with their next ping, and the sweeper restarts dispatch.)*
2. Why is dispatch not done inside the restaurant's READY request? *(The restaurant would wait, and a crash midway would lose the work.)*
3. Why does an open offer count towards capacity? *(Otherwise a rider with one free place could be offered three orders and accept all of them.)*
4. What would you improve? *(Reassign when a rider vanishes after accepting, and use real road distances.)*

## The screens (`public/`, `src/web/routes.ts`)

- `main.js` picks a screen from the signed-in role and the address after `#`.
- `api.js` sends requests with the token; `ui.js` builds elements safely and draws the order's progress line.
- `customer.js`: the cart keeps one `Idempotency-Key` until the order succeeds, so a retry cannot order twice. Tracking uses `EventSource`.
- `rider.js`: a Web Worker ticks every 5 seconds, because browsers slow ordinary timers in hidden tabs. Each tick sends one location ping.
- `web/routes.ts`: "Pay" signs an event and calls the real webhook, so there is no shortcut around the signature check.
