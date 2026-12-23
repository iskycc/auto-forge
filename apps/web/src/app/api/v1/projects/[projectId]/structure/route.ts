import { NextResponse } from "next/server";
import { requireProjectRuntimeRead } from "@autoforge/application";

import { authenticateRequest, authorizedProjectScope, requestId } from "@/lib/auth";
import { apiErrorResponse } from "@/lib/api-response";
import { getPlatformServices } from "@/lib/services";
import { projectRuntimeStructureView } from "@/lib/version-runtime-view";

type Context = { params: Promise<{ projectId: string }> };

export async function GET(request: Request, context: Context): Promise<NextResponse> {
  const currentRequestId = requestId(request);
  try {
    const identity = await authenticateRequest(request);
    const { projectId } = await context.params;
    const resourcesOnly = new URL(request.url).searchParams.get("section") === "execution";
    if (resourcesOnly) requireProjectRuntimeRead(identity, projectId);
    else authorizedProjectScope(identity, "project.read", projectId);
    const structure = await (await getPlatformServices()).projectStructures.list(projectId);
    return NextResponse.json(resourcesOnly ? projectRuntimeStructureView(structure) : structure);
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}
