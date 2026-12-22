import { apiErrorResponse, readJsonBody } from "@/lib/api-response";
import { aiAgentKey } from "@/lib/ai-agent-auth";
import { requestId } from "@/lib/auth";
import { getPlatformServices } from "@/lib/services";

export async function POST(request: Request) {
  const id = requestId(request);
  try {
    const key = aiAgentKey(request);
    const input = await readJsonBody(request, 32_768);
    const services = await getPlatformServices();
    const receipt = await services.aiAgent.accept(
      key,
      input,
      request.headers.get("idempotency-key") ?? undefined,
    );
    return Response.json(receipt, { status: 202, headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiErrorResponse(error, id);
  }
}
