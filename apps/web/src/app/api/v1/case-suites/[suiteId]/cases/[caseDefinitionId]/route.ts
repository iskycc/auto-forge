import { caseSuiteMemberRemarkSchema } from "@autoforge/contracts";
import { z } from "zod";
import { apiErrorResponse, readJsonBody } from "@/lib/api-response";
import { getPlatformServices } from "@/lib/services";
import { NextResponse } from "next/server";
import { authenticateRequest, requestId, requireSameOrigin } from "@/lib/auth";
import { hasPermission } from "@autoforge/domain";

type Context = { params: Promise<{ suiteId: string; caseDefinitionId: string }> };

export async function DELETE(request: Request, context: Context): Promise<NextResponse> {
  const currentRequestId = requestId(request);
  try {
    requireSameOrigin(request);
    const identity = await authenticateRequest(request);
    const { suiteId, caseDefinitionId } = await context.params;
    const services = await getPlatformServices();
    const target = await services.caseSuites.getAuthorizedSummary(
      suiteId,
      identity,
      "case_suite.manage",
    );
    const { remark } = z
      .object({ remark: caseSuiteMemberRemarkSchema })
      .parse(await readJsonBody(request, 8192));
    const suite = await services.caseSuites.removeCase(
      suiteId,
      caseDefinitionId,
      identity.user.id,
      [target.projectId],
      remark,
      { requireEditorGrant: !hasPermission(identity, "case_suite.manage", target.projectId) },
    );
    await services.identityAccess.recordAuthorizedOperation(identity, {
      action: "case_suite.remove_case",
      resourceType: "case_suite",
      resourceId: suiteId,
      projectId: suite.projectId,
      requestId: currentRequestId,
      details: { caseDefinitionId },
    });
    return NextResponse.json(suite);
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}
