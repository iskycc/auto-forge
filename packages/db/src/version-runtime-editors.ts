import { sql } from "drizzle-orm";
import { storedVersionRuntimeEditorsSchema } from "@autoforge/contracts";
import type {
  ProjectStructureRepository,
  VersionRuntimeAssetReplacement,
  VersionRuntimeEditors,
  VersionRuntimeTarget,
} from "@autoforge/application";
import { DomainError } from "@autoforge/domain";
import { VERSION_COPY_RESERVED } from "./version-copy-target";

type Dialect = "sqlite" | "postgres";
export type VersionRuntimeEditorsRow = {
  status: VersionRuntimeEditors["status"];
  runtime_editors_revision: number;
  runtime_editors_json: string;
};

const availableVersion = sql`NOT EXISTS (
  SELECT 1 FROM project_version_copies c WHERE c.target_version_id=v.id AND ${sql.raw(VERSION_COPY_RESERVED)}
)`;

export function readVersionRuntimeEditorsQuery({ projectId, versionId }: VersionRuntimeTarget) {
  return sql`SELECT CASE WHEN p.archived THEN 'archived' ELSE v.status END AS status,
    v.runtime_editors_revision,v.runtime_editors_json
    FROM project_versions v JOIN projects p ON p.id=v.project_id
    WHERE v.project_id=${projectId} AND v.id=${versionId} AND ${availableVersion}`;
}

export function mapVersionRuntimeEditors(row: VersionRuntimeEditorsRow | undefined) {
  return row
    ? {
        status: row.status,
        revision: row.runtime_editors_revision,
        userIds: versionRuntimeEditorIds(row.runtime_editors_json),
      }
    : null;
}

export function listEditableRuntimeVersionIdsQuery(
  dialect: Dialect,
  projectId: string,
  userId: string,
) {
  return sql`SELECT v.id FROM project_versions v JOIN projects p ON p.id=v.project_id
    WHERE v.project_id=${projectId} AND v.status='active' AND NOT p.archived
      AND ${availableVersion} AND EXISTS (
        SELECT 1 FROM ${sql.raw(versionRuntimeEditorSourceSql(dialect))} AS editor WHERE editor.value=${userId}
      )`;
}

export function versionRuntimeEditorSourceSql(dialect: Dialect) {
  return dialect === "sqlite"
    ? "json_each(v.runtime_editors_json,'$.userIds')"
    : "jsonb_array_elements_text(v.runtime_editors_json::jsonb -> 'userIds')";
}

export function saveVersionRuntimeEditorsQuery(
  input: Parameters<ProjectStructureRepository["saveVersionRuntimeEditors"]>[0],
) {
  const editors = storedVersionRuntimeEditorsSchema.parse({
    schemaVersion: 1,
    userIds: input.userIds,
  });
  return sql`UPDATE project_versions AS v SET runtime_editors_json=${JSON.stringify(editors)},
    runtime_editors_revision=runtime_editors_revision+1
    WHERE v.id=${input.versionId} AND v.project_id=${input.projectId} AND v.status='active'
      AND v.runtime_editors_revision=${input.expectedRevision} AND ${availableVersion}
      AND EXISTS (SELECT 1 FROM projects p WHERE p.id=v.project_id AND NOT p.archived)
    RETURNING runtime_editors_revision AS revision`;
}

function versionRuntimeEditorIds(json: string): string[] {
  return storedVersionRuntimeEditorsSchema.parse(JSON.parse(json)).userIds;
}

export function assertVersionRuntimeReplacement(
  version: { runtime_editors_json: string; project_archived: boolean | number },
  currentRevision: number,
  replacement: VersionRuntimeAssetReplacement | undefined,
) {
  if (!replacement) return;
  if (version.project_archived)
    throw new DomainError("PROJECT_VERSION_ARCHIVED", "已归档的项目不能更新执行资源。");
  if (
    replacement.delegatedUserId &&
    !versionRuntimeEditorIds(version.runtime_editors_json).includes(replacement.delegatedUserId)
  )
    throw new DomainError("AUTH_FORBIDDEN", "当前账号已无权更新此版本的执行资源。");
  if (replacement.expectedRevision !== currentRevision)
    throw new DomainError(
      "PROJECT_VERSION_RUNTIME_REVISION_CONFLICT",
      "当前版本的执行资源已变更，请刷新后重试。",
    );
}
