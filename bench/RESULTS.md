# Load test results

Run with `npm run loadtest` (script: [`load-test.ts`](load-test.ts)). It starts the real API, the real worker and a local receiver in one process, sends events over real HTTP with an API key, and waits until every delivery has arrived.

## Setup for the numbers below

- Laptop (Windows 11, Node 22) → **Neon Postgres in Singapore, over the internet**. One database round trip (`SELECT 1`) takes ~77 ms, and that dominates everything.
- 300 events × 2 endpoints = 600 deliveries. 20 concurrent clients. Worker batch 50. DB pool 20.
- Run on 2026-12-01.

## Before and after one optimization

The first run showed the worker spending most of its time waiting on the database: recording one attempt took **5 round trips** (`BEGIN`, update delivery, insert attempt, update endpoint, `COMMIT`). Those were merged into **one SQL statement** with CTEs (still atomic, see decision 17).

| Metric | Before | After |
|---|---|---|
| Delivery throughput | 35.1 deliveries/s | **56.9 deliveries/s** (+62%) |
| End-to-end latency p50 (accepted → received) | 3,439 ms | **1,799 ms** (−48%) |
| End-to-end latency p95 | 5,412 ms | **3,037 ms** |
| Ingest throughput | 24.6 events/s | **33.4 events/s** |
| Ingest latency p50 (`POST /v1/events`) | 860 ms | **420 ms** |
| Errors / lost deliveries | 0 / 0 | 0 / 0 |

Ingest got faster too, though its code didn't change: the worker now holds database connections for less time, leaving more for the API.

## How to read these numbers

At ~77 ms per round trip, the numbers measure the network to Singapore more than Relay itself. With a database in the same data center (~1 ms round trips), the same code does far more. The GitHub Actions CI runs the load test against a local Postgres (1,000 events, 50 clients) and prints the results on each run's summary page.

**Next bottleneck:** ingest still uses 4 round trips (`BEGIN`, insert event, insert deliveries, `COMMIT`). The same one-statement trick would cut that to 1.
