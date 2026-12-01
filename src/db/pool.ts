import { Pool, type PoolClient } from 'pg';
import { config } from '../config';
import { logger } from '../logger';

// One shared connection pool for the whole process.
export const pool = new Pool({
  connectionString: config.DATABASE_URL,
  max: config.DB_POOL_MAX,
});

pool.on('error', (err) => {
  // Fired when an idle client loses its connection. Log it; the pool replaces the client.
  logger.error({ err }, 'Unexpected Postgres pool error');
});

/** Anything we can run a query on: the pool itself, or a client inside a transaction. */
export type Queryable = Pool | PoolClient;

/**
 * Runs `fn` inside a single database transaction.
 * If `fn` throws, everything it wrote is rolled back.
 */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
