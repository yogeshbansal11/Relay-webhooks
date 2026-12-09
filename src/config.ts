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
  /** Max open connections to Postgres from this process. */
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /**
   * true = the API process also runs the delivery worker. Handy on hosts where a second,
   * separate process costs money (free tiers). The separate `npm run worker` is better (decision 8).
   */
  RUN_WORKER_IN_PROCESS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  // Delivery worker (week 2)
  /** How many deliveries the worker claims and sends at once. */
  WORKER_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(10),
  /**
   * Max deliveries being sent to ONE endpoint at the same time. Stops one slow endpoint from
   * taking every slot and making everyone else wait (decision 19).
   */
  WORKER_MAX_IN_FLIGHT_PER_ENDPOINT: z.coerce.number().int().min(1).max(100).default(3),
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

  // Security (week 4)
  /**
   * NEVER true in production. Allows webhook URLs on localhost / private networks,
   * which tests and local experiments need. See src/lib/ssrf.ts.
   */
  ALLOW_PRIVATE_DESTINATIONS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  /** Each API key may make this many requests per second on average... */
  RATE_LIMIT_PER_SECOND: z.coerce.number().positive().default(20),
  /** ...with short bursts of up to this many. */
  RATE_LIMIT_BURST: z.coerce.number().int().positive().default(100),

  // Public demo (decision 20)
  /** true = the dashboard shows "Try the demo" and /demo/session hands out demo keys. */
  DEMO_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  /** This server's public address, for the built-in demo receivers. Falls back to RENDER_EXTERNAL_URL. */
  DEMO_RECEIVER_BASE_URL: z.url().optional(),
  /** Set automatically by Render to the service's public URL. */
  RENDER_EXTERNAL_URL: z.url().optional(),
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
