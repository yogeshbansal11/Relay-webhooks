import type { AttemptResult } from './deliveries.repository';

/** We keep only the start of the receiver's response. Enough to debug, small enough to store. */
const MAX_RESPONSE_BODY_BYTES = 1024;

export interface WebhookRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * Makes ONE HTTP POST to a receiver and reports what happened. It never throws:
 * every outcome (success, error status, timeout, connection refused...) becomes an AttemptResult.
 */
export async function sendWebhook(request: WebhookRequest, timeoutMs: number): Promise<AttemptResult> {
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);

  try {
    const response = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      // Don't follow redirects: a 3xx counts as a failure (same as Stripe).
      // Following them blindly would also let a receiver send us to any address (a week 4 security topic).
      redirect: 'manual',
      // Gives up if the receiver hasn't fully answered in time. A slow receiver must not block the worker.
      signal: AbortSignal.timeout(timeoutMs),
    });

    const responseBody = await readStartOfBody(response);
    const succeeded = response.status >= 200 && response.status < 300;

    return {
      succeeded,
      statusCode: response.status,
      durationMs: elapsed(),
      error: succeeded ? null : `Receiver responded with HTTP ${response.status}`,
      responseBody,
    };
  } catch (err) {
    return {
      succeeded: false,
      statusCode: null,
      durationMs: elapsed(),
      error: describeNetworkError(err, timeoutMs),
      responseBody: null,
    };
  }
}

/** Reads at most MAX_RESPONSE_BODY_BYTES of the body, then stops (a receiver could send gigabytes). */
async function readStartOfBody(response: Response): Promise<string | null> {
  if (!response.body) return null;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < MAX_RESPONSE_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    // The status code is what matters. If the body breaks or is too slow, keep what we have.
  } finally {
    reader.cancel().catch(() => undefined);
  }

  const bytes = Buffer.concat(chunks).subarray(0, MAX_RESPONSE_BODY_BYTES);
  return bytes.length > 0 ? bytes.toString('utf8') : null;
}

/** Turns fetch's errors into a short message a human can understand. */
function describeNetworkError(err: unknown, timeoutMs: number): string {
  if (err instanceof Error && err.name === 'TimeoutError') {
    return `Timed out after ${timeoutMs}ms`;
  }
  // fetch reports network problems as TypeError("fetch failed") with the real reason in `cause`.
  const cause = err instanceof Error ? (err.cause as { code?: string; message?: string } | undefined) : undefined;
  if (cause?.code) return `Network error: ${cause.code}`;
  if (cause?.message) return `Network error: ${cause.message}`;
  return err instanceof Error ? err.message : String(err);
}
