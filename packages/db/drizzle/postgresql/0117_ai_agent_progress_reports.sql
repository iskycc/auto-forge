ALTER TABLE ai_agent_requests ADD COLUMN report_schedule_id TEXT REFERENCES ai_agent_requests(id);
ALTER TABLE ai_agent_requests ADD COLUMN report_scheduled_for TEXT;
CREATE UNIQUE INDEX ai_agent_report_schedule_idx ON ai_agent_requests (report_schedule_id, report_scheduled_for)
  WHERE report_schedule_id IS NOT NULL;
