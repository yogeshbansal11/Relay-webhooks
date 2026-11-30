import { afterAll, beforeAll } from 'vitest';
import { runMigrations } from '../src/db/migrate';
import { pool } from '../src/db/pool';

// Second setup file (tests/env.ts has already set the test database URL).

beforeAll(async () => {
  await runMigrations();
});

afterAll(async () => {
  await pool.end();
});
