import request from 'supertest';
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';
import { clearApiKeyCache, createApiKey } from '../src/modules/api-keys/api-keys.service';

export const app = createApp();

/**
 * Sends requests to the app WITH a valid API key (set up by authorizeTestClient).
 * Use `request(app)` instead to send a request without one.
 */
export const api = request.agent(app);

/** Creates an API key for the tests and makes `api` send it with every request. */
export async function authorizeTestClient(): Promise<string> {
  await pool.query('TRUNCATE api_keys');
  clearApiKeyCache();
  const { key } = await createApiKey(pool, 'tests');
  api.set('Authorization', `Bearer ${key}`);
  return key;
}

/** Empties every table (except API keys) so each test starts from a clean database. */
export async function resetDatabase(): Promise<void> {
  await pool.query('TRUNCATE delivery_attempts, deliveries, events, endpoints RESTART IDENTITY CASCADE');
}

export async function createEndpoint(body: { url: string; eventTypes?: string[] }) {
  const res = await api.post('/v1/endpoints').send(body).expect(201);
  return res.body as { id: string; secret: string };
}
