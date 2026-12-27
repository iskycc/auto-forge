import { ddtCaseListPageSql } from "./ddt-case-list-page";
import { runPostgresDrizzleTransaction } from "./postgres-transaction";
import { pgAuditEvents } from "./postgres-schema";
import {
  ddtScopeClearCounts,
  mapDdtScopeClearCounts,
  ddtClearCandidates,
  ddtClearDelete,
  ddtClearAudit,
  ddtClearInvalidate,
  emptyDdtScopeClearPage,
  type DdtScopeClearCountRow,
} from "./ddt-scope-clear";
import { readDdtImportedRow } from "@autoforge/application";
import { DDT_RECYCLE_PURGE_PAGE_SIZE } from "@autoforge/contracts";
import {
  ddtRecycleGroupPage,
  type DdtRecycleGroupRow,
  type DdtRecycleTotalsRow,
} from "./ddt-recycle-page";
import { runPostgresTransaction, retryPostgresWrite } from "./postgres-transaction";
import {
  ddtExecutionStatistics,
  ddtExecutionTimelineSql,
  ddtExecutionWindow,
  type DdtExecutionDayRow,
} from "./ddt-dashboard";
import {
  ddtCasesInCategoriesSql,
  ddtCaseKindFilter,
  ddtCaseKindConflict,
  ddtClassAvailableForKindSql,
  ddtClassKindConflict,
  ddtConfigurationKindSql,
  ddtImportKindFilter,
  ddtExecutionClassIdSql,
  mapDdtExecutionClass,
  mapDdtRequirementCategory,
  type DdtRequirementCategoryRow,
  mapDdtSrMapping,
  ddtMappingConflict,
  type DdtExecutionClassRow,
  type DdtSrMappingRow,
} from "./ddt-execution-sql";
import type {
  DdtCaseListQuery,
  DdtValueSearchCandidate,
  DdtDeletedCase,
  DdtImportFile,
  DdtImportJob,
  DdtRepository,
} from "@autoforge/application";
import {
  DomainError,
  ddtCaseCell,
  diffDdtCaseData,
  ddtKindOf,
  ddtJourneyFieldLocation,
  DDT_JOURNEY_FIELD,
  type DdtCase,
  type DdtCaseData,
  type DdtCaseHistory,
  type DdtCaseTemplate,
  type DdtExecutionClass,
  type DdtScope,
  type DdtTemplateFieldRule,
} from "@autoforge/domain";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";

import { batchesOf, RELATIONAL_ID_QUERY_BATCH_SIZE } from "./database-batches";
import {
  ddtImportJobSummaryColumns,
  mapDdtImportJobSummary,
  mapDdtImportFileSummary,
  type DdtImportJobSummaryRow,
  type DdtImportFileSummaryRow,
} from "./ddt-import-progress";
import type { PostgresDatabaseHandle } from "./postgres-database";

type PgValue = string | number | null | string[];
type PgExecutor = {
  query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
};

export class PostgresDdtRepository implements DdtRepository {
  constructor(private readonly handle: PostgresDatabaseHandle) {}

  async readScopeClearCounts(scope: DdtScope, clearedBefore: string) {
    await this.ready();
    const result = await this.handle.db.execute<DdtScopeClearCountRow>(
      ddtScopeClearCounts(scope, clearedBefore),
    );
    return mapDdtScopeClearCounts(result.rows[0]!);
  }

  async clearScopePage(input: Parameters<DdtRepository["clearScopePage"]>[0]) {
    await this.ready();
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      for (const phase of ["history", "cases", "recycle"] as const) {
        const rows = (
          await transaction.execute<{ id: string }>(ddtClearCandidates(input, phase, "postgres"))
        ).rows;
        if (!rows.length) continue;
        await transaction.execute(
          ddtClearDelete(
            phase,
            rows.map((row) => row.id),
          ),
        );
        await transaction.insert(pgAuditEvents).values(ddtClearAudit(input, phase, rows.length));
        await transaction.execute(ddtClearInvalidate(input));
        return {
          ...emptyDdtScopeClearPage,
          phase,
          deletedHistory: phase === "history" ? rows.length : 0,
          deletedCases: phase === "cases" ? rows.length : 0,
          deletedRecycled: phase === "recycle" ? rows.length : 0,
          hasMore: true,
        };
      }
      const counts = mapDdtScopeClearCounts(
        (
          await transaction.execute<DdtScopeClearCountRow>(
            ddtScopeClearCounts(input.scope, input.clearedBefore),
          )
        ).rows[0]!,
      );
      if (counts.activeCases || counts.recycledCases)
        throw new DomainError("PLATFORM_BUSY", "剩余 DDT 用例正在被其他操作使用，请稍后重试清空。");
      return { ...emptyDdtScopeClearPage, phase: "done" as const, hasMore: false };
    });
  }

  private async ready(): Promise<void> {
    await this.handle.ready;
  }

  async inheritCasesPage(input: Parameters<DdtRepository["inheritCasesPage"]>[0]) {
    await this.ready();
    return runPostgresTransaction(this.handle, async (client) => {
      for (const scope of [input.source, input.target]) {
        const valid = await client.query(
          `SELECT 1 FROM test_stages s
          JOIN project_versions v ON v.id = s.project_version_id
          WHERE s.project_id = $1 AND v.project_id = s.project_id
            AND v.id = $2 AND s.id = $3`,
          scopeValues(scope),
        );
        if (!valid.rowCount)
          throw new DomainError(
            "DDT_SCOPE_NOT_FOUND",
            "来源或目标版本、阶段已不存在，请重新选择。",
          );
      }
      // Lock only this bounded source window, so deletion/editing cannot change
      // the copied body between selection and insertion. Never lock the scope.
      const { rows } = await client.query<{ id: string; cursor: string }>(
        `WITH candidates AS MATERIALIZED (
        SELECT id, case_id_normalized, octet_length(data_json) AS bytes
        FROM ddt_cases WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3${ddtCaseKindFilter(input.source)}
          AND case_id_normalized > $4 ORDER BY case_id_normalized LIMIT $5
      ), bounded AS (
        SELECT id, row_number() OVER (ORDER BY case_id_normalized) AS ordinal,
          sum(bytes) OVER (ORDER BY case_id_normalized) AS total_bytes FROM candidates
      ) SELECT id, case_id_normalized AS cursor FROM ddt_cases
        WHERE id IN (SELECT id FROM bounded WHERE ordinal = 1 OR total_bytes <= 2097152)
        ORDER BY case_id_normalized FOR SHARE`,
        [...scopeValues(input.source), input.cursor ?? "", Math.min(input.targetIds.length, 64)],
      );
      let inheritedCount = 0;
      for (const [index, row] of rows.entries()) {
        const inserted = await client.query(
          `INSERT INTO ddt_cases
          (id, project_id, project_version_id, test_stage_id, case_id, case_id_normalized,
           sr_num, sr_num_normalized, case_kind, data_json, source_name, revision,
           created_by, updated_by, created_at, updated_at)
          SELECT $1, $2, $3, $4, case_id, case_id_normalized, sr_num, sr_num_normalized,
            case_kind, data_json, $5, 1, $6, $6, $7, $7 FROM ddt_cases WHERE id = $8
          ON CONFLICT(project_id, project_version_id, test_stage_id, case_id_normalized) DO NOTHING`,
          [
            input.targetIds[index]!,
            ...scopeValues(input.target),
            input.sourceName,
            input.actorId ?? null,
            input.inheritedAt,
            row.id,
          ],
        );
        inheritedCount += inserted.rowCount ?? 0;
      }
      const nextCursor = rows.at(-1)?.cursor;
      return {
        inheritedCount,
        skippedCount: rows.length - inheritedCount,
        ...(nextCursor ? { nextCursor } : {}),
      };
    });
  }

  async readValueSearchCandidates(
    scope: DdtScope,
    cursor = "",
  ): Promise<DdtValueSearchCandidate[]> {
    await this.ready();
    const result = await this.handle.pool.query<{
      id: string;
      caseId: string;
      srNum: string;
      revision: number;
      cursor: string;
      dataJson: string;
    }>(
      `
      WITH candidates AS MATERIALIZED (
        SELECT id, case_id_normalized, octet_length(data_json) AS bytes
        FROM ddt_cases WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3${ddtCaseKindFilter(scope)}
          AND case_id_normalized > $4 ORDER BY case_id_normalized LIMIT 256
      ), bounded AS (
        SELECT id, row_number() OVER (ORDER BY case_id_normalized) AS ordinal,
          sum(bytes) OVER (ORDER BY case_id_normalized) AS total_bytes FROM candidates
      )
      SELECT id, case_id AS "caseId", sr_num AS "srNum", revision, case_id_normalized AS cursor, data_json AS "dataJson"
      FROM ddt_cases WHERE id IN (SELECT id FROM bounded WHERE ordinal = 1 OR total_bytes <= 2097152)
      ORDER BY case_id_normalized
    `,
      [...scopeValues(scope), cursor],
    );
    return result.rows.map(({ dataJson, ...summary }) => ({
      ...summary,
      data: JSON.parse(dataJson) as DdtCaseData,
    }));
  }

  async listCases(query: DdtCaseListQuery) {
    await this.ready();
    if (query.caseIds?.length === 0 || query.categoryIds?.length === 0) return { items: [] };
    const builder = new PgWhereBuilder(query);
    if (query.caseIds)
      builder.add("case_id_normalized = ANY", query.caseIds.map(normalize), "($n::text[])");
    if (query.cursor) builder.add("case_id_normalized >", query.cursor);
    if (query.query)
      builder.add(
        "case_id_normalized LIKE",
        `${query.queryMatch === "prefix" ? "" : "%"}${escapeLike(normalize(query.query))}%`,
      );
    if (query.srNum) builder.add("sr_num_normalized =", normalize(query.srNum));
    if (query.sourceName) builder.add("source_name LIKE", `%${escapeLike(query.sourceName)}%`);
    if (query.categoryIds) builder.addCategories(query, query.categoryIds);
    for (const filter of query.filters) builder.addFilter(filter, query);
    const limit = builder.value(query.limit + 1);
    const result = await this.handle.pool.query<DdtCaseSummaryRow>(
      ddtCaseListPageSql(builder.sql, limit, "postgres"),
      builder.values,
    );
    const items = result.rows.slice(0, query.limit).map(mapCaseSummary);
    const next =
      result.rows.length > query.limit
        ? result.rows[query.limit - 1]?.case_id_normalized
        : undefined;
    return { items, ...(next ? { nextCursor: next } : {}) };
  }

  async getCaseSummary(scope: DdtScope, caseId: string) {
    await this.ready();
    const result = await this.handle.pool.query<DdtCaseSummaryRow>(
      `SELECT id, project_id, project_version_id, test_stage_id, case_id,
       case_id_normalized, sr_num, case_kind, source_name, revision, updated_at,
       ${executionClassColumns} FROM ddt_cases
       WHERE project_id=$1 AND project_version_id=$2 AND test_stage_id=$3${ddtCaseKindFilter(scope)}
       AND case_id_normalized=$4 LIMIT 1`,
      [...scopeValues(scope), normalize(caseId)],
    );
    return result.rows[0] ? mapCaseSummary(result.rows[0]) : null;
  }

  async getCase(scope: DdtScope, caseId: string): Promise<DdtCase | null> {
    await this.ready();
    return getCaseWith(this.handle.pool, scope, caseId);
  }

  async getCases(scope: DdtScope, caseIds: readonly string[]): Promise<DdtCase[]> {
    await this.ready();
    return getCasesWith(this.handle.pool, scope, caseIds);
  }

  async findCaseData(scope: DdtScope, caseIds: readonly string[]) {
    return new Map(
      (await this.getCases(scope, [...new Set(caseIds.map(normalize))])).map((item) => [
        normalize(item.caseId),
        item.data,
      ]),
    );
  }

  async listExecutionClasses(
    scope: DdtScope,
    query = "",
    limit = 50,
  ): Promise<DdtExecutionClass[]> {
    await this.ready();
    const normalizedQuery = query.trim().toLocaleLowerCase("en-US");
    const pattern = `%${escapeLike(normalizedQuery)}%`;
    const result = await this.handle.pool.query<ExecutionClassRow>(
      `SELECT definition.id AS case_definition_id, definition.class_name,
              definition.display_name, definition.source_id, definition.current_version,
              definition.enabled, definition.archived
       FROM case_definitions definition
       JOIN case_sources source ON source.id = definition.source_id
       WHERE definition.project_id = $1 AND definition.project_version_id = $2
         AND definition.test_stage_id = $3 AND source.project_id = definition.project_id
         AND source.status = 'ready' AND source.lifecycle_status = 'active' AND ${ddtClassAvailableForKindSql(scope)}
         AND ($4 = '' OR lower(definition.class_name) LIKE $5 ESCAPE '\\'
                      OR lower(definition.display_name) LIKE $5 ESCAPE '\\')
       ORDER BY definition.class_name, definition.id LIMIT $6`,
      [...scopeValues(scope), normalizedQuery, pattern, Math.min(Math.max(limit, 1), 100)],
    );
    return result.rows.map(mapExecutionClassRow);
  }

  async findExecutionClass(scope: DdtScope, className: string): Promise<DdtExecutionClass | null> {
    await this.ready();
    const result = await this.handle.pool.query<ExecutionClassRow>(
      `SELECT definition.id AS case_definition_id, definition.class_name,
              definition.display_name, definition.source_id, definition.current_version,
              definition.enabled, definition.archived
       FROM case_definitions definition
       JOIN case_sources source ON source.id = definition.source_id
       WHERE definition.project_id = $1 AND definition.project_version_id = $2
         AND definition.test_stage_id = $3 AND definition.class_name = $4
         AND source.project_id = definition.project_id AND source.status = 'ready'
         AND source.lifecycle_status = 'active' AND ${ddtClassAvailableForKindSql(scope)} LIMIT 1`,
      [...scopeValues(scope), className.trim()],
    );
    return result.rows[0] ? mapExecutionClassRow(result.rows[0]) : null;
  }

  async listExecutionClassRange(
    scope: DdtScope,
    query: { query: string; cursor?: string; limit: number },
  ) {
    await this.ready();
    const revision =
      (
        await this.handle.pool.query<{ revision: number }>(
          `SELECT revision
         FROM ddt_execution_configuration
         WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3`,
          [...scopeValues(scope)],
        )
      ).rows[0]?.revision ?? 0;
    const pattern = `%${escapeLike(query.query.toLocaleLowerCase("en-US"))}%`;
    const rows = (
      await this.handle.pool.query<DdtExecutionClassRow>(
        `SELECT definition.id AS "caseDefinitionId", definition.class_name AS "className",
 definition.display_name AS "displayName", definition.source_id AS "sourceId",
 definition.current_version AS "currentVersion", CASE WHEN definition.enabled THEN 1 ELSE 0 END AS enabled,
 CASE WHEN definition.archived THEN 1 ELSE 0 END AS archived
         FROM ddt_execution_class_range candidate
         JOIN case_definitions definition ON definition.id = candidate.execution_case_definition_id
         WHERE candidate.project_id = $1 AND candidate.project_version_id = $2 AND candidate.test_stage_id = $3 AND candidate.case_kind = ${ddtConfigurationKindSql(scope)} AND definition.class_name > $4 AND (lower(definition.class_name) LIKE $5 ESCAPE '\\' OR lower(definition.display_name) LIKE $6 ESCAPE '\\')
         ORDER BY definition.class_name, definition.id
         LIMIT $7`,
        [...scopeValues(scope), query.cursor ?? "", pattern, pattern, query.limit + 1],
      )
    ).rows;
    return {
      revision,
      items: rows.slice(0, query.limit).map(mapDdtExecutionClass),
      ...(rows.length > query.limit ? { nextCursor: rows[query.limit - 1]!.className } : {}),
    };
  }

  async listSrExecutionMappings(
    scope: DdtScope,
    query: { query: string; cursor?: string; limit: number; onlyUnlinked?: boolean },
  ) {
    await this.ready();
    const pattern = `${escapeLike(normalize(query.query))}%`;
    const rows = (
      await this.handle.pool.query<DdtSrMappingRow>(
        `WITH sr_names AS (
 SELECT sr_num_normalized
         FROM ddt_cases
         WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(scope)} AND sr_num_normalized > $4 AND sr_num_normalized LIKE $5 ESCAPE '\\'

         GROUP BY sr_num_normalized
 UNION
 SELECT sr_num_normalized
         FROM ddt_sr_execution_mappings
         WHERE project_id = $6 AND project_version_id = $7 AND test_stage_id = $8 AND case_kind = ${ddtConfigurationKindSql(scope)} AND sr_num_normalized > $9 AND sr_num_normalized LIKE $10 ESCAPE '\\'

         ORDER BY sr_num_normalized
 ), sr_window AS (
 SELECT names.sr_num_normalized AS cursor, mapping.sr_num AS "mappedSrNum",
 category.id AS "categoryId", category.name AS "categoryName", COALESCE(mapping.revision, 0) AS revision, COALESCE(mapping.legacy_conflict, 0) AS "legacyConflict", definition.id AS "caseDefinitionId", definition.class_name AS "className",
 definition.display_name AS "displayName", definition.source_id AS "sourceId",
 definition.current_version AS "currentVersion", CASE WHEN definition.enabled THEN 1 ELSE 0 END AS enabled,
 CASE WHEN definition.archived THEN 1 ELSE 0 END AS archived

         FROM sr_names names
         LEFT JOIN ddt_sr_execution_mappings mapping
 ON mapping.project_id = $18 AND mapping.project_version_id = $19 AND mapping.test_stage_id = $20 AND mapping.case_kind = ${ddtConfigurationKindSql(scope)} AND mapping.sr_num_normalized = names.sr_num_normalized

         LEFT JOIN ddt_requirement_categories category ON category.id = mapping.category_id AND category.case_kind = mapping.case_kind
         LEFT JOIN case_definitions definition ON definition.id = CASE WHEN mapping.category_id IS NOT NULL THEN category.execution_case_definition_id ELSE mapping.execution_case_definition_id END

         ${query.onlyUnlinked ? "WHERE definition.id IS NULL OR mapping.legacy_conflict = 1" : ""}
         ORDER BY names.sr_num_normalized LIMIT $11
 ) SELECT selected.*,
 COALESCE(selected."mappedSrNum", (SELECT sr_num
         FROM ddt_cases
         WHERE project_id = $12 AND project_version_id = $13 AND test_stage_id = $14 AND case_kind = ${ddtConfigurationKindSql(scope)} AND sr_num_normalized = selected.cursor
         LIMIT 1)) AS "srNum",
 (SELECT COUNT(*)
         FROM ddt_cases
         WHERE project_id = $15 AND project_version_id = $16 AND test_stage_id = $17 AND case_kind = ${ddtConfigurationKindSql(scope)} AND sr_num_normalized = selected.cursor) AS "caseCount"
 FROM sr_window selected ORDER BY selected.cursor`,
        [
          ...scopeValues(scope),
          query.cursor ?? "",
          pattern,
          ...scopeValues(scope),
          query.cursor ?? "",
          pattern,
          query.limit + 1,
          ...scopeValues(scope),
          ...scopeValues(scope),
          ...scopeValues(scope),
        ],
      )
    ).rows;
    return {
      items: rows.slice(0, query.limit).map(mapDdtSrMapping),
      ...(rows.length > query.limit ? { nextCursor: rows[query.limit - 1]!.cursor } : {}),
    };
  }

  async changeExecutionClassRange(
    input: Parameters<DdtRepository["changeExecutionClassRange"]>[0],
  ): Promise<void> {
    await this.ready();
    await transaction(this.handle, async (client) => {
      await client.query(
        `INSERT INTO ddt_execution_configuration (project_id, project_version_id, test_stage_id)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [...scopeValues(input.scope)],
      );
      const configuration = (
        await client.query<{ revision: number }>(
          `SELECT revision
         FROM ddt_execution_configuration
         WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 FOR UPDATE`,
          [...scopeValues(input.scope)],
        )
      ).rows[0];
      if (configuration?.revision !== input.expectedRevision) throw ddtMappingConflict();
      if (input.included) {
        const available = (
          await client.query<{ availableForKind: boolean }>(
            `SELECT ${ddtClassAvailableForKindSql(input.scope)} AS "availableForKind"
         FROM case_definitions definition
         JOIN case_sources source ON source.id = definition.source_id

         WHERE definition.project_id = $1 AND definition.project_version_id = $2 AND definition.test_stage_id = $3
 AND definition.id = $4 AND definition.enabled = TRUE AND definition.archived = FALSE
 AND source.project_id = definition.project_id AND source.status = 'ready' AND source.lifecycle_status = 'active' `,
            [...scopeValues(input.scope), input.executionCaseDefinitionId],
          )
        ).rows[0];
        if (!available)
          throw new DomainError(
            "DDT_EXECUTION_CLASS_UNAVAILABLE",
            "测试类已不可执行，请刷新候选列表。",
          );
        if (!available.availableForKind) throw ddtClassKindConflict();
        const inserted = await client.query(
          `INSERT INTO ddt_execution_class_range (project_id, project_version_id, test_stage_id, execution_case_definition_id, case_kind)
         VALUES ($1, $2, $3, $4, ${ddtConfigurationKindSql(input.scope)})
         ON CONFLICT (project_id, project_version_id, test_stage_id, execution_case_definition_id)
         DO UPDATE SET case_kind = excluded.case_kind WHERE ddt_execution_class_range.case_kind = excluded.case_kind`,
          [...scopeValues(input.scope), input.executionCaseDefinitionId],
        );
        if (!inserted.rowCount) throw ddtClassKindConflict();
      } else {
        const category = (
          await client.query<{ name: string }>(
            `SELECT name FROM ddt_requirement_categories WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(input.scope)} AND execution_case_definition_id = $4 LIMIT 1`,
            [...scopeValues(input.scope), input.executionCaseDefinitionId],
          )
        ).rows[0];
        if (category)
          throw new DomainError(
            "DDT_EXECUTION_CLASS_IN_USE",
            `需求分类 ${category.name} 仍使用此测试类，请先编辑或删除分类。`,
          );

        const assigned = (
          await client.query<{ sr_num: string }>(
            `SELECT sr_num
         FROM ddt_sr_execution_mappings
         WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(input.scope)} AND execution_case_definition_id = $4
         LIMIT 1`,
            [...scopeValues(input.scope), input.executionCaseDefinitionId],
          )
        ).rows[0];
        if (assigned)
          throw new DomainError(
            "DDT_EXECUTION_CLASS_IN_USE",
            `SR ${assigned.sr_num} 仍关联此测试类，请先解除或更换关联。`,
          );
        await client.query(
          `DELETE
         FROM ddt_execution_class_range
         WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(input.scope)} AND execution_case_definition_id = $4`,
          [...scopeValues(input.scope), input.executionCaseDefinitionId],
        );
      }
      await client.query(
        `UPDATE ddt_execution_configuration SET revision = revision + 1
         WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3`,
        [...scopeValues(input.scope)],
      );
    });
  }

  async setSrExecutionClass(
    input: Parameters<DdtRepository["setSrExecutionClass"]>[0],
  ): Promise<void> {
    await this.ready();
    await transaction(this.handle, async (client) => {
      await client.query(
        `INSERT INTO ddt_execution_configuration (project_id, project_version_id, test_stage_id)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [...scopeValues(input.scope)],
      );
      // Serialize range removal with assignment so no mapping can escape its candidate range.
      await client.query(
        `SELECT revision
         FROM ddt_execution_configuration
         WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 FOR UPDATE`,
        scopeValues(input.scope),
      );
      const current = (
        await client.query<{ revision: number }>(
          `SELECT revision
         FROM ddt_sr_execution_mappings
         WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(input.scope)} AND sr_num_normalized = $4`,
          [...scopeValues(input.scope), normalize(input.srNum)],
        )
      ).rows[0];
      if ((current?.revision ?? 0) !== input.expectedRevision) throw ddtMappingConflict();
      const existingCase = (
        await client.query<{ id: string }>(
          `SELECT id
         FROM ddt_cases
         WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(input.scope)} AND sr_num_normalized = $4
         LIMIT 1`,
          [...scopeValues(input.scope), normalize(input.srNum)],
        )
      ).rows[0];
      if (!current && !existingCase)
        throw new DomainError("DDT_SR_NOT_FOUND", "当前范围没有这个 SR，请刷新列表。");

      let executionCaseDefinitionId = input.executionCaseDefinitionId;
      if (input.categoryId) {
        const category = (
          await client.query<{ executionCaseDefinitionId: string | null }>(
            `SELECT execution_case_definition_id AS "executionCaseDefinitionId" FROM ddt_requirement_categories WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(input.scope)} AND id = $4`,
            [...scopeValues(input.scope), input.categoryId],
          )
        ).rows[0];
        if (!category)
          throw new DomainError(
            "DDT_CATEGORY_NOT_FOUND",
            "需求分类不存在或不属于当前范围，请刷新列表。",
          );
        if (!category.executionCaseDefinitionId)
          throw new DomainError(
            "DDT_EXECUTION_CLASS_UNAVAILABLE",
            "需求分类的执行类已被删除，请先配置分类。",
          );
        executionCaseDefinitionId = category.executionCaseDefinitionId;
      }
      if (executionCaseDefinitionId) {
        const candidate = (
          await client.query<{ execution_case_definition_id: string }>(
            `SELECT execution_case_definition_id
         FROM ddt_execution_class_range
         WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(input.scope)} AND execution_case_definition_id = $4`,
            [...scopeValues(input.scope), executionCaseDefinitionId],
          )
        ).rows[0];
        if (!candidate)
          throw new DomainError(
            "DDT_EXECUTION_CLASS_OUT_OF_RANGE",
            "此测试类未加入当前范围的候选列表，请先配置测试类范围。",
          );
        const available = (
          await client.query<{ id: string }>(
            `SELECT definition.id
         FROM case_definitions definition
         JOIN case_sources source ON source.id = definition.source_id

         WHERE definition.project_id = $1 AND definition.project_version_id = $2 AND definition.test_stage_id = $3
 AND definition.id = $4 AND definition.enabled = TRUE AND definition.archived = FALSE
 AND source.project_id = definition.project_id AND source.status = 'ready' AND source.lifecycle_status = 'active' `,
            [...scopeValues(input.scope), executionCaseDefinitionId],
          )
        ).rows[0];
        if (!available)
          throw new DomainError(
            "DDT_EXECUTION_CLASS_UNAVAILABLE",
            "测试类已不可执行，请刷新候选列表。",
          );
      }
      await client.query(
        `INSERT INTO ddt_sr_execution_mappings (project_id, project_version_id, test_stage_id, sr_num_normalized, sr_num, execution_case_definition_id, revision, legacy_conflict, updated_at, category_id, case_kind)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, ${ddtConfigurationKindSql(input.scope)})
         ON CONFLICT (project_id, project_version_id, test_stage_id, case_kind, sr_num_normalized)
         DO UPDATE SET sr_num = excluded.sr_num, execution_case_definition_id = excluded.execution_case_definition_id, category_id = excluded.category_id, revision = excluded.revision, legacy_conflict = 0, updated_at = excluded.updated_at`,
        [
          ...scopeValues(input.scope),
          normalize(input.srNum),
          input.srNum,
          input.categoryId ? null : executionCaseDefinitionId,
          input.expectedRevision + 1,
          input.updatedAt,
          input.categoryId ?? null,
        ],
      );
    });
  }

  async saveRequirementCategory(
    input: Parameters<DdtRepository["saveRequirementCategory"]>[0],
  ): Promise<void> {
    await this.ready();
    await transaction(this.handle, async (client) => {
      await client.query(
        `INSERT INTO ddt_execution_configuration (project_id,project_version_id,test_stage_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [...scopeValues(input.scope)],
      );
      await client.query(
        `SELECT revision FROM ddt_execution_configuration WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 FOR UPDATE`,
        [...scopeValues(input.scope)],
      );
      const current = (
        await client.query<{ revision: number }>(
          `SELECT revision FROM ddt_requirement_categories WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(input.scope)} AND id = $4`,
          [...scopeValues(input.scope), input.id],
        )
      ).rows[0];
      if ((current?.revision ?? 0) !== input.expectedRevision) throw ddtMappingConflict();
      const duplicate = (
        await client.query<{ id: string }>(
          `SELECT id FROM ddt_requirement_categories WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(input.scope)} AND normalized_name = $4 AND id <> $5`,
          [...scopeValues(input.scope), normalize(input.name), input.id],
        )
      ).rows[0];
      if (duplicate)
        throw new DomainError("DDT_CATEGORY_NAME_CONFLICT", "当前范围已存在同名需求分类。");
      const candidate = (
        await client.query<{ id: string }>(
          `SELECT definition.id FROM ddt_execution_class_range candidate
 JOIN case_definitions definition ON definition.id = candidate.execution_case_definition_id
 JOIN case_sources source ON source.id = definition.source_id
 WHERE candidate.project_id = $1 AND candidate.project_version_id = $2 AND candidate.test_stage_id = $3 AND candidate.case_kind = ${ddtConfigurationKindSql(input.scope)}
 AND definition.project_id = candidate.project_id AND definition.project_version_id = candidate.project_version_id AND definition.test_stage_id = candidate.test_stage_id
 AND candidate.execution_case_definition_id = $4 AND definition.enabled = TRUE AND definition.archived = FALSE AND source.project_id = definition.project_id AND source.status = 'ready' AND source.lifecycle_status = 'active'`,
          [...scopeValues(input.scope), input.executionCaseDefinitionId],
        )
      ).rows[0];
      if (!candidate)
        throw new DomainError(
          "DDT_EXECUTION_CLASS_OUT_OF_RANGE",
          "请选择当前范围内可执行的候选测试类。",
        );
      if (current) {
        await client.query(
          `UPDATE ddt_requirement_categories SET name = $1, normalized_name = $2, execution_case_definition_id = $3, revision = revision + 1, updated_at = $4 WHERE project_id = $5 AND project_version_id = $6 AND test_stage_id = $7 AND case_kind = ${ddtConfigurationKindSql(input.scope)} AND id = $8`,
          [
            input.name,
            normalize(input.name),
            input.executionCaseDefinitionId,
            input.updatedAt,
            ...scopeValues(input.scope),
            input.id,
          ],
        );
      } else {
        await client.query(
          `INSERT INTO ddt_requirement_categories (id,project_id,project_version_id,test_stage_id,name,normalized_name,execution_case_definition_id,revision,updated_at,case_kind) VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,${ddtConfigurationKindSql(input.scope)})`,
          [
            input.id,
            ...scopeValues(input.scope),
            input.name,
            normalize(input.name),
            input.executionCaseDefinitionId,
            input.updatedAt,
          ],
        );
      }
    });
  }

  async deleteRequirementCategory(
    input: Parameters<DdtRepository["deleteRequirementCategory"]>[0],
  ): Promise<void> {
    await this.ready();
    await transaction(this.handle, async (client) => {
      await client.query(
        `INSERT INTO ddt_execution_configuration (project_id,project_version_id,test_stage_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [...scopeValues(input.scope)],
      );
      await client.query(
        `SELECT revision FROM ddt_execution_configuration WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 FOR UPDATE`,
        [...scopeValues(input.scope)],
      );
      const current = (
        await client.query<{ revision: number }>(
          `SELECT revision FROM ddt_requirement_categories WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(input.scope)} AND id = $4`,
          [...scopeValues(input.scope), input.id],
        )
      ).rows[0];
      if (current?.revision !== input.expectedRevision) throw ddtMappingConflict();
      const assigned = (
        await client.query<{ sr_num: string }>(
          `SELECT sr_num FROM ddt_sr_execution_mappings WHERE category_id = $1 LIMIT 1`,
          [input.id],
        )
      ).rows[0];
      if (assigned)
        throw new DomainError(
          "DDT_CATEGORY_IN_USE",
          `SR ${assigned.sr_num} 仍使用此分类，请先更换或解除分类。`,
        );
      await client.query(
        `DELETE FROM ddt_requirement_categories WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(input.scope)} AND id = $4`,
        [...scopeValues(input.scope), input.id],
      );
    });
  }

  async listRequirementCategories(
    scope: DdtScope,
    query: {
      query: string;
      cursor?: string;
      limit: number;
      exactName?: string;
      categoryIds?: string[];
    },
  ) {
    await this.ready();
    const client = this.handle.pool;
    const pattern =
      query.exactName === undefined
        ? `%${escapeLike(normalize(query.query))}%`
        : normalize(query.exactName);
    const rows = (
      await client.query<DdtRequirementCategoryRow>(
        `SELECT category.id, category.name, category.revision,
 definition.id AS "caseDefinitionId", definition.class_name AS "className", definition.display_name AS "displayName", definition.source_id AS "sourceId", definition.current_version AS "currentVersion",
 CASE WHEN definition.enabled THEN 1 ELSE 0 END AS enabled, CASE WHEN definition.archived THEN 1 ELSE 0 END AS archived
 FROM ddt_requirement_categories category LEFT JOIN case_definitions definition ON definition.id = category.execution_case_definition_id
 WHERE category.project_id = $1 AND category.project_version_id = $2 AND category.test_stage_id = $3 AND category.case_kind = ${ddtConfigurationKindSql(scope)} AND category.id > $4 AND category.normalized_name ${query.exactName === undefined ? "LIKE $5 ESCAPE '\\'" : "= $5"}
 ${query.categoryIds ? "AND category.id = ANY($7::text[])" : ""}
 ORDER BY category.id LIMIT $6`,
        [
          ...scopeValues(scope),
          query.cursor ?? "",
          pattern,
          query.limit + 1,
          ...(query.categoryIds ? [query.categoryIds] : []),
        ],
      )
    ).rows;
    return {
      items: rows.slice(0, query.limit).map(mapDdtRequirementCategory),
      ...(rows.length > query.limit ? { nextCursor: rows[query.limit - 1]!.id } : {}),
    };
  }

  async listGroups(scope: DdtScope, query = "", limit = 100) {
    await this.ready();
    const builder = new PgWhereBuilder(scope);
    if (query.trim()) builder.add("sr_num_normalized LIKE", `${escapeLike(normalize(query))}%`);
    const result = await this.handle.pool.query<{ sr_num: string; count: string }>(
      `SELECT MIN(sr_num) AS sr_num, COUNT(*)::text AS count
       FROM ddt_cases WHERE ${builder.sql}
       GROUP BY sr_num_normalized ORDER BY COUNT(*) DESC, sr_num_normalized
       LIMIT ${builder.value(Math.min(Math.max(limit, 1), 500))}`,
      builder.values,
    );
    return result.rows.map((row) => ({ srNum: row.sr_num, count: Number(row.count) }));
  }

  async dashboard(scope: DdtScope, generatedAt = new Date().toISOString()) {
    await this.ready();
    const today = generatedAt;
    const since = `${ddtExecutionWindow(generatedAt)[0]}T00:00:00.000Z`;
    const [counts, sourceCount, groups, timeline, executionRows] = await Promise.all([
      this.handle.pool.query<DashboardCountRow>(
        `SELECT COUNT(*)::text AS case_count,
                COUNT(DISTINCT sr_num_normalized)::text AS group_count,
                COUNT(*) FILTER (WHERE case_kind = 'journey')::text AS journey_count,
                COUNT(*) FILTER (WHERE LEFT(created_at, 10) = LEFT($4, 10))::text AS imported_today,
                COUNT(*) FILTER (WHERE LEFT(updated_at, 10) = LEFT($4, 10)
                                  AND updated_at <> created_at)::text AS updated_today
         FROM ddt_cases WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3${ddtCaseKindFilter(scope)}`,
        [...scopeValues(scope), today],
      ),
      this.handle.pool.query<{ value: string }>(
        `SELECT COUNT(*)::text AS value FROM ddt_import_files f
         JOIN ddt_import_jobs j ON j.id = f.job_id
         WHERE j.project_id = $1 AND j.project_version_id = $2 AND j.test_stage_id = $3
           ${ddtImportKindFilter(scope, "j.")} AND f.status = 'succeeded'`,
        scopeValues(scope),
      ),
      this.listGroups(scope, "", 8),
      this.handle.pool.query<{ date: string; count: string }>(
        `SELECT LEFT(created_at, 10) AS date, COUNT(*)::text AS count
         FROM ddt_cases
         WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3${ddtCaseKindFilter(scope)}
           AND created_at >= $4
         GROUP BY LEFT(created_at, 10) ORDER BY date`,
        [...scopeValues(scope), since],
      ),
      this.handle.pool.query<DdtExecutionDayRow>(
        ddtExecutionTimelineSql((index) => `$${index}`, scope),
        [...scopeValues(scope), ...scopeValues(scope), scope.projectId, since, generatedAt],
      ),
    ]);
    const row = counts.rows[0] ?? emptyDashboardCounts;
    return {
      execution: ddtExecutionStatistics(generatedAt, executionRows.rows),
      caseCount: Number(row.case_count),
      groupCount: Number(row.group_count),
      sourceCount: Number(sourceCount.rows[0]?.value ?? 0),
      journeyCount: Number(row.journey_count),
      importedToday: Number(row.imported_today),
      updatedToday: Number(row.updated_today),
      groups,
      timeline: timeline.rows.map((item) => ({ date: item.date, count: Number(item.count) })),
    };
  }

  async readExportCasesPage(
    selection: DdtScope & {
      caseIds?: string[];
      srNum?: string;
      categoryIds?: string[];
      cursor?: string;
    },
  ) {
    if (selection.categoryIds?.length === 0) return { items: [] };
    await this.ready();
    const builder = new PgWhereBuilder(selection);
    if (selection.srNum) builder.add("sr_num_normalized =", normalize(selection.srNum));
    if (selection.caseIds?.length)
      builder.add("case_id_normalized = ANY", selection.caseIds.map(normalize), "($n::text[])");
    if (selection.categoryIds) builder.addCategories(selection, selection.categoryIds);
    builder.add("case_id_normalized >", selection.cursor ?? "");
    const result = await this.handle.pool.query<{ cursor: string; data_json: string }>(
      `WITH candidates AS MATERIALIZED (
        SELECT id, case_id_normalized, octet_length(data_json) AS bytes
        FROM ddt_cases WHERE ${builder.sql} ORDER BY case_id_normalized LIMIT 64
      ), bounded AS (
        SELECT id, row_number() OVER (ORDER BY case_id_normalized) AS ordinal,
          sum(bytes) OVER (ORDER BY case_id_normalized) AS total_bytes FROM candidates
      ) SELECT case_id_normalized AS cursor, data_json FROM ddt_cases
        WHERE id IN (SELECT id FROM bounded WHERE ordinal = 1 OR total_bytes <= 2097152)
        ORDER BY case_id_normalized`,
      builder.values,
    );
    return {
      items: result.rows.map((row) => parseCaseData(row.data_json)),
      ...(result.rows.length ? { nextCursor: result.rows.at(-1)!.cursor } : {}),
    };
  }

  async exportCases(
    selection: DdtScope & { caseIds?: string[]; srNum?: string; categoryIds?: string[] },
  ) {
    if (selection.categoryIds?.length === 0) return [];
    await this.ready();
    const builder = new PgWhereBuilder(selection);
    if (selection.srNum) builder.add("sr_num_normalized =", normalize(selection.srNum));
    if (selection.caseIds?.length)
      builder.add("case_id_normalized = ANY", selection.caseIds.map(normalize), "($n::text[])");
    if (selection.categoryIds) builder.addCategories(selection, selection.categoryIds);
    const result = await this.handle.pool.query<{ data_json: string }>(
      `SELECT data_json FROM ddt_cases WHERE ${builder.sql} ORDER BY case_id_normalized`,
      builder.values,
    );
    return result.rows.map((row) => parseCaseData(row.data_json));
  }

  async updateCases(records: Parameters<DdtRepository["updateCases"]>[0]): Promise<DdtCase[]> {
    if (records.length === 0) return [];
    await this.ready();
    await transaction(this.handle, async (client) => {
      // Acquire every existing row before editing, while preserving caller order and rename semantics.
      const scopedCases = new Map<string, { scope: DdtScope; caseIds: string[] }>();
      for (const record of records) {
        const key = JSON.stringify(scopeValues(record.scope));
        const group = scopedCases.get(key) ?? { scope: record.scope, caseIds: [] };
        group.caseIds.push(record.caseId);
        scopedCases.set(key, group);
      }
      for (const key of [...scopedCases.keys()].sort()) {
        const group = scopedCases.get(key)!;
        await lockCasesForWrite(client, group.scope, group.caseIds);
      }
      for (const record of records) {
        const currentResult = await client.query<{
          id: string;
          case_id: string;
          data_json: string;
          revision: number;
        }>(
          `SELECT id, case_id, data_json, revision FROM ddt_cases
           WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3${ddtCaseKindFilter(record.scope)}
             AND case_id_normalized = $4 FOR UPDATE`,
          [...scopeValues(record.scope), normalize(record.caseId)],
        );
        const current = currentResult.rows[0];
        if (!current) throw new DomainError("DDT_CASE_NOT_FOUND", "指定的 DDT 用例不存在。");
        if (
          (record.expectedId !== undefined && current.id !== record.expectedId) ||
          current.revision !== record.expectedRevision
        )
          revisionConflict();
        const before = parseCaseData(current.data_json);
        if (ddtKindOf(before) !== ddtKindOf(record.nextData))
          throw ddtCaseKindConflict(record.caseId);
        const nextCaseId = String(ddtCaseCell(record.nextData, "CaseID"));
        const nextSrNum = String(ddtCaseCell(record.nextData, "srNum"));
        const duplicate = await client.query(
          `SELECT 1 FROM ddt_cases
           WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3
             AND case_id_normalized = $4 AND id <> $5 LIMIT 1`,
          [...scopeValues(record.scope), normalize(nextCaseId), current.id],
        );
        if (duplicate.rowCount) {
          throw new DomainError(
            "DDT_CASE_ID_CONFLICT",
            `CaseID“${nextCaseId}”已存在，请使用其他标识。`,
          );
        }
        const updated = await client.query(
          `UPDATE ddt_cases SET case_id = $1, case_id_normalized = $2, sr_num = $3,
             sr_num_normalized = $4, case_kind = $5, data_json = $6, revision = revision + 1,
             updated_by = $7, updated_at = $8 WHERE id = $9 AND revision = $10`,
          [
            nextCaseId,
            normalize(nextCaseId),
            nextSrNum,
            normalize(nextSrNum),
            ddtKindOf(record.nextData),
            JSON.stringify(record.nextData),
            record.actorId ?? null,
            record.updatedAt,
            current.id,
            record.expectedRevision,
          ],
        );
        if (updated.rowCount !== 1) revisionConflict();
        await client.query(
          `INSERT INTO ddt_case_history
           (id, ddt_case_id, case_id, change_type, actor_id, source_name,
            before_json, after_json, changes_json, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            record.historyId,
            current.id,
            nextCaseId,
            record.historyType,
            record.actorId ?? null,
            record.sourceName,
            JSON.stringify(before),
            JSON.stringify(record.nextData),
            JSON.stringify(diffDdtCaseData(before, record.nextData)),
            record.updatedAt,
          ],
        );
      }
    });
    return this.getCases(
      records[0]!.scope,
      records.map((record) => String(ddtCaseCell(record.nextData, "CaseID"))),
    );
  }

  async trashCases(input: Parameters<DdtRepository["trashCases"]>[0]): Promise<number> {
    await this.ready();
    return transaction(this.handle, async (client) => {
      const cases = await getCasesWith(client, input.scope, input.caseIds, true);
      if (cases.length !== input.caseIds.length)
        throw new DomainError("DDT_CASE_NOT_FOUND", "删除选择中包含不存在的 DDT 用例。");
      await assertDdtCasesAreNotSuiteMembers(client, cases);
      for (const [index, item] of cases.entries()) {
        await client.query(
          `INSERT INTO ddt_deleted_cases
           (id, ddt_case_id, project_id, project_version_id, test_stage_id, case_id,
            case_id_normalized, sr_num, sr_num_normalized, case_kind, data_json,
            source_file_id, execution_case_definition_id, source_name, case_created_at,
            case_updated_at, deleted_by, deleted_at)
           SELECT $1, id, project_id, project_version_id, test_stage_id, case_id,
                  case_id_normalized, sr_num, sr_num_normalized, case_kind, data_json,
                  source_file_id, execution_case_definition_id, source_name, created_at,
                  updated_at, $2, $3
           FROM ddt_cases WHERE id = $4`,
          [input.recycleIds[index], input.actorId ?? null, input.deletedAt, item.id],
        );
        await client.query("DELETE FROM ddt_cases WHERE id = $1", [item.id]);
      }
      return cases.length;
    });
  }

  async listDeletedGroups(input: Parameters<DdtRepository["listDeletedGroups"]>[0]) {
    await this.ready();
    const values: PgValue[] = scopeValues(input);
    const cursor =
      input.cursor !== undefined
        ? `AND sr_num_normalized COLLATE "C" > $${values.push(input.cursor)}`
        : "";
    const [totals, groups] = await Promise.all([
      this.handle.pool.query<DdtRecycleTotalsRow>(
        `SELECT COUNT(*) AS total_cases, COUNT(DISTINCT sr_num_normalized) AS total_groups FROM ddt_deleted_cases WHERE project_id=$1 AND project_version_id=$2 AND test_stage_id=$3${ddtCaseKindFilter(input)}`,
        scopeValues(input),
      ),
      this.handle.pool.query<DdtRecycleGroupRow>(
        `SELECT MIN(sr_num COLLATE "C") AS sr_num, sr_num_normalized, COUNT(*) AS case_count FROM ddt_deleted_cases WHERE project_id=$1 AND project_version_id=$2 AND test_stage_id=$3${ddtCaseKindFilter(input)} ${cursor} GROUP BY sr_num_normalized ORDER BY sr_num_normalized COLLATE "C" LIMIT $${values.push(input.limit + 1)}`,
        values,
      ),
    ]);
    return ddtRecycleGroupPage(groups.rows, totals.rows[0]!, input.limit);
  }

  async listDeletedCases(input: Parameters<DdtRepository["listDeletedCases"]>[0]) {
    await this.ready();
    const builder = new PgWhereBuilder(input);
    if (input.srNum !== undefined) builder.add("sr_num_normalized =", normalize(input.srNum));
    if (input.query) {
      const pattern = `%${escapeLike(normalize(input.query))}%`;
      const value = builder.value(pattern);
      builder.raw(`(case_id_normalized LIKE ${value} OR sr_num_normalized LIKE ${value})`);
    }
    if (input.cursor) builder.add("id <", input.cursor);
    const result = await this.handle.pool.query<DeletedSummaryRow>(
      `SELECT id, ddt_case_id, project_id, project_version_id, test_stage_id,
              case_id, sr_num, source_name, deleted_at, deleted_by
       FROM ddt_deleted_cases WHERE ${builder.sql}
       ORDER BY id DESC LIMIT ${builder.value(input.limit + 1)}`,
      builder.values,
    );
    const items = result.rows.slice(0, input.limit).map(mapDeletedSummary);
    const next = result.rows.length > input.limit ? items.at(-1)?.id : undefined;
    return { items, ...(next ? { nextCursor: next } : {}) };
  }

  async restoreDeletedCase(input: Parameters<DdtRepository["restoreDeletedCase"]>[0]) {
    await this.ready();
    let caseId = "";
    await transaction(this.handle, async (client) => {
      const result = await client.query<DeletedCaseRow>(
        `SELECT * FROM ddt_deleted_cases WHERE id = $1 AND project_id = $2
         AND project_version_id = $3 AND test_stage_id = $4${ddtCaseKindFilter(input.scope)} FOR UPDATE`,
        [input.recycleId, ...scopeValues(input.scope)],
      );
      const row = result.rows[0];
      if (!row) throw new DomainError("DDT_RECYCLE_NOT_FOUND", "回收站记录不存在。");
      caseId = row.case_id;
      const duplicate = await client.query(
        `SELECT 1 FROM ddt_cases WHERE project_id = $1 AND project_version_id = $2
         AND test_stage_id = $3 AND case_id_normalized = $4 LIMIT 1`,
        [...scopeValues(input.scope), row.case_id_normalized],
      );
      if (duplicate.rowCount)
        throw new DomainError("DDT_CASE_ID_CONFLICT", `CaseID“${row.case_id}”已存在，无法恢复。`);
      await client.query(
        `INSERT INTO ddt_cases
         (id, project_id, project_version_id, test_stage_id, case_id, case_id_normalized,
          sr_num, sr_num_normalized, case_kind, data_json, source_file_id,
          execution_case_definition_id, source_name,
          revision, created_by, updated_by, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,1,$14,$14,$15,$16)`,
        [
          row.ddt_case_id,
          row.project_id,
          row.project_version_id,
          row.test_stage_id,
          row.case_id,
          row.case_id_normalized,
          row.sr_num,
          row.sr_num_normalized,
          row.case_kind,
          row.data_json,
          row.source_file_id,
          row.execution_case_definition_id,
          row.source_name,
          input.actorId ?? null,
          row.case_created_at,
          input.restoredAt,
        ],
      );
      await client.query("DELETE FROM ddt_deleted_cases WHERE id = $1", [input.recycleId]);
    });
    const restored = await this.getCase(input.scope, caseId);
    if (!restored) throw new Error("Restored DDT case was not found.");
    return restored;
  }

  async purgeDeletedCase(scope: DdtScope, recycleId: string): Promise<boolean> {
    await this.ready();
    const result = await retryPostgresWrite(() =>
      this.handle.pool.query(
        `DELETE FROM ddt_deleted_cases WHERE id = $1 AND project_id = $2
       AND project_version_id = $3 AND test_stage_id = $4${ddtCaseKindFilter(scope)}`,
        [recycleId, ...scopeValues(scope)],
      ),
    );
    return result.rowCount === 1;
  }

  async purgeDeletedCases(input: Parameters<DdtRepository["purgeDeletedCases"]>[0]) {
    await this.ready();
    return transaction(this.handle, async (client) => {
      const values = [...scopeValues(input), input.deletedBefore];
      const removed = await client.query(
        `WITH candidates AS (SELECT id FROM ddt_deleted_cases WHERE project_id=$1 AND project_version_id=$2 AND test_stage_id=$3${ddtCaseKindFilter(input)} AND deleted_at <= $4 ORDER BY deleted_at,id LIMIT $5 FOR UPDATE SKIP LOCKED) DELETE FROM ddt_deleted_cases AS deleted USING candidates WHERE deleted.id=candidates.id RETURNING deleted.id`,
        [...values, DDT_RECYCLE_PURGE_PAGE_SIZE],
      );
      const remaining = await client.query(
        `SELECT 1 FROM ddt_deleted_cases WHERE project_id=$1 AND project_version_id=$2 AND test_stage_id=$3${ddtCaseKindFilter(input)} AND deleted_at <= $4 LIMIT 1`,
        values,
      );
      return { deletedCount: removed.rowCount ?? 0, hasMore: remaining.rows.length > 0 };
    });
  }

  async listHistory(input: DdtScope & { caseId: string; cursor?: string; limit: number }) {
    const item = await this.getCase(input, input.caseId);
    if (!item) return { items: [] };
    const values: PgValue[] = [item.id];
    const cursor = input.cursor ? `AND id < $${values.push(input.cursor)}` : "";
    const result = await this.handle.pool.query<HistoryRow>(
      `SELECT id, ddt_case_id, case_id, change_type, actor_id, (SELECT username FROM users WHERE users.id = ddt_case_history.actor_id) AS actor_name, change_reason, source_name,
              before_json, after_json, changes_json, created_at
       FROM ddt_case_history WHERE ddt_case_id = $1 ${cursor}
       ORDER BY id DESC LIMIT $${values.push(input.limit + 1)}`,
      values,
    );
    const items = result.rows.slice(0, input.limit).map(mapHistory);
    const next = result.rows.length > input.limit ? items.at(-1)?.id : undefined;
    return { items, ...(next ? { nextCursor: next } : {}) };
  }

  async getHistory(scope: DdtScope, caseId: string, historyId: string) {
    const item = await this.getCase(scope, caseId);
    if (!item) return null;
    const result = await this.handle.pool.query<HistoryRow>(
      `SELECT id, ddt_case_id, case_id, change_type, actor_id, (SELECT username FROM users WHERE users.id = ddt_case_history.actor_id) AS actor_name, change_reason, source_name,
              before_json, after_json, changes_json, created_at
       FROM ddt_case_history WHERE id = $1 AND ddt_case_id = $2 LIMIT 1`,
      [historyId, item.id],
    );
    return result.rows[0] ? mapHistory(result.rows[0]) : null;
  }

  async listTemplates(scope: DdtScope): Promise<DdtCaseTemplate[]> {
    await this.ready();
    const result = await this.handle.pool.query<TemplateRow>(
      `${templateSelect()} WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(scope)}
       ORDER BY sr_num_normalized`,
      scopeValues(scope),
    );
    return result.rows.map(mapTemplate);
  }

  async getTemplateForSrNum(scope: DdtScope, srNum: string) {
    await this.ready();
    const result = await this.handle.pool.query<TemplateRow>(
      `${templateSelect()} WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3 AND case_kind = ${ddtConfigurationKindSql(scope)}
       AND sr_num_normalized = $4 LIMIT 1`,
      [...scopeValues(scope), normalize(srNum)],
    );
    return result.rows[0] ? mapTemplate(result.rows[0]) : null;
  }

  async writeTemplate(record: Parameters<DdtRepository["writeTemplate"]>[0]) {
    await this.ready();
    if (record.expectedRevision !== undefined) {
      const result = await retryPostgresWrite(() =>
        this.handle.pool.query(
          `UPDATE ddt_case_templates SET sr_num = $1, sr_num_normalized = $2, name = $3,
           description = $4, rules_json = $5, revision = revision + 1,
           updated_by = $6, updated_at = $7
         WHERE id = $8 AND project_id = $9 AND project_version_id = $10
           AND test_stage_id = $11 AND case_kind = ${ddtConfigurationKindSql(record)} AND revision = $12`,
          [
            record.srNum,
            normalize(record.srNum),
            record.name,
            record.description,
            JSON.stringify(record.rules),
            record.actorId ?? null,
            record.now,
            record.id,
            ...scopeValues(record),
            record.expectedRevision,
          ],
        ),
      );
      if (result.rowCount !== 1)
        throw new DomainError(
          "DDT_TEMPLATE_REVISION_CONFLICT",
          "字段模板已被他人修改，请刷新后重试。",
        );
    } else {
      await retryPostgresWrite(() =>
        this.handle.pool.query(
          `INSERT INTO ddt_case_templates
         (id, project_id, project_version_id, test_stage_id, sr_num, sr_num_normalized,
          name, description, rules_json, revision, created_by, updated_by, created_at, updated_at, case_kind)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10,$10,$11,$11, ${ddtConfigurationKindSql(record)})`,
          [
            record.id,
            ...scopeValues(record),
            record.srNum,
            normalize(record.srNum),
            record.name,
            record.description,
            JSON.stringify(record.rules),
            record.actorId ?? null,
            record.now,
          ],
        ),
      );
    }
    const item = (await this.listTemplates(record)).find((template) => template.id === record.id);
    if (!item) throw new Error("DDT template was not persisted.");
    return item;
  }

  async deleteTemplate(scope: DdtScope, templateId: string, expectedRevision: number) {
    await this.ready();
    const result = await retryPostgresWrite(() =>
      this.handle.pool.query(
        `DELETE FROM ddt_case_templates WHERE id = $1 AND project_id = $2
       AND project_version_id = $3 AND test_stage_id = $4 AND case_kind = ${ddtConfigurationKindSql(scope)} AND revision = $5`,
        [templateId, ...scopeValues(scope), expectedRevision],
      ),
    );
    return result.rowCount === 1;
  }

  async createImportPreview(input: Parameters<DdtRepository["createImportPreview"]>[0]) {
    await this.ready();
    await transaction(this.handle, async (client) => {
      const job = input.job;
      await client.query(
        `INSERT INTO ddt_import_jobs
         (id, project_id, project_version_id, test_stage_id, status, uploads_json,
          progress_percent, total_files, valid_files, total_rows, inserted_count,
          updated_count, unchanged_count, skipped_count, failed_files, requested_by,
          created_at, updated_at, debug_owner_id, case_kind)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
        [
          job.id,
          ...scopeValues(job),
          job.status,
          JSON.stringify(job.uploads),
          job.progressPercent,
          job.totalFiles,
          job.validFiles,
          job.totalRows,
          job.insertedCount,
          job.updatedCount,
          job.unchangedCount,
          job.skippedCount,
          job.failedFiles,
          job.requestedBy ?? null,
          job.createdAt,
          job.updatedAt,
          job.debugOwnerId ?? null,
          job.caseKind ?? null,
        ],
      );
      for (const file of input.files) {
        await client.query(
          `INSERT INTO ddt_import_files
           (id, job_id, upload_id, file_name, archive_entry_name, status, row_count,
            inserted_count, updated_count, unchanged_count, skipped_count, error_summary,
            created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,$11,$12,$13)`,
          [
            file.id,
            job.id,
            file.uploadId,
            file.fileName,
            file.archiveEntryName ?? null,
            file.errorSummary ? "excluded" : "valid",
            file.rowCount,
            file.insertedCount,
            file.updatedCount,
            file.unchangedCount,
            file.errorSummary ?? null,
            job.createdAt,
            job.updatedAt,
          ],
        );
      }
    });
    const job = await this.getImportJob(input.job.id);
    if (!job) throw new Error("DDT import preview was not persisted.");
    return job;
  }

  async replaceImportPreview(input: Parameters<DdtRepository["replaceImportPreview"]>[0]) {
    await this.ready();
    if (input.projectIds?.length === 0) {
      throw new DomainError("DDT_IMPORT_NOT_FOUND", "导入任务不存在。");
    }
    await transaction(this.handle, async (client) => {
      const values: PgValue[] = [
        JSON.stringify(input.uploads),
        input.totalFiles,
        input.validFiles,
        input.totalRows,
        input.failedFiles,
        input.updatedAt,
        input.jobId,
      ];
      const scope = input.projectIds
        ? `AND project_id = ANY($${values.push([...input.projectIds])}::text[])`
        : "";
      const updated = await client.query(
        `UPDATE ddt_import_jobs
         SET uploads_json = $1, progress_percent = 0, total_files = $2, valid_files = $3,
             total_rows = $4, inserted_count = 0, updated_count = 0, unchanged_count = 0,
             skipped_count = 0, failed_files = $5, error_code = NULL, error_summary = NULL,
             updated_at = $6
         WHERE id = $7 AND status = 'previewed' ${scope}`,
        values,
      );
      if (updated.rowCount !== 1) {
        throw new DomainError(
          "DDT_IMPORT_STATE_CONFLICT",
          "导入预检不存在或已启动，无法更新列名处理结果。",
        );
      }
      await client.query("DELETE FROM ddt_import_files WHERE job_id = $1", [input.jobId]);
      for (const file of input.files) {
        await client.query(
          `INSERT INTO ddt_import_files
           (id, job_id, upload_id, file_name, archive_entry_name, status, row_count,
            inserted_count, updated_count, unchanged_count, skipped_count, error_summary,
            created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,$11,$12,$12)`,
          [
            file.id,
            input.jobId,
            file.uploadId,
            file.fileName,
            file.archiveEntryName ?? null,
            file.errorSummary ? "excluded" : "valid",
            file.rowCount,
            file.insertedCount,
            file.updatedCount,
            file.unchangedCount,
            file.errorSummary ?? null,
            input.updatedAt,
          ],
        );
      }
    });
    const job = await this.getImportJob(input.jobId, input.projectIds);
    if (!job) throw new Error("DDT import preview replacement was not persisted.");
    return job;
  }

  async confirmImport(input: Parameters<DdtRepository["confirmImport"]>[0]) {
    await this.ready();
    if (input.projectIds?.length === 0)
      throw new DomainError("DDT_IMPORT_NOT_FOUND", "导入任务不存在。");
    await transaction(this.handle, async (client) => {
      const values: PgValue[] = [
        input.conflictStrategy,
        input.updatedAt,
        input.jobId,
        input.overwriteReason ?? null,
        input.actorId ?? null,
      ];
      const scope = input.projectIds
        ? `AND project_id = ANY($${values.push([...input.projectIds])}::text[])`
        : "";
      const updated = await client.query(
        `UPDATE ddt_import_jobs SET status = 'queued', conflict_strategy = $1, updated_at = $2, overwrite_reason = $4, requested_by = COALESCE($5, requested_by)
         WHERE id = $3 AND status = 'previewed' AND valid_files > 0 ${scope}`,
        values,
      );
      if (updated.rowCount !== 1)
        throw new DomainError(
          "DDT_IMPORT_STATE_CONFLICT",
          "导入预检不存在、没有有效表格或已启动。",
        );
      await client.query(
        `INSERT INTO transactional_outbox
         (message_id, run_id, attempt, schema_version, subject, payload_json,
          deduplication_key, created_at, available_at)
         VALUES ($1,$2,$3,$4,'autoforge.jobs.v1.ready',$5::jsonb,$6,$7,$7)`,
        [
          input.dispatchJob.messageId,
          input.dispatchJob.runId,
          input.dispatchJob.attempt,
          input.dispatchJob.schemaVersion,
          JSON.stringify(input.dispatchJob),
          input.dispatchJob.deduplicationKey,
          input.dispatchJob.createdAt,
        ],
      );
    });
    const job = await this.getImportJob(input.jobId, input.projectIds);
    if (!job) throw new Error("Confirmed DDT import job was not found.");
    return job;
  }

  async getImportJob(jobId: string, projectIds?: readonly string[]) {
    await this.ready();
    if (projectIds?.length === 0) return null;
    const values: PgValue[] = [jobId];
    const scope = projectIds
      ? `AND project_id = ANY($${values.push([...projectIds])}::text[])`
      : "";
    const result = await this.handle.pool.query<ImportJobRow>(
      `SELECT * FROM ddt_import_jobs WHERE id = $1 ${scope} LIMIT 1`,
      values,
    );
    return result.rows[0] ? this.mapImportJob(result.rows[0]) : null;
  }

  async listImportJobs(input: DdtScope & { cursor?: string; limit: number }) {
    await this.ready();
    const values: PgValue[] = [...scopeValues(input)];
    const cursor = input.cursor ? `AND id < $${values.push(input.cursor)}` : "";
    const result = await this.handle.pool.query<ImportJobRow>(
      `SELECT * FROM ddt_import_jobs WHERE debug_owner_id IS NULL AND project_id = $1 AND project_version_id = $2
       AND test_stage_id = $3${ddtImportKindFilter(input)} ${cursor} ORDER BY id DESC LIMIT $${values.push(input.limit + 1)}`,
      values,
    );
    const items = await Promise.all(
      result.rows.slice(0, input.limit).map((row) => this.mapImportJob(row)),
    );
    const next = result.rows.length > input.limit ? items.at(-1)?.id : undefined;
    return { items, ...(next ? { nextCursor: next } : {}) };
  }

  async listImportJobSummaries(input: Parameters<DdtRepository["listImportJobSummaries"]>[0]) {
    await this.ready();
    const values: PgValue[] = [...scopeValues(input)];
    const cursor = input.cursor ? `AND id < $${values.push(input.cursor)}` : "";
    const result = await this.handle.pool.query<DdtImportJobSummaryRow>(
      `SELECT ${ddtImportJobSummaryColumns} FROM ddt_import_jobs
       WHERE debug_owner_id IS NULL AND project_id = $1 AND project_version_id = $2 AND test_stage_id = $3${ddtImportKindFilter(input)}
       ${cursor} ORDER BY id DESC LIMIT $${values.push(input.limit + 1)}`,
      values,
    );
    const items = result.rows.slice(0, input.limit).map(mapDdtImportJobSummary);
    const nextCursor = result.rows.length > input.limit ? items.at(-1)?.id : undefined;
    return { items, ...(nextCursor ? { nextCursor } : {}) };
  }

  async getImportJobSummary(input: Parameters<DdtRepository["getImportJobSummary"]>[0]) {
    await this.ready();
    const result = await this.handle.pool.query<DdtImportJobSummaryRow>(
      `SELECT ${ddtImportJobSummaryColumns} FROM ddt_import_jobs
       WHERE id = $1 AND debug_owner_id IS NULL
         AND project_id = $2 AND project_version_id = $3 AND test_stage_id = $4${ddtImportKindFilter(input)}`,
      [input.jobId, ...scopeValues(input)],
    );
    return result.rows[0] ? mapDdtImportJobSummary(result.rows[0]) : null;
  }

  async listImportFiles(input: Parameters<DdtRepository["listImportFiles"]>[0]) {
    await this.ready();
    const values: PgValue[] = [input.jobId, ...scopeValues(input)];
    const cursor = input.cursor
      ? `AND (f.created_at, f.id) > ($${values.push(input.cursor.createdAt)}, $${values.push(input.cursor.id)})`
      : "";
    const result = await this.handle.pool.query<DdtImportFileSummaryRow>(
      `SELECT f.* FROM ddt_import_files f WHERE f.job_id = $1
       AND EXISTS (SELECT 1 FROM ddt_import_jobs j WHERE j.id = f.job_id AND j.debug_owner_id IS NULL
         AND j.project_id = $2 AND j.project_version_id = $3 AND j.test_stage_id = $4${ddtImportKindFilter(input, "j.")})
       ${cursor} ORDER BY f.created_at, f.id LIMIT $${values.push(input.limit)}`,
      values,
    );
    return result.rows.map(mapDdtImportFileSummary);
  }

  async claimImportJob(jobId: string, startedAt: string) {
    await this.ready();
    const result = await retryPostgresWrite(() =>
      this.handle.pool.query(
        `UPDATE ddt_import_jobs SET status = 'running', progress_percent = 1,
       started_at = COALESCE(started_at, $1), updated_at = $1
       WHERE id = $2 AND status IN ('queued', 'running')`,
        [startedAt, jobId],
      ),
    );
    return result.rowCount === 1 ? this.getImportJob(jobId) : null;
  }

  async requestImportCancellation(
    jobId: string,
    updatedAt: string,
    projectIds?: readonly string[],
  ) {
    await this.ready();
    if (projectIds?.length === 0) throw new DomainError("DDT_IMPORT_NOT_FOUND", "导入任务不存在。");
    const values: PgValue[] = [updatedAt, jobId];
    const scope = projectIds
      ? `AND project_id = ANY($${values.push([...projectIds])}::text[])`
      : "";
    const result = await retryPostgresWrite(() =>
      this.handle.pool.query(
        `UPDATE ddt_import_jobs
       SET status = CASE WHEN status IN ('previewed','queued') THEN 'cancelled'
                         ELSE 'cancel_requested' END,
           progress_percent = CASE WHEN status IN ('previewed','queued') THEN 100 ELSE progress_percent END,
           finished_at = CASE WHEN status IN ('previewed','queued') THEN $1 ELSE finished_at END,
           updated_at = $1
       WHERE id = $2 AND status IN ('previewed','queued','running') ${scope}`,
        values,
      ),
    );
    if (result.rowCount !== 1)
      throw new DomainError("DDT_IMPORT_STATE_CONFLICT", "导入任务无法取消。");
    const job = await this.getImportJob(jobId, projectIds);
    if (!job) throw new Error("Cancelled DDT import job was not found.");
    return job;
  }

  async updateImportJob(input: Parameters<DdtRepository["updateImportJob"]>[0]) {
    const current = await this.getImportJob(input.jobId);
    if (!current) throw new Error(`DDT import job ${input.jobId} does not exist.`);
    await retryPostgresWrite(() =>
      this.handle.pool.query(
        `UPDATE ddt_import_jobs SET status = $1, progress_percent = $2, inserted_count = $3,
       updated_count = $4, unchanged_count = $5, skipped_count = $6, failed_files = $7,
       error_code = $8, error_summary = $9, updated_at = $10, finished_at = $11 WHERE id = $12`,
        [
          input.status,
          input.progressPercent,
          input.insertedCount ?? current.insertedCount,
          input.updatedCount ?? current.updatedCount,
          input.unchangedCount ?? current.unchangedCount,
          input.skippedCount ?? current.skippedCount,
          input.failedFiles ?? current.failedFiles,
          input.errorCode ?? current.errorCode ?? null,
          input.errorSummary ?? current.errorSummary ?? null,
          input.updatedAt,
          input.finishedAt ?? current.finishedAt ?? null,
          input.jobId,
        ],
      ),
    );
    const job = await this.getImportJob(input.jobId);
    if (!job) throw new Error("Updated DDT import job was not found.");
    return job;
  }

  async updateImportFile(input: Parameters<DdtRepository["updateImportFile"]>[0]) {
    await this.ready();
    await retryPostgresWrite(() =>
      this.handle.pool.query(
        `UPDATE ddt_import_files SET status = $1,
       inserted_count = COALESCE($2, inserted_count), updated_count = COALESCE($3, updated_count),
       unchanged_count = COALESCE($4, unchanged_count), skipped_count = COALESCE($5, skipped_count),
       error_summary = $6, updated_at = $7 WHERE id = $8`,
        [
          input.status,
          input.result?.insertedCount ?? null,
          input.result?.updatedCount ?? null,
          input.result?.unchangedCount ?? null,
          input.result?.skippedCount ?? null,
          input.errorSummary ?? null,
          input.updatedAt,
          input.fileId,
        ],
      ),
    );
  }

  async importFile(input: Parameters<DdtRepository["importFile"]>[0]) {
    await this.ready();
    return transaction(this.handle, async (client) => {
      const result = {
        insertedCount: 0,
        updatedCount: 0,
        unchangedCount: 0,
        skippedCount: 0,
        caseIds: [] as Array<{
          caseId: string;
          outcome: "inserted" | "updated" | "unchanged" | "skipped";
        }>,
      };
      // Acquire keys in stable order, including rows that do not exist yet. Distinct CaseIDs
      // can import concurrently; the unique key arbitrates competing inserts of the same case.
      const orderedRows = input.rows
        .map((row, index) => ({
          row,
          index,
          normalizedCaseId: normalize(row.caseId),
        }))
        .sort((left, right) =>
          left.normalizedCaseId < right.normalizedCaseId
            ? -1
            : left.normalizedCaseId > right.normalizedCaseId
              ? 1
              : left.index - right.index,
        );
      for (const { row, index, normalizedCaseId } of orderedRows) {
        const caseData = readDdtImportedRow(row);
        const kind = ddtKindOf(caseData);
        if (input.scope.caseKind && kind !== input.scope.caseKind)
          throw ddtCaseKindConflict(row.caseId);
        const inserted = await client.query(
          `INSERT INTO ddt_cases
             (id, project_id, project_version_id, test_stage_id, case_id, case_id_normalized,
              sr_num, sr_num_normalized, case_kind, data_json, source_file_id, source_name,
              revision, created_by, updated_by, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1,$13,$13,$14,$14)
             ON CONFLICT (project_id, project_version_id, test_stage_id, case_id_normalized)
             DO NOTHING RETURNING id`,
          [
            row.id,
            ...scopeValues(input.scope),
            row.caseId,
            normalizedCaseId,
            row.srNum,
            normalize(row.srNum),
            kind,
            JSON.stringify(caseData),
            input.fileId,
            input.sourceName,
            input.actorId ?? null,
            input.importedAt,
          ],
        );
        let outcome: "inserted" | "updated" | "unchanged" | "skipped";
        if (inserted.rowCount === 1) {
          result.insertedCount += 1;
          outcome = "inserted";
        } else {
          const existingResult = await client.query<{ id: string; data_json: string }>(
            `SELECT id, data_json FROM ddt_cases WHERE project_id = $1 AND project_version_id = $2
             AND test_stage_id = $3 AND case_id_normalized = $4 FOR UPDATE`,
            [...scopeValues(input.scope), normalizedCaseId],
          );
          const existing = existingResult.rows[0];
          if (!existing)
            throw new DomainError(
              "DDT_CASE_REVISION_CONFLICT",
              "用例在导入期间被删除，请重新预览后导入。",
            );
          const before = parseCaseData(existing.data_json);
          if (ddtKindOf(before) !== kind) throw ddtCaseKindConflict(row.caseId);
          if (JSON.stringify(before) === JSON.stringify(caseData)) {
            result.unchangedCount += 1;
            outcome = "unchanged";
          } else if (input.conflictStrategy === "skip") {
            result.skippedCount += 1;
            outcome = "skipped";
          } else if (input.conflictStrategy === "error") {
            throw new DomainError("DDT_IMPORT_CONFLICT", `CaseID“${row.caseId}”已存在。`);
          } else {
            await client.query(
              `UPDATE ddt_cases SET case_id = $1, sr_num = $2, sr_num_normalized = $3,
               case_kind = $4, data_json = $5, source_file_id = $6, source_name = $7,
               revision = revision + 1, updated_by = $8, updated_at = $9 WHERE id = $10`,
              [
                row.caseId,
                row.srNum,
                normalize(row.srNum),
                kind,
                JSON.stringify(caseData),
                input.fileId,
                input.sourceName,
                input.actorId ?? null,
                input.importedAt,
                existing.id,
              ],
            );
            await client.query(
              `INSERT INTO ddt_case_history
               (id, ddt_case_id, case_id, change_type, actor_id, source_name,
                before_json, after_json, changes_json, created_at, change_reason)
               VALUES ($1,$2,$3,'import_overwrite',$4,$5,$6,$7,$8,$9,$10)`,
              [
                input.historyIds[index],
                existing.id,
                row.caseId,
                input.actorId ?? null,
                input.sourceName,
                JSON.stringify(before),
                JSON.stringify(caseData),
                JSON.stringify(diffDdtCaseData(before, caseData)),
                input.importedAt,
                input.overwriteReason ?? null,
              ],
            );
            result.updatedCount += 1;
            outcome = "updated";
          }
        }
        // Duplicate input keys retain their original overwrite order and response positions.
        result.caseIds[index] = { caseId: row.caseId, outcome };
        await client.query(
          `INSERT INTO ddt_import_case_ids(job_id, case_id, case_id_normalized, outcome, created_at)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT(job_id, case_id_normalized) DO UPDATE
           SET case_id = EXCLUDED.case_id, outcome = EXCLUDED.outcome`,
          [input.jobId, row.caseId, normalizedCaseId, outcome, input.importedAt],
        );
      }
      await client.query(
        `UPDATE ddt_import_files SET status = 'succeeded', inserted_count = $1,
         updated_count = $2, unchanged_count = $3, skipped_count = $4,
         error_summary = NULL, updated_at = $5 WHERE id = $6 AND job_id = $7`,
        [
          result.insertedCount,
          result.updatedCount,
          result.unchangedCount,
          result.skippedCount,
          input.importedAt,
          input.fileId,
          input.jobId,
        ],
      );
      return result;
    });
  }

  async listImportCaseIds(jobId: string, projectIds?: readonly string[]) {
    const job = await this.getImportJob(jobId, projectIds);
    if (!job) throw new DomainError("DDT_IMPORT_NOT_FOUND", "导入任务不存在。");
    const result = await this.handle.pool.query<{
      case_id: string;
      outcome: "inserted" | "updated" | "unchanged" | "skipped";
    }>(
      `SELECT case_id, outcome FROM ddt_import_case_ids WHERE job_id = $1 ORDER BY case_id_normalized`,
      [jobId],
    );
    return result.rows.map((row) => ({ caseId: row.case_id, outcome: row.outcome }));
  }

  private async mapImportJob(row: ImportJobRow): Promise<DdtImportJob> {
    const result = await this.handle.pool.query<ImportFileRow>(
      `SELECT id, job_id, upload_id, file_name, archive_entry_name, status, row_count,
              inserted_count, updated_count, unchanged_count, skipped_count, error_summary,
              created_at, updated_at
       FROM ddt_import_files WHERE job_id = $1 ORDER BY created_at, id`,
      [row.id],
    );
    return {
      id: row.id,
      projectId: row.project_id,
      projectVersionId: row.project_version_id,
      testStageId: row.test_stage_id,
      ...(row.case_kind ? { caseKind: row.case_kind } : {}),
      status: row.status,
      ...(row.conflict_strategy ? { conflictStrategy: row.conflict_strategy } : {}),
      ...(row.overwrite_reason ? { overwriteReason: row.overwrite_reason } : {}),
      uploads: parseUploads(row.uploads_json),
      files: result.rows.map(mapImportFile),
      progressPercent: row.progress_percent,
      totalFiles: row.total_files,
      validFiles: row.valid_files,
      totalRows: row.total_rows,
      insertedCount: row.inserted_count,
      updatedCount: row.updated_count,
      unchangedCount: row.unchanged_count,
      skippedCount: row.skipped_count,
      failedFiles: row.failed_files,
      ...(row.error_code ? { errorCode: row.error_code } : {}),
      ...(row.error_summary ? { errorSummary: row.error_summary } : {}),
      ...(row.requested_by ? { requestedBy: row.requested_by } : {}),
      ...(row.debug_owner_id ? { debugOwnerId: row.debug_owner_id } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.started_at ? { startedAt: row.started_at } : {}),
      ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
    };
  }
}

type DdtCaseRow = {
  id: string;
  project_id: string;
  project_version_id: string;
  test_stage_id: string;
  case_id: string;
  sr_num: string;
  case_kind: "standard" | "journey";
  data_json: string;
  source_name: string;
  revision: number;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
  execution_case_definition_id: string | null;
  execution_class_name: string | null;
  execution_display_name: string | null;
  execution_source_id: string | null;
  execution_current_version: number | null;
  execution_enabled: boolean | null;
  execution_archived: boolean | null;
};

type DdtCaseSummaryRow = Omit<DdtCaseRow, "data_json" | "created_at" | "updated_by"> & {
  case_id_normalized: string;
};

type HistoryRow = {
  id: string;
  ddt_case_id: string;
  case_id: string;
  change_type: DdtCaseHistory["changeType"];
  actor_id: string | null;
  actor_name?: string | null;
  change_reason?: string | null;
  source_name: string;
  before_json: string;
  after_json: string;
  changes_json: string;
  created_at: string;
};

type TemplateRow = {
  id: string;
  project_id: string;
  project_version_id: string;
  test_stage_id: string;
  sr_num: string;
  name: string;
  description: string;
  rules_json: string;
  revision: number;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
};

type ImportFileRow = {
  id: string;
  job_id: string;
  upload_id: string;
  file_name: string;
  archive_entry_name: string | null;
  status: DdtImportFile["status"];
  row_count: number;
  inserted_count: number;
  updated_count: number;
  unchanged_count: number;
  skipped_count: number;
  error_summary: string | null;
  created_at: string;
  updated_at: string;
};

type ImportJobRow = {
  case_kind: DdtScope["caseKind"] | null;
  debug_owner_id: string | null;
  id: string;
  project_id: string;
  project_version_id: string;
  test_stage_id: string;
  status: DdtImportJob["status"];
  conflict_strategy: DdtImportJob["conflictStrategy"] | null;
  overwrite_reason: string | null;
  uploads_json: string;
  progress_percent: number;
  total_files: number;
  valid_files: number;
  total_rows: number;
  inserted_count: number;
  updated_count: number;
  unchanged_count: number;
  skipped_count: number;
  failed_files: number;
  error_code: string | null;
  error_summary: string | null;
  requested_by: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
};

type DeletedSummaryRow = {
  id: string;
  ddt_case_id: string;
  project_id: string;
  project_version_id: string;
  test_stage_id: string;
  case_id: string;
  sr_num: string;
  source_name: string;
  deleted_at: string;
  deleted_by: string | null;
};

type DeletedCaseRow = {
  ddt_case_id: string;
  project_id: string;
  project_version_id: string;
  test_stage_id: string;
  case_id: string;
  case_id_normalized: string;
  sr_num: string;
  sr_num_normalized: string;
  case_kind: "standard" | "journey";
  data_json: string;
  source_file_id: string | null;
  execution_case_definition_id: string | null;
  source_name: string;
  case_created_at: string;
  case_updated_at: string;
};

type DashboardCountRow = {
  case_count: string;
  group_count: string;
  journey_count: string;
  imported_today: string;
  updated_today: string;
};

const emptyDashboardCounts: DashboardCountRow = {
  case_count: "0",
  group_count: "0",
  journey_count: "0",
  imported_today: "0",
  updated_today: "0",
};

const executionClassColumns = `${ddtExecutionClassIdSql} AS execution_case_definition_id,
  (SELECT class_name FROM case_definitions WHERE id = ${ddtExecutionClassIdSql}) AS execution_class_name,
  (SELECT display_name FROM case_definitions WHERE id = ${ddtExecutionClassIdSql}) AS execution_display_name,
  (SELECT source_id FROM case_definitions WHERE id = ${ddtExecutionClassIdSql}) AS execution_source_id,
  (SELECT current_version FROM case_definitions WHERE id = ${ddtExecutionClassIdSql}) AS execution_current_version,
  (SELECT enabled FROM case_definitions WHERE id = ${ddtExecutionClassIdSql}) AS execution_enabled,
  (SELECT archived FROM case_definitions WHERE id = ${ddtExecutionClassIdSql}) AS execution_archived`;

const caseSelect = `SELECT id, project_id, project_version_id, test_stage_id, case_id,
  sr_num, case_kind, data_json, source_name, revision, created_at, updated_at, updated_by,
  ${executionClassColumns}
  FROM ddt_cases`;

async function getCaseWith(executor: PgExecutor, scope: DdtScope, caseId: string) {
  const result = await executor.query<DdtCaseRow>(
    `${caseSelect} WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3${ddtCaseKindFilter(scope)}
     AND case_id_normalized = $4 LIMIT 1`,
    [...scopeValues(scope), normalize(caseId)],
  );
  return result.rows[0] ? mapCase(result.rows[0]) : null;
}

async function lockCasesForWrite(
  client: PoolClient,
  scope: DdtScope,
  caseIds: readonly string[],
): Promise<void> {
  for (const ids of batchesOf(
    [...new Set(caseIds.map(normalize))].sort(),
    RELATIONAL_ID_QUERY_BATCH_SIZE,
  )) {
    await client.query(
      `SELECT id FROM ddt_cases WHERE project_id=$1 AND project_version_id=$2 AND test_stage_id=$3
       AND case_id_normalized=ANY($4::text[]) ORDER BY case_id_normalized FOR UPDATE`,
      [...scopeValues(scope), ids],
    );
  }
}

async function getCasesWith(
  executor: PgExecutor,
  scope: DdtScope,
  caseIds: readonly string[],
  lock = false,
): Promise<DdtCase[]> {
  if (caseIds.length === 0) return [];
  const byId = new Map<string, DdtCase>();
  for (const ids of batchesOf(
    [...new Set(caseIds.map(normalize))].sort(),
    RELATIONAL_ID_QUERY_BATCH_SIZE,
  )) {
    const result = await executor.query<DdtCaseRow>(
      `${caseSelect} WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3${ddtCaseKindFilter(scope)}
       AND case_id_normalized = ANY($4::text[]) ORDER BY case_id_normalized ${lock ? "FOR UPDATE" : ""}`,
      [...scopeValues(scope), ids],
    );
    result.rows.map(mapCase).forEach((item) => byId.set(normalize(item.caseId), item));
  }
  return caseIds.flatMap((caseId) => {
    const item = byId.get(normalize(caseId));
    return item ? [item] : [];
  });
}

function mapCase(row: DdtCaseRow): DdtCase {
  return {
    id: row.id,
    projectId: row.project_id,
    projectVersionId: row.project_version_id,
    testStageId: row.test_stage_id,
    caseId: row.case_id,
    srNum: row.sr_num,
    kind: row.case_kind,
    data: parseCaseData(row.data_json),
    sourceName: row.source_name,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.updated_by ? { updatedBy: row.updated_by } : {}),
    ...mapExecutionClass(row),
  };
}

function mapCaseSummary(row: DdtCaseSummaryRow) {
  return {
    id: row.id,
    projectId: row.project_id,
    projectVersionId: row.project_version_id,
    testStageId: row.test_stage_id,
    caseId: row.case_id,
    srNum: row.sr_num,
    kind: row.case_kind,
    sourceName: row.source_name,
    revision: row.revision,
    updatedAt: row.updated_at,
    ...mapExecutionClass(row),
  };
}

type ExecutionClassRow = {
  case_definition_id: string;
  class_name: string;
  display_name: string;
  source_id: string;
  current_version: number;
  enabled: boolean;
  archived: boolean;
};

function mapExecutionClassRow(row: ExecutionClassRow): DdtExecutionClass {
  return {
    caseDefinitionId: row.case_definition_id,
    className: row.class_name,
    displayName: row.display_name,
    sourceId: row.source_id,
    currentVersion: row.current_version,
    enabled: row.enabled,
    archived: row.archived,
  };
}

function mapExecutionClass(
  row: Pick<
    DdtCaseRow,
    | "execution_case_definition_id"
    | "execution_class_name"
    | "execution_display_name"
    | "execution_source_id"
    | "execution_current_version"
    | "execution_enabled"
    | "execution_archived"
  >,
): Pick<DdtCase, "executionClass"> {
  if (
    !row.execution_case_definition_id ||
    !row.execution_class_name ||
    !row.execution_display_name ||
    !row.execution_source_id ||
    row.execution_current_version === null ||
    row.execution_enabled === null ||
    row.execution_archived === null
  ) {
    return {};
  }
  return {
    executionClass: {
      caseDefinitionId: row.execution_case_definition_id,
      className: row.execution_class_name,
      displayName: row.execution_display_name,
      sourceId: row.execution_source_id,
      currentVersion: row.execution_current_version,
      enabled: row.execution_enabled,
      archived: row.execution_archived,
    },
  };
}

async function assertDdtCasesAreNotSuiteMembers(
  client: PgExecutor,
  cases: readonly DdtCase[],
): Promise<void> {
  const caseById = new Map(cases.map((item) => [item.id, item]));
  for (const ids of batchesOf([...caseById.keys()], RELATIONAL_ID_QUERY_BATCH_SIZE)) {
    const result = await client.query<{ ddt_case_id: string }>(
      `SELECT ddt_case_id FROM case_suite_ddt_items
       WHERE ddt_case_id = ANY($1::text[]) LIMIT 1`,
      [ids],
    );
    const member = result.rows[0];
    if (member) {
      const ddtCase = caseById.get(member.ddt_case_id);
      throw new DomainError(
        "DDT_CASE_IN_USE",
        `DDT 用例“${ddtCase?.caseId ?? member.ddt_case_id}”仍在用例任务中，请先从任务移除。`,
      );
    }
  }
}

function mapHistory(row: HistoryRow): DdtCaseHistory {
  return {
    id: row.id,
    ddtCaseId: row.ddt_case_id,
    caseId: row.case_id,
    changeType: row.change_type,
    ...(row.actor_id ? { actorId: row.actor_id } : {}),
    ...(row.actor_name ? { actorName: row.actor_name } : {}),
    ...(row.change_reason ? { changeReason: row.change_reason } : {}),
    sourceName: row.source_name,
    before: parseCaseData(row.before_json),
    after: parseCaseData(row.after_json),
    changes: JSON.parse(row.changes_json) as DdtCaseHistory["changes"],
    createdAt: row.created_at,
  };
}

function mapTemplate(row: TemplateRow): DdtCaseTemplate {
  return {
    id: row.id,
    projectId: row.project_id,
    projectVersionId: row.project_version_id,
    testStageId: row.test_stage_id,
    srNum: row.sr_num,
    name: row.name,
    description: row.description,
    rules: JSON.parse(row.rules_json) as DdtTemplateFieldRule[],
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.created_by ? { createdBy: row.created_by } : {}),
    ...(row.updated_by ? { updatedBy: row.updated_by } : {}),
  };
}

function mapImportFile(row: ImportFileRow): DdtImportFile {
  return {
    id: row.id,
    jobId: row.job_id,
    uploadId: row.upload_id,
    fileName: row.file_name,
    ...(row.archive_entry_name ? { archiveEntryName: row.archive_entry_name } : {}),
    status: row.status,
    rowCount: row.row_count,
    insertedCount: row.inserted_count,
    updatedCount: row.updated_count,
    unchangedCount: row.unchanged_count,
    skippedCount: row.skipped_count,
    ...(row.error_summary ? { errorSummary: row.error_summary } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapDeletedSummary(row: DeletedSummaryRow): DdtDeletedCase {
  return {
    id: row.id,
    ddtCaseId: row.ddt_case_id,
    projectId: row.project_id,
    projectVersionId: row.project_version_id,
    testStageId: row.test_stage_id,
    caseId: row.case_id,
    srNum: row.sr_num,
    sourceName: row.source_name,
    deletedAt: row.deleted_at,
    ...(row.deleted_by ? { deletedBy: row.deleted_by } : {}),
  };
}

function templateSelect(): string {
  return `SELECT id, project_id, project_version_id, test_stage_id, sr_num, name,
    description, rules_json, revision, created_by, updated_by, created_at, updated_at
    FROM ddt_case_templates`;
}

function parseCaseData(json: string): DdtCaseData {
  return JSON.parse(json) as DdtCaseData;
}

function parseUploads(json: string): DdtImportJob["uploads"] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? (parsed as DdtImportJob["uploads"]) : [];
}

function scopeValues(scope: DdtScope): [string, string, string] {
  return [scope.projectId, scope.projectVersionId, scope.testStageId];
}

function normalize(value: string): string {
  return value.trim().toLocaleLowerCase("en-US");
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function revisionConflict(): never {
  throw new DomainError("DDT_CASE_REVISION_CONFLICT", "DDT 用例已被他人修改，请刷新后重试。");
}

async function transaction<Result>(
  handle: PostgresDatabaseHandle,
  operation: (client: PoolClient) => Promise<Result>,
): Promise<Result> {
  return runPostgresTransaction(handle, operation);
}

class PgWhereBuilder {
  readonly clauses: string[] = [];
  readonly values: PgValue[] = [];

  constructor(scope: DdtScope) {
    this.add("project_id =", scope.projectId);
    this.add("project_version_id =", scope.projectVersionId);
    this.add("test_stage_id =", scope.testStageId);
    if (scope.caseKind) this.add("case_kind =", scope.caseKind);
  }

  get sql(): string {
    return this.clauses.join(" AND ");
  }

  value(value: PgValue): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }

  add(expression: string, value: PgValue, wrapper = "$n"): void {
    this.clauses.push(`${expression} ${wrapper.replace("$n", this.value(value))}`);
  }

  raw(expression: string): void {
    this.clauses.push(expression);
  }

  addCategories(scope: DdtScope, categoryIds: string[]): void {
    this.raw(
      ddtCasesInCategoriesSql(
        [
          this.value(scope.projectId),
          this.value(scope.projectVersionId),
          this.value(scope.testStageId),
        ],
        `= ANY(${this.value(categoryIds)}::text[])`,
      ),
    );
  }

  addFilter(filter: DdtCaseListQuery["filters"][number], scope: DdtScope): void {
    const location = scope.caseKind === "journey" && ddtJourneyFieldLocation(filter.field);
    const expression =
      filter.field === "CaseID"
        ? "case_id"
        : filter.field === "srNum"
          ? "sr_num"
          : location
            ? `data_json::jsonb #>> ${this.value([DDT_JOURNEY_FIELD, location.step, location.field])}::text[]`
            : `data_json::jsonb ->> ${this.value(filter.field)}`;
    if (filter.operator === "exists") {
      this.raw(`${expression} IS NOT NULL`);
      return;
    }
    const value = filter.value === null || filter.value === undefined ? "" : String(filter.value);
    const operators = { eq: "=", ne: "!=", gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;
    if (filter.operator in operators) {
      this.raw(
        `${expression} ${operators[filter.operator as keyof typeof operators]} ${this.value(value)}`,
      );
      return;
    }
    this.raw(
      `${expression} LIKE ${this.value(filter.operator === "prefix" ? `${escapeLike(value)}%` : `%${escapeLike(value)}%`)}`,
    );
  }
}
