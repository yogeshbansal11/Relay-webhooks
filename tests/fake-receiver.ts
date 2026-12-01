import http from 'node:http';
import type { AddressInfo } from 'node:net';

/** How the fake receiver answers the next requests. */
export type Behaviour = 'ok' | 'fail' | 'hang' | 'redirect';

export interface ReceivedRequest {
  headers: http.IncomingHttpHeaders;
  /** Exactly the bytes received, as text. Signatures are computed over this. */
  rawBody: string;
  body: unknown;
}

/**
 * A tiny local HTTP server that plays the role of a customer's webhook URL.
 * Tests tell it how to behave and then check what it received.
 */
export async function startFakeReceiver() {
  const received: ReceivedRequest[] = [];
  let behaviour: Behaviour = 'ok';

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      received.push({ headers: req.headers, rawBody, body: JSON.parse(rawBody) });

      switch (behaviour) {
        case 'ok':
          res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"received":true}');
          break;
        case 'fail':
          res.writeHead(500).end('database is down');
          break;
        case 'redirect':
          res.writeHead(302, { Location: 'http://example.com/' }).end();
          break;
        case 'hang':
          // Never answer. The sender's timeout has to deal with it.
          break;
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/webhooks`,
    received,
    setBehaviour(next: Behaviour) {
      behaviour = next;
    },
    reset() {
      received.length = 0;
      behaviour = 'ok';
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
