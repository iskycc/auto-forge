import { deleteProjectStructureInputSchema } from "@autoforge/contracts";
import { NextResponse } from "next/server";

import {
  authenticateRequest,
  authorizedProjectScope,
  requestId,
  requireSameOrigin,
} from "@/lib/auth";
import { apiErrorResponse, readJsonBody } from "@/lib/api-response";
import { getPlatformServices } from "@/lib/services";

type Context = { params: Promise<{ projectId: string; versionId: string }> };

export async function DELETE(request: Request, context: Context): Promise<NextResponse> {
  const currentRequestId = requestId(request);
  try {
    requireSameOrigin(request);
    const identity = await authenticateRequest(request);
    const { projectId, versionId } = await context.params;
    authorizedProjectScope(identity, "project.manage", projectId);
    const input = deleteProjectStructureInputSchema.parse(await readJsonBody(request, 8 * 1_024));
    const services = await getPlatformServices();
    const version = await services.projectStructures.deleteEmptyVersion(
      projectId,
      versionId,
      input,
    );
    await services.identityAccess.recordAuthorizedOperation(identity, {
      action: "project_version.delete",
      resourceType: "project_version",
      resourceId: version.id,
      projectId,
      requestId: currentRequestId,
      details: { name: version.name },
    });
    return NextResponse.json(version);
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}
