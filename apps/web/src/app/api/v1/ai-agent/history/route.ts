import { authorizeRequest, requestId } from "@/lib/auth";
import { apiErrorResponse } from "@/lib/api-response";
import { getPlatformServices } from "@/lib/services";

export async function GET(request: Request) {
  const id = requestId(request);
  try {
    await authorizeRequest(request, "settings.manage", undefined);
    const query = Object.fromEntries(new URL(request.url).searchParams);
    return Response.json(await (await getPlatformServices()).aiAgent.history(query), {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return apiErrorResponse(error, id);
  }
}
