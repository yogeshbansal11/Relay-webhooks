import type { AttemptResult } from './deliveries.repository';

export interface RetryPolicy {
  /** After this many failed attempts in a row the delivery is 'dead'. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

/** What happens to a delivery after an attempt. */
export type NextStep =
  | { status: 'succeeded' }
  | { status: 'failed'; retryInMs: number }
  | { status: 'dead' };

/**
 * How long to wait before retry number `failures` (1 = after the first failure).
 *
 * Exponential backoff: the wait doubles each time (30s, 1m, 2m, 4m...) up to maxDelayMs,
 * so a receiver that is down isn't hammered.
 *
 * "Equal jitter": we wait half of that, plus a random part of the other half.
 * Without randomness, 1,000 deliveries that failed together during an outage would all
 * retry in the same second when it ends, and knock the receiver over again.
 */
export function retryDelayMs(
  failures: number,
  policy: Pick<RetryPolicy, 'baseDelayMs' | 'maxDelayMs'>,
  random: () => number = Math.random,
): number {
  const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (failures - 1));
  return Math.round(exponential / 2 + random() * (exponential / 2));
}

/**
 * Decides what happens after an attempt.
 * `failuresBefore` = failed attempts in a row BEFORE this one.
 */
export function decideNextStep(
  result: AttemptResult,
  failuresBefore: number,
  policy: RetryPolicy,
  random: () => number = Math.random,
): NextStep {
  if (result.succeeded) return { status: 'succeeded' };

  const failures = failuresBefore + 1;
  if (result.permanent || failures >= policy.maxAttempts) return { status: 'dead' };

  return { status: 'failed', retryInMs: retryDelayMs(failures, policy, random) };
}
