ALTER TABLE boards ADD COLUMN archived_at TEXT;
ALTER TABLE boards ADD COLUMN idempotency_key TEXT;
ALTER TABLE boards ADD COLUMN idempotency_hash TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS boards_idempotency_key_idx ON boards (idempotency_key);
