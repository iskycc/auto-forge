ALTER TABLE case_suites
  ADD COLUMN lock_editors_json TEXT NOT NULL DEFAULT '{"schemaVersion":1,"userIds":[]}';
