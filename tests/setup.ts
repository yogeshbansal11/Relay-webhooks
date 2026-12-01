import { afterAll, beforeAll } from 'vitest';
import { runMigrations } from '../src/db/migrate';
import { pool } from '../src/db/pool';
import { authorizeTestClient } from './helpers';

// Second setup file (tests/env.ts has already set the test database URL).

beforeAll(async () => {
  await runMigrations();
  await authorizeTestClient();
});

afterAll(async () => {
  await pool.end();
});
