import { withTransaction } from '../../db/pool';
import { canonicalJson } from '../../lib/canonical-json';
import { sha256 } from '../../lib/crypto';
import { ConflictError } from '../../lib/errors';
import {
  countDeliveriesForEvent,
  createDeliveriesForEvent,
  findEventByIdempotencyKey,
  insertEventIfNew,
  type EventRow,
} from './events.repository';
import type { CreateEventInput } from './events.schema';

export interface IngestResult {
  event: EventRow;
  /** true when this request was a repeat of an earlier one with the same Idempotency-Key. */
  replayed: boolean;
  deliveryCount: number;
}

/**
 * Accepts a new event.
 *
 * The event and its deliveries are written in ONE transaction:
 * either both are saved, or neither is. We never end up with an event nobody will deliver.
 *
 * Idempotency: if the client sends the same Idempotency-Key twice (e.g. it retried after a timeout),
 * we return the original event instead of creating a duplicate.
 */
export async function ingestEvent(
  input: CreateEventInput,
  idempotencyKey: string | undefined,
  // Sent with a public demo key? Then it's a demo event, delivered only to demo endpoints (decision 20).
  demo = false,
): Promise<IngestResult> {
  const payloadHash = sha256(canonicalJson({ eventType: input.eventType, payload: input.payload }));

  return withTransaction(async (client) => {
    const inserted = await insertEventIfNew(client, {
      eventType: input.eventType,
      payload: input.payload,
      idempotencyKey: idempotencyKey ?? null,
      payloadHash,
      isDemo: demo,
    });

    if (inserted) {
      const deliveryCount = await createDeliveriesForEvent(client, inserted.id, inserted.event_type, demo);
      return { event: inserted, replayed: false, deliveryCount };
    }

    // Nothing was inserted, so an event with this key already exists.
    const existing = await findEventByIdempotencyKey(client, idempotencyKey!, demo);
    if (!existing) {
      // Should be impossible: the insert only skips when a committed row with this key exists.
      throw new Error('Idempotency conflict but no existing event was found');
    }

    // Same key + different body = a client bug. Refuse instead of guessing which one they meant.
    if (existing.payload_hash !== payloadHash) {
      throw new ConflictError(
        'idempotency_key_reused',
        'This Idempotency-Key was already used with a different request body',
      );
    }

    const deliveryCount = await countDeliveriesForEvent(client, existing.id);
    return { event: existing, replayed: true, deliveryCount };
  });
}
