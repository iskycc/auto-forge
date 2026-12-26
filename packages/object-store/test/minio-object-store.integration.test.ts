import { Readable } from "node:stream";
import { createHash, randomUUID } from "node:crypto";

import { Client } from "minio";
import { describe, expect, it } from "vitest";

import { MinioObjectStore } from "../src/minio-object-store";

const endpoint = process.env.AUTOFORGE_TEST_MINIO_ENDPOINT;
const accessKey = process.env.AUTOFORGE_TEST_MINIO_ACCESS_KEY;
const secretKey = process.env.AUTOFORGE_TEST_MINIO_SECRET_KEY;

describe.skipIf(!endpoint || !accessKey || !secretKey)("MinioObjectStore", () => {
  it("requires the exact null version in an unversioned bucket and keeps all objects if a deletion batch is malformed", async () => {
    const url = new URL(endpoint!);
    const bucket = `autoforge-${randomUUID()}`;
    const options = {
      endPoint: url.hostname,
      port: Number(url.port),
      useSSL: url.protocol === "https:",
      accessKey: accessKey!,
      secretKey: secretKey!,
      bucket,
    };
    const client = new Client(options);
    const store = new MinioObjectStore(options);
    const prefix = "temporary/";
    const expired = `${prefix}expired.json`;
    const protectedKey = `${prefix}live.json`;
    const oversized = `${prefix}large-manifest.json`;
    const start = { key: "", token: "" };
    await client.makeBucket(bucket);
    try {
      await client.putObject(bucket, expired, "expired");
      await client.putObject(bucket, protectedKey, "live");
      const { items } = await store.listTemporaryObjectVersions(prefix, start);
      const candidate = items.find(({ objectKey }) => objectKey === expired)!;
      const protectedVersion = items.find(({ objectKey }) => objectKey === protectedKey)!;
      expect(candidate).toMatchObject({ versionId: "null", deleteMarker: false });
      await expect(
        store.deleteTemporaryObjectVersions([
          candidate,
          { ...protectedVersion, versionId: undefined },
        ]),
      ).rejects.toThrow("exact version ID");
      expect(await store.exists(expired)).toBe(true);
      await store.deleteTemporaryObjectVersions([candidate]);
      expect(await store.exists(expired)).toBe(false);
      expect(Buffer.from(await store.read(protectedKey)).toString()).toBe("live");
      expect((await store.listTemporaryObjectVersions(prefix, start)).items).toEqual([
        protectedVersion,
      ]);
      await client.putObject(bucket, oversized, Buffer.alloc(1024 * 1024, 65));
      await expect(store.read(oversized, 1024)).resolves.toBeUndefined();
      await expect(store.readRange(oversized, 0, 4)).resolves.toEqual(Buffer.from("AAAA"));
    } finally {
      await client.removeObjects(bucket, [expired, protectedKey, oversized]);
      await client.removeBucket(bucket);
    }
  });

  it("deletes a listed older version and aborts only one upload when a newer version and another upload share the key", async () => {
    const url = new URL(endpoint!);
    const bucket = `autoforge-${randomUUID()}`;
    const options = {
      endPoint: url.hostname,
      port: Number(url.port),
      useSSL: url.protocol === "https:",
      accessKey: accessKey!,
      secretKey: secretKey!,
      bucket,
    };
    const client = new Client(options);
    const store = new MinioObjectStore(options);
    const key = "temporary/reused.json";
    const start = { key: "", token: "" };
    await client.makeBucket(bucket);
    try {
      await client.setBucketVersioning(bucket, { Status: "Enabled" });
      await client.putObject(bucket, key, "old");
      const candidate = (await store.listTemporaryObjectVersions(key, start)).items[0]!;
      const oldUploadId = await client.initiateNewMultipartUpload(bucket, key, {});
      const currentUploadId = await client.initiateNewMultipartUpload(bucket, key, {});
      await client.putObject(bucket, key, "newer version");
      const upload = (await store.listTemporaryUploads(key, start)).items.find(
        ({ uploadId }) => uploadId === oldUploadId,
      )!;
      await store.abortTemporaryUpload(upload);
      await store.abortTemporaryUpload(upload);
      await store.deleteTemporaryObjectVersions([candidate]);
      expect(Buffer.from(await store.read(key)).toString()).toBe("newer version");
      expect((await store.listTemporaryObjectVersions(key, start)).items).toHaveLength(1);
      expect(
        (await store.listTemporaryUploads(key, start)).items.map(({ uploadId }) => uploadId),
      ).toEqual([currentUploadId]);
    } finally {
      const tasks = (await store.listTemporaryUploads(key, start)).items;
      for (const task of tasks) await store.abortTemporaryUpload(task);
      await store.deleteTemporaryObjectVersions(
        (await store.listTemporaryObjectVersions(key, start)).items,
      );
      await client.removeBucket(bucket);
    }
  });

  it("continues a temporary object scan after deleting the last version from the previous page", async () => {
    const url = new URL(endpoint!);
    const bucket = `autoforge-${randomUUID()}`;
    const options = {
      endPoint: url.hostname,
      port: Number(url.port),
      useSSL: url.protocol === "https:",
      accessKey: accessKey!,
      secretKey: secretKey!,
      bucket,
    };
    const client = new Client(options);
    const store = new MinioObjectStore(options);
    const prefix = "temporary/";
    const start = { key: "", token: "" };
    await client.makeBucket(bucket);
    try {
      await client.setBucketVersioning(bucket, { Status: "Enabled" });
      for (let index = 0; index < 151; index++)
        await client.putObject(bucket, `${prefix}${index.toString().padStart(3, "0")}`, "fixture");
      const first = await store.listTemporaryObjectVersions(prefix, start);
      expect(first.items).toHaveLength(150);
      expect(first.next).toMatchObject({ key: `${prefix}149`, token: expect.any(String) });
      await store.deleteTemporaryObjectVersions(first.items);
      const remaining = await store.listTemporaryObjectVersions(prefix, first.next!);
      expect(remaining.items).toMatchObject([{ objectKey: `${prefix}150`, deleteMarker: false }]);
      expect(remaining.next).toBeUndefined();
    } finally {
      for (let page = 0; page < 3; page++) {
        const versions = await store.listTemporaryObjectVersions(prefix, start);
        await store.deleteTemporaryObjectVersions(versions.items);
        if (!versions.next) break;
      }
      await client.removeBucket(bucket);
    }
  });

  it("lists immediate objects and prefixes using the continuation token for the same level", async () => {
    const url = new URL(endpoint!);
    const bucket = `autoforge-${randomUUID()}`;
    const options = {
      endPoint: url.hostname,
      port: Number(url.port),
      useSSL: url.protocol === "https:",
      accessKey: accessKey!,
      secretKey: secretKey!,
      bucket,
    };
    const client = new Client(options);
    await client.makeBucket(bucket);
    const store = new MinioObjectStore(options);
    const objects = [
      "a/",
      "a/top.txt",
      "a/用例/deeper.txt",
      "a/用例/more/leaf.txt",
      "b/side.txt",
      "readme.txt",
    ];
    try {
      for (const key of objects.slice(1)) await client.putObject(bucket, key, "fixture");
      const root = await store.listDirectory({ prefix: "", limit: 2 });
      expect(root).toMatchObject({
        prefixes: ["a/", "b/"],
        items: [],
        nextCursor: expect.any(String),
      });
      const rest = await store.listDirectory({ prefix: "", limit: 2, cursor: root.nextCursor! });
      expect(rest.prefixes).toEqual([]);
      expect(rest.items.map((entry) => entry.objectKey)).toEqual(["readme.txt"]);
      await client.putObject(bucket, "a/", Buffer.alloc(0));
      const level = await store.listDirectory({ prefix: "a/", limit: 10 });
      expect(level.prefixes).toEqual(["a/用例/"]);
      expect(level.items.map((entry) => entry.objectKey)).toEqual(["a/top.txt"]);
      const next = await store.listDirectory({ prefix: "a/用例/", limit: 10 });
      expect(next.prefixes).toEqual(["a/用例/more/"]);
      expect(next.items.map((entry) => entry.objectKey)).toEqual(["a/用例/deeper.txt"]);
    } finally {
      await client.removeObjects(bucket, objects);
      await client.removeBucket(bucket);
    }
  });

  it("writes, lists, reads and deletes an immutable JAR", async () => {
    const url = new URL(endpoint!);
    const bucket = `autoforge-${randomUUID()}`;
    const options = {
      endPoint: url.hostname,
      port: Number(url.port),
      useSSL: url.protocol === "https:",
      accessKey: accessKey!,
      secretKey: secretKey!,
      bucket,
    };
    const client = new Client(options);
    await client.makeBucket(bucket);
    const store = new MinioObjectStore(options);
    const content = new TextEncoder().encode("minio fixture");
    const sha256 = createHash("sha256").update(content).digest("hex");
    try {
      await expect(store.ready()).resolves.toBeUndefined();
      const usage = await store.readUsage();
      expect(usage.metrics).toContainEqual(
        expect.objectContaining({ key: "bucket", value: bucket }),
      );
      expect(usage.metrics).toContainEqual(
        expect.objectContaining({ key: "versioning", value: "未启用" }),
      );
      const written = await store.putJar("project-1", sha256, content);
      expect(written.created).toBe(true);
      await expect(store.exists(written.objectKey)).resolves.toBe(true);
      expect(
        (await store.list({ limit: 10, prefix: "projects/project-1/jars/" })).items,
      ).toHaveLength(1);
      await expect(store.read(written.objectKey)).resolves.toEqual(Buffer.from(content));
      await expect(store.read(written.objectKey, content.length)).resolves.toEqual(
        Buffer.from(content),
      );
      await expect(store.read(written.objectKey, content.length - 1)).resolves.toBeUndefined();
      await expect(store.exists(written.objectKey)).resolves.toBe(true);
      expect(Buffer.from(await store.readRange(written.objectKey, 2, 4))).toEqual(
        Buffer.from(content).subarray(2, 6),
      );
      expect(Array.from(await store.readRange(written.objectKey, content.byteLength, 0))).toEqual(
        [],
      );
      await expect(store.readRange(written.objectKey, -1, 1)).rejects.toThrow();
      await expect(store.readRange(written.objectKey, content.byteLength + 1, 0)).rejects.toThrow();
      await expect(store.readRange(written.objectKey, content.byteLength - 1, 4)).rejects.toThrow();

      const streamed = await store.openRead(written.objectKey);
      expect(streamed.sizeBytes).toBe(content.byteLength);
      expect(Buffer.concat(await Readable.from(streamed.content).toArray())).toEqual(
        Buffer.from(content),
      );
      await store.delete(written.objectKey);
      await expect(store.exists(written.objectKey)).resolves.toBe(false);
    } finally {
      await client.removeBucket(bucket);
    }
  });
});
