import {
  ddtCaseSrMappingSql,
  ddtMappingCategorySql,
  ddtMappedExecutionClassSql,
} from "./ddt-execution-sql";

/** Resolve each SR/category/class only after selecting one bounded summary page. */
export function ddtCaseListPageSql(where: string, limit: string, dialect: "sqlite" | "postgres") {
  const fields = [
    ["id", "id"],
    ["project_id", "projectId"],
    ["project_version_id", "projectVersionId"],
    ["test_stage_id", "testStageId"],
    ["case_id", "caseId"],
    ["case_id_normalized", "caseIdNormalized"],
    ["sr_num", "srNum"],
    ["case_kind", "kind"],
    ["source_name", "sourceName"],
    ["revision", "revision"],
    ["updated_at", "updatedAt"],
  ];
  const executionFields = [
    ["id", "execution_case_definition_id", "executionCaseDefinitionId"],
    ["class_name", "execution_class_name", "executionClassName"],
    ["display_name", "execution_display_name", "executionDisplayName"],
    ["source_id", "execution_source_id", "executionSourceId"],
    ["current_version", "execution_current_version", "executionCurrentVersion"],
    ["enabled", "execution_enabled", "executionEnabled"],
    ["archived", "execution_archived", "executionArchived"],
  ];
  const columns = [
    ...fields.map(
      ([column, name]) => `ddt_cases.${column} AS ${dialect === "sqlite" ? name : column}`,
    ),
    ...executionFields.map(
      ([column, postgresName, sqliteName]) =>
        `execution_class.${column} AS ${dialect === "sqlite" ? sqliteName : postgresName}`,
    ),
  ].join(", ");
  return `WITH ddt_page AS MATERIALIZED (
    SELECT id, project_id, project_version_id, test_stage_id, case_id, case_id_normalized,
      sr_num, sr_num_normalized, case_kind, source_name, revision, updated_at
    FROM ddt_cases WHERE ${where} ORDER BY case_id_normalized LIMIT ${limit}
  ) SELECT ${columns} FROM ddt_page ddt_cases
    LEFT JOIN ddt_sr_execution_mappings mapping ON ${ddtCaseSrMappingSql}
    LEFT JOIN ddt_requirement_categories category ON ${ddtMappingCategorySql}
    LEFT JOIN case_definitions execution_class ON execution_class.id = ${ddtMappedExecutionClassSql}
    ORDER BY ddt_cases.case_id_normalized`;
}
