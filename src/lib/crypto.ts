import { createHash, randomBytes } from 'node:crypto';

export function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/** A random secret per endpoint, used from week 4 to sign deliveries. Same "whsec_" prefix style as Stripe/Svix. */
export function generateSigningSecret(): string {
  return `whsec_${randomBytes(24).toString('base64url')}`;
}
