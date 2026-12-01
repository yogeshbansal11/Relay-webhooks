import { z } from 'zod';
import { eventTypeSchema } from '../events/events.schema';

export const createEndpointSchema = z.object({
  url: z
    .string()
    .trim()
    .max(2048)
    .pipe(z.url({ protocol: /^https?$/, error: 'Must be a valid http:// or https:// URL' })),
  description: z.string().trim().max(500).optional(),
  // Empty (or missing) = receive every event type.
  eventTypes: z.array(eventTypeSchema).max(100).default([]),
});

export type CreateEndpointInput = z.infer<typeof createEndpointSchema>;

/** PATCH /v1/endpoints/:id. Only pausing/resuming for now. */
export const updateEndpointSchema = z.object({
  isActive: z.boolean(),
});
