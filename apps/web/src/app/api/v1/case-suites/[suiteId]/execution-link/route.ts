import { NextResponse } from "next/server";
import { DomainError } from "@autoforge/domain";
import { publishPublicSuiteLinkSchema, revokePublicSuiteLinkSchema } from "@autoforge/contracts";
import { authenticateRequest, requestId, requireSameOrigin } from "@/lib/auth";
import { apiErrorResponse, readOptionalJsonBody } from "@/lib/api-response";
import { publicLinkBase } from "@/lib/public-link-base";
import { getPlatformServices } from "@/lib/services";

type Context = { params: Promise<{ suiteId: string }> };
const NO_STORE = { headers: { "Cache-Control": "private, no-store" } };

function customLinkUrl(link: { path: string; suffix: string; revision: number }, base: string) {
  return { suffix: link.suffix, revision: link.revision, url: new URL(link.path, base).toString() };
}

async function authorizePublisher(request: Request, suiteId: string) {
  if (request.method !== "GET") requireSameOrigin(request);
  const identity = await authenticateRequest(request);
  if (identity.sessionId.startsWith("api-token:"))
    throw new DomainError("AUTH_REQUIRED", "请登录浏览器账号后管理公开执行链接。");
  const services = await getPlatformServices();
  const scope = services.identityAccess.projectScope(identity, "case_suite.manage");
  const suite = await services.caseSuites.getSummary(suiteId, scope);
  services.identityAccess.authorize(identity, "run.create", suite.projectId);
  return { identity, services, suite };
}

export async function GET(request: Request, context: Context) {
  try {
    const { suiteId } = await context.params;
    const { identity, services, suite } = await authorizePublisher(request, suiteId);
    const [path, alias] = await Promise.all([
      services.publicSuiteExecutions.linkPath(suiteId, identity.user.id),
      services.publicSuiteExecutions.aliasLink(suiteId, identity.user.id, suite.projectId),
    ]);
    const base = publicLinkBase(services.configurationStore.read().web.publicBaseUrl, request);
    return NextResponse.json(
      {
        url: path ? new URL(path, base).toString() : null,
        customLink: alias ? customLinkUrl(alias, base) : null,
      },
      NO_STORE,
    );
  } catch (cause) {
    return apiErrorResponse(cause);
  }
}

export async function POST(request: Request, context: Context) {
  const id = requestId(request);
  try {
    const { suiteId } = await context.params;
    const { identity, services, suite } = await authorizePublisher(request, suiteId);
    const { suffix, expectedRevision } = publishPublicSuiteLinkSchema.parse(
      await readOptionalJsonBody(request, 4096),
    );
    const base = publicLinkBase(services.configurationStore.read().web.publicBaseUrl, request);
    if (suffix) {
      const alias = await services.publicSuiteExecutions.publishAlias(
        suiteId,
        identity.user.id,
        suffix,
        expectedRevision,
      );
      await services.identityAccess.recordAuthorizedOperation(identity, {
        action: "case_suite.execution_link.alias_bind",
        resourceType: "case_suite",
        resourceId: suiteId,
        projectId: suite.projectId,
        requestId: id,
        details: {
          suffix,
          revision: alias.revision,
          ...(expectedRevision !== undefined ? { previousRevision: expectedRevision } : {}),
        },
      });
      return NextResponse.json({ customLink: customLinkUrl(alias, base) }, NO_STORE);
    }
    const path = await services.publicSuiteExecutions.publish(suiteId, identity.user.id);
    await services.identityAccess.recordAuthorizedOperation(identity, {
      action: "case_suite.execution_link.publish",
      resourceType: "case_suite",
      resourceId: suiteId,
      projectId: suite.projectId,
      requestId: id,
    });
    return NextResponse.json({ url: new URL(path, base).toString() }, NO_STORE);
  } catch (cause) {
    return apiErrorResponse(cause, id);
  }
}

export async function DELETE(request: Request, context: Context) {
  const id = requestId(request);
  try {
    const { suiteId } = await context.params;
    const { identity, services, suite } = await authorizePublisher(request, suiteId);
    const { alias } = revokePublicSuiteLinkSchema.parse(await readOptionalJsonBody(request, 4096));
    if (alias) await services.publicSuiteExecutions.revokeAlias(suiteId, identity.user.id, alias);
    else await services.publicSuiteExecutions.revoke(suiteId, identity.user.id);
    await services.identityAccess.recordAuthorizedOperation(identity, {
      action: alias ? "case_suite.execution_link.alias_revoke" : "case_suite.execution_link.revoke",
      resourceType: "case_suite",
      resourceId: suiteId,
      projectId: suite.projectId,
      requestId: id,
      ...(alias ? { details: alias } : {}),
    });
    return NextResponse.json({ revoked: true });
  } catch (cause) {
    return apiErrorResponse(cause, id);
  }
}
