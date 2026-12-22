ALTER TABLE ai_agent_requests ADD COLUMN model_priority_until TEXT;
ALTER TABLE ai_agent_requests ADD COLUMN actor_request_number INTEGER;
ALTER TABLE ai_model_leases ADD COLUMN assistant_request_id TEXT;
CREATE INDEX ai_agent_requests_model_due_idx ON ai_agent_requests (available_at, id)
  WHERE phase = 'queued';
CREATE UNIQUE INDEX ai_agent_requests_actor_number_idx ON ai_agent_requests (actor_id, actor_request_number)
  WHERE actor_request_number IS NOT NULL;
CREATE INDEX ai_agent_requests_actor_pending_idx ON ai_agent_requests (actor_id, actor_request_number, created_at, id)
  WHERE report_schedule_id IS NULL AND phase IN ('queued', 'action');
