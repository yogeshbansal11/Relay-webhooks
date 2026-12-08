import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { verifySignature } from '../src/lib/signature';
import { runWorkerOnce, startWorker, type WorkerOptions } from '../src/modules/deliveries/deliveries.worker';
import { startFakeReceiver } from './fake-receiver';
import { api, createEndpoint, resetDatabase } from './helpers';

const options: WorkerOptions = {
  batchSize: 10,
  maxInFlightPerEndpoint: 5,
  pollIntervalMs: 50,
  timeoutMs: 2_000,
  leaseMs: 60_000,
  maxAttempts: 3,
  baseDelayMs: 30_000,
  maxDelayMs: 60 * 60_000,
  // High, so the circuit breaker stays out of the way except in its own tests.
  circuitBreakerThreshold: 100,
  circuitBreakerCooldownMs: 60_000,
  allowPrivateDestinations: true,
};

/** Makes every waiting retry due right now, instead of waiting 30 seconds in a test. */
async function makeRetriesDueNow() {
  await pool.query(`UPDATE deliveries SET next_attempt_at = now() WHERE status IN ('pending', 'failed')`);
}

const orderCreated = { eventType: 'order.created', payload: { orderId: 'ord_1', total: 499 } };

let receiver: Awaited<ReturnType<typeof startFakeReceiver>>;

beforeAll(async () => {
  receiver = await startFakeReceiver();
});

afterAll(async () => {
  await receiver.close();
});

/** Registers the fake receiver, sends one event, and returns the id of the delivery that was created. */
async function createOneDelivery(): Promise<{ eventId: string; deliveryId: string }> {
  await createEndpoint({ url: receiver.url });
  const event = await api.post('/v1/events').send(orderCreated).expect(201);
  const { rows } = await pool.query<{ id: string }>('SELECT id FROM deliveries WHERE event_id = $1', [
    event.body.id,
  ]);
  return { eventId: event.body.id, deliveryId: rows[0]!.id };
}

async function getDelivery(id: string) {
  const res = await api.get(`/v1/deliveries/${id}`).expect(200);
  return res.body;
}

describe('Delivery worker', () => {
  beforeEach(async () => {
    await resetDatabase();
    receiver.reset();
  });

  it('sends the event to the receiver and records a successful attempt', async () => {
    const { eventId, deliveryId } = await createOneDelivery();

    expect(await runWorkerOnce(options)).toBe(1);

    // What the receiver got
    expect(receiver.received).toHaveLength(1);
    const { headers, body } = receiver.received[0]!;
    expect(body).toMatchObject({ id: eventId, type: 'order.created', data: orderCreated.payload });
    expect(headers['content-type']).toBe('application/json');
    expect(headers['relay-event-id']).toBe(eventId);
    expect(headers['relay-delivery-id']).toBe(deliveryId);
    expect(headers['relay-attempt']).toBe('1');

    // What we saved
    const delivery = await getDelivery(deliveryId);
    expect(delivery).toMatchObject({ status: 'succeeded', attemptCount: 1, lastStatusCode: 200, lastError: null });
    expect(delivery.attempts).toHaveLength(1);
    expect(delivery.attempts[0]).toMatchObject({
      attemptNumber: 1,
      succeeded: true,
      statusCode: 200,
      responseBody: '{"received":true}',
    });
    expect(delivery.attempts[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it('marks the delivery failed when the receiver returns 500', async () => {
    receiver.setBehaviour('fail');
    const { deliveryId } = await createOneDelivery();

    await runWorkerOnce(options);

    const delivery = await getDelivery(deliveryId);
    expect(delivery).toMatchObject({ status: 'failed', lastStatusCode: 500 });
    expect(delivery.attempts[0]).toMatchObject({
      succeeded: false,
      statusCode: 500,
      error: 'Receiver responded with HTTP 500',
      responseBody: 'database is down',
    });
  });

  it('gives up on a receiver that never answers, and records a timeout', async () => {
    receiver.setBehaviour('hang');
    const { deliveryId } = await createOneDelivery();

    await runWorkerOnce({ ...options, timeoutMs: 300 });

    const delivery = await getDelivery(deliveryId);
    expect(delivery.status).toBe('failed');
    expect(delivery.attempts[0]).toMatchObject({ statusCode: null, error: 'Timed out after 300ms' });
    expect(delivery.attempts[0].durationMs).toBeGreaterThanOrEqual(250);
  });

  it('does not follow redirects (a 3xx counts as a failure)', async () => {
    receiver.setBehaviour('redirect');
    const { deliveryId } = await createOneDelivery();

    await runWorkerOnce(options);

    const delivery = await getDelivery(deliveryId);
    expect(delivery).toMatchObject({ status: 'failed', lastStatusCode: 302 });
    expect(receiver.received).toHaveLength(1);
  });

  it('records a network error when nothing is listening at the URL', async () => {
    // Port 1 on localhost: nothing listens there, so the connection is refused.
    await createEndpoint({ url: 'http://127.0.0.1:1/webhooks' });
    const event = await api.post('/v1/events').send(orderCreated).expect(201);

    await runWorkerOnce(options);

    const detail = await api.get(`/v1/events/${event.body.id}`).expect(200);
    expect(detail.body.deliveries[0]).toMatchObject({ status: 'failed', lastStatusCode: null });
    expect(detail.body.deliveries[0].lastError).toMatch(/^Network error/);
  });

  it('returns 0 and sends nothing when no delivery is due', async () => {
    expect(await runWorkerOnce(options)).toBe(0);
    expect(receiver.received).toHaveLength(0);
  });

  it('does not send a delivery twice', async () => {
    await createOneDelivery();

    await runWorkerOnce(options);
    await runWorkerOnce(options);

    expect(receiver.received).toHaveLength(1);
  });

  it('never sends the same delivery twice when two workers run at the same time', async () => {
    // 20 endpoints, all pointing at the receiver, so one event creates 20 deliveries.
    await pool.query(
      `INSERT INTO endpoints (url, secret)
       SELECT $1, 'whsec_test' FROM generate_series(1, 20)`,
      [receiver.url],
    );
    await api.post('/v1/events').send(orderCreated).expect(201);

    // Two workers, each allowed to take all 20.
    const [a, b] = await Promise.all([
      runWorkerOnce({ ...options, batchSize: 20 }),
      runWorkerOnce({ ...options, batchSize: 20 }),
    ]);

    expect(a + b).toBe(20);
    expect(receiver.received).toHaveLength(20);
    const deliveryIds = receiver.received.map((r) => r.headers['relay-delivery-id']);
    expect(new Set(deliveryIds).size).toBe(20);
  });

  describe('crash recovery', () => {
    it('picks up a delivery whose worker crashed (its lease ran out)', async () => {
      const { deliveryId } = await createOneDelivery();
      // Pretend a worker claimed it and then crashed: 'in_progress' with an expired lease.
      await pool.query(
        `UPDATE deliveries SET status = 'in_progress', locked_until = now() - interval '1 second' WHERE id = $1`,
        [deliveryId],
      );

      expect(await runWorkerOnce(options)).toBe(1);
      expect((await getDelivery(deliveryId)).status).toBe('succeeded');
    });

    it('leaves alone a delivery another worker is still sending (lease not expired)', async () => {
      const { deliveryId } = await createOneDelivery();
      await pool.query(
        `UPDATE deliveries SET status = 'in_progress', locked_until = now() + interval '1 minute' WHERE id = $1`,
        [deliveryId],
      );

      expect(await runWorkerOnce(options)).toBe(0);
      expect(receiver.received).toHaveLength(0);
    });
  });

  it('returns 404 for an unknown delivery', async () => {
    await api.get('/v1/deliveries/9b2f4c1e-0000-4000-8000-000000000000').expect(404);
    await api.get('/v1/deliveries/not-a-uuid').expect(404);
  });

  describe('retries (week 3)', () => {
    it('schedules a retry with backoff after a failure, instead of retrying at once', async () => {
      receiver.setBehaviour('fail');
      const { deliveryId } = await createOneDelivery();

      const before = Date.now();
      await runWorkerOnce(options);

      const delivery = await getDelivery(deliveryId);
      expect(delivery.status).toBe('failed');
      // 1st retry waits between 15s and 30s (base delay 30s, with jitter). Allow 5s for clock differences.
      const waitMs = new Date(delivery.nextAttemptAt).getTime() - before;
      expect(waitMs).toBeGreaterThan(15_000 - 5_000);
      expect(waitMs).toBeLessThan(30_000 + 5_000);

      // Not due yet, so the worker leaves it alone.
      expect(await runWorkerOnce(options)).toBe(0);
    });

    it('retries a failed delivery when its time comes', async () => {
      receiver.setBehaviour('fail');
      const { deliveryId } = await createOneDelivery();
      await runWorkerOnce(options);

      receiver.setBehaviour('ok');
      await makeRetriesDueNow();
      expect(await runWorkerOnce(options)).toBe(1);

      const delivery = await getDelivery(deliveryId);
      expect(delivery).toMatchObject({ status: 'succeeded', attemptCount: 2, lastError: null });
      expect(delivery.attempts.map((a: { succeeded: boolean }) => a.succeeded)).toEqual([false, true]);
      expect(receiver.received[1]!.headers['relay-attempt']).toBe('2');
    });

    it('marks a delivery dead after maxAttempts failures in a row, and stops retrying it', async () => {
      receiver.setBehaviour('fail');
      const { deliveryId } = await createOneDelivery();

      for (let i = 0; i < options.maxAttempts; i++) {
        await makeRetriesDueNow();
        await runWorkerOnce(options);
      }

      const delivery = await getDelivery(deliveryId);
      expect(delivery).toMatchObject({ status: 'dead', attemptCount: 3 });

      await makeRetriesDueNow();
      expect(await runWorkerOnce(options)).toBe(0);
      expect(receiver.received).toHaveLength(3);
    });

    it('replays a dead delivery: it is sent again right away', async () => {
      const { deliveryId } = await createOneDelivery();
      await pool.query(`UPDATE deliveries SET status = 'dead', consecutive_failures = 3 WHERE id = $1`, [
        deliveryId,
      ]);

      const res = await api.post(`/v1/deliveries/${deliveryId}/replay`).expect(202);
      expect(res.body.status).toBe('pending');

      expect(await runWorkerOnce(options)).toBe(1);
      expect((await getDelivery(deliveryId)).status).toBe('succeeded');
    });

    it('refuses to replay a delivery that is still waiting to be sent', async () => {
      const { deliveryId } = await createOneDelivery();
      const res = await api.post(`/v1/deliveries/${deliveryId}/replay`).expect(409);
      expect(res.body.error.code).toBe('delivery_not_finished');
      await api.post('/v1/deliveries/9b2f4c1e-0000-4000-8000-000000000000/replay').expect(404);
    });

    it('lists deliveries filtered by status', async () => {
      const { deliveryId } = await createOneDelivery();
      await pool.query(`UPDATE deliveries SET status = 'dead' WHERE id = $1`, [deliveryId]);

      const dead = await api.get('/v1/deliveries?status=dead').expect(200);
      expect(dead.body.data.map((d: { id: string }) => d.id)).toEqual([deliveryId]);

      const succeeded = await api.get('/v1/deliveries?status=succeeded').expect(200);
      expect(succeeded.body.data).toHaveLength(0);

      await api.get('/v1/deliveries?status=banana').expect(400);
    });
  });

  describe('circuit breaker (week 3)', () => {
    const circuitOptions = { ...options, circuitBreakerThreshold: 2 };

    it('pauses an endpoint that keeps failing, without slowing down healthy ones', async () => {
      // Nothing listens on port 1, so every delivery to "broken" fails.
      const broken = await createEndpoint({ url: 'http://127.0.0.1:1/webhooks' });
      await createEndpoint({ url: receiver.url });

      await api.post('/v1/events').send(orderCreated).expect(201);
      await api.post('/v1/events').send(orderCreated).expect(201);
      expect(await runWorkerOnce(circuitOptions)).toBe(4); // 2 events x 2 endpoints

      const paused = await api.get(`/v1/endpoints/${broken.id}`).expect(200);
      expect(paused.body).toMatchObject({ circuitState: 'open', consecutiveFailures: 2 });

      // A new event: only the healthy endpoint's delivery is sent. The broken one waits.
      await api.post('/v1/events').send(orderCreated).expect(201);
      await makeRetriesDueNow();
      expect(await runWorkerOnce(circuitOptions)).toBe(1);
      expect(receiver.received).toHaveLength(3);
    });

    it('closes the circuit again after a success', async () => {
      const endpoint = await createEndpoint({ url: receiver.url });
      await pool.query(
        `UPDATE endpoints SET consecutive_failures = 7, circuit_open_until = now() - interval '1 second' WHERE id = $1`,
        [endpoint.id],
      );
      await api.post('/v1/events').send(orderCreated).expect(201);

      // The pause is over, so the delivery is sent. It works, so the endpoint is healthy again.
      expect(await runWorkerOnce(circuitOptions)).toBe(1);
      const res = await api.get(`/v1/endpoints/${endpoint.id}`).expect(200);
      expect(res.body).toMatchObject({ circuitState: 'closed', consecutiveFailures: 0, circuitOpenUntil: null });
    });
  });

  describe('a slow receiver does not slow down the others', () => {
    let slow: Awaited<ReturnType<typeof startFakeReceiver>>;

    beforeAll(async () => {
      slow = await startFakeReceiver();
      slow.setBehaviour('hang'); // never answers, so every attempt waits for the full timeout
    });

    afterAll(async () => {
      await slow.close();
    });

    it('never gives one endpoint more than maxInFlightPerEndpoint deliveries at once', async () => {
      await createEndpoint({ url: receiver.url });
      for (let i = 0; i < 5; i++) await api.post('/v1/events').send(orderCreated).expect(201);

      // 5 deliveries are due, all for one endpoint, but only 2 may be in flight for it.
      expect(await runWorkerOnce({ ...options, maxInFlightPerEndpoint: 2 })).toBe(2);
    });

    it('delivers to a fast endpoint quickly while a slow endpoint has a big backlog', async () => {
      // 20 deliveries for the slow endpoint, queued FIRST, so they are the oldest.
      await createEndpoint({ url: slow.url });
      for (let i = 0; i < 20; i++) await api.post('/v1/events').send(orderCreated).expect(201);
      // Then one delivery for a healthy endpoint.
      await pool.query(`UPDATE endpoints SET is_active = false`); // the new event should only go to "fast"
      await createEndpoint({ url: receiver.url });
      await api.post('/v1/events').send(orderCreated).expect(201);
      await pool.query(`UPDATE endpoints SET is_active = true`);

      const worker = startWorker({ ...options, timeoutMs: 1_500, maxInFlightPerEndpoint: 2 });
      const started = Date.now();
      let waitedMs = Infinity;
      try {
        while (Date.now() - started < 10_000) {
          if (receiver.received.length > 0) {
            waitedMs = Date.now() - started;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        await worker.stop();
      }

      // Before the fix, the fast delivery waited behind the slow ones (at least 2 x 1.5s timeouts).
      expect(receiver.received).toHaveLength(1);
      expect(waitedMs).toBeLessThan(1_000);
    });
  });

  describe('security (week 4)', () => {
    it('signs every delivery so the receiver can check it came from Relay', async () => {
      const endpoint = await createEndpoint({ url: receiver.url });
      await api.post('/v1/events').send(orderCreated).expect(201);
      await runWorkerOnce(options);

      const { headers, rawBody } = receiver.received[0]!;
      const header = headers['relay-signature'] as string;
      expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);

      // What a receiver does: recompute the signature with its secret.
      expect(verifySignature({ secret: endpoint.secret, header, body: rawBody })).toBe(true);
      // A different secret, or a changed body, doesn't verify.
      expect(verifySignature({ secret: 'whsec_wrong', header, body: rawBody })).toBe(false);
      expect(verifySignature({ secret: endpoint.secret, header, body: rawBody.replace('499', '1') })).toBe(false);
    });

    it('refuses to send to a private IP address, and marks the delivery dead at once', async () => {
      const { deliveryId } = await createOneDelivery(); // receiver.url is http://127.0.0.1:...

      await runWorkerOnce({ ...options, allowPrivateDestinations: false });

      const delivery = await getDelivery(deliveryId);
      expect(delivery).toMatchObject({ status: 'dead', attemptCount: 1 });
      expect(delivery.lastError).toMatch(/^Blocked: 127\.0\.0\.1/);
      expect(receiver.received).toHaveLength(0);
    });

    it('refuses a hostname that resolves to a private address (checked when connecting)', async () => {
      // "localhost" looks like a name, but resolves to 127.0.0.1.
      const port = new URL(receiver.url).port;
      await pool.query(`INSERT INTO endpoints (url, secret) VALUES ($1, 'whsec_test')`, [
        `http://localhost:${port}/webhooks`,
      ]);
      const event = await api.post('/v1/events').send(orderCreated).expect(201);

      await runWorkerOnce({ ...options, allowPrivateDestinations: false });

      const detail = await api.get(`/v1/events/${event.body.id}`).expect(200);
      expect(detail.body.deliveries[0].status).toBe('dead');
      expect(detail.body.deliveries[0].lastError).toMatch(/^Blocked: localhost resolves to/);
      expect(receiver.received).toHaveLength(0);
    });
  });
});
