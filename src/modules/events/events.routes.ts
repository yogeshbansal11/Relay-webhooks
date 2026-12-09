import { Router } from 'express';
import { pool } from '../../db/pool';
import { NotFoundError } from '../../lib/errors';
import { parse, parseId } from '../../lib/validate';
import { isDemoRequest } from '../../middleware/auth';
import { assertDemoEventAllowed } from '../demo/demo.service';
import { toDeliveryDto } from '../deliveries/deliveries.routes';
import {
  countDeliveriesByStatus,
  findEventById,
  listDeliveriesForEvent,
  listRecentEvents,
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

// POST /v1/events  -> accept an event and queue it for every subscribed endpoint
eventsRouter.post('/', async (req, res) => {
  const input = parse(createEventSchema, req.body);
  const idempotencyKey = parse(idempotencyKeySchema, req.get('Idempotency-Key'));
  const demo = isDemoRequest(res);
  // Public demo: small events only, and a cap per hour, so visitors can't fill the free database.
  if (demo) await assertDemoEventAllowed(pool, input.payload);

  const { event, replayed, deliveryCount } = await ingestEvent(input, idempotencyKey, demo);

  if (replayed) res.set('Idempotent-Replayed', 'true');
  res.status(replayed ? 200 : 201).json({ ...toEventDto(event), deliveriesCreated: deliveryCount });
});

// GET /v1/events?limit=20  -> most recent events
eventsRouter.get('/', async (req, res) => {
  const { limit } = parse(listEventsQuerySchema, req.query);
  const rows = await listRecentEvents(pool, limit, isDemoRequest(res));
  // One extra query for the whole page (not one per event), so the dashboard can show "2/3 delivered".
  const counts = await countDeliveriesByStatus(pool, rows.map((row) => row.id));
  res.json({
    data: rows.map((row) => ({ ...toEventDto(row), deliveryCounts: counts.get(row.id) ?? {} })),
  });
});

// GET /v1/events/:id  -> one event plus the status of each of its deliveries
eventsRouter.get('/:id', async (req, res) => {
  const id = parseId(req.params.id, 'Event');
  const event = await findEventById(pool, id, isDemoRequest(res));
  if (!event) throw new NotFoundError('Event');

  const deliveries = await listDeliveriesForEvent(pool, id);
  res.json({ ...toEventDto(event), deliveries: deliveries.map(toDeliveryDto) });
});
