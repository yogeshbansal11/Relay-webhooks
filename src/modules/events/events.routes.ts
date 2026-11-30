import { Router } from 'express';
import { pool } from '../../db/pool';
import { NotFoundError } from '../../lib/errors';
import { parse, parseId } from '../../lib/validate';
import {
  findEventById,
  listDeliveriesForEvent,
  listRecentEvents,
  type DeliveryRow,
  type EventRow,
} from './events.repository';
import { createEventSchema, idempotencyKeySchema, listEventsQuerySchema } from './events.schema';
import { ingestEvent } from './events.service';

export const eventsRouter = Router();

function toEventDto(row: EventRow) {
  return {
    id: row.id,
    eventType: row.event_type,
    payload: row.payload,
    createdAt: row.created_at.toISOString(),
  };
}

function toDeliveryDto(row: DeliveryRow) {
  return {
    id: row.id,
    endpointId: row.endpoint_id,
    status: row.status,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at.toISOString(),
    lastAttemptAt: row.last_attempt_at?.toISOString() ?? null,
    lastStatusCode: row.last_status_code,
    lastError: row.last_error,
  };
}

// POST /v1/events  -> accept an event and queue it for every subscribed endpoint
eventsRouter.post('/', async (req, res) => {
  const input = parse(createEventSchema, req.body);
  const idempotencyKey = parse(idempotencyKeySchema, req.get('Idempotency-Key'));

  const { event, replayed, deliveryCount } = await ingestEvent(input, idempotencyKey);

  if (replayed) res.set('Idempotent-Replayed', 'true');
  res.status(replayed ? 200 : 201).json({ ...toEventDto(event), deliveriesCreated: deliveryCount });
});

// GET /v1/events?limit=20  -> most recent events
eventsRouter.get('/', async (req, res) => {
  const { limit } = parse(listEventsQuerySchema, req.query);
  const rows = await listRecentEvents(pool, limit);
  res.json({ data: rows.map(toEventDto) });
});

// GET /v1/events/:id  -> one event plus the status of each of its deliveries
eventsRouter.get('/:id', async (req, res) => {
  const id = parseId(req.params.id, 'Event');
  const event = await findEventById(pool, id);
  if (!event) throw new NotFoundError('Event');

  const deliveries = await listDeliveriesForEvent(pool, id);
  res.json({ ...toEventDto(event), deliveries: deliveries.map(toDeliveryDto) });
});
