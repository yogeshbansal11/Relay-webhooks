# Relay

**Reliable webhook delivery as a service.** Your app sends Relay an event (`order.created`, `invoice.paid`, ...). Relay works out who is subscribed and delivers it to each subscriber's URL. Failed deliveries are retried, duplicates are prevented, and every attempt is logged.

This is the problem Stripe, GitHub and Shopify each solve internally for their webhooks. Relay is a standalone, open implementation of it.

> **Status: Week 5 of 6.** The service (ingestion, idempotency, fan-out, delivery, retries, dead deliveries + replay, circuit breaker, signatures, API keys, rate limiting, SSRF protection) and the React dashboard are done and tested. See the [roadmap](docs/roadmap.md).

## Why this exists

Sending a webhook looks like one `fetch()` call. In production it isn't:

- The receiver is down, slow, or returns 500, so you need **retries with backoff**.
- Your own client times out and resends, so you need **idempotency** or you create the same event twice.
- One broken receiver must not slow down delivery to everyone else.
- Receivers need to **verify** a webhook really came from you (signatures).
- When something fails, someone has to see **what was sent, when, and what came back**.

## Architecture

```mermaid
flowchart LR
    C[Client app] -- "POST /v1/events<br/>Idempotency-Key" --> API[Relay API<br/>Express + TypeScript]
    API -- "1 transaction:<br/>event + deliveries" --> PG[(PostgreSQL<br/>data + queue)]
    W[Delivery worker] -- "claims due deliveries<br/>FOR UPDATE SKIP LOCKED" --> PG
    W -- "HTTP POST" --> E1[Subscriber A]
    W -- "HTTP POST" --> E2[Subscriber B]
```

Postgres is the only piece of infrastructure: it stores everything and is also the worker's queue (see [decision 1](docs/decisions.md)).

**The flow:**
1. A client sends `POST /v1/events`, optionally with an `Idempotency-Key` header.
2. In **one transaction**, Relay saves the event and creates one `pending` delivery row for each active endpoint subscribed to that event type (fan-out).
3. A separate worker process claims due deliveries, `POST`s each one to its endpoint (10s timeout), and records every attempt. If a worker crashes mid-send, its lease runs out and another worker picks the delivery up.
4. A failed delivery is retried later with exponential backoff and jitter. After 10 failures in a row it is `dead`, and can be replayed by hand.
5. If an endpoint fails 5 times in a row, it is paused for 5 minutes (circuit breaker), so it can't slow down everyone else.

The design decisions and their tradeoffs are in [docs/decisions.md](docs/decisions.md).

## Quick start

**Needs:** Node.js 22+, and Docker Desktop (for Postgres). No Docker? See "Without Docker" below.

```bash
npm install
cp .env.example .env          # Windows PowerShell: copy .env.example .env
docker compose up -d          # starts Postgres (skip if you use Neon)
npm run migrate               # creates the tables
npm run api-key -- create "my laptop"   # prints an API key: copy it
npm run dev                   # terminal 1: API on http://localhost:3000
npm run dev:worker            # terminal 2: the delivery worker
npm run dashboard:install     # once
npm run dashboard             # terminal 3: dashboard on http://localhost:5173/dashboard/
```

Check it's alive: open http://localhost:3000/health and you should see `{"status":"ok"}`.

Then open [`requests.http`](requests.http) in VS Code (with the REST Client extension) and click through the example requests.

**Without Docker:** create a free Postgres database on [Neon](https://neon.tech), make two databases (`relay` and `relay_test`), and put their connection strings in `.env` as `DATABASE_URL` and `TEST_DATABASE_URL`.

## API (v1)

Every `/v1` request needs an API key: `Authorization: Bearer rk_...`. Create one with `npm run api-key -- create "name"` (also `list` and `revoke <id>`). Each key is rate limited (100-request burst, 20/s sustained). Over the limit you get `429` with `Retry-After`.

| Method | Path | What it does |
|---|---|---|
| `GET` | `/health` | API + database health check (no key needed) |
| `GET` | `/v1/stats` | Delivery counts by status, events in the last 24h, endpoint health |
| `POST` | `/v1/endpoints` | Register a URL to receive events. Returns its signing secret **once**. |
| `GET` | `/v1/endpoints` | List endpoints |
| `GET` | `/v1/endpoints/:id` | Get one endpoint (includes circuit breaker state) |
| `PATCH` | `/v1/endpoints/:id` | `{"isActive": false}` pauses an endpoint, `true` resumes it |
| `POST` | `/v1/events` | Accept an event and fan it out. Supports `Idempotency-Key`. |
| `GET` | `/v1/events?limit=20` | Recent events, newest first |
| `GET` | `/v1/events/:id` | One event plus the status of each delivery |
| `GET` | `/v1/deliveries?status=dead` | Deliveries, most recently changed first (filter by `status`, `endpointId`) |
| `GET` | `/v1/deliveries/:id` | One delivery plus every HTTP attempt (status, duration, error) |
| `POST` | `/v1/deliveries/:id/replay` | Send a finished delivery again, with a fresh set of retries |

### Idempotency

Send an `Idempotency-Key` header with `POST /v1/events`:

| Situation | Response |
|---|---|
| New key | `201 Created`: event saved and fanned out |
| Same key, same body (a retry) | `200 OK` with the **original** event and header `Idempotent-Replayed: true`. Nothing is duplicated. |
| Same key, different body | `409 Conflict` (`idempotency_key_reused`) |

"Same body" ignores JSON key order: `{"a":1,"b":2}` equals `{"b":2,"a":1}`.

It holds under concurrency: a test fires 10 identical requests at once and checks that exactly one event and one set of deliveries are created.

### What a subscriber receives

```http
POST /your/webhook/url
Content-Type: application/json
Relay-Event-Id: 5f0c...        # use this to ignore duplicates
Relay-Event-Type: order.created
Relay-Delivery-Id: 9a1b...
Relay-Attempt: 1
Relay-Signature: t=1764590400,v1=5257a869e7ec...   # HMAC-SHA256, see below

{ "id": "5f0c...", "type": "order.created", "createdAt": "2026-12-01T10:00:00.000Z", "data": { "orderId": "ord_1001" } }
```

Any `2xx` response counts as success. Anything else (or no answer within 10s) is a failure, and is retried later: 30s, 1m, 2m, 4m... (with jitter), up to 10 attempts.

### Verifying a webhook (for receivers)

Your webhook URL is public, so check every request really came from Relay. Use the `secret` you got when you registered the endpoint:

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

function isFromRelay(secret: string, header: string, rawBody: string): boolean {
  const { t, v1 } = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false; // older than 5 min: reject
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  const received = Buffer.from(v1 ?? '', 'hex');
  return received.length === expected.length && timingSafeEqual(expected, received);
}
```

Use the **raw** request body, not re-serialized JSON. Relay also refuses to deliver to private or local addresses (`localhost`, `10.x`, `169.254.169.254`...) to prevent SSRF.

### Delivery lifecycle

```mermaid
stateDiagram-v2
    [*] --> pending: event received
    pending --> in_progress: worker claims it
    in_progress --> succeeded: 2xx
    in_progress --> failed: error, retries left
    failed --> in_progress: retry time reached
    in_progress --> dead: 10th failure in a row
    dead --> pending: manual replay
    succeeded --> pending: manual replay
```

### Errors

Every error has the same shape:

```json
{ "error": { "code": "validation_error", "message": "The request is invalid", "details": [ { "path": "url", "message": "..." } ] } }
```

## Dashboard

A React app in [`dashboard/`](dashboard/) that uses the same public API (and API key) as any client:

- **Stats bar:** events in the last 24h, delivered / waiting / retrying / dead, paused endpoints.
- **Events:** recent events with "2/3 delivered". Click one to see each delivery, then click a delivery to see every attempt (status code, time, error, response body) and **Replay** it.
- **Endpoints:** add one (the signing secret is shown once), see if it's healthy or paused by the circuit breaker, pause or resume it.
- **Dead:** deliveries that failed too many times, with **Replay** and **Replay all**.

It refreshes every few seconds. In development run `npm run dashboard`. In production, `npm run dashboard:build` and the API serves it at `/dashboard/`.

## Tests

```bash
npm test
```

These are integration tests against a real Postgres test database (`TEST_DATABASE_URL`), not mocks. They cover fan-out rules, validation, idempotency (including the 10-concurrent-requests race) and error handling. The worker tests send real HTTP requests to a local fake receiver that can succeed, fail, redirect or hang, and check that two workers running at once never send the same delivery twice. As a safety check, the tests refuse to run if the database name doesn't contain `test`.

## Project structure

```
relay/
├── migrations/              # SQL migrations, applied in file-name order
├── src/
│   ├── index.ts             # starts the HTTP server + graceful shutdown
│   ├── worker.ts            # starts the delivery worker + graceful shutdown
│   ├── app.ts               # builds the Express app (tests use this directly)
│   ├── config.ts            # env vars, validated at startup with zod
│   ├── logger.ts            # structured JSON logs (pino)
│   ├── db/
│   │   ├── pool.ts          # Postgres pool + withTransaction()
│   │   └── migrate.ts       # tiny migration runner (advisory-locked)
│   ├── lib/                 # errors, validation, hashing, canonical JSON
│   ├── middleware/          # 404 + central error handler
│   └── modules/
│       ├── endpoints/       # schema → repository → routes
│       ├── events/          # schema → repository → service → routes
│       ├── deliveries/      # repository → sender (HTTP) → worker (loop) → routes
│       ├── api-keys/        # create / check / revoke keys
│       └── stats/           # numbers for the dashboard
├── dashboard/               # React + Vite dashboard (its own package.json)
├── tests/                   # vitest + supertest integration tests
├── docs/                    # design decisions + roadmap
├── docker-compose.yml       # local Postgres (optional)
└── requests.http            # clickable API examples
```

Each module follows the same layers: **schema** (validates input) → **repository** (the only place with SQL) → **service** (business rules, transactions) → **routes** (HTTP in/out).

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start the API with auto-reload |
| `npm run dev:worker` | Start the delivery worker with auto-reload |
| `npm run migrate` | Apply pending database migrations |
| `npm test` | Run all tests |
| `npm run typecheck` | Type-check without building |
| `npm run build` / `npm start` | Compile to `dist/` and run the compiled build |

## Tech

TypeScript · Node.js 22 · Express 5 · PostgreSQL 16 (also the job queue) · zod · pino · Vitest + Supertest · Docker Compose. Coming next: React dashboard, GitHub Actions, k6 load tests.
