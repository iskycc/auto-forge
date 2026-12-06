CREATE TABLE ai_skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  description TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('uploading', 'ready', 'deleting')),
  file_count INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  manifest_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  cleanup_at TEXT
);
CREATE UNIQUE INDEX ai_skills_active_name_idx ON ai_skills(name_key) WHERE status <> 'deleting';
CREATE INDEX ai_skills_cleanup_idx ON ai_skills(cleanup_at,id) WHERE cleanup_at IS NOT NULL;
