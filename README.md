# Relay

**Reliable webhook delivery as a service.** Your app sends Relay an event (`order.created`, `invoice.paid`, ...). Relay works out who is subscribed and delivers it to each subscriber's URL. Failed deliveries are retried, duplicates are prevented, and every attempt is logged.

This is the problem Stripe, GitHub and Shopify each solve internally for their webhooks. Relay is a standalone, open implementation of it.

> **Status: Week 1 of 6.** Event ingestion, idempotency and fan-out are done and tested. Actual HTTP delivery (the worker) lands in week 2. See the [roadmap](docs/roadmap.md).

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
    API -- "1 transaction:<br/>event + deliveries" --> PG[(PostgreSQL)]
    W[Delivery worker<br/>week 2] -. "picks due deliveries" .-> PG
    W -. "jobs" .- R[(Redis / BullMQ)]
    W -. "signed HTTP POST" .-> E1[Subscriber A]
    W -. "signed HTTP POST" .-> E2[Subscriber B]
```

Solid lines are built. Dotted lines are coming next.

**The flow:**
1. A client sends `POST /v1/events`, optionally with an `Idempotency-Key` header.
2. In **one transaction**, Relay saves the event and creates one `pending` delivery row for each active endpoint subscribed to that event type (fan-out).
3. (Week 2) A worker picks up due deliveries, sends them, and records each attempt, retrying failures with exponential backoff.

The design decisions and their tradeoffs are in [docs/decisions.md](docs/decisions.md).

## Quick start

**Needs:** Node.js 22+, and Docker Desktop (for Postgres). No Docker? See "Without Docker" below.

```bash
npm install
cp .env.example .env          # Windows PowerShell: copy .env.example .env
docker compose up -d          # starts Postgres (and Redis for week 2)
npm run migrate               # creates the tables
npm run dev                   # API on http://localhost:3000
```

Check it's alive: open http://localhost:3000/health and you should see `{"status":"ok"}`.

Then open [`requests.http`](requests.http) in VS Code (with the REST Client extension) and click through the example requests.

**Without Docker:** create a free Postgres database on [Neon](https://neon.tech), make two databases (`relay` and `relay_test`), and put their connection strings in `.env` as `DATABASE_URL` and `TEST_DATABASE_URL`.

## API (v1)

| Method | Path | What it does |
|---|---|---|
| `GET` | `/health` | API + database health check |
| `POST` | `/v1/endpoints` | Register a URL to receive events. Returns its signing secret **once**. |
| `GET` | `/v1/endpoints` | List endpoints |
| `GET` | `/v1/endpoints/:id` | Get one endpoint |
| `POST` | `/v1/events` | Accept an event and fan it out. Supports `Idempotency-Key`. |
| `GET` | `/v1/events?limit=20` | Recent events, newest first |
| `GET` | `/v1/events/:id` | One event plus the status of each delivery |

### Idempotency

Send an `Idempotency-Key` header with `POST /v1/events`:

| Situation | Response |
|---|---|
| New key | `201 Created`: event saved and fanned out |
| Same key, same body (a retry) | `200 OK` with the **original** event and header `Idempotent-Replayed: true`. Nothing is duplicated. |
| Same key, different body | `409 Conflict` (`idempotency_key_reused`) |

"Same body" ignores JSON key order: `{"a":1,"b":2}` equals `{"b":2,"a":1}`.

It holds under concurrency: a test fires 10 identical requests at once and checks that exactly one event and one set of deliveries are created.

### Errors

Every error has the same shape:

```json
{ "error": { "code": "validation_error", "message": "The request is invalid", "details": [ { "path": "url", "message": "..." } ] } }
```

## Tests

```bash
npm test
```

These are integration tests against a real Postgres test database (`TEST_DATABASE_URL`), not mocks. They cover fan-out rules, validation, idempotency (including the 10-concurrent-requests race) and error handling. As a safety check, the tests refuse to run if the database name doesn't contain `test`.

## Project structure

```
relay/
├── migrations/              # SQL migrations, applied in file-name order
├── src/
│   ├── index.ts             # starts the HTTP server + graceful shutdown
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
│       └── events/          # schema → repository → service → routes
├── tests/                   # vitest + supertest integration tests
├── docs/                    # design decisions + roadmap
├── docker-compose.yml       # Postgres + Redis for local dev
└── requests.http            # clickable API examples
```

Each module follows the same layers: **schema** (validates input) → **repository** (the only place with SQL) → **service** (business rules, transactions) → **routes** (HTTP in/out).

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start the API with auto-reload |
| `npm run migrate` | Apply pending database migrations |
| `npm test` | Run all tests |
| `npm run typecheck` | Type-check without building |
| `npm run build` / `npm start` | Compile to `dist/` and run the compiled build |

## Tech

TypeScript · Node.js 22 · Express 5 · PostgreSQL 16 · zod · pino · Vitest + Supertest · Docker Compose. Coming next: Redis + BullMQ, React dashboard, GitHub Actions, k6 load tests.
