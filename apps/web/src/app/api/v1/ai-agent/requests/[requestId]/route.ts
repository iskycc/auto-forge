import { aiAgentKey } from "@/lib/ai-agent-auth";
import { apiErrorResponse } from "@/lib/api-response";
import { getPlatformServices } from "@/lib/services";

export async function GET(request: Request, context: { params: Promise<{ requestId: string }> }) {
  try {
    const key = aiAgentKey(request);
    const { requestId } = await context.params;
    return Response.json(await (await getPlatformServices()).aiAgent.status(key, requestId), {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
