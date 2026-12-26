import { AI_AGENT_HTTP_REPLY_TIMEOUT_MS } from "@autoforge/contracts";
import { apiErrorResponse, readJsonBody } from "@/lib/api-response";
import { aiAgentKey } from "@/lib/ai-agent-auth";
import { aiAgentResultPath } from "@/lib/ai-agent-result-path";
import { requestId } from "@/lib/auth";
import { publicLinkBase } from "@/lib/public-link-base";
import { getPlatformServices } from "@/lib/services";

export async function POST(request: Request) {
  const replyDeadline = new Date(Date.now() + AI_AGENT_HTTP_REPLY_TIMEOUT_MS);
  const signal = AbortSignal.any([
    request.signal,
    AbortSignal.timeout(AI_AGENT_HTTP_REPLY_TIMEOUT_MS),
  ]);
  const id = requestId(request);
  try {
    const key = aiAgentKey(request);
    const input = await readJsonBody(request, 32_768);
    const services = await getPlatformServices();
    const base = publicLinkBase(services.configurationStore.read().web.publicBaseUrl, request);
    const { status, body } = await services.aiAgent.submit(key, input, {
      requestKey: request.headers.get("idempotency-key"),
      replyDeadline,
      signal,
      resultUrl: (requestId) => new URL(aiAgentResultPath(requestId), base).href,
    });
    return Response.json(body, { status, headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiErrorResponse(error, id);
  }
}
