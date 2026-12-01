import { pool, withTransaction } from '../../db/pool';
import { config } from '../../config';
import { SIGNATURE_HEADER, signPayload } from '../../lib/signature';
import { logger } from '../../logger';
import { claimDueDeliveries, recordAttempt, type ClaimedDelivery } from './deliveries.repository';
import { decideNextStep, type RetryPolicy } from './deliveries.retry';
import { sendWebhook } from './deliveries.sender';

export interface WorkerOptions extends RetryPolicy {
  /** Max deliveries claimed and sent at the same time. */
  batchSize: number;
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
    await withTransaction((client) =>
      recordAttempt(client, {
        deliveryId: delivery.id,
        endpointId: delivery.endpoint_id,
        result,
        next,
        circuitBreaker: {
          threshold: options.circuitBreakerThreshold,
          cooldownMs: options.circuitBreakerCooldownMs,
        },
      }),
    );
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

/**
 * One round of work: claim what's due, send it all in parallel, record the results.
 * Returns how many deliveries it handled (0 = nothing was due).
 */
export async function runWorkerOnce(options: WorkerOptions = defaultWorkerOptions): Promise<number> {
  const deliveries = await claimDueDeliveries(pool, options.batchSize, options.leaseMs);
  await Promise.all(deliveries.map((delivery) => processDelivery(delivery, options)));
  return deliveries.length;
}

export interface RunningWorker {
  /** Finishes the current round, then stops. */
  stop(): Promise<void>;
}

/**
 * Keeps running rounds forever. If a round found work, it starts the next one straight away.
 * If it found nothing, it waits pollIntervalMs first, so an idle worker barely touches the database.
 */
export function startWorker(options: WorkerOptions = defaultWorkerOptions): RunningWorker {
  let stopping = false;
  const sleep = { cancel: () => {} };

  const loop = (async () => {
    logger.info({ batchSize: options.batchSize, timeoutMs: options.timeoutMs }, 'Delivery worker started');

    while (!stopping) {
      let handled = 0;
      try {
        handled = await runWorkerOnce(options);
      } catch (err) {
        // For example, the database is unreachable. Log it, wait, and try again.
        logger.error({ err }, 'Worker round failed');
      }

      if (handled === 0 && !stopping) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, options.pollIntervalMs);
          sleep.cancel = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    }

    logger.info('Delivery worker stopped');
  })();

  return {
    async stop() {
      stopping = true;
      sleep.cancel();
      await loop;
    },
  };
}
