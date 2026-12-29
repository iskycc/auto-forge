import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { ReadModelQuery } from "@autoforge/contracts";
import {
  ReadModelSnapshotService,
  ReadModelSnapshotWorker,
  readModelKey,
} from "@autoforge/application";
import { createSqliteDatabase } from "../src/database";
import { createPostgresDatabase } from "../src/postgres-database";
import { SqliteReadModelSnapshotRepository } from "../src/sqlite-read-model-snapshots";
import { PostgresReadModelSnapshotRepository } from "../src/postgres-read-model-snapshots";

const now = "2026-09-05T00:00:00.000Z";
const later = "2026-09-05T00:01:00.000Z";
const projectId = "00000000-0000-7000-8000-000000000001";

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !process.env.AUTOFORGE_TEST_POSTGRES_URL)(
    `${dialect} background read model snapshots`,
    // Each isolated fixture applies the full migration history before checking snapshot behavior.
    { timeout: 30_000 },
    () => {
      it("publishes quality sections independently, reports real progress and refreshes only requested sections", async () => {
        const harness = await database(dialect);
        const overview = {
          kind: "quality_insight",
          projectId,
          projectVersionId: "quality-version",
          section: "overview",
          filter: {},
        } as const;
        const failures = { ...overview, section: "failures" } as const;
        const ordinary = { kind: "execution_overview", projectId, batchId: randomUUID() } as const;
        let currentTime = now;
        let buildNumber = 0;
        const clock = { now: () => new Date(currentTime) };
        const service = new ReadModelSnapshotService(harness.repository, clock);
        const worker = new ReadModelSnapshotWorker(
          harness.repository,
          async (query, _, reportProgress) => {
            if (query.kind === "quality_insight") {
              const progress = { phase: query.section, scanned: 2_000, matched: 1_900 } as const;
              await reportProgress!(progress);
              expect((await service.inspect(readModelKey(query)))?.status.progress).toEqual(
                progress,
              );
              await service.requestQualityRefresh(readModelKey(query));
            }
            return { buildNumber: ++buildNumber };
          },
          clock,
          { next: randomUUID },
          (error) => {
            throw error;
          },
        );
        try {
          await service.read(overview);
          await service.read(failures);
          await service.read(ordinary);
          expect(await worker.refreshOne("standard")).toBe(true);
          expect(await service.read(ordinary)).toMatchObject({ state: "ready" });
          expect(await worker.refreshOne("standard")).toBe(false);
          expect(await worker.refreshOne("quality")).toBe(true);
          const first = await service.read(overview);
          expect(first).toMatchObject({ state: "ready", payload: { buildNumber: 2 } });
          expect(await service.read(failures)).toMatchObject({
            state: "pending",
            generation: null,
          });
          expect(await worker.refreshOne("quality")).toBe(true);

          currentTime = later;
          await service.invalidate(projectId);
          expect(await worker.refreshOne("quality")).toBe(false);
          expect(await service.read(overview)).toMatchObject({
            state: "ready",
            generation: first.generation,
          });
          await service.requestQualityRefresh(first.id);
          await service.requestQualityRefresh(first.id);
          expect(await service.read(overview)).toMatchObject({
            state: "stale",
            generation: first.generation,
            payload: { buildNumber: 2 },
          });
          expect(await service.read(failures)).toMatchObject({
            state: "ready",
            payload: { buildNumber: 3 },
          });
          expect(await worker.refreshOne("quality")).toBe(true);
          expect(await worker.refreshOne("quality")).toBe(false);
          expect(await service.read(overview)).toMatchObject({
            state: "ready",
            payload: { buildNumber: 4 },
          });
          expect((await service.read(overview)).status.progress).toBeUndefined();
        } finally {
          await harness.close();
        }
      });

      it("shares the generation budget per batch while independent batches still progress", async () => {
        const harness = await database(dialect);
        const batchId = randomUUID();
        const otherBatchId = randomUUID();
        const queries: ReadModelQuery[] = [
          { kind: "execution_overview", projectId, batchId },
          {
            kind: "execution_case_page",
            projectId,
            batchId,
            filter: {
              scope: "summary",
              sort: "name",
              direction: "asc",
              offset: 0,
              limit: 10,
            },
          },
          { kind: "execution_overview", projectId, batchId: otherBatchId },
        ];
        try {
          for (const query of queries)
            await harness.repository.request(readModelKey(query), query, now);
          const leases = await Promise.all([
            harness.repository.claim(now, later, randomUUID()),
            harness.repository.claim(now, later, randomUUID()),
          ]);
          expect(leases.every(Boolean)).toBe(true);
          expect(
            new Set(
              leases.map((lease) => ("batchId" in lease!.query ? lease!.query.batchId : undefined)),
            ),
          ).toEqual(new Set([batchId, otherBatchId]));
          expect(await harness.repository.claim(now, later, randomUUID())).toBeNull();
          expect(
            await harness.repository.claim(now, later, randomUUID(), { onlyPageBlocking: true }),
          ).toBeNull();
          const released = leases.find(
            (lease) => lease && "batchId" in lease.query && lease.query.batchId === batchId,
          )!;
          expect(await harness.repository.complete(released, { value: 1 }, now, later)).toBe(true);
          const next = (await harness.repository.claim(now, later, randomUUID()))!;
          expect(next).not.toBeNull();
          expect(next.id).not.toBe(released.id);
          expect("batchId" in next.query && next.query.batchId).toBe(
            "batchId" in released.query && released.query.batchId,
          );
          await harness.repository.fail(next, now, { deferred: true });
          expect(await harness.repository.claim(now, later, randomUUID())).not.toBeNull();
          const expired = await harness.repository.claim(
            later,
            "2026-09-05T00:02:00.000Z",
            randomUUID(),
          );
          expect(expired).not.toBeNull();
        } finally {
          await harness.close();
        }
      });

      it("refreshes viewed live execution results while regular background work is deferred", async () => {
        const harness = await database(dialect);
        const batchId = randomUUID();
        const overview = { kind: "execution_overview", projectId, batchId } as const;
        const cases = {
          kind: "execution_case_page",
          projectId,
          batchId,
          filter: { scope: "summary", sort: "none", direction: "asc", offset: 0, limit: 50 },
        } as const;
        const unattended = { ...overview, batchId: randomUUID() };
        let currentTime = now;
        const clock = { now: () => new Date(currentTime) };
        const service = new ReadModelSnapshotService(harness.repository, clock);
        let passed = 0;
        let regularBudget = true;
        let pageBudget = true;
        const worker = new ReadModelSnapshotWorker(
          harness.repository,
          async () => ({ passed }),
          clock,
          { next: randomUUID },
          (error) => {
            throw error;
          },
          () => regularBudget,
          () => pageBudget,
        );
        try {
          for (const query of [overview, cases, unattended]) {
            await service.read(query);
            expect(await worker.refreshOne()).toBe(true);
          }
          regularBudget = false;
          pageBudget = false;
          currentTime = later;
          passed = 2;
          const readers = await Promise.all([service.read(overview), service.read(overview)]);
          for (const result of readers) {
            expect(result).toMatchObject({ state: "stale", payload: { passed: 0 } });
          }
          expect(readers.some((result) => !result.synchronized)).toBe(true);
          expect((await harness.repository.get(readModelKey(overview)))?.requestedRevision).toBe(1);
          expect(await service.read(cases)).toMatchObject({ state: "stale", synchronized: false });
          expect(await worker.refreshOne()).toBe(false);

          pageBudget = true;
          expect(await worker.refreshOne()).toBe(true);
          expect(await worker.refreshOne()).toBe(true);
          expect(await worker.refreshOne()).toBe(false);
          for (const query of [overview, cases]) {
            expect(await service.read(query)).toMatchObject({
              state: "ready",
              synchronized: true,
              payload: { passed: 2 },
            });
          }
          expect(await harness.repository.get(readModelKey(unattended))).toMatchObject({
            requestedRevision: 0,
            payload: { passed: 0 },
          });
        } finally {
          await harness.close();
        }
      });

      it("admits explicitly invalidated JSON readers under pressure while periodic statistics remain deferred", async () => {
        const harness = await database(dialect);
        try {
          const service = new ReadModelSnapshotService(harness.repository, {
            now: () => new Date(now),
          });
          const queries: ReadModelQuery[] = [
            {
              kind: "case_directory",
              projectId,
              projectVersionId: randomUUID(),
              testStageId: randomUUID(),
              tree: true,
            },
            { kind: "suite_directory", projectId, suiteId: randomUUID(), tree: true },
            { kind: "source_directory", projectId, sourceId: randomUUID() },
            {
              kind: "execution_case_page",
              projectId,
              batchId: randomUUID(),
              filter: { scope: "all", sort: "none", direction: "asc", offset: 0, limit: 50 },
            },
            { kind: "execution_overview", projectId, batchId: randomUUID() },
            {
              kind: "batch_counters",
              projectId,
              batches: [{ id: randomUUID(), projectId }],
            },
            {
              kind: "ddt_dashboard",
              projectId,
              projectVersionId: randomUUID(),
              testStageId: randomUUID(),
            },
            { kind: "analytics_scope", projectId, filter: {} },
            {
              kind: "batch_comparison",
              projectId,
              leftBatchId: randomUUID(),
              rightBatchId: randomUUID(),
            },
            { kind: "analysis_batches", projectId, view: "started", limit: 50 },
            { kind: "analysis_batch", projectId, batchId: randomUUID() },
            { kind: "analysis_statistics", projectId, batchId: randomUUID(), limit: 50 },
            { kind: "dashboard", projectId, projectVersionId: randomUUID(), timeZone: "UTC" },
          ];
          for (const query of queries) {
            const snapshot = await service.read(query);
            const lease = (await harness.repository.claim(now, later, randomUUID()))!;
            expect(lease.id).toBe(snapshot.id);
            await harness.repository.complete(lease, { marker: query.kind }, now, now);
          }
          const published: string[] = [];
          const worker = new ReadModelSnapshotWorker(
            harness.repository,
            async (query) => {
              published.push(query.kind);
              return { marker: query.kind };
            },
            { now: () => new Date(now) },
            { next: randomUUID },
            () => {},
            () => false,
            () => true,
          );
          expect(await worker.refreshOne()).toBe(false);
          await service.invalidate(projectId);
          for (let remainingQueries = queries.length - 1; remainingQueries > 0; remainingQueries--)
            expect(await worker.refreshOne()).toBe(true);
          expect(await worker.refreshOne()).toBe(false);
          expect(published.sort()).toEqual([
            "analysis_batch",
            "analysis_batches",
            "analysis_statistics",
            "analytics_scope",
            "batch_comparison",
            "batch_counters",
            "case_directory",
            "ddt_dashboard",
            "execution_case_page",
            "execution_overview",
            "source_directory",
            "suite_directory",
          ]);
          for (const query of queries.slice(0, -1))
            expect((await service.read(query)).synchronized).toBe(true);
          expect((await service.read(queries.at(-1)!)).synchronized).toBe(false);
        } finally {
          await harness.close();
        }
      });
      it("retains the last published snapshot through repeated resource deferrals and still retries", async () => {
        const harness = await database(dialect);
        const query: ReadModelQuery = {
          kind: "dashboard",
          projectId,
          projectVersionId: randomUUID(),
          timeZone: "UTC",
        };
        const id = readModelKey(query);
        try {
          await harness.repository.request(id, query, now);
          const initial = (await harness.repository.claim(now, later, "initial"))!;
          expect(await harness.repository.complete(initial, { value: "usable" }, now, now)).toBe(
            true,
          );
          expect(
            await harness.repository.claim(now, later, "initial-only", {
              onlyPageBlocking: true,
            }),
          ).toBeNull();
          for (let retry = 0; retry < 8; retry++) {
            const lease = await harness.repository.claim(now, later, `retry-${retry}`);
            expect(lease).not.toBeNull();
            await harness.repository.fail(lease!, now, { deferred: true });
          }
          expect(await harness.repository.get(id)).toMatchObject({
            failed: false,
            payload: { value: "usable" },
          });
          const recovered = (await harness.repository.claim(now, later, "recovered"))!;
          expect(await harness.repository.complete(recovered, { value: "fresh" }, now, later)).toBe(
            true,
          );
        } finally {
          await harness.close();
        }
      });
      it("reads recently accessed snapshots without acquiring write access and renews idle interest", async () => {
        const harness = await database(dialect);
        const query: ReadModelQuery = {
          kind: "dashboard",
          projectId,
          projectVersionId: randomUUID(),
          timeZone: "UTC",
        };
        const id = readModelKey(query);
        try {
          const initial = await harness.repository.request(id, query, now);
          await harness.repository.invalidate(projectId, now);
          await harness.execute(
            dialect === "sqlite"
              ? `CREATE TRIGGER reject_snapshot_insert BEFORE INSERT ON read_model_snapshots BEGIN SELECT RAISE(ABORT,'unexpected snapshot write'); END;
                 CREATE TRIGGER reject_snapshot_update BEFORE UPDATE ON read_model_snapshots BEGIN SELECT RAISE(ABORT,'unexpected snapshot write'); END;`
              : `CREATE FUNCTION reject_snapshot_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'unexpected snapshot write'; END $$;
                 CREATE TRIGGER reject_snapshot_write BEFORE INSERT OR UPDATE ON read_model_snapshots FOR EACH ROW EXECUTE FUNCTION reject_snapshot_write();`,
          );
          expect(await harness.repository.request(id, query, now)).toMatchObject({
            requestedRevision: initial.requestedRevision + 1,
          });
          await harness.execute(
            dialect === "sqlite"
              ? "DROP TRIGGER reject_snapshot_insert; DROP TRIGGER reject_snapshot_update;"
              : "DROP TRIGGER reject_snapshot_write ON read_model_snapshots; DROP FUNCTION reject_snapshot_write();",
          );
          const resumedAt = "2026-09-05T00:06:00.000Z";
          await harness.repository.request(id, query, resumedAt);
          expect(
            await harness.repository.claim(resumedAt, "2026-09-05T00:07:00.000Z", "resumed"),
          ).toMatchObject({ id });
        } finally {
          await harness.close();
        }
      });

      it("upgrades an existing schema transactionally and recovers from a failed migration", async () => {
        const harness = await database(dialect);
        try {
          await harness.execute(
            "DROP TABLE read_model_snapshot_parts; DROP TABLE read_model_snapshots; DROP INDEX case_definitions_snapshot_page_idx;",
          );
          const migration = await readFile(
            resolve(
              import.meta.dirname,
              `../drizzle/${dialect === "sqlite" ? "sqlite/0064" : "postgresql/0063"}_read_model_snapshots.sql`,
            ),
            "utf8",
          );
          await harness.execute("BEGIN");
          await harness.execute(migration);
          await expect(
            harness.execute("SELECT * FROM intentionally_missing_migration_table"),
          ).rejects.toThrow();
          await harness.execute("ROLLBACK");
          await expect(harness.repository.get("missing")).rejects.toThrow();
          await harness.execute("BEGIN");
          await harness.execute(migration);
          await harness.execute("COMMIT");
          const query: ReadModelQuery = {
            kind: "dashboard",
            projectId,
            projectVersionId: "preserved-project",
            timeZone: "UTC",
          };
          expect(await harness.repository.request(readModelKey(query), query, now)).toMatchObject({
            payload: null,
          });
        } finally {
          await harness.close();
        }
      });

      it("upgrades bounded page indexes and rolls back an interrupted index migration", async () => {
        const harness = await database(dialect);
        try {
          const indexes = [
            "case_suite_items_member_page_idx",
            "case_suite_ddt_items_member_page_idx",
            "case_sources_object_page_idx",
            "case_suite_items_definition_idx",
            "ddt_deleted_cases_execution_class_idx",
          ];
          await harness.execute(indexes.map((index) => `DROP INDEX ${index}`).join(";"));
          const migration =
            (await readFile(
              resolve(
                import.meta.dirname,
                `../drizzle/${dialect === "sqlite" ? "sqlite/0065" : "postgresql/0064"}_bounded_page_indexes.sql`,
              ),
              "utf8",
            )) +
            (await readFile(
              resolve(
                import.meta.dirname,
                `../drizzle/${dialect === "sqlite" ? "sqlite/0066" : "postgresql/0065"}_case_reference_indexes.sql`,
              ),
              "utf8",
            ));
          await harness.execute("BEGIN");
          await harness.execute(migration);
          await expect(
            harness.execute("SELECT * FROM interrupted_page_index_upgrade"),
          ).rejects.toThrow();
          await harness.execute("ROLLBACK");
          await harness.execute("BEGIN");
          await harness.execute(migration);
          await harness.execute("COMMIT");
          // A second creation would succeed if the first publication had been lost.
          await expect(harness.execute(migration)).rejects.toThrow();
          await harness.execute("SELECT id FROM projects");
        } finally {
          await harness.close();
        }
      });

      it("never computes on read, persists warm results and preserves stale data during refresh", async () => {
        const harness = await database(dialect);
        const query: ReadModelQuery = {
          kind: "case_directory",
          projectId,
          projectVersionId: randomUUID(),
          testStageId: "stage",
        };
        let builds = 0;
        let currentTime = now;
        const clock = { now: () => new Date(currentTime) };
        const service = new ReadModelSnapshotService(harness.repository, clock);
        const errors: unknown[] = [];
        const worker = new ReadModelSnapshotWorker(
          harness.repository,
          async () => {
            builds += 1;
            return { caseCount: 100_000, partCount: 400 };
          },
          clock,
          { next: randomUUID },
          (error) => errors.push(error),
        );
        try {
          expect(await service.read(query)).toMatchObject({ state: "pending", payload: null });
          expect(builds).toBe(0);
          expect(await worker.refreshOne()).toBe(true);
          for (let index = 0; index < 5; index++)
            expect(await service.read(query)).toMatchObject({
              state: "ready",
              payload: { caseCount: 100_000 },
            });
          expect(builds).toBe(1);
          currentTime = later;
          expect(await service.read(query)).toMatchObject({
            state: "stale",
            payload: { caseCount: 100_000 },
          });
          expect(builds).toBe(1);
          expect(errors).toEqual([]);
        } finally {
          await harness.close();
        }
      });

      it("discards a concurrent edit without reporting a failed snapshot", async () => {
        const harness = await database(dialect);
        const query: ReadModelQuery = {
          kind: "case_directory",
          projectId,
          projectVersionId: "version",
          testStageId: "stage",
        };
        const clock = { now: () => new Date(now) };
        const errors: unknown[] = [];
        const service = new ReadModelSnapshotService(harness.repository, clock);
        const worker = new ReadModelSnapshotWorker(
          harness.repository,
          async (_query, writePart) => {
            await service.invalidate(projectId);
            await writePart(0, { items: [] });
            return {};
          },
          clock,
          { next: randomUUID },
          (error) => errors.push(error),
        );
        try {
          await service.read(query);
          await worker.refreshOne();
          expect(await service.read(query)).toMatchObject({ state: "pending", generation: null });
          expect(errors).toEqual([]);
        } finally {
          await harness.close();
        }
      });

      it("deduplicates concurrent refreshes and rejects an owner invalidated during a build", async () => {
        const harness = await database(dialect);
        const query: ReadModelQuery = {
          kind: "dashboard",
          projectId,
          projectVersionId: randomUUID(),
          timeZone: "UTC",
        };
        const id = readModelKey(query);
        try {
          await harness.repository.request(id, query, now);
          const claims = await Promise.all([
            harness.repository.claim(now, later, "owner-a"),
            harness.repository.claim(now, later, "owner-b"),
          ]);
          expect(claims.filter(Boolean)).toHaveLength(1);
          const lease = claims.find((entry) => entry !== null)!;
          await harness.repository.invalidate(projectId, now);
          expect(await harness.repository.complete(lease, { count: 1 }, now, later)).toBe(false);
          const next = await harness.repository.claim(now, later, "owner-next");
          expect(next).not.toBeNull();
          await harness.repository.putPart(next!, 0, { items: ["case-a"] });
          expect(await harness.repository.complete(next!, { count: 2 }, now, later)).toBe(true);
          expect(await harness.repository.getPart(id, "owner-next", 0)).toEqual({
            items: ["case-a"],
          });
          expect(await harness.repository.getPart(id, "owner-a", 0)).toBeNull();
        } finally {
          await harness.close();
        }
      });

      it("refuses expired publication, stops after five failures and allows an explicit retry", async () => {
        const harness = await database(dialect);
        const query: ReadModelQuery = {
          kind: "dashboard",
          projectId,
          projectVersionId: randomUUID(),
          timeZone: "UTC",
        };
        const id = readModelKey(query);
        try {
          await harness.repository.request(id, query, now);
          const expired = await harness.repository.claim(now, later, "expired");
          expect(await harness.repository.renew(expired!, later, "2026-09-05T00:03:00.000Z")).toBe(
            false,
          );
          expect(await harness.repository.complete(expired!, {}, later, later)).toBe(false);
          for (let index = 0; index < 5; index++) {
            const lease = await harness.repository.claim(
              later,
              "2026-09-05T00:03:00.000Z",
              `failure-${index}`,
            );
            expect(lease).not.toBeNull();
            await harness.repository.fail(lease!, later);
          }
          expect(await harness.repository.claim(later, later, "blocked")).toBeNull();
          await harness.repository.invalidate(projectId, later);
          expect(
            await harness.repository.claim(later, "2026-09-05T00:03:00.000Z", "retry"),
          ).not.toBeNull();
        } finally {
          await harness.close();
        }
      });

      it("keeps versions isolated, survives service recreation and removes abandoned chunks", async () => {
        const harness = await database(dialect);
        const query: ReadModelQuery = {
          kind: "dashboard",
          projectId,
          projectVersionId: "version-a",
          timeZone: "UTC",
        };
        const clock = { now: () => new Date(now) };
        try {
          const service = new ReadModelSnapshotService(harness.repository, clock);
          const first = await service.read(query);
          const lease = await harness.repository.claim(now, later, "generation-a");
          await harness.repository.putPart(lease!, 0, { count: 7 });
          await harness.repository.complete(lease!, { count: 7 }, now, later);
          expect(
            await new ReadModelSnapshotService(harness.repository, clock).read(query),
          ).toMatchObject({ payload: { count: 7 }, generation: "generation-a" });
          const different = await service.read({ ...query, projectVersionId: "version-b" });
          expect(different.id).not.toBe(first.id);
          expect(different.payload).toBeNull();
          expect(
            readModelKey({
              timeZone: "UTC",
              projectVersionId: "version-a",
              projectId,
              kind: "dashboard",
            }),
          ).toBe(first.id);
          await harness.repository.cleanup("2026-09-06T00:00:01.000Z", 25);
          expect(await harness.repository.get(first.id)).toBeNull();
          expect(await harness.repository.getPart(first.id, "generation-a", 0)).toBeNull();
        } finally {
          await harness.close();
        }
      });

      it("recovers expired leases and retains the previous snapshot when rebuilding fails", async () => {
        const harness = await database(dialect);
        const query: ReadModelQuery = {
          kind: "dashboard",
          projectId,
          projectVersionId: randomUUID(),
          timeZone: "UTC",
        };
        const id = readModelKey(query);
        try {
          await harness.repository.request(id, query, now);
          const lost = await harness.repository.claim(now, later, "lost");
          const recovered = await harness.repository.claim(
            later,
            "2026-09-05T00:02:00.000Z",
            "recovered",
          );
          expect(recovered).not.toBeNull();
          expect(await harness.repository.complete(lost!, {}, now, later)).toBe(false);
          expect(await harness.repository.complete(recovered!, { count: 3 }, later, later)).toBe(
            true,
          );
          const failing = await harness.repository.claim(
            later,
            "2026-09-05T00:02:00.000Z",
            "failing",
          );
          await harness.repository.fail(failing!, "2026-09-05T00:03:00.000Z");
          expect(await harness.repository.get(id)).toMatchObject({
            failed: true,
            payload: { count: 3 },
          });
        } finally {
          await harness.close();
        }
      });
    },
  );
}

async function database(dialect: "sqlite" | "postgres") {
  const directory = await mkdtemp(resolve(tmpdir(), "read-model-test-"));
  if (dialect === "sqlite") {
    const handle = createSqliteDatabase({
      databasePath: resolve(directory, "test.sqlite"),
      migrationsFolder: resolve(import.meta.dirname, "../drizzle/sqlite"),
    });
    return {
      repository: new SqliteReadModelSnapshotRepository(handle),
      execute: async (statement: string) => {
        handle.client.exec(statement);
      },
      close: async () => {
        handle.close();
        await rm(directory, { recursive: true, force: true });
      },
    };
  }
  const schema = `read_model_${randomUUID().replaceAll("-", "")}`;
  const admin = createPostgresDatabase({
    connectionString: process.env.AUTOFORGE_TEST_POSTGRES_URL!,
    migrationsFolder: resolve(import.meta.dirname, "../drizzle/postgresql"),
  });
  await admin.ready;
  await admin.pool.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(process.env.AUTOFORGE_TEST_POSTGRES_URL!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const handle = createPostgresDatabase({
    connectionString: url.toString(),
    migrationsFolder: resolve(import.meta.dirname, "../drizzle/postgresql"),
  });
  await handle.ready;
  return {
    repository: new PostgresReadModelSnapshotRepository(handle),
    execute: async (statement: string) => {
      await handle.pool.query(statement);
    },
    close: async () => {
      await handle.close();
      await admin.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
