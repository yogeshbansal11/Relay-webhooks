-- 003_retries_and_circuit_breaker.sql
-- Week 3: retries with backoff, dead deliveries, and a circuit breaker per endpoint.

-- Failed attempts since the last success or manual replay.
-- When it reaches the limit (DELIVERY_MAX_ATTEMPTS) the delivery becomes 'dead'.
ALTER TABLE deliveries ADD COLUMN consecutive_failures integer NOT NULL DEFAULT 0;

-- Circuit breaker: when an endpoint fails many times in a row we stop sending to it
-- until circuit_open_until, so one broken receiver doesn't waste the workers' time.
ALTER TABLE endpoints
  ADD COLUMN consecutive_failures integer NOT NULL DEFAULT 0,
  ADD COLUMN circuit_open_until   timestamptz;

-- For the dashboard and GET /v1/deliveries?status=dead
CREATE INDEX deliveries_status_updated_idx ON deliveries (status, updated_at DESC);
