import type { RequestHandler } from 'express';
import { pool } from '../db/pool';
import { AppError } from '../lib/errors';
import { authenticateApiKey } from '../modules/api-keys/api-keys.service';

/**
 * Every /v1 request must carry an API key:
 *   Authorization: Bearer rk_...
 *
 * On success, the caller's identity is put in res.locals.apiKey for later middleware
 * (the rate limiter counts requests per key).
 */
export const requireApiKey: RequestHandler = async (req, res, next) => {
  const match = /^Bearer\s+(\S+)$/i.exec(req.get('Authorization') ?? '');
  if (!match) {
    throw new AppError(401, 'unauthorized', 'Missing API key. Send it as: Authorization: Bearer <key>');
  }

  const identity = await authenticateApiKey(pool, match[1]!);
  if (!identity) {
    // Same message for "unknown" and "revoked": no hints for someone guessing keys.
    throw new AppError(401, 'unauthorized', 'Invalid API key');
  }

  res.locals.apiKey = identity;
  next();
};
