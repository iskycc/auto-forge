import type { VersionCopySqlDialect } from "./version-copy-plan";
import { structureContentChecks } from "./project-structure-content";

/** Failed copies retain their reservation until their owned records are cleaned up. */
export const VERSION_COPY_RESERVED = "status NOT IN ('completed','cancelled')";

export const RUNTIME_ASSET_OUTSIDE_PENDING_VERSION_COPY = `NOT EXISTS (
  SELECT 1 FROM project_version_copies
  WHERE ${VERSION_COPY_RESERVED} AND (
    (source_project_id = project_runtime_assets.project_id AND phase IN ('snapshot', 'files'))
    OR (
      target_project_id = project_runtime_assets.project_id
      AND project_runtime_assets.object_key LIKE
        'projects/' || target_project_id || '/version-copies/' || id || '/objects/%'
    )
  )
)`;

/** Probe indexed ownership, including historical/personal data that the copy does not overwrite. */
export function versionCopyTargetHasContentSql(dialect: VersionCopySqlDialect): string {
  return [
    "EXISTS (SELECT 1 FROM test_stages c WHERE c.project_id=v.project_id AND c.project_version_id=v.id)",
    "EXISTS (SELECT 1 FROM ddt_debug_workspaces c WHERE c.project_id=v.project_id AND c.project_version_id=v.id)",
    ...structureContentChecks(dialect, "version").map(({ predicate }) => `(${predicate})`),
  ].join(" OR ");
}
