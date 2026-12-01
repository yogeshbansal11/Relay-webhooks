import { pool } from './db/pool';
import { logger } from './logger';
import { startWorker } from './modules/deliveries/deliveries.worker';

// The delivery worker runs as its OWN process, separate from the API.
// So a flood of slow receivers never slows down the API, and each side can be scaled on its own.
const worker = startWorker();

// Graceful shutdown: finish the deliveries in flight, then close the database pool.
let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down worker');

  worker
    .stop()
    .then(() => pool.end())
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error({ err }, 'Error while shutting down the worker');
      process.exit(1);
    });

  // If something hangs, don't wait forever. Unfinished deliveries are picked up again when their lease runs out.
  setTimeout(() => process.exit(1), 30_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
