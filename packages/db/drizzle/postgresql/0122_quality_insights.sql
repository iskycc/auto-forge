ALTER TABLE read_model_snapshots ADD COLUMN progress_json TEXT;

-- Each background scan has a project-scoped, ordered cursor. The partial
-- indexes omit rows that cannot participate in the corresponding statistic.
CREATE INDEX analytics_facts_insight_time_idx ON analytics_facts(project_id, completed_at, attempt_id);
CREATE INDEX analytics_facts_insight_duration_idx ON analytics_facts(project_id, duration_ms, attempt_id) WHERE duration_ms >= 0;
CREATE INDEX analytics_facts_insight_failure_idx ON analytics_facts(project_id, failure_signature, attempt_id) WHERE failure_signature IS NOT NULL;
CREATE INDEX analytics_facts_insight_case_idx ON analytics_facts(project_id, case_definition_id, attempt_id) WHERE outcome IN ('succeeded','failed');
