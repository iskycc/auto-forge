CREATE TABLE analytics_fact_pending (
  attempt_id TEXT PRIMARY KEY,
  completed_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX analytics_fact_pending_completed_idx ON analytics_fact_pending(completed_at, attempt_id);

CREATE TABLE analytics_fact_backfill (
  schema_version INTEGER PRIMARY KEY,
  after_attempt_id TEXT,
  through_attempt_id TEXT,
  finished INTEGER NOT NULL DEFAULT 0
);

CREATE TRIGGER analytics_fact_inserted_completion
AFTER INSERT ON run_attempts
WHEN NEW.finished_at IS NOT NULL AND NEW.outcome IS NOT NULL
BEGIN
  INSERT INTO analytics_fact_pending(attempt_id, completed_at) VALUES (NEW.id, NEW.finished_at)
  ON CONFLICT(attempt_id) DO UPDATE SET completed_at=excluded.completed_at, revision=revision+1;
END;

CREATE TRIGGER analytics_fact_updated_completion
AFTER UPDATE OF finished_at, outcome ON run_attempts
WHEN NEW.finished_at IS NOT NULL AND NEW.outcome IS NOT NULL
  AND (OLD.finished_at IS NULL OR OLD.outcome IS NULL)
BEGIN
  INSERT INTO analytics_fact_pending(attempt_id, completed_at) VALUES (NEW.id, NEW.finished_at)
  ON CONFLICT(attempt_id) DO UPDATE SET completed_at=excluded.completed_at, revision=revision+1;
END;

CREATE TRIGGER analytics_fact_removed
AFTER DELETE ON analytics_facts
BEGIN
  INSERT INTO analytics_fact_pending(attempt_id, completed_at)
  SELECT id, finished_at FROM run_attempts
  WHERE id=OLD.attempt_id AND finished_at IS NOT NULL AND outcome IS NOT NULL
  ON CONFLICT(attempt_id) DO UPDATE SET completed_at=excluded.completed_at, revision=revision+1;
END;
