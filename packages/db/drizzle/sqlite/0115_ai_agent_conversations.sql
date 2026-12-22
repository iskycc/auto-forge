CREATE TABLE ai_agent_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  actor_id TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  last_turn INTEGER NOT NULL DEFAULT 0,
  context_revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX ai_agent_sessions_active_actor_idx ON ai_agent_sessions (actor_id)
  WHERE active = 1;

ALTER TABLE ai_agent_requests ADD COLUMN session_id TEXT REFERENCES ai_agent_sessions(id);
ALTER TABLE ai_agent_requests ADD COLUMN turn_number INTEGER;
ALTER TABLE ai_agent_requests ADD COLUMN new_session INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX ai_agent_requests_session_turn_idx ON ai_agent_requests (session_id, turn_number)
  WHERE session_id IS NOT NULL;
CREATE INDEX ai_agent_requests_session_pending_idx ON ai_agent_requests (session_id, turn_number)
  WHERE phase IN ('queued', 'action') AND session_id IS NOT NULL;
CREATE INDEX ai_agent_requests_session_context_idx ON ai_agent_requests (session_id, turn_number DESC)
  WHERE result_json IS NOT NULL AND session_id IS NOT NULL;
CREATE INDEX ai_agent_requests_history_idx ON ai_agent_requests (created_at DESC, id DESC);
CREATE INDEX ai_agent_requests_caller_history_idx ON ai_agent_requests (LOWER(TRIM(username)), created_at DESC, id DESC);
