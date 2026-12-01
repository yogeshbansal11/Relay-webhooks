/**
 * Load test: how fast does Relay accept events, and how long until they reach the receiver?
 *
 *   npm run loadtest                      (defaults: 300 events, 20 at a time, 2 endpoints)
 *   npm run loadtest -- --events 1000 --concurrency 50 --endpoints 3
 *
 * Runs everything in one process against the TEST database (it wipes it first):
 *   - the real Express app on a random port, with a real API key,
 *   - the real delivery worker,
 *   - a local receiver that answers 200 and records when each delivery arrived.
 * Then it fires events over real HTTP and measures:
 *   1. Ingest: latency of POST /v1/events and requests per second.
 *   2. End to end: time from "event accepted" to "receiver got it", and deliveries per second.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
// Types only: the real modules are loaded later, after the environment is set up.
import type * as AppModule from '../src/app';
import type * as MigrateModule from '../src/db/migrate';
import type * as PoolModule from '../src/db/pool';
import type * as ApiKeysModule from '../src/modules/api-keys/api-keys.service';
import type * as WorkerModule from '../src/modules/deliveries/deliveries.worker';

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
}

const EVENTS = arg('events', 300);
const CONCURRENCY = arg('concurrency', 20);
const ENDPOINTS = arg('endpoints', 2);
const WORKER_BATCH = arg('batch', 50);

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: Math.round(percentile(sorted, 50)),
    p95: Math.round(percentile(sorted, 95)),
    p99: Math.round(percentile(sorted, 99)),
    max: Math.round(sorted[sorted.length - 1] ?? 0),
  };
}

async function main() {
  // Configure BEFORE loading any app code: config is read once, at import time.
  require('dotenv').config({ quiet: true });
  const testUrl = process.env.TEST_DATABASE_URL;
  if (!testUrl || !new URL(testUrl).pathname.includes('test')) {
    throw new Error('Set TEST_DATABASE_URL to a database whose name contains "test". This script wipes it.');
  }
  process.env.DATABASE_URL = testUrl;
  process.env.LOG_LEVEL = 'silent';
  process.env.ALLOW_PRIVATE_DESTINATIONS = 'true'; // the receiver is on 127.0.0.1
  process.env.RATE_LIMIT_PER_SECOND = '100000';
  process.env.RATE_LIMIT_BURST = '100000';
  process.env.DB_POOL_MAX ??= '20';

  // require() (not import) so these load only now, after the env vars above are set.
  const { createApp } = require('../src/app') as typeof AppModule;
  const { pool } = require('../src/db/pool') as typeof PoolModule;
  const { runMigrations } = require('../src/db/migrate') as typeof MigrateModule;
  const { createApiKey } = require('../src/modules/api-keys/api-keys.service') as typeof ApiKeysModule;
  const { startWorker, defaultWorkerOptions } = require('../src/modules/deliveries/deliveries.worker') as typeof WorkerModule;

  await runMigrations();
  await pool.query('TRUNCATE delivery_attempts, deliveries, events, endpoints, api_keys CASCADE');
  const { key } = await createApiKey(pool, 'load test');

  // Measure database round-trip time, since it dominates everything else.
  const rttSamples: number[] = [];
  for (let i = 0; i < 10; i++) {
    const t = performance.now();
    await pool.query('SELECT 1');
    rttSamples.push(performance.now() - t);
  }

  // ----- receiver -----
  const acceptedAt = new Map<string, number>(); // event id -> when POST /v1/events returned
  const endToEnd: number[] = [];
  let firstArrival = 0;
  let lastArrival = 0;
  const receiver = http.createServer((req, res) => {
    const eventId = req.headers['relay-event-id'] as string;
    req.resume();
    req.on('end', () => {
      const now = performance.now();
      firstArrival ||= now;
      lastArrival = now;
      const accepted = acceptedAt.get(eventId);
      if (accepted !== undefined) endToEnd.push(now - accepted);
      res.writeHead(200).end('ok');
    });
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  const receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;

  // ----- API -----
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };

  for (let i = 0; i < ENDPOINTS; i++) {
    await fetch(`${base}/v1/endpoints`, { method: 'POST', headers, body: JSON.stringify({ url: receiverUrl }) });
  }

  // Warm up (first requests pay for connection setup), then reset the counters.
  for (let i = 0; i < 3; i++) {
    await fetch(`${base}/v1/events`, { method: 'POST', headers, body: JSON.stringify({ eventType: 'warm.up', payload: {} }) });
  }

  const worker = startWorker({ ...defaultWorkerOptions, batchSize: WORKER_BATCH, pollIntervalMs: 100 });
  const expectedDeliveries = (EVENTS + 3) * ENDPOINTS;

  console.log(`Load test: ${EVENTS} events × ${ENDPOINTS} endpoints, ${CONCURRENCY} concurrent clients, worker batch ${WORKER_BATCH}`);

  // ----- ingest -----
  const ingestLatencies: number[] = [];
  let errors = 0;
  let next = 0;
  const ingestStart = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < EVENTS) {
        const n = next++;
        const t = performance.now();
        const res = await fetch(`${base}/v1/events`, {
          method: 'POST',
          headers: { ...headers, 'Idempotency-Key': `load-${n}` },
          body: JSON.stringify({ eventType: 'order.created', payload: { orderId: `ord_${n}`, total: n } }),
        });
        const done = performance.now();
        if (res.status !== 201) errors++;
        const body = (await res.json()) as { id: string };
        acceptedAt.set(body.id, done);
        ingestLatencies.push(done - t);
      }
    }),
  );
  const ingestSeconds = (performance.now() - ingestStart) / 1000;

  // ----- wait for every delivery to arrive -----
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM deliveries WHERE status = 'succeeded'`);
    if (rows[0]!.n >= expectedDeliveries) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  await worker.stop();

  const { rows: statusRows } = await pool.query<{ status: string; n: number }>(
    'SELECT status, count(*)::int AS n FROM deliveries GROUP BY status',
  );

  const ingest = summarize(ingestLatencies);
  const e2e = summarize(endToEnd);
  const deliverySeconds = (lastArrival - firstArrival) / 1000;
  const rtt = summarize(rttSamples);

  const report = `| Metric | Result |
|---|---|
| Database round trip (\`SELECT 1\`) | p50 ${rtt.p50} ms |
| Events sent | ${EVENTS} (${CONCURRENCY} concurrent clients), ${errors} errors |
| Ingest throughput | **${(EVENTS / ingestSeconds).toFixed(1)} events/s** |
| Ingest latency (\`POST /v1/events\`) | p50 ${ingest.p50} ms · p95 ${ingest.p95} ms · p99 ${ingest.p99} ms |
| Deliveries | ${endToEnd.length} of ${EVENTS * ENDPOINTS} (${statusRows.map((r) => `${r.status}: ${r.n}`).join(', ')}) |
| Delivery throughput | **${(endToEnd.length / deliverySeconds).toFixed(1)} deliveries/s** |
| End-to-end latency (accepted → received) | p50 ${e2e.p50} ms · p95 ${e2e.p95} ms · p99 ${e2e.p99} ms |`;

  console.log(`\n${report}\n`);

  server.close();
  receiver.close();
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
