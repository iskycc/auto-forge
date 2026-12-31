import {
  deleteProjectStructureInputSchema,
  renameTestStageInputSchema,
} from "@autoforge/contracts";
import { NextResponse } from "next/server";

import {
  authenticateRequest,
  authorizedProjectScope,
  requestId,
  requireSameOrigin,
} from "@/lib/auth";
import { apiErrorResponse, readJsonBody } from "@/lib/api-response";
import { getPlatformServices } from "@/lib/services";

type Context = { params: Promise<{ projectId: string; versionId: string; stageId: string }> };

export async function PATCH(request: Request, context: Context): Promise<NextResponse> {
  const currentRequestId = requestId(request);
  try {
    requireSameOrigin(request);
    const identity = await authenticateRequest(request);
    const { projectId, versionId, stageId } = await context.params;
    authorizedProjectScope(identity, "project.manage", projectId);
    const input = renameTestStageInputSchema.parse(await readJsonBody(request, 8 * 1_024));
    const services = await getPlatformServices();
    const stage = await services.projectStructures.renameStage(
      projectId,
      versionId,
      stageId,
      input,
    );
    await services.identityAccess.recordAuthorizedOperation(identity, {
      action: "test_stage.rename",
      resourceType: "test_stage",
      resourceId: stage.id,
      projectId,
      requestId: currentRequestId,
      details: { name: stage.name, projectVersionId: versionId },
    });
    return NextResponse.json(stage);
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}

export async function DELETE(request: Request, context: Context): Promise<NextResponse> {
  const currentRequestId = requestId(request);
  try {
    requireSameOrigin(request);
    const identity = await authenticateRequest(request);
    const { projectId, versionId, stageId } = await context.params;
    authorizedProjectScope(identity, "project.manage", projectId);
    const input = deleteProjectStructureInputSchema.parse(await readJsonBody(request, 8 * 1_024));
    const services = await getPlatformServices();
    const stage = await services.projectStructures.deleteEmptyStage(
      projectId,
      versionId,
      stageId,
      input,
    );
    await services.identityAccess.recordAuthorizedOperation(identity, {
      action: "test_stage.delete",
      resourceType: "test_stage",
      resourceId: stage.id,
      projectId,
      requestId: currentRequestId,
      details: { name: stage.name, projectVersionId: versionId },
    });
    return NextResponse.json(stage);
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}
