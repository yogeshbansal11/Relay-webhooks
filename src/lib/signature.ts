import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Webhook signatures (same idea as Stripe's).
 *
 * Every delivery carries a header like:
 *   Relay-Signature: t=1764590400,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd
 *
 *   t  = when we signed it (unix seconds)
 *   v1 = HMAC-SHA256 of "<t>.<raw request body>", using the endpoint's secret as the key
 *
 * Only Relay and the receiver know the secret, so only Relay can make a valid signature.
 * The receiver recomputes it and compares:
 *   - If someone changed the body on the way, the signature doesn't match.
 *   - The timestamp is inside the signature, so an attacker can't replay an old request
 *     with a new time. Receivers reject anything older than a few minutes.
 */
export const SIGNATURE_HEADER = 'Relay-Signature';

export function computeSignature(secret: string, timestamp: number, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export function signPayload(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${computeSignature(secret, timestamp, body)}`;
}

export interface VerifyInput {
  secret: string;
  /** The value of the Relay-Signature header. */
  header: string | undefined;
  /** The raw request body, exactly as received (before JSON.parse). */
  body: string;
  /** Reject signatures older than this. Default: 5 minutes. */
  toleranceSeconds?: number;
  now?: number;
}

/**
 * What a receiver runs to check a webhook really came from Relay.
 * (Relay doesn't need it itself, but it's here so the tests and docs can show how.)
 */
export function verifySignature(input: VerifyInput): boolean {
  if (!input.header) return false;

  const parts = new Map(
    input.header.split(',').map((part) => {
      const [key, ...rest] = part.trim().split('=');
      return [key, rest.join('=')] as const;
    }),
  );
  const timestamp = Number(parts.get('t'));
  const signature = parts.get('v1');
  if (!Number.isInteger(timestamp) || !signature) return false;

  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > (input.toleranceSeconds ?? 300)) return false;

  const expected = Buffer.from(computeSignature(input.secret, timestamp, input.body), 'hex');
  const received = Buffer.from(signature, 'hex');
  // timingSafeEqual takes the same time whether the first or the last byte differs,
  // so an attacker can't guess the signature byte by byte by measuring response times.
  return expected.length === received.length && timingSafeEqual(expected, received);
}
