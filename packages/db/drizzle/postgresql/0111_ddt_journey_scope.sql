ALTER TABLE ddt_import_jobs ADD COLUMN case_kind TEXT CHECK (case_kind IN ('standard', 'journey'));
ALTER TABLE execution_runs ADD COLUMN ddt_case_kind TEXT CHECK (ddt_case_kind IN ('standard', 'journey'));
ALTER TABLE ddt_execution_class_range
  ADD COLUMN case_kind TEXT NOT NULL DEFAULT 'standard' CHECK (case_kind IN ('standard', 'journey'));
ALTER TABLE ddt_case_templates
  ADD COLUMN case_kind TEXT NOT NULL DEFAULT 'standard' CHECK (case_kind IN ('standard', 'journey'));
ALTER TABLE ddt_requirement_categories
  ADD COLUMN case_kind TEXT NOT NULL DEFAULT 'standard' CHECK (case_kind IN ('standard', 'journey'));
ALTER TABLE ddt_sr_execution_mappings
  ADD COLUMN case_kind TEXT NOT NULL DEFAULT 'standard' CHECK (case_kind IN ('standard', 'journey'));

CREATE INDEX ddt_cases_kind_case_id_idx
  ON ddt_cases(project_id, project_version_id, test_stage_id, case_kind, case_id_normalized);
DROP INDEX ddt_case_templates_scope_sr_num_uq;
CREATE UNIQUE INDEX ddt_case_templates_scope_sr_num_uq
  ON ddt_case_templates(project_id, project_version_id, test_stage_id, case_kind, sr_num_normalized);

DO $$
DECLARE previous_scope_name text;
BEGIN
  SELECT conname INTO STRICT previous_scope_name
    FROM pg_constraint WHERE conrelid = 'ddt_requirement_categories'::regclass AND contype = 'u';
  EXECUTE format('ALTER TABLE ddt_requirement_categories DROP CONSTRAINT %I', previous_scope_name);
END $$;
CREATE UNIQUE INDEX ddt_requirement_categories_scope_name_idx
  ON ddt_requirement_categories(project_id, project_version_id, test_stage_id, case_kind, normalized_name);
ALTER TABLE ddt_sr_execution_mappings DROP CONSTRAINT ddt_sr_execution_mappings_pkey;
ALTER TABLE ddt_sr_execution_mappings
  ADD PRIMARY KEY (project_id, project_version_id, test_stage_id, case_kind, sr_num_normalized);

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
