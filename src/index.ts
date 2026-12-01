import { createApp } from './app';
import { config } from './config';
import { pool } from './db/pool';
import { logger } from './logger';
import { startWorker, type RunningWorker } from './modules/deliveries/deliveries.worker';

const app = createApp();

const server = app.listen(config.PORT, () => {
  logger.info(`Relay API listening on http://localhost:${config.PORT}`);
});

// Optional: run the delivery worker inside this process too (see RUN_WORKER_IN_PROCESS in config.ts).
const worker: RunningWorker | null = config.RUN_WORKER_IN_PROCESS ? startWorker() : null;

// Graceful shutdown: stop taking new requests, let in-flight ones finish, then close the DB pool.
function shutdown(signal: string) {
  logger.info({ signal }, 'Shutting down');
  server.close(() => {
    Promise.resolve(worker?.stop())
      .then(() => pool.end())
      .then(() => process.exit(0))
      .catch((err) => {
        logger.error({ err }, 'Error during shutdown');
        process.exit(1);
      });
  });
  // If something hangs, don't wait forever.
  setTimeout(() => process.exit(1), 30_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
