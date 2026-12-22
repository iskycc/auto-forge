ALTER TABLE ai_agent_settings ADD COLUMN webhook_mappings_json TEXT NOT NULL DEFAULT '{"schemaVersion":1,"mappings":[]}';
ALTER TABLE ai_agent_requests ADD COLUMN webhook_mappings_json TEXT NOT NULL DEFAULT '{"schemaVersion":1,"mappings":[]}';
