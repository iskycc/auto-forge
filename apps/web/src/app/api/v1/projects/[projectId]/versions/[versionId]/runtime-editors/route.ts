import {
  versionRuntimeEditorsViewSchema,
  versionRuntimeEditorSearchQuerySchema,
  versionRuntimeEditorSearchResultSchema,
} from "@autoforge/contracts";
import { NextResponse } from "next/server";
import { apiErrorResponse, readJsonBody } from "@/lib/api-response";
import { authenticateRequest, requestId, requireSameOrigin } from "@/lib/auth";
import { getPlatformServices } from "@/lib/services";

type Context = { params: Promise<{ projectId: string; versionId: string }> };
const headers = { "cache-control": "private, no-store" };

export async function GET(request: Request, context: Context) {
  const currentRequestId = requestId(request);
  try {
    const identity = await authenticateRequest(request);
    const target = await context.params;
    const { query } = versionRuntimeEditorSearchQuerySchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    const { versionRuntimeAccess } = await getPlatformServices();
    return NextResponse.json(
      query
        ? versionRuntimeEditorSearchResultSchema.parse(
            await versionRuntimeAccess.searchEditors(identity, target, query),
          )
        : versionRuntimeEditorsViewSchema.parse(
            await versionRuntimeAccess.listEditors(identity, target),
          ),
      { headers },
    );
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}

export async function PUT(request: Request, context: Context) {
  const currentRequestId = requestId(request);
  try {
    requireSameOrigin(request);
    const identity = await authenticateRequest(request);
    const target = await context.params;
    const { versionRuntimeAccess, identityAccess } = await getPlatformServices();
    const editors = await versionRuntimeAccess.saveEditors(
      identity,
      target,
      await readJsonBody(request, 16 * 1024),
    );
    await identityAccess.recordAuthorizedOperation(identity, {
      action: "project_version.runtime_editors_update",
      resourceType: "project_version",
      resourceId: target.versionId,
      projectId: target.projectId,
      requestId: currentRequestId,
      details: { editorCount: editors.items.length },
    });
    return NextResponse.json(versionRuntimeEditorsViewSchema.parse(editors), { headers });
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}
