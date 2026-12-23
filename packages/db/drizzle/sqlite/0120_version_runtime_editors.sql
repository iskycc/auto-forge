ALTER TABLE project_versions
  ADD COLUMN runtime_editors_json TEXT NOT NULL DEFAULT '{"schemaVersion":1,"userIds":[]}';

ALTER TABLE project_versions
  ADD COLUMN runtime_editors_revision INTEGER NOT NULL DEFAULT 0;
