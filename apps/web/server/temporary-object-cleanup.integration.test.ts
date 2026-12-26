import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { aiEvidenceStoragePrefix } from "@autoforge/application";
import { LOG_INGESTION_STAGING_PREFIX } from "@autoforge/contracts";
import { createPostgresDatabase, PostgresTemporaryObjectCleanup } from "@autoforge/db/postgres";
import { MinioObjectStore } from "@autoforge/object-store";
import { Pool } from "pg";
import { expect, it } from "vitest";

const postgresUrl = process.env.AUTOFORGE_TEST_POSTGRES_URL;
const minioEndpoint = process.env.AUTOFORGE_TEST_MINIO_ENDPOINT;
const accessKey = process.env.AUTOFORGE_TEST_MINIO_ACCESS_KEY;
const secretKey = process.env.AUTOFORGE_TEST_MINIO_SECRET_KEY;
const cursor = { key: "", token: "" };

it.skipIf(!postgresUrl || !minioEndpoint || !accessKey || !secretKey)(
  "reclaims abandoned MinIO versions and multiparts while keeping live and referenced data",
  async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const name = `af_gc_${suffix}`;
    const admin = new Pool({ connectionString: postgresUrl, max: 1 });
    const connection = new URL(postgresUrl!);
    connection.pathname = `/${name}`;
    const endpoint = new URL(minioEndpoint!);
    const options = {
      endPoint: endpoint.hostname,
      port: Number(endpoint.port || (endpoint.protocol === "https:" ? 443 : 80)),
      useSSL: endpoint.protocol === "https:",
      accessKey: accessKey!,
      secretKey: secretKey!,
      bucket: `af-gc-${suffix}`,
    };
    const { Client } = createRequire(resolve("packages/object-store/package.json"))("minio") as {
      Client: new (configuration: typeof options) => {
        makeBucket(bucket: string): Promise<void>;
        setBucketVersioning(bucket: string, configuration: { Status: "Enabled" }): Promise<void>;
        putObject(bucket: string, key: string, text: string): Promise<unknown>;
        removeObject(bucket: string, key: string): Promise<void>;
        removeBucket(bucket: string): Promise<void>;
        initiateNewMultipartUpload(bucket: string, key: string, headers: object): Promise<string>;
      };
    };
    const client = new Client(options);
    const objects = new MinioObjectStore(options);
    const ownPrefix = aiEvidenceStoragePrefix(suffix);
    const foreignPrefix = aiEvidenceStoragePrefix(`other-${suffix}`);
    const prefixes = [LOG_INGESTION_STAGING_PREFIX, "ai-analysis/", "projects/"];
    await admin.query(`CREATE DATABASE "${name}"`);
    const db = createPostgresDatabase({
      connectionString: connection.toString(),
      migrationsFolder: resolve("packages/db/drizzle/postgresql"),
      poolMax: 2,
    });
    await client.makeBucket(options.bucket);
    try {
      await client.setBucketVersioning(options.bucket, { Status: "Enabled" });
      await db.ready;
      const started = Date.now();
      let now = started;
      const clock = { now: () => new Date(now) };
      const worker = new PostgresTemporaryObjectCleanup(db, objects, clock, suffix);
      const nowIso = new Date(started).toISOString();
      const batch = randomUUID(),
        run = randomUUID();
      await db.pool.query(
        `INSERT INTO run_batches(id,suite_id,suite_name,suite_version,status,retry_limit,total_runs,environment_json,created_at,updated_at)
         VALUES($1,'suite','minio cleanup',1,'failed',0,1,'[]',$2,$2)`,
        [batch, nowIso],
      );
      await db.pool.query(
        `INSERT INTO execution_runs(id,batch_id,case_definition_id,case_version,display_name,class_name,status,attempt_count,created_at,updated_at)
         VALUES($1,$2,$1,1,'测试','example.Failed','failed',1,$3,$3)`,
        [run, batch, nowIso],
      );
      for (const [job, status] of [
        ["published", "completed"],
        ["active", "analyzing"],
      ])
        await db.pool.query(
          `INSERT INTO ai_analysis_jobs(id,batch_id,project_id,requested_by,request_key,status,created_at,updated_at)
           VALUES($1,$2,'project','administrator',$1,$3,$4,$4)`,
          [job, batch, status, nowIso],
        );

      const published = `${ownPrefix}project/published/${run}/`;
      const manifestKey = `${published}manifest.json`;
      const body = `${published}parts/stdout-1.txt`;
      const stack = `${published}stacks/error-1.txt`;
      const unreferenced = `${published}parts/discarded.txt`;
      const active = `${ownPrefix}project/active/${run}/parts/stdout-1.txt`;
      const missing = `${ownPrefix}project/missing/${run}/parts/stdout-1.txt`;
      const legacyUnknown = `ai-analysis/project/missing/${run}/parts/stdout-1.txt`;
      const foreign = `${foreignPrefix}project/missing/${run}/parts/stdout-1.txt`;
      const legacyKnown = `ai-analysis/project/published/${run}/parts/discarded.txt`;
      const stage = `${LOG_INGESTION_STAGING_PREFIX}${randomUUID()}.json`;
      const hiddenStage = `${LOG_INGESTION_STAGING_PREFIX}${randomUUID()}.json`;
      const multipart = `${LOG_INGESTION_STAGING_PREFIX}${randomUUID()}.json`;
      const unrelated = "projects/project/jars/resource.jar";
      const protectedKeys = [body, stack, active, legacyUnknown, foreign, unrelated, legacyKnown];
      for (const key of [...protectedKeys, unreferenced, missing, stage, hiddenStage])
        await client.putObject(options.bucket, key, "fixture");
      await client.removeObject(options.bucket, hiddenStage);
      await client.putObject(
        options.bucket,
        manifestKey,
        JSON.stringify({
          version: 1,
          executionRunId: run,
          attemptId: run,
          limitations: [],
          parts: [{ id: "stdout-1", objectKey: body, sizeBytes: 7 }],
          stackParts: [{ id: "error-1", objectKey: stack, sizeBytes: 7 }],
        }),
      );
      await db.pool.query(
        `INSERT INTO ai_analysis_items(id,job_id,execution_run_id,attempt_id,display_name,status,evidence_key,available_at,created_at,updated_at)
         VALUES($1,'published',$1,$1,'测试','completed',$2,$3,$3,$3)`,
        [run, manifestKey, nowIso],
      );
      await client.initiateNewMultipartUpload(options.bucket, multipart, {});

      const signal = new AbortController().signal;
      expect(await worker.run(signal, () => false)).toBe(false);
      await worker.run(signal, () => true);
      expect(await objects.exists(stage)).toBe(true);
      expect(await objects.exists(unreferenced)).toBe(true);
      now += 25 * 60 * 60_000;
      await worker.run(signal, () => true);
      expect(await objects.exists(stage)).toBe(false);
      expect(await objects.exists(unreferenced)).toBe(false);
      expect(await objects.exists(missing)).toBe(false);
      expect(
        (await objects.listTemporaryUploads(LOG_INGESTION_STAGING_PREFIX, cursor)).items,
      ).toEqual([]);
      expect(
        (await objects.listTemporaryObjectVersions(LOG_INGESTION_STAGING_PREFIX, cursor)).items,
      ).toMatchObject([{ objectKey: hiddenStage, deleteMarker: true }]);
      now += 61_000;
      await worker.run(signal, () => true);
      expect(
        (await objects.listTemporaryObjectVersions(LOG_INGESTION_STAGING_PREFIX, cursor)).items,
      ).toEqual([]);
      for (const key of [...protectedKeys, manifestKey])
        expect(await objects.exists(key)).toBe(true);
      expect(Buffer.from(await objects.read(body)).toString("utf8")).toBe("fixture");
    } finally {
      try {
        for (const prefix of prefixes) {
          const uploads = await objects.listTemporaryUploads(prefix, cursor);
          for (const upload of uploads.items) await objects.abortTemporaryUpload(upload);
          const versions = await objects.listTemporaryObjectVersions(prefix, cursor);
          await objects.deleteTemporaryObjectVersions(versions.items);
        }
        await client.removeBucket(options.bucket);
      } finally {
        await db.close();
        await admin.query(`DROP DATABASE "${name}"`);
        await admin.end();
      }
    }
  },
  60000,
);
