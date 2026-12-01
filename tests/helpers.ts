import request from 'supertest';
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';

export const app = createApp();

/** Empties every table so each test starts from a clean database. */
export async function resetDatabase(): Promise<void> {
  await pool.query('TRUNCATE delivery_attempts, deliveries, events, endpoints RESTART IDENTITY CASCADE');
}

export async function createEndpoint(body: { url: string; eventTypes?: string[] }) {
  const res = await request(app).post('/v1/endpoints').send(body).expect(201);
  return res.body as { id: string; secret: string };
}
