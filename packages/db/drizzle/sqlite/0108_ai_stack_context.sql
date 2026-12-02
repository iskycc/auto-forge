CREATE TABLE ai_analysis_stack_candidates (
  job_id TEXT NOT NULL REFERENCES ai_analysis_jobs(id) ON DELETE CASCADE,
  signature TEXT NOT NULL,
  member_count INTEGER NOT NULL,
  group_signature TEXT,
  group_member_count INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  reason TEXT,
  PRIMARY KEY (job_id, signature)
);
CREATE INDEX ai_stack_candidates_pending_idx ON ai_analysis_stack_candidates(job_id, signature)
  WHERE group_signature IS NULL;

CREATE TABLE ai_analysis_stack_features (
  job_id TEXT NOT NULL,
  feature TEXT NOT NULL,
  signature TEXT NOT NULL,
  PRIMARY KEY (job_id, feature, signature),
  FOREIGN KEY (job_id, signature) REFERENCES ai_analysis_stack_candidates(job_id, signature) ON DELETE CASCADE
);

ALTER TABLE ai_analysis_items ADD COLUMN candidate_group_id TEXT REFERENCES ai_analysis_groups(id) ON DELETE SET NULL;
CREATE INDEX ai_items_candidate_group_idx ON ai_analysis_items(job_id, candidate_group_id, id)
  WHERE candidate_group_id IS NOT NULL;
