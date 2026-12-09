import { Router } from 'express';
import { pool } from '../../db/pool';
import { generateSigningSecret } from '../../lib/crypto';
import { AppError, NotFoundError } from '../../lib/errors';
import { isDemoRequest } from '../../middleware/auth';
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
    // A public demo key must never send webhooks to a URL a visitor picked: that would let
    // anyone use Relay to spam other sites. Demo deliveries only go to the built-in receivers.
    if (isDemoRequest(res)) {
      throw new AppError(
        403,
        'demo_read_only',
        "The demo can't add endpoints. Its events go to 3 built-in test receivers. Run Relay yourself to use your own URLs.",
      );
    }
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
    const rows = await listEndpoints(pool, isDemoRequest(res));
    res.json({ data: rows.map(toEndpointDto) });
  });

  // GET /v1/endpoints/:id
  router.get('/:id', async (req, res) => {
    const id = parseId(req.params.id, 'Endpoint');
    const row = await findEndpointById(pool, id, isDemoRequest(res));
    if (!row) throw new NotFoundError('Endpoint');
    res.json(toEndpointDto(row));
  });

  // PATCH /v1/endpoints/:id  { "isActive": false }  -> pause or resume an endpoint by hand
  router.patch('/:id', async (req, res) => {
    const id = parseId(req.params.id, 'Endpoint');
    const { isActive } = parse(updateEndpointSchema, req.body);
    const row = await setEndpointActive(pool, id, isActive, isDemoRequest(res));
    if (!row) throw new NotFoundError('Endpoint');
    res.json(toEndpointDto(row));
  });

  return router;
}
