import { aiSkillPathSchema, updateAiSkillSchema } from "@autoforge/contracts";
import { z } from "zod";
import { apiErrorResponse, readJsonBody } from "@/lib/api-response";
import { authorizeRequest, requireSameOrigin } from "@/lib/auth";
import { getPlatformServices } from "@/lib/services";

type SkillContext = { params: Promise<{ skillId: string }> };

export async function GET(request: Request, { params }: SkillContext) {
  try {
    await authorizeRequest(request, "settings.read", undefined);
    const id = z.uuid().parse((await params).skillId);
    const skillLibrary = (await getPlatformServices()).aiSkills;
    const path = new URL(request.url).searchParams.get("path");
    if (path === null)
      return Response.json(await skillLibrary.detail(id), {
        headers: { "cache-control": "no-store" },
      });
    const filePath = aiSkillPathSchema.parse(path);
    const filename = filePath.split("/").at(-1)!;
    const content = await skillLibrary.attachment(id, filePath);
    return new Response(Buffer.from(content), {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition":
          "attachment; filename*=UTF-8''" + encodeURIComponent(filename).replaceAll("'", "%27"),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function PATCH(request: Request, { params }: SkillContext) {
  try {
    requireSameOrigin(request);
    await authorizeRequest(request, "settings.manage", undefined);
    const id = z.uuid().parse((await params).skillId);
    const { enabled } = updateAiSkillSchema.parse(await readJsonBody(request, 1024));
    return Response.json(await (await getPlatformServices()).aiSkills.setEnabled(id, enabled));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: SkillContext) {
  try {
    requireSameOrigin(request);
    await authorizeRequest(request, "settings.manage", undefined);
    const id = z.uuid().parse((await params).skillId);
    await (await getPlatformServices()).aiSkills.remove(id);
    return new Response(null, { status: 204 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
