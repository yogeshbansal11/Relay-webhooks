import type { RequestHandler } from 'express';
import { AppError } from '../lib/errors';
import type { ApiKeyIdentity } from '../modules/api-keys/api-keys.service';

export interface RateLimitOptions {
  /** Average requests allowed per second (the refill speed). */
  perSecond: number;
  /** Max requests allowed in a sudden burst (the bucket size). */
  burst: number;
}

/**
 * Rate limiting with a "token bucket", one bucket per API key.
 *
 * Picture a bucket that holds up to `burst` tokens and refills at `perSecond` tokens per second.
 * Each request takes one token. Empty bucket = 429 Too Many Requests.
 * This allows short bursts (a batch job sending 50 events at once) while capping the
 * long-run average, which a simple "N per minute" counter does badly at the minute boundary.
 *
 * The buckets live in this process's memory. With several API servers each would have its own
 * buckets, so the real limit would be N times higher. The fix then is to keep buckets in a
 * shared store (Redis or Postgres). Fine for one server.
 */
export function rateLimit(options: RateLimitOptions): RequestHandler {
  const buckets = new Map<string, { tokens: number; updatedAt: number }>();

  return (_req, res, next) => {
    const identity = res.locals.apiKey as ApiKeyIdentity | undefined;
    // All demo keys share ONE bucket: anyone can get a new demo key, so a per-key limit
    // would be easy to get around. Requests without a key also share one bucket.
    const key = identity ? (identity.isDemo ? 'demo' : identity.id) : 'anonymous';
    const now = Date.now();

    const bucket = buckets.get(key) ?? { tokens: options.burst, updatedAt: now };
    // Refill for the time that passed since the last request, up to the bucket size.
    bucket.tokens = Math.min(options.burst, bucket.tokens + ((now - bucket.updatedAt) / 1000) * options.perSecond);
    bucket.updatedAt = now;
    buckets.set(key, bucket);

    res.set('RateLimit-Limit', String(options.burst));

    if (bucket.tokens < 1) {
      const retryAfterSeconds = Math.ceil((1 - bucket.tokens) / options.perSecond);
      res.set('RateLimit-Remaining', '0');
      res.set('Retry-After', String(retryAfterSeconds));
      throw new AppError(429, 'rate_limited', `Too many requests. Try again in ${retryAfterSeconds}s`);
    }

    bucket.tokens -= 1;
    res.set('RateLimit-Remaining', String(Math.floor(bucket.tokens)));
    next();
  };
}
