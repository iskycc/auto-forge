import {
  createProjectVersionInputSchema,
  createTestStageInputSchema,
  deleteProjectStructureInputSchema,
  renameTestStageInputSchema,
  jenkinsDependencyPublicationInputSchema,
  jenkinsDependencyUploadInputSchema,
  projectAdapterConfigurationInputSchema,
  runtimeAssetUrlInputSchema,
  runtimeAssetUsageQuerySchema,
  type CleanupUnusedRuntimeAssetsInput,
  type RuntimeAssetUsageQuery,
  type CreateProjectVersionInput,
  type CreateTestStageInput,
  type DeleteProjectStructureInput,
  type RenameTestStageInput,
  type JenkinsDependencyPublicationInput,
  type ProjectAdapterConfigurationInput,
  type RuntimeAssetUrlInput,
} from "@autoforge/contracts";
import {
  DomainError,
  isDomainError,
  type ProjectVersion,
  type ProjectRuntimeAsset,
  type RuntimeArchiveFormat,
  type RuntimeAssetKind,
} from "@autoforge/domain";

import type {
  Clock,
  IdGenerator,
  JarObjectStorePort,
  ProjectStructureRepository,
  CreateProjectRuntimeAssetRecord,
  VersionRuntimeAssetReplacement,
} from "./ports";

const RUNTIME_ASSET_CLEANUP_PAGE_SIZE = 20;

type UploadedRuntimeAssetInput = {
  projectId: string;
  kind: RuntimeAssetKind;
  fileName: string;
  content: AsyncIterable<Uint8Array>;
  sizeBytes: number;
  sha256: string;
  archiveFormat: RuntimeArchiveFormat;
  actorId?: string;
};

export class ProjectStructureService {
  constructor(
    private readonly structures: ProjectStructureRepository,
    private readonly objectStore: JarObjectStorePort,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  list(projectId: string) {
    return this.structures.list(projectId);
  }

  getVersionRuntimeConfiguration(projectId: string, versionId: string) {
    return this.structures.getAdapterConfiguration(projectId, versionId);
  }

  listRuntimeAssetsPage(input: { sourceType?: "upload" | "url"; afterId?: string; limit: number }) {
    return this.structures.listRuntimeAssetsPage(input);
  }

  findRuntimeAssetsByObjectKeys(objectKeys: readonly string[]) {
    return this.structures.findRuntimeAssetsByObjectKeys(objectKeys);
  }

  listRuntimeAssetUsagesPage(input: RuntimeAssetUsageQuery) {
    return this.structures.listRuntimeAssetUsagesPage(runtimeAssetUsageQuerySchema.parse(input));
  }

  createVersion(projectId: string, input: CreateProjectVersionInput) {
    const validated = createProjectVersionInputSchema.parse(input);
    return this.structures.createVersion({
      id: this.ids.next(),
      projectId,
      name: validated.name,
      normalizedName: normalizeProjectStructureName(validated.name),
      recordedAt: this.clock.now().toISOString(),
    });
  }

  createStage(projectId: string, projectVersionId: string, input: CreateTestStageInput) {
    const validated = createTestStageInputSchema.parse(input);
    return this.structures.createStage({
      id: this.ids.next(),
      projectId,
      projectVersionId,
      name: validated.name,
      normalizedName: normalizeProjectStructureName(validated.name),
      description: validated.description,
      recordedAt: this.clock.now().toISOString(),
    });
  }

  deleteEmptyVersion(
    projectId: string,
    projectVersionId: string,
    input: DeleteProjectStructureInput,
  ) {
    const { expectedRevision } = deleteProjectStructureInputSchema.parse(input);
    return this.structures.deleteEmptyVersion({
      projectId,
      projectVersionId,
      expectedRevision,
      deletedAt: this.clock.now().toISOString(),
    });
  }

  deleteEmptyStage(
    projectId: string,
    projectVersionId: string,
    testStageId: string,
    input: DeleteProjectStructureInput,
  ) {
    const { expectedRevision } = deleteProjectStructureInputSchema.parse(input);
    return this.structures.deleteEmptyStage({
      projectId,
      projectVersionId,
      testStageId,
      expectedRevision,
      deletedAt: this.clock.now().toISOString(),
    });
  }

  renameStage(
    projectId: string,
    projectVersionId: string,
    testStageId: string,
    input: RenameTestStageInput,
  ) {
    const { name, expectedRevision } = renameTestStageInputSchema.parse(input);
    return this.structures.renameStage({
      projectId,
      projectVersionId,
      testStageId,
      expectedRevision,
      name,
      normalizedName: normalizeProjectStructureName(name),
      updatedAt: this.clock.now().toISOString(),
    });
  }
  createUrlAsset(projectId: string, input: RuntimeAssetUrlInput, actorId?: string) {
    const validated = runtimeAssetUrlInputSchema.parse(input);
    return this.structures.createRuntimeAsset({
      id: this.ids.next(),
      projectId,
      kind: validated.kind,
      sourceType: "url",
      fileName: validated.fileName,
      url: validated.url,
      sha256: validated.sha256,
      sizeBytes: validated.sizeBytes,
      archiveFormat: validated.archiveFormat,
      ...(actorId ? { createdBy: actorId } : {}),
      createdAt: this.clock.now().toISOString(),
    });
  }

  async replaceVersionDependency(input: JenkinsDependencyPublicationInput, actorId?: string) {
    const validated = jenkinsDependencyPublicationInputSchema.parse(input);
    const version = await this.dependencyVersion(validated.projectId, validated.version);
    const archive = validated.dependencyArchive;
    return this.structures.replaceVersionRuntimeAsset(version.id, {
      id: this.ids.next(),
      projectId: validated.projectId,
      kind: "jar-bundle",
      sourceType: "url",
      fileName: archive.fileName,
      url: archive.url,
      sha256: archive.sha256,
      sizeBytes: archive.sizeBytes,
      archiveFormat: archive.archiveFormat,
      ...(actorId ? { createdBy: actorId } : {}),
      createdAt: this.clock.now().toISOString(),
    });
  }

  async replaceUploadedVersionDependency(
    input: Omit<UploadedRuntimeAssetInput, "kind"> & { version: string },
  ) {
    const { content, actorId, ...metadata } = input;
    const validated = jenkinsDependencyUploadInputSchema.parse(metadata);
    const version = await this.dependencyVersion(validated.projectId, validated.version);
    return this.persistUploadedAsset(
      { ...validated, content, ...(actorId ? { actorId } : {}), kind: "jar-bundle" },
      (record) => this.structures.replaceVersionRuntimeAsset(version.id, record),
    );
  }

  createUploadedAsset(input: UploadedRuntimeAssetInput) {
    return this.persistUploadedAsset(input, (record) => this.structures.createRuntimeAsset(record));
  }

  replaceUploadedVersionRuntimeAsset(
    versionId: string,
    input: UploadedRuntimeAssetInput,
    replacement: VersionRuntimeAssetReplacement,
  ) {
    return this.persistUploadedAsset(input, (record) =>
      this.structures.replaceVersionRuntimeAsset(versionId, record, replacement),
    );
  }

  private async dependencyVersion(projectId: string, name: string): Promise<ProjectVersion> {
    const normalizedName = normalizeProjectStructureName(name);
    const find = async () =>
      (await this.structures.list(projectId)).versions.find(
        (candidate) => normalizeProjectStructureName(candidate.name) === normalizedName,
      );
    let version: ProjectVersion | undefined = await find();
    if (!version) {
      try {
        version = await this.structures.createVersion({
          id: this.ids.next(),
          projectId,
          name: name.trim(),
          normalizedName,
          recordedAt: this.clock.now().toISOString(),
        });
      } catch (cause) {
        if (!isDomainError(cause) || cause.code !== "PROJECT_STRUCTURE_NAME_CONFLICT") throw cause;
        version = await find();
        if (!version) throw cause;
      }
    }
    if (version.status === "archived")
      throw new DomainError("PROJECT_VERSION_ARCHIVED", "已归档的项目版本不能接收新的依赖压缩包。");
    return version;
  }

  private async persistUploadedAsset<T>(
    input: UploadedRuntimeAssetInput,
    register: (record: CreateProjectRuntimeAssetRecord) => Promise<T>,
  ): Promise<T> {
    if (!/^[a-f0-9]{64}$/u.test(input.sha256)) {
      throw new DomainError("RUNTIME_ASSET_DIGEST_INVALID", "运行时资源 SHA-256 格式无效。");
    }
    const assetId = this.ids.next();
    const extension = input.archiveFormat === "tar.gz" ? "tar.gz" : "zip";
    const objectKey = `projects/${input.projectId}/runtime-assets/${assetId}.${extension}`;
    await this.objectStore.putObject({
      objectKey,
      sha256: input.sha256,
      sizeBytes: input.sizeBytes,
      mediaType: input.archiveFormat === "zip" ? "application/zip" : "application/gzip",
      content: input.content,
    });
    try {
      return await register({
        id: assetId,
        projectId: input.projectId,
        kind: input.kind,
        sourceType: "upload",
        fileName: input.fileName,
        objectKey,
        sha256: input.sha256,
        sizeBytes: input.sizeBytes,
        archiveFormat: input.archiveFormat,
        ...(input.actorId ? { createdBy: input.actorId } : {}),
        createdAt: this.clock.now().toISOString(),
      });
    } catch (error) {
      try {
        await this.objectStore.delete(objectKey);
      } catch (cleanupError) {
        throw new DomainError(
          "RUNTIME_ASSET_REGISTRATION_FAILED",
          "运行时资源元数据保存失败，且已上传对象未能清理，请检查对象存储。",
          { cause: new AggregateError([error, cleanupError]) },
        );
      }
      throw error;
    }
  }

  updateAdapterConfiguration(
    projectId: string,
    input: ProjectAdapterConfigurationInput,
    actorId?: string,
    projectVersionId?: string,
  ) {
    const validated = projectAdapterConfigurationInputSchema.parse(input);
    return this.structures.updateAdapterConfiguration({
      projectId,
      ...(projectVersionId ? { projectVersionId } : {}),
      ...(validated.jdkAssetId ? { jdkAssetId: validated.jdkAssetId } : {}),
      ...(validated.jarBundleAssetId ? { jarBundleAssetId: validated.jarBundleAssetId } : {}),
      expectedRevision: validated.expectedRevision,
      ...(actorId ? { actorId } : {}),
      updatedAt: this.clock.now().toISOString(),
    });
  }

  async inheritAdapterConfiguration(input: {
    projectId: string;
    sourceProjectVersionId: string;
    targetProjectVersionId: string;
    expectedRevision: number;
    actorId?: string;
  }) {
    if (input.sourceProjectVersionId === input.targetProjectVersionId) {
      throw new DomainError(
        "PROJECT_VERSION_INHERITANCE_SELF_REFERENCE",
        "不能从当前项目版本继承运行时资源。",
      );
    }
    return this.structures.inheritAdapterConfiguration({
      ...input,
      updatedAt: this.clock.now().toISOString(),
    });
  }

  async deleteVersionRuntimeAsset(input: {
    projectId: string;
    projectVersionId: string;
    kind: RuntimeAssetKind;
    expectedRevision: number;
    actorId?: string;
  }) {
    const detached = await this.structures.detachVersionRuntimeAsset({
      ...input,
      updatedAt: this.clock.now().toISOString(),
    });
    if (detached.orphanedAsset?.objectKey) {
      await this.objectStore.delete(detached.orphanedAsset.objectKey);
    }
    if (detached.orphanedAsset) {
      await this.structures.deleteRuntimeAssetMetadata(detached.orphanedAsset.id);
    }
    return detached.configuration;
  }

  async deleteRuntimeAsset(assetId: string) {
    const result = await this.structures.deleteRuntimeAssetIfUnreferenced(assetId);
    if (result.status === "not_found") {
      throw new DomainError("RUNTIME_ASSET_NOT_FOUND", "指定的运行时资源不存在。");
    }
    if (result.status === "referenced") {
      const { reference } = result;
      const { batch } = reference;
      if (batch) {
        const label = batch.sequenceNumber ? `批次 #${batch.sequenceNumber}` : "执行批次";
        const paused = batch.pauseRequestedAt && !batch.terminationRequestedAt;
        throw new DomainError(
          "RUNTIME_ASSET_DELETE_CONFLICT",
          `该资源仍被${label}「${batch.name}」的执行快照使用。${paused ? "该批次已请求暂停，请继续执行或终止批次，等批次结束后重试。" : "请等批次结束后重试。"}`,
          { details: { reference } },
        );
      }
      const binding = reference.projectVersionName ?? "项目默认（历史配置）";
      throw new DomainError(
        "RUNTIME_ASSET_DELETE_CONFLICT",
        `该资源仍绑定到「${reference.projectName}／${binding}」，请先解除该绑定后再删除。`,
        { details: { reference } },
      );
    }

    const asset = result.asset;
    if (!asset.objectKey) return asset;
    try {
      await this.objectStore.delete(asset.objectKey);
    } catch (deleteError) {
      try {
        await this.structures.createRuntimeAsset(asset);
      } catch (restoreError) {
        throw new DomainError(
          "RUNTIME_ASSET_DELETE_INCONSISTENT",
          "运行时资源文件删除失败，且元数据未能恢复，请立即检查对象存储。",
          { cause: new AggregateError([deleteError, restoreError]) },
        );
      }
      throw new DomainError(
        "RUNTIME_ASSET_DELETE_FAILED",
        "运行时资源文件删除失败，元数据已恢复，可稍后重试。",
        { cause: deleteError },
      );
    }
    return asset;
  }

  async deleteRuntimeAssets(assetIds: readonly string[]): Promise<RuntimeAssetDeletionOutcome[]> {
    const outcomes: RuntimeAssetDeletionOutcome[] = [];
    for (const runtimeAssetId of assetIds) {
      try {
        outcomes.push({ status: "deleted", asset: await this.deleteRuntimeAsset(runtimeAssetId) });
      } catch (error) {
        outcomes.push({ status: "failed", runtimeAssetId, error });
      }
    }
    return outcomes;
  }

  async cleanupUnusedRuntimeAssets(continuation: CleanupUnusedRuntimeAssetsInput["continuation"]) {
    const now = this.clock.now();
    const createdBefore = new Date(
      Math.min(
        now.getTime(),
        continuation ? Date.parse(continuation.createdBefore) : now.getTime(),
      ),
    ).toISOString();
    const page = await this.structures.listRuntimeAssetsPage({
      sourceType: "upload",
      cleanupBefore: createdBefore,
      limit: RUNTIME_ASSET_CLEANUP_PAGE_SIZE,
      ...(continuation ? { afterId: continuation.afterId } : {}),
    });
    const outcomes = await this.deleteRuntimeAssets(page.items.map(({ id }) => id));
    // Conflicts are expected during a sweep. A concurrently removed package also
    // needs no further cleanup, so report only errors that require a retry.
    let retainedCount = 0;
    const results = outcomes.filter((outcome) => {
      if (outcome.status !== "failed" || !isDomainError(outcome.error)) return true;
      if (outcome.error.code === "RUNTIME_ASSET_NOT_FOUND") return false;
      if (outcome.error.code !== "RUNTIME_ASSET_DELETE_CONFLICT") return true;
      retainedCount++;
      return false;
    });
    return {
      outcomes: results,
      inspectedCount: page.items.length,
      retainedCount,
      ...(page.nextCursor ? { continuation: { afterId: page.nextCursor, createdBefore } } : {}),
    };
  }
}

export type RuntimeAssetDeletionOutcome =
  | { status: "deleted"; asset: ProjectRuntimeAsset }
  | { status: "failed"; runtimeAssetId: string; error: unknown };

export function normalizeProjectStructureName(value: string): string {
  return value.trim().normalize("NFKC").toLocaleLowerCase("en-US");
}
