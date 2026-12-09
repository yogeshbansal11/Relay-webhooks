import { randomBytes } from 'node:crypto';
import type { Queryable } from '../../db/pool';
import { sha256 } from '../../lib/crypto';

export interface ApiKeyRow {
  id: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
  is_demo: boolean;
}

/** Who is calling. Attached to each authenticated request. */
export interface ApiKeyIdentity {
  id: string;
  name: string;
  /** A public demo key: sees only demo data and can't add endpoints (decision 20). */
  isDemo: boolean;
}

/** "rk_" + 32 random bytes. That's 256 bits: impossible to guess. */
function generateKey(): string {
  return `rk_${randomBytes(32).toString('base64url')}`;
}

/**
 * Creates a key and returns it in full. This is the ONLY time the full key exists anywhere:
 * we store just its hash, so we can check it later but never show it again.
 */
export async function createApiKey(
  db: Queryable,
  name: string,
  options: { demo?: boolean } = {},
): Promise<{ key: string; row: ApiKeyRow }> {
  const key = generateKey();
  const { rows } = await db.query<ApiKeyRow>(
    `INSERT INTO api_keys (name, key_prefix, key_hash, is_demo) VALUES ($1, $2, $3, $4) RETURNING *`,
    [name, key.slice(0, 10), sha256(key), options.demo ?? false],
  );
  return { key, row: rows[0]! };
}

export async function listApiKeys(db: Queryable): Promise<ApiKeyRow[]> {
  const { rows } = await db.query<ApiKeyRow>('SELECT * FROM api_keys ORDER BY created_at DESC');
  return rows;
}

export async function revokeApiKey(db: Queryable, id: string): Promise<boolean> {
  const result = await db.query(
    'UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
    [id],
  );
  cache.clear();
  return (result.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Checking keys on every request
//
// Looking the key up in Postgres on every request would add a database round trip to every
// API call. So valid keys are remembered in memory for 30 seconds.
// The cost: a key revoked from ANOTHER process keeps working here for up to 30 seconds.
// ---------------------------------------------------------------------------

const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { identity: ApiKeyIdentity; expiresAt: number }>();

/** last_used_at is updated at most once a minute per key, so busy keys don't write on every request. */
const LAST_USED_WRITE_INTERVAL_MS = 60_000;
const lastUsedWrittenAt = new Map<string, number>();

/** Returns who owns this key, or null if the key is unknown or revoked. */
export async function authenticateApiKey(db: Queryable, key: string): Promise<ApiKeyIdentity | null> {
  // Hash first: the cache and the database only ever see hashes, never real keys.
  const keyHash = sha256(key);
  const now = Date.now();

  const cached = cache.get(keyHash);
  let identity = cached && cached.expiresAt > now ? cached.identity : null;
  if (!identity) {
    const { rows } = await db.query<ApiKeyIdentity>(
      'SELECT id, name, is_demo AS "isDemo" FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL',
      [keyHash],
    );
    if (!rows[0]) return null;
    identity = rows[0];
    cache.set(keyHash, { identity, expiresAt: now + CACHE_TTL_MS });
  }

  if (now - (lastUsedWrittenAt.get(identity.id) ?? 0) > LAST_USED_WRITE_INTERVAL_MS) {
    lastUsedWrittenAt.set(identity.id, now);
    // Not awaited: the caller shouldn't wait for this bookkeeping.
    db.query('UPDATE api_keys SET last_used_at = now() WHERE id = $1', [identity.id]).catch(() => undefined);
  }

  return identity;
}

/** For tests. */
export function clearApiKeyCache(): void {
  cache.clear();
  lastUsedWrittenAt.clear();
}
