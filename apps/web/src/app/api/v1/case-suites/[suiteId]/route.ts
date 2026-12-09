import { deleteCaseSuiteInputSchema, updateCaseSuiteInputSchema } from "@autoforge/contracts";
import { apiErrorResponse, readJsonBody } from "@/lib/api-response";
import { getPlatformServices } from "@/lib/services";
import { NextResponse } from "next/server";
import { authenticateRequest, requestId, requireSameOrigin } from "@/lib/auth";
import { boundedDetailResponse, detailViewSchema } from "@/lib/bounded-detail-response";
import { hasPermission } from "@autoforge/domain";

type Context = { params: Promise<{ suiteId: string }> };

export async function DELETE(request: Request, context: Context): Promise<NextResponse> {
  const currentRequestId = requestId(request);
  try {
    requireSameOrigin(request);
    const identity = await authenticateRequest(request);
    const { suiteId } = await context.params;
    const input = deleteCaseSuiteInputSchema.parse(await readJsonBody(request, 1024));
    const services = await getPlatformServices();
    const projectIds = services.identityAccess.projectScope(identity, "case_suite.manage");
    const suite = await services.caseSuites.delete(suiteId, input, projectIds, identity.user.id);
    await services.identityAccess.recordAuthorizedOperation(identity, {
      action: "case_suite.delete",
      resourceType: "case_suite",
      resourceId: suiteId,
      projectId: suite.projectId,
      requestId: currentRequestId,
      details: { name: suite.name, version: suite.version, revision: suite.revision },
    });
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}

export async function GET(request: Request, context: Context): Promise<Response> {
  try {
    const identity = await authenticateRequest(request);
    const services = await getPlatformServices();
    const { suiteId } = await context.params;
    const summary = await services.caseSuites.getAuthorizedSummary(
      suiteId,
      identity,
      "case_suite.read",
    );
    return await boundedDetailResponse({
      summary,
      memberCount: summary.caseCount,
      view: detailViewSchema.parse(new URL(request.url).searchParams.get("view") ?? undefined),
      pageUrl: `/api/v1/case-suites/${encodeURIComponent(suiteId)}/members`,
      load: () => services.caseSuites.get(suiteId, [summary.projectId]),
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function PATCH(request: Request, context: Context): Promise<NextResponse> {
  const currentRequestId = requestId(request);
  try {
    requireSameOrigin(request);
    const identity = await authenticateRequest(request);
    const { suiteId } = await context.params;
    const input = updateCaseSuiteInputSchema.parse(await readJsonBody(request, 16 * 1024));
    const services = await getPlatformServices();
    const current = await services.caseSuites.getAuthorizedSummary(
      suiteId,
      identity,
      "case_suite.manage",
    );
    const requireEditorGrant = !hasPermission(identity, "case_suite.manage", current.projectId);
    if (input.policy?.aiAnalysisAfterCompletion && !current.policy.aiAnalysisAfterCompletion)
      services.identityAccess.authorize(identity, "analysis.ai.create", current.projectId);
    const projectIds = requireEditorGrant
      ? [current.projectId]
      : services.identityAccess.projectScope(identity, "case_suite.manage");
    const suite = await services.caseSuites.update(suiteId, input, identity.user.id, projectIds, {
      requireEditorGrant,
    });
    await services.identityAccess.recordAuthorizedOperation(identity, {
      action: "case_suite.update",
      resourceType: "case_suite",
      resourceId: suiteId,
      projectId: suite.projectId,
      requestId: currentRequestId,
      details: { revision: suite.revision, version: suite.version },
    });
    return NextResponse.json(suite);
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}
