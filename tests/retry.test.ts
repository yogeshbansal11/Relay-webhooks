import { describe, expect, it } from 'vitest';
import type { AttemptResult } from '../src/modules/deliveries/deliveries.repository';
import { decideNextStep, retryDelayMs } from '../src/modules/deliveries/deliveries.retry';

const policy = { maxAttempts: 5, baseDelayMs: 30_000, maxDelayMs: 10 * 60_000 };

const failed: AttemptResult = { succeeded: false, statusCode: 500, durationMs: 5, error: 'x', responseBody: null };
const ok: AttemptResult = { succeeded: true, statusCode: 200, durationMs: 5, error: null, responseBody: null };

describe('retryDelayMs', () => {
  it('doubles the wait after each failure', () => {
    const maxJitter = () => 1;
    expect(retryDelayMs(1, policy, maxJitter)).toBe(30_000);
    expect(retryDelayMs(2, policy, maxJitter)).toBe(60_000);
    expect(retryDelayMs(3, policy, maxJitter)).toBe(120_000);
  });

  it('never waits longer than maxDelayMs', () => {
    expect(retryDelayMs(30, policy, () => 1)).toBe(policy.maxDelayMs);
  });

  it('adds randomness, but always waits at least half the delay', () => {
    expect(retryDelayMs(1, policy, () => 0)).toBe(15_000);
    const delays = new Set(Array.from({ length: 20 }, () => retryDelayMs(3, policy)));
    expect(delays.size).toBeGreaterThan(1);
    for (const d of delays) {
      expect(d).toBeGreaterThanOrEqual(60_000);
      expect(d).toBeLessThanOrEqual(120_000);
    }
  });
});

describe('decideNextStep', () => {
  it('succeeds on success', () => {
    expect(decideNextStep(ok, 3, policy)).toEqual({ status: 'succeeded' });
  });

  it('schedules a retry while attempts remain', () => {
    expect(decideNextStep(failed, 0, policy, () => 1)).toEqual({ status: 'failed', retryInMs: 30_000 });
  });

  it('gives up (dead) on the last allowed attempt', () => {
    expect(decideNextStep(failed, policy.maxAttempts - 1, policy)).toEqual({ status: 'dead' });
  });

  it('gives up straight away when retrying cannot help', () => {
    expect(decideNextStep({ ...failed, permanent: true }, 0, policy)).toEqual({ status: 'dead' });
  });
});
