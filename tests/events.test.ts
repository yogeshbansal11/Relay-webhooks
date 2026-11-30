import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { app, createEndpoint, resetDatabase } from './helpers';

const orderCreated = { eventType: 'order.created', payload: { orderId: 'ord_1', total: 499 } };

describe('Events API', () => {
  beforeEach(resetDatabase);

  it('accepts an event and fans it out only to subscribed endpoints', async () => {
    const subscribed = await createEndpoint({ url: 'https://a.example.com', eventTypes: ['order.created'] });
    const catchAll = await createEndpoint({ url: 'https://b.example.com' });
    await createEndpoint({ url: 'https://c.example.com', eventTypes: ['invoice.paid'] });

    const res = await request(app).post('/v1/events').send(orderCreated).expect(201);
    expect(res.body.deliveriesCreated).toBe(2);

    const detail = await request(app).get(`/v1/events/${res.body.id}`).expect(200);
    const endpointIds = detail.body.deliveries.map((d: { endpointId: string }) => d.endpointId);
    expect(endpointIds.sort()).toEqual([subscribed.id, catchAll.id].sort());
    expect(detail.body.deliveries.every((d: { status: string }) => d.status === 'pending')).toBe(true);
  });

  it('accepts an event even when no endpoint is subscribed', async () => {
    const res = await request(app).post('/v1/events').send(orderCreated).expect(201);
    expect(res.body.deliveriesCreated).toBe(0);
  });

  it('rejects an invalid event type', async () => {
    const res = await request(app)
      .post('/v1/events')
      .send({ eventType: 'Order Created!', payload: {} })
      .expect(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('rejects a payload that is not an object', async () => {
    await request(app).post('/v1/events').send({ eventType: 'order.created', payload: [1, 2] }).expect(400);
  });

  describe('idempotency', () => {
    it('returns the original event when the same key and body are sent again', async () => {
      await createEndpoint({ url: 'https://a.example.com' });

      const first = await request(app)
        .post('/v1/events')
        .set('Idempotency-Key', 'key-123')
        .send(orderCreated)
        .expect(201);

      const second = await request(app)
        .post('/v1/events')
        .set('Idempotency-Key', 'key-123')
        // Same data, different key order: must still count as the same request.
        .send({ payload: { total: 499, orderId: 'ord_1' }, eventType: 'order.created' })
        .expect(200);

      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(second.body.id).toBe(first.body.id);

      const { rows } = await pool.query('SELECT count(*)::int AS n FROM deliveries');
      expect(rows[0].n).toBe(1); // no duplicate delivery
    });

    it('returns 409 when the same key is reused with a different body', async () => {
      await request(app).post('/v1/events').set('Idempotency-Key', 'key-abc').send(orderCreated).expect(201);

      const res = await request(app)
        .post('/v1/events')
        .set('Idempotency-Key', 'key-abc')
        .send({ ...orderCreated, payload: { orderId: 'ord_2' } })
        .expect(409);
      expect(res.body.error.code).toBe('idempotency_key_reused');
    });

    it('creates exactly one event when 10 identical requests arrive at the same time', async () => {
      await createEndpoint({ url: 'https://a.example.com' });

      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          request(app).post('/v1/events').set('Idempotency-Key', 'race-key').send(orderCreated),
        ),
      );

      const statuses = responses.map((r) => r.status).sort();
      expect(statuses.filter((s) => s === 201)).toHaveLength(1);
      expect(statuses.filter((s) => s === 200)).toHaveLength(9);
      expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);

      const events = await pool.query('SELECT count(*)::int AS n FROM events');
      const deliveries = await pool.query('SELECT count(*)::int AS n FROM deliveries');
      expect(events.rows[0].n).toBe(1);
      expect(deliveries.rows[0].n).toBe(1);
    });

    it('does not deduplicate events sent without a key', async () => {
      const a = await request(app).post('/v1/events').send(orderCreated).expect(201);
      const b = await request(app).post('/v1/events').send(orderCreated).expect(201);
      expect(a.body.id).not.toBe(b.body.id);
    });
  });

  it('lists recent events, newest first', async () => {
    await request(app).post('/v1/events').send({ eventType: 'a.one', payload: {} }).expect(201);
    await request(app).post('/v1/events').send({ eventType: 'a.two', payload: {} }).expect(201);

    const res = await request(app).get('/v1/events?limit=1').expect(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].eventType).toBe('a.two');
  });

  it('returns 404 for an unknown event', async () => {
    await request(app).get('/v1/events/9b2f4c1e-0000-4000-8000-000000000000').expect(404);
  });
});
