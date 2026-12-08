import { setImmediate as yieldToRequests } from "node:timers/promises";
import { StorageInventoryIndex, storageInventorySearchText } from "./storage-inventory-index";
import { DomainError } from "@autoforge/domain";
import { opendir, stat } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";

import type {
  JarObjectStorePort,
  ObjectDirectoryReader,
  ProjectStructureService,
  RunBatchDisplayIdentityLookupPort,
} from "@autoforge/application";
import type {
  StorageInventoryCategory,
  StorageInventoryItem,
  StorageInventoryPage,
  StorageInventorySummary,
  StorageObjectDirectoryPage,
  StorageObjectDirectoryQuery,
  ObjectEntry,
} from "@autoforge/contracts";
import type { ProjectRuntimeAsset } from "@autoforge/domain";

const INVENTORY_BATCH_SIZE = 200;

export type StorageInventoryQuery = {
  cursor?: string;
  limit: number;
  category?: StorageInventoryCategory;
  query?: string;
  refresh?: boolean;
  browse?: boolean;
};

export class StorageInventoryService {
  private inventoryIndex: StorageInventoryIndex | undefined;
  private refreshInFlight: Promise<void> | undefined;
  private rescanRequested = false;
  private closed = false;

  constructor(
    private readonly options: {
      dataDirectory: string;
      objectStore: JarObjectStorePort;
      objectDirectory?: ObjectDirectoryReader;
      projectStructures: Pick<
        ProjectStructureService,
        "listRuntimeAssetsPage" | "findRuntimeAssetsByObjectKeys"
      >;
      runBatchDisplayIdentities: RunBatchDisplayIdentityLookupPort;
      objectStoreRoot: string;
      now?: () => Date;
    },
  ) {}

  private get index(): StorageInventoryIndex {
    // This disposable index is only needed by storage and diagnostics requests.
    return (this.inventoryIndex ??= new StorageInventoryIndex(
      resolve(this.options.dataDirectory, ".cache/storage-inventory-v1.sqlite"),
    ));
  }

  async list(input: StorageInventoryQuery): Promise<StorageInventoryPage> {
    assertQuery(input);
    const usesMinio = this.options.objectStore.storageKind === "minio";
    if (input.refresh) {
      this.invalidateSummary();
      if (this.refreshInFlight) this.rescanRequested = true;
      this.scheduleRefresh(usesMinio);
    }
    const status = this.index.status();
    if (!input.refresh && (!usesMinio || !status.generation)) this.scheduleRefresh(false);
    let generation = status.generation;
    let after = -1;
    if (input.cursor) {
      const parsed = input.cursor.match(/^([a-f0-9-]{36}):(\d+)$/u);
      if (!parsed)
        throw new DomainError("READ_MODEL_GENERATION_CONFLICT", "存储清单游标无效，请重新扫描。");
      generation = parsed[1]!;
      after = Number(parsed[2]);
    }
    const now = Date.now();
    const refreshing =
      input.refresh || status.leaseUntil > now || (!usesMinio && status.refreshAfter <= now);
    const snapshotState = status.failed
      ? "failed"
      : !status.generation
        ? "pending"
        : refreshing
          ? "stale"
          : "ready";
    if (!generation) return { items: [], summary: this.emptySummary(), snapshotState };
    const page = this.index.page(generation, {
      after,
      limit: input.limit,
      excludeObjects: input.browse === true,
      ...(input.category ? { category: input.category } : {}),
      ...(input.query ? { query: input.query } : {}),
    });
    return {
      items: page.items,
      summary: page.summary,
      generation,
      snapshotState,
      ...(page.nextOrdinal === undefined
        ? {}
        : { nextCursor: `${generation}:${page.nextOrdinal}` }),
    };
  }

  async listObjectDirectory(
    input: StorageObjectDirectoryQuery,
  ): Promise<StorageObjectDirectoryPage> {
    if (!this.options.objectDirectory) return { prefixes: [], items: [] };
    const page = await this.options.objectDirectory
      .listDirectory({
        prefix: input.prefix,
        limit: input.limit,
        ...(input.cursor ? { cursor: input.cursor } : {}),
      })
      .catch((cause: unknown) => {
        throw new DomainError("READ_MODEL_NODE_UNAVAILABLE", "对象目录暂不可用，请稍后重试。", {
          cause,
        });
      });
    const search = input.query?.toLocaleLowerCase("zh-CN");
    const items = (await this.mapObjects(page.items)).filter(
      (item) =>
        (!input.category || item.category === input.category) &&
        (!search || storageInventorySearchText(item).includes(search)),
    );
    return { ...page, items };
  }

  /** Diagnostics can inspect the last completed snapshot without starting filesystem/S3 scans. */
  peekSummary(): StorageInventorySummary | undefined {
    return this.index.summary();
  }

  private scheduleRefresh(includeMinio: boolean): void {
    if (this.refreshInFlight || this.closed) return;
    this.refreshInFlight = yieldToRequests()
      .then(async () => {
        if (this.closed) return;
        const token = this.index.claim(Date.now());
        if (!token) return;
        try {
          await this.buildSummary(token, includeMinio);
        } catch (error) {
          this.index.fail(token, Date.now());
          process.stderr.write(
            `${JSON.stringify({ timestamp: new Date().toISOString(), level: "error", requestId: "storage-inventory", message: "Storage inventory refresh failed", error: error instanceof Error ? error.message : String(error) })}\n`,
          );
        }
      })
      .finally(() => {
        this.refreshInFlight = undefined;
        if (this.rescanRequested) {
          this.rescanRequested = false;
          this.scheduleRefresh(this.options.objectStore.storageKind === "minio");
        }
      });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.refreshInFlight;
    this.inventoryIndex?.close();
  }

  /** Explicit worker/test entrypoint; HTTP readers never await this operation. */
  async refresh(): Promise<void> {
    this.scheduleRefresh(this.options.objectStore.storageKind === "minio");
    while (this.refreshInFlight) await this.refreshInFlight;
  }

  private emptySummary(): StorageInventorySummary {
    return {
      generatedAt: (this.options.now?.() ?? new Date()).toISOString(),
      dataDirectory: resolve(this.options.dataDirectory),
      objectStore: this.options.objectStore.storageKind,
      objectStoreRoot: this.options.objectStoreRoot,
      fileCount: 0,
      logicalBytes: 0,
      allocatedBytes: 0,
      externalReferenceCount: 0,
      externalReferenceBytes: 0,
      categories: [],
    };
  }

  private async attachRunBatchSequenceNumbers(
    items: readonly StorageInventoryItem[],
  ): Promise<StorageInventoryItem[]> {
    const batchIds = items.flatMap((item) => (item.runBatchId ? [item.runBatchId] : []));
    if (batchIds.length === 0) return [...items];
    const identities = await this.options.runBatchDisplayIdentities.listDisplayIdentities(batchIds);
    const sequenceNumberById = new Map(
      identities.map((identity) => [identity.id, identity.sequenceNumber]),
    );
    return items.map((item) => {
      const sequenceNumber = item.runBatchId ? sequenceNumberById.get(item.runBatchId) : undefined;
      return sequenceNumber ? { ...item, runBatchSequenceNumber: sequenceNumber } : item;
    });
  }

  invalidateSummary(): void {
    this.index.invalidate();
  }

  private async buildSummary(token: string, includeMinio: boolean): Promise<void> {
    let pending: StorageInventoryItem[] = [];
    let ordinal = 0;
    const flush = async () => {
      const items = await this.attachRunBatchSequenceNumbers(pending);
      this.index.append(token, ordinal, items, Date.now());
      ordinal += items.length;
      pending = [];
      await yieldToRequests();
    };
    const categories = new Map<
      StorageInventoryCategory,
      { fileCount: number; logicalBytes: number; allocatedBytes: number }
    >();
    let fileCount = 0;
    let objectFileCount = 0;
    let objectLogicalBytes = 0;
    let logicalBytes = 0;
    let allocatedBytes = 0;
    let externalReferenceCount = 0;
    let externalReferenceBytes = 0;
    for await (const item of this.entries(includeMinio)) {
      if (this.closed) {
        this.index.fail(token, Date.now());
        return;
      }
      pending.push(item);
      if (pending.length === INVENTORY_BATCH_SIZE) await flush();
      fileCount += 1;
      if (
        item.location === "object-store" ||
        (this.options.objectStore.storageKind === "local" &&
          item.location === "data-directory" &&
          item.logicalPath.startsWith("objects/"))
      ) {
        objectFileCount++;
        objectLogicalBytes = addBytes(objectLogicalBytes, item.sizeBytes);
      }
      logicalBytes = addBytes(logicalBytes, item.sizeBytes);
      allocatedBytes = addBytes(allocatedBytes, item.allocatedBytes);
      if (item.location === "external-reference") {
        externalReferenceCount += 1;
        externalReferenceBytes = addBytes(externalReferenceBytes, item.sizeBytes);
      }
      const category = categories.get(item.category) ?? {
        fileCount: 0,
        logicalBytes: 0,
        allocatedBytes: 0,
      };
      category.fileCount += 1;
      category.logicalBytes = addBytes(category.logicalBytes, item.sizeBytes);
      category.allocatedBytes = addBytes(category.allocatedBytes, item.allocatedBytes);
      categories.set(item.category, category);
    }
    if (pending.length) await flush();
    this.index.publish(
      token,
      {
        generatedAt: (this.options.now?.() ?? new Date()).toISOString(),
        dataDirectory: resolve(this.options.dataDirectory),
        objectStore: this.options.objectStore.storageKind,
        objectStoreRoot: this.options.objectStoreRoot,
        fileCount,
        ...(includeMinio || this.options.objectStore.storageKind === "local"
          ? { objectFileCount, objectLogicalBytes }
          : {}),
        logicalBytes,
        allocatedBytes,
        externalReferenceCount,
        externalReferenceBytes,
        categories: [...categories.entries()]
          .map(([category, values]) => ({ category, ...values }))
          .sort(
            (left, right) =>
              right.allocatedBytes - left.allocatedBytes ||
              left.category.localeCompare(right.category),
          ),
      },
      Date.now(),
    );
  }

  private async *entries(includeMinio: boolean): AsyncGenerator<StorageInventoryItem> {
    yield* this.localEntries();
    if (includeMinio) yield* this.objectEntries();
    yield* this.externalEntries();
  }

  private async *localEntries(): AsyncGenerator<StorageInventoryItem> {
    let pending: LocalFile[] = [];
    const root = resolve(this.options.dataDirectory);
    for await (const file of walkFiles(root)) {
      if (file.logicalPath.startsWith(".cache/storage-inventory-v1.sqlite")) continue;
      pending.push(file);
      if (pending.length < INVENTORY_BATCH_SIZE) continue;
      yield* this.mapLocalBatch(pending);
      pending = [];
    }
    if (pending.length > 0) yield* this.mapLocalBatch(pending);
  }

  private async *mapLocalBatch(files: readonly LocalFile[]): AsyncGenerator<StorageInventoryItem> {
    const objectKeys = files.flatMap((file) => {
      const key = localObjectKey(file.logicalPath);
      return key ? [key] : [];
    });
    const assets = await this.options.projectStructures.findRuntimeAssetsByObjectKeys(objectKeys);
    const assetByObjectKey = new Map(
      assets.flatMap((asset) => (asset.objectKey ? [[asset.objectKey, asset] as const] : [])),
    );
    for (const file of files) {
      const objectKey = localObjectKey(file.logicalPath);
      const asset = objectKey ? assetByObjectKey.get(objectKey) : undefined;
      yield localInventoryItem(file, objectKey, asset);
    }
  }

  private async *objectEntries(): AsyncGenerator<StorageInventoryItem> {
    let cursor: string | undefined;
    for (;;) {
      const page = await this.options.objectStore.list({
        limit: INVENTORY_BATCH_SIZE,
        ...(cursor ? { cursor } : {}),
      });
      yield* await this.mapObjects(page.items);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
  }

  private async mapObjects(objects: readonly ObjectEntry[]): Promise<StorageInventoryItem[]> {
    if (objects.length === 0) return [];
    const assets = await this.options.projectStructures.findRuntimeAssetsByObjectKeys(
      objects.map((object) => object.objectKey),
    );
    const byKey = new Map(assets.map((asset) => [asset.objectKey, asset]));
    return objects.map((object) =>
      objectInventoryItem(object, this.options.objectStoreRoot, byKey.get(object.objectKey)),
    );
  }

  private async *externalEntries(): AsyncGenerator<StorageInventoryItem> {
    let cursor: string | undefined;
    for (;;) {
      const page = await this.options.projectStructures.listRuntimeAssetsPage({
        sourceType: "url",
        limit: INVENTORY_BATCH_SIZE,
        ...(cursor ? { afterId: cursor } : {}),
      });
      for (const asset of page.items) yield externalInventoryItem(asset);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
  }
}

type LocalFile = {
  absolutePath: string;
  logicalPath: string;
  sizeBytes: number;
  allocatedBytes: number;
  createdAt?: string;
  modifiedAt: string;
};

async function* walkFiles(root: string, directory = root): AsyncGenerator<LocalFile> {
  let handle;
  try {
    handle = await opendir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const entries = [];
  for await (const entry of handle) entries.push(entry);
  entries.sort((left, right) => comparePaths(left.name, right.name));
  for (const entry of entries) {
    const absolutePath = resolve(directory, entry.name);
    const logicalPath = relative(root, absolutePath).split(sep).join("/");
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      yield* walkFiles(root, absolutePath);
      continue;
    }
    if (!entry.isFile()) continue;
    const metadata = await stat(absolutePath);
    yield {
      absolutePath,
      logicalPath,
      sizeBytes: metadata.size,
      allocatedBytes: Number.isFinite(metadata.blocks) ? metadata.blocks * 512 : metadata.size,
      ...(metadata.birthtimeMs > 0 ? { createdAt: metadata.birthtime.toISOString() } : {}),
      modifiedAt: metadata.mtime.toISOString(),
    };
  }
}

function localInventoryItem(
  file: LocalFile,
  objectKey: string | undefined,
  asset: ProjectRuntimeAsset | undefined,
): StorageInventoryItem {
  const classification = classify(file.logicalPath, objectKey, asset);
  const runBatchId = runBatchIdFromAttemptLogPath(file.logicalPath);
  return {
    id: `local:${file.logicalPath}`,
    category: classification.category,
    location: "data-directory",
    name: asset?.fileName ?? basename(file.logicalPath),
    logicalPath: file.logicalPath,
    storagePath: file.absolutePath,
    sizeBytes: file.sizeBytes,
    allocatedBytes: file.allocatedBytes,
    ...(file.createdAt ? { createdAt: file.createdAt } : {}),
    modifiedAt: file.modifiedAt,
    ...(runBatchId ? { runBatchId } : {}),
    ...(projectIdFromObjectKey(objectKey) ? { projectId: projectIdFromObjectKey(objectKey) } : {}),
    ...(asset ? { runtimeAssetId: asset.id } : {}),
    ...(classification.detail ? { detail: classification.detail } : {}),
  };
}

function objectInventoryItem(
  object: { objectKey: string; sizeBytes: number; lastModified: string },
  root: string,
  asset: ProjectRuntimeAsset | undefined,
): StorageInventoryItem {
  const classification = classify(object.objectKey, object.objectKey, asset);
  return {
    id: `object:${object.objectKey}`,
    category: classification.category,
    location: "object-store",
    name: asset?.fileName ?? basename(object.objectKey),
    logicalPath: object.objectKey,
    storagePath: `${root.replace(/\/$/u, "")}/${object.objectKey}`,
    sizeBytes: object.sizeBytes,
    // MinIO 只能报告对象内容大小，后端副本/纠删码开销由存储集群负责。
    allocatedBytes: object.sizeBytes,
    // 平台对象键不可变，因此 S3 LastModified 同时代表当前对象的创建时间。
    createdAt: object.lastModified,
    modifiedAt: object.lastModified,
    ...(projectIdFromObjectKey(object.objectKey)
      ? { projectId: projectIdFromObjectKey(object.objectKey) }
      : {}),
    ...(asset ? { runtimeAssetId: asset.id } : {}),
    ...(classification.detail ? { detail: classification.detail } : {}),
  };
}

function externalInventoryItem(asset: ProjectRuntimeAsset): StorageInventoryItem {
  return {
    id: `external:${asset.id}`,
    category: asset.kind === "jdk" ? "jdk" : "dependency",
    location: "external-reference",
    name: asset.fileName,
    logicalPath: `projects/${asset.projectId}/runtime-assets/${asset.id}`,
    storagePath: safeExternalPath(asset.url),
    sizeBytes: asset.sizeBytes,
    allocatedBytes: 0,
    createdAt: asset.createdAt,
    modifiedAt: asset.createdAt,
    projectId: asset.projectId,
    runtimeAssetId: asset.id,
    detail: asset.kind === "jdk" ? "外部 JDK 包（平台未保存文件）" : "外部依赖包（平台未保存文件）",
  };
}

function classify(
  path: string,
  objectKey: string | undefined,
  asset: ProjectRuntimeAsset | undefined,
): { category: StorageInventoryCategory; detail?: string } {
  if (objectKey?.startsWith("log-archives/"))
    return { category: "execution-log", detail: "月度离线日志归档（原日志链接继续读取）" };
  if (path.startsWith("archive-staging/"))
    return { category: "execution-log", detail: "正在生成的月度日志归档临时文件" };
  if (asset?.kind === "jdk") return { category: "jdk", detail: "JDK 运行时压缩包" };
  if (asset?.kind === "jar-bundle") return { category: "dependency", detail: "测试依赖压缩包" };
  if (/\.sqlite(?:-(?:wal|shm|journal))?$/u.test(path)) {
    return path.startsWith("attempt-logs/")
      ? { category: "execution-log", detail: sqliteDetail(path, "批次日志 SQLite") }
      : { category: "database", detail: sqliteDetail(path, "平台 SQLite") };
  }
  if (objectKey?.includes("/artifacts/")) return { category: "artifact", detail: "执行产物" };
  if (objectKey?.includes("/ddt-imports/"))
    return { category: "ddt-import", detail: "DDT 导入源文件" };
  if (objectKey?.includes("/analytics-exports/")) {
    return { category: "analytics-export", detail: "质量分析导出" };
  }
  if (objectKey?.includes("/jars/")) return { category: "case-source", detail: "用例来源 JAR" };
  if (path.startsWith("config/")) return { category: "configuration", detail: "平台配置文件" };
  if (/(?:^|\/)(?:tmp|temp|staging)(?:\/|$)|\.tmp$/iu.test(path)) {
    return { category: "temporary", detail: "临时或上传暂存文件" };
  }
  return { category: "other" };
}

function sqliteDetail(path: string, prefix: string): string {
  if (path.endsWith("-wal")) return `${prefix} WAL`;
  if (path.endsWith("-shm")) return `${prefix} 共享内存索引`;
  if (path.endsWith("-journal")) return `${prefix} 回滚日志`;
  return `${prefix} 主文件`;
}

function runBatchIdFromAttemptLogPath(path: string): string | undefined {
  return path.match(/^attempt-logs\/([^/]+)\.sqlite(?:-(?:wal|shm|journal))?$/u)?.[1];
}

function localObjectKey(path: string): string | undefined {
  return path.startsWith("objects/") ? path.slice("objects/".length) : undefined;
}

function projectIdFromObjectKey(objectKey: string | undefined): string | undefined {
  return objectKey?.match(/^projects\/([^/]+)\//u)?.[1];
}

function safeExternalPath(value: string | undefined): string {
  if (!value) return "外部地址未记录";
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}${url.search ? "?[查询参数已隐藏]" : ""}`;
  } catch {
    return "外部地址格式无效（地址已隐藏）";
  }
}

function assertQuery(input: StorageInventoryQuery): void {
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 500) {
    throw new Error("存储清单单次读取数量必须在 1 到 500 之间。");
  }
}

function comparePaths(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function addBytes(current: number, increment: number): number {
  const result = current + increment;
  if (!Number.isSafeInteger(result)) throw new Error("存储清单大小超过安全整数范围。");
  return result;
}
