import { createApp } from './app';
import { config } from './config';
import { pool } from './db/pool';
import { logger } from './logger';

const app = createApp();

const server = app.listen(config.PORT, () => {
  logger.info(`Relay API listening on http://localhost:${config.PORT}`);
});

// Graceful shutdown: stop taking new requests, let in-flight ones finish, then close the DB pool.
function shutdown(signal: string) {
  logger.info({ signal }, 'Shutting down');
  server.close(() => {
    pool
      .end()
      .then(() => process.exit(0))
      .catch((err) => {
        logger.error({ err }, 'Error while closing the database pool');
        process.exit(1);
      });
  });
  // If something hangs, don't wait forever.
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
