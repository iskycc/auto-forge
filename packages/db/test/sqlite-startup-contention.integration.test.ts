import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readModelKey, ReadModelSnapshotService } from "@autoforge/application";
import { builtInRoleDefinitions, DEFAULT_PROJECT_ID } from "@autoforge/domain";
import type { ReadModelQuery } from "@autoforge/contracts";
import { expect, it } from "vitest";

import { createSqliteDatabase, isSqliteLockContentionError } from "../src/database";
import { SqliteIdentityAccessRepository } from "../src/sqlite-identity-access";
import { SqlitePlatformOperationsRepository } from "../src/sqlite-platform-operations";
import { SqliteReadModelSnapshotRepository } from "../src/sqlite-read-model-snapshots";

it("checks existing startup defaults while a writer holds the WAL lock and still applies changed defaults", async () => {
  const directory = await mkdtemp(join(tmpdir(), "autoforge-startup-defaults-"));
  const databasePath = join(directory, "autoforge.sqlite");
  const database = createSqliteDatabase({
    databasePath,
    migrationsFolder: resolve(import.meta.dirname, "../drizzle/sqlite"),
    busyTimeoutMs: 0,
  });
  const writer = new Database(databasePath);
  const identity = new SqliteIdentityAccessRepository(database);
  const operations = new SqlitePlatformOperationsRepository(database);
  const initialTime = "2026-12-08T08:00:00.000Z";
  const restartedAt = "2026-12-08T08:10:00.000Z";
  const policy = {
    category: "log" as const,
    retentionDays: 90,
    minimumDays: 7,
    maximumDays: 730,
    updatedAt: initialTime,
    revision: 1,
  };
  try {
    await identity.ensureBuiltInRoles(builtInRoleDefinitions, initialTime);
    await operations.ensureRetentionPolicies([policy]);
    writer.exec("BEGIN IMMEDIATE");
    await expect(
      identity.ensureBuiltInRoles(builtInRoleDefinitions, restartedAt),
    ).resolves.toBeUndefined();
    await expect(
      operations.ensureRetentionPolicies([
        { ...policy, retentionDays: 120, updatedAt: restartedAt },
      ]),
    ).resolves.toBeUndefined();
    expect(writer.inTransaction).toBe(true);
    writer.exec("COMMIT");

    const role = { ...builtInRoleDefinitions[0]!, description: "Updated platform role" };
    await identity.ensureBuiltInRoles([role], restartedAt);
    expect(
      database.client.prepare("SELECT description, updated_at FROM roles WHERE id=?").get(role.id),
    ).toEqual({ description: role.description, updated_at: restartedAt });
    await operations.ensureRetentionPolicies([
      { ...policy, category: "queue", updatedAt: restartedAt },
    ]);
    expect(await operations.listRetentionPolicies()).toEqual([
      policy,
      { ...policy, category: "queue", updatedAt: restartedAt },
    ]);
  } finally {
    writer.close();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

it("serves cached or pending statistics while a writer blocks snapshot registration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "autoforge-startup-snapshots-"));
  const databasePath = join(directory, "autoforge.sqlite");
  const database = createSqliteDatabase({
    databasePath,
    migrationsFolder: resolve(import.meta.dirname, "../drizzle/sqlite"),
    busyTimeoutMs: 0,
  });
  const writer = new Database(databasePath);
  const repository = new SqliteReadModelSnapshotRepository(database);
  const service = new ReadModelSnapshotService(repository, {
    now: () => new Date("2026-12-08T08:02:00.000Z"),
  });
  const publishedAt = "2026-12-08T08:00:00.000Z";
  const expiredAt = "2026-12-08T08:01:00.000Z";
  const cached: ReadModelQuery = {
    kind: "public_statistics",
    projectId: DEFAULT_PROJECT_ID,
    refreshSeconds: 5,
  };
  const cold = { ...cached, refreshSeconds: 10 };
  const retry = { readCachedOn: isSqliteLockContentionError };
  try {
    await repository.request(readModelKey(cached), cached, publishedAt);
    const lease = (await repository.claim(publishedAt, expiredAt, "published-generation"))!;
    const payload = { caseCount: 17_265 };
    expect(await repository.complete(lease, payload, publishedAt, expiredAt)).toBe(true);
    writer.exec("BEGIN IMMEDIATE");

    await expect(service.read(cached, retry)).resolves.toMatchObject({
      state: "stale",
      generatedAt: publishedAt,
      payload,
    });
    await expect(service.read(cold, retry)).resolves.toMatchObject({
      state: "pending",
      payload: null,
      synchronized: false,
    });
    expect(await repository.get(readModelKey(cold))).toBeNull();

    writer.exec("COMMIT");
    await expect(service.read(cold, retry)).resolves.toMatchObject({ state: "pending" });
    expect(await repository.get(readModelKey(cold))).not.toBeNull();
  } finally {
    writer.close();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);
