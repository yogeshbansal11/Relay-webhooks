# Design decisions

Each entry covers what was chosen, why, and what it costs. Interviewers will ask about these, so every one needs an answer you can defend.

---

## 1. Postgres is both the source of truth AND the queue (no Redis)

**Decision:** Every event, delivery and attempt is stored in Postgres, and the worker also uses the `deliveries` table as its queue. It claims due rows with `SELECT ... FOR UPDATE SKIP LOCKED`. There is no Redis.

**Why:**
- **One system, not two.** The queue can never disagree with the database, because it *is* the database. With Redis, a crash between "save to Postgres" and "push to Redis" leaves a delivery that's saved but never queued, so you need extra recovery code for that.
- **`SKIP LOCKED` makes it safe with many workers.** Each worker locks the rows it claims, and the other workers skip locked rows instead of waiting. No row is claimed twice. A test runs two workers at once over 20 deliveries and checks that each is sent exactly once.
- **Retries are free later.** A retry is just "set `next_attempt_at` to the future". The worker already only picks rows whose time has come (week 3).
- It's a well-known pattern: Postgres-based job queues such as graphile-worker, pg-boss and Oban (Elixir) work this way.

**Cost:**
- The worker polls: when idle, it asks Postgres "anything due?" once a second. That's cheap, but it keeps a serverless database like Neon awake while the worker runs. `LISTEN/NOTIFY` could wake it instantly instead of polling. That's an easy later improvement.
- At very high volume (thousands of deliveries per second), a dedicated queue like Redis or Kafka takes that load off the main database. Relay is nowhere near that, and the claim logic sits in one function (`claimDueDeliveries`), so swapping it later is contained.

**History:** the first plan was Redis + BullMQ. It was dropped in week 2 because it added a second service to run (no Docker on the dev machine) for no gain at this scale.

---

## 2. Event and deliveries are written in one transaction

**Decision:** `POST /v1/events` inserts the event and all its delivery rows inside one transaction.

**Why:** If the process crashed between the two inserts, we'd have an event that is never delivered, and the client would think it succeeded. With one transaction it's all or nothing.

**Cost:** For an event with thousands of subscribers, this transaction gets big and slow. The fix at that scale is to save the event first and fan out asynchronously (the "transactional outbox" pattern). That's unnecessary now.

---

## 3. Idempotency is enforced by a unique index, not by checking first

**Decision:** A partial unique index on `events(idempotency_key)`, with `INSERT ... ON CONFLICT DO NOTHING`.

**Why:** "Check if the key exists, then insert" has a race condition: two requests can both check, both see nothing, and both insert. A unique index makes the *database* the referee, so only one insert can win. The test `creates exactly one event when 10 identical requests arrive at the same time` proves it.

**Also:** We store a SHA-256 hash of the body (with JSON keys sorted first). The same key with a different body returns `409` instead of silently returning the wrong event. That's the same behaviour as Stripe's API.

**Cost:** Keys are stored forever for now. Real systems expire them (Stripe: 24h). That's a later cleanup job.

---

## 4. Fan-out happens at ingest time

**Decision:** Delivery rows are created when the event arrives, based on which endpoints are subscribed *at that moment*.

**Why:** It's simple, and it gives a clear record: "this event was meant for these 3 endpoints". An endpoint added later does not receive old events (same as Stripe).

**Cost:** See decision 2. Very large fan-outs would move to async.

---

## 5. At-least-once delivery

**Decision:** Relay guarantees each delivery is attempted until it succeeds or is marked `dead`. It does **not** guarantee exactly-once.

**Why:** Exactly-once over HTTP is impossible in general. If the receiver processes the request but its `200 OK` is lost on the network, we can't tell, so we must retry. Receivers deduplicate using the event `id` we send. This is how Stripe, GitHub and Shopify all work.

---

## 6. Small things that matter

- **Secrets are shown once.** The endpoint signing secret is only in the create response and is never returned again.
- **Malformed ids return 404, not 500.** `GET /v1/events/abc` can never match a row, so we never let Postgres throw an "invalid uuid" error.
- **Config is validated at startup.** A missing `DATABASE_URL` stops the server immediately with a clear message instead of failing on the first request.
- **One error shape everywhere.** Clients can always read `error.code`.

---

## 7. A claimed delivery has a lease, so a crashed worker can't lose it

**Decision:** When the worker claims a delivery, it sets `status = 'in_progress'` and `locked_until = now + lease` (timeout + 50s, so 60s by default). If a delivery is still `in_progress` after its lease runs out, any worker can claim it again.

**Why:** A worker can die at any moment (deploy, crash, power cut). Without a lease, a delivery it had claimed would stay `in_progress` forever and never be sent. With one, it's picked up again automatically. No separate "recovery job" is needed, because recovery is part of the normal claim query. Tests cover both sides: an expired lease is reclaimed, and a live one is left alone.

**Cost:** If a worker is merely *slow* (not dead) for longer than the lease, a second worker may send the same delivery again. That's why the lease is much longer than the HTTP timeout. A rare duplicate is acceptable, because we promise at-least-once (decision 5) and receivers deduplicate using `Relay-Event-Id`.

---

## 8. The worker is a separate process from the API

**Decision:** `npm run dev` runs the API. `npm run dev:worker` runs the worker. They only talk through the database.

**Why:** Sending webhooks is slow and unpredictable (receivers time out). Keeping that away from the API means a flood of slow receivers can never make `POST /v1/events` slow. Each side can also be scaled on its own: 1 API and 5 workers, for example.

**Cost:** Two processes to run and deploy instead of one.

---

## 9. How one HTTP attempt behaves

- **10-second timeout** (`DELIVERY_TIMEOUT_MS`). A receiver that never answers can't hold a worker forever. The time limit covers the whole response, not just connecting.
- **Only 2xx counts as success.** 3xx, 4xx and 5xx are all failures.
- **Redirects are not followed.** A 3xx is recorded as a failure (Stripe does the same). Following redirects would let a receiver point us at any address, including internal ones (week 4: SSRF protection).
- **Every attempt is a row** in `delivery_attempts`: status code, duration, error, and the first 1 KB of the response body. "What happened to my webhook?" always has an answer.
- **Every failure is retried** (see decision 10), including 4xx. A receiver returning 404 is often a deploy in progress, not a permanent answer. Only failures that retrying can't fix (like a blocked address, decision 12) go straight to `dead`.

---

## 10. Retries: exponential backoff with jitter, then `dead`

**Decision:** After a failed attempt, the delivery becomes `failed` with `next_attempt_at` set later. The wait doubles each time, starting at 30s and capped at 6h, with a random part ("equal jitter": half the wait is fixed, half is random). After 10 failures in a row it becomes `dead` and is never retried automatically.

| Failure | Wait before the next try |
|---|---|
| 1 | 15–30 s |
| 2 | 30–60 s |
| 3 | 1–2 min |
| 5 | 4–8 min |
| 9 | ~1–2 h |
| 10 | `dead` |

Total: about 4 hours of trying. Everything is configurable (`DELIVERY_MAX_ATTEMPTS`, `RETRY_BASE_DELAY_MS`, `RETRY_MAX_DELAY_MS`).

**Why:**
- **Backoff:** a receiver that is down needs time to recover. Retrying every second would hammer it and waste our workers.
- **Jitter:** if 1,000 deliveries fail together during an outage, without randomness they would all retry in the same second when it ends, and knock the receiver over again (the "thundering herd").
- **A limit (`dead`):** some receivers never come back. Without a limit, the queue fills with deliveries that will never work.
- **The retry IS the queue:** retrying just sets `next_attempt_at`. The same claim query picks it up when the time comes. No extra machinery.

**Manual replay:** `POST /v1/deliveries/:id/replay` puts a finished delivery (`dead`, `failed` or `succeeded`) back to `pending` with a fresh set of retries. That's how you recover after fixing a receiver. It refuses (`409`) when the delivery is still queued or being sent, because replaying then would send it twice.

**Cost:** Stripe retries for up to 3 days. 4 hours is shorter, but it's one config value.

---

## 11. Circuit breaker per endpoint

**Decision:** Each endpoint counts its failures in a row. At 5, its "circuit opens": the worker skips all of that endpoint's deliveries for 5 minutes. After that, deliveries are tried again. One success closes the circuit and resets the count. One more failure re-opens it for another 5 minutes.

**Why:** Imagine one customer's server is down and has 10,000 deliveries queued. Without a breaker, every worker round is filled with requests that will time out after 10 seconds each, and healthy customers wait behind them. With the breaker, the broken endpoint costs almost nothing while it's down. A test checks exactly this: a broken endpoint gets paused while a healthy one keeps receiving.

**How it fits:** the claim query simply ignores deliveries whose endpoint has `circuit_open_until` in the future. Paused deliveries keep their place and their retry count. They're not "used up" while the endpoint is paused.

**Cost:** When the pause ends, a whole batch for that endpoint may be tried at once (a textbook breaker lets exactly one "probe" through first). At this scale it's a few wasted requests. The improvement is to claim at most one delivery per endpoint in the "half-open" state.

---

## 12. SSRF protection: never call private addresses

**Decision:** Relay refuses to send to any private, local or reserved IP address: `127.0.0.0/8`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16` (cloud metadata), `::1`, `fc00::/7`, and others (full list in `src/lib/ssrf.ts`). It checks in two places:
1. **At registration:** URLs like `http://localhost` or `http://10.0.0.5` are rejected with `400 destination_not_allowed`.
2. **At connection time:** a custom DNS lookup checks the actual IP address we're about to connect to. If any address the hostname resolves to is private, the delivery fails and goes straight to `dead` (retrying can't fix it).

**Why:** Relay makes HTTP requests to URLs that strangers type in. Without this, someone registers `http://169.254.169.254/latest/meta-data/` and Relay fetches our own cloud credentials, or pokes at internal services. Checking only the URL text isn't enough. `evil.com` can resolve to `127.0.0.1`, or change what it resolves to after registration ("DNS rebinding"). That's why check #2 runs on the exact IP we connect to.

**Also:** redirects are never followed (a redirect could point to a private address), and the sender uses `node:http` instead of `fetch` because that's what lets us plug in the DNS check.

**Cost:** For local testing you need `ALLOW_PRIVATE_DESTINATIONS=true`, or a public test URL like webhook.site.

---

## 13. Signed webhooks (HMAC-SHA256)

**Decision:** Every delivery has a `Relay-Signature: t=<unix time>,v1=<hex>` header. `v1` = HMAC-SHA256 of `"<t>.<raw body>"`, keyed with the endpoint's secret (shown once when the endpoint is created). Same scheme as Stripe.

**Why:** A receiver's webhook URL is public. Anyone could POST a fake `order.paid` to it. The signature proves the request came from someone who knows the secret (only Relay) and that the body wasn't changed. The timestamp is part of what's signed, so receivers can reject anything older than 5 minutes. A captured request can't be replayed later.

**Details that matter:**
- Signed over the **raw bytes**, not re-serialized JSON. Key order or whitespace changes would break the signature otherwise.
- Compared with `timingSafeEqual`, so an attacker can't learn the right signature byte by byte from response times.
- Re-signed on every retry, so retries carry a fresh timestamp.

**Cost:** No secret rotation yet. Rotating means a period where both old and new secrets are valid (multiple `v1=` values in the header).

---

## 14. API keys: stored as hashes, cached for 30s

**Decision:** Every `/v1` request needs `Authorization: Bearer rk_...`. Keys are 256 random bits. The database stores only the SHA-256 of each key (plus a short prefix so humans can tell keys apart). Keys are created from the terminal (`npm run api-key -- create "name"`), never over HTTP.

**Why:**
- **Hash, not the key:** if the database leaks, the keys still can't be used. It's the same idea as passwords.
- **SHA-256 and not bcrypt:** bcrypt is slow on purpose, to protect *weak* human passwords from guessing. A 256-bit random key can't be guessed anyway, so a fast hash is enough, and it keeps every request fast.
- **30-second cache:** checking Postgres on every request adds a database round trip to every API call. Valid keys are remembered in memory for 30s. `last_used_at` is written at most once a minute per key.
- **Same error for unknown and revoked keys:** gives no hints to someone guessing.

**Cost:** A key revoked from another process still works for up to 30 seconds on servers that cached it. Single-tenant: every key sees every endpoint and event (there are no "accounts" yet).

---

## 15. Rate limiting: token bucket per API key

**Decision:** Each key gets a bucket of 100 tokens that refills at 20 per second. Each request costs one token. An empty bucket means `429 Too Many Requests` with a `Retry-After` header. Every response has `RateLimit-Limit` / `RateLimit-Remaining`.

**Why a token bucket:** it allows short bursts (a batch job sending 50 events at once is fine) while capping the long-run average. A simple "600 per minute" counter allows 1,200 requests in 2 seconds around the minute boundary.

**Cost:** Buckets live in the API process's memory. With 3 API servers, a key could make 3× the requests. The fix is a shared store (Redis `INCR`, or a Postgres table) when there's more than one server.

---

## 16. Dashboard: React + polling, served by the API

**Decision:** The dashboard (`dashboard/`) is a React + Vite app that only uses the public API, with the same API key as any other client. "Live" status comes from polling every 2–3 seconds (paused while the browser tab is hidden). In production the API serves the built files at `/dashboard/`, so there is one thing to deploy.

**Why:**
- **Only the public API:** the dashboard has no secret backdoor. Anything it can do, a customer's script can do. That also kept the API honest: building the dashboard showed it needed `GET /v1/stats`, `GET /v1/deliveries?status=` and `PATCH /v1/endpoints/:id`.
- **Polling instead of WebSockets / Server-Sent Events:** delivery status changes every few seconds at most, and polling a few small JSON endpoints is simple, survives restarts and proxies, and needs no extra server state. SSE would be the upgrade if many people watched the dashboard at once.
- **Same origin:** in development Vite proxies `/v1` to the API. In production the API serves the page. Either way the browser sees one origin, so no CORS setup.

**Cost:** The API key is kept in `localStorage`, so any script running on the page could read it. Acceptable for an internal admin tool with no third-party scripts. A public product would use a login session with an HttpOnly cookie instead.

---

## 17. Measure first, then cut database round trips

**Decision:** Recording a delivery attempt is one SQL statement (three CTEs: update the delivery, insert the attempt, update the endpoint's circuit breaker) instead of a transaction with five round trips.

**Why:** The load test (`npm run loadtest`, results in `bench/RESULTS.md`) showed the worker spending most of its time waiting on the database, not on HTTP. Against a remote database (~77 ms per round trip), 5 round trips per attempt cost ~400 ms. One statement is still atomic (a single Postgres statement either fully happens or doesn't), so no guarantee was lost. Result: **+62% delivery throughput, −48% median end-to-end latency.**

**Cost:** One bigger SQL statement is harder to read than three small ones, so it's heavily commented. The same change would speed up ingest (4 round trips today), but `events.service.ts` was kept as explicit steps because it's the clearest illustration of decision 2.

---

## 18. Shipping: one Docker image, CI on every push

**Decision:**
- **One image** runs either the API (`node dist/index.js`, the default, which applies migrations first) or the worker (`node dist/worker.js`). Multi-stage build: the final image has only compiled JS, production dependencies, the built dashboard and the SQL migrations. It runs as a non-root user.
- **GitHub Actions** on every push: type-check, the full test suite against a real Postgres service container, build, dashboard build, the load test (results on the run's summary page), and a Docker build.
- **Free-tier deploy** (Render + Neon): `RUN_WORKER_IN_PROCESS=true` runs the worker inside the API process, because a separate worker process isn't free. That knowingly gives up decision 8's isolation to make a public demo cost nothing. Flipping one variable and adding a worker service restores it.

**Why:** "Works on my machine" isn't enough for a delivery system. CI proves every commit passes the same tests on a clean machine, and the image makes the deploy repeatable.

---

## 19. Fairness: one slow receiver must not slow down everyone else

**The bug:** The worker worked in rounds: claim 10 deliveries, send them, wait for **all 10** to finish, then claim again. Deliveries were taken oldest first, with no limit per endpoint. So if one customer's URL was slow and had a big backlog, it took most of the 10 slots, and every round waited for its 10-second timeout. Healthy customers' webhooks went from ~14 ms to ~23 seconds.

**Decision:** Two changes, and each fixes half of the problem:
1. **Slots, not rounds.** The worker has `WORKER_BATCH_SIZE` slots. When one delivery finishes, its slot is refilled right away. A slow delivery only blocks its own slot.
2. **A cap per endpoint.** At most `WORKER_MAX_IN_FLIGHT_PER_ENDPOINT` (default 3) deliveries are sent to one endpoint at a time. The claim query takes each endpoint's oldest few due deliveries minus the ones already in flight, so a big backlog for one endpoint can't fill every slot.

**Proof:** a test with 20 deliveries queued for a receiver that never answers, then 1 for a healthy receiver. Before the fix, the healthy one waited 3.9 s. Now it arrives in well under 1 s.

**Cost:**
- The claim query is more complex (it looks at each active endpoint), so migration 005 adds two indexes for it.
- The cap is per check, not a hard lock: two workers claiming at the same moment can each see free room, so one endpoint can briefly get up to (cap x number of workers).
- A single very busy, healthy endpoint is now limited to 3 at a time per worker. Raise the cap if one big customer needs more.

---

## 20. A public demo that's safe to leave open

**Problem:** Recruiters and visitors opening the live link saw a login box asking for an API key they didn't have, so they couldn't see anything.

**Decision:** A **"Try the demo"** button (or a link ending in `/dashboard/?demo`) calls `POST /demo/session`, which hands out a fresh **demo API key**. Demo keys are limited:
- **Separate data.** `api_keys`, `endpoints` and `events` have an `is_demo` flag. Every query filters on it, so demo keys see only demo data and real keys only real data. Even with a real id, a demo key gets 404.
- **No custom URLs.** A demo key can't add endpoints. Otherwise anyone could use Relay to send requests to any website. Demo events go only to **3 receivers built into Relay** (`POST /demo/receiver/:mode`):
  - `reliable` always answers 200.
  - `flaky` fails about half the time, so you see retries.
  - `down` always fails, so you see the circuit breaker and dead deliveries.

  Like a careful real receiver, they first **check the HMAC signature** and reject anything Relay didn't sign.
- **Limits.**
  - Demo payloads are at most 2 KB.
  - At most 300 demo events per hour, across all visitors.
  - All demo keys share one rate-limit bucket, because anyone can get a new demo key.
  - `/demo/session` itself is rate limited.
- **Cleanup.** Demo events and keys older than 24 hours are deleted whenever a new demo session starts, so no scheduler is needed.

**Cost:**
- Demo visitors share one demo space and can see each other's demo events. That's fine for a demo, and per-visitor spaces would need real multi-tenancy.
- The receivers are reached over the public internet (`RENDER_EXTERNAL_URL`), so the demo shows real HTTP deliveries, not a simulation.
- Turn the demo off with `DEMO_ENABLED=false`.
