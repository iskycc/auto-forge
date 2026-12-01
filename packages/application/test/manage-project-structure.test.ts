import { describe, expect, it, vi } from "vitest";

import type { ProjectRuntimeAsset, ProjectVersion } from "@autoforge/domain";

import { ProjectStructureService } from "../src/manage-project-structure";
import type { JarObjectStorePort, ProjectStructureRepository } from "../src/ports";

const timestamp = "2026-08-20T00:00:00.000Z";
const archive = {
  url: "https://jenkins.internal/job/dependencies/lastSuccessfulBuild/artifact/dependencies.zip",
  fileName: "dependencies.zip",
  sha256: "a".repeat(64),
  sizeBytes: 12_345,
  archiveFormat: "zip" as const,
};

describe("version dependency publication", () => {
  it("stores a Jenkins workspace upload and atomically binds its managed object to the version", async () => {
    const structures = repositoryFake({ versions: [projectVersion("version-1", "Release A")] });
    structures.replaceVersionRuntimeAsset.mockResolvedValue({
      version: projectVersion("version-1", "Release A"),
      asset: { id: "uploaded-1" },
    });
    const objects = { putObject: vi.fn().mockResolvedValue(undefined), delete: vi.fn() };
    const service = new ProjectStructureService(
      structures,
      objects as unknown as JarObjectStorePort,
      { now: () => new Date(timestamp) },
      { next: () => "uploaded-1" },
    );
    await service.replaceUploadedVersionDependency({
      projectId: "project-1",
      version: "release a",
      fileName: archive.fileName,
      sha256: archive.sha256,
      sizeBytes: archive.sizeBytes,
      archiveFormat: "zip",
      content: (async function* () {
        yield new Uint8Array([0x50, 0x4b]);
      })(),
      actorId: "ci-user",
    });
    expect(objects.putObject).toHaveBeenCalledWith(
      expect.objectContaining({
        objectKey: "projects/project-1/runtime-assets/uploaded-1.zip",
        sha256: archive.sha256,
        sizeBytes: archive.sizeBytes,
      }),
    );
    expect(structures.replaceVersionRuntimeAsset).toHaveBeenCalledWith(
      "version-1",
      expect.objectContaining({
        id: "uploaded-1",
        sourceType: "upload",
        kind: "jar-bundle",
        objectKey: "projects/project-1/runtime-assets/uploaded-1.zip",
        createdBy: "ci-user",
      }),
    );
    expect(structures.replaceVersionRuntimeAsset.mock.calls[0]![1]).not.toHaveProperty("url");
    expect(objects.delete).not.toHaveBeenCalled();
  });

  it("cleans up a Jenkins upload when version replacement fails", async () => {
    const structures = repositoryFake({ versions: [projectVersion("version-1", "Release A")] });
    const cause = new Error("database write failed");
    structures.replaceVersionRuntimeAsset.mockRejectedValue(cause);
    const objects = {
      putObject: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const service = new ProjectStructureService(
      structures,
      objects as unknown as JarObjectStorePort,
      { now: () => new Date(timestamp) },
      { next: () => "upload-failure" },
    );
    await expect(
      service.replaceUploadedVersionDependency({
        projectId: "project-1",
        version: "Release A",
        fileName: archive.fileName,
        sha256: archive.sha256,
        sizeBytes: archive.sizeBytes,
        archiveFormat: "zip",
        content: (async function* () {
          yield new Uint8Array([0x50, 0x4b]);
        })(),
      }),
    ).rejects.toBe(cause);
    expect(objects.delete).toHaveBeenCalledWith(
      "projects/project-1/runtime-assets/upload-failure.zip",
    );
  });

  it("creates a missing version and atomically replaces its sole dependency archive", async () => {
    const structures = repositoryFake({ versions: [] });
    structures.createVersion.mockResolvedValue(projectVersion("version-1", "2026.08"));
    structures.replaceVersionRuntimeAsset.mockResolvedValue({
      version: projectVersion("version-1", "2026.08"),
      asset: { id: "asset-1" },
    });
    const ids = ["version-1", "asset-1"];
    const service = new ProjectStructureService(
      structures,
      {} as JarObjectStorePort,
      { now: () => new Date(timestamp) },
      { next: () => ids.shift()! },
    );

    await service.replaceVersionDependency(
      { projectId: "project-1", version: "2026.08", dependencyArchive: archive },
      "user-1",
    );

    expect(structures.createVersion).toHaveBeenCalledWith({
      id: "version-1",
      projectId: "project-1",
      name: "2026.08",
      normalizedName: "2026.08",
      recordedAt: timestamp,
    });
    expect(structures.replaceVersionRuntimeAsset).toHaveBeenCalledWith(
      "version-1",
      expect.objectContaining({
        id: "asset-1",
        projectId: "project-1",
        kind: "jar-bundle",
        sourceType: "url",
        createdBy: "user-1",
        ...archive,
      }),
    );
  });

  it("reuses an active normalized version and rejects an archived version", async () => {
    const active = repositoryFake({ versions: [projectVersion("version-1", "Release A")] });
    active.replaceVersionRuntimeAsset.mockResolvedValue({
      version: projectVersion("version-1", "Release A"),
      asset: { id: "asset-1" },
    });
    const service = new ProjectStructureService(
      active,
      {} as JarObjectStorePort,
      { now: () => new Date(timestamp) },
      { next: () => "asset-1" },
    );

    await service.replaceVersionDependency({
      projectId: "project-1",
      version: " release a ",
      dependencyArchive: archive,
    });
    expect(active.createVersion).not.toHaveBeenCalled();
    expect(active.replaceVersionRuntimeAsset).toHaveBeenCalledWith("version-1", expect.any(Object));

    const archived = repositoryFake({
      versions: [{ ...projectVersion("version-2", "Release B"), status: "archived" as const }],
    });
    const archivedService = new ProjectStructureService(
      archived,
      {} as JarObjectStorePort,
      { now: () => new Date(timestamp) },
      { next: () => "unused" },
    );
    await expect(
      archivedService.replaceVersionDependency({
        projectId: "project-1",
        version: "Release B",
        dependencyArchive: archive,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_VERSION_ARCHIVED" });
  });

  it("inherits runtime assets by reference and deletes an orphaned uploaded object", async () => {
    const structures = repositoryFake({ versions: [] });
    structures.inheritAdapterConfiguration = vi.fn().mockResolvedValue({
      projectId: "project-1",
      projectVersionId: "version-2",
      inheritedFromProjectVersionId: "version-1",
      revision: 1,
      updatedAt: timestamp,
    });
    structures.detachVersionRuntimeAsset = vi.fn().mockResolvedValue({
      configuration: {
        projectId: "project-1",
        projectVersionId: "version-2",
        revision: 0,
        updatedAt: "",
      },
      orphanedAsset: {
        id: "asset-upload",
        projectId: "project-1",
        kind: "jdk",
        sourceType: "upload",
        fileName: "jdk.zip",
        objectKey: "projects/project-1/runtime-assets/asset-upload.zip",
        sha256: "d".repeat(64),
        sizeBytes: 1024,
        archiveFormat: "zip",
        createdAt: timestamp,
      },
    });
    structures.deleteRuntimeAssetMetadata = vi.fn().mockResolvedValue(undefined);
    const objectStore = {
      delete: vi.fn().mockResolvedValue(undefined),
    } as unknown as JarObjectStorePort;
    const service = new ProjectStructureService(
      structures,
      objectStore,
      { now: () => new Date(timestamp) },
      { next: () => "unused" },
    );

    await service.inheritAdapterConfiguration({
      projectId: "project-1",
      sourceProjectVersionId: "version-1",
      targetProjectVersionId: "version-2",
      expectedRevision: 0,
    });
    await service.deleteVersionRuntimeAsset({
      projectId: "project-1",
      projectVersionId: "version-2",
      kind: "jdk",
      expectedRevision: 1,
    });

    expect(structures.inheritAdapterConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({ updatedAt: timestamp }),
    );
    expect(objectStore.delete).toHaveBeenCalledWith(
      "projects/project-1/runtime-assets/asset-upload.zip",
    );
    expect(structures.deleteRuntimeAssetMetadata).toHaveBeenCalledWith("asset-upload");
  });
});

describe("storage runtime asset deletion", () => {
  it("deletes an unreferenced uploaded asset from metadata and object storage", async () => {
    const asset = runtimeAsset("upload");
    const structures = repositoryFake({ versions: [] });
    structures.deleteRuntimeAssetIfUnreferenced.mockResolvedValue({ status: "deleted", asset });
    const objectStore = { delete: vi.fn().mockResolvedValue(undefined) };
    const service = new ProjectStructureService(
      structures,
      objectStore as unknown as JarObjectStorePort,
      { now: () => new Date(timestamp) },
      { next: () => "unused" },
    );

    await expect(service.deleteRuntimeAsset(asset.id)).resolves.toEqual(asset);
    expect(objectStore.delete).toHaveBeenCalledWith(asset.objectKey);
  });

  it("deletes an unreferenced external registration without touching object storage", async () => {
    const asset = runtimeAsset("url");
    const structures = repositoryFake({ versions: [] });
    structures.deleteRuntimeAssetIfUnreferenced.mockResolvedValue({ status: "deleted", asset });
    const objectStore = { delete: vi.fn() };
    const service = new ProjectStructureService(
      structures,
      objectStore as unknown as JarObjectStorePort,
      { now: () => new Date(timestamp) },
      { next: () => "unused" },
    );

    await expect(service.deleteRuntimeAsset(asset.id)).resolves.toEqual(asset);
    expect(objectStore.delete).not.toHaveBeenCalled();
  });

  it("rejects referenced or missing assets without deleting a stored object", async () => {
    const structures = repositoryFake({ versions: [] });
    const objectStore = { delete: vi.fn() };
    const service = new ProjectStructureService(
      structures,
      objectStore as unknown as JarObjectStorePort,
      { now: () => new Date(timestamp) },
      { next: () => "unused" },
    );

    const reference = {
      referenceId: "batch:batch-1",
      projectId: "project-1",
      projectName: "测试项目",
      projectArchived: false,
      batch: { id: "batch-1", name: "依赖包回归", sequenceNumber: 28, status: "queued" },
    };
    structures.deleteRuntimeAssetIfUnreferenced.mockResolvedValueOnce({
      status: "referenced",
      reference,
    });
    await expect(service.deleteRuntimeAsset("asset-in-use")).rejects.toMatchObject({
      code: "RUNTIME_ASSET_DELETE_CONFLICT",
      message: expect.stringContaining("批次 #28「依赖包回归」"),
      details: { reference },
    });
    structures.deleteRuntimeAssetIfUnreferenced.mockResolvedValueOnce({ status: "not_found" });
    await expect(service.deleteRuntimeAsset("asset-missing")).rejects.toMatchObject({
      code: "RUNTIME_ASSET_NOT_FOUND",
    });
    expect(objectStore.delete).not.toHaveBeenCalled();
  });

  it("restores metadata when deleting the uploaded object fails", async () => {
    const asset = runtimeAsset("upload");
    const structures = repositoryFake({ versions: [] });
    structures.deleteRuntimeAssetIfUnreferenced.mockResolvedValue({ status: "deleted", asset });
    structures.createRuntimeAsset.mockResolvedValue(asset);
    const objectStore = { delete: vi.fn().mockRejectedValue(new Error("storage unavailable")) };
    const service = new ProjectStructureService(
      structures,
      objectStore as unknown as JarObjectStorePort,
      { now: () => new Date(timestamp) },
      { next: () => "unused" },
    );

    await expect(service.deleteRuntimeAsset(asset.id)).rejects.toMatchObject({
      code: "RUNTIME_ASSET_DELETE_FAILED",
    });
    expect(structures.createRuntimeAsset).toHaveBeenCalledWith(asset);
  });

  it("continues a batch after a referenced asset fails and reports each outcome", async () => {
    const uploaded = { ...runtimeAsset("upload"), id: "asset-upload" };
    const external = { ...runtimeAsset("url"), id: "asset-url" };
    const structures = repositoryFake({ versions: [] });
    structures.deleteRuntimeAssetIfUnreferenced
      .mockResolvedValueOnce({ status: "deleted", asset: uploaded })
      .mockResolvedValueOnce({
        status: "referenced",
        reference: {
          referenceId: "version:version-1",
          projectId: "project-1",
          projectName: "测试项目",
          projectArchived: false,
          projectVersionId: "version-1",
          projectVersionName: "版本 1",
        },
      })
      .mockResolvedValueOnce({ status: "deleted", asset: external });
    const objectStore = { delete: vi.fn().mockResolvedValue(undefined) };
    const service = new ProjectStructureService(
      structures,
      objectStore as unknown as JarObjectStorePort,
      { now: () => new Date(timestamp) },
      { next: () => "unused" },
    );

    const outcomes = await service.deleteRuntimeAssets([
      "asset-upload",
      "asset-referenced",
      "asset-url",
    ]);

    expect(outcomes).toEqual([
      { status: "deleted", asset: uploaded },
      expect.objectContaining({
        status: "failed",
        runtimeAssetId: "asset-referenced",
        error: expect.objectContaining({
          message: expect.stringContaining("测试项目／版本 1"),
        }),
      }),
      { status: "deleted", asset: external },
    ]);
    expect(objectStore.delete).toHaveBeenCalledTimes(1);
    expect(objectStore.delete).toHaveBeenCalledWith(uploaded.objectKey);
  });

  it("sweeps only uploaded packages and preserves its selection boundary across pages", async () => {
    const uploaded = runtimeAsset("upload");
    const held = { ...uploaded, id: "asset-held" };
    const removed = { ...uploaded, id: "asset-already-removed" };
    const structures = repositoryFake({ versions: [] });
    const objectStore = { delete: vi.fn().mockResolvedValue(undefined) };
    const now = vi
      .fn()
      .mockReturnValueOnce(new Date(timestamp))
      .mockReturnValueOnce(new Date("2026-08-21T00:00:00.000Z"));
    const service = new ProjectStructureService(
      structures,
      objectStore as unknown as JarObjectStorePort,
      { now },
      { next: () => "unused" },
    );
    structures.listRuntimeAssetsPage
      .mockResolvedValueOnce({ items: [held, uploaded], nextCursor: uploaded.id })
      .mockResolvedValueOnce({ items: [removed] });
    structures.deleteRuntimeAssetIfUnreferenced
      .mockResolvedValueOnce({
        status: "referenced",
        reference: {
          referenceId: "batch:batch-1",
          projectId: "project-1",
          projectName: "测试项目",
          projectArchived: false,
          batch: { id: "batch-1", name: "仍在执行", sequenceNumber: 1, status: "running" },
        },
      })
      .mockResolvedValueOnce({ status: "deleted", asset: uploaded })
      .mockResolvedValueOnce({ status: "not_found" });

    const first = await service.cleanupUnusedRuntimeAssets(undefined);
    expect(first).toEqual({
      outcomes: [{ status: "deleted", asset: uploaded }],
      inspectedCount: 2,
      retainedCount: 1,
      continuation: { afterId: uploaded.id, createdBefore: timestamp },
    });
    expect(await service.cleanupUnusedRuntimeAssets(first.continuation)).toEqual({
      outcomes: [],
      inspectedCount: 1,
      retainedCount: 0,
    });
    expect(structures.listRuntimeAssetsPage.mock.calls).toEqual([
      [{ sourceType: "upload", cleanupBefore: timestamp, limit: 20 }],
      [{ sourceType: "upload", cleanupBefore: timestamp, afterId: uploaded.id, limit: 20 }],
    ]);
    expect(objectStore.delete.mock.calls).toEqual([[uploaded.objectKey]]);
  });
});

function repositoryFake(structure: { versions: ReturnType<typeof projectVersion>[] }) {
  return {
    list: vi.fn().mockResolvedValue({
      projectId: "project-1",
      versions: structure.versions,
      stages: [],
      runtimeAssets: [],
      revision: 0,
      updatedAt: timestamp,
    }),
    createVersion: vi.fn(),
    listRuntimeAssetsPage: vi.fn(),
    createRuntimeAsset: vi.fn(),
    replaceVersionRuntimeAsset: vi.fn(),
    inheritAdapterConfiguration: vi.fn(),
    detachVersionRuntimeAsset: vi.fn(),
    deleteRuntimeAssetMetadata: vi.fn(),
    deleteRuntimeAssetIfUnreferenced: vi.fn(),
  } as unknown as ProjectStructureRepository & {
    createVersion: ReturnType<typeof vi.fn>;
    listRuntimeAssetsPage: ReturnType<typeof vi.fn>;
    createRuntimeAsset: ReturnType<typeof vi.fn>;
    replaceVersionRuntimeAsset: ReturnType<typeof vi.fn>;
    inheritAdapterConfiguration: ReturnType<typeof vi.fn>;
    detachVersionRuntimeAsset: ReturnType<typeof vi.fn>;
    deleteRuntimeAssetMetadata: ReturnType<typeof vi.fn>;
    deleteRuntimeAssetIfUnreferenced: ReturnType<typeof vi.fn>;
  };
}

function runtimeAsset(sourceType: "upload" | "url"): ProjectRuntimeAsset {
  return {
    id: `asset-${sourceType}`,
    projectId: "project-1",
    kind: "jdk",
    sourceType,
    fileName: "jdk.zip",
    ...(sourceType === "upload"
      ? { objectKey: `projects/project-1/runtime-assets/asset-${sourceType}.zip` }
      : { url: "https://artifacts.internal/jdk.zip" }),
    sha256: "d".repeat(64),
    sizeBytes: 1024,
    archiveFormat: "zip",
    createdAt: timestamp,
  };
}

function projectVersion(id: string, name: string): ProjectVersion {
  return {
    id,
    projectId: "project-1",
    name,
    status: "active" as const,
    revision: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}
