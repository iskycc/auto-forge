import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import {
  createSqliteDatabase,
  SqliteAiAnalysisRepository,
  SqliteReadModelSnapshotRepository,
} from "@autoforge/db/sqlite";
import { createHash, randomUUID } from "node:crypto";
import { DEFAULT_PROJECT_ID } from "@autoforge/domain";
import { expect, it, vi } from "vitest";

it("keeps Lite snapshot and AI workers alive until an existing SQLite volume unlocks", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "autoforge-worker-startup-"));
  const databasePath = join(dataDirectory, "autoforge.sqlite");
  const migrationsFolder = resolve("packages/db/drizzle/sqlite");
  const initial = createSqliteDatabase({ databasePath, migrationsFolder });
  const now = new Date().toISOString();
  const snapshots = new SqliteReadModelSnapshotRepository(initial);
  await snapshots.request(
    "startup-snapshot",
    { kind: "public_statistics", projectId: DEFAULT_PROJECT_ID, refreshSeconds: 3600 },
    now,
  );
  const skillId = randomUUID();
  expect(
    await new SqliteAiAnalysisRepository(initial).skills.reserve(
      {
        id: skillId,
        name: "expired-skill",
        description: "",
        enabled: false,
        fileCount: 1,
        sizeBytes: 0,
        manifest: {
          schemaVersion: 1,
          files: [
            {
              path: "SKILL.md",
              sha256: createHash("sha256").digest("hex"),
              sizeBytes: 0,
              text: true,
            },
          ],
        },
        updatedAt: now,
      },
      now,
    ),
  ).toBe(true);
  initial.close();

  const writer = new Database(databasePath);
  writer.pragma("locking_mode = EXCLUSIVE");
  writer.exec("BEGIN EXCLUSIVE");
  writer.prepare("SELECT 1 FROM _autoforge_migrations LIMIT 1").get();
  const events: unknown[] = [];
  const errors: unknown[] = [];
  const workers = ["read-model-thread", "ai-analysis-thread"].map((entry) => {
    const worker = new Worker(new URL(`../dist-server/server/${entry}.js`, import.meta.url), {
      workerData: {
        mode: "lite",
        databasePath,
        migrationsFolder,
        dataDirectory,
        masterKey: Buffer.alloc(32).toString("base64"),
        prioritySignal: new SharedArrayBuffer(8),
      },
    });
    worker.on("message", (event: unknown) => events.push(event));
    worker.on("error", (error) => errors.push(error));
    return worker;
  });
  try {
    const lock = { database: "sqlite", errorCode: "SQLITE_BUSY" };
    await vi.waitFor(
      () => {
        expect(errors).toEqual([]);
        expect(events).toContainEqual({
          kind: "database_contention",
          context: { ...lock, operation: "snapshot.sqlite.initialize" },
        });
        expect(events).toContainEqual({
          databaseContention: { ...lock, operation: "ai.sqlite.initialize" },
        });
      },
      { timeout: 8_000 },
    );
    writer.close();

    const observer = createSqliteDatabase({ databasePath, migrationsFolder, access: "read-only" });
    try {
      const repository = new SqliteReadModelSnapshotRepository(observer);
      await vi.waitFor(
        async () => {
          expect(await repository.get("startup-snapshot")).toMatchObject({
            generation: expect.any(String),
          });
          expect(
            observer.client.prepare("SELECT id FROM ai_skills WHERE id=?").get(skillId),
          ).toBeUndefined();
        },
        { timeout: 8_000 },
      );
    } finally {
      observer.close();
    }
    await Promise.all(
      workers.map(async (worker) => {
        const exited = once(worker, "exit");
        worker.postMessage("stop");
        await expect(exited).resolves.toEqual([0]);
      }),
    );
    expect(errors).toEqual([]);
  } finally {
    if (writer.open) writer.close();
    await Promise.all(workers.map((worker) => worker.terminate()));
    await rm(dataDirectory, { recursive: true, force: true });
  }
}, 25_000);
