import type { Queryable } from '../../db/pool';
import type { NextStep } from './deliveries.retry';

export const DELIVERY_STATUSES = ['pending', 'in_progress', 'succeeded', 'failed', 'dead'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export interface DeliveryRow {
  id: string;
  event_id: string;
  endpoint_id: string;
  status: DeliveryStatus;
  attempt_count: number;
  consecutive_failures: number;
  next_attempt_at: Date;
  last_attempt_at: Date | null;
  last_status_code: number | null;
  last_error: string | null;
  locked_until: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface DeliveryAttemptRow {
  id: string;
  delivery_id: string;
  attempt_number: number;
  succeeded: boolean;
  status_code: number | null;
  duration_ms: number;
  error: string | null;
  response_body: string | null;
  created_at: Date;
}

/** Everything the worker needs to send one delivery, loaded in a single query. */
export interface ClaimedDelivery {
  id: string;
  endpoint_id: string;
  /** All attempts made BEFORE this one (used to number attempts). */
  attempt_count: number;
  /** Failed attempts in a row BEFORE this one (used to decide when to give up). */
  consecutive_failures: number;
  event_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  event_created_at: Date;
  endpoint_url: string;
  endpoint_secret: string;
}

/**
 * Claims up to `limit` deliveries that are ready to send, and marks them 'in_progress'.
 *
 * A delivery is ready when:
 *   - it is 'pending' (new) or 'failed' (waiting for a retry) and its next_attempt_at has passed, or
 *   - it is 'in_progress' but its lease ran out (the worker that claimed it probably crashed),
 * AND its endpoint is active and not paused by the circuit breaker.
 *
 * Fairness (decision 19): each endpoint may have at most `maxPerEndpoint` deliveries being sent
 * at once. Without this, one slow endpoint with a big backlog fills every slot and everyone else
 * waits behind it. So for each endpoint we take only its oldest few, minus the ones already in flight.
 *
 * FOR UPDATE SKIP LOCKED is what makes this safe with many workers: if another worker is
 * claiming a row at this moment, we skip it instead of waiting, so no row is claimed twice.
 */
export async function claimDueDeliveries(
  db: Queryable,
  limit: number,
  leaseMs: number,
  maxPerEndpoint: number,
): Promise<ClaimedDelivery[]> {
  const { rows } = await db.query<ClaimedDelivery>(
    `WITH candidates AS (
       -- For each endpoint that may receive right now: its oldest due deliveries,
       -- but only as many as it has free slots.
       SELECT due_for_endpoint.id
       FROM endpoints ep
       CROSS JOIN LATERAL (
         SELECT count(*) AS n
         FROM deliveries x
         WHERE x.endpoint_id = ep.id AND x.status = 'in_progress' AND x.locked_until >= now()
       ) in_flight
       CROSS JOIN LATERAL (
         SELECT d.id
         FROM deliveries d
         WHERE d.endpoint_id = ep.id
           AND ((d.status IN ('pending', 'failed') AND d.next_attempt_at <= now())
                OR (d.status = 'in_progress' AND d.locked_until < now()))
         ORDER BY d.next_attempt_at
         LIMIT greatest($3 - in_flight.n, 0)
       ) due_for_endpoint
       WHERE ep.is_active
         AND (ep.circuit_open_until IS NULL OR ep.circuit_open_until <= now())
     ),
     due AS (
       SELECT d.id
       FROM deliveries d
       WHERE d.id IN (SELECT id FROM candidates)
         -- Checked again here: after we lock a row, Postgres re-checks this WHERE on its newest
         -- version, so a row another worker claimed a moment ago is dropped, not sent twice.
         AND ((d.status IN ('pending', 'failed') AND d.next_attempt_at <= now())
              OR (d.status = 'in_progress' AND d.locked_until < now()))
       ORDER BY d.next_attempt_at
       LIMIT $1
       FOR UPDATE OF d SKIP LOCKED
     ),
     claimed AS (
       UPDATE deliveries d
       SET status = 'in_progress',
           locked_until = now() + $2 * interval '1 millisecond',
           updated_at = now()
       FROM due
       WHERE d.id = due.id
       RETURNING d.id, d.endpoint_id, d.attempt_count, d.consecutive_failures, d.event_id
     )
     SELECT c.id,
            c.endpoint_id,
            c.attempt_count,
            c.consecutive_failures,
            ev.id         AS event_id,
            ev.event_type,
            ev.payload,
            ev.created_at AS event_created_at,
            ep.url        AS endpoint_url,
            ep.secret     AS endpoint_secret
     FROM claimed c
     JOIN events ev    ON ev.id = c.event_id
     JOIN endpoints ep ON ep.id = c.endpoint_id`,
    [limit, leaseMs, maxPerEndpoint],
  );
  return rows;
}

export interface AttemptResult {
  succeeded: boolean;
  statusCode: number | null;
  durationMs: number;
  error: string | null;
  responseBody: string | null;
  /** true = retrying can't help (e.g. the URL points at a blocked address). Goes straight to 'dead'. */
  permanent?: boolean;
}

export interface RecordAttemptInput {
  deliveryId: string;
  endpointId: string;
  result: AttemptResult;
  next: NextStep;
  circuitBreaker: { threshold: number; cooldownMs: number };
}

/**
 * Saves the result of one HTTP attempt, and updates the delivery and its endpoint to match.
 *
 * It's ONE SQL statement with three parts (CTEs). A single statement is atomic on its own, so
 * the three writes can never disagree, and it costs one database round trip instead of five
 * (BEGIN + 3 writes + COMMIT). The load test showed round trips were the bottleneck (decision 17).
 */
export async function recordAttempt(db: Queryable, input: RecordAttemptInput): Promise<void> {
  const { deliveryId, endpointId, result, next } = input;
  const retryInMs = next.status === 'failed' ? next.retryInMs : null;

  await db.query(
    `WITH
     -- 1. The delivery: new status, one more attempt, when to retry.
     --    Updating it locks its row, so two attempts can never get the same number.
     delivery AS (
       UPDATE deliveries
       SET status = $2,
           attempt_count = attempt_count + 1,
           consecutive_failures = CASE WHEN $5::boolean THEN 0 ELSE consecutive_failures + 1 END,
           next_attempt_at = CASE WHEN $6::bigint IS NULL THEN next_attempt_at
                                  ELSE now() + $6::bigint * interval '1 millisecond' END,
           last_attempt_at = now(),
           last_status_code = $3,
           last_error = $4,
           locked_until = NULL,
           updated_at = now()
       WHERE id = $1
       RETURNING id, attempt_count
     ),
     -- 2. The attempt log. Numbered from the delivery's new attempt_count.
     attempt AS (
       INSERT INTO delivery_attempts
         (delivery_id, attempt_number, succeeded, status_code, duration_ms, error, response_body)
       SELECT id, attempt_count, $5::boolean, $3, $7, $4, $8 FROM delivery
     )
     -- 3. The endpoint's circuit breaker.
     --    Success: reset it (skipped when there's nothing to reset, so a busy healthy endpoint
     --    isn't rewritten on every delivery).
     --    Failure: count it. Reaching the threshold opens the circuit (pauses the endpoint).
     --    A failure while over the threshold re-opens it, so it stays paused until a success.
     UPDATE endpoints
     SET consecutive_failures = CASE WHEN $5::boolean THEN 0 ELSE consecutive_failures + 1 END,
         circuit_open_until = CASE
           WHEN $5::boolean THEN NULL
           WHEN consecutive_failures + 1 >= $10 THEN now() + $11::bigint * interval '1 millisecond'
           ELSE circuit_open_until END
     WHERE id = $9
       AND EXISTS (SELECT 1 FROM delivery)
       AND (NOT $5::boolean OR consecutive_failures <> 0 OR circuit_open_until IS NOT NULL)`,
    [
      deliveryId,
      next.status,
      result.statusCode,
      result.error,
      result.succeeded,
      retryInMs,
      result.durationMs,
      result.responseBody,
      endpointId,
      input.circuitBreaker.threshold,
      input.circuitBreaker.cooldownMs,
    ],
  );
}

// A delivery is demo or real depending on its endpoint (demo events only go to demo endpoints).
// The functions below take `demo` and only touch deliveries on that side (decision 20).

export async function findDeliveryById(db: Queryable, id: string, demo: boolean): Promise<DeliveryRow | null> {
  const { rows } = await db.query<DeliveryRow>(
    `SELECT d.* FROM deliveries d
     JOIN endpoints ep ON ep.id = d.endpoint_id
     WHERE d.id = $1 AND ep.is_demo = $2`,
    [id, demo],
  );
  return rows[0] ?? null;
}

export async function listAttemptsForDelivery(
  db: Queryable,
  deliveryId: string,
): Promise<DeliveryAttemptRow[]> {
  const { rows } = await db.query<DeliveryAttemptRow>(
    'SELECT * FROM delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_number',
    [deliveryId],
  );
  return rows;
}

export interface DeliveryListFilter {
  status?: DeliveryStatus;
  endpointId?: string;
  limit: number;
  demo: boolean;
}

/** Most recently changed deliveries first. status and endpointId are optional. */
export async function listDeliveries(db: Queryable, filter: DeliveryListFilter): Promise<DeliveryRow[]> {
  const { rows } = await db.query<DeliveryRow>(
    `SELECT d.* FROM deliveries d
     JOIN endpoints ep ON ep.id = d.endpoint_id
     WHERE ep.is_demo = $4
       AND ($1::text IS NULL OR d.status = $1)
       AND ($2::uuid IS NULL OR d.endpoint_id = $2)
     ORDER BY d.updated_at DESC
     LIMIT $3`,
    [filter.status ?? null, filter.endpointId ?? null, filter.limit, filter.demo],
  );
  return rows;
}

/**
 * Manual replay: puts a finished delivery back in the queue to be sent right away,
 * with a fresh set of retries. Returns null if the delivery is not finished
 * (it's still waiting or being sent, so replaying would send it twice).
 */
export async function replayDelivery(db: Queryable, id: string, demo: boolean): Promise<DeliveryRow | null> {
  const { rows } = await db.query<DeliveryRow>(
    `UPDATE deliveries d
     SET status = 'pending', next_attempt_at = now(), consecutive_failures = 0, updated_at = now()
     FROM endpoints ep
     WHERE d.id = $1
       AND ep.id = d.endpoint_id
       AND ep.is_demo = $2
       AND d.status IN ('succeeded', 'failed', 'dead')
     RETURNING d.*`,
    [id, demo],
  );
  return rows[0] ?? null;
}
