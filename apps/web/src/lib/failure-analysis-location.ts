import "server-only";

import { isDomainError } from "@autoforge/domain";
import { notFound } from "next/navigation";
import { canonicalWorkspaceResource } from "./request-workspace-location";
import type { PlatformServices } from "./services";

export async function failureAnalysisLocation(
  services: Pick<PlatformServices, "runBatches" | "projectStructures">,
  batchId: string,
  projectIds: readonly string[] | undefined,
) {
  const batch = await services.runBatches
    .getMetadata(batchId, projectIds)
    .catch((error: unknown) => {
      if (isDomainError(error) && error.code === "RUN_BATCH_NOT_FOUND") notFound();
      throw error;
    });
  const projectVersionId = batch.policy?.projectVersionId;
  if (!projectVersionId) notFound();
  const structure = await services.projectStructures.list(batch.projectId);
  const version = structure.versions.find(({ id }) => id === projectVersionId);
  await canonicalWorkspaceResource(
    { projectId: batch.projectId, projectVersionId },
    version?.stages,
  );
  return { projectId: batch.projectId, projectVersionId };
}
