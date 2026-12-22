import { authorizeRequest, requestId, requireSameOrigin } from "@/lib/auth";
import { apiErrorResponse, readJsonBody } from "@/lib/api-response";
import { getPlatformServices } from "@/lib/services";

export async function GET(request: Request) {
  try {
    await authorizeRequest(request, "settings.manage", undefined);
    return Response.json(await (await getPlatformServices()).aiAgent.settings(), {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  const id = requestId(request);
  try {
    requireSameOrigin(request);
    const identity = await authorizeRequest(request, "settings.manage", undefined);
    const input = await readJsonBody(request, 128 * 1024);
    const services = await getPlatformServices();
    const result = await services.aiAgent.configure(input);
    await services.identityAccess.recordAuthorizedOperation(identity, {
      action: "settings.platform.update",
      resourceType: "ai_agent",
      requestId: id,
      details: {
        enabled: result.settings.enabled,
        keyIssued: Boolean(result.apiKey),
      },
    });
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiErrorResponse(error, id);
  }
}
