import { Router } from 'express';
import { pool } from '../../db/pool';
import { generateSigningSecret } from '../../lib/crypto';
import { NotFoundError } from '../../lib/errors';
import { parse, parseId } from '../../lib/validate';
import { createEndpointSchema } from './endpoints.schema';
import {
  findEndpointById,
  insertEndpoint,
  listEndpoints,
  toEndpointDto,
} from './endpoints.repository';

export const endpointsRouter = Router();

// POST /v1/endpoints  -> register a URL that wants to receive events
endpointsRouter.post('/', async (req, res) => {
  const input = parse(createEndpointSchema, req.body);
  const secret = generateSigningSecret();
  const row = await insertEndpoint(pool, input, secret);

  // The secret is shown only once, at creation (same as Stripe). Store it safely.
  res.status(201).json({ ...toEndpointDto(row), secret });
});

// GET /v1/endpoints
endpointsRouter.get('/', async (_req, res) => {
  const rows = await listEndpoints(pool);
  res.json({ data: rows.map(toEndpointDto) });
});

// GET /v1/endpoints/:id
endpointsRouter.get('/:id', async (req, res) => {
  const id = parseId(req.params.id, 'Endpoint');
  const row = await findEndpointById(pool, id);
  if (!row) throw new NotFoundError('Endpoint');
  res.json(toEndpointDto(row));
});
