import { Router } from 'express';
import { pool } from '../../db/pool';

export const statsRouter = Router();

// GET /v1/stats  -> the numbers at the top of the dashboard
statsRouter.get('/', async (_req, res) => {
  // Three small queries run in parallel instead of one after the other.
  const [deliveries, events, endpoints] = await Promise.all([
    pool.query<{ status: string; count: number }>(
      'SELECT status, count(*)::int AS count FROM deliveries GROUP BY status',
    ),
    pool.query<{ last_24h: number }>(
      `SELECT count(*)::int AS last_24h FROM events WHERE created_at > now() - interval '24 hours'`,
    ),
    pool.query<{ total: number; active: number; circuit_open: number }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE is_active)::int AS active,
              count(*) FILTER (WHERE circuit_open_until > now())::int AS circuit_open
       FROM endpoints`,
    ),
  ]);

  const byStatus = { pending: 0, in_progress: 0, succeeded: 0, failed: 0, dead: 0 } as Record<string, number>;
  for (const row of deliveries.rows) byStatus[row.status] = row.count;

  res.json({
    deliveries: byStatus,
    eventsLast24h: events.rows[0]?.last_24h ?? 0,
    endpoints: {
      total: endpoints.rows[0]?.total ?? 0,
      active: endpoints.rows[0]?.active ?? 0,
      circuitOpen: endpoints.rows[0]?.circuit_open ?? 0,
    },
  });
});
