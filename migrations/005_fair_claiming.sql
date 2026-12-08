-- Fair claiming (decision 19): the worker now looks up, per endpoint, its oldest due
-- deliveries and how many are already being sent. These two indexes make both lookups fast.

CREATE INDEX deliveries_endpoint_due_idx
  ON deliveries (endpoint_id, next_attempt_at)
  WHERE status IN ('pending', 'failed');

CREATE INDEX deliveries_endpoint_in_progress_idx
  ON deliveries (endpoint_id, locked_until)
  WHERE status = 'in_progress';
