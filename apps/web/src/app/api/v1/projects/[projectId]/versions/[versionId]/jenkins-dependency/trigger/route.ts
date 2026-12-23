import { triggerJenkinsDependencyBuildSchema } from "@autoforge/contracts";
import { NextResponse } from "next/server";
import { authenticateRequest, requestId, requireSameOrigin } from "@/lib/auth";
import { apiErrorResponse, readJsonBody } from "@/lib/api-response";
import { getPlatformServices } from "@/lib/services";
import { versionJenkinsBuildView } from "@/lib/version-runtime-view";

type Context = { params: Promise<{ projectId: string; versionId: string }> };
export async function POST(request: Request, context: Context) {
  const currentRequestId = requestId(request);
  try {
    requireSameOrigin(request);
    const identity = await authenticateRequest(request);
    const { projectId, versionId } = await context.params;
    const services = await getPlatformServices();
    const authority = await services.versionRuntimeAccess.authorizeUpdate(identity, {
      projectId,
      versionId,
    });
    const input = triggerJenkinsDependencyBuildSchema.parse(await readJsonBody(request, 2048));
    const result = await services.jenkinsDependencyBuilds.trigger(
      projectId,
      versionId,
      input,
      identity.user.username,
      authority.delegatedUserId,
    );
    return NextResponse.json(versionJenkinsBuildView(result, !authority.delegatedUserId), {
      headers: { "cache-control": "private, no-store" },
    });
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}
