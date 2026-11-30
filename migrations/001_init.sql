-- 001_init.sql
-- Core tables: where to deliver (endpoints), what happened (events),
-- and one row per (event, endpoint) pair that tracks delivery (deliveries).

-- Endpoints: URLs that want to receive events.
CREATE TABLE endpoints (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  url         text        NOT NULL,
  description text,
  -- Empty array = subscribed to every event type.
  event_types text[]      NOT NULL DEFAULT '{}',
  -- Used from week 4 to sign each delivery (HMAC) so receivers can verify it came from us.
  secret      text        NOT NULL,
  is_active   boolean     NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Events: things that happened in the sender's system (e.g. "order.created").
CREATE TABLE events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type      text        NOT NULL,
  payload         jsonb       NOT NULL,
  -- Optional key sent by the client so retries of the same request don't create duplicates.
  idempotency_key text,
  -- SHA-256 of the request body, to detect a key being reused with a different body.
  payload_hash    text        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- The database itself guarantees one event per idempotency key, even under concurrent requests.
-- Partial index: events without a key are not deduplicated.
CREATE UNIQUE INDEX events_idempotency_key_uq
  ON events (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX events_created_at_idx ON events (created_at DESC);

-- Deliveries: one per (event, endpoint). The worker (week 2) picks up due rows and sends them.
CREATE TABLE deliveries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id         uuid        NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  endpoint_id      uuid        NOT NULL REFERENCES endpoints (id) ON DELETE CASCADE,
  status           text        NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'in_progress', 'succeeded', 'failed', 'dead')),
  attempt_count    integer     NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_attempt_at  timestamptz,
  last_status_code integer,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- An event is delivered to a given endpoint at most once as a row (retries reuse the row).
  UNIQUE (event_id, endpoint_id)
);

-- Lets the worker quickly find deliveries that are due to be (re)tried.
CREATE INDEX deliveries_due_idx
  ON deliveries (next_attempt_at)
  WHERE status IN ('pending', 'failed');
