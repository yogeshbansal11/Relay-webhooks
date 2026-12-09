import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { pinoHttp } from 'pino-http';
import { config } from './config';
import { pool } from './db/pool';
import { logger } from './logger';
import { requireApiKey } from './middleware/auth';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { rateLimit, type RateLimitOptions } from './middleware/rate-limit';
import { deliveriesRouter } from './modules/deliveries/deliveries.routes';
import { createDemoRouter, type DemoOptions } from './modules/demo/demo.routes';
import { createEndpointsRouter } from './modules/endpoints/endpoints.routes';
import { eventsRouter } from './modules/events/events.routes';
import { statsRouter } from './modules/stats/stats.routes';

export interface AppOptions {
  rateLimit: RateLimitOptions;
  /** Allow webhook URLs on localhost / private networks. Only for tests and local experiments. */
  allowPrivateDestinations: boolean;
  demo: DemoOptions;
}

const defaultOptions: AppOptions = {
  rateLimit: { perSecond: config.RATE_LIMIT_PER_SECOND, burst: config.RATE_LIMIT_BURST },
  allowPrivateDestinations: config.ALLOW_PRIVATE_DESTINATIONS,
  demo: {
    enabled: config.DEMO_ENABLED,
    receiverBaseUrl:
      config.DEMO_RECEIVER_BASE_URL ?? config.RENDER_EXTERNAL_URL ?? `http://localhost:${config.PORT}`,
    // Each call creates an API key, so keep it modest: 1 per second on average, bursts of 10.
    sessionRateLimit: { perSecond: 1, burst: 10 },
  },
};

/**
 * Builds the Express app WITHOUT starting it.
 * Tests import this and send requests to it directly; src/index.ts is what calls listen().
 */
export function createApp(overrides: Partial<AppOptions> = {}) {
  const options = { ...defaultOptions, ...overrides };
  const app = express();

  app.disable('x-powered-by');
  app.use(pinoHttp({ logger }));
  // The public demo (decision 20). Before express.json(): its receivers need the raw body.
  app.use('/demo', createDemoRouter(options.demo));
  app.use(express.json({ limit: '256kb' }));

  // Health check: is the API up, and can it reach the database? Public, no API key needed.
  app.get('/health', async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ status: 'ok' });
  });

  // Everything under /v1 needs an API key, and is rate limited per key.
  const v1 = express.Router();
  v1.use(requireApiKey);
  v1.use(rateLimit(options.rateLimit));
  v1.use('/endpoints', createEndpointsRouter({ allowPrivateDestinations: options.allowPrivateDestinations }));
  v1.use('/events', eventsRouter);
  v1.use('/deliveries', deliveriesRouter);
  v1.use('/stats', statsRouter);
  app.use('/v1', v1);

  // The React dashboard, once built (`npm run dashboard:build`). In development it runs on
  // its own dev server instead (`npm run dashboard`). The page itself is public; it asks
  // for an API key and sends it with every /v1 call, like any other client.
  const dashboardDir = path.resolve(__dirname, '../dashboard/dist');
  if (fs.existsSync(dashboardDir)) {
    app.use('/dashboard', express.static(dashboardDir));
    app.get('/', (_req, res) => res.redirect('/dashboard/'));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
