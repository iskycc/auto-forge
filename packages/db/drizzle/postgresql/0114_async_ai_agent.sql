CREATE TABLE ai_agent_settings (
  id TEXT PRIMARY KEY CHECK (id = 'default'),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  webhook_url TEXT,
  allowed_user_ids_json TEXT NOT NULL,
  key_hash TEXT,
  revision INTEGER NOT NULL CHECK (revision > 0)
);

CREATE TABLE ai_agent_requests (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  username TEXT NOT NULL,
  content TEXT NOT NULL,
  request_key TEXT,
  webhook_url TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('queued', 'action', 'waiting', 'callback', 'delivered', 'delivery_failed')),
  action_json TEXT,
  result_json TEXT,
  batch_id TEXT,
  model_failures INTEGER NOT NULL DEFAULT 0,
  callback_attempts INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT,
  available_at TEXT NOT NULL,
  lease_token TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (actor_id, request_key)
);
CREATE INDEX ai_agent_requests_due_idx ON ai_agent_requests (available_at, id)
  WHERE phase IN ('queued', 'action', 'waiting', 'callback');

CREATE TABLE run_batch_control_receipts (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES run_batches(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('pause', 'resume', 'stop')),
  result_count INTEGER NOT NULL CHECK (result_count >= 0)
);
CREATE INDEX run_batch_control_receipts_batch_idx ON run_batch_control_receipts (batch_id);
