import type {
  IncompleteObjectUpload,
  JarObjectStorePort,
  ObjectDirectoryReader,
  ObjectWriteResult,
  TemporaryObjectCleanupStore,
  TemporaryObjectVersion,
} from "@autoforge/application";
import type { ObjectEntry, TemporaryObjectCursor } from "@autoforge/contracts";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { Client, type BucketItem, type ClientOptions } from "minio";

export type MinioObjectStoreOptions = ClientOptions & {
  bucket: string;
};

export class MinioObjectStore
  implements JarObjectStorePort, ObjectDirectoryReader, TemporaryObjectCleanupStore
{
  readonly storageKind = "minio" as const;
  private readonly client: Client;
  private readonly bucket: string;

  constructor(options: MinioObjectStoreOptions) {
    this.client = new Client(options);
    this.bucket = options.bucket;
  }

  async putJar(projectId: string, sha256: string, content: Uint8Array): Promise<ObjectWriteResult> {
    validateScopeId(projectId);
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Object SHA-256 is invalid.");
    const objectKey = `projects/${projectId}/jars/${sha256.slice(0, 2)}/${sha256}.jar`;
    try {
      await this.client.statObject(this.bucket, objectKey);
      return { objectKey, created: false };
    } catch (error) {
      if (!isMissingObject(error)) throw error;
    }
    await this.client.putObject(this.bucket, objectKey, Buffer.from(content), content.byteLength, {
      "Content-Type": "application/java-archive",
      "X-Amz-Meta-Sha256": sha256,
    });
    return { objectKey, created: true };
  }

  async putObject(input: {
    objectKey: string;
    sha256: string;
    sizeBytes: number;
    mediaType: string;
    content: AsyncIterable<Uint8Array>;
  }): Promise<ObjectWriteResult> {
    validateObjectKey(input.objectKey);
    validateObjectMetadata(input.sha256, input.sizeBytes);
    try {
      const existing = await this.client.statObject(this.bucket, input.objectKey);
      if (existing.size !== input.sizeBytes) throw new Error("Existing object size is invalid.");
      return { objectKey: input.objectKey, created: false };
    } catch (error) {
      if (!isMissingObject(error)) throw error;
    }
    const digest = createHash("sha256");
    let sizeBytes = 0;
    const verifiedContent = async function* () {
      for await (const chunk of input.content) {
        sizeBytes += chunk.byteLength;
        if (sizeBytes > input.sizeBytes) throw new Error("Object exceeds its declared size.");
        digest.update(chunk);
        yield Buffer.from(chunk);
      }
    };
    await this.client.putObject(
      this.bucket,
      input.objectKey,
      Readable.from(verifiedContent()),
      input.sizeBytes,
      { "Content-Type": input.mediaType, "X-Amz-Meta-Sha256": input.sha256 },
    );
    if (sizeBytes !== input.sizeBytes || digest.digest("hex") !== input.sha256) {
      await this.client.removeObject(this.bucket, input.objectKey);
      throw new Error("Object content does not match its declaration.");
    }
    return { objectKey: input.objectKey, created: true };
  }

  async delete(objectKey: string): Promise<void> {
    validateObjectKey(objectKey);
    await this.client.removeObject(this.bucket, objectKey);
  }

  async listTemporaryObjectVersions(prefix: string, cursor: TemporaryObjectCursor) {
    validateObjectKey(prefix);
    const page = await this.client.listObjectsQuery(this.bucket, prefix, "", {
      Delimiter: "",
      MaxKeys: 150,
      IncludeVersion: true,
      keyMarker: cursor.continuationKey ?? encodeQueryValue(cursor.key),
      versionIdMarker: encodeQueryValue(cursor.token),
    });
    const items = page.objects.flatMap((object) => {
      if (!object.name?.startsWith(prefix) || !object.lastModified) return [];
      const versionId =
        "versionId" in object && typeof object.versionId === "string"
          ? object.versionId
          : undefined;
      return [
        {
          objectKey: object.name,
          timestamp: object.lastModified,
          versionId,
          deleteMarker: "isDeleteMarker" in object && object.isDeleteMarker === true,
        },
      ];
    });
    if (!page.isTruncated || !page.keyMarker) return { items };
    // MinIO can append cache metadata to the continuation marker. Compare actual keys
    // when checking whether different versions of an object can straddle two pages.
    const boundaryKey = items.reduce(
      (last, { objectKey }) =>
        Buffer.compare(Buffer.from(objectKey), Buffer.from(last)) > 0 ? objectKey : last,
      "",
    );
    return {
      items,
      next: {
        key: boundaryKey,
        token: page.versionIdMarker ?? "",
        continuationKey: encodeQueryValue(decodeURIComponent(page.keyMarker)),
      },
    };
  }

  async listTemporaryUploads(prefix: string, cursor: TemporaryObjectCursor) {
    validateObjectKey(prefix);
    const page = await this.client.listIncompleteUploadsQuery(
      this.bucket,
      prefix,
      cursor.key,
      encodeQueryValue(cursor.token),
      "",
    );
    const window = page.uploads.slice(0, 100);
    const last = window.at(-1);
    return {
      items: window
        .filter(({ key }) => key.startsWith(prefix))
        .map(({ key, uploadId, initiated }) => ({
          objectKey: key,
          uploadId,
          timestamp: initiated,
        })),
      ...(last && (page.isTruncated || window.length < page.uploads.length)
        ? { next: { key: last.key, token: last.uploadId } }
        : {}),
    };
  }

  async deleteTemporaryObjectVersions(entries: TemporaryObjectVersion[]) {
    if (!entries.length) return;
    const targets = entries.map(({ objectKey, versionId }) => {
      validateObjectKey(objectKey);
      if (!versionId) throw new Error("Temporary object deletion requires an exact version ID.");
      return { name: objectKey, versionId };
    });
    const errors = await this.client.removeObjects(this.bucket, targets);
    if (errors.some((item) => item?.Error))
      throw new Error("MinIO rejected deletion of one or more temporary object versions.");
  }

  async abortTemporaryUpload(entry: IncompleteObjectUpload) {
    validateObjectKey(entry.objectKey);
    if (!entry.uploadId) throw new Error("Temporary upload deletion requires an exact upload ID.");
    try {
      await this.client.abortMultipartUpload(this.bucket, entry.objectKey, entry.uploadId);
    } catch (error) {
      if (
        !error ||
        typeof error !== "object" ||
        !("code" in error) ||
        error.code !== "NoSuchUpload"
      )
        throw error;
    }
  }

  async exists(objectKey: string): Promise<boolean> {
    validateObjectKey(objectKey);
    try {
      await this.client.statObject(this.bucket, objectKey);
      return true;
    } catch (error) {
      if (isMissingObject(error)) return false;
      throw error;
    }
  }

  async list(input: { cursor?: string; limit: number; prefix?: string }) {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 200) {
      throw new Error("Object list limit must be between 1 and 200.");
    }
    if (input.prefix) validateObjectKey(input.prefix);
    if (input.cursor) validateObjectKey(input.cursor);

    const stream = this.client.listObjectsV2(
      this.bucket,
      input.prefix ?? "",
      true,
      input.cursor ?? "",
    );
    const items: ObjectEntry[] = [];
    for await (const item of stream as unknown as AsyncIterable<BucketItem>) {
      const object = toObjectEntry(item);
      if (!object) continue;
      items.push(object);
      if (items.length > input.limit) break;
    }
    const pageItems = items.slice(0, input.limit);
    const result: { items: ObjectEntry[]; nextCursor?: string } = { items: pageItems };
    const lastItem = pageItems.at(-1);
    if (items.length > input.limit && lastItem) result.nextCursor = lastItem.objectKey;
    return result;
  }

  async listDirectory(input: { prefix: string; cursor?: string; limit: number }) {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)
      throw new Error("Directory list limit must be between 1 and 100.");
    if (input.prefix) validateObjectKey(input.prefix);
    const page = await this.client.listObjectsV2Query(
      this.bucket,
      input.prefix,
      input.cursor ?? "",
      "/",
      input.limit,
      "",
    );
    const prefixes: string[] = [];
    const items: ObjectEntry[] = [];
    for (const entry of page.objects) {
      if (entry.prefix) prefixes.push(entry.prefix);
      else {
        const object = toObjectEntry(entry);
        // Some S3 clients create a zero-byte key for the directory itself.
        if (object && object.objectKey !== input.prefix) items.push(object);
      }
    }
    return {
      prefixes,
      items,
      ...(page.isTruncated && page.nextContinuationToken
        ? { nextCursor: page.nextContinuationToken }
        : {}),
    };
  }

  async openRead(objectKey: string) {
    validateObjectKey(objectKey);
    const metadata = await this.client.statObject(this.bucket, objectKey);
    return {
      sizeBytes: metadata.size,
      content: await this.client.getObject(this.bucket, objectKey),
    };
  }

  async readRange(objectKey: string, offset: number, length: number): Promise<Uint8Array> {
    validateObjectKey(objectKey);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > 16 * 1024 * 1024
    )
      throw new Error("Invalid object read range.");
    if (length === 0) {
      const metadata = await this.client.statObject(this.bucket, objectKey);
      if (offset > metadata.size) throw new Error("Object range exceeds stored size.");
      return new Uint8Array();
    }
    const stream = await this.client.getPartialObject(this.bucket, objectKey, offset, length);
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > length) {
        stream.destroy();
        throw new Error("Oversized object range.");
      }
      chunks.push(Buffer.from(chunk));
    }
    if (bytes !== length) throw new Error("Incomplete object range.");
    return Buffer.concat(chunks);
  }

  read(objectKey: string): Promise<Uint8Array>;
  read(objectKey: string, maximumBytes: number): Promise<Uint8Array | undefined>;
  async read(objectKey: string, maximumBytes = Infinity): Promise<Uint8Array | undefined> {
    validateObjectKey(objectKey);
    const stream = await this.client.getObject(this.bucket, objectKey);
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maximumBytes) {
        stream.destroy();
        return;
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks, bytes);
  }

  async ready(): Promise<void> {
    if (!(await this.client.bucketExists(this.bucket))) {
      throw new Error(`MinIO bucket ${this.bucket} does not exist.`);
    }
  }

  async readUsage(): Promise<import("@autoforge/contracts").InfrastructureUsageSample> {
    await this.ready();
    const region = await this.client.getBucketRegionAsync(this.bucket);
    let versioning = "未提供";
    const notes = [
      "对象数量与占用由平台存储清单快照另行提供；打开此面板不会遍历整个 bucket。MinIO 保存 JAR、运行依赖、产物和归档，执行状态仍在主数据库中。",
    ];
    try {
      const configuration = await this.client.getBucketVersioning(this.bucket);
      versioning =
        configuration.Status === "Enabled"
          ? "已启用"
          : configuration.Status === "Suspended"
            ? "已暂停"
            : "未启用";
    } catch {
      notes.push(
        "当前账号或存储服务未提供 bucket 版本控制信息，其他指标仍可查看。未自动修改存储权限。",
      );
    }
    return {
      metrics: [
        { key: "bucket", label: "平台 Bucket", value: this.bucket, unit: "text" },
        { key: "region", label: "存储区域", value: region, unit: "text" },
        { key: "versioning", label: "Bucket 版本控制", value: versioning, unit: "text" },
      ],
      notes,
    };
  }
}

// These SDK methods insert some listing markers into the query without URI-escaping them.
function encodeQueryValue(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function validateObjectKey(objectKey: string): void {
  if (
    !objectKey ||
    objectKey.startsWith("/") ||
    objectKey.includes("..") ||
    objectKey.includes("\\")
  ) {
    throw new Error("Object key is invalid.");
  }
}

function toObjectEntry(item: BucketItem): ObjectEntry | undefined {
  if (!("name" in item) || !item.name || !item.lastModified) return;
  return {
    objectKey: item.name,
    sizeBytes: item.size,
    lastModified: item.lastModified.toISOString(),
    ...(item.etag ? { etag: item.etag } : {}),
  };
}

function validateObjectMetadata(sha256: string, sizeBytes: number): void {
  if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new Error("Object metadata is invalid.");
  }
}

function validateScopeId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new Error("Object project scope is invalid.");
  }
}

function isMissingObject(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? String(error.code) : "";
  return code === "NoSuchKey" || code === "NotFound";
}
