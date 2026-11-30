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
