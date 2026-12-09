import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';
import { runWorkerOnce, type WorkerOptions } from '../src/modules/deliveries/deliveries.worker';
import { api, createEndpoint, resetDatabase } from './helpers';

const workerOptions: WorkerOptions = {
  batchSize: 10,
  maxInFlightPerEndpoint: 5,
  pollIntervalMs: 50,
  timeoutMs: 2_000,
  leaseMs: 60_000,
  maxAttempts: 3,
  baseDelayMs: 30_000,
  maxDelayMs: 60 * 60_000,
  circuitBreakerThreshold: 100,
  circuitBreakerCooldownMs: 60_000,
  allowPrivateDestinations: true,
};

// The demo receivers live inside Relay, so the worker must reach Relay over real HTTP.
// One app instance listens on a port and plays "this server, seen from outside".
let server: http.Server;
let baseUrl: string;
let demoApp: ReturnType<typeof createApp>;

beforeAll(async () => {
  server = http.createServer(createApp());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  demoApp = createApp({
    demo: { enabled: true, receiverBaseUrl: baseUrl, sessionRateLimit: { perSecond: 100, burst: 100 } },
  });
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Clicks "Try the demo" and returns a client that uses the demo key. */
async function startDemo() {
  const res = await request(demoApp).post('/demo/session').expect(201);
  expect(res.body).toMatchObject({ demo: true, apiKey: expect.stringMatching(/^rk_/) });
  const agent = request.agent(demoApp);
  agent.set('Authorization', `Bearer ${res.body.apiKey}`);
  return agent;
}

describe('Public demo (decision 20)', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it('gives a working demo key with 3 built-in receivers and a sample event', async () => {
    const demo = await startDemo();

    const endpoints = await demo.get('/v1/endpoints').expect(200);
    expect(endpoints.body.data.map((e: { url: string }) => e.url).sort()).toEqual([
      `${baseUrl}/demo/receiver/down`,
      `${baseUrl}/demo/receiver/flaky`,
      `${baseUrl}/demo/receiver/reliable`,
    ]);

    const events = await demo.get('/v1/events').expect(200);
    expect(events.body.data).toHaveLength(1);
    expect(events.body.data[0].eventType).toBe('order.created');
  });

  it('keeps demo data and real data completely apart', async () => {
    // Real side: one endpoint, one event, one delivery.
    const realEndpoint = await createEndpoint({ url: 'https://example.com/hooks' });
    const realEvent = await api.post('/v1/events').send({ eventType: 'invoice.paid', payload: { a: 1 } }).expect(201);
    expect(realEvent.body.deliveriesCreated).toBe(1);
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM deliveries WHERE event_id = $1', [
      realEvent.body.id,
    ]);
    const realDeliveryId = rows[0]!.id;

    const demo = await startDemo();

    // The demo sees only demo things...
    const demoEndpoints = await demo.get('/v1/endpoints').expect(200);
    expect(demoEndpoints.body.data).toHaveLength(3);
    const demoEvents = await demo.get('/v1/events').expect(200);
    expect(demoEvents.body.data.map((e: { id: string }) => e.id)).not.toContain(realEvent.body.id);
    const demoDeliveries = await demo.get('/v1/deliveries').expect(200);
    expect(demoDeliveries.body.data.map((d: { id: string }) => d.id)).not.toContain(realDeliveryId);
    const demoStats = await demo.get('/v1/stats').expect(200);
    expect(demoStats.body.endpoints.total).toBe(3);

    // ...and can't open or change real ones, even with their ids.
    await demo.get(`/v1/events/${realEvent.body.id}`).expect(404);
    await demo.get(`/v1/endpoints/${realEndpoint.id}`).expect(404);
    await demo.patch(`/v1/endpoints/${realEndpoint.id}`).send({ isActive: false }).expect(404);
    await demo.get(`/v1/deliveries/${realDeliveryId}`).expect(404);
    await pool.query(`UPDATE deliveries SET status = 'dead' WHERE id = $1`, [realDeliveryId]);
    await demo.post(`/v1/deliveries/${realDeliveryId}/replay`).expect(404);

    // A demo event is only delivered to demo endpoints.
    const demoEvent = await demo.post('/v1/events').send({ eventType: 'invoice.paid', payload: { b: 2 } }).expect(201);
    expect(demoEvent.body.deliveriesCreated).toBe(3);

    // The real side doesn't see any of the demo.
    const realEndpoints = await api.get('/v1/endpoints').expect(200);
    expect(realEndpoints.body.data.map((e: { id: string }) => e.id)).toEqual([realEndpoint.id]);
    const realEvents = await api.get('/v1/events').expect(200);
    expect(realEvents.body.data.map((e: { id: string }) => e.id)).toEqual([realEvent.body.id]);
    const realStats = await api.get('/v1/stats').expect(200);
    expect(realStats.body).toMatchObject({ eventsLast24h: 1, endpoints: { total: 1 } });
  });

  it('does not let a demo key add endpoints (no sending webhooks to URLs a visitor picks)', async () => {
    const demo = await startDemo();
    const res = await demo.post('/v1/endpoints').send({ url: 'https://example.com/hooks' }).expect(403);
    expect(res.body.error.code).toBe('demo_read_only');
  });

  it('refuses big demo events', async () => {
    const demo = await startDemo();
    const res = await demo
      .post('/v1/events')
      .send({ eventType: 'order.created', payload: { notes: 'x'.repeat(3000) } })
      .expect(400);
    expect(res.body.error.code).toBe('demo_payload_too_large');
  });

  it('delivers demo events to the built-in receivers, which check the signature', async () => {
    const demo = await startDemo(); // the sample event creates one delivery per receiver
    await runWorkerOnce(workerOptions);

    const endpoints = await demo.get('/v1/endpoints').expect(200);
    const modeOf = new Map<string, string>(
      endpoints.body.data.map((e: { id: string; url: string }) => [e.id, e.url.split('/').pop()!]),
    );
    const deliveries = await demo.get('/v1/deliveries').expect(200);
    const byMode = new Map<string, { id: string; status: string; lastStatusCode: number }>(
      deliveries.body.data.map((d: { endpointId: string }) => [modeOf.get(d.endpointId)!, d]),
    );

    const reliable = byMode.get('reliable')!;
    expect(reliable).toMatchObject({ status: 'succeeded', lastStatusCode: 200 });
    const detail = await demo.get(`/v1/deliveries/${reliable.id}`).expect(200);
    expect(JSON.parse(detail.body.attempts[0].responseBody)).toMatchObject({ received: true, signatureVerified: true });

    expect(byMode.get('down')).toMatchObject({ status: 'failed', lastStatusCode: 503 });
    expect([200, 500]).toContain(byMode.get('flaky')!.lastStatusCode);
  });

  it('demo receivers reject requests that were not signed by Relay', async () => {
    const res = await request(demoApp)
      .post('/demo/receiver/reliable')
      .set('Content-Type', 'application/json')
      .send('{"fake":true}')
      .expect(401);
    expect(res.body.error.code).toBe('invalid_signature');
    await request(demoApp).post('/demo/receiver/banana').send('{}').expect(404);
  });

  it('deletes demo data older than a day when a new demo starts', async () => {
    await startDemo();
    await pool.query(`UPDATE events SET created_at = now() - interval '2 days' WHERE is_demo`);
    await pool.query(`UPDATE api_keys SET created_at = now() - interval '2 days' WHERE is_demo`);

    await startDemo();

    const { rows } = await pool.query<{ events: number; keys: number }>(
      `SELECT (SELECT count(*)::int FROM events WHERE is_demo AND created_at < now() - interval '1 day') AS events,
              (SELECT count(*)::int FROM api_keys WHERE is_demo AND created_at < now() - interval '1 day') AS keys`,
    );
    expect(rows[0]).toEqual({ events: 0, keys: 0 });
  });

  it('can be turned off', async () => {
    const off = createApp({
      demo: { enabled: false, receiverBaseUrl: baseUrl, sessionRateLimit: { perSecond: 1, burst: 1 } },
    });
    await request(off).post('/demo/session').expect(404);
  });
});
