import pino from 'pino';
import { config } from './config';

// Structured JSON logs. In production these go to a log collector;
// locally you can pipe them through `npx pino-pretty` to make them readable.
export const logger = pino({
  level: config.LOG_LEVEL,
  base: { service: 'relay-api' },
});
