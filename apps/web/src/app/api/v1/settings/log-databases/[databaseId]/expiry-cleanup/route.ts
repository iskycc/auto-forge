import { logDatabaseSchema, startLogExpiryCleanupSchema } from "@autoforge/contracts";
import { NextResponse } from "next/server";
import { authorizeRequest, requestId, requireSameOrigin } from "@/lib/auth";
import { apiErrorResponse, readJsonBody } from "@/lib/api-response";
import { requireLogDatabases } from "@/lib/log-databases";

type Context = { params: Promise<{ databaseId: string }> };

export async function GET(request: Request, context: Context) {
  const id = requestId(request);
  try {
    await authorizeRequest(request, "settings.manage", undefined);
    const databaseId = logDatabaseSchema.shape.id.parse((await context.params).databaseId);
    const { logDatabases } = await requireLogDatabases();
    return NextResponse.json(
      { cleanup: await logDatabases.currentExpiryCleanup(databaseId) },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (cause) {
    return apiErrorResponse(cause, id);
  }
}

export async function POST(request: Request, context: Context) {
  const id = requestId(request);
  try {
    requireSameOrigin(request);
    const actor = await authorizeRequest(request, "settings.manage", undefined);
    startLogExpiryCleanupSchema.parse(await readJsonBody(request, 1024));
    const databaseId = logDatabaseSchema.shape.id.parse((await context.params).databaseId);
    const { services, logDatabases } = await requireLogDatabases();
    const cleanup = await logDatabases.requestExpiryCleanup(databaseId);
    await services.identityAccess.recordAuthorizedOperation(actor, {
      action: "platform.log_database_expiry_cleanup_requested",
      resourceType: "log_database",
      resourceId: databaseId,
      requestId: id,
      details: { cleanupId: cleanup.id, cutoffAt: cleanup.cutoffAt },
    });
    return NextResponse.json({ cleanup }, { status: 202 });
  } catch (cause) {
    return apiErrorResponse(cause, id);
  }
}
