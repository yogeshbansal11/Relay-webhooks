-- 006_demo_mode.sql
-- Public demo (decision 20): visitors get a demo API key with one click.
-- Demo keys only see demo endpoints/events, and real keys only see real ones,
-- so a visitor can never read or change real data.

ALTER TABLE api_keys  ADD COLUMN is_demo boolean NOT NULL DEFAULT false;
ALTER TABLE endpoints ADD COLUMN is_demo boolean NOT NULL DEFAULT false;
ALTER TABLE events    ADD COLUMN is_demo boolean NOT NULL DEFAULT false;

-- Idempotency keys are now unique per side (demo / real). Otherwise a demo visitor who
-- guessed a real key's Idempotency-Key would get the real event back.
DROP INDEX events_idempotency_key_uq;
CREATE UNIQUE INDEX events_idempotency_key_uq
  ON events (is_demo, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX events_demo_created_at_idx ON events (is_demo, created_at DESC);
