import {
  runtimeAssetUsageQuerySchema,
  type RuntimeAssetUsage,
  type RuntimeAssetUsagePage,
  type RuntimeAssetUsageQuery,
} from "@autoforge/contracts";
import { DEFAULT_PROJECT_ID } from "@autoforge/domain";

type UsageRow = {
  reference_id: string;
  project_id: string;
  project_name: string;
  project_archived: number | boolean;
  project_version_id: string | null;
  project_version_name: string | null;
  version_status: "active" | "archived" | null;
  batch_id: string | null;
  batch_name: string | null;
  batch_sequence: number | null;
  batch_status: NonNullable<RuntimeAssetUsage["batch"]>["status"] | null;
  pause_requested_at: string | null;
  cancel_requested_at: string | null;
};

export function runtimeAssetUsageQuery(
  input: RuntimeAssetUsageQuery,
  dialect: "sqlite" | "postgres",
) {
  const validated = runtimeAssetUsageQuerySchema.parse(input);
  const snapshot =
    dialect === "postgres" ? "b.adapter_runtime_json::json" : "b.adapter_runtime_json";
  // Use the text check to avoid parsing the (potentially large) environment map
  // of other batches. Check the two resource fields exactly on matching JSON.
  const assetLiteral = JSON.stringify(validated.runtimeAssetId).replace(/[!%_]/gu, "!$&");
  const sql = `WITH usages AS (
      SELECT 'version:' || v.id AS reference_id, p.id AS project_id, p.name AS project_name,
        p.archived AS project_archived, v.id AS project_version_id,
        v.name AS project_version_name, v.status AS version_status,
        NULL AS batch_id, NULL AS batch_name, CAST(NULL AS INTEGER) AS batch_sequence,
        NULL AS batch_status, NULL AS pause_requested_at, NULL AS cancel_requested_at
      FROM project_version_runtime_assets r
      JOIN project_versions v ON v.id=r.project_version_id
      JOIN projects p ON p.id=v.project_id
      WHERE r.jdk_asset_id=? OR r.jar_bundle_asset_id=?
      UNION ALL
      SELECT 'project:' || p.id AS reference_id, p.id AS project_id, p.name AS project_name,
        p.archived AS project_archived, NULL AS project_version_id,
        NULL AS project_version_name, NULL AS version_status,
        NULL, NULL, NULL, NULL, NULL, NULL
      FROM project_adapter_configurations c JOIN projects p ON p.id=c.project_id
      WHERE c.jdk_asset_id=? OR c.jar_bundle_asset_id=?
      UNION ALL
      SELECT 'batch:' || b.id, COALESCE(b.project_id, '${DEFAULT_PROJECT_ID}'),
        COALESCE(p.name, b.project_id, '默认项目'), COALESCE(p.archived, FALSE), NULL, NULL, NULL,
        b.id, b.suite_name, b.sequence_number, b.status, b.pause_requested_at, b.cancel_requested_at
      FROM run_batches b LEFT JOIN projects p ON p.id=COALESCE(b.project_id, '${DEFAULT_PROJECT_ID}')
      WHERE b.status IN ('queued','dispatching','scheduled','running')
        AND CASE WHEN b.adapter_runtime_json LIKE ? ESCAPE '!' THEN
          (${snapshot} -> 'jdk' ->> 'id' = ? OR ${snapshot} -> 'jarBundle' ->> 'id' = ?)
        ELSE FALSE END
    ) SELECT * FROM usages WHERE reference_id>? ORDER BY reference_id LIMIT ?`;
  let parameter = 0;
  return {
    sql: dialect === "postgres" ? sql.replaceAll("?", () => `$${++parameter}`) : sql,
    parameters: [
      validated.runtimeAssetId,
      validated.runtimeAssetId,
      validated.runtimeAssetId,
      validated.runtimeAssetId,
      `%${assetLiteral}%`,
      validated.runtimeAssetId,
      validated.runtimeAssetId,
      validated.cursor ?? "",
      validated.limit + 1,
    ],
  };
}

export function runtimeAssetUsagePage(rows: UsageRow[], limit: number): RuntimeAssetUsagePage {
  const items: RuntimeAssetUsage[] = rows.slice(0, limit).map((row) => ({
    referenceId: row.reference_id,
    projectId: row.project_id,
    projectName: row.project_name,
    projectArchived: Boolean(row.project_archived),
    ...(row.project_version_id ? { projectVersionId: row.project_version_id } : {}),
    ...(row.project_version_name ? { projectVersionName: row.project_version_name } : {}),
    ...(row.version_status ? { versionStatus: row.version_status } : {}),
    ...(row.batch_id && row.batch_status
      ? {
          batch: {
            id: row.batch_id,
            name: row.batch_name || "用例执行",
            sequenceNumber: row.batch_sequence ?? 0,
            status: row.batch_status,
            ...(row.pause_requested_at ? { pauseRequestedAt: row.pause_requested_at } : {}),
            ...(row.cancel_requested_at ? { terminationRequestedAt: row.cancel_requested_at } : {}),
          },
        }
      : {}),
  }));
  return { items, ...(rows.length > limit ? { nextCursor: items.at(-1)!.referenceId } : {}) };
}
