import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { runPostgresMigrations } from "../src/postgres-database";
import { preparePostgresQualityInsightIndexes } from "../src/postgres-quality-insight-indexes";
import type { QualityInsightProgress } from "@autoforge/contracts";
import { migratePostgresDatabase } from "../../../apps/web/src/lib/migrate-database";

const connectionString = process.env.AUTOFORGE_TEST_POSTGRES_URL;
const migrationsFolder = resolve("packages/db/drizzle/postgresql");
const qualityMigration = "0122_quality_insights.sql";

describe.skipIf(!connectionString)("PostgreSQL quality insight startup", () => {
  it.each(["runtime", "migration command"] as const)(
    "%s upgrades the schema and releases the migration lock while facts are being written",
    async (entry) => {
      const fixture = await previousSchema();
      const writer = await fixture.pool.connect();
      try {
        await writer.query("BEGIN");
        // Compatible with ordinary fact publication, but incompatible with the
        // non-concurrent CREATE INDEX statements shipped in v1.25.21.
        await writer.query("LOCK TABLE analytics_facts IN ROW EXCLUSIVE MODE");
        await expect(
          entry === "runtime"
            ? runPostgresMigrations(fixture.pool, migrationsFolder, {
                statementTimeoutMs: 2_000,
                lockTimeoutMs: 250,
              })
            : migratePostgresDatabase(fixture.url, migrationsFolder),
        ).resolves.toBeUndefined();
        expect(
          (await fixture.pool.query("SELECT progress_json FROM read_model_snapshots LIMIT 1")).rows,
        ).toEqual([]);
        expect(
          (
            await fixture.pool.query("SELECT name FROM _autoforge_migrations WHERE name=$1", [
              qualityMigration,
            ])
          ).rows,
        ).toEqual([{ name: qualityMigration }]);
        expect(
          (
            await fixture.pool.query(
              "SELECT pg_try_advisory_xact_lock(hashtext('autoforge_migrations')) AS acquired",
            )
          ).rows,
        ).toEqual([{ acquired: true }]);
        expect(await indexStates(fixture.pool)).toEqual([]);
        // Other runtime pools can attach to the current schema even while the
        // migration advisory lock is owned by another session.
        await writer.query("SELECT pg_advisory_xact_lock(hashtext('autoforge_migrations'))");
        await expect(
          runPostgresMigrations(fixture.pool, migrationsFolder, {
            statementTimeoutMs: 2_000,
            lockTimeoutMs: 250,
          }),
        ).resolves.toBeUndefined();
      } finally {
        await writer.query("ROLLBACK");
        writer.release();
        await fixture.close();
      }
    },
    30_000,
  );

  it("keeps an existing v1.25.21 migration and its valid indexes compatible", async () => {
    const fixture = await previousSchema();
    const sql = await readFile(resolve(migrationsFolder, qualityMigration), "utf8");
    const digest = createHash("sha256").update(sql).digest("hex");
    try {
      // Replay the exact published v1.25.21 DDL and migration history.
      await fixture.pool.query(sql);
      await fixture.pool.query(
        "INSERT INTO _autoforge_migrations(name,sha256,applied_at) VALUES ($1,$2,$3)",
        [qualityMigration, digest, new Date().toISOString()],
      );
      const before = await indexStates(fixture.pool);
      expect(before).toHaveLength(4);
      expect(before.every((index) => index.valid)).toBe(true);
      await runPostgresMigrations(fixture.pool, migrationsFolder);
      const progress: QualityInsightProgress[] = [];
      await preparePostgresQualityInsightIndexes(fixture.pool, "overview", async (entry) => {
        progress.push(entry);
      });
      expect(progress).toEqual([]);
      expect(await indexStates(fixture.pool)).toEqual(before);
      expect(
        (
          await fixture.pool.query("SELECT sha256 FROM _autoforge_migrations WHERE name=$1", [
            qualityMigration,
          ])
        ).rows,
      ).toEqual([{ sha256: digest }]);
    } finally {
      await fixture.close();
    }
  }, 30_000);

  it("builds requested indexes online while ordinary fact writes and reads remain available", async () => {
    const fixture = await previousSchema();
    await runPostgresMigrations(fixture.pool, migrationsFolder);
    const writer = await fixture.pool.connect();
    let building: Promise<void> | undefined;
    const progress: QualityInsightProgress[] = [];
    try {
      await writer.query("BEGIN");
      await writer.query("LOCK TABLE analytics_facts IN ROW EXCLUSIVE MODE");
      building = preparePostgresQualityInsightIndexes(fixture.pool, "overview", async (entry) => {
        progress.push(entry);
      });
      // Observe a real PostgreSQL concurrent index waiting for the writer.
      await vi.waitFor(
        async () => {
          expect(
            (
              await fixture.pool.query(
                "SELECT phase FROM pg_stat_progress_create_index WHERE relid='analytics_facts'::regclass",
              )
            ).rows,
          ).toEqual([
            expect.objectContaining({ phase: expect.stringContaining("waiting for writers") }),
          ]);
        },
        { timeout: 4_000, interval: 50 },
      );
      const ordinary = await fixture.pool.connect();
      try {
        await ordinary.query("BEGIN");
        await ordinary.query("SET LOCAL lock_timeout='250ms'");
        await ordinary.query(
          "UPDATE analytics_facts SET passed=passed WHERE attempt_id='ordinary-fact'",
        );
        expect(
          (await ordinary.query("SELECT COUNT(*)::integer AS count FROM analytics_facts")).rows,
        ).toEqual([{ count: 0 }]);
        await ordinary.query("COMMIT");
      } finally {
        await ordinary.query("ROLLBACK");
        ordinary.release();
      }
      await writer.query("ROLLBACK");
      await building;
      expect(progress).toContainEqual({ phase: "indexes", scanned: 0, matched: 0, total: 2 });
      expect(progress).toContainEqual({ phase: "indexes", scanned: 1, matched: 1, total: 2 });
      expect(await indexStates(fixture.pool)).toEqual([
        expect.objectContaining({ name: "analytics_facts_insight_duration_idx", valid: true }),
        expect.objectContaining({ name: "analytics_facts_insight_time_idx", valid: true }),
      ]);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
      await building?.catch(() => undefined);
      await fixture.close();
    }
  }, 30_000);

  it("repairs an invalid interrupted index and serializes concurrent index preparation", async () => {
    const fixture = await previousSchema();
    await runPostgresMigrations(fixture.pool, migrationsFolder);
    const writer = await fixture.pool.connect();
    const interrupted = await fixture.pool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("LOCK TABLE analytics_facts IN ROW EXCLUSIVE MODE");
      await interrupted.query("SET lock_timeout='250ms'");
      await expect(
        interrupted.query(
          "CREATE INDEX CONCURRENTLY analytics_facts_insight_failure_idx ON analytics_facts(project_id,failure_signature,attempt_id) WHERE failure_signature IS NOT NULL",
        ),
      ).rejects.toMatchObject({ code: "55P03" });
      expect(await indexStates(fixture.pool)).toEqual([
        expect.objectContaining({ name: "analytics_facts_insight_failure_idx", valid: false }),
      ]);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
      interrupted.release(true);
    }
    try {
      await Promise.all(
        (["failures", "overview", "flaky"] as const).map((section) =>
          preparePostgresQualityInsightIndexes(fixture.pool, section, async () => {}),
        ),
      );
      expect((await indexStates(fixture.pool)).map((index) => [index.name, index.valid])).toEqual([
        ["analytics_facts_insight_case_idx", true],
        ["analytics_facts_insight_duration_idx", true],
        ["analytics_facts_insight_failure_idx", true],
        ["analytics_facts_insight_time_idx", true],
      ]);
    } finally {
      await fixture.close();
    }
  }, 30_000);

  it("releases the online build connection on Worker deferral and resumes on the next request", async () => {
    const fixture = await previousSchema();
    const writer = await fixture.pool.connect();
    try {
      await runPostgresMigrations(fixture.pool, migrationsFolder);
      await writer.query("BEGIN");
      await writer.query("LOCK TABLE analytics_facts IN ROW EXCLUSIVE MODE");
      let reports = 0;
      await expect(
        preparePostgresQualityInsightIndexes(fixture.pool, "failures", async () => {
          if (++reports > 1) throw new Error("fixture Worker stopped");
        }),
      ).rejects.toThrow("fixture Worker stopped");
      await writer.query("ROLLBACK");
      await preparePostgresQualityInsightIndexes(fixture.pool, "failures", async () => {});
      expect(await indexStates(fixture.pool)).toEqual([
        expect.objectContaining({ name: "analytics_facts_insight_failure_idx", valid: true }),
      ]);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
      await fixture.close();
    }
  }, 30_000);
});

async function indexStates(pool: Pool) {
  return (
    await pool.query<{
      name: string;
      valid: boolean;
      oid: string;
    }>(`SELECT c.relname AS name,i.indisvalid AS valid,c.oid::text AS oid
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
    WHERE i.indrelid='analytics_facts'::regclass AND c.relname LIKE 'analytics_facts_insight_%' ORDER BY c.relname`)
  ).rows;
}

async function previousSchema() {
  const directory = await mkdtemp(resolve(tmpdir(), "quality-startup-upgrade-"));
  const schema = `quality_startup_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(connectionString!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: url.toString(), max: 4 });
  try {
    for (const file of (await readdir(migrationsFolder)).filter(
      (name) => /^\d+_.+\.sql$/u.test(name) && name < qualityMigration,
    ))
      await copyFile(resolve(migrationsFolder, file), resolve(directory, file));
    await runPostgresMigrations(pool, directory);
    return {
      pool,
      url: url.toString(),
      close: async () => {
        await pool.end();
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
