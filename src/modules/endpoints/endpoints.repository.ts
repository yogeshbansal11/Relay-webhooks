import type { Queryable } from '../../db/pool';
import type { CreateEndpointInput } from './endpoints.schema';

/** Shape of a row in the `endpoints` table (snake_case, as Postgres returns it). */
export interface EndpointRow {
  id: string;
  url: string;
  description: string | null;
  event_types: string[];
  secret: string;
  is_active: boolean;
  consecutive_failures: number;
  circuit_open_until: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** Shape we return in the API (camelCase, and never includes the secret). */
export interface EndpointDto {
  id: string;
  url: string;
  description: string | null;
  eventTypes: string[];
  isActive: boolean;
  /** Failed deliveries in a row. Reset by any success. */
  consecutiveFailures: number;
  /** 'open' = paused by the circuit breaker after too many failures in a row. */
  circuitState: 'closed' | 'open';
  circuitOpenUntil: string | null;
  createdAt: string;
}

export function toEndpointDto(row: EndpointRow): EndpointDto {
  return {
    id: row.id,
    url: row.url,
    description: row.description,
    eventTypes: row.event_types,
    isActive: row.is_active,
    consecutiveFailures: row.consecutive_failures,
    circuitState:
      row.circuit_open_until && row.circuit_open_until.getTime() > Date.now() ? 'open' : 'closed',
    circuitOpenUntil: row.circuit_open_until?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
  };
}

// The repository is the ONLY place that writes SQL for endpoints.
// Routes and services call these functions instead of talking to Postgres directly.

export async function insertEndpoint(
  db: Queryable,
  input: CreateEndpointInput,
  secret: string,
): Promise<EndpointRow> {
  const { rows } = await db.query<EndpointRow>(
    `INSERT INTO endpoints (url, description, event_types, secret)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [input.url, input.description ?? null, input.eventTypes, secret],
  );
  return rows[0]!;
}

export async function listEndpoints(db: Queryable): Promise<EndpointRow[]> {
  const { rows } = await db.query<EndpointRow>(
    'SELECT * FROM endpoints ORDER BY created_at DESC',
  );
  return rows;
}

export async function findEndpointById(db: Queryable, id: string): Promise<EndpointRow | null> {
  const { rows } = await db.query<EndpointRow>('SELECT * FROM endpoints WHERE id = $1', [id]);
  return rows[0] ?? null;
}

/**
 * Pauses (false) or resumes (true) an endpoint. A paused endpoint gets no new deliveries,
 * and its queued ones wait. Resuming also resets the circuit breaker: a human decided it's fixed.
 */
export async function setEndpointActive(
  db: Queryable,
  id: string,
  isActive: boolean,
): Promise<EndpointRow | null> {
  const { rows } = await db.query<EndpointRow>(
    `UPDATE endpoints
     SET is_active = $2,
         consecutive_failures = CASE WHEN $2 THEN 0 ELSE consecutive_failures END,
         circuit_open_until = CASE WHEN $2 THEN NULL ELSE circuit_open_until END,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [id, isActive],
  );
  return rows[0] ?? null;
}
