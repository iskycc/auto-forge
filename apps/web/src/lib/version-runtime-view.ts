import "server-only";

import type { JenkinsDependencyView } from "@autoforge/contracts";
import type {
  ProjectAdapterConfiguration,
  ProjectRuntimeAsset,
  ProjectStructure,
} from "@autoforge/domain";

function runtimeAssetView(asset: ProjectRuntimeAsset) {
  const { id, projectId, kind, sourceType, fileName, sha256, sizeBytes, archiveFormat, createdAt } =
    asset;
  return { id, projectId, kind, sourceType, fileName, sha256, sizeBytes, archiveFormat, createdAt };
}

export function versionRuntimeConfigurationView(configuration: ProjectAdapterConfiguration) {
  const {
    projectId,
    projectVersionId,
    inheritedFromProjectVersionId,
    revision,
    updatedAt,
    jdkAsset,
    jarBundleAsset,
  } = configuration;
  return {
    projectId,
    ...(projectVersionId ? { projectVersionId } : {}),
    ...(inheritedFromProjectVersionId ? { inheritedFromProjectVersionId } : {}),
    revision,
    updatedAt,
    ...(jdkAsset ? { jdkAsset: runtimeAssetView(jdkAsset) } : {}),
    ...(jarBundleAsset ? { jarBundleAsset: runtimeAssetView(jarBundleAsset) } : {}),
  };
}

export function projectRuntimeStructureView(structure: ProjectStructure): ProjectStructure {
  return {
    adapterConfiguration: versionRuntimeConfigurationView(structure.adapterConfiguration),
    versions: structure.versions.map(({ adapterConfiguration, ...version }) => ({
      ...version,
      adapterConfiguration: versionRuntimeConfigurationView(adapterConfiguration),
    })),
  };
}

export function versionJenkinsBuildView(
  view: JenkinsDependencyView,
  canManage: boolean,
): JenkinsDependencyView {
  if (canManage) return view;
  return {
    revision: view.revision,
    buildRevision: view.buildRevision,
    configured: Boolean(view.configuration),
    ...(view.build ? { build: view.build } : {}),
  };
}
