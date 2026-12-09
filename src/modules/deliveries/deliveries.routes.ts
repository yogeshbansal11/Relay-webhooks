import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { ConflictError, NotFoundError } from '../../lib/errors';
import { parse, parseId } from '../../lib/validate';
import { isDemoRequest } from '../../middleware/auth';
import {
  DELIVERY_STATUSES,
  findDeliveryById,
  listAttemptsForDelivery,
  listDeliveries,
  replayDelivery,
  type DeliveryAttemptRow,
  type DeliveryRow,
} from './deliveries.repository';

export const deliveriesRouter = Router();

export function toDeliveryDto(row: DeliveryRow) {
  return {
    id: row.id,
    eventId: row.event_id,
    endpointId: row.endpoint_id,
    status: row.status,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at.toISOString(),
    lastAttemptAt: row.last_attempt_at?.toISOString() ?? null,
    lastStatusCode: row.last_status_code,
    lastError: row.last_error,
    updatedAt: row.updated_at.toISOString(),
  };
}

function toAttemptDto(row: DeliveryAttemptRow) {
  return {
    attemptNumber: row.attempt_number,
    succeeded: row.succeeded,
    statusCode: row.status_code,
    durationMs: row.duration_ms,
    error: row.error,
    responseBody: row.response_body,
    createdAt: row.created_at.toISOString(),
  };
}

const listQuerySchema = z.object({
  status: z.enum(DELIVERY_STATUSES).optional(),
  endpointId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

// GET /v1/deliveries?status=dead&endpointId=...&limit=50  -> most recently changed first
deliveriesRouter.get('/', async (req, res) => {
  const filter = parse(listQuerySchema, req.query);
  const rows = await listDeliveries(pool, { ...filter, demo: isDemoRequest(res) });
  res.json({ data: rows.map(toDeliveryDto) });
});

// GET /v1/deliveries/:id  -> one delivery plus every HTTP attempt made for it
deliveriesRouter.get('/:id', async (req, res) => {
  const id = parseId(req.params.id, 'Delivery');
  const delivery = await findDeliveryById(pool, id, isDemoRequest(res));
  if (!delivery) throw new NotFoundError('Delivery');

  const attempts = await listAttemptsForDelivery(pool, id);
  res.json({ ...toDeliveryDto(delivery), attempts: attempts.map(toAttemptDto) });
});

// POST /v1/deliveries/:id/replay  -> send it again now, with a fresh set of retries
deliveriesRouter.post('/:id/replay', async (req, res) => {
  const id = parseId(req.params.id, 'Delivery');
  const demo = isDemoRequest(res);
  const replayed = await replayDelivery(pool, id, demo);
  if (!replayed) {
    const existing = await findDeliveryById(pool, id, demo);
    if (!existing) throw new NotFoundError('Delivery');
    throw new ConflictError(
      'delivery_not_finished',
      `This delivery is ${existing.status}: it is already queued or being sent`,
    );
  }
  res.status(202).json(toDeliveryDto(replayed));
});
