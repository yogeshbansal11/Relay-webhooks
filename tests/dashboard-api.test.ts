import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { api, app, createEndpoint, resetDatabase } from './helpers';

const orderCreated = { eventType: 'order.created', payload: { orderId: 'ord_1' } };

describe('API used by the dashboard (week 5)', () => {
  beforeEach(resetDatabase);

  it('GET /v1/stats counts deliveries by status, recent events and endpoints', async () => {
    const a = await createEndpoint({ url: 'https://a.example.com' });
    await createEndpoint({ url: 'https://b.example.com' });
    await api.post('/v1/events').send(orderCreated).expect(201);
    await pool.query(
      `UPDATE deliveries SET status = 'dead' WHERE endpoint_id = $1`,
      [a.id],
    );

    const res = await api.get('/v1/stats').expect(200);
    expect(res.body).toEqual({
      deliveries: { pending: 1, in_progress: 0, succeeded: 0, failed: 0, dead: 1 },
      eventsLast24h: 1,
      endpoints: { total: 2, active: 2, circuitOpen: 0 },
    });
  });

  it('GET /v1/events includes how many deliveries of each event are in each status', async () => {
    await createEndpoint({ url: 'https://a.example.com' });
    await createEndpoint({ url: 'https://b.example.com' });
    await api.post('/v1/events').send(orderCreated).expect(201);
    await pool.query(`UPDATE deliveries SET status = 'succeeded' WHERE ctid IN (SELECT ctid FROM deliveries LIMIT 1)`);

    const res = await api.get('/v1/events').expect(200);
    expect(res.body.data[0].deliveryCounts).toEqual({ pending: 1, succeeded: 1 });
  });

  it('PATCH /v1/endpoints/:id pauses an endpoint (no new deliveries) and resumes it', async () => {
    const endpoint = await createEndpoint({ url: 'https://a.example.com' });

    const paused = await api.patch(`/v1/endpoints/${endpoint.id}`).send({ isActive: false }).expect(200);
    expect(paused.body.isActive).toBe(false);
    const whilePaused = await api.post('/v1/events').send(orderCreated).expect(201);
    expect(whilePaused.body.deliveriesCreated).toBe(0);

    await pool.query(`UPDATE endpoints SET consecutive_failures = 9, circuit_open_until = now() + interval '1 hour'`);
    const resumed = await api.patch(`/v1/endpoints/${endpoint.id}`).send({ isActive: true }).expect(200);
    // Resuming by hand also resets the circuit breaker.
    expect(resumed.body).toMatchObject({ isActive: true, circuitState: 'closed', consecutiveFailures: 0 });

    await api.patch(`/v1/endpoints/${endpoint.id}`).send({ isActive: 'yes' }).expect(400);
    await api.patch('/v1/endpoints/9b2f4c1e-0000-4000-8000-000000000000').send({ isActive: true }).expect(404);
  });

  const dashboardBuilt = fs.existsSync(path.resolve(__dirname, '../dashboard/dist/index.html'));

  it.skipIf(!dashboardBuilt)('serves the built dashboard at /dashboard/ without an API key', async () => {
    const res = await request(app).get('/dashboard/').expect(200);
    expect(res.text).toContain('<div id="root"></div>');
    await request(app).get('/').expect(302).expect('Location', '/dashboard/');
  });
});
