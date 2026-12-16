ALTER TABLE ddt_import_jobs ADD COLUMN case_kind TEXT CHECK (case_kind IN ('standard', 'journey'));
ALTER TABLE execution_runs ADD COLUMN ddt_case_kind TEXT CHECK (ddt_case_kind IN ('standard', 'journey'));
ALTER TABLE ddt_execution_class_range
  ADD COLUMN case_kind TEXT NOT NULL DEFAULT 'standard' CHECK (case_kind IN ('standard', 'journey'));
ALTER TABLE ddt_case_templates
  ADD COLUMN case_kind TEXT NOT NULL DEFAULT 'standard' CHECK (case_kind IN ('standard', 'journey'));

CREATE INDEX ddt_cases_kind_case_id_idx
  ON ddt_cases(project_id, project_version_id, test_stage_id, case_kind, case_id_normalized);
DROP INDEX ddt_case_templates_scope_sr_num_uq;
CREATE UNIQUE INDEX ddt_case_templates_scope_sr_num_uq
  ON ddt_case_templates(project_id, project_version_id, test_stage_id, case_kind, sr_num_normalized);

ALTER TABLE ddt_sr_execution_mappings RENAME TO ddt_sr_execution_mappings_previous;
ALTER TABLE ddt_requirement_categories RENAME TO ddt_requirement_categories_previous;

CREATE TABLE ddt_requirement_categories (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  project_version_id TEXT NOT NULL,
  test_stage_id TEXT NOT NULL,
  case_kind TEXT NOT NULL DEFAULT 'standard' CHECK (case_kind IN ('standard', 'journey')),
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  execution_case_definition_id TEXT REFERENCES case_definitions(id) ON DELETE SET NULL,
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (project_id, project_version_id, test_stage_id)
    REFERENCES ddt_execution_configuration(project_id, project_version_id, test_stage_id) ON DELETE CASCADE
);
INSERT INTO ddt_requirement_categories
  (id, project_id, project_version_id, test_stage_id, name, normalized_name, execution_case_definition_id, revision, updated_at)
SELECT id, project_id, project_version_id, test_stage_id, name, normalized_name, execution_case_definition_id, revision, updated_at
FROM ddt_requirement_categories_previous;

CREATE TABLE ddt_sr_execution_mappings (
  project_id TEXT NOT NULL,
  project_version_id TEXT NOT NULL,
  test_stage_id TEXT NOT NULL,
  case_kind TEXT NOT NULL DEFAULT 'standard' CHECK (case_kind IN ('standard', 'journey')),
  sr_num_normalized TEXT NOT NULL,
  sr_num TEXT NOT NULL,
  execution_case_definition_id TEXT REFERENCES case_definitions(id) ON DELETE SET NULL,
  legacy_conflict INTEGER NOT NULL DEFAULT 0 CHECK (legacy_conflict IN (0, 1)),
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  category_id TEXT REFERENCES ddt_requirement_categories(id),
  PRIMARY KEY (project_id, project_version_id, test_stage_id, case_kind, sr_num_normalized),
  FOREIGN KEY (project_id, project_version_id, test_stage_id)
    REFERENCES ddt_execution_configuration(project_id, project_version_id, test_stage_id) ON DELETE CASCADE
);
INSERT INTO ddt_sr_execution_mappings
  (project_id, project_version_id, test_stage_id, sr_num_normalized, sr_num, execution_case_definition_id, legacy_conflict, revision, updated_at, category_id)
SELECT project_id, project_version_id, test_stage_id, sr_num_normalized, sr_num, execution_case_definition_id, legacy_conflict, revision, updated_at, category_id
FROM ddt_sr_execution_mappings_previous;
DROP TABLE ddt_sr_execution_mappings_previous;
DROP TABLE ddt_requirement_categories_previous;

CREATE UNIQUE INDEX ddt_requirement_categories_scope_name_idx
  ON ddt_requirement_categories(project_id, project_version_id, test_stage_id, case_kind, normalized_name);
CREATE INDEX ddt_category_class_idx ON ddt_requirement_categories(execution_case_definition_id);
CREATE INDEX ddt_sr_category_idx ON ddt_sr_execution_mappings(category_id);
CREATE INDEX ddt_sr_execution_class_idx ON ddt_sr_execution_mappings(execution_case_definition_id);

-- Keep the existing configuration when its stage has only journey cases.
-- In mixed stages, shared mappings stay with standard DDT and journeys are assigned separately.
CREATE TEMPORARY TABLE ddt_exclusive_journey_stages AS
SELECT project_id, project_version_id, test_stage_id
FROM (
  SELECT project_id, project_version_id, test_stage_id, case_kind FROM ddt_cases
  UNION ALL
  SELECT project_id, project_version_id, test_stage_id, case_kind FROM ddt_deleted_cases
) AS cases
GROUP BY project_id, project_version_id, test_stage_id
HAVING MIN(case_kind) = 'journey' AND MAX(case_kind) = 'journey';
UPDATE ddt_execution_class_range SET case_kind = 'journey'
WHERE (project_id, project_version_id, test_stage_id) IN (
  SELECT project_id, project_version_id, test_stage_id FROM ddt_exclusive_journey_stages
);
UPDATE ddt_requirement_categories SET case_kind = 'journey'
WHERE (project_id, project_version_id, test_stage_id) IN (
  SELECT project_id, project_version_id, test_stage_id FROM ddt_exclusive_journey_stages
);
UPDATE ddt_sr_execution_mappings SET case_kind = 'journey'
WHERE (project_id, project_version_id, test_stage_id) IN (
  SELECT project_id, project_version_id, test_stage_id FROM ddt_exclusive_journey_stages
);
UPDATE ddt_case_templates SET case_kind = 'journey'
WHERE (project_id, project_version_id, test_stage_id) IN (
  SELECT project_id, project_version_id, test_stage_id FROM ddt_exclusive_journey_stages
);
DROP TABLE ddt_exclusive_journey_stages;
