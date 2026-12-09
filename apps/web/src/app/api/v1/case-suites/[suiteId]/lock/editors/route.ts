import {
  caseSuiteLockEditorListSchema,
  caseSuiteLockEditorSearchResultSchema,
  caseSuiteLockEditorSearchSchema,
  setCaseSuiteLockEditorsInputSchema,
} from "@autoforge/contracts";
import { DomainError } from "@autoforge/domain";
import { apiErrorResponse, readJsonBody } from "@/lib/api-response";
import { authenticateRequest, requestId, requireSameOrigin } from "@/lib/auth";
import { getPlatformServices } from "@/lib/services";

type Context = { params: Promise<{ suiteId: string }> };
const privateResponse = { headers: { "Cache-Control": "private, no-store" } };

async function lockEditorManager(request: Request) {
  const identity = await authenticateRequest(request);
  if (identity.sessionId.startsWith("api-token:"))
    throw new DomainError("AUTH_REQUIRED", "请登录浏览器账号后管理可编辑人。");
  const services = await getPlatformServices();
  const projectIds = services.identityAccess.projectScope(identity, "case_suite.manage");
  return { identity, services, projectIds };
}

export async function GET(request: Request, { params }: Context) {
  try {
    const { identity, services, projectIds } = await lockEditorManager(request);
    const { suiteId } = await params;
    const query = new URL(request.url).searchParams.get("query");
    if (query === null) {
      const roster = await services.caseSuites.listLockEditors(
        suiteId,
        identity.user.id,
        projectIds,
      );
      return Response.json(caseSuiteLockEditorListSchema.parse(roster), privateResponse);
    }
    const search = caseSuiteLockEditorSearchSchema.parse({ query });
    const accounts = await services.caseSuites.searchLockEditors(
      suiteId,
      identity.user.id,
      search.query,
      projectIds,
    );
    return Response.json(caseSuiteLockEditorSearchResultSchema.parse(accounts), privateResponse);
  } catch (error) {
    return apiErrorResponse(error, requestId(request));
  }
}

export async function PUT(request: Request, { params }: Context) {
  const currentRequestId = requestId(request);
  try {
    requireSameOrigin(request);
    const { identity, services, projectIds } = await lockEditorManager(request);
    const { suiteId } = await params;
    const input = setCaseSuiteLockEditorsInputSchema.parse(await readJsonBody(request, 16 * 1024));
    const { projectId, revision, items } = await services.caseSuites.setLockEditors(
      suiteId,
      input,
      identity.user.id,
      projectIds,
    );
    await services.identityAccess.recordAuthorizedOperation(identity, {
      action: "case_suite.lock_editors_update",
      resourceType: "case_suite",
      resourceId: suiteId,
      projectId,
      requestId: currentRequestId,
      details: {
        editorCount: items.length,
        editorUserIds: items.map(({ id }) => id).join(","),
        revision,
      },
    });
    return Response.json(caseSuiteLockEditorListSchema.parse({ revision, items }), privateResponse);
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}
