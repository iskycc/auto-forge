import "server-only";

import { ddtCaseLookupSchema, ddtDebugAccessSchema } from "@autoforge/contracts";
import { ddtCaseParameters, type DdtScope } from "@autoforge/domain";
import { NextResponse } from "next/server";

import { apiErrorResponse } from "./api-response";
import { requestId } from "./auth";
import { getPlatformServices } from "./services";

export type PublicDdtScopeContext = { params: Promise<DdtScope> };
export type PublicDdtCaseContext = { params: Promise<DdtScope & { caseId: string }> };

const publicReadHeaders = {
  "Cache-Control": "no-store, max-age=0",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Expose-Headers": "X-Response-Time",
  "X-Content-Type-Options": "nosniff",
};

export function publicDdtOptions(): NextResponse {
  return new NextResponse(null, {
    status: 204,
    headers: { ...publicReadHeaders, "Access-Control-Allow-Headers": "Content-Type" },
  });
}

export async function getPublicDdtCaseData(
  scope: DdtScope,
  caseId: string | null,
  debugAccess?: { ownerUserId: string; accessKey: string },
) {
  const {
    projectId,
    projectVersionId,
    testStageId,
    caseId: scopedCaseId,
  } = ddtCaseLookupSchema.parse({ ...scope, caseId });
  const services = await getPlatformServices();
  // Use the three IDs from the path for the indexed lookup, even when a query supplies a scope.
  if (debugAccess) {
    const { ownerUserId } = ddtDebugAccessSchema.parse(debugAccess);
    return services.ddtDebug.readPublic(
      { ...scope, ownerUserId },
      debugAccess.accessKey,
      scopedCaseId,
    );
  }
  return services.ddtCases.getData({ projectId, projectVersionId, testStageId }, scopedCaseId);
}

export async function readPublicDdtCase(
  request: Request,
  scope: DdtScope,
  caseId: string | null,
  debugAccess?: { ownerUserId: string; accessKey: string },
): Promise<NextResponse> {
  const startedAt = performance.now();
  const currentRequestId = requestId(request);
  let response: NextResponse;
  try {
    response = NextResponse.json(
      ddtCaseParameters(await getPublicDdtCaseData(scope, caseId, debugAccess)),
    );
  } catch (error) {
    response = await apiErrorResponse(error, currentRequestId);
  }
  for (const [name, value] of Object.entries(publicReadHeaders)) response.headers.set(name, value);
  response.headers.set("X-Response-Time", `${(performance.now() - startedAt).toFixed(2)}ms`);
  return response;
}
