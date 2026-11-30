import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { app, resetDatabase } from './helpers';

describe('Endpoints API', () => {
  beforeEach(resetDatabase);

  it('GET /health returns ok', async () => {
    const res = await request(app).get('/health').expect(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('creates an endpoint and returns its signing secret once', async () => {
    const res = await request(app)
      .post('/v1/endpoints')
      .send({ url: 'https://example.com/webhooks', eventTypes: ['order.created'] })
      .expect(201);

    expect(res.body).toMatchObject({
      url: 'https://example.com/webhooks',
      eventTypes: ['order.created'],
      isActive: true,
    });
    expect(res.body.secret).toMatch(/^whsec_/);

    // Reading it back must NOT expose the secret.
    const fetched = await request(app).get(`/v1/endpoints/${res.body.id}`).expect(200);
    expect(fetched.body.secret).toBeUndefined();
  });

  it('defaults eventTypes to [] (subscribed to everything)', async () => {
    const res = await request(app)
      .post('/v1/endpoints')
      .send({ url: 'https://example.com/all' })
      .expect(201);
    expect(res.body.eventTypes).toEqual([]);
  });

  it.each([
    ['not a url', 'hello'],
    ['non-http protocol', 'ftp://example.com/hook'],
  ])('rejects an invalid url (%s)', async (_name, url) => {
    const res = await request(app).post('/v1/endpoints').send({ url }).expect(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('lists endpoints', async () => {
    await request(app).post('/v1/endpoints').send({ url: 'https://a.example.com' }).expect(201);
    await request(app).post('/v1/endpoints').send({ url: 'https://b.example.com' }).expect(201);
    const res = await request(app).get('/v1/endpoints').expect(200);
    expect(res.body.data).toHaveLength(2);
  });

  it('returns 404 for an unknown or malformed id', async () => {
    await request(app).get('/v1/endpoints/9b2f4c1e-0000-4000-8000-000000000000').expect(404);
    await request(app).get('/v1/endpoints/not-a-uuid').expect(404);
  });

  it('returns 400 for a malformed JSON body', async () => {
    const res = await request(app)
      .post('/v1/endpoints')
      .set('Content-Type', 'application/json')
      .send('{"url": ')
      .expect(400);
    expect(res.body.error.code).toBe('invalid_json');
  });
});
