CREATE TABLE public_suite_execution_aliases (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  suffix TEXT NOT NULL CHECK (length(suffix) BETWEEN 1 AND 64),
  publisher_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  suite_id TEXT REFERENCES case_suites(id) ON DELETE SET NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  environment_revision INTEGER NOT NULL DEFAULT 0 CHECK (environment_revision >= 0),
  environment_state_json TEXT,
  PRIMARY KEY (project_id, suffix),
  UNIQUE (suite_id, publisher_id)
);
