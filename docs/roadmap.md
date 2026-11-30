# Roadmap

| Week | Goal | Status |
|---|---|---|
| 1 | Ingestion API: endpoints, events, fan-out, idempotency, tests | ✅ Done |
| 2 | Delivery worker: BullMQ queue, HTTP delivery with timeouts, record every attempt | ⏳ Next |
| 3 | Reliability: exponential backoff + jitter, dead-letter state, manual replay, circuit breaker per endpoint | |
| 4 | Security: HMAC-SHA256 signatures, API keys, rate limiting, SSRF protection (block private IPs) | |
| 5 | React dashboard: endpoints, event log, live delivery status, replay button | |
| 6 | Ship it: Dockerfile, GitHub Actions CI, k6 load test with real numbers, deploy, final README | |

## Week 2 plan (next)

1. Add a `delivery_attempts` table (one row per HTTP try: status code, response time, error).
2. After the ingest transaction commits, enqueue one BullMQ job per delivery.
3. Worker: load the delivery, `POST` the payload to the endpoint with a 10s timeout, and record the attempt.
4. A 2xx response sets the status to `succeeded`. Anything else sets it to `failed` (retries come in week 3).
5. Recovery sweep: on startup, re-enqueue deliveries that are due but not queued (proves decision 1).
6. Tests with a local fake receiver that can be told to succeed, fail or hang.

## Known limitations (on purpose, for now)

- Single tenant: there is no "account" concept yet. Every endpoint and event is global.
- Idempotency keys never expire.
- No authentication on the API until week 4. Don't expose it to the internet before then.
