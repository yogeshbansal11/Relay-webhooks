import { z } from 'zod';

/** Event types look like "order.created" or "invoice.payment_failed". */
export const eventTypeSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(
    /^[a-z0-9_]+(\.[a-z0-9_]+)*$/,
    'Event type must look like "order.created" (lowercase letters, numbers, "_" and dots)',
  );

export const createEventSchema = z.object({
  eventType: eventTypeSchema,
  // Any JSON object. Arrays or plain values are rejected so payloads stay extensible.
  payload: z.record(z.string(), z.unknown()),
});

export type CreateEventInput = z.infer<typeof createEventSchema>;

/** Sent as the `Idempotency-Key` header. Optional. */
export const idempotencyKeySchema = z.string().trim().min(1).max(255).optional();

export const listEventsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
