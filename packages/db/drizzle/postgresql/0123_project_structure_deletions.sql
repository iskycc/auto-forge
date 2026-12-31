CREATE TABLE project_structure_deletions (
  kind TEXT NOT NULL CHECK (kind IN ('version', 'stage')),
  scope_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  PRIMARY KEY (kind, scope_id)
);
