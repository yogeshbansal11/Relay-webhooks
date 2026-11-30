# Design decisions

Each entry covers what was chosen, why, and what it costs. Interviewers will ask about these, so every one needs an answer you can defend.

---

## 1. Postgres is the source of truth. Redis (from week 2) is only the queue.

**Decision:** Every event and every delivery attempt is stored in Postgres. Redis/BullMQ will only schedule *when* to work on a delivery.

**Why:** If Redis loses data (restart, eviction), we can rebuild the queue from the `deliveries` table, where every row with status `pending`/`failed` and a past `next_attempt_at` is due. Losing the queue loses no events.

**Cost:** Two systems to run instead of one. A Postgres-only queue (`SELECT ... FOR UPDATE SKIP LOCKED`) would also work at this scale, and is a fair alternative to discuss.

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

## 5. At-least-once delivery (from week 2)

**Decision:** Relay guarantees each delivery is attempted until it succeeds or is marked `dead`. It does **not** guarantee exactly-once.

**Why:** Exactly-once over HTTP is impossible in general. If the receiver processes the request but its `200 OK` is lost on the network, we can't tell, so we must retry. Receivers deduplicate using the event `id` we send. This is how Stripe, GitHub and Shopify all work.

---

## 6. Small things that matter

- **Secrets are shown once.** The endpoint signing secret is only in the create response and is never returned again.
- **Malformed ids return 404, not 500.** `GET /v1/events/abc` can never match a row, so we never let Postgres throw an "invalid uuid" error.
- **Config is validated at startup.** A missing `DATABASE_URL` stops the server immediately with a clear message instead of failing on the first request.
- **One error shape everywhere.** Clients can always read `error.code`.
