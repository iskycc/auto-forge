import { DomainError } from "@autoforge/domain";
import { sql } from "drizzle-orm";
import type { SqliteDatabaseHandle } from "./database";
import type { PostgresDatabaseHandle } from "./postgres-database";

export function assertStructureRevision(revision: number, expectedRevision: number): void {
  if (revision !== expectedRevision)
    throw new DomainError(
      "PROJECT_STRUCTURE_REVISION_CONFLICT",
      "版本或阶段已被其他人修改，请刷新后重试。",
    );
}

export function assertEmptyStructure(kind: "version" | "stage", blocker: string | null): void {
  if (blocker)
    throw new DomainError(
      kind === "version" ? "PROJECT_VERSION_NOT_EMPTY" : "TEST_STAGE_NOT_EMPTY",
      `${kind === "version" ? "项目版本" : "测试阶段"}仍包含${blocker}，仅允许删除空记录。`,
    );
}

function deletedVersion(): DomainError {
  return new DomainError("PROJECT_VERSION_NOT_FOUND", "指定的项目版本已删除，请刷新后重新选择。");
}

function deletedStage(): DomainError {
  return new DomainError("TEST_STAGE_NOT_FOUND", "指定的测试阶段已删除，请刷新后重新选择。");
}

/** JSON-scoped task and batch writes have no version foreign key. Protect their
 * validated scope inside the same write transaction so an empty-version deletion
 * cannot leave a late submission attached to a removed version. Legacy records
 * without a version row continue to use their original semantics. */
export async function protectPostgresVersionForWrite(
  transaction: Pick<PostgresDatabaseHandle["db"], "execute">,
  projectVersionId: string | undefined,
  testStageIds: readonly string[] = [],
): Promise<void> {
  if (!projectVersionId) return;
  const version = await transaction.execute(
    sql`SELECT id FROM project_versions WHERE id=${projectVersionId} FOR KEY SHARE`,
  );
  if (!version.rows.length) {
    const deleted = await transaction.execute(
      sql`SELECT 1 FROM project_structure_deletions WHERE kind='version' AND scope_id=${projectVersionId}`,
    );
    if (deleted.rows.length) throw deletedVersion();
  }
  // Stage deletion also locks the version row. The shared lock above keeps
  // this check and the batch insert ordered against any concurrent deletion.
  if (testStageIds.length) {
    const deleted = await transaction.execute(sql`SELECT 1 FROM project_structure_deletions
      WHERE kind='stage' AND scope_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(testStageIds)}::jsonb)) LIMIT 1`);
    if (deleted.rows.length) throw deletedStage();
  }
}

/** Called only inside a SQLite write transaction. */
export function protectSqliteVersionForWrite(
  handle: SqliteDatabaseHandle,
  projectVersionId: string | undefined,
  testStageIds: readonly string[] = [],
): void {
  if (
    projectVersionId &&
    handle.client
      .prepare("SELECT 1 FROM project_structure_deletions WHERE kind='version' AND scope_id=?")
      .get(projectVersionId)
  )
    throw deletedVersion();
  if (
    testStageIds.length &&
    handle.client
      .prepare(
        "SELECT 1 FROM project_structure_deletions WHERE kind='stage' AND scope_id IN (SELECT value FROM json_each(?)) LIMIT 1",
      )
      .get(JSON.stringify(testStageIds))
  )
    throw deletedStage();
}
