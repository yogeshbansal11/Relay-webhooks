-- Runs once, the first time the Postgres container starts with an empty volume.
-- The main "relay" database is created by POSTGRES_DB; this adds a separate one for tests.
CREATE DATABASE relay_test OWNER relay;
