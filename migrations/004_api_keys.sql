-- 004_api_keys.sql
-- Week 4: only apps with an API key can use the API.

CREATE TABLE api_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- A label for humans, e.g. "shop backend".
  name         text        NOT NULL,
  -- The first characters of the key (e.g. "rk_3fA9xQ"), so people can tell keys apart.
  key_prefix   text        NOT NULL,
  -- SHA-256 of the full key. We never store the key itself: if this table leaks, the keys don't.
  key_hash     text        NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  -- Set = the key no longer works. We keep the row so we know it existed.
  revoked_at   timestamptz
);
