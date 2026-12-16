import {
  DomainError,
  type DdtExecutionClass,
  type DdtSrExecutionMapping,
  type DdtRequirementCategory,
  type DdtScope,
} from "@autoforge/domain";

export function ddtConfigurationKindSql(scope: DdtScope): string {
  return scope.caseKind === "journey" ? "'journey'" : "'standard'";
}

export function ddtCaseKindFilter(scope: DdtScope, column = "case_kind"): string {
  return scope.caseKind ? ` AND ${column} = ${ddtConfigurationKindSql(scope)}` : "";
}

export function ddtImportKindFilter(scope: DdtScope, alias = ""): string {
  const column = `${alias}case_kind`;
  return ddtCaseKindFilter(scope, `COALESCE(${column}, 'standard')`);
}

export function ddtClassAvailableForKindSql(scope: DdtScope): string {
  return `NOT EXISTS (SELECT 1 FROM ddt_execution_class_range other
    JOIN case_definitions other_definition ON other_definition.id = other.execution_case_definition_id
    WHERE other.project_id = definition.project_id
      AND other.project_version_id = definition.project_version_id
      AND other.test_stage_id = definition.test_stage_id
      AND other_definition.class_name = definition.class_name
      AND other.case_kind <> ${ddtConfigurationKindSql(scope)})`;
}

export function ddtClassKindConflict(): DomainError {
  return new DomainError(
    "DDT_EXECUTION_CLASS_KIND_CONFLICT",
    "此测试类已加入另一种 DDT 用例的候选范围。",
  );
}

export function ddtCaseKindConflict(caseId: string): DomainError {
  return new DomainError(
    "DDT_CASE_KIND_CONFLICT",
    `CaseID“${caseId}”与当前操作的 DDT 用例类型不一致。`,
  );
}

export const ddtCaseSrMappingSql = `mapping.project_id = ddt_cases.project_id
    AND mapping.project_version_id = ddt_cases.project_version_id
    AND mapping.test_stage_id = ddt_cases.test_stage_id
    AND mapping.case_kind = ddt_cases.case_kind
    AND mapping.sr_num_normalized = ddt_cases.sr_num_normalized`;

export const ddtMappingCategorySql = `category.id = mapping.category_id
    AND category.project_id = mapping.project_id AND category.project_version_id = mapping.project_version_id AND category.test_stage_id = mapping.test_stage_id
    AND category.case_kind = mapping.case_kind`;

export const ddtMappedExecutionClassSql =
  "CASE WHEN mapping.category_id IS NOT NULL THEN category.execution_case_definition_id ELSE mapping.execution_case_definition_id END";

/** Resolve the SR at read/snapshot time so imports and SR edits inherit without fan-out writes. */
export const ddtExecutionClassIdSql = `(SELECT ${ddtMappedExecutionClassSql}
  FROM ddt_sr_execution_mappings mapping
  LEFT JOIN ddt_requirement_categories category ON ${ddtMappingCategorySql}
  WHERE ${ddtCaseSrMappingSql})`;

export const ddtRequirementCategoryIdSql = `(SELECT mapping.category_id FROM ddt_sr_execution_mappings mapping
  WHERE ${ddtCaseSrMappingSql})`;

/** Resolve matching SRs once so sparse categories do not require a lookup for every case. */
export function ddtCasesInCategoriesSql(
  scopeParameters: readonly [string, string, string],
  categoryPredicate: string,
): string {
  return `(ddt_cases.case_kind, ddt_cases.sr_num_normalized) IN (SELECT case_kind, sr_num_normalized FROM ddt_sr_execution_mappings
    WHERE project_id = ${scopeParameters[0]} AND project_version_id = ${scopeParameters[1]}
      AND test_stage_id = ${scopeParameters[2]}
      AND category_id ${categoryPredicate})`;
}

export type DdtExecutionClassRow = Omit<DdtExecutionClass, "enabled" | "archived"> & {
  enabled: number;
  archived: number;
};
export type DdtSrMappingRow = Omit<DdtExecutionClassRow, "caseDefinitionId"> & {
  caseDefinitionId: string | null;
  cursor: string;
  srNum: string;
  caseCount: number | string;
  revision: number;
  legacyConflict: number;
  categoryId: string | null;
  categoryName: string | null;
};
export function mapDdtExecutionClass(row: DdtExecutionClassRow): DdtExecutionClass {
  return {
    caseDefinitionId: row.caseDefinitionId,
    className: row.className,
    displayName: row.displayName,
    sourceId: row.sourceId,
    currentVersion: row.currentVersion,
    enabled: Boolean(row.enabled),
    archived: Boolean(row.archived),
  };
}
export function mapDdtSrMapping(row: DdtSrMappingRow): DdtSrExecutionMapping {
  return {
    srNum: row.srNum,
    caseCount: Number(row.caseCount),
    revision: row.revision,
    legacyConflict: Boolean(row.legacyConflict),
    ...(row.categoryId ? { category: { id: row.categoryId, name: row.categoryName! } } : {}),
    ...(row.caseDefinitionId
      ? {
          executionClass: mapDdtExecutionClass({ ...row, caseDefinitionId: row.caseDefinitionId }),
        }
      : {}),
  };
}
export function ddtMappingConflict() {
  return new DomainError(
    "DDT_EXECUTION_MAPPING_REVISION_CONFLICT",
    "SR 关联或测试类范围已被修改，请刷新后重试。",
  );
}

/** A suite may be read in several SQL windows. Freeze the first observed SR mapping for this read. */
export function freezeDdtSrExecutionClasses<
  Row extends {
    projectId: string;
    projectVersionId: string;
    testStageId: string;
    caseKind?: string;
    srNumNormalized: string;
    requirementCategoryId?: string | null;
    executionCaseDefinitionId: string | null;
  },
>(rows: Row[]): Row[] {
  const mappingIds = new Map<string, string | null>();
  const categoryClassIds = new Map<string, string | null>();
  return rows.map((row) => {
    const key = JSON.stringify([
      row.projectId,
      row.projectVersionId,
      row.testStageId,
      row.caseKind,
      row.srNumNormalized,
    ]);
    if (!mappingIds.has(key)) {
      const categoryKey = row.requirementCategoryId
        ? JSON.stringify([
            row.projectId,
            row.projectVersionId,
            row.testStageId,
            row.requirementCategoryId,
          ])
        : null;
      if (categoryKey && !categoryClassIds.has(categoryKey))
        categoryClassIds.set(categoryKey, row.executionCaseDefinitionId);
      mappingIds.set(
        key,
        categoryKey ? categoryClassIds.get(categoryKey)! : row.executionCaseDefinitionId,
      );
    }
    return { ...row, executionCaseDefinitionId: mappingIds.get(key)! };
  });
}

export type DdtRequirementCategoryRow = Omit<DdtExecutionClassRow, "caseDefinitionId"> & {
  id: string;
  name: string;
  revision: number;
  caseDefinitionId: string | null;
};
export function mapDdtRequirementCategory(row: DdtRequirementCategoryRow): DdtRequirementCategory {
  return {
    id: row.id,
    name: row.name,
    revision: row.revision,
    ...(row.caseDefinitionId
      ? { executionClass: mapDdtExecutionClass({ ...row, caseDefinitionId: row.caseDefinitionId }) }
      : {}),
  };
}
