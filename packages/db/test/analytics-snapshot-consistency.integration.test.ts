import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool, type PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PlatformOperationsRepository } from "@autoforge/application";
import { createSqliteDatabase } from "../src/database";
import { createPostgresDatabase } from "../src/postgres-database";
import { PostgresPlatformOperationsRepository } from "../src/postgres-platform-operations";
import { SqlitePlatformOperationsRepository } from "../src/sqlite-platform-operations";

const postgresUrl = process.env.AUTOFORGE_TEST_POSTGRES_URL;
const analyticsQuery = {
  filter: { suiteId: "analytics-snapshot-suite" },
  generatedAt: "2026-09-22T00:00:00.000Z",
};
const replaceFact = `UPDATE analytics_facts SET passed=7,duration_ms=9000
  WHERE attempt_id='analytics-snapshot-attempt'`;

type Fixture = {
  repository: PlatformOperationsRepository;
  afterTotalsRead(operation: () => Promise<void> | void): () => void;
  replaceFact(): Promise<void> | void;
  seedMixedOutcomes(): Promise<void> | void;
  failPublication(): Promise<void> | void;
  restorePublication(): Promise<void> | void;
  factCount(): Promise<number> | number;
  close(): Promise<void> | void;
};

for (const mode of ["sqlite", "postgres"] as const) {
  describe.skipIf(mode === "postgres" && !postgresUrl)(`${mode} analytics read consistency`, () => {
    let fixture: Fixture;
    beforeEach(async () => {
      fixture = mode === "sqlite" ? await sqliteFixture() : await postgresFixture();
    }, 30_000);
    afterEach(async () => {
      await fixture?.close();
    });

    it("finds mixed execution outcomes even when every individual attempt has only passed or failed methods", async () => {
      await fixture.seedMixedOutcomes();
      const summary = await fixture.repository.readAnalytics(analyticsQuery);
      expect(summary.flakyCases).toEqual([
        expect.objectContaining({
          caseDefinitionId: "analytics-snapshot-case",
          samples: 7,
          passed: 4,
          failed: 3,
        }),
      ]);
      const failedOnly = await fixture.repository.readAnalytics({
        ...analyticsQuery,
        filter: { ...analyticsQuery.filter, outcome: "failed" },
      });
      expect(failedOnly.flakyCases).toEqual([]);
    });

    it("rolls back a failed fact batch and retries without losing or duplicating results", async () => {
      await fixture.seedMixedOutcomes();
      await fixture.failPublication();
      try {
        await expect(fixture.repository.rebuildAnalyticsFacts(10)).rejects.toThrow(
          "fixture publication failure",
        );
        expect(await fixture.factCount()).toBe(0);
      } finally {
        await fixture.restorePublication();
      }
      expect(await fixture.repository.rebuildAnalyticsFacts(10)).toBe(7);
      expect(await fixture.repository.rebuildAnalyticsFacts(10)).toBe(0);
      expect(await fixture.factCount()).toBe(7);
      expect(await fixture.repository.readAnalytics(analyticsQuery)).toMatchObject({
        sampleCount: 7,
        passed: 4,
        failed: 3,
      });
    });

    it("distinguishes a completed empty background scan from an updated fact page", async () => {
      await fixture.seedMixedOutcomes();
      await expect(fixture.repository.tryRebuildAnalyticsFacts(10)).resolves.toEqual({
        status: "updated",
        count: 6,
      });
      await expect(fixture.repository.tryRebuildAnalyticsFacts(10)).resolves.toEqual({
        status: "updated",
        count: 0,
      });
      expect(await fixture.factCount()).toBe(7);
    });

    it.each(["overview", "complete"] as const)(
      "keeps the %s snapshot consistent while a different connection publishes facts",
      async (scope) => {
        let published = false;
        const stopIntercepting = fixture.afterTotalsRead(() => {
          published = true;
          return fixture.replaceFact();
        });
        const read = () =>
          scope === "overview"
            ? fixture.repository.readAnalyticsOverview(analyticsQuery)
            : fixture.repository.readAnalytics(analyticsQuery);
        try {
          const before = await read();
          expect(published).toBe(true);
          expect(before).toMatchObject({
            sampleCount: 1,
            passed: 1,
            trend: [{ total: 1, passed: 1 }],
          });
          if (scope === "complete") {
            expect(before.durationP95Ms).toBe(100);
          }
          stopIntercepting();
          const after = await read();
          expect(after).toMatchObject({ passed: 7, trend: [{ total: 7, passed: 7 }] });
          if (scope === "complete") expect(after.durationP95Ms).toBe(9000);
        } finally {
          stopIntercepting();
        }
      },
    );
  });
}

describe.skipIf(!postgresUrl)("PostgreSQL analytics fact publication", () => {
  let fixture: Awaited<ReturnType<typeof postgresFixture>>;
  beforeEach(async () => {
    fixture = await postgresFixture();
  }, 30_000);
  afterEach(async () => {
    await fixture?.close();
  });

  it("discovers completions created after the historical cursor, including late older IDs", async () => {
    await expect(fixture.repository.tryRebuildAnalyticsFacts(100)).resolves.toEqual({
      status: "updated",
      count: 0,
    });
    await fixture.writer.query(`INSERT INTO run_attempts
      (id,execution_run_id,runner_id,attempt_number,status,scheduling_score,created_at)
      VALUES ('000-older-assignment','analytics-snapshot-run','analytics-snapshot-runner',2,
              'assigned',1,'2026-09-21T00:00:00.000Z')`);
    await expect(fixture.repository.tryRebuildAnalyticsFacts(100)).resolves.toEqual({
      status: "updated",
      count: 0,
    });
    await fixture.writer.query(`UPDATE run_attempts SET
      status='failed',outcome='failed',finished_at='2026-09-21T00:05:00.000Z'
      WHERE id='000-older-assignment'`);
    // Replaying a terminal touch does not add a second publication.
    await fixture.writer.query(`UPDATE run_attempts SET finished_at=finished_at
      WHERE id='000-older-assignment'`);
    await expect(fixture.publisher.rebuildAnalyticsFacts(100)).resolves.toBe(1);
    await expect(fixture.repository.tryRebuildAnalyticsFacts(100)).resolves.toEqual({
      status: "updated",
      count: 0,
    });
    expect(await fixture.factCount()).toBe(2);
  });

  it("advances historical discovery while the completion queue fills the page", async () => {
    await fixture.seedMixedOutcomes();
    await expect(fixture.repository.tryRebuildAnalyticsFacts(2)).resolves.toEqual({
      status: "updated",
      count: 1,
      moreWork: true,
    });
    expect(
      (await fixture.writer.query("SELECT after_attempt_id FROM analytics_fact_backfill")).rows,
    ).toEqual([{ after_attempt_id: "mixed-attempt-0" }]);
  });

  it("keeps a newer request when an existing fact is removed while a pending page is in flight", async () => {
    await fixture.repository.tryRebuildAnalyticsFacts(100);
    await fixture.writer.query(`INSERT INTO analytics_fact_pending (attempt_id,completed_at)
      VALUES ('analytics-snapshot-attempt','2026-09-22T00:00:00.000Z')`);
    let removed = false;
    const restore = fixture.afterCandidatesRead(async () => {
      await fixture.writer.query("DELETE FROM analytics_facts");
      removed = true;
    });
    try {
      await expect(fixture.repository.tryRebuildAnalyticsFacts(100)).resolves.toMatchObject({
        status: "updated",
        count: 0,
      });
      expect(removed).toBe(true);
      expect(await fixture.factCount()).toBe(0);
    } finally {
      restore();
    }
    await expect(fixture.publisher.tryRebuildAnalyticsFacts(100)).resolves.toMatchObject({
      status: "updated",
      count: 1,
    });
    // Retention of the source cascades to its facts without enqueueing another refresh.
    await fixture.writer.query("DELETE FROM run_batches WHERE id='analytics-snapshot-batch'");
    expect(await fixture.factCount()).toBe(0);
    expect(
      (await fixture.writer.query("SELECT attempt_id FROM analytics_fact_pending")).rows,
    ).toEqual([]);
  });

  it("publishes once when independent builders select the same completed attempts", async () => {
    await fixture.seedMixedOutcomes();
    await fixture.writer.query("DELETE FROM analytics_facts");
    const inserted = await Promise.all([
      fixture.repository.rebuildAnalyticsFacts(10),
      fixture.publisher.rebuildAnalyticsFacts(10),
    ]);
    expect(inserted.reduce((total, count) => total + count, 0)).toBe(7);
    expect(await fixture.factCount()).toBe(7);
  });

  it("defers a busy fact generator instead of reporting an empty completed scan", async () => {
    await fixture.writer.query("DELETE FROM analytics_facts");
    await fixture.reader.query("SET lock_timeout=25");
    await fixture.writer.query("BEGIN");
    try {
      await fixture.writer.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('autoforge:analytics-facts:v4:' || 'analytics_facts'::regclass::oid::text,0))",
      );
      await expect(fixture.repository.rebuildAnalyticsFacts(10)).rejects.toMatchObject({
        code: "55P03",
      });
      expect(await fixture.factCount()).toBe(0);
    } finally {
      await fixture.writer.query("ROLLBACK");
      await fixture.reader.query("RESET lock_timeout");
    }
    expect(await fixture.repository.rebuildAnalyticsFacts(10)).toBe(1);
  });

  it("lets background peers yield without queueing a blocking advisory lock or suppressing the authoritative reader", async () => {
    await fixture.writer.query("DELETE FROM analytics_facts");
    await fixture.reader.query("SET lock_timeout=25");
    await fixture.writer.query("BEGIN");
    try {
      await fixture.writer.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('autoforge:analytics-facts:v4:' || 'analytics_facts'::regclass::oid::text,0))",
      );
      await expect(fixture.repository.tryRebuildAnalyticsFacts(10)).resolves.toEqual({
        status: "deferred",
      });
      expect(await fixture.factCount()).toBe(0);
      await expect(fixture.repository.rebuildAnalyticsFacts(10)).rejects.toMatchObject({
        code: "55P03",
        runtimeContext: { operation: "analytics.facts.wait-owner" },
      });
    } finally {
      await fixture.writer.query("ROLLBACK");
      await fixture.reader.query("RESET lock_timeout");
    }
    await expect(fixture.repository.tryRebuildAnalyticsFacts(10)).resolves.toEqual({
      status: "updated",
      count: 1,
    });
    await expect(fixture.repository.readAnalytics(analyticsQuery)).resolves.toMatchObject({
      sampleCount: 1,
      passed: 1,
    });
  });

  it("preserves a real fact-write lock failure and its stage instead of silently declaring ownership contention", async () => {
    await fixture.writer.query("DELETE FROM analytics_facts");
    await fixture.reader.query("SET lock_timeout=25");
    await fixture.writer.query("BEGIN");
    try {
      await fixture.writer.query(
        "SELECT id FROM execution_runs WHERE id='analytics-snapshot-run' FOR UPDATE",
      );
      await expect(fixture.repository.tryRebuildAnalyticsFacts(10)).rejects.toMatchObject({
        code: "55P03",
        runtimeContext: { operation: "analytics.facts.write-facts" },
        cause: expect.objectContaining({ code: "55P03" }),
      });
      expect(await fixture.factCount()).toBe(0);
    } finally {
      await fixture.writer.query("ROLLBACK");
      await fixture.reader.query("RESET lock_timeout");
    }
    await expect(fixture.repository.tryRebuildAnalyticsFacts(10)).resolves.toEqual({
      status: "updated",
      count: 1,
    });
  });

  it("protects selected completions from retention until facts are committed", async () => {
    await fixture.writer.query("DELETE FROM analytics_facts");
    let observed = false;
    const restore = fixture.afterCandidatesRead(async () => {
      observed = true;
      await fixture.writer.query("BEGIN");
      try {
        await fixture.writer.query("SET LOCAL lock_timeout=25");
        await expect(
          fixture.writer.query("DELETE FROM run_attempts WHERE id='analytics-snapshot-attempt'"),
        ).rejects.toMatchObject({ code: "55P03" });
      } finally {
        await fixture.writer.query("ROLLBACK");
      }
    });
    try {
      expect(await fixture.repository.rebuildAnalyticsFacts(10)).toBe(1);
      expect(observed).toBe(true);
      expect(await fixture.factCount()).toBe(1);
    } finally {
      restore();
    }
  });

  it("includes completed attempts while another connection holds a non-key row lock", async () => {
    try {
      await fixture.writer.query("DELETE FROM analytics_facts");
      await fixture.writer.query("BEGIN");
      await fixture.writer.query(
        "SELECT id FROM run_attempts WHERE id='analytics-snapshot-attempt' FOR NO KEY UPDATE",
      );
      // A read-only projection must not skip a committed completion because maintenance owns a lock.
      await expect(fixture.repository.readAnalytics(analyticsQuery)).resolves.toMatchObject({
        sampleCount: 1,
        passed: 1,
        trend: [{ total: 1, passed: 1 }],
      });
    } finally {
      await fixture.writer.query("ROLLBACK");
    }
  });
});

it("preserves a queued SQLite fact when it is removed concurrently and skips retained-away completions", async () => {
  const fixture = await sqliteFixture();
  try {
    await fixture.repository.tryRebuildAnalyticsFacts(100);
    fixture.writer.exec(`INSERT INTO analytics_fact_pending(attempt_id,completed_at)
      VALUES ('analytics-snapshot-attempt','2026-09-22T00:00:00.000Z')`);
    const restore = fixture.afterCandidatesRead(() =>
      fixture.writer.exec("DELETE FROM analytics_facts"),
    );
    try {
      await expect(fixture.repository.tryRebuildAnalyticsFacts(100)).resolves.toEqual({
        status: "updated",
        count: 0,
        moreWork: true,
      });
      expect(await fixture.factCount()).toBe(0);
    } finally {
      restore();
    }
    await expect(fixture.repository.tryRebuildAnalyticsFacts(100)).resolves.toEqual({
      status: "updated",
      count: 1,
    });
    fixture.writer.exec("DELETE FROM analytics_facts");
    const restoreRetention = fixture.afterCandidatesRead(() =>
      fixture.writer.exec("DELETE FROM run_attempts WHERE id='analytics-snapshot-attempt'"),
    );
    try {
      await expect(fixture.repository.tryRebuildAnalyticsFacts(100)).resolves.toEqual({
        status: "updated",
        count: 0,
      });
      expect(await fixture.factCount()).toBe(0);
      expect(fixture.writer.prepare("SELECT * FROM analytics_fact_pending").all()).toEqual([]);
    } finally {
      restoreRetention();
    }
  } finally {
    await fixture.close();
  }
});

async function sqliteFixture(): Promise<
  Fixture & {
    writer: Database.Database;
    afterCandidatesRead(operation: () => void): () => void;
  }
> {
  const directory = mkdtempSync(join(tmpdir(), "analytics-snapshot-"));
  const handle = createSqliteDatabase({
    databasePath: join(directory, "platform.sqlite"),
    migrationsFolder: resolve("packages/db/drizzle/sqlite"),
  });
  const writer = new Database(handle.client.name);
  writer.pragma("busy_timeout=0");
  const repository = new SqlitePlatformOperationsRepository(handle);
  handle.client.exec(seedSql());
  await repository.rebuildAnalyticsFacts(10);
  return {
    repository,
    writer,
    afterCandidatesRead(operation) {
      const prepare = handle.client.prepare.bind(handle.client);
      let intercepted = false;
      const spy = vi.spyOn(handle.client, "prepare").mockImplementation((sql) => {
        const statement = prepare(sql);
        if (!sql.includes("a.id AS attempt_id")) return statement;
        return new Proxy(statement, {
          get(target, property) {
            if (property !== "all") return Reflect.get(target, property);
            return (...parameters: unknown[]) => {
              const candidates = Reflect.apply(target.all, target, parameters);
              if (!intercepted) {
                intercepted = true;
                operation();
              }
              return candidates;
            };
          },
        });
      });
      return () => spy.mockRestore();
    },
    afterTotalsRead(operation) {
      const prepare = handle.client.prepare.bind(handle.client);
      let intercepted = false;
      const spy = vi.spyOn(handle.client, "prepare").mockImplementation((sql) => {
        const statement = prepare(sql);
        if (!isTotalsQuery(sql)) return statement;
        return new Proxy(statement, {
          get(target, property) {
            if (property !== "get") return Reflect.get(target, property);
            return (...parameters: unknown[]) => {
              const totals = Reflect.apply(target.get, target, parameters);
              if (!intercepted) {
                intercepted = true;
                operation();
              }
              return totals;
            };
          },
        });
      });
      return () => spy.mockRestore();
    },
    replaceFact: () => {
      writer.exec(replaceFact);
    },
    seedMixedOutcomes: () => {
      writer.exec(mixedOutcomeSql());
    },
    failPublication: () => {
      writer.exec(`DELETE FROM analytics_facts;
        CREATE TRIGGER fail_fact BEFORE INSERT ON analytics_facts
        WHEN NEW.attempt_id='mixed-attempt-2'
        BEGIN SELECT RAISE(ABORT,'fixture publication failure'); END;`);
    },
    restorePublication: () => {
      writer.exec("DROP TRIGGER fail_fact");
    },
    factCount: () =>
      (writer.prepare("SELECT COUNT(*) AS total FROM analytics_facts").get() as { total: number })
        .total,
    close() {
      writer.close();
      handle.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

async function postgresFixture() {
  const schema = `analytics_snapshot_${randomUUID().replaceAll("-", "")}`;
  const administrator = new Pool({ connectionString: postgresUrl!, max: 1 });
  await administrator.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(postgresUrl!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const handle = createPostgresDatabase({
    connectionString: url.toString(),
    migrationsFolder: resolve("packages/db/drizzle/postgresql"),
    poolMax: 3,
  });
  await handle.ready;
  const reader = await handle.pool.connect();
  const writer = await handle.pool.connect();
  let observeQuery: PoolClient["query"] = reader.query.bind(reader);
  // Pin reads to a real connection, including transactions; the second connection commits independently.
  const readConnection = new Proxy(reader, {
    get(target, property) {
      if (property === "query") return observeQuery;
      if (property === "release") return () => {};
      return Reflect.get(target, property);
    },
  });
  const pool = new Proxy(handle.pool, {
    get(target, property) {
      if (property === "query") return observeQuery;
      if (property === "connect") return async () => readConnection;
      return Reflect.get(target, property);
    },
  });
  const repository = new PostgresPlatformOperationsRepository({ ...handle, pool });
  await writer.query(seedSql());
  await repository.rebuildAnalyticsFacts(10);
  return {
    repository,
    publisher: new PostgresPlatformOperationsRepository(handle),
    reader,
    writer,
    afterCandidatesRead(operation: () => Promise<void>) {
      const query = reader.query.bind(reader);
      let observed = false;
      observeQuery = (async (sql: string, values?: unknown[]) => {
        const result = await query(sql, values);
        if (!observed && sql.includes("a.id AS attempt_id")) {
          observed = true;
          await operation();
        }
        return result;
      }) as PoolClient["query"];
      return () => {
        observeQuery = query;
      };
    },
    afterTotalsRead(operation: () => Promise<void> | void) {
      const query = reader.query.bind(reader);
      let publication: Promise<void> | undefined;
      observeQuery = (async (sql: string, values?: unknown[]) => {
        if (publication) await publication;
        const result = query(sql, values);
        if (!publication && isTotalsQuery(sql)) {
          publication = result.then(async () => {
            await operation();
          });
          await publication;
        }
        return result;
      }) as PoolClient["query"];
      return () => {
        observeQuery = query;
      };
    },
    replaceFact: async () => {
      await writer.query(replaceFact);
    },
    seedMixedOutcomes: async () => {
      await writer.query(mixedOutcomeSql());
    },
    failPublication: async () => {
      await writer.query(`DELETE FROM analytics_facts;
        CREATE FUNCTION reject_fact() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.attempt_id='mixed-attempt-2' THEN RAISE EXCEPTION 'fixture publication failure'; END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER fail_fact BEFORE INSERT ON analytics_facts
        FOR EACH ROW EXECUTE FUNCTION reject_fact();`);
    },
    restorePublication: async () => {
      await writer.query("DROP TRIGGER fail_fact ON analytics_facts; DROP FUNCTION reject_fact()");
    },
    factCount: async () =>
      Number(
        (await writer.query<{ total: string }>("SELECT COUNT(*) AS total FROM analytics_facts"))
          .rows[0]!.total,
      ),
    async close() {
      reader.release();
      writer.release();
      await handle.close();
      try {
        await administrator.query(`DROP SCHEMA ${schema} CASCADE`);
      } finally {
        await administrator.end();
      }
    },
  };
}

function isTotalsQuery(sql: string) {
  return sql.includes("SUM(passed),0") && sql.includes("sampleCount");
}

function mixedOutcomeSql(): string {
  return Array.from({ length: 6 }, (_, index) => {
    const failed = index % 2 === 0;
    const outcome = failed ? "failed" : "succeeded";
    const resultCode = failed ? "TESTNG_ASSERTIONS_FAILED" : "TESTNG_SUCCEEDED";
    const report = JSON.stringify({
      total: 1,
      passed: failed ? 0 : 1,
      failed: failed ? 1 : 0,
      skipped: 0,
      configurationFailures: 0,
      detailsTruncated: true,
      suites: [],
    });
    return `INSERT INTO run_attempts
      (id,execution_run_id,runner_id,attempt_number,status,scheduling_score,created_at,finished_at,
       outcome,result_code,result_summary,duration_ms,testng_result_json)
      VALUES ('mixed-attempt-${index}','analytics-snapshot-run','analytics-snapshot-runner',${index + 2},
        '${outcome}',1,'2026-09-22T00:00:00.000Z','2026-09-22T00:00:00.000Z',
        '${outcome}','${resultCode}','${outcome}',100,'${report}');`;
  }).join("\n");
}

function seedSql() {
  return `
    INSERT INTO runners
      (id,credential_hash,name,disabled,draining,os,architecture,agent_version,protocol_version,
       labels_json,capabilities_json,max_concurrency,busy_slots,last_seen_at,terminal_enabled,created_at,updated_at)
    VALUES ('analytics-snapshot-runner','hash','Runner',FALSE,FALSE,'linux','amd64','1.17.19',1,
            '[]','[]',1,0,'2026-09-22T00:00:00.000Z',FALSE,'2026-09-22T00:00:00.000Z','2026-09-22T00:00:00.000Z');
    INSERT INTO run_batches
      (id,suite_id,suite_name,suite_version,status,retry_limit,environment_json,secret_bindings_json,
       total_runs,project_id,priority,created_at,updated_at)
    VALUES ('analytics-snapshot-batch','analytics-snapshot-suite','Analytics',1,'succeeded',0,'[]','[]',1,
            '00000000-0000-7000-8000-000000000001',0,'2026-09-22T00:00:00.000Z','2026-09-22T00:00:00.000Z');
    INSERT INTO execution_runs
      (id,batch_id,case_definition_id,case_version,display_name,class_name,parameters_json,status,
       attempt_count,created_at,updated_at)
    VALUES ('analytics-snapshot-run','analytics-snapshot-batch','analytics-snapshot-case',1,'Example Test',
            'com.example.Test','{}','succeeded',1,'2026-09-22T00:00:00.000Z','2026-09-22T00:00:00.000Z');
    INSERT INTO run_attempts
      (id,execution_run_id,runner_id,attempt_number,status,scheduling_score,created_at,finished_at,
       outcome,result_code,result_summary,duration_ms,testng_result_json)
    VALUES ('analytics-snapshot-attempt','analytics-snapshot-run','analytics-snapshot-runner',1,'succeeded',1,
            '2026-09-22T00:00:00.000Z','2026-09-22T00:00:00.000Z','succeeded','TESTNG_SUCCEEDED','passed',100,
            '{"total":1,"passed":1,"failed":0,"skipped":0,"configurationFailures":0,"detailsTruncated":true,"suites":[]}');
  `;
}
