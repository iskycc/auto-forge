CREATE TABLE log_expiry_cleanups (
  database_id TEXT PRIMARY KEY REFERENCES log_databases(id) ON DELETE CASCADE,
  id TEXT NOT NULL UNIQUE,
  cutoff_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed')),
  cursor_json TEXT NOT NULL DEFAULT '{}',
  checked_batches INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  error_message TEXT
);
CREATE INDEX log_expiry_pending_idx ON log_expiry_cleanups(updated_at, id)
  WHERE status IN ('queued','running');

CREATE TABLE attempt_log_expirations (
  attempt_id TEXT PRIMARY KEY REFERENCES run_attempts(id) ON DELETE CASCADE,
  retained_attempt_id TEXT NOT NULL REFERENCES run_attempts(id) ON DELETE CASCADE
);
CREATE INDEX attempt_log_expirations_retained_idx ON attempt_log_expirations(retained_attempt_id);

CREATE TABLE temporary_object_cleanup_state (
  kind TEXT PRIMARY KEY,
  cursor_json TEXT NOT NULL DEFAULT '{}',
  lease_owner TEXT,
  lease_until TEXT,
  next_at TEXT NOT NULL DEFAULT ''
);
