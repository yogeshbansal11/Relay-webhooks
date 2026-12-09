import express, { Router } from 'express';
import { pool } from '../../db/pool';
import { AppError, NotFoundError } from '../../lib/errors';
import { SIGNATURE_HEADER, verifySignature } from '../../lib/signature';
import { rateLimit, type RateLimitOptions } from '../../middleware/rate-limit';
import { findDemoEndpointSecret, isDemoReceiverMode, startDemoSession } from './demo.service';

export interface DemoOptions {
  /** false = no "Try the demo": /demo/session answers 404. */
  enabled: boolean;
  /** Where this server can be reached from the outside, e.g. https://relay-xyz.onrender.com */
  receiverBaseUrl: string;
  /** For /demo/session. One shared bucket for everyone: each call creates an API key. */
  sessionRateLimit: RateLimitOptions;
}

/**
 * Public routes for the demo (decision 20). Mounted BEFORE express.json(), because the
 * receivers need the raw request body to check the signature, byte for byte.
 */
export function createDemoRouter(options: DemoOptions) {
  const router = Router();

  router.use((_req, _res, next) => {
    if (!options.enabled) throw new NotFoundError('Demo');
    next();
  });

  // POST /demo/session  -> a fresh demo API key (no login needed)
  router.post('/session', rateLimit(options.sessionRateLimit), async (_req, res) => {
    const { apiKey } = await startDemoSession(options.receiverBaseUrl);
    res.status(201).json({ apiKey, demo: true });
  });

  // POST /demo/receiver/:mode  -> the built-in receivers that demo deliveries are sent to.
  // They behave like a careful customer's server: first check the signature, then answer.
  router.post('/receiver/:mode', express.text({ type: '*/*', limit: '16kb' }), async (req, res) => {
    const mode = req.params.mode;
    if (!isDemoReceiverMode(mode)) throw new NotFoundError('Demo receiver');

    const rawBody = typeof req.body === 'string' ? req.body : '';
    const secret = await findDemoEndpointSecret(pool, req.get('Relay-Delivery-Id') ?? '');
    const signed =
      secret !== null && verifySignature({ secret, header: req.get(SIGNATURE_HEADER) ?? '', body: rawBody });
    if (!signed) {
      throw new AppError(401, 'invalid_signature', 'Missing or invalid Relay-Signature: this did not come from Relay');
    }

    if (mode === 'down') {
      res.status(503).send('Simulated outage: this demo receiver is always down');
      return;
    }
    if (mode === 'flaky' && Math.random() < 0.5) {
      res.status(500).send('Simulated error: this demo receiver fails about half the time');
      return;
    }
    res.json({ received: true, signatureVerified: true, eventId: req.get('Relay-Event-Id') ?? null });
  });

  return router;
}
