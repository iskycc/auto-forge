import { versionRuntimeUploadQuerySchema } from "@autoforge/contracts";
import { join } from "node:path";
import { NextResponse } from "next/server";

import { apiErrorResponse } from "@/lib/api-response";
import { authenticateRequest, requestId, requireSameOrigin } from "@/lib/auth";
import { stageRuntimeArchive } from "@/lib/runtime-archive-upload";
import { getPlatformServices } from "@/lib/services";

export const runtime = "nodejs";
type Context = { params: Promise<{ projectId: string; versionId: string }> };

export async function POST(request: Request, context: Context) {
  const currentRequestId = requestId(request);
  try {
    requireSameOrigin(request);
    const identity = await authenticateRequest(request);
    const target = await context.params;
    const services = await getPlatformServices();
    const authority = await services.versionRuntimeAccess.authorizeUpdate(identity, target);
    const { kind, archiveFormat, expectedRevision } = versionRuntimeUploadQuerySchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    const upload = await stageRuntimeArchive(
      request,
      archiveFormat,
      join(services.config.dataDirectory, "upload-staging"),
    );
    try {
      const { asset } = await services.projectStructures.replaceUploadedVersionRuntimeAsset(
        target.versionId,
        {
          projectId: target.projectId,
          kind,
          archiveFormat,
          fileName: upload.fileName,
          sizeBytes: upload.sizeBytes,
          sha256: upload.sha256,
          content: upload.content,
          actorId: identity.user.id,
        },
        { expectedRevision, ...authority },
      );
      await services.identityAccess.recordAuthorizedOperation(identity, {
        action: "project_runtime_asset.upload",
        resourceType: "project_runtime_asset",
        resourceId: asset.id,
        projectId: target.projectId,
        requestId: currentRequestId,
        details: {
          versionId: target.versionId,
          kind,
          fileName: asset.fileName,
          sizeBytes: asset.sizeBytes,
          sha256: asset.sha256,
        },
      });
      return NextResponse.json({ assetId: asset.id }, { status: 201 });
    } finally {
      await upload.dispose();
    }
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}
