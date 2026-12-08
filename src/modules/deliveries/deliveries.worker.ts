import { pool } from '../../db/pool';
import { config } from '../../config';
import { SIGNATURE_HEADER, signPayload } from '../../lib/signature';
import { logger } from '../../logger';
import { claimDueDeliveries, recordAttempt, type ClaimedDelivery } from './deliveries.repository';
import { decideNextStep, type RetryPolicy } from './deliveries.retry';
import { sendWebhook } from './deliveries.sender';

export interface WorkerOptions extends RetryPolicy {
  /** Max deliveries this worker sends at the same time (its number of "slots"). */
  batchSize: number;
  /** Max deliveries in flight for ONE endpoint, so a slow endpoint can't take every slot. */
  maxInFlightPerEndpoint: number;
  /** How long to wait before looking again when there was nothing to send. */
  pollIntervalMs: number;
  /** How long one HTTP attempt may take. */
  timeoutMs: number;
  /**
   * How long a claimed delivery stays ours. Must be comfortably longer than timeoutMs,
   * otherwise another worker could think we crashed and send the same delivery again.
   */
  leaseMs: number;
  /** Failures in a row before an endpoint is paused. */
  circuitBreakerThreshold: number;
  /** How long a paused endpoint stays paused. */
  circuitBreakerCooldownMs: number;
  /** Only for tests and local development. See src/lib/ssrf.ts. */
  allowPrivateDestinations: boolean;
}

export const defaultWorkerOptions: WorkerOptions = {
  batchSize: config.WORKER_BATCH_SIZE,
  maxInFlightPerEndpoint: config.WORKER_MAX_IN_FLIGHT_PER_ENDPOINT,
  pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
  timeoutMs: config.DELIVERY_TIMEOUT_MS,
  leaseMs: config.DELIVERY_TIMEOUT_MS + 50_000,
  maxAttempts: config.DELIVERY_MAX_ATTEMPTS,
  baseDelayMs: config.RETRY_BASE_DELAY_MS,
  maxDelayMs: config.RETRY_MAX_DELAY_MS,
  circuitBreakerThreshold: config.CIRCUIT_BREAKER_THRESHOLD,
  circuitBreakerCooldownMs: config.CIRCUIT_BREAKER_COOLDOWN_MS,
  allowPrivateDestinations: config.ALLOW_PRIVATE_DESTINATIONS,
};

/** What the receiver gets in the request body. */
function buildBody(delivery: ClaimedDelivery): string {
  return JSON.stringify({
    id: delivery.event_id,
    type: delivery.event_type,
    createdAt: delivery.event_created_at.toISOString(),
    data: delivery.payload,
  });
}

/** Sends one delivery and saves the result. Never throws, so one bad delivery can't stop the others. */
async function processDelivery(delivery: ClaimedDelivery, options: WorkerOptions): Promise<void> {
  const attemptNumber = delivery.attempt_count + 1;
  const body = buildBody(delivery);

  const result = await sendWebhook(
    {
      url: delivery.endpoint_url,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Relay-Webhooks/0.4',
        // Proves the request came from Relay and wasn't changed (see src/lib/signature.ts).
        // Signed fresh on every attempt, so a retry doesn't carry an old timestamp.
        [SIGNATURE_HEADER]: signPayload(delivery.endpoint_secret, body),
        // Receivers use the event id to ignore duplicates (we deliver at-least-once, see decision 5).
        'Relay-Event-Id': delivery.event_id,
        'Relay-Event-Type': delivery.event_type,
        'Relay-Delivery-Id': delivery.id,
        'Relay-Attempt': String(attemptNumber),
      },
      body,
    },
    { timeoutMs: options.timeoutMs, allowPrivateDestinations: options.allowPrivateDestinations },
  );

  const next = decideNextStep(result, delivery.consecutive_failures, options);

  try {
    await recordAttempt(pool, {
      deliveryId: delivery.id,
      endpointId: delivery.endpoint_id,
      result,
      next,
      circuitBreaker: {
        threshold: options.circuitBreakerThreshold,
        cooldownMs: options.circuitBreakerCooldownMs,
      },
    });
  } catch (err) {
    // We sent it but couldn't save the result. The lease will run out and the delivery
    // will be sent again. That's a duplicate, which at-least-once delivery allows.
    logger.error({ err, deliveryId: delivery.id }, 'Could not record delivery attempt');
    return;
  }

  const log = { deliveryId: delivery.id, attempt: attemptNumber, ...result, responseBody: undefined, next };
  if (next.status === 'succeeded') logger.info(log, 'Delivery succeeded');
  else if (next.status === 'failed') logger.warn(log, 'Delivery failed, will retry');
  else logger.error(log, 'Delivery failed too many times, marked dead');
}

function claim(options: WorkerOptions, limit: number): Promise<ClaimedDelivery[]> {
  return claimDueDeliveries(pool, limit, options.leaseMs, options.maxInFlightPerEndpoint);
}

/**
 * One round of work: claim what's due, send it all in parallel, wait for every result.
 * Returns how many deliveries it handled (0 = nothing was due).
 * Tests use this because it's easy to reason about. The real worker uses startWorker below.
 */
export async function runWorkerOnce(options: WorkerOptions = defaultWorkerOptions): Promise<number> {
  const deliveries = await claim(options, options.batchSize);
  await Promise.all(deliveries.map((delivery) => processDelivery(delivery, options)));
  return deliveries.length;
}

export interface RunningWorker {
  /** Stops claiming new deliveries, waits for the ones being sent, then stops. */
  stop(): Promise<void>;
}

/**
 * Runs forever with `batchSize` slots. Each delivery uses one slot while it is being sent.
 * The moment a slot frees up, the worker claims more work for it.
 *
 * (Before decision 19 it worked in rounds: claim 10, wait for ALL 10, claim again. Then one
 * receiver that took 10 seconds to time out made 9 fast deliveries' slots sit idle for 10 seconds.)
 *
 * When there's nothing to claim, it waits pollIntervalMs, so an idle worker barely touches the database.
 */
export function startWorker(options: WorkerOptions = defaultWorkerOptions): RunningWorker {
  let stopping = false;
  const inFlight = new Set<Promise<void>>();

  // A way to wake the loop early: a delivery finished (a slot is free) or stop() was called.
  // `woken` remembers a wake-up that happened while the loop was busy claiming, so it isn't lost.
  let woken = false;
  let wakeUp = () => {
    woken = true;
  };
  function waitForWakeUp(timeoutMs: number | null): Promise<void> {
    if (woken) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = timeoutMs === null ? null : setTimeout(done, timeoutMs);
      function done() {
        if (timer) clearTimeout(timer);
        wakeUp = () => {
          woken = true;
        };
        resolve();
      }
      wakeUp = done;
    });
  }

  const loop = (async () => {
    logger.info(
      {
        slots: options.batchSize,
        maxInFlightPerEndpoint: options.maxInFlightPerEndpoint,
        timeoutMs: options.timeoutMs,
      },
      'Delivery worker started',
    );

    while (!stopping) {
      woken = false;
      const freeSlots = options.batchSize - inFlight.size;
      let claimed = 0;

      if (freeSlots > 0) {
        try {
          const deliveries = await claim(options, freeSlots);
          claimed = deliveries.length;
          for (const delivery of deliveries) {
            // processDelivery never throws, so a slot is always given back.
            const sending: Promise<void> = processDelivery(delivery, options).finally(() => {
              inFlight.delete(sending);
              wakeUp();
            });
            inFlight.add(sending);
          }
        } catch (err) {
          // For example, the database is unreachable. Log it, wait, and try again.
          logger.error({ err }, 'Worker could not claim deliveries');
        }
      }

      if (stopping) break;
      // Got everything we asked for: all slots are busy, so wait until one frees up.
      // Got less: nothing more is due right now. Look again after pollIntervalMs,
      // or sooner if a slot frees up (that endpoint may now have room for its next delivery).
      await waitForWakeUp(claimed === freeSlots && freeSlots > 0 ? null : options.pollIntervalMs);
    }

    await Promise.all(inFlight);
    logger.info('Delivery worker stopped');
  })();

  return {
    async stop() {
      stopping = true;
      wakeUp();
      await loop;
    },
  };
}
