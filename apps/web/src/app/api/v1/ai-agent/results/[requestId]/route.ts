import { DomainError } from "@autoforge/domain";
import { apiErrorResponse } from "@/lib/api-response";
import { authenticateRequest, requestId } from "@/lib/auth";
import { getPlatformServices } from "@/lib/services";

export async function GET(request: Request, context: { params: Promise<{ requestId: string }> }) {
  try {
    const actor = await authenticateRequest(request);
    if (actor.sessionId.startsWith("api-token:"))
      throw new DomainError("AUTH_REQUIRED", "请登录请求所属的平台账号。");
    const { requestId: id } = await context.params;
    const view = await (await getPlatformServices()).aiAgent.resultView(actor, id);
    if (!view) throw new DomainError("AI_AGENT_REQUEST_NOT_FOUND", "找不到该助手请求。");
    return Response.json(view, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    const response = await apiErrorResponse(error, requestId(request));
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  }
}
