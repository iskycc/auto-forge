import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { seedLargeExecutionOverview } from "./fixtures/large-execution-overview";

const projectId = "00000000-0000-7000-8000-000000000001";
const timestamp = "2026-09-22T00:00:00.000Z";

for (const dialect of ["sqlite", "postgresql"] as const) {
  describe.skipIf(dialect === "postgresql" && !process.env.AUTOFORGE_TEST_POSTGRES_URL)(
    `${dialect} quality insight upgrade`,
    () => {
      it("preserves old facts and snapshots, rolls back failure, and installs the bounded scan indexes", async () => {
        const directory = await mkdtemp(resolve(tmpdir(), "quality-upgrade-"));
        const sqlite =
          dialect === "sqlite" ? new Database(resolve(directory, "db.sqlite")) : undefined;
        const pg = sqlite
          ? undefined
          : new Client({ connectionString: process.env.AUTOFORGE_TEST_POSTGRES_URL });
        const schema = `quality_upgrade_${randomUUID().replaceAll("-", "")}`;
        const execute = async (sql: string) => {
          if (sqlite) sqlite.exec(sql);
          else await pg!.query(sql);
        };
        const rows = async (sql: string) =>
          sqlite ? sqlite.prepare(sql).all() : (await pg!.query(sql)).rows;
        const indexQuery = sqlite
          ? "SELECT name FROM sqlite_schema WHERE type='index' AND name LIKE 'analytics_facts_insight_%' ORDER BY name"
          : "SELECT indexname AS name FROM pg_indexes WHERE schemaname=current_schema() AND indexname LIKE 'analytics_facts_insight_%' ORDER BY indexname";
        try {
          if (pg) {
            await pg.connect();
            await pg.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
          }
          const folder = resolve("packages/db/drizzle", dialect);
          const files = (await readdir(folder)).filter((file) => file.endsWith(".sql")).sort();
          const firstNew =
            dialect === "sqlite" ? "0121_analytics_fact_pending.sql" : "0122_quality_insights.sql";
          for (const file of files.filter((name) => name < firstNew))
            await execute(await readFile(resolve(folder, file), "utf8"));
          await seedLargeExecutionOverview(execute, {
            dialect: dialect === "sqlite" ? "sqlite" : "postgres",
            batchId: "upgrade-batch",
            runnerId: "upgrade-runner",
            suiteId: "upgrade-suite",
            projectId,
            caseCount: 2,
            roundCount: 1,
            recordedAt: timestamp,
          });
          await execute(`INSERT INTO analytics_facts(attempt_id,project_id,batch_id,run_id,suite_id,case_definition_id,case_version,runner_id,outcome,passed,completed_at,schema_version)
            SELECT a.id,b.project_id,b.id,r.id,b.suite_id,r.case_definition_id,1,a.runner_id,'succeeded',1,a.finished_at,4
            FROM run_attempts a JOIN execution_runs r ON r.id=a.execution_run_id JOIN run_batches b ON b.id=r.batch_id WHERE r.id='upgrade-batch-run-1';
            INSERT INTO read_model_snapshots(id,project_id,query_json,payload_json,generation,generated_at,accessed_at,refresh_after,generated_revision)
            VALUES ('upgrade-snapshot','${projectId}','{"kind":"dashboard"}','{"value":42}','old-generation','${timestamp}','${timestamp}','${timestamp}',0);`);
          const facts = await rows(
            "SELECT attempt_id,passed,schema_version FROM analytics_facts ORDER BY attempt_id",
          );
          const oldSnapshot = await rows(
            "SELECT generation,payload_json FROM read_model_snapshots WHERE id='upgrade-snapshot'",
          );
          const ddl = (
            await Promise.all(
              files
                .filter((name) => name >= firstNew)
                .map((file) => readFile(resolve(folder, file), "utf8")),
            )
          ).join("\n");
          await execute("BEGIN");
          await expect(
            execute(ddl + "\nSELECT * FROM missing_quality_upgrade_fixture;"),
          ).rejects.toThrow();
          await execute("ROLLBACK");
          expect(await rows(indexQuery)).toEqual([]);
          expect(
            await rows(
              "SELECT attempt_id,passed,schema_version FROM analytics_facts ORDER BY attempt_id",
            ),
          ).toEqual(facts);
          await execute("BEGIN");
          await execute(ddl);
          await execute("COMMIT");
          expect(await rows(indexQuery)).toEqual(
            ["case", "duration", "failure", "time"].map((name) => ({
              name: `analytics_facts_insight_${name}_idx`,
            })),
          );
          expect(
            await rows(
              "SELECT attempt_id,passed,schema_version FROM analytics_facts ORDER BY attempt_id",
            ),
          ).toEqual(facts);
          expect(
            await rows(
              "SELECT generation,payload_json FROM read_model_snapshots WHERE id='upgrade-snapshot'",
            ),
          ).toEqual(oldSnapshot);
          expect(
            await rows(
              "SELECT progress_json FROM read_model_snapshots WHERE id='upgrade-snapshot'",
            ),
          ).toEqual([{ progress_json: null }]);
          await execute(`INSERT INTO run_attempts(id,execution_run_id,runner_id,attempt_number,status,outcome,scheduling_score,created_at,finished_at)
            VALUES ('post-upgrade-attempt','upgrade-batch-run-2','upgrade-runner',2,'succeeded','succeeded',1,'${timestamp}','${timestamp}')`);
          expect(
            await rows(
              "SELECT attempt_id FROM analytics_fact_pending WHERE attempt_id='post-upgrade-attempt'",
            ),
          ).toEqual([{ attempt_id: "post-upgrade-attempt" }]);
        } finally {
          sqlite?.close();
          if (pg) {
            try {
              await pg.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
            } finally {
              await pg.end();
            }
          }
          await rm(directory, { recursive: true, force: true });
        }
      }, 60_000);
    },
  );
}
