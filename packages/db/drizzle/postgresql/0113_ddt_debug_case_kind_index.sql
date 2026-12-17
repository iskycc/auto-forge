CREATE INDEX ddt_debug_cases_owner_kind_case_idx ON ddt_debug_cases (
  project_id, project_version_id, test_stage_id, owner_user_id,
  (CASE WHEN jsonb_typeof(data_json::jsonb -> '用户旅程') = 'object' THEN 'journey' ELSE 'standard' END),
  case_id_normalized
);
