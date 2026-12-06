import { readAiSkillArchive } from "../../../../../../server/ai-skill-archive";
import { apiErrorResponse, readAiSkillUpload } from "@/lib/api-response";
import { authorizeRequest, requireSameOrigin } from "@/lib/auth";
import { getPlatformServices } from "@/lib/services";

export async function GET(request: Request) {
  try {
    await authorizeRequest(request, "settings.read", undefined);
    const skills = await (await getPlatformServices()).aiSkills.list();
    return Response.json(skills, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    await authorizeRequest(request, "settings.manage", undefined);
    const upload = await readAiSkillArchive(await readAiSkillUpload(request), request.signal);
    const installed = await (await getPlatformServices()).aiSkills.install(upload, request.signal);
    return Response.json(installed, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
