import type { VersionCopySqlDialect } from "./version-copy-plan";

type StructureKind = "version" | "stage";
type ContentCheck = { label: string; predicate: string };

const stageContentGroups = [
  { label: "普通用例或 JAR 来源", tables: ["case_sources", "case_definitions"] },
  { label: "导入任务或导入历史", tables: ["case_import_jobs", "ddt_import_jobs"] },
  { label: "DDT 用例或回收站记录", tables: ["ddt_cases", "ddt_deleted_cases"] },
  {
    label: "DDT 字段模板或 SR 执行配置",
    tables: [
      "ddt_execution_configuration",
      "ddt_execution_class_range",
      "ddt_requirement_categories",
      "ddt_sr_execution_mappings",
      "ddt_case_templates",
    ],
  },
  // Opening the debug page creates a workspace containing only an access key.
  // Its foreign keys cascade when an empty scope is deleted; actual cases and import jobs must remain protected.
  { label: "个人调试用例", tables: ["ddt_debug_cases"] },
  { label: "DDT 变更申请", tables: ["ddt_change_requests"] },
] as const;

function jsonValue(dialect: VersionCopySqlDialect, column: string, key: string): string {
  return dialect === "sqlite"
    ? `json_extract(${column}, '$.${key}')`
    : `(${column}::jsonb ->> '${key}')`;
}

/** Business content only; the selected scope is aliased as v in the caller's query. */
export function structureContentChecks(
  dialect: VersionCopySqlDialect,
  kind: StructureKind,
): ContentCheck[] {
  const versionId = kind === "version" ? "v.id" : "v.project_version_id";
  const scope = `c.project_id=v.project_id AND c.project_version_id=${versionId}${kind === "stage" ? " AND c.test_stage_id=v.id" : ""}`;
  const checks: ContentCheck[] = stageContentGroups.map(({ label, tables }) => ({
    label,
    predicate: tables
      .map((table) => `EXISTS (SELECT 1 FROM ${table} c WHERE ${scope})`)
      .join(" OR "),
  }));
  if (kind === "version") {
    checks.push(
      {
        label: "执行资源配置",
        predicate:
          "EXISTS (SELECT 1 FROM project_version_runtime_assets c WHERE c.project_id=v.project_id AND c.project_version_id=v.id)",
      },
      {
        label: "Jenkins 依赖更新配置",
        predicate:
          "EXISTS (SELECT 1 FROM version_jenkins_dependencies c WHERE c.project_id=v.project_id AND c.version_id=v.id)",
      },
      {
        label: "SR 标签",
        predicate: ["ddt_sr_tags", "ddt_sr_tag_assignments"]
          .map(
            (table) =>
              `EXISTS (SELECT 1 FROM ${table} c WHERE c.project_id=v.project_id AND c.project_version_id=v.id)`,
          )
          .join(" OR "),
      },
    );
  }
  const policyKey = kind === "version" ? "projectVersionId" : "testStageId";
  const versionCondition =
    kind === "stage"
      ? ` AND ${jsonValue(dialect, "c.policy_json", "projectVersionId")}=v.project_version_id`
      : "";
  for (const [table, label] of [
    ["case_suites", "用例任务"],
    ["run_batches", "执行记录"],
  ] as const) {
    const stageMembership =
      kind === "stage" && table === "run_batches"
        ? dialect === "sqlite"
          ? " OR EXISTS (SELECT 1 FROM json_each(c.policy_json,'$.testStageIds') member WHERE member.value=v.id)"
          : " OR COALESCE(c.policy_json::jsonb->'testStageIds','[]'::jsonb) @> jsonb_build_array(v.id)"
        : "";
    checks.push({
      label,
      predicate: `EXISTS (SELECT 1 FROM ${table} c WHERE c.project_id=v.project_id${versionCondition} AND (${jsonValue(dialect, "c.policy_json", policyKey)}=v.id${stageMembership}))`,
    });
  }
  return checks;
}

export function structureDeletionBlockerSql(
  dialect: VersionCopySqlDialect,
  kind: StructureKind,
): string {
  const versionId = kind === "version" ? "v.id" : "v.project_version_id";
  const checks = structureContentChecks(dialect, kind);
  checks.unshift({
    label: "尚未完成的版本复制",
    predicate: `EXISTS (SELECT 1 FROM project_version_copies c WHERE (c.source_version_id=${versionId} OR c.target_version_id=${versionId}) AND c.status NOT IN ('completed','cancelled'))`,
  });
  if (kind === "version") {
    checks.push(
      {
        label: "其他版本的继承关系",
        predicate:
          "EXISTS (SELECT 1 FROM project_version_runtime_assets c WHERE c.inherited_from_project_version_id=v.id)",
      },
      {
        label: "执行资源维护人白名单",
        predicate:
          dialect === "sqlite"
            ? "json_extract(v.runtime_editors_json,'$.userIds[0]') IS NOT NULL"
            : "v.runtime_editors_json::jsonb->'userIds'->>0 IS NOT NULL",
      },
    );
  }
  return `CASE ${checks.map(({ label, predicate }) => `WHEN (${predicate}) THEN '${label}'`).join(" ")} ELSE NULL END`;
}
