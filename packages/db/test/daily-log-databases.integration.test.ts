import { randomUUID, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import {
  LogDatabaseCapacityFailover,
  LogDatabaseService,
  StorageMonitoringService,
} from "@autoforge/application";
import { logExpiryCutoff, registerDailyLogServerSchema } from "@autoforge/contracts";
import { AesGcmSecretCipher } from "../../../apps/web/src/lib/secret-cipher-core";
import { createPostgresDatabase, type PostgresDatabaseHandle } from "../src/postgres-database";
import { PostgresLogDatabaseRepository } from "../src/postgres-log-databases";
import { PostgresLogExpiryCleanup } from "../src/postgres-log-expiry-cleanup";
import { PostgresExecutionControlRepository } from "../src/postgres-execution-control";
import { PostgresRoutedAttemptLogStore } from "../src/postgres-routed-attempt-logs";
import { createAttemptLogStore } from "../src/attempt-log-store";
import { PostgresLogWriteAdmission } from "../src/full-log-write-policy";
import { PostgresStorageMonitoringRepository } from "../src/postgres-storage-monitoring";
import { readPostgresStorageCapacity } from "../src/postgres-storage-capacity";
const url = process.env.AUTOFORGE_TEST_POSTGRES_URL;
const beforeMidnight = "2026-10-27T15:59:59.000Z",
  afterMidnight = "2026-10-27T16:00:00.000Z";

it.each([
  ["2027-05-30T16:15:01.123Z", "2027-02-27T16:15:01.123Z"],
  ["2028-05-30T16:00:00.000Z", "2028-02-28T16:00:00.000Z"],
  ["2027-01-27T15:59:59.999Z", "2026-10-27T15:59:59.999Z"],
  ["2027-01-27T16:00:00.000Z", "2026-10-27T16:00:00.000Z"],
])("subtracts three Beijing calendar months from %s", (now, cutoff) => {
  expect(logExpiryCutoff(new Date(now))).toBe(cutoff);
});

describe.skipIf(!url)("daily PostgreSQL logs", () => {
  let admin: Pool,
    db: PostgresDatabaseHandle,
    registry: PostgresLogDatabaseRepository,
    logs: PostgresRoutedAttemptLogStore,
    service: LogDatabaseService,
    monitoring: PostgresStorageMonitoringRepository,
    directory: string,
    serverId: string,
    runnerId: string;
  const businessName = `af_daily_${randomUUID().replaceAll("-", "")}`;
  const maintenanceName = `${businessName}_admin`;
  const prefix = `aft_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const connection = new URL(url ?? "postgres://postgres:fixture-only@127.0.0.1:55438/postgres");
  const server = registerDailyLogServerSchema.parse({
    name: "每日独立日志",
    host: connection.hostname,
    port: Number(connection.port || 5432),
    username: decodeURIComponent(connection.username),
    password: decodeURIComponent(connection.password),
    maintenanceDatabase: maintenanceName,
    databasePrefix: prefix,
  });
  beforeAll(async () => {
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE DATABASE "${businessName}"`);
    await admin.query(`CREATE DATABASE "${maintenanceName}"`);
    const business = new URL(connection);
    business.pathname = `/${businessName}`;
    db = createPostgresDatabase({
      connectionString: business.toString(),
      migrationsFolder: resolve("packages/db/drizzle/postgresql"),
      poolMax: 1,
    });
    await db.ready;
    directory = await mkdtemp(join(tmpdir(), "af-daily-logs-"));
    monitoring = new PostgresStorageMonitoringRepository(db);
    const storageCapacity = new StorageMonitoringService(
      monitoring,
      { read: readPostgresStorageCapacity },
      { now: () => new Date(beforeMidnight) },
    );
    registry = new PostgresLogDatabaseRepository(
      db,
      new AesGcmSecretCipher(randomBytes(32).toString("base64")),
      "daily-platform",
      resolve("packages/db/drizzle/log-postgresql"),
      (id, now) => storageCapacity.capacity({ kind: "logs", databaseId: id }, now),
    );
    service = new LogDatabaseService(
      registry,
      { now: () => new Date(beforeMidnight) },
      { next: randomUUID },
    );
    await Promise.all([
      registry.initializeDaily(server, randomUUID(), beforeMidnight),
      registry.initializeDaily(server, randomUUID(), beforeMidnight),
    ]);
    serverId = (await registry.settings()).activeDatabaseId!;
    logs = new PostgresRoutedAttemptLogStore(registry, createAttemptLogStore(directory));
    runnerId = randomUUID();
    await db.pool.query(
      `INSERT INTO runners(id,credential_hash,name,disabled,draining,os,architecture,agent_version,protocol_version,labels_json,capabilities_json,max_concurrency,busy_slots,last_seen_at,created_at,updated_at) VALUES($1,$1,'runner',FALSE,FALSE,'linux','amd64','test',1,'{}','[]',10,0,$2,$2,$2)`,
      [runnerId, beforeMidnight],
    );
  }, 60000);
  afterAll(async () => {
    if (logs) await logs.close();
    if (db) await db.close();
    if (admin) {
      const names = await admin.query<{ datname: string }>(
        "SELECT datname FROM pg_database WHERE starts_with(datname,$1)",
        [prefix + "_"],
      );
      for (const row of names.rows) await admin.query(`DROP DATABASE "${row.datname}"`);
      await admin.query(`DROP DATABASE IF EXISTS "${businessName}"`);
      await admin.query(`DROP DATABASE IF EXISTS "${maintenanceName}"`);
      await admin.end();
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  async function target() {
    const batchId = randomUUID(),
      attemptId = randomUUID();
    await db.pool.query(
      `INSERT INTO run_batches(id,suite_id,suite_name,suite_version,status,retry_limit,total_runs,environment_json,created_at,updated_at) VALUES($1,'suite','daily',1,'running',0,1,'[]',$2,$2)`,
      [batchId, beforeMidnight],
    );
    await db.pool.query(
      `INSERT INTO execution_runs(id,batch_id,case_definition_id,case_version,display_name,class_name,status,attempt_count,created_at,updated_at) VALUES($1,$2,$1,1,'中文','example.Case','running',1,$3,$3)`,
      [attemptId, batchId, beforeMidnight],
    );
    await db.pool.query(
      `INSERT INTO run_attempts(id,execution_run_id,runner_id,attempt_number,status,scheduling_score,created_at) VALUES($1,$1,$2,1,'running',1,$3)`,
      [attemptId, runnerId, beforeMidnight],
    );
    return { batchId, attemptId };
  }
  async function appendRound(input: {
    batchId: string;
    runId: string;
    round: number;
    outcome: "failed" | "succeeded" | "cancelled" | "timed_out";
    recordedAt: string;
    content?: string;
    receivedAt?: string;
    started?: boolean;
    attemptNumber?: number;
    stream?: "stdout" | "stderr" | "agent";
  }) {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO run_attempts(id,execution_run_id,runner_id,attempt_number,execution_round,status,outcome,scheduling_score,created_at,started_at,finished_at)
       VALUES($1,$2,$3,$4,$8,$5,$5,1,$6,$7,$6)`,
      [
        id,
        input.runId,
        runnerId,
        input.attemptNumber ?? input.round,
        input.outcome,
        input.recordedAt,
        input.started === false ? null : input.recordedAt,
        input.round,
      ],
    );
    if (input.content !== undefined)
      await logs.appendChunks({
        batchId: input.batchId,
        attemptId: id,
        receivedAt: input.receivedAt ?? input.recordedAt,
        chunks: [
          {
            stream: input.stream ?? "stdout",
            sequence: 0,
            content: input.content,
            recordedAt: input.recordedAt,
          },
        ],
      });
    return id;
  }

  async function seedRun(batchId: string) {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO execution_runs(id,batch_id,case_definition_id,case_version,display_name,class_name,status,attempt_count,created_at,updated_at)
       VALUES($1,$2,$1,1,'较早完成的用例','example.EarlierCase','failed',1,$3,$3)`,
      [id, batchId, beforeMidnight],
    );
    return id;
  }

  async function read(attemptId: string) {
    return new PostgresExecutionControlRepository(db, logs).listLogChunks({
      attemptId,
      stream: "stdout",
      afterSequence: -1,
      limit: 32,
    });
  }

  const cleanupNow = "2027-01-27T16:02:00.000Z";
  const cutoffAt = logExpiryCutoff(new Date(cleanupNow));
  const signal = new AbortController().signal;

  async function withCleanupDatabase(
    check: (scope: {
      databaseId: string;
      cleanup: PostgresLogExpiryCleanup;
      request: { id: string; databaseId: string; cutoffAt: string; now: string };
      finish(): Promise<void>;
    }) => Promise<void>,
  ) {
    const previous = (await registry.settings()).activeDatabaseId;
    const suffix = randomUUID().slice(0, 8);
    const { id: databaseId } = await registry.registerDaily(
      randomUUID(),
      { ...server, name: `过期日志验收 ${suffix}`, databasePrefix: `${prefix}_gc_${suffix}` },
      beforeMidnight,
    );
    const cleanup = new PostgresLogExpiryCleanup(registry, { now: () => new Date(cleanupNow) });
    const request = { id: randomUUID(), databaseId, cutoffAt, now: cleanupNow };
    async function finish() {
      for (let pass = 0; pass < 40; pass++) {
        if ((await cleanup.current(databaseId))?.status === "completed") return;
        await cleanup.run(signal, () => true);
      }
      expect((await cleanup.current(databaseId))?.status).toBe("completed");
    }
    await registry.select(databaseId, (await registry.settings()).revision);
    try {
      await check({ databaseId, cleanup, request, finish });
    } finally {
      await db.pool.query("DELETE FROM log_expiry_cleanups WHERE database_id=$1", [databaseId]);
      await registry.select(previous, (await registry.settings()).revision);
    }
  }

  async function seedOldRounds() {
    const targetBatch = await target();
    const scope = { batchId: targetBatch.batchId, runId: targetBatch.attemptId };
    const previous = await appendRound({
      ...scope,
      round: 2,
      outcome: "failed",
      recordedAt: beforeMidnight,
      content: "较早轮次的业务日志",
    });
    const retained = await appendRound({
      ...scope,
      round: 3,
      outcome: "succeeded",
      recordedAt: afterMidnight,
      content: "已完成轮次的业务日志",
    });
    await db.pool.query("UPDATE run_batches SET status='succeeded',updated_at=$2 WHERE id=$1", [
      scope.batchId,
      afterMidnight,
    ]);
    return { ...scope, previous, retained };
  }

  it("initializes a daily server once and preserves later manual switches on restart", async () => {
    expect(serverId).toBeTruthy();
    const current = await registry.settings();
    expect(current.revision).toBe(2);
    await registry.initializeDaily(
      { ...server, password: "invalid-never-used" },
      randomUUID(),
      afterMidnight,
    );
    expect(await registry.settings()).toEqual(current);
    expect((await service.list()).items).toHaveLength(1);
    await expect(
      service.select({ databaseId: null, revision: current.revision }),
    ).rejects.toMatchObject({ code: "FULL_LOCAL_LOG_WRITE_DISABLED" });
    await service.select({ databaseId: serverId, revision: current.revision });
    await registry.initializeDaily(server, randomUUID(), afterMidnight);
    const deselected = await registry.settings();
    expect(deselected.activeDatabaseId).toBe(serverId);
    await service.select({ databaseId: serverId, revision: deselected.revision });
  });
  it("rejects missing Full write configuration without creating SQLite files or claiming a route", async () => {
    const admission = new PostgresLogWriteAdmission(db);
    await admission.requireWriteTarget();
    const subject = await target();
    const before = await readdir(directory);
    await db.pool.query("UPDATE log_database_settings SET active_database_id=NULL WHERE id=1");
    try {
      await expect(admission.requireWriteTarget()).rejects.toMatchObject({
        code: "LOG_DAILY_SERVER_REQUIRED",
      });
      await expect(
        logs.appendChunks({
          ...subject,
          receivedAt: beforeMidnight,
          chunks: [
            {
              stream: "stdout",
              sequence: 0,
              content: "must not be stored",
              recordedAt: beforeMidnight,
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "FULL_LOCAL_LOG_WRITE_DISABLED" });
      expect(await readdir(directory)).toEqual(before);
      expect(
        (
          await db.pool.query("SELECT 1 FROM run_batch_log_storage WHERE batch_id=$1", [
            subject.batchId,
          ])
        ).rowCount,
      ).toBe(0);
    } finally {
      await db.pool.query("UPDATE log_database_settings SET active_database_id=$1 WHERE id=1", [
        serverId,
      ]);
    }
    await admission.requireWriteTarget();
  });
  it("creates separate Beijing daily databases, joins cross-midnight streams and deduplicates retries without early acknowledgement", async () => {
    const subject = await target();
    const append = (sequence: number, recordedAt: string, content = `中文\0日志${sequence}`) =>
      logs.appendChunks({
        ...subject,
        receivedAt: afterMidnight,
        chunks: [{ stream: "stdout", sequence, content, recordedAt }],
      });
    expect((await append(0, beforeMidnight)).stdout).toBe(0);
    expect((await append(2, afterMidnight)).stdout).toBe(0);
    expect((await append(1, afterMidnight)).stdout).toBe(2);
    await append(0, beforeMidnight);
    const locations = await db.pool.query(
      "SELECT d.storage_day FROM attempt_log_database_locations l JOIN log_databases d ON d.id=l.database_id WHERE l.attempt_id=$1 ORDER BY d.storage_day",
      [subject.attemptId],
    );
    expect(locations.rows.map((r) => r.storage_day)).toEqual(["2026-10-27", "2026-10-28"]);
    const read = { ...subject, stream: "stdout" as const, afterSequence: -1, limit: 32 };
    expect((await logs.listChunks(read)).items.map((c) => c.sequence)).toEqual([0, 1, 2]);
    await expect(append(0, afterMidnight, "changed")).rejects.toMatchObject({
      code: "LOG_CHUNK_CONFLICT",
    });
    expect((await logs.batchStoreStats([subject.batchId])).get(subject.batchId)).toBe(
      Buffer.byteLength("中文\0日志0中文\0日志1中文\0日志2"),
    );
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      expect(
        await logs.acknowledgedSequence(subject.batchId, subject.attemptId, "stdout", client),
      ).toBe(2);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    await logs.removeBatchPayload(subject.batchId);
    expect((await logs.listChunks(read)).items).toEqual([]);
    expect(await logs.acknowledgedSequence(subject.batchId, subject.attemptId, "stdout")).toBe(2);
  });
  it("shows redacted server fields and rejects changing the historical prefix", async () => {
    const page = await service.list();
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.storageMode).toBe("daily");
    expect(page.items[0]?.server?.username).toBe(server.username);
    expect(page.items[0]?.server).not.toHaveProperty("password");
    expect(JSON.stringify(page)).not.toContain("postgresql://");
    await expect(
      service.updateConnection(serverId, { ...server, databasePrefix: "different" }),
    ).rejects.toMatchObject({ code: "LOG_DATABASE_PREFIX_IMMUTABLE" });
  });
  it("reads server capacity without provisioning payloads or weakening the payload routing guard", async () => {
    const before = await db.pool.query(
      "SELECT count(*)::int AS count FROM log_databases WHERE parent_database_id=$1",
      [serverId],
    );
    const capacity = await registry.storageCapacity(serverId, new Date());
    await registry.heartbeat(serverId);
    const after = await db.pool.query(
      "SELECT count(*)::int AS count FROM log_databases WHERE parent_database_id=$1",
      [serverId],
    );
    expect(after.rows).toEqual(before.rows);
    expect((await registry.listMonitoringTargets()).items.map(({ id }) => id)).toContain(serverId);
    expect(capacity.status).toMatch(/available|stale|not_configured|permission_denied/);
    const row = (await db.pool.query("SELECT * FROM log_databases WHERE id=$1", [serverId]))
      .rows[0]!;
    // A server can expose host capacity, but must still be rejected as a log payload database.
    await expect(registry.daily.resolveConnection(row)).rejects.toMatchObject({
      code: "LOG_DAILY_DATABASE_REQUIRED",
    });
  });
  it("does not create an unbounded set of databases for invalid dates", async () => {
    await expect(registry.daily.ensureDay(serverId, "2026-02-30")).rejects.toThrow();
  });
  it("allows opposite cross-day uploads concurrently without holding payload connections while waiting on another day", async () => {
    const first = await target(),
      second = await target();
    const append = (subject: typeof first, sequence: number, recordedAt: string) =>
      logs.appendChunks({
        ...subject,
        receivedAt: afterMidnight,
        chunks: [
          { stream: "stdout", sequence, recordedAt, content: `${subject.attemptId}:${sequence}` },
        ],
      });
    await append(first, 0, beforeMidnight);
    await append(second, 0, afterMidnight);
    const results = await Promise.all([
      append(first, 1, afterMidnight),
      append(second, 1, beforeMidnight),
    ]);
    expect(results.map((result) => result.stdout)).toEqual([1, 1]);
  }, 10000);
  it("rejects accounts without database-creation privileges before persisting their credentials", async () => {
    const role = `af_no_create_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'fixture-only' NOCREATEDB`);
    try {
      await expect(
        service.register({ ...server, name: "权限不足", username: role, password: "fixture-only" }),
      ).rejects.toMatchObject({ code: "LOG_DATABASE_CREATE_PERMISSION_REQUIRED" });
    } finally {
      await admin.query(`DROP ROLE "${role}"`);
    }
  });
  it("excludes a read-only daily server from writable candidates while its heartbeat remains available", async () => {
    const role = `af_read_only_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const readOnlyId = randomUUID();
    await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'fixture-only' CREATEDB`);
    try {
      await admin.query(`ALTER ROLE "${role}" SET default_transaction_read_only=on`);
      await registry.registerDaily(
        readOnlyId,
        { ...server, username: role, password: "fixture-only", databasePrefix: `${prefix}_ro` },
        beforeMidnight,
      );
      await registry.heartbeat(readOnlyId);
      await expect(registry.heartbeat(readOnlyId, { requireWritable: true })).rejects.toMatchObject(
        {
          code: "LOG_DATABASE_READ_ONLY",
        },
      );
    } finally {
      await db.pool.query("DELETE FROM log_databases WHERE id=$1", [readOnlyId]);
      await admin.query(`DROP ROLE "${role}"`);
    }
  });
  it("does not recreate an externally missing ready database during read or retransmission", async () => {
    const subject = await target();
    const timestamp = "2026-10-29T00:00:00.000Z";
    const input = {
      ...subject,
      receivedAt: timestamp,
      chunks: [
        {
          stream: "stdout" as const,
          sequence: 0,
          content: "preserve missing-store diagnostic",
          recordedAt: timestamp,
        },
      ],
    };
    await logs.appendChunks(input);
    const day = (
      await db.pool.query<{ physical_name: string }>(
        "SELECT physical_name FROM log_databases WHERE parent_database_id=$1 AND storage_day='2026-10-29'",
        [serverId],
      )
    ).rows[0]!;
    await admin.query(`DROP DATABASE "${day.physical_name}" WITH (FORCE)`);
    await expect(
      logs.listChunks({ ...subject, stream: "stdout", afterSequence: -1, limit: 10 }),
    ).rejects.toMatchObject({ code: "PLATFORM_LOG_DATABASE_UNAVAILABLE" });
    await expect(logs.appendChunks(input)).rejects.toMatchObject({
      code: "PLATFORM_LOG_DATABASE_UNAVAILABLE",
    });
    expect(
      (await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [day.physical_name])).rows,
    ).toEqual([]);
  });

  it("switches a low-capacity daily server for new batches while preserving existing log routing", async () => {
    const clock = { now: () => new Date(beforeMidnight) };
    const logger = { info: () => {}, warn: () => {} };
    const failover = new LogDatabaseCapacityFailover(registry, clock, logger);
    const spare = await registry.registerDaily(
      randomUUID(),
      { ...server, name: "备用日志库", databasePrefix: `${prefix}_spare` },
      beforeMidnight,
    );
    const original = await registry.settings();
    const first = await target();
    const second = await target();
    let scrapes = 0;
    const metrics = ["current", "spare"].flatMap((name, index) => {
      const volume = `device="/dev/${name}",fstype="xfs",mountpoint="/${name}"`;
      return [
        `node_filesystem_size_bytes{${volume}} ${100 * 1024 ** 3}`,
        `node_filesystem_avail_bytes{${volume}} ${(index === 0 ? 9 : 11) * 1024 ** 3}`,
        `node_filesystem_device_error{${volume}} 0`,
      ];
    });
    const exporter = createServer((_request, response) => {
      scrapes++;
      response.end(
        ['node_scrape_collector_success{collector="filesystem"} 1', ...metrics].join("\n"),
      );
    });
    await new Promise<void>((resolve) => exporter.listen(0, "127.0.0.1", resolve));
    const address = exporter.address();
    if (!address || typeof address === "string") throw new Error("Fixture exporter has no port.");

    const configure = (id: string, mountpoint: string) =>
      monitoring.save(
        {
          target: { kind: "logs", databaseId: id },
          source: { host: "127.0.0.1", port: address.port, tls: false, mountpoint },
          revision: 1,
        },
        beforeMidnight,
      );
    const append = (subject: typeof first, sequence: number, content: string) =>
      logs.appendChunks({
        ...subject,
        receivedAt: beforeMidnight,
        chunks: [{ stream: "stdout", sequence, content, recordedAt: beforeMidnight }],
      });
    const read = async (subject: typeof first) =>
      (
        await logs.listChunks({ ...subject, stream: "stdout", afterSequence: -1, limit: 10 })
      ).items.map(({ content }) => content);
    try {
      await append(first, 0, "旧日志库第一条");
      await configure(spare.id, "/spare");
      await failover.prepareBatchWriteTarget();
      expect(scrapes).toBe(0);
      expect(await registry.settings()).toEqual(original);

      await configure(serverId, "/current");
      await Promise.all([
        failover.prepareBatchWriteTarget(),
        new LogDatabaseCapacityFailover(registry, clock, logger).prepareBatchWriteTarget(),
      ]);
      expect(await registry.settings()).toEqual({
        activeDatabaseId: spare.id,
        revision: original.revision + 1,
      });

      await append(second, 0, "新日志库第一条");
      await append(first, 1, "切换后继续写入旧日志库");
      const routes = await db.pool.query<{ batch_id: string; database_id: string }>(
        "SELECT batch_id,database_id FROM run_batch_log_storage WHERE batch_id=ANY($1::text[])",
        [[first.batchId, second.batchId]],
      );
      expect(new Map(routes.rows.map((row) => [row.batch_id, row.database_id]))).toEqual(
        new Map([
          [first.batchId, serverId],
          [second.batchId, spare.id],
        ]),
      );
      expect(await read(first)).toEqual(["旧日志库第一条", "切换后继续写入旧日志库"]);
      expect(await read(second)).toEqual(["新日志库第一条"]);
    } finally {
      await new Promise<void>((resolve, reject) =>
        exporter.close((error) => (error ? reject(error) : resolve())),
      );
      const selected = await registry.settings();
      if (selected.activeDatabaseId === spare.id)
        await registry.select(serverId, selected.revision);
      await logs.removeBatchStore(second.batchId);
      await db.pool.query("DELETE FROM run_batch_log_storage WHERE batch_id=$1", [second.batchId]);
      await db.pool.query(
        "DELETE FROM storage_monitoring_settings WHERE target_id=ANY($1::text[])",
        [[`logs:${serverId}`, `logs:${spare.id}`]],
      );
      await db.pool.query("DELETE FROM log_databases WHERE parent_database_id=$1", [spare.id]);
      await db.pool.query("DELETE FROM log_databases WHERE id=$1", [spare.id]);
    }
  });
  it("cleans only the chosen server while preserving each case's last actual round and recent chunks", async () => {
    const other = await registry.registerDaily(
      randomUUID(),
      { ...server, name: "另一个日志服务器", databasePrefix: `${prefix}_other` },
      beforeMidnight,
    );
    const cleanupNow = new Date("2027-01-27T16:02:00.000Z");
    const cutoffAt = logExpiryCutoff(cleanupNow);
    const cleanup = new PostgresLogExpiryCleanup(registry, { now: () => cleanupNow });
    const select = async (id: string) => registry.select(id, (await registry.settings()).revision);

    await select(serverId);
    const first = await target();
    const rounds = { batchId: first.batchId, runId: first.attemptId };
    const expired = await appendRound({
      ...rounds,
      round: 2,
      outcome: "failed",
      recordedAt: beforeMidnight,
      content: "过期的第二轮",
    });
    // Only one timestamp is at the cutoff. Both have to be older for the chunk to be removed.
    const recent = await appendRound({
      ...rounds,
      round: 3,
      outcome: "failed",
      recordedAt: beforeMidnight,
      receivedAt: cutoffAt,
      content: "边界上传保留",
    });
    const final = await appendRound({
      ...rounds,
      round: 4,
      outcome: "failed",
      recordedAt: afterMidnight,
      content: "第四轮最后实际完成",
    });
    const cancelled = await appendRound({
      ...rounds,
      round: 5,
      outcome: "cancelled",
      recordedAt: afterMidnight,
      content: "第五轮没有完成",
    });
    const anotherRun = await seedRun(first.batchId);
    const earlierFinal = await appendRound({
      batchId: first.batchId,
      runId: anotherRun,
      round: 1,
      outcome: "succeeded",
      recordedAt: beforeMidnight,
      content: "首轮已通过",
    });
    await appendRound({
      batchId: first.batchId,
      runId: anotherRun,
      round: 2,
      outcome: "cancelled",
      recordedAt: afterMidnight,
      started: false,
    });
    const noReadableRun = await seedRun(first.batchId);
    const keepIfMissing = await appendRound({
      batchId: first.batchId,
      runId: noReadableRun,
      round: 1,
      outcome: "failed",
      recordedAt: beforeMidnight,
      content: "只有这一份日志",
    });
    await appendRound({
      batchId: first.batchId,
      runId: noReadableRun,
      round: 2,
      outcome: "timed_out",
      recordedAt: afterMidnight,
    });
    const running = await target();
    const whileRunning = await appendRound({
      batchId: running.batchId,
      runId: running.attemptId,
      round: 2,
      outcome: "failed",
      recordedAt: beforeMidnight,
      content: "运行批次的早期日志",
    });
    await appendRound({
      batchId: running.batchId,
      runId: running.attemptId,
      round: 3,
      outcome: "failed",
      recordedAt: afterMidnight,
      content: "运行批次的近期日志",
    });

    try {
      await select(other.id);
      const second = await target();
      const otherServerAttempt = await appendRound({
        batchId: second.batchId,
        runId: second.attemptId,
        round: 2,
        outcome: "failed",
        recordedAt: beforeMidnight,
        content: "另一个日志库的早期日志",
      });
      await appendRound({
        batchId: second.batchId,
        runId: second.attemptId,
        round: 3,
        outcome: "failed",
        recordedAt: afterMidnight,
        content: "另一个日志库的最后日志",
      });
      await db.pool.query(
        "UPDATE run_batches SET status='cancelled',updated_at=$2 WHERE id=ANY($1::text[])",
        [[first.batchId, second.batchId], afterMidnight],
      );
      const id = randomUUID();
      const request = { id, databaseId: serverId, cutoffAt, now: cleanupNow.toISOString() };
      expect(await cleanup.request(request)).toMatchObject({ id, status: "queued" });
      expect(await cleanup.request({ ...request, id: randomUUID() })).toMatchObject({ id });
      const signal = new AbortController().signal;
      expect(await cleanup.run(signal, () => false)).toBe(false);
      for (
        let pass = 0;
        pass < 30 && (await cleanup.current(serverId))?.status !== "completed";
        pass++
      )
        await cleanup.run(signal, () => true);

      expect(await cleanup.current(serverId)).toMatchObject({ id, status: "completed" });
      expect(await read(expired)).toMatchObject({
        items: [],
        retainedLogAttemptId: final,
        acknowledgedSequence: 0,
      });
      expect(await read(cancelled)).toMatchObject({ items: [], retainedLogAttemptId: final });
      for (const [attempt, content] of [
        [recent, "边界上传保留"],
        [final, "第四轮最后实际完成"],
        [earlierFinal, "首轮已通过"],
        [keepIfMissing, "只有这一份日志"],
        [whileRunning, "运行批次的早期日志"],
        [otherServerAttempt, "另一个日志库的早期日志"],
      ] as const)
        expect((await read(attempt)).items).toMatchObject([{ content }]);
      expect((await logs.batchStoreStats([first.batchId])).get(first.batchId)).toBe(
        Buffer.byteLength("边界上传保留第四轮最后实际完成首轮已通过只有这一份日志"),
      );
    } finally {
      await select(serverId);
    }
  }, 60000);

  it("retains old business logs when the replacement has only diagnostics or an unreadable shard", async () => {
    await withCleanupDatabase(async ({ cleanup, request, finish }) => {
      const diagnostics = await seedOldRounds();
      const empty = await seedOldRounds();
      const unavailable = await seedOldRounds();
      const neverCompleted = await target();
      const cancelled = await appendRound({
        batchId: neverCompleted.batchId,
        runId: neverCompleted.attemptId,
        round: 1,
        attemptNumber: 2,
        outcome: "cancelled",
        recordedAt: beforeMidnight,
        content: "取消前留下的唯一正文",
      });
      await db.pool.query("UPDATE run_batches SET status='cancelled' WHERE id=$1", [
        neverCompleted.batchId,
      ]);
      const nextDay = "2026-10-28T16:00:00.000Z";
      await appendRound({
        ...diagnostics,
        round: 4,
        outcome: "failed",
        recordedAt: afterMidnight,
        stream: "agent",
        content: "执行机诊断，公开页无法查看",
      });
      await appendRound({
        ...empty,
        round: 4,
        outcome: "failed",
        recordedAt: afterMidnight,
        content: "",
      });
      await logs.appendChunks({
        batchId: unavailable.batchId,
        attemptId: unavailable.retained,
        receivedAt: nextDay,
        chunks: [
          { stream: "stdout", sequence: 1, content: "跨日库的第二段正文", recordedAt: nextDay },
        ],
      });
      const { rows } = await db.pool.query<{ id: string }>(
        `SELECT d.id FROM log_databases d JOIN attempt_log_database_locations l ON l.database_id=d.id
         WHERE l.attempt_id=$1 AND d.storage_day='2026-10-29'`,
        [unavailable.retained],
      );
      const shard = rows[0]!.id;
      await expect(cleanup.request({ ...request, databaseId: shard })).rejects.toMatchObject({
        code: "LOG_DATABASE_NOT_FOUND",
      });
      await db.pool.query(
        "UPDATE log_databases SET provisioning_state='provisioning' WHERE id=$1",
        [shard],
      );
      try {
        await cleanup.request(request);
        await finish();
        for (const { previous } of [diagnostics, empty, unavailable]) {
          const page = await read(previous);
          expect(page.items).toMatchObject([{ content: "较早轮次的业务日志" }]);
          expect(page.retainedLogAttemptId).toBeUndefined();
        }
        expect((await read(cancelled)).items).toMatchObject([{ content: "取消前留下的唯一正文" }]);
      } finally {
        await db.pool.query("UPDATE log_databases SET provisioning_state='ready' WHERE id=$1", [
          shard,
        ]);
      }
      expect((await read(unavailable.retained)).items.map(({ sequence }) => sequence)).toEqual([
        0, 1,
      ]);
    });
  }, 60000);

  it("honors the timestamp boundary across streams and resumes windows without altering any execution metadata", async () => {
    await withCleanupDatabase(async ({ cleanup, request, finish }) => {
      const subject = await seedOldRounds();
      const earlier = new Date(Date.parse(cutoffAt) - 1).toISOString();
      const later = new Date(Date.parse(cutoffAt) + 1).toISOString();
      const append = (
        attemptId: string,
        receivedAt: string,
        chunks: Parameters<typeof logs.appendChunks>[0]["chunks"],
      ) => logs.appendChunks({ batchId: subject.batchId, attemptId, receivedAt, chunks });
      // Put more than a chunk window on one date shard; newer chunks share the early attempt.
      await append(
        subject.previous,
        earlier,
        Array.from({ length: 256 }, (_, index) => ({
          stream: "stdout",
          sequence: index + 1,
          content: `过期 ${index + 1}`,
          recordedAt: earlier,
        })),
      );
      await append(subject.previous, earlier, [
        { stream: "stdout", sequence: 257, content: "最后一段过期 stdout", recordedAt: earlier },
        { stream: "stderr", sequence: 0, content: "过期 stderr", recordedAt: earlier },
        { stream: "agent", sequence: 0, content: "过期诊断", recordedAt: earlier },
      ]);
      await append(subject.previous, cutoffAt, [
        { stream: "stdout", sequence: 258, content: "到达时间等于界线", recordedAt: earlier },
        { stream: "stderr", sequence: 1, content: "记录时间等于界线", recordedAt: cutoffAt },
      ]);
      await append(subject.previous, later, [
        { stream: "stdout", sequence: 259, content: "界线之后", recordedAt: later },
      ]);

      // A later physical retry in the same completed logical round must keep that whole round.
      const last = await appendRound({
        ...subject,
        round: 3,
        attemptNumber: 200,
        outcome: "timed_out",
        recordedAt: afterMidnight,
        stream: "stderr",
        content: "最终超时诊断正文",
      });
      for (let attemptNumber = 4; attemptNumber < 72; attemptNumber++)
        await appendRound({
          ...subject,
          round: 2,
          attemptNumber,
          outcome: "failed",
          recordedAt: beforeMidnight,
          content: "同轮次较早尝试",
        });
      const metadata = async () =>
        (
          await db.pool.query(
            `SELECT row_to_json(a) attempt,row_to_json(r) execution, row_to_json(b) batch
         FROM run_attempts a JOIN execution_runs r ON r.id=a.execution_run_id JOIN run_batches b ON b.id=r.batch_id
         WHERE b.id=$1 ORDER BY a.id`,
            [subject.batchId],
          )
        ).rows;
      const before = await metadata();
      await cleanup.request(request);
      // Exercise restart from a saved cursor with a limited work allowance.
      let remaining = 3;
      await cleanup.run(signal, () => remaining-- > 0);
      expect(await cleanup.current(request.databaseId)).toMatchObject({ status: "running" });
      await finish();

      expect(await metadata()).toEqual(before);
      expect(await read(subject.previous)).toMatchObject({
        items: [
          { sequence: 258, content: "到达时间等于界线" },
          { sequence: 259, content: "界线之后" },
        ],
        acknowledgedSequence: 259,
        retainedLogAttemptId: last,
      });
      const repo = new PostgresExecutionControlRepository(db, logs);
      expect(
        await repo.listLogChunks({
          attemptId: subject.previous,
          stream: "stderr",
          afterSequence: -1,
          limit: 32,
        }),
      ).toMatchObject({
        items: [{ sequence: 1, content: "记录时间等于界线" }],
        acknowledgedSequence: 1,
      });
      expect(
        await repo.listLogChunks({
          attemptId: subject.previous,
          stream: "agent",
          afterSequence: -1,
          limit: 32,
        }),
      ).toMatchObject({ items: [], acknowledgedSequence: 0 });
      expect((await read(subject.retained)).items).toMatchObject([
        { content: "已完成轮次的业务日志" },
      ]);
      expect(
        (
          await repo.listLogChunks({
            attemptId: last,
            stream: "stderr",
            afterSequence: -1,
            limit: 32,
          })
        ).items,
      ).toMatchObject([{ content: "最终超时诊断正文" }]);
      expect((await logs.batchStoreStats([subject.batchId])).get(subject.batchId)).toBe(
        Buffer.byteLength(
          "到达时间等于界线界线之后记录时间等于界线已完成轮次的业务日志最终超时诊断正文",
        ),
      );
      const retried = { ...request, id: randomUUID() };
      await cleanup.request(retried);
      await finish();
      expect(await metadata()).toEqual(before);
      expect(await read(subject.previous)).toMatchObject({
        items: [{ sequence: 258 }, { sequence: 259 }],
      });
    });
  }, 60000);

  it("protects terminal batches with live leases, archive reservations, active analysis or a source version copy", async () => {
    await withCleanupDatabase(async ({ cleanup, request, finish }) => {
      const control = await seedOldRounds();
      const last = await seedOldRounds();
      const settling = await seedOldRounds();
      const protectedBatches = [last, settling];
      await db.pool.query("UPDATE run_batches SET updated_at=$2 WHERE id=$1", [
        settling.batchId,
        new Date(Date.parse(cleanupNow) - 15 * 60_000).toISOString(),
      ]);
      const archiveId = randomUUID();
      await db.pool.query(
        `INSERT INTO log_archive_jobs(id,month,status,requested_by,created_at,updated_at)
        VALUES($1,'2026-10','ready','fixture',$2,$2)`,
        [archiveId, beforeMidnight],
      );
      for (const state of ["reserved", "exported", "verified", "cleaning", "cleaned"]) {
        const archive = await seedOldRounds();
        await db.pool.query(
          "INSERT INTO log_archive_batches(batch_id,archive_id,state) VALUES($1,$2,$3)",
          [archive.batchId, archiveId, state],
        );
        protectedBatches.push(archive);
      }
      for (const status of ["queued", "preparing", "analyzing", "summarizing", "completed"]) {
        const analysis = status === "completed" ? control : await seedOldRounds();
        await db.pool.query(
          `INSERT INTO ai_analysis_jobs(id,batch_id,project_id,requested_by,request_key,status,created_at,updated_at)
          VALUES($1,$2,'default','fixture',$1,$3,$4,$4)`,
          [randomUUID(), analysis.batchId, status, beforeMidnight],
        );
        if (status !== "completed") protectedBatches.push(analysis);
      }
      async function lease(batch: typeof control, expires: string) {
        const id = randomUUID();
        await db.pool.query(
          `INSERT INTO assignments(id,attempt_id,execution_run_id,batch_id,runner_id,status,execution_spec_json,available_at,claim_deadline_at,created_at,updated_at)
          VALUES($1,$2,$3,$4,$5,'running','{}',$6,$7,$6,$6)`,
          [id, batch.previous, batch.runId, batch.batchId, runnerId, beforeMidnight, expires],
        );
        await db.pool.query(
          `INSERT INTO assignment_leases(id,assignment_id,runner_id,token_hash,token_encrypted,status,expires_at,renewed_at,created_at)
          VALUES($1,$2,$3,$1,'fixture','active',$4,$5,$5)`,
          [randomUUID(), id, runnerId, expires, beforeMidnight],
        );
      }
      await lease(last, new Date(Date.parse(cleanupNow) + 60_000).toISOString());
      await lease(control, cleanupNow);
      const batchOwner = (
        await db.pool.query<{ project_id: string }>(
          "SELECT project_id FROM run_batches WHERE id=$1",
          [control.batchId],
        )
      ).rows[0]!.project_id;
      const copy = randomUUID();
      await db.pool.query(
        `INSERT INTO project_version_copies(id,source_project_id,source_version_id,source_version_name,
        target_project_id,target_version_id,target_version_name,request_key,requested_by,status,created_at,updated_at)
        VALUES($1,$2,'source-version','source','copy-target',$1,'target',$1,'fixture','running',$3,$3)`,
        [copy, batchOwner, beforeMidnight],
      );
      try {
        await cleanup.request(request);
        await finish();
        expect((await read(control.previous)).items).toHaveLength(1);
      } finally {
        await db.pool.query("UPDATE project_version_copies SET status='completed' WHERE id=$1", [
          copy,
        ]);
      }
      await cleanup.request({ ...request, id: randomUUID() });
      await finish();
      expect(await read(control.previous)).toMatchObject({
        items: [],
        retainedLogAttemptId: control.retained,
      });
      for (const batch of protectedBatches) {
        expect((await read(batch.previous)).items).toHaveLength(1);
        expect((await read(batch.retained)).items).toHaveLength(1);
      }
    });
  }, 60000);

  it("defers to a live archive lease and repairs a committed deletion after a main-database lock conflict", async () => {
    await withCleanupDatabase(async ({ cleanup, request, finish }) => {
      const subject = await seedOldRounds();
      const oldBytes = (await logs.batchStoreStats([subject.batchId])).get(subject.batchId);
      await cleanup.request(request);
      const future = new Date(Date.parse(cleanupNow) + 120_000).toISOString();
      await db.pool.query(
        "UPDATE log_archive_worker_lock SET owner='archive-fixture',lease_expires_at=$1 WHERE id=1",
        [future],
      );
      try {
        expect(await cleanup.run(signal, () => true)).toBe(false);
        expect(await cleanup.current(request.databaseId)).toMatchObject({ status: "queued" });
        expect((await read(subject.previous)).items).toHaveLength(1);
        await db.pool.query("UPDATE log_archive_worker_lock SET lease_expires_at=$1 WHERE id=1", [
          cleanupNow,
        ]);
        await db.pool
          .query(`CREATE FUNCTION expiry_accounting_fault() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'fixture lock conflict after payload commit' USING ERRCODE='55P03'; END $$;
          CREATE TRIGGER expiry_accounting_fault BEFORE INSERT OR UPDATE ON run_batch_log_database_sizes
          FOR EACH ROW EXECUTE FUNCTION expiry_accounting_fault();`);
        try {
          for (let pass = 0; pass < 5 && (await read(subject.previous)).items.length; pass++)
            await cleanup.run(signal, () => true);
          expect(await read(subject.previous)).toMatchObject({
            items: [],
            retainedLogAttemptId: subject.retained,
          });
          expect(await cleanup.current(request.databaseId)).toMatchObject({
            id: request.id,
            status: "running",
          });
          expect((await logs.batchStoreStats([subject.batchId])).get(subject.batchId)).toBe(
            oldBytes,
          );
        } finally {
          await db.pool.query(
            "DROP TRIGGER expiry_accounting_fault ON run_batch_log_database_sizes; DROP FUNCTION expiry_accounting_fault()",
          );
        }
        await finish();
        expect((await logs.batchStoreStats([subject.batchId])).get(subject.batchId)).toBe(
          Buffer.byteLength("已完成轮次的业务日志"),
        );
        expect((await read(subject.retained)).items[0]?.content).toBe("已完成轮次的业务日志");
      } finally {
        await db.pool.query(
          "UPDATE log_archive_worker_lock SET owner=NULL,lease_expires_at=NULL WHERE owner='archive-fixture'",
        );
      }
    });
  }, 60000);

  it("fails closed if the actual replacement database is damaged and resumes on a new request after recovery", async () => {
    await withCleanupDatabase(async ({ cleanup, request, finish }) => {
      const subject = await seedOldRounds();
      // The final round resides wholly beyond the scan cutoff. The source database stays healthy.
      const laterDay = "2026-10-28T16:00:00.000Z";
      const latest = await appendRound({
        ...subject,
        round: 4,
        outcome: "failed",
        recordedAt: laterDay,
        content: "修复后可读取的最后一轮",
      });
      const { rows } = await db.pool.query<{ database_id: string }>(
        "SELECT database_id FROM attempt_log_database_locations WHERE attempt_id=$1",
        [latest],
      );
      const shard = rows[0]!.database_id;
      await registry.withDatabase(shard, async (pool) => {
        await pool.query("ALTER TABLE log_chunks RENAME TO fixture_missing_chunks");
      });
      try {
        await cleanup.request(request);
        await expect(finish()).rejects.toMatchObject({ code: "PLATFORM_LOG_DATABASE_UNAVAILABLE" });
        expect(await cleanup.current(request.databaseId)).toMatchObject({
          status: "failed",
          error: expect.stringContaining(shard),
        });
        const preserved = await read(subject.previous);
        expect(preserved.items).toHaveLength(1);
        expect(preserved.retainedLogAttemptId).toBeUndefined();
      } finally {
        await registry.withDatabase(shard, async (pool) => {
          await pool.query("ALTER TABLE fixture_missing_chunks RENAME TO log_chunks");
        });
      }
      const retry = { ...request, id: randomUUID() };
      await expect(cleanup.request(retry)).resolves.toMatchObject({
        id: retry.id,
        status: "queued",
      });
      await finish();
      expect(await read(subject.previous)).toMatchObject({
        items: [],
        retainedLogAttemptId: latest,
      });
      expect((await read(latest)).items).toMatchObject([{ content: "修复后可读取的最后一轮" }]);
    });
  }, 60000);
});
