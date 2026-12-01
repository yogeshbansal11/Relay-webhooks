import dotenv from 'dotenv';
import { z } from 'zod';

// Load variables from .env into process.env.
// Variables that are already set (for example by the test setup) are NOT overwritten.
dotenv.config({ quiet: true });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required (see .env.example)'),

  // Delivery worker (week 2)
  /** How many deliveries the worker claims and sends at once. */
  WORKER_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(10),
  /** How long the worker waits before checking again when there is nothing to send. */
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(50).default(1000),
  /** How long we wait for a receiver to answer before giving up on that attempt. */
  DELIVERY_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),

  // Retries (week 3)
  /** After this many failed attempts in a row, a delivery is marked 'dead'. */
  DELIVERY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(10),
  /** Wait after the 1st failure. It doubles after each failure (with some randomness). */
  RETRY_BASE_DELAY_MS: z.coerce.number().int().min(0).default(30_000),
  /** The wait between retries never grows beyond this. */
  RETRY_MAX_DELAY_MS: z.coerce.number().int().min(0).default(6 * 60 * 60 * 1000),
  /** After this many failures in a row, an endpoint is paused ("circuit open"). */
  CIRCUIT_BREAKER_THRESHOLD: z.coerce.number().int().min(1).default(5),
  /** How long a paused endpoint stays paused before we try it again. */
  CIRCUIT_BREAKER_COOLDOWN_MS: z.coerce.number().int().min(0).default(5 * 60 * 1000),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // Fail fast: a server with a bad config should never start.
  console.error('Invalid environment variables:');
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

export const config = parsed.data;
export type Config = typeof config;
