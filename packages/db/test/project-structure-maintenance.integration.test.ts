import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultCaseSuiteExecutionPolicy } from "@autoforge/domain";
import { createSqliteDatabase } from "../src/database";
import { runSqliteMigrations } from "../src/migrations";
import { createPostgresDatabase, runPostgresMigrations } from "../src/postgres-database";
import { SqliteProjectStructureRepository } from "../src/sqlite-project-structure";
import { PostgresProjectStructureRepository } from "../src/postgres-project-structure";
import { SqliteCaseSuiteRepository } from "../src/sqlite-case-suite";
import { PostgresCaseSuiteRepository } from "../src/postgres-platform-repository";
import { SqliteRunBatchRepository } from "../src/sqlite-run-batch";
import { PostgresRunBatchRepository } from "../src/postgres-run-batch";
import { SqliteDdtDebugRepository } from "../src/sqlite-ddt-debug";
import { PostgresDdtDebugRepository } from "../src/postgres-ddt-debug";

const now = "2026-12-31T00:00:00.000Z";
const postgresUrl = process.env.AUTOFORGE_TEST_POSTGRES_URL;
const migration = "0123_project_structure_deletions.sql";
type Dialect = "sqlite" | "postgresql";

for (const dialect of ["sqlite", "postgresql"] as const) {
  describe.skipIf(dialect === "postgresql" && !postgresUrl)(
    `${dialect} project structure maintenance`,
    () => {
      let fixture: Awaited<ReturnType<typeof openFixture>>;
      beforeAll(async () => {
        fixture = await openFixture(dialect);
      }, 30_000);
      afterAll(async () => {
        await fixture?.close();
      });

      it("renames a populated stage in place and rejects stale, duplicate and foreign-scope changes", async () => {
        const project = await fixture.project();
        const version = await project.version("Regression");
        const stage = await project.stage(version.id, "Original");
        await project.stage(version.id, "Already exists");
        await fixture.execute(
          `INSERT INTO ddt_cases(id,project_id,project_version_id,test_stage_id,case_id,case_id_normalized,sr_num,sr_num_normalized,case_kind,data_json,created_at,updated_at) VALUES (?,?,?,?, 'PAY-1','pay-1','SR1','sr1','standard','{}',?,?)`,
          [randomUUID(), project.id, version.id, stage.id, now, now],
        );
        const rename = {
          projectId: project.id,
          projectVersionId: version.id,
          testStageId: stage.id,
          expectedRevision: 1,
          name: "Corrected",
          normalizedName: "corrected",
          updatedAt: now,
        };
        await expect(
          fixture.structures.renameStage({
            ...rename,
            name: "Already exists",
            normalizedName: "already exists",
          }),
        ).rejects.toMatchObject({ code: "PROJECT_STRUCTURE_NAME_CONFLICT" });
        await expect(
          fixture.structures.renameStage({ ...rename, projectId: randomUUID() }),
        ).rejects.toMatchObject({ code: "PROJECT_VERSION_NOT_FOUND" });
        await expect(fixture.structures.renameStage(rename)).resolves.toMatchObject({
          id: stage.id,
          name: "Corrected",
          description: stage.description,
          position: stage.position,
          revision: 2,
        });
        await expect(fixture.structures.renameStage(rename)).rejects.toMatchObject({
          code: "PROJECT_STRUCTURE_REVISION_CONFLICT",
        });
        await expect(
          fixture.structures.deleteEmptyStage({
            ...deleteInput(project.id, version.id),
            testStageId: stage.id,
            expectedRevision: 2,
          }),
        ).rejects.toMatchObject({ code: "TEST_STAGE_NOT_EMPTY" });
        expect(
          await fixture.execute("SELECT test_stage_id FROM ddt_cases WHERE test_stage_id=?", [
            stage.id,
          ]),
        ).toEqual([{ test_stage_id: stage.id }]);
      });

      it("deletes an empty stage in a populated version and an empty version with empty child stages", async () => {
        const project = await fixture.project();
        const populated = await project.version("Used");
        const unused = await project.version("Mistake");
        const usedStage = await project.stage(populated.id, "Used stage");
        const emptyStage = await project.stage(populated.id, "Mistake stage");
        const childOne = await project.stage(unused.id, "First empty stage");
        const childTwo = await project.stage(unused.id, "Second empty stage");
        await fixture.execute(
          `INSERT INTO ddt_cases(id,project_id,project_version_id,test_stage_id,case_id,case_id_normalized,sr_num,sr_num_normalized,case_kind,data_json,created_at,updated_at) VALUES (?,?,?,?, 'PAY-1','pay-1','SR1','sr1','journey','{}',?,?)`,
          [randomUUID(), project.id, populated.id, usedStage.id, now, now],
        );
        await expect(
          fixture.structures.deleteEmptyStage({
            ...deleteInput(project.id, populated.id),
            testStageId: emptyStage.id,
            expectedRevision: 2,
          }),
        ).rejects.toMatchObject({ code: "PROJECT_STRUCTURE_REVISION_CONFLICT" });
        await expect(
          fixture.structures.deleteEmptyStage({
            ...deleteInput(project.id, populated.id),
            testStageId: emptyStage.id,
          }),
        ).resolves.toMatchObject({ id: emptyStage.id });
        await expect(
          fixture.structures.deleteEmptyVersion(deleteInput(project.id, populated.id)),
        ).rejects.toMatchObject({ code: "PROJECT_VERSION_NOT_EMPTY" });
        await expect(
          fixture.structures.deleteEmptyVersion(deleteInput(project.id, unused.id)),
        ).resolves.toMatchObject({ id: unused.id });
        expect((await fixture.structures.list(project.id)).versions).toMatchObject([
          { id: populated.id, stages: [{ id: usedStage.id }] },
        ]);
        expect(
          await fixture.execute(
            "SELECT scope_id FROM project_structure_deletions WHERE project_id=? ORDER BY scope_id",
            [project.id],
          ),
        ).toEqual(
          [emptyStage.id, childOne.id, childTwo.id, unused.id]
            .sort()
            .map((scope_id) => ({ scope_id })),
        );
        await expect(project.version("Mistake")).resolves.toMatchObject({ name: "Mistake" });
        await expect(project.stage(populated.id, "Mistake stage")).resolves.toMatchObject({
          name: "Mistake stage",
        });
        await expect(
          fixture.suites.create({
            id: randomUUID(),
            projectId: project.id,
            name: "Late task",
            policy: { ...defaultCaseSuiteExecutionPolicy, projectVersionId: unused.id },
            createdAt: now,
          }),
        ).rejects.toMatchObject({ code: "PROJECT_VERSION_NOT_FOUND" });
        expect(
          await fixture.execute("SELECT id FROM case_suites WHERE project_id=?", [project.id]),
        ).toHaveLength(0);
      });

      it("deletes empty stages and versions after users have opened their personal debugging workspace", async () => {
        const project = await fixture.project();
        const firstOwner = await fixture.user();
        const secondOwner = await fixture.user();
        const version = await project.version("Keep version");
        const removedStage = await project.stage(version.id, "Remove stage");
        const retainedStage = await project.stage(version.id, "Keep stage");
        const removedVersion = await project.version("Remove version");
        const firstChild = await project.stage(removedVersion.id, "First child");
        const secondChild = await project.stage(removedVersion.id, "Second child");
        for (const stage of [removedStage, retainedStage, firstChild, secondChild]) {
          for (const ownerUserId of [firstOwner, secondOwner]) {
            await fixture.debug.workspace(
              {
                projectId: project.id,
                projectVersionId: stage.projectVersionId,
                testStageId: stage.id,
                ownerUserId,
              },
              randomUUID(),
            );
          }
        }
        expect(
          await fixture.execute(
            "SELECT owner_user_id FROM ddt_debug_workspaces WHERE project_id=?",
            [project.id],
          ),
        ).toHaveLength(8);
        expect(
          await fixture.execute("SELECT id FROM ddt_debug_cases WHERE project_id=?", [project.id]),
        ).toEqual([]);

        await expect(
          fixture.structures.deleteEmptyStage({
            ...deleteInput(project.id, version.id),
            testStageId: removedStage.id,
          }),
        ).resolves.toMatchObject({ id: removedStage.id });
        await expect(
          fixture.structures.deleteEmptyVersion(deleteInput(project.id, removedVersion.id)),
        ).resolves.toMatchObject({ id: removedVersion.id });
        expect(
          await fixture.execute(
            "SELECT test_stage_id FROM ddt_debug_workspaces WHERE project_id=?",
            [project.id],
          ),
        ).toEqual([{ test_stage_id: retainedStage.id }, { test_stage_id: retainedStage.id }]);
        expect(
          await fixture.execute("SELECT id FROM users WHERE id IN (?,?)", [
            firstOwner,
            secondOwner,
          ]),
        ).toHaveLength(2);
      });

      it("protects existing personal debug cases for every owner even if the workspace is absent", async () => {
        const project = await fixture.project();
        const version = await project.version("Private case");
        const stage = await project.stage(version.id, "Private stage");
        const scope = {
          projectId: project.id,
          projectVersionId: version.id,
          testStageId: stage.id,
          ownerUserId: await fixture.user(),
        };
        const access = await fixture.debug.workspace(scope, randomUUID());
        const otherScope = { ...scope, ownerUserId: await fixture.user() };
        const caseId = "PRIVATE-1";
        const id = randomUUID();
        await expect(
          fixture.debug.write({
            scope: otherScope,
            id,
            caseId,
            data: { CaseID: caseId, srNum: "SR1" },
            sourceName: "debug.xlsx",
            now,
            strategy: "error",
          }),
        ).resolves.toBe("inserted");

        await expect(
          fixture.structures.deleteEmptyStage({
            ...deleteInput(project.id, version.id),
            testStageId: stage.id,
          }),
        ).rejects.toMatchObject({
          code: "TEST_STAGE_NOT_EMPTY",
          message: expect.stringContaining("个人调试用例"),
        });
        await expect(
          fixture.structures.deleteEmptyVersion(deleteInput(project.id, version.id)),
        ).rejects.toMatchObject({
          code: "PROJECT_VERSION_NOT_EMPTY",
          message: expect.stringContaining("个人调试用例"),
        });
        await expect(fixture.debug.get(otherScope, caseId)).resolves.toMatchObject({
          id,
          data: { CaseID: caseId, srNum: "SR1" },
        });
        await expect(fixture.debug.hasAccess(scope, access.accessKey)).resolves.toBe(true);
      });

      it("retains a personal debug case that races with empty-scope deletion", async () => {
        const project = await fixture.project();
        const ownerUserId = await fixture.user();
        for (const kind of ["stage", "version"] as const) {
          for (let iteration = 0; iteration < 2; iteration++) {
            const version = await project.version(`${kind} race ${iteration}`);
            const stage = await project.stage(version.id, "Debug race");
            const scope = {
              projectId: project.id,
              projectVersionId: version.id,
              testStageId: stage.id,
              ownerUserId,
            };
            const access = await fixture.debug.workspace(scope, randomUUID());
            const caseId = "RACE-1";
            const id = randomUUID();
            const [deleted, saved] = await Promise.allSettled([
              kind === "stage"
                ? fixture.structures.deleteEmptyStage({
                    ...deleteInput(project.id, version.id),
                    testStageId: stage.id,
                  })
                : fixture.structures.deleteEmptyVersion(deleteInput(project.id, version.id)),
              fixture.debug.write({
                scope,
                id,
                caseId,
                data: { CaseID: caseId, srNum: "SR1" },
                sourceName: "debug.xlsx",
                now,
                strategy: "error",
              }),
            ]);
            expect([deleted, saved].filter(({ status }) => status === "fulfilled")).toHaveLength(1);
            if (saved.status === "fulfilled") {
              expect(deleted).toMatchObject({
                status: "rejected",
                reason: {
                  code: kind === "stage" ? "TEST_STAGE_NOT_EMPTY" : "PROJECT_VERSION_NOT_EMPTY",
                },
              });
              await expect(fixture.debug.get(scope, caseId)).resolves.toMatchObject({ id });
              await expect(fixture.debug.hasAccess(scope, access.accessKey)).resolves.toBe(true);
            } else {
              await expect(fixture.debug.get(scope, caseId)).resolves.toBeNull();
              await expect(fixture.debug.hasAccess(scope, access.accessKey)).resolves.toBe(false);
            }
          }
        }
      });

      it("protects ordinary and DDT import records, recycle data and historical batch scope", async () => {
        const project = await fixture.project();
        const version = await project.version("Data protection");
        const sourceStage = await project.stage(version.id, "JAR");
        const recycleStage = await project.stage(version.id, "Recycle");
        const historyStage = await project.stage(version.id, "History");
        const configStage = await project.stage(version.id, "Config");
        const importStage = await project.stage(version.id, "Import");
        const sourceId = randomUUID();
        await fixture.execute(
          `INSERT INTO case_sources(id,project_id,project_version_id,test_stage_id,display_name,original_file_name,object_key,sha256,size_bytes,class_count,method_count,status,warnings_json,inspection_json,created_at,updated_at) VALUES (?,?,?,?, 'JAR','test.jar',?, ?, 1,0,0,'ready','[]','{}',?,?)`,
          [
            sourceId,
            project.id,
            version.id,
            sourceStage.id,
            `objects/${sourceId}`,
            "a".repeat(64),
            now,
            now,
          ],
        );
        await fixture.execute(
          `INSERT INTO ddt_deleted_cases(id,ddt_case_id,project_id,project_version_id,test_stage_id,case_id,case_id_normalized,sr_num,sr_num_normalized,case_kind,data_json,case_created_at,case_updated_at,deleted_at) VALUES (?,?,?,?,?, 'PAY-1','pay-1','SR1','sr1','standard','{}',?,?,?)`,
          [randomUUID(), randomUUID(), project.id, version.id, recycleStage.id, now, now, now],
        );
        await fixture.execute(
          "INSERT INTO ddt_execution_configuration(project_id,project_version_id,test_stage_id) VALUES (?,?,?)",
          [project.id, version.id, configStage.id],
        );
        await fixture.execute(
          "INSERT INTO ddt_import_jobs(id,project_id,project_version_id,test_stage_id,status,created_at,updated_at) VALUES (?,?,?,?,'previewed',?,?)",
          [randomUUID(), project.id, version.id, importStage.id, now, now],
        );
        const batchId = randomUUID();
        await fixture.execute(
          `INSERT INTO run_batches(id,project_id,suite_id,suite_name,suite_version,status,retry_limit,environment_json,total_runs,policy_json,created_at,updated_at) VALUES (?,?,?,'History',1,'succeeded',0,'[]',1,?,?,?)`,
          [
            batchId,
            project.id,
            randomUUID(),
            JSON.stringify({ projectVersionId: version.id, testStageId: historyStage.id }),
            now,
            now,
          ],
        );
        for (const stage of [sourceStage, recycleStage, historyStage, configStage, importStage])
          await expect(
            fixture.structures.deleteEmptyStage({
              ...deleteInput(project.id, version.id),
              testStageId: stage.id,
            }),
          ).rejects.toMatchObject({ code: "TEST_STAGE_NOT_EMPTY" });
        expect((await fixture.structures.list(project.id)).versions[0]?.stages).toHaveLength(5);
        expect(await fixture.execute("SELECT id FROM case_sources WHERE id=?", [sourceId])).toEqual(
          [{ id: sourceId }],
        );
        expect(await fixture.execute("SELECT id FROM run_batches WHERE id=?", [batchId])).toEqual([
          { id: batchId },
        ]);
      });

      it("rejects deleting versions with tasks, terminal history, runtime configuration, editor grants and pending copies", async () => {
        const project = await fixture.project();
        const taskVersion = await project.version("Task");
        const historyVersion = await project.version("History");
        const runtimeVersion = await project.version("Runtime");
        const editorVersion = await project.version("Editor");
        const sourceVersion = await project.version("Copy source");
        const targetVersion = await project.version("Copy target");
        await fixture.suites.create({
          id: randomUUID(),
          projectId: project.id,
          name: "Empty task",
          policy: { ...defaultCaseSuiteExecutionPolicy, projectVersionId: taskVersion.id },
          createdAt: now,
        });
        await fixture.execute(
          `INSERT INTO run_batches(id,project_id,suite_id,suite_name,suite_version,status,retry_limit,environment_json,total_runs,policy_json,created_at,updated_at) VALUES (?,?,?,'History',1,'cancelled',0,'[]',1,?,?,?)`,
          [
            randomUUID(),
            project.id,
            randomUUID(),
            JSON.stringify({ projectVersionId: historyVersion.id }),
            now,
            now,
          ],
        );
        const asset = await fixture.structures.createRuntimeAsset({
          id: randomUUID(),
          projectId: project.id,
          kind: "jdk",
          sourceType: "url",
          fileName: "jdk.zip",
          url: "http://10.0.0.1/jdk.zip",
          sha256: "b".repeat(64),
          sizeBytes: 100,
          archiveFormat: "zip",
          createdAt: now,
        });
        await fixture.structures.updateAdapterConfiguration({
          projectId: project.id,
          projectVersionId: runtimeVersion.id,
          jdkAssetId: asset.id,
          expectedRevision: 0,
          updatedAt: now,
        });
        await fixture.execute("UPDATE project_versions SET runtime_editors_json=? WHERE id=?", [
          JSON.stringify({ schemaVersion: 1, userIds: [randomUUID()] }),
          editorVersion.id,
        ]);
        await fixture.execute(
          `INSERT INTO project_version_copies(id,source_project_id,source_version_id,source_version_name,target_project_id,target_version_id,target_version_name,target_mode,request_key,requested_by,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'existing',?,?,'queued',?,?)`,
          [
            randomUUID(),
            project.id,
            sourceVersion.id,
            sourceVersion.name,
            project.id,
            targetVersion.id,
            targetVersion.name,
            randomUUID(),
            randomUUID(),
            now,
            now,
          ],
        );
        for (const version of [
          taskVersion,
          historyVersion,
          runtimeVersion,
          editorVersion,
          sourceVersion,
        ])
          await expect(
            fixture.structures.deleteEmptyVersion(deleteInput(project.id, version.id)),
          ).rejects.toMatchObject({ code: "PROJECT_VERSION_NOT_EMPTY" });
        await expect(
          fixture.structures.deleteEmptyVersion(deleteInput(project.id, targetVersion.id)),
        ).rejects.toMatchObject({ code: "VERSION_COPY_TARGET_RESERVED" });
        expect(
          await fixture.execute("SELECT id FROM project_versions WHERE project_id=?", [project.id]),
        ).toHaveLength(6);
        await fixture.execute(
          "UPDATE project_version_copies SET status='cancelled' WHERE target_version_id=?",
          [targetVersion.id],
        );
      });

      it("serializes version deletion with concurrent task creation", async () => {
        const project = await fixture.project();
        for (let iteration = 0; iteration < 4; iteration++) {
          const version = await project.version(`Race ${iteration}`);
          const submission = {
            id: randomUUID(),
            projectId: project.id,
            name: "Concurrent task",
            policy: { ...defaultCaseSuiteExecutionPolicy, projectVersionId: version.id },
            createdAt: now,
          };
          const [deletion, task] = await Promise.allSettled([
            fixture.structures.deleteEmptyVersion(deleteInput(project.id, version.id)),
            fixture.suites.create(submission),
          ]);
          expect([deletion, task].filter((result) => result.status === "fulfilled")).toHaveLength(
            1,
          );
          if (deletion.status === "fulfilled") {
            expect(task).toMatchObject({
              status: "rejected",
              reason: { code: "PROJECT_VERSION_NOT_FOUND" },
            });
            expect(
              await fixture.execute("SELECT id FROM case_suites WHERE id=?", [submission.id]),
            ).toHaveLength(0);
          } else {
            expect(deletion.reason).toMatchObject({ code: "PROJECT_VERSION_NOT_EMPTY" });
            expect(
              await fixture.execute("SELECT id FROM project_versions WHERE id=?", [version.id]),
            ).toEqual([{ id: version.id }]);
          }
        }
      });

      it("does not cascade-delete a DDT import that races with stage deletion", async () => {
        const project = await fixture.project();
        const version = await project.version("Import race");
        for (let iteration = 0; iteration < 4; iteration++) {
          const stage = await project.stage(version.id, `Race ${iteration}`);
          const jobId = randomUUID();
          const [deletion, imported] = await Promise.allSettled([
            fixture.structures.deleteEmptyStage({
              ...deleteInput(project.id, version.id),
              testStageId: stage.id,
            }),
            fixture.execute(
              "INSERT INTO ddt_import_jobs(id,project_id,project_version_id,test_stage_id,status,created_at,updated_at) VALUES (?,?,?,?,'previewed',?,?)",
              [jobId, project.id, version.id, stage.id, now, now],
            ),
          ]);
          expect([deletion, imported].filter(({ status }) => status === "fulfilled")).toHaveLength(
            1,
          );
          expect(
            await fixture.execute("SELECT id FROM ddt_import_jobs WHERE id=?", [jobId]),
          ).toHaveLength(imported.status === "fulfilled" ? 1 : 0);
          if (imported.status === "fulfilled")
            expect(deletion).toMatchObject({
              status: "rejected",
              reason: { code: "TEST_STAGE_NOT_EMPTY" },
            });
        }
      });

      it("retains execution stage references and rejects a batch submitted after stage deletion", async () => {
        const project = await fixture.project();
        const version = await project.version("Execution scope");
        const usedStage = await project.stage(version.id, "Used");
        const deletedStage = await project.stage(version.id, "Deleted");
        const batchRecord = (stageId: string) => ({
          id: randomUUID(),
          projectId: project.id,
          suiteId: randomUUID(),
          suiteName: "Scope fixture",
          suiteVersion: 1,
          retryLimit: 0,
          environmentVariables: [],
          secretBindings: [],
          runnerIds: [],
          policy: {
            executor: "testng" as const,
            concurrency: 1,
            projectVersionId: version.id,
            testStageIds: [stageId],
            runnerLabels: [],
            artifactPatterns: [],
          },
          runs: [
            {
              id: randomUUID(),
              caseDefinitionId: randomUUID(),
              caseVersion: 1,
              className: "fixture.DeletedCase",
              displayName: "Historical case",
            },
          ],
          createdAt: now,
        });
        await expect(fixture.batches.create(batchRecord(usedStage.id))).resolves.toMatchObject({
          policy: { testStageIds: [usedStage.id] },
        });
        await expect(
          fixture.structures.deleteEmptyStage({
            ...deleteInput(project.id, version.id),
            testStageId: usedStage.id,
          }),
        ).rejects.toMatchObject({ code: "TEST_STAGE_NOT_EMPTY" });
        await fixture.structures.deleteEmptyStage({
          ...deleteInput(project.id, version.id),
          testStageId: deletedStage.id,
        });
        const late = batchRecord(deletedStage.id);
        await expect(fixture.batches.create(late)).rejects.toMatchObject({
          code: "TEST_STAGE_NOT_FOUND",
        });
        expect(
          await fixture.execute("SELECT id FROM run_batches WHERE id=?", [late.id]),
        ).toHaveLength(0);
      });

      it("upgrades an existing version and rolls back an interrupted migration before retry", async () => {
        const fixture = await openFixture(dialect, "previous");
        try {
          const project = await fixture.project();
          const version = await project.version("Before upgrade");
          const stage = await project.stage(version.id, "Before upgrade stage");
          const brokenFolder = join(fixture.directory, "broken");
          await mkdir(brokenFolder);
          const sql = await readFile(resolve("packages/db/drizzle", dialect, migration), "utf8");
          await writeFile(join(brokenFolder, migration), `${sql}\nINVALID SQL;`);
          await expect(fixture.migrate(brokenFolder)).rejects.toThrow();
          expect(
            await fixture.execute("SELECT name FROM _autoforge_migrations WHERE name=?", [
              migration,
            ]),
          ).toHaveLength(0);
          await fixture.migrate(resolve("packages/db/drizzle", dialect));
          expect((await fixture.structures.list(project.id)).versions[0]?.stages[0]?.id).toBe(
            stage.id,
          );
          await expect(
            fixture.structures.deleteEmptyVersion(deleteInput(project.id, version.id)),
          ).resolves.toMatchObject({ id: version.id });
        } finally {
          await fixture.close();
        }
      }, 30_000);
    },
  );
}

function deleteInput(projectId: string, projectVersionId: string) {
  return { projectId, projectVersionId, expectedRevision: 1, deletedAt: now };
}

async function openFixture(dialect: Dialect, schemaVersion?: "previous") {
  const directory = await mkdtemp(join(tmpdir(), "autoforge-structure-maintenance-"));
  let migrationsFolder = resolve("packages/db/drizzle", dialect);
  if (schemaVersion === "previous") {
    const prior = join(directory, "previous");
    await mkdir(prior);
    for (const name of (await readdir(migrationsFolder)).filter(
      (name) => name.endsWith(".sql") && name < migration,
    ))
      await copyFile(join(migrationsFolder, name), join(prior, name));
    migrationsFolder = prior;
  }
  const schema = `structure_maintenance_${randomUUID().replaceAll("-", "")}`;
  const admin =
    dialect === "postgresql" ? new Pool({ connectionString: postgresUrl!, max: 1 }) : undefined;
  let postgres: ReturnType<typeof createPostgresDatabase> | undefined;
  const sqlite =
    dialect === "sqlite"
      ? createSqliteDatabase({ databasePath: join(directory, "db.sqlite"), migrationsFolder })
      : undefined;
  if (admin) {
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(postgresUrl!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    postgres = createPostgresDatabase({
      connectionString: url.toString(),
      migrationsFolder,
      poolMax: 4,
    });
    await postgres.ready;
  }
  const structures = sqlite
    ? new SqliteProjectStructureRepository(sqlite)
    : new PostgresProjectStructureRepository(postgres!);
  const suites = sqlite
    ? new SqliteCaseSuiteRepository(sqlite)
    : new PostgresCaseSuiteRepository(postgres!);
  const batches = sqlite
    ? new SqliteRunBatchRepository(sqlite)
    : new PostgresRunBatchRepository(postgres!);
  const debug = sqlite
    ? new SqliteDdtDebugRepository(sqlite)
    : new PostgresDdtDebugRepository(postgres!);
  async function execute(statement: string, values: string[] = []): Promise<unknown[]> {
    if (sqlite) {
      const query = sqlite.client.prepare(statement);
      if (query.reader) return query.all(...values);
      query.run(...values);
      return [];
    }
    let index = 0;
    return (
      await postgres!.pool.query(
        statement.replaceAll("?", () => `$${++index}`),
        values,
      )
    ).rows;
  }
  return {
    directory,
    structures,
    suites,
    batches,
    debug,
    execute,
    async user() {
      const id = randomUUID();
      await execute(
        "INSERT INTO users(id,username,normalized_username,display_name,source,status,created_at,updated_at) VALUES (?,?,?,?,'local','active',?,?)",
        [id, id, id, id, now, now],
      );
      return id;
    },
    async project() {
      const id = randomUUID();
      await execute("INSERT INTO projects(id,name,slug,created_at,updated_at) VALUES (?,?,?,?,?)", [
        id,
        id,
        id,
        now,
        now,
      ]);
      return {
        id,
        version: (name: string) =>
          structures.createVersion({
            id: randomUUID(),
            projectId: id,
            name,
            normalizedName: name.toLowerCase(),
            recordedAt: now,
          }),
        stage: (projectVersionId: string, name: string) =>
          structures.createStage({
            id: randomUUID(),
            projectId: id,
            projectVersionId,
            name,
            normalizedName: name.toLowerCase(),
            description: "Stage description",
            recordedAt: now,
          }),
      };
    },
    async migrate(folder: string) {
      if (sqlite) runSqliteMigrations(sqlite.client, folder);
      else await runPostgresMigrations(postgres!.pool, folder);
    },
    async close() {
      sqlite?.close();
      await postgres?.close();
      if (admin) {
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
      }
      await rm(directory, { recursive: true, force: true });
    },
  };
}
