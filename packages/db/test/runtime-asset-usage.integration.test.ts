import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { RuntimeAssetUsage } from "@autoforge/contracts";
import { createSqliteDatabase } from "../src/database";
import { createPostgresDatabase } from "../src/postgres-database";
import { SqliteProjectStructureRepository } from "../src/sqlite-project-structure";
import { PostgresProjectStructureRepository } from "../src/postgres-project-structure";

const now = "2026-11-06T01:02:03.000Z";

async function openFixture(dialect: "sqlite" | "postgres") {
  const directory = await mkdtemp(resolve(tmpdir(), "runtime-asset-usage-"));
  const sqlite =
    dialect === "sqlite"
      ? createSqliteDatabase({
          databasePath: resolve(directory, "db.sqlite"),
          migrationsFolder: resolve("packages/db/drizzle/sqlite"),
        })
      : undefined;
  const postgres =
    dialect === "postgres"
      ? createPostgresDatabase({
          connectionString: process.env.AUTOFORGE_TEST_POSTGRES_URL!,
          migrationsFolder: resolve("packages/db/drizzle/postgresql"),
        })
      : undefined;
  await postgres?.ready;
  return {
    repository: sqlite
      ? new SqliteProjectStructureRepository(sqlite)
      : new PostgresProjectStructureRepository(postgres!),
    async execute(sql: string, values: Array<string | number> = []) {
      if (sqlite) sqlite.client.prepare(sql).run(...values);
      else {
        let position = 0;
        await postgres!.pool.query(
          sql.replaceAll("?", () => `$${++position}`),
          values,
        );
      }
    },
    async close() {
      sqlite?.close();
      await postgres?.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !process.env.AUTOFORGE_TEST_POSTGRES_URL)(
    `${dialect} runtime asset usage`,
    () => {
      it("shows the active execution snapshot after both inherited versions replace their bundle", async () => {
        const { repository, execute, close } = await openFixture(dialect);
        const projectId = randomUUID();
        const sourceVersionId = randomUUID();
        const targetVersionId = randomUUID();
        const batchId = randomUUID();
        const originalId = randomUUID();
        async function createBundle(id: string) {
          await repository.createRuntimeAsset({
            id,
            projectId,
            kind: "jar-bundle",
            sourceType: "upload",
            fileName: "dependencies.zip",
            objectKey: `projects/${projectId}/runtime-assets/${id}.zip`,
            sha256: "a".repeat(64),
            sizeBytes: 128,
            archiveFormat: "zip",
            createdAt: now,
          });
        }
        try {
          await execute(
            "INSERT INTO projects(id,name,slug,created_at,updated_at) VALUES (?,?,?,?,?)",
            [projectId, "依赖引用测试", projectId, now, now],
          );
          for (const id of [sourceVersionId, targetVersionId])
            await repository.createVersion({
              id,
              projectId,
              name: id,
              normalizedName: id,
              recordedAt: now,
            });
          await createBundle(originalId);
          await repository.updateAdapterConfiguration({
            projectId,
            projectVersionId: sourceVersionId,
            jarBundleAssetId: originalId,
            expectedRevision: 0,
            updatedAt: now,
          });
          await repository.inheritAdapterConfiguration({
            projectId,
            sourceProjectVersionId: sourceVersionId,
            targetProjectVersionId: targetVersionId,
            expectedRevision: 0,
            updatedAt: now,
          });
          await execute(
            `INSERT INTO run_batches
             (id, project_id, suite_id, suite_name, suite_version, status, retry_limit, environment_json,
              total_runs, adapter_runtime_json, pause_requested_at, created_at, updated_at)
             VALUES (?, ?, ?, '旧版本回归', 1, 'queued', 2, '[]', 1, ?, ?, ?, ?)`,
            [
              batchId,
              projectId,
              randomUUID(),
              JSON.stringify({ jarBundle: { id: originalId } }, null, 2),
              now,
              now,
              now,
            ],
          );
          for (const projectVersionId of [targetVersionId, sourceVersionId]) {
            const jarBundleAssetId = randomUUID();
            await createBundle(jarBundleAssetId);
            await repository.updateAdapterConfiguration({
              projectId,
              projectVersionId,
              jarBundleAssetId,
              expectedRevision: 1,
              updatedAt: now,
            });
          }

          const usage = { runtimeAssetId: originalId, limit: 1 };
          await expect(repository.listRuntimeAssetUsagesPage(usage)).resolves.toMatchObject({
            items: [
              {
                referenceId: `batch:${batchId}`,
                projectId,
                batch: { id: batchId, name: "旧版本回归", status: "queued", pauseRequestedAt: now },
              },
            ],
          });
          await expect(
            repository.deleteRuntimeAssetIfUnreferenced(originalId),
          ).resolves.toMatchObject({
            status: "referenced",
            reference: { batch: { id: batchId } },
          });
          await execute("UPDATE run_batches SET status='cancelled' WHERE id=?", [batchId]);
          await expect(repository.listRuntimeAssetUsagesPage(usage)).resolves.toEqual({
            items: [],
          });
          await execute(
            "UPDATE run_batches SET status='running', adapter_runtime_json=? WHERE id=?",
            [JSON.stringify({ other: { id: originalId } }), batchId],
          );
          await expect(
            repository.deleteRuntimeAssetIfUnreferenced(originalId),
          ).resolves.toMatchObject({
            status: "deleted",
            asset: { id: originalId },
          });
        } finally {
          await execute("DELETE FROM run_batches WHERE id=?", [batchId]);
          await execute("DELETE FROM projects WHERE id=?", [projectId]);
          await close();
        }
      });

      it.each(["jdk", "jar-bundle"] as const)(
        "pages %s bindings across projects and versions, including archived references",
        async (kind) => {
          const { repository, execute, close } = await openFixture(dialect);
          const projects = [randomUUID(), randomUUID()];
          const assetId = randomUUID();
          try {
            for (const [index, id] of projects.entries())
              await execute(
                "INSERT INTO projects(id,name,slug,created_at,updated_at) VALUES (?,?,?,?,?)",
                [id, `共享资源项目 ${index}`, id, now, now],
              );
            await repository.createRuntimeAsset({
              id: assetId,
              projectId: projects[0]!,
              kind,
              sourceType: "url",
              fileName: "shared-jdk.zip",
              url: "http://runtime.invalid/jdk.zip",
              sha256: "a".repeat(64),
              sizeBytes: 128,
              archiveFormat: "zip",
              createdAt: now,
            });
            const versionIds: string[] = [];
            for (let index = 0; index < 23; index++) {
              const id = randomUUID();
              const projectId = projects[index % 2]!;
              versionIds.push(id);
              await repository.createVersion({
                id,
                projectId,
                name: `版本 ${index}`,
                normalizedName: `版本 ${index}`,
                recordedAt: now,
              });
              await execute(
                `INSERT INTO project_version_runtime_assets(project_version_id,project_id,${kind === "jdk" ? "jdk_asset_id" : "jar_bundle_asset_id"},revision,updated_at) VALUES (?,?,?,1,?)`,
                [id, projectId, assetId, now],
              );
            }
            await execute("UPDATE project_versions SET status='archived' WHERE id=?", [
              versionIds[0]!,
            ]);
            await execute("UPDATE projects SET archived=TRUE WHERE id=?", [projects[1]!]);

            const references: RuntimeAssetUsage[] = [];
            let cursor: string | undefined;
            do {
              const page = await repository.listRuntimeAssetUsagesPage({
                runtimeAssetId: assetId,
                limit: 7,
                ...(cursor ? { cursor } : {}),
              });
              expect(page.items.length).toBeLessThanOrEqual(7);
              references.push(...page.items);
              cursor = page.nextCursor;
            } while (cursor);
            expect(references).toHaveLength(23);
            expect(new Set(references.map((item) => item.referenceId)).size).toBe(23);
            expect(new Set(references.map((item) => item.projectId))).toEqual(new Set(projects));
            expect(
              references.find((item) => item.projectVersionId === versionIds[0]),
            ).toMatchObject({
              projectVersionName: "版本 0",
              versionStatus: "archived",
            });
            expect(references.some((item) => item.projectArchived)).toBe(true);
            expect(references.filter((item) => !item.projectVersionId)).toHaveLength(0);
            expect(
              (
                await repository.listRuntimeAssetUsagesPage({
                  runtimeAssetId: randomUUID(),
                  limit: 20,
                })
              ).items,
            ).toEqual([]);
            await execute("DELETE FROM project_version_runtime_assets WHERE project_version_id=?", [
              versionIds[0]!,
            ]);
            expect(
              (await repository.listRuntimeAssetUsagesPage({ runtimeAssetId: assetId, limit: 100 }))
                .items,
            ).toHaveLength(22);
            await expect(
              repository.listRuntimeAssetUsagesPage({ runtimeAssetId: assetId, limit: 101 }),
            ).rejects.toThrow();
          } finally {
            for (const id of projects.reverse())
              await execute("DELETE FROM projects WHERE id=?", [id]);
            await close();
          }
        },
      );
    },
  );
}
