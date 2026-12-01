# Roadmap

| Week | Goal | Status |
|---|---|---|
| 1 | Ingestion API: endpoints, events, fan-out, idempotency, tests | ✅ Done |
| 2 | Delivery worker: Postgres queue (`SKIP LOCKED`), HTTP delivery with timeouts, record every attempt, crash recovery | ✅ Done |
| 3 | Reliability: exponential backoff + jitter, dead-letter state, manual replay, circuit breaker per endpoint | ✅ Done |
| 4 | Security: HMAC-SHA256 signatures, API keys, rate limiting, SSRF protection (block private IPs) | ✅ Done |
| 5 | React dashboard: endpoints, event log, live delivery status, replay button | ✅ Done |
| 6 | Ship it: Dockerfile, GitHub Actions CI, load test with real numbers, deploy, final README | ⏳ Next |

## Week 2 (done)

- `delivery_attempts` table: one row per HTTP try (status code, duration, error, start of the response body).
- Worker (`npm run dev:worker`) claims due deliveries from Postgres with `FOR UPDATE SKIP LOCKED`. No Redis (decision 1).
- `POST` to the endpoint with a 10s timeout, no redirects. 2xx sets `succeeded`, anything else `failed`.
- Crash recovery via leases: an `in_progress` delivery whose lease ran out is claimed again (decision 7).
- `GET /v1/deliveries/:id` shows a delivery and all its attempts.
- Tests use a local fake receiver that can succeed, fail, redirect or hang.

## Week 3 (done)

- Failed deliveries are retried with exponential backoff + jitter (30s doubling, capped at 6h). See decision 10.
- After 10 failures in a row a delivery is `dead`.
- `POST /v1/deliveries/:id/replay` sends a finished delivery again. `GET /v1/deliveries?status=dead` lists them.
- Circuit breaker: 5 failures in a row pauses an endpoint for 5 minutes (decision 11).

## Week 4 (done)

- Every delivery is signed: `Relay-Signature: t=...,v1=<HMAC-SHA256>` (decision 13).
- API keys on every `/v1` route, stored as SHA-256 hashes, managed with `npm run api-key` (decision 14).
- Token-bucket rate limit per key, `429` + `Retry-After` (decision 15).
- SSRF protection at registration and at connection time, including DNS rebinding (decision 12).

## Week 5 (done)

- React dashboard in `dashboard/`: stats bar, events with per-delivery status, attempt history, endpoints (add, pause/resume, circuit state), dead deliveries with Replay / Replay all.
- Live updates by polling (decision 16). Served by the API at `/dashboard/` once built.
- New API routes for it: `GET /v1/stats`, `PATCH /v1/endpoints/:id`, delivery counts in `GET /v1/events`.

## Known limitations (on purpose, for now)

- Single tenant: there is no "account" concept yet. Every endpoint and event is global.
- Idempotency keys never expire.
