import { Router } from 'express';
import { pool } from '../../db/pool';
import { generateSigningSecret } from '../../lib/crypto';
import { NotFoundError } from '../../lib/errors';
import { assertPublicUrl } from '../../lib/ssrf';
import { parse, parseId } from '../../lib/validate';
import { createEndpointSchema, updateEndpointSchema } from './endpoints.schema';
import {
  findEndpointById,
  insertEndpoint,
  listEndpoints,
  setEndpointActive,
  toEndpointDto,
} from './endpoints.repository';

export interface EndpointsRouterOptions {
  /** Allow URLs on localhost / private networks. Only for tests and local experiments. */
  allowPrivateDestinations: boolean;
}

export function createEndpointsRouter(options: EndpointsRouterOptions) {
  const router = Router();

  // POST /v1/endpoints  -> register a URL that wants to receive events
  router.post('/', async (req, res) => {
    const input = parse(createEndpointSchema, req.body);
    // Refuse URLs like http://localhost or http://10.0.0.1 (SSRF protection, see src/lib/ssrf.ts).
    if (!options.allowPrivateDestinations) assertPublicUrl(input.url);

    const secret = generateSigningSecret();
    const row = await insertEndpoint(pool, input, secret);

    // The secret is shown only once, at creation (same as Stripe). Store it safely.
    res.status(201).json({ ...toEndpointDto(row), secret });
  });

  // GET /v1/endpoints
  router.get('/', async (_req, res) => {
    const rows = await listEndpoints(pool);
    res.json({ data: rows.map(toEndpointDto) });
  });

  // GET /v1/endpoints/:id
  router.get('/:id', async (req, res) => {
    const id = parseId(req.params.id, 'Endpoint');
    const row = await findEndpointById(pool, id);
    if (!row) throw new NotFoundError('Endpoint');
    res.json(toEndpointDto(row));
  });

  // PATCH /v1/endpoints/:id  { "isActive": false }  -> pause or resume an endpoint by hand
  router.patch('/:id', async (req, res) => {
    const id = parseId(req.params.id, 'Endpoint');
    const { isActive } = parse(updateEndpointSchema, req.body);
    const row = await setEndpointActive(pool, id, isActive);
    if (!row) throw new NotFoundError('Endpoint');
    res.json(toEndpointDto(row));
  });

  return router;
}
