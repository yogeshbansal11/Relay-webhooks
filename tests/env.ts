import dotenv from 'dotenv';

// First setup file: runs BEFORE any app code is imported, so the app reads these values.
dotenv.config({ quiet: true });

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
// The fake receiver runs on 127.0.0.1, which SSRF protection would block. Tests that check
// the protection turn it back on for themselves.
process.env.ALLOW_PRIVATE_DESTINATIONS = 'true';
// High limits so normal tests never hit the rate limiter. Its own test uses a strict app.
process.env.RATE_LIMIT_PER_SECOND = '10000';
process.env.RATE_LIMIT_BURST = '10000';
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://relay:relay@localhost:5432/relay_test';

// Safety net: tests wipe tables, so never let them run against a non-test database.
if (!new URL(process.env.DATABASE_URL).pathname.includes('test')) {
  throw new Error(
    `Refusing to run tests: database "${process.env.DATABASE_URL}" does not look like a test database.`,
  );
}
