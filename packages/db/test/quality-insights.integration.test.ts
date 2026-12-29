import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import type { PlatformOperationsRepository } from "@autoforge/application";
import { qualityInsightSnapshotSchema, type QualityInsightProgress } from "@autoforge/contracts";
import { createSqliteDatabase } from "../src/database";
import { createPostgresDatabase } from "../src/postgres-database";
import { PostgresPlatformOperationsRepository } from "../src/postgres-platform-operations";
import { SqlitePlatformOperationsRepository } from "../src/sqlite-platform-operations";
import { QUALITY_INSIGHT_WINDOW } from "../src/quality-insight";
import { QUALITY_FIXTURE_TIME, seedQualityInsights } from "./fixtures/quality-insights";

const projectId = "00000000-0000-7000-8000-000000000001";
const projectVersionId = "quality-version";
const testStageId = "quality-stage";

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !process.env.AUTOFORGE_TEST_POSTGRES_URL)(
    `${dialect} streamed quality insights`,
    () => {
      it("calculates exact metrics, top failures and unstable cases across many windows with a consistent read snapshot", async () => {
        const database = await openFixture(dialect);
        try {
          await database.execute(`INSERT INTO project_versions(id,project_id,name,normalized_name,created_at,updated_at)
            VALUES ('${projectVersionId}','${projectId}','Quality','quality','${QUALITY_FIXTURE_TIME}','${QUALITY_FIXTURE_TIME}');
            INSERT INTO test_stages(id,project_id,project_version_id,name,normalized_name,position,created_at,updated_at)
            VALUES ('${testStageId}','${projectId}','${projectVersionId}','Regression','regression',0,'${QUALITY_FIXTURE_TIME}','${QUALITY_FIXTURE_TIME}');`);
          const caseCount = 26_001;
          const seeded = await seedQualityInsights(database.execute, {
            dialect,
            projectId,
            projectVersionId,
            testStageId,
            prefix: "quality",
            caseCount,
          });
          await database.execute(
            `INSERT INTO analytics_fact_backfill(schema_version,finished) VALUES (4,TRUE)`,
          );

          const progress: QualityInsightProgress[] = [];
          const input = {
            projectId,
            filter: { suiteId: seeded.suiteId, projectVersionId, testStageId },
            generatedAt: QUALITY_FIXTURE_TIME,
          };
          let changed = false;
          const overview = qualityInsightSnapshotSchema.parse(
            await database.repository.readQualityInsight({
              ...input,
              section: "overview",
              reportProgress: async (entry) => {
                progress.push(entry);
                if (!changed && entry.phase === "overview" && entry.scanned > 0) {
                  changed = true;
                  await database.execute(
                    `UPDATE analytics_facts SET passed=7,duration_ms=9000 WHERE attempt_id='${seeded.passedAttempt}'`,
                  );
                }
              },
            }),
          );
          expect(changed).toBe(true);
          expect(overview.factCoverage).toEqual({ historicalComplete: true, pending: false });
          expect(overview.summary).toMatchObject({
            sampleCount: seeded.sampleCount,
            passed: caseCount,
            failed: caseCount * 4 - 1,
            durationP50Ms: 300,
            durationP95Ms: 500,
          });
          expect(overview.summary.trend).toEqual([
            {
              bucket: QUALITY_FIXTURE_TIME,
              total: seeded.sampleCount,
              passed: caseCount,
              failed: caseCount * 4 - 1,
              skipped: 0,
            },
          ]);
          expect(progress.some((entry) => entry.phase === "duration")).toBe(true);
          expect(progress.filter((entry) => entry.phase === "overview").at(-1)?.matched).toBe(
            seeded.sampleCount,
          );
          for (let index = 1; index < progress.length; index++) {
            const before = progress[index - 1]!;
            const after = progress[index]!;
            if (before.phase === after.phase)
              expect(after.scanned - before.scanned).toBeLessThanOrEqual(QUALITY_INSIGHT_WINDOW);
          }

          const reportProgress = async () => {};
          const filtered = await database.repository.readQualityInsight({
            ...input,
            section: "overview",
            filter: { ...input.filter, tag: "selected" },
            reportProgress,
          });
          expect(filtered.summary).toMatchObject({
            sampleCount: 9,
            passed: 8,
            failed: 7,
            durationP95Ms: 9000,
          });
          const failures = qualityInsightSnapshotSchema.parse(
            await database.repository.readQualityInsight({
              ...input,
              section: "failures",
              reportProgress,
            }),
          );
          expect(failures.summary.failures).toEqual([
            {
              signature: "Payment status mismatch",
              count: caseCount * 4 - 1,
              lastSeenAt: "2026-09-22T01:00:00.000Z",
              resultCode: "TESTNG_ASSERTIONS_FAILED",
              description: "长堆栈".repeat(1_800).slice(0, 4_096),
            },
          ]);
          const flaky = await database.repository.readQualityInsight({
            ...input,
            section: "flaky",
            reportProgress,
          });
          expect(flaky.summary.flakyCases).toHaveLength(20);
          expect(
            flaky.summary.flakyCases.every(
              (item) => item.samples === 5 && item.passed === 1 && item.failed === 4,
            ),
          ).toBe(true);
          const tagged = await database.repository.readQualityInsight({
            ...input,
            section: "flaky",
            filter: { ...input.filter, tag: "selected" },
            reportProgress,
          });
          expect(tagged.summary.flakyCases).toMatchObject([
            { caseDefinitionId: "quality-batch-case-2", samples: 5 },
          ]);
          const empty = await database.repository.readQualityInsight({
            ...input,
            section: "overview",
            filter: { ...input.filter, completedAfter: "2026-09-23T00:00:00.000Z" },
            reportProgress,
          });
          expect(empty.summary.sampleCount).toBe(0);
          const otherVersion = await database.repository.readQualityInsight({
            ...input,
            section: "overview",
            filter: { ...input.filter, projectVersionId: "different-version" },
            reportProgress,
          });
          expect(otherVersion.summary.sampleCount).toBe(0);
        } finally {
          await database.close();
        }
      }, 180_000);
    },
  );
}

async function openFixture(dialect: "sqlite" | "postgres"): Promise<{
  repository: PlatformOperationsRepository;
  execute: (sql: string) => Promise<void>;
  close: () => Promise<void>;
}> {
  if (dialect === "sqlite") {
    const directory = await mkdtemp(resolve(tmpdir(), "quality-insight-"));
    const handle = createSqliteDatabase({
      databasePath: resolve(directory, "platform.sqlite"),
      migrationsFolder: resolve("packages/db/drizzle/sqlite"),
    });
    return {
      repository: new SqlitePlatformOperationsRepository(handle),
      execute: async (sql) => {
        handle.client.exec(sql);
      },
      close: async () => {
        handle.close();
        await rm(directory, { recursive: true, force: true });
      },
    };
  }
  const schema = `quality_insight_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: process.env.AUTOFORGE_TEST_POSTGRES_URL, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(process.env.AUTOFORGE_TEST_POSTGRES_URL!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const handle = createPostgresDatabase({
    connectionString: url.toString(),
    migrationsFolder: resolve("packages/db/drizzle/postgresql"),
    poolMax: 3,
    statementTimeoutMs: 2_000,
    lockTimeoutMs: 50,
  });
  await handle.ready;
  const writer = await handle.pool.connect();
  await writer.query("SET statement_timeout=0");
  return {
    repository: new PostgresPlatformOperationsRepository(handle),
    execute: async (sql) => {
      await writer.query(sql);
    },
    close: async () => {
      writer.release();
      await handle.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}
