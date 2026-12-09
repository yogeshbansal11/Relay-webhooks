import type { Queryable } from '../../db/pool';
import type { DeliveryRow } from '../deliveries/deliveries.repository';

export interface EventRow {
  id: string;
  event_type: string;
  payload: Record<string, unknown>;
  idempotency_key: string | null;
  payload_hash: string;
  is_demo: boolean;
  created_at: Date;
}

export interface NewEvent {
  eventType: string;
  payload: Record<string, unknown>;
  idempotencyKey: string | null;
  payloadHash: string;
  /** Sent with a demo key (decision 20). Demo events only go to demo endpoints. */
  isDemo: boolean;
}

/**
 * Inserts an event. If another event already uses the same idempotency key,
 * inserts nothing and returns null (the database decides, so this is safe under concurrency).
 */
export async function insertEventIfNew(db: Queryable, event: NewEvent): Promise<EventRow | null> {
  const { rows } = await db.query<EventRow>(
    `INSERT INTO events (event_type, payload, idempotency_key, payload_hash, is_demo)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (is_demo, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
     RETURNING *`,
    [event.eventType, event.payload, event.idempotencyKey, event.payloadHash, event.isDemo],
  );
  return rows[0] ?? null;
}

export async function findEventByIdempotencyKey(
  db: Queryable,
  idempotencyKey: string,
  demo: boolean,
): Promise<EventRow | null> {
  const { rows } = await db.query<EventRow>(
    'SELECT * FROM events WHERE idempotency_key = $1 AND is_demo = $2',
    [idempotencyKey, demo],
  );
  return rows[0] ?? null;
}

/**
 * Fan-out: creates one pending delivery for every active endpoint subscribed to this event type
 * (an endpoint with an empty event_types list is subscribed to everything).
 * Demo events only go to demo endpoints, real events only to real ones.
 * Returns how many deliveries were created.
 */
export async function createDeliveriesForEvent(
  db: Queryable,
  eventId: string,
  eventType: string,
  demo: boolean,
): Promise<number> {
  const result = await db.query(
    `INSERT INTO deliveries (event_id, endpoint_id)
     SELECT $1, e.id
     FROM endpoints e
     WHERE e.is_active
       AND e.is_demo = $3
       AND (cardinality(e.event_types) = 0 OR $2 = ANY (e.event_types))`,
    [eventId, eventType, demo],
  );
  return result.rowCount ?? 0;
}

export async function countDeliveriesForEvent(db: Queryable, eventId: string): Promise<number> {
  const { rows } = await db.query<{ count: string }>(
    'SELECT count(*) FROM deliveries WHERE event_id = $1',
    [eventId],
  );
  return Number(rows[0]?.count ?? 0);
}

export async function findEventById(db: Queryable, id: string, demo: boolean): Promise<EventRow | null> {
  const { rows } = await db.query<EventRow>('SELECT * FROM events WHERE id = $1 AND is_demo = $2', [id, demo]);
  return rows[0] ?? null;
}

export async function listDeliveriesForEvent(db: Queryable, eventId: string): Promise<DeliveryRow[]> {
  const { rows } = await db.query<DeliveryRow>(
    'SELECT * FROM deliveries WHERE event_id = $1 ORDER BY created_at',
    [eventId],
  );
  return rows;
}

export async function listRecentEvents(db: Queryable, limit: number, demo: boolean): Promise<EventRow[]> {
  const { rows } = await db.query<EventRow>(
    'SELECT * FROM events WHERE is_demo = $2 ORDER BY created_at DESC LIMIT $1',
    [limit, demo],
  );
  return rows;
}

/** For a list of events: how many of each event's deliveries are in each status. */
export async function countDeliveriesByStatus(
  db: Queryable,
  eventIds: string[],
): Promise<Map<string, Record<string, number>>> {
  const result = new Map<string, Record<string, number>>();
  if (eventIds.length === 0) return result;

  const { rows } = await db.query<{ event_id: string; status: string; count: number }>(
    `SELECT event_id, status, count(*)::int AS count
     FROM deliveries
     WHERE event_id = ANY($1::uuid[])
     GROUP BY event_id, status`,
    [eventIds],
  );
  for (const row of rows) {
    const counts = result.get(row.event_id) ?? {};
    counts[row.status] = row.count;
    result.set(row.event_id, counts);
  }
  return result;
}
