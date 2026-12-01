-- 002_delivery_worker.sql
-- Week 2: the delivery worker.
-- Postgres is also the queue: the worker "claims" due rows from `deliveries` (see decision 1).

-- A claimed delivery is 'in_progress' until this time (its "lease").
-- If the worker crashes mid-send, the lease runs out and another worker picks the row up again.
ALTER TABLE deliveries ADD COLUMN locked_until timestamptz;

-- Lets the worker quickly find 'in_progress' rows whose lease has run out (crash recovery).
CREATE INDEX deliveries_expired_lease_idx
  ON deliveries (locked_until)
  WHERE status = 'in_progress';

-- One row per HTTP request we made. A delivery that is tried 3 times has 3 attempt rows.
CREATE TABLE delivery_attempts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id    uuid        NOT NULL REFERENCES deliveries (id) ON DELETE CASCADE,
  attempt_number integer     NOT NULL,
  succeeded      boolean     NOT NULL,
  -- NULL when no HTTP response came back (timeout, connection refused, DNS failure...).
  status_code    integer,
  duration_ms    integer     NOT NULL,
  error          text,
  -- The first 1 KB of the receiver's response, to help debug failures.
  response_body  text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX delivery_attempts_delivery_idx ON delivery_attempts (delivery_id, attempt_number);
