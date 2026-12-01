import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';
import { signPayload, verifySignature } from '../src/lib/signature';
import { isPrivateAddress } from '../src/lib/ssrf';
import { createApiKey, revokeApiKey } from '../src/modules/api-keys/api-keys.service';
import { app } from './helpers';

describe('Webhook signatures', () => {
  const secret = 'whsec_test_secret';
  const body = '{"id":"evt_1","type":"order.created"}';
  const now = 1_764_590_400;

  it('verifies a signature made with the same secret and body', () => {
    const header = signPayload(secret, body, now);
    expect(verifySignature({ secret, header, body, now })).toBe(true);
  });

  it('rejects a changed body, a wrong secret, or a missing/garbled header', () => {
    const header = signPayload(secret, body, now);
    expect(verifySignature({ secret, header, body: body + ' ', now })).toBe(false);
    expect(verifySignature({ secret: 'whsec_other', header, body, now })).toBe(false);
    expect(verifySignature({ secret, header: undefined, body, now })).toBe(false);
    expect(verifySignature({ secret, header: 'nonsense', body, now })).toBe(false);
  });

  it('rejects an old signature, so a captured request cannot be replayed later', () => {
    const header = signPayload(secret, body, now - 10 * 60);
    expect(verifySignature({ secret, header, body, now })).toBe(false);
  });

  it('rejects a changed timestamp (the timestamp is part of what is signed)', () => {
    const header = signPayload(secret, body, now - 10 * 60).replace(`t=${now - 600}`, `t=${now}`);
    expect(verifySignature({ secret, header, body, now })).toBe(false);
  });
});

describe('API keys', () => {
  it('rejects a request without an API key', async () => {
    const res = await request(app).get('/v1/endpoints').expect(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('rejects an unknown API key', async () => {
    await request(app).get('/v1/endpoints').set('Authorization', 'Bearer rk_made_up').expect(401);
  });

  it('accepts a valid key, and rejects it once revoked', async () => {
    const { key, row } = await createApiKey(pool, 'temporary');
    await request(app).get('/v1/endpoints').set('Authorization', `Bearer ${key}`).expect(200);

    await revokeApiKey(pool, row.id);
    await request(app).get('/v1/endpoints').set('Authorization', `Bearer ${key}`).expect(401);
  });

  it('stores only a hash of the key, never the key itself', async () => {
    const { key, row } = await createApiKey(pool, 'hash check');
    const { rows } = await pool.query('SELECT * FROM api_keys WHERE id = $1', [row.id]);
    expect(JSON.stringify(rows[0])).not.toContain(key);
    expect(rows[0].key_prefix).toBe(key.slice(0, 10));
  });

  it('keeps /health public', async () => {
    await request(app).get('/health').expect(200);
  });
});

describe('Rate limiting', () => {
  it('answers 429 with Retry-After once a key has used up its burst', async () => {
    const strictApp = createApp({ rateLimit: { perSecond: 0.1, burst: 3 } });
    const { key } = await createApiKey(pool, 'rate limit test');
    const send = () => request(strictApp).get('/v1/endpoints').set('Authorization', `Bearer ${key}`);

    const first = await send().expect(200);
    expect(first.headers['ratelimit-remaining']).toBe('2');
    await send().expect(200);
    await send().expect(200);

    const limited = await send().expect(429);
    expect(limited.body.error.code).toBe('rate_limited');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('counts each API key separately', async () => {
    const strictApp = createApp({ rateLimit: { perSecond: 0.1, burst: 1 } });
    const a = await createApiKey(pool, 'key a');
    const b = await createApiKey(pool, 'key b');

    await request(strictApp).get('/v1/endpoints').set('Authorization', `Bearer ${a.key}`).expect(200);
    await request(strictApp).get('/v1/endpoints').set('Authorization', `Bearer ${a.key}`).expect(429);
    await request(strictApp).get('/v1/endpoints').set('Authorization', `Bearer ${b.key}`).expect(200);
  });
});

describe('SSRF protection', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata service
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1', // IPv4 loopback written as IPv6
  ])('treats %s as private', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '93.184.215.14', '2606:4700:4700::1111'])('treats %s as public', (address) => {
    expect(isPrivateAddress(address)).toBe(false);
  });

  describe('when registering an endpoint', () => {
    const safeApp = createApp({ allowPrivateDestinations: false });

    it.each([
      'http://localhost:8080/hook',
      'http://127.0.0.1/hook',
      'http://10.0.0.5/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/hook',
      'http://printer.local/hook',
    ])('rejects %s', async (url) => {
      const { key } = await createApiKey(pool, 'ssrf');
      const res = await request(safeApp)
        .post('/v1/endpoints')
        .set('Authorization', `Bearer ${key}`)
        .send({ url })
        .expect(400);
      expect(res.body.error.code).toBe('destination_not_allowed');
    });

    it('accepts a public URL', async () => {
      const { key } = await createApiKey(pool, 'ssrf ok');
      await request(safeApp)
        .post('/v1/endpoints')
        .set('Authorization', `Bearer ${key}`)
        .send({ url: 'https://example.com/webhooks' })
        .expect(201);
    });
  });
});
