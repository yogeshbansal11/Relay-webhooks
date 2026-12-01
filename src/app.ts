import express from 'express';
import { pinoHttp } from 'pino-http';
import { pool } from './db/pool';
import { logger } from './logger';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { deliveriesRouter } from './modules/deliveries/deliveries.routes';
import { endpointsRouter } from './modules/endpoints/endpoints.routes';
import { eventsRouter } from './modules/events/events.routes';

/**
 * Builds the Express app WITHOUT starting it.
 * Tests import this and send requests to it directly; src/index.ts is what calls listen().
 */
export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.use(pinoHttp({ logger }));
  app.use(express.json({ limit: '256kb' }));

  // Health check: is the API up, and can it reach the database?
  app.get('/health', async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ status: 'ok' });
  });

  app.use('/v1/endpoints', endpointsRouter);
  app.use('/v1/events', eventsRouter);
  app.use('/v1/deliveries', deliveriesRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
