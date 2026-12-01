import http from 'node:http';
import https from 'node:https';
import { blockedIpLiteral, safeLookup } from '../../lib/ssrf';
import type { AttemptResult } from './deliveries.repository';

/** We keep only the start of the receiver's response. Enough to debug, small enough to store. */
const MAX_RESPONSE_BODY_BYTES = 1024;

export interface WebhookRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface SendOptions {
  /** Give up if the receiver hasn't answered within this time. */
  timeoutMs: number;
  /** Only for tests and local development: allows sending to localhost and private networks. */
  allowPrivateDestinations: boolean;
}

// Reused connections (keep-alive) make repeated deliveries to the same receiver much faster.
// Separate pools for "safe" and "anything goes" so a connection opened without the SSRF check
// can never be reused by a request that needs it.
const agents = {
  safe: { http: new http.Agent({ keepAlive: true }), https: new https.Agent({ keepAlive: true }) },
  open: { http: new http.Agent({ keepAlive: true }), https: new https.Agent({ keepAlive: true }) },
};

/**
 * Makes ONE HTTP POST to a receiver and reports what happened. It never throws:
 * every outcome (success, error status, timeout, connection refused, blocked address...)
 * becomes an AttemptResult.
 *
 * We use node:http directly (not fetch) because it lets us plug in our own DNS lookup,
 * which is how the SSRF check sees the real IP address we connect to.
 */
export function sendWebhook(request: WebhookRequest, options: SendOptions): Promise<AttemptResult> {
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  const failure = (error: string, permanent = false): AttemptResult => ({
    succeeded: false,
    statusCode: null,
    durationMs: elapsed(),
    error,
    responseBody: null,
    ...(permanent ? { permanent: true } : {}),
  });

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return Promise.resolve(failure('Invalid URL', true));
  }

  if (!options.allowPrivateDestinations) {
    const blocked = blockedIpLiteral(url);
    if (blocked) return Promise.resolve(failure(blocked, true));
  }

  const isHttps = url.protocol === 'https:';
  const pool = options.allowPrivateDestinations ? agents.open : agents.safe;
  const body = Buffer.from(request.body, 'utf8');

  return new Promise((resolve) => {
    let settled = false;
    let finishWithResponse: (() => void) | null = null;

    const settle = (result: AttemptResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const req = (isHttps ? https : http).request(
      url,
      {
        method: 'POST',
        headers: { ...request.headers, 'Content-Length': String(body.length) },
        agent: isHttps ? pool.https : pool.http,
        lookup: options.allowPrivateDestinations ? undefined : safeLookup,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let size = 0;

        finishWithResponse = () => {
          const succeeded = statusCode >= 200 && statusCode < 300;
          const text = Buffer.concat(chunks).subarray(0, MAX_RESPONSE_BODY_BYTES).toString('utf8');
          settle({
            succeeded,
            statusCode,
            durationMs: elapsed(),
            // 3xx is a failure too: we never follow redirects (they could point anywhere).
            error: succeeded ? null : `Receiver responded with HTTP ${statusCode}`,
            responseBody: text.length > 0 ? text : null,
          });
          res.destroy(); // Stop reading: we have what we need.
        };

        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size >= MAX_RESPONSE_BODY_BYTES) finishWithResponse?.();
        });
        res.on('end', () => finishWithResponse?.());
        // The status code is what matters. If the body breaks, keep what we have.
        res.on('error', () => finishWithResponse?.());
      },
    );

    // One timer for the whole request. A slow receiver must not block the worker.
    const timer = setTimeout(() => {
      if (finishWithResponse) finishWithResponse(); // We got a status, the body is just slow.
      else settle(failure(`Timed out after ${options.timeoutMs}ms`));
      req.destroy();
    }, options.timeoutMs);

    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ERR_BLOCKED_DESTINATION') settle(failure(err.message, true));
      else settle(failure(err.code ? `Network error: ${err.code}` : `Network error: ${err.message}`));
    });

    req.end(body);
  });
}
