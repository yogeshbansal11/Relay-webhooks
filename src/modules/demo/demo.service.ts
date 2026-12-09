import { pool, withTransaction, type Queryable } from '../../db/pool';
import { generateSigningSecret } from '../../lib/crypto';
import { AppError } from '../../lib/errors';
import { createApiKey } from '../api-keys/api-keys.service';
import { ingestEvent } from '../events/events.service';

// The public demo (decision 20).
//
// A visitor clicks "Try the demo" and gets a demo API key. With it they see ONLY demo data,
// and their events go ONLY to three receivers built into Relay itself (see demo.routes.ts):
// one that always works, one that fails half the time, and one that is always down.
// So in a minute they can watch deliveries succeed, retry, trip the circuit breaker and die.

export const DEMO_RECEIVERS = [
  { mode: 'reliable', description: 'Demo receiver: always answers 200' },
  { mode: 'flaky', description: 'Demo receiver: fails about half the time, so you can watch retries' },
  { mode: 'down', description: 'Demo receiver: always down, so you can watch the circuit breaker and dead deliveries' },
] as const;

export type DemoReceiverMode = (typeof DEMO_RECEIVERS)[number]['mode'];

export function isDemoReceiverMode(value: string): value is DemoReceiverMode {
  return DEMO_RECEIVERS.some((receiver) => receiver.mode === value);
}

export function demoReceiverUrl(baseUrl: string, mode: DemoReceiverMode): string {
  return `${baseUrl.replace(/\/+$/, '')}/demo/receiver/${mode}`;
}

/** Limits that keep anonymous visitors from filling the free database. */
export const DEMO_LIMITS = {
  maxPayloadBytes: 2048,
  maxEventsPerHour: 300,
};

/**
 * Called when someone clicks "Try the demo". Tidies up, makes sure the demo endpoints exist,
 * adds a sample event if the demo has been quiet, and returns a fresh demo API key.
 */
export async function startDemoSession(receiverBaseUrl: string): Promise<{ apiKey: string }> {
  await cleanUpDemoData(pool);
  await ensureDemoEndpoints(receiverBaseUrl);
  await addSampleEventIfQuiet();
  const { key } = await createApiKey(pool, 'demo visitor', { demo: true });
  return { apiKey: key };
}

/**
 * Deletes demo data older than a day: events (their deliveries and attempts go with them,
 * ON DELETE CASCADE) and demo API keys. Runs on every new demo session, so no scheduler is needed.
 */
export async function cleanUpDemoData(db: Queryable): Promise<void> {
  await db.query(`DELETE FROM events WHERE is_demo AND created_at < now() - interval '24 hours'`);
  await db.query(`DELETE FROM api_keys WHERE is_demo AND created_at < now() - interval '24 hours'`);
}

async function ensureDemoEndpoints(receiverBaseUrl: string): Promise<void> {
  await withTransaction(async (client) => {
    // Two visitors clicking at the same moment must not both create the endpoints.
    // This lock makes the second one wait until the first is done.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('relay-demo-endpoints'))`);

    const wanted = DEMO_RECEIVERS.map((receiver) => demoReceiverUrl(receiverBaseUrl, receiver.mode));
    const { rows } = await client.query<{ url: string }>('SELECT url FROM endpoints WHERE is_demo');
    const have = new Set(rows.map((row) => row.url));
    const upToDate = rows.length === wanted.length && wanted.every((url) => have.has(url));

    if (!upToDate) {
      // First run, or the server's address changed: start the demo endpoints from scratch.
      await client.query('DELETE FROM endpoints WHERE is_demo');
      for (const receiver of DEMO_RECEIVERS) {
        await client.query(
          `INSERT INTO endpoints (url, description, event_types, secret, is_demo)
           VALUES ($1, $2, '{}', $3, true)`,
          [demoReceiverUrl(receiverBaseUrl, receiver.mode), receiver.description, generateSigningSecret()],
        );
      }
    }

    // All visitors share the demo endpoints. If someone paused one, resume it after
    // 10 minutes so the next visitor doesn't find the demo half switched off.
    await client.query(
      `UPDATE endpoints
       SET is_active = true, consecutive_failures = 0, circuit_open_until = NULL, updated_at = now()
       WHERE is_demo AND NOT is_active AND updated_at < now() - interval '10 minutes'`,
    );
  });
}

async function addSampleEventIfQuiet(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT 1 FROM events WHERE is_demo AND created_at > now() - interval '10 minutes' LIMIT 1`,
  );
  if (rows.length > 0) return;
  const orderNumber = Math.floor(1000 + Math.random() * 9000);
  await ingestEvent(
    { eventType: 'order.created', payload: { orderId: `ord_${orderNumber}`, total: 499, currency: 'INR' } },
    undefined,
    true,
  );
}

/** Small events only, and a cap per hour across all visitors. */
export async function assertDemoEventAllowed(db: Queryable, payload: unknown): Promise<void> {
  if (Buffer.byteLength(JSON.stringify(payload)) > DEMO_LIMITS.maxPayloadBytes) {
    throw new AppError(
      400,
      'demo_payload_too_large',
      `In the demo, an event's payload can be at most ${DEMO_LIMITS.maxPayloadBytes} bytes`,
    );
  }
  const { rows } = await db.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM events WHERE is_demo AND created_at > now() - interval '1 hour'`,
  );
  if ((rows[0]?.count ?? 0) >= DEMO_LIMITS.maxEventsPerHour) {
    throw new AppError(429, 'demo_busy', 'The demo received a lot of events in the last hour. Please try again later.');
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The signing secret of the demo endpoint a delivery belongs to, so a demo receiver can verify it. */
export async function findDemoEndpointSecret(db: Queryable, deliveryId: string): Promise<string | null> {
  if (!UUID.test(deliveryId)) return null;
  const { rows } = await db.query<{ secret: string }>(
    `SELECT ep.secret FROM deliveries d
     JOIN endpoints ep ON ep.id = d.endpoint_id
     WHERE d.id = $1 AND ep.is_demo`,
    [deliveryId],
  );
  return rows[0]?.secret ?? null;
}
