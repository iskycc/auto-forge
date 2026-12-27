import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  aiEvidenceStoragePrefix,
  type IncompleteObjectUpload,
  type TemporaryObjectCleanupStore,
  type TemporaryObjectVersion,
} from "@autoforge/application";
import {
  LOG_INGESTION_STAGING_PREFIX,
  LOG_INGESTION_STAGING_RETENTION_MS,
} from "@autoforge/contracts";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPostgresDatabase, type PostgresDatabaseHandle } from "../src/postgres-database";
import { PostgresTemporaryObjectCleanup } from "../src/postgres-temporary-object-cleanup";

const postgresUrl = process.env.AUTOFORGE_TEST_POSTGRES_URL;
const platform = "cleanup-policy-platform";
const aiPrefix = aiEvidenceStoragePrefix(platform);
const logPrefix = LOG_INGESTION_STAGING_PREFIX;
const initialTime = Date.parse("2026-12-26T10:00:00.000Z");
const hour = 60 * 60_000;
const signal = new AbortController().signal;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function stagingKey() {
  return `${logPrefix}${randomUUID()}.json`;
}

function version(objectKey: string, ageMs: number, options: Partial<TemporaryObjectVersion> = {}) {
  return {
    objectKey,
    timestamp: new Date(initialTime - ageMs),
    versionId: randomUUID(),
    deleteMarker: false,
    ...options,
  };
}

function upload(objectKey: string, ageMs: number): IncompleteObjectUpload {
  return { objectKey, uploadId: randomUUID(), timestamp: new Date(initialTime - ageMs) };
}

function objectStore() {
  return {
    listTemporaryObjectVersions: vi
      .fn<TemporaryObjectCleanupStore["listTemporaryObjectVersions"]>()
      .mockResolvedValue({ items: [] }),
    listTemporaryUploads: vi
      .fn<TemporaryObjectCleanupStore["listTemporaryUploads"]>()
      .mockResolvedValue({ items: [] }),
    deleteTemporaryObjectVersions: vi
      .fn<TemporaryObjectCleanupStore["deleteTemporaryObjectVersions"]>()
      .mockResolvedValue(undefined),
    abortTemporaryUpload: vi
      .fn<TemporaryObjectCleanupStore["abortTemporaryUpload"]>()
      .mockResolvedValue(undefined),
    read: vi.fn<TemporaryObjectCleanupStore["read"]>(),
  } satisfies TemporaryObjectCleanupStore;
}

describe.skipIf(!postgresUrl)(
  "temporary object deletion policy with real PostgreSQL leases",
  () => {
    const databaseName = `af_gc_policy_${randomUUID().replaceAll("-", "")}`;
    let admin: Pool;
    let database: PostgresDatabaseHandle;
    let now: number;
    let objects: ReturnType<typeof objectStore>;
    let worker: PostgresTemporaryObjectCleanup;
    beforeAll(async () => {
      admin = new Pool({ connectionString: postgresUrl, max: 1 });
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      const connection = new URL(postgresUrl!);
      connection.pathname = `/${databaseName}`;
      database = createPostgresDatabase({
        connectionString: connection.toString(),
        poolMax: 3,
        migrationsFolder: resolve("packages/db/drizzle/postgresql"),
      });
      await database.ready;
    }, 60000);
    beforeEach(async () => {
      await database.pool.query("DELETE FROM temporary_object_cleanup_state");
      now = initialTime;
      objects = objectStore();
      worker = new PostgresTemporaryObjectCleanup(
        database,
        objects,
        { now: () => new Date(now) },
        platform,
      );
    });
    afterAll(async () => {
      await database?.close();
      if (admin) {
        await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
        await admin.end();
      }
    });

    function deleted() {
      return objects.deleteTemporaryObjectVersions.mock.calls.flatMap(([entries]) => entries);
    }

    async function lease(kind: string) {
      return (
        await database.pool.query<{
          lease_owner: string | null;
          next_at: string;
          cursor_json: string;
        }>(
          "SELECT lease_owner,next_at,cursor_json FROM temporary_object_cleanup_state WHERE kind=$1",
          [kind],
        )
      ).rows[0];
    }

    it("uses strict log and multipart deadlines and protects foreign prefixes, bad keys and an active upload of the same key", async () => {
      const age = LOG_INGESTION_STAGING_RETENTION_MS;
      const expired = version(stagingKey(), age + 1);
      const protectedVersions = [
        version(stagingKey(), age),
        version(stagingKey(), age - 1),
        version(stagingKey(), age + 1, { versionId: undefined }),
        version(`${logPrefix}unrelated.json`, 25 * hour),
        version(`${logPrefix}backup/${randomUUID()}.json`, 25 * hour),
        version(`log-ingestion/v2/${randomUUID()}.json`, 25 * hour),
        version("archive/monthly/verified.zip", 25 * hour),
      ];
      const expiredUpload = upload(stagingKey(), 24 * hour + 1);
      const currentUpload = upload(expiredUpload.objectKey, 24 * hour - 1);
      const exactUpload = upload(stagingKey(), 24 * hour);
      objects.listTemporaryObjectVersions.mockImplementation(async (prefix) => ({
        items: prefix === logPrefix ? [expired, ...protectedVersions] : [],
      }));
      objects.listTemporaryUploads.mockImplementation(async (prefix) => ({
        items:
          prefix === logPrefix
            ? [
                expiredUpload,
                currentUpload,
                exactUpload,
                { ...upload(stagingKey(), 25 * hour), uploadId: "" },
                upload("projects/project/jars/seed.jar", 25 * hour),
              ]
            : [],
      }));

      await worker.run(signal, () => true);

      expect(deleted()).toEqual([expired]);
      expect(objects.abortTemporaryUpload).toHaveBeenCalledExactlyOnceWith(expiredUpload);
    });

    it("protects delete markers with a live body on either adjacent page while advancing the stored cursor", async () => {
      const withNextBody = version(stagingKey(), hour, { deleteMarker: true });
      const ownOrphan = version(stagingKey(), hour, { deleteMarker: true });
      const unexpiredBody = version(stagingKey(), 1);
      const following = {
        key: withNextBody.objectKey,
        token: withNextBody.versionId!,
        continuationKey: "fixture-cache-marker",
      };
      objects.listTemporaryObjectVersions.mockImplementation(async (prefix, cursor) => {
        if (prefix !== logPrefix) return { items: [] };
        if (!cursor.key) return { items: [ownOrphan, withNextBody], next: following };
        // MinIO's XML lists DeleteMarker separately from Version. Even a following page
        // with only the marker from that key must preserve the previous page's body.
        return { items: [withNextBody, unexpiredBody] };
      });
      await worker.run(signal, () => true);
      expect(deleted()).toEqual([ownOrphan]);
      expect(JSON.parse((await lease("log-versions"))!.cursor_json)).toEqual(following);
      now += 10_000;
      await worker.run(signal, () => true);
      expect(objects.listTemporaryObjectVersions).toHaveBeenLastCalledWith(logPrefix, following);
      expect(deleted()).toEqual([ownOrphan]);
      expect(JSON.parse((await lease("log-versions"))!.cursor_json)).toEqual({
        key: "",
        token: "",
      });
    });

    it("uses authoritative AI lifecycle and leaves a whole prefix alone if the evidence cannot be authenticated to its case", async () => {
      const batchId = randomUUID(),
        runId = randomUUID(),
        attemptId = randomUUID();
      const earlier = new Date(now - hour - 1).toISOString();
      await database.pool.query(
        `INSERT INTO run_batches(id,suite_id,suite_name,suite_version,status,retry_limit,total_runs,environment_json,created_at,updated_at)
      VALUES($1,'suite','AI cleanup',1,'failed',0,1,'[]',$2,$2)`,
        [batchId, earlier],
      );
      await database.pool.query(
        `INSERT INTO execution_runs(id,batch_id,case_definition_id,case_version,display_name,class_name,status,attempt_count,created_at,updated_at)
      VALUES($1,$2,$1,1,'case','example.Case','failed',1,$3,$3)`,
        [runId, batchId, earlier],
      );
      const keys: TemporaryObjectVersion[] = [];
      const allow: TemporaryObjectVersion[] = [];
      const manifests = new Map<string, Uint8Array | Error>();
      const cases = [
        { label: "queued", status: "queued" },
        { label: "preparing", status: "preparing" },
        { label: "analyzing", status: "analyzing" },
        { label: "summarizing", status: "summarizing" },
        { label: "future-state", status: "unrecognized" },
        { label: "wrong-project", status: "completed", project: "another-project" },
        { label: "recent", status: "completed", jobAge: hour - 1 },
        { label: "boundary", status: "completed", jobAge: hour },
        { label: "young-part", status: "completed", objectAge: hour },
        { label: "valid", status: "completed", evidence: "valid", remove: true },
        { label: "wrong-case", status: "completed", evidence: "wrong-case" },
        { label: "wrong-attempt", status: "completed", evidence: "wrong-attempt" },
        { label: "outside-reference", status: "completed", evidence: "outside-reference" },
        { label: "broken-json", status: "completed", evidence: "broken-json" },
        { label: "oversized", status: "completed", evidence: "oversized" },
        { label: "future-manifest", status: "completed", evidence: "future-manifest" },
        { label: "missing-manifest", status: "completed", evidence: "missing-manifest" },
        { label: "different-root", status: "completed", evidence: "different-root" },
        { label: "cancelled", status: "cancelled", remove: true },
        { label: "partial", status: "partial", remove: true },
        { label: "failed", status: "failed", remove: true },
        { label: "legacy-owned", status: "completed", legacy: true, remove: true },
        { label: "legacy-unknown", legacy: true },
        { label: "new-orphan", remove: true },
      ] as const;
      type EvidenceCase = {
        label: string;
        status?: string;
        project?: string;
        jobAge?: number;
        objectAge?: number;
        evidence?: string;
        legacy?: boolean;
        remove?: boolean;
      };
      for (const testCase of cases as readonly EvidenceCase[]) {
        const id = `${runId}-${testCase.label}`;
        const root = `${testCase.legacy ? "ai-analysis/" : aiPrefix}project/${id}/${runId}/`;
        const candidate = version(`${root}parts/unused.txt`, testCase.objectAge ?? hour + 1);
        keys.push(candidate);
        if (testCase.remove) allow.push(candidate);
        if (!testCase.status) continue;
        await database.pool.query(
          `INSERT INTO ai_analysis_jobs(id,batch_id,project_id,requested_by,request_key,status,created_at,updated_at)
        VALUES($1,$2,$3,'fixture',$1,$4,$5,$6)`,
          [
            id,
            batchId,
            testCase.project ?? "project",
            testCase.status,
            earlier,
            new Date(now - (testCase.jobAge ?? hour + 1)).toISOString(),
          ],
        );
        if (!testCase.evidence) continue;
        const manifest = `${root}manifest.json`;
        await database.pool.query(
          `INSERT INTO ai_analysis_items(id,job_id,execution_run_id,attempt_id,display_name,status,evidence_key,available_at,created_at,updated_at)
        VALUES($1,$1,$2,$3,'case','completed',$4,$5,$5,$5)`,
          [
            id,
            runId,
            attemptId,
            testCase.evidence === "different-root" ? `${root}unrecognized.json` : manifest,
            earlier,
          ],
        );
        if (testCase.evidence === "missing-manifest") {
          manifests.set(
            manifest,
            Object.assign(new Error("fixture missing"), { code: "NoSuchKey" }),
          );
          continue;
        }
        if (testCase.evidence === "oversized") {
          manifests.set(manifest, Buffer.alloc(8 * 1024 * 1024 + 1));
          continue;
        }
        const body = `${root}parts/referenced.txt`;
        const stack = `${root}stacks/referenced.txt`;
        keys.push(version(manifest, 2 * hour), version(body, 2 * hour), version(stack, 2 * hour));
        manifests.set(
          manifest,
          Buffer.from(
            testCase.evidence === "broken-json"
              ? "{"
              : JSON.stringify({
                  version: testCase.evidence === "future-manifest" ? 2 : 1,
                  executionRunId: testCase.evidence === "wrong-case" ? "another-run" : runId,
                  attemptId: testCase.evidence === "wrong-attempt" ? "another-attempt" : attemptId,
                  limitations: [],
                  parts: [
                    {
                      id: "stdout",
                      objectKey:
                        testCase.evidence === "outside-reference"
                          ? `${logPrefix}unrelated.json`
                          : body,
                      sizeBytes: 10,
                    },
                  ],
                  stackParts: [{ id: "stack", objectKey: stack, sizeBytes: 10 }],
                }),
          ),
        );
      }
      const otherPlatform = version(
        `${aiEvidenceStoragePrefix("outside")}project/absent/${runId}/parts/other.txt`,
        50 * hour,
      );
      const unexpectedFile = version(`${aiPrefix}project/absent/${runId}/archive.zip`, 50 * hour);
      objects.listTemporaryObjectVersions.mockImplementation(async (prefix) => ({
        items: [...keys, otherPlatform, unexpectedFile].filter(({ objectKey }) =>
          objectKey.startsWith(prefix),
        ),
      }));
      objects.read.mockImplementation(async (key, maximumBytes) => {
        const part = manifests.get(key);
        if (!part || part instanceof Error) throw part ?? new Error("unexpected manifest read");
        return part.byteLength <= maximumBytes ? part : undefined;
      });

      await worker.run(signal, () => true);

      expect(deleted()).toHaveLength(allow.length);
      expect(deleted()).toEqual(expect.arrayContaining(allow));
    });

    it("uses a single lease across workers and prevents a superseded worker from deleting its listed objects", async () => {
      const listed = deferred();
      const release = deferred();
      const expired = version(stagingKey(), hour);
      const contender = new PostgresTemporaryObjectCleanup(
        database,
        objects,
        { now: () => new Date(now) },
        platform,
      );
      objects.listTemporaryObjectVersions.mockImplementation(async (prefix) => {
        if (prefix !== logPrefix) return { items: [] };
        listed.resolve();
        await release.promise;
        return { items: [expired] };
      });
      const first = worker.run(signal, () => true);
      try {
        await listed.promise;
        const owner = (await lease("log-versions"))!.lease_owner;
        expect(owner).toEqual(expect.any(String));
        await contender.run(signal, () => true);
        expect(
          objects.listTemporaryObjectVersions.mock.calls.filter(([prefix]) => prefix === logPrefix),
        ).toHaveLength(1);
        now += 120_001;
        const next = new Date(now + 120_000).toISOString();
        await database.pool.query(
          "UPDATE temporary_object_cleanup_state SET lease_owner='new-worker',lease_until=$1 WHERE kind='log-versions'",
          [next],
        );
      } finally {
        release.resolve();
        await first;
      }
      expect(deleted()).toEqual([]);
      expect(await lease("log-versions")).toMatchObject({ lease_owner: "new-worker" });
    });

    it("retries the same page after a MinIO failure and repairs malformed persisted cursors without deleting on that pass", async () => {
      const expired = version(stagingKey(), 2 * hour);
      const next = { key: "fixture-page", token: "fixture-version" };
      let fail = true;
      await database.pool.query(
        "INSERT INTO temporary_object_cleanup_state(kind,cursor_json) VALUES('log-versions',$1),('ai-multipart',$2)",
        [JSON.stringify(next), "{"],
      );
      objects.listTemporaryObjectVersions.mockImplementation(async (prefix) => {
        if (prefix !== logPrefix) return { items: [] };
        if (fail)
          throw Object.assign(new Error("fixture MinIO not reachable"), { code: "ECONNREFUSED" });
        return { items: [expired] };
      });
      await expect(worker.run(signal, () => true)).rejects.toBeInstanceOf(AggregateError);
      expect(deleted()).toEqual([]);
      expect(objects.listTemporaryObjectVersions).toHaveBeenCalledWith(logPrefix, next);
      expect(await lease("log-versions")).toMatchObject({
        lease_owner: null,
        cursor_json: JSON.stringify(next),
        next_at: new Date(now + 300_000).toISOString(),
      });
      expect(await lease("ai-multipart")).toMatchObject({
        lease_owner: null,
        cursor_json: '{"key":"","token":""}',
      });
      now += 299_999;
      await worker.run(signal, () => true);
      expect(
        objects.listTemporaryObjectVersions.mock.calls.filter(([prefix]) => prefix === logPrefix),
      ).toHaveLength(1);
      now++;
      fail = false;
      await worker.run(signal, () => true);
      expect(objects.listTemporaryObjectVersions).toHaveBeenCalledWith(logPrefix, next);
      expect(deleted()).toEqual([expired]);
    });

    it("replays only the remaining exact versions after a partial deletion and leaves newer versions readable", async () => {
      const oldVersion = version(stagingKey(), 2 * hour);
      const currentVersion = version(oldVersion.objectKey, 1);
      const secondOldVersion = version(stagingKey(), 2 * hour);
      const stored = new Map(
        [oldVersion, currentVersion, secondOldVersion].map((entry) => [entry.versionId, entry]),
      );
      objects.listTemporaryObjectVersions.mockImplementation(async (prefix) => ({
        items: prefix === logPrefix ? [...stored.values()] : [],
      }));
      objects.deleteTemporaryObjectVersions
        .mockImplementationOnce(async ([removed]) => {
          stored.delete(removed?.versionId);
          throw new Error("fixture response interrupted after one deletion");
        })
        .mockImplementation(async (entries) => {
          for (const entry of entries) stored.delete(entry.versionId);
        });

      await expect(worker.run(signal, () => true)).rejects.toBeInstanceOf(AggregateError);
      expect([...stored.values()]).toEqual([currentVersion, secondOldVersion]);
      expect(await lease("log-versions")).toMatchObject({
        lease_owner: null,
        cursor_json: '{"key":"","token":""}',
      });
      now += 300_000;
      await worker.run(signal, () => true);
      expect(objects.deleteTemporaryObjectVersions.mock.calls).toEqual([
        [[oldVersion, secondOldVersion]],
        [[secondOldVersion]],
      ]);
      expect([...stored.values()]).toEqual([currentVersion]);
    });

    it.each(["shutdown", "foreground load"])(
      "does not delete an in-flight listing after %s intervenes",
      async (reason) => {
        const controller = new AbortController();
        let available = true;
        objects.listTemporaryObjectVersions.mockImplementation(async () => {
          if (reason === "shutdown") controller.abort();
          else available = false;
          return { items: [version(stagingKey(), hour)] };
        });
        await worker.run(controller.signal, () => available);
        expect(deleted()).toEqual([]);
        expect(await lease("log-versions")).toMatchObject({ lease_owner: null });
        expect(objects.listTemporaryUploads).not.toHaveBeenCalled();
      },
    );
  },
);
