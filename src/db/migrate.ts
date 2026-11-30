import fs from 'node:fs/promises';
import path from 'node:path';
import { pool } from './pool';
import { logger } from '../logger';

// Works from both src/db (dev, via tsx) and dist/db (after build): both are two levels below the project root.
const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

// Any fixed number works. It stops two processes from running migrations at the same time.
const MIGRATION_LOCK_ID = 727001;

/**
 * Applies every .sql file in /migrations that has not been applied yet, in file-name order.
 * Each file runs in its own transaction, so a broken migration leaves the database unchanged.
 * Returns the names of the files it applied.
 */
export async function runMigrations(): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const alreadyApplied = new Set(rows.map((row) => row.name));

    const files = (await fs.readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();

    const applied: string[] = [];
    for (const file of files) {
      if (alreadyApplied.has(file)) continue;

      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => undefined);
    client.release();
  }
}

// Allows running this file directly: `npm run migrate`
if (require.main === module) {
  runMigrations()
    .then(async (applied) => {
      logger.info(
        { applied },
        applied.length > 0 ? 'Migrations applied' : 'Database already up to date',
      );
      await pool.end();
    })
    .catch(async (err) => {
      logger.error({ err }, 'Migration failed');
      await pool.end();
      process.exit(1);
    });
}
