import "server-only";

import { randomUUID } from "node:crypto";

import type { AuthenticatedIdentity, Permission } from "@autoforge/domain";
import {
  AuthorizationDeniedError,
  DomainError,
  hasPermissionInAnyScope,
  isPermission,
  projectIdsForPermission,
} from "@autoforge/domain";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";

import { getPlatformServices } from "./services";
import {
  AUTHENTICATION_PAGE_PATH_HEADER,
  authenticationDestination,
  loginPath,
  passwordChangePath,
} from "./authentication-return-path";

export const SESSION_COOKIE_NAME = "autoforge_session";
export { hasPermissionInAnyScope } from "@autoforge/domain";

export async function authenticateRequest(
  request: Request,
  options: { allowPasswordChangeRequired?: boolean } = {},
): Promise<AuthenticatedIdentity> {
  const services = await getPlatformServices();
  // An explicitly presented API token wins over the ambient session cookie:
  // a narrowed, expired or revoked token must never silently inherit the
  // broader rights of a browser session riding on the same request.
  const authorization = request.headers.get("authorization");
  if (authorization !== null && !/^Bearer af_api_\S+$/u.test(authorization)) {
    throw new DomainError("AUTHENTICATION_FAILED", "API 令牌格式无效。");
  }
  const apiToken = authorization?.slice(7);
  if (apiToken) {
    const authenticated = await services.platformOperations.authenticateApiToken(apiToken);
    if (!authenticated || authenticated.effectiveScopes.length === 0) {
      throw new DomainError("AUTHENTICATION_FAILED", "API 令牌无效、已过期或已撤销。");
    }
    const effective = new Set(authenticated.effectiveScopes);
    return {
      user: {
        id: authenticated.serviceAccount.id,
        username: `service-${authenticated.serviceAccount.id}`,
        displayName: authenticated.serviceAccount.name,
        source: "local",
        status: "active",
        forcePasswordChange: false,
        failedLoginAttempts: 0,
        createdAt: authenticated.serviceAccount.createdAt,
        updatedAt: authenticated.serviceAccount.updatedAt,
        version: authenticated.serviceAccount.revision,
      },
      sessionId: `api-token:${authenticated.token.id}`,
      systemPermissions: authenticated.serviceAccount.systemPermissions
        .filter(isPermission)
        .filter((permission) => effective.has(permission)),
      projectPermissions: Object.fromEntries(
        Object.entries(authenticated.serviceAccount.projectPermissions).map(
          ([projectId, permissions]) => [
            projectId,
            permissions.filter(isPermission).filter((permission) => effective.has(permission)),
          ],
        ),
      ),
    };
  }
  const sessionToken = requestCookie(request, SESSION_COOKIE_NAME);
  if (sessionToken) {
    const identity = await services.identityAccess.authenticateSession(sessionToken);
    if (identity.user.forcePasswordChange && !options.allowPasswordChangeRequired) {
      throw new DomainError("PASSWORD_CHANGE_REQUIRED", "必须先修改初始密码，才能继续使用平台。");
    }
    return identity;
  }
  throw new DomainError("AUTH_REQUIRED", "需要登录或提供 API 令牌。");
}

export async function authorizeRequest(
  request: Request,
  permission: Permission,
  projectId: string | undefined,
): Promise<AuthenticatedIdentity> {
  const services = await getPlatformServices();
  const identity = await authenticateRequest(request);
  services.identityAccess.authorize(identity, permission, projectId);
  return identity;
}

/** Runners are shared infrastructure; a supplied project must still grant their use. */
export async function authorizeRunnerRead(request: Request): Promise<AuthenticatedIdentity> {
  const identity = await authenticateRequest(request);
  const projectId = new URL(request.url).searchParams.get("projectId");
  if (projectId !== null && (!projectId.trim() || projectId.length > 128)) {
    throw new DomainError("VALIDATION_FAILED", "项目标识无效。");
  }
  authorizedProjectScope(identity, "runner.read", projectId ?? undefined);
  return identity;
}

export async function currentIdentity(): Promise<AuthenticatedIdentity | null> {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value ?? "";
  if (!token) return null;
  try {
    return await (await getPlatformServices()).identityAccess.authenticateSession(token);
  } catch {
    return null;
  }
}

export async function currentPageDestination(): Promise<string> {
  const path = (await headers()).get(AUTHENTICATION_PAGE_PATH_HEADER) ?? "/";
  return authenticationDestination(new URL(path, "http://autoforge.local"));
}

export async function pageLoginPath(): Promise<string> {
  return loginPath(await currentPageDestination());
}

export async function requirePagePermission(
  permission: Permission,
  projectId: string | undefined,
): Promise<AuthenticatedIdentity> {
  const services = await getPlatformServices();
  const identity = await currentIdentity();
  if (!identity) {
    redirect((await services.identityAccess.setupRequired()) ? "/setup" : await pageLoginPath());
  }
  if (identity.user.forcePasswordChange)
    redirect(passwordChangePath(await currentPageDestination()));
  try {
    services.identityAccess.authorize(identity, permission, projectId);
    return identity;
  } catch {
    redirect("/forbidden");
  }
}

export async function requirePageProjectScope(permission: Permission): Promise<{
  identity: AuthenticatedIdentity;
  projectIds: string[] | undefined;
}> {
  const services = await getPlatformServices();
  const identity = await requirePageIdentity();
  try {
    return { identity, projectIds: services.identityAccess.projectScope(identity, permission) };
  } catch {
    redirect("/forbidden");
  }
}

export async function requirePageIdentity(): Promise<AuthenticatedIdentity> {
  const identity = await currentIdentity();
  if (!identity) {
    const services = await getPlatformServices();
    redirect((await services.identityAccess.setupRequired()) ? "/setup" : await pageLoginPath());
  }
  if (identity.user.forcePasswordChange)
    redirect(passwordChangePath(await currentPageDestination()));
  return identity;
}

export async function requirePageAnyPermission(
  permissions: readonly Permission[],
): Promise<AuthenticatedIdentity> {
  const services = await getPlatformServices();
  const identity = await currentIdentity();
  if (!identity) {
    redirect((await services.identityAccess.setupRequired()) ? "/setup" : await pageLoginPath());
  }
  if (identity.user.forcePasswordChange)
    redirect(passwordChangePath(await currentPageDestination()));
  if (!permissions.some((permission) => hasPermissionInAnyScope(identity, permission))) {
    redirect("/forbidden");
  }
  return identity;
}

export function authorizedProjectScope(
  identity: AuthenticatedIdentity,
  permission: Permission,
  requestedProjectId?: string,
): string[] | undefined {
  const projectIds = projectIdsForPermission(identity, permission);
  if (projectIds?.length === 0) {
    throw new AuthorizationDeniedError(identity, permission, requestedProjectId);
  }
  if (requestedProjectId && projectIds && !projectIds.includes(requestedProjectId)) {
    throw new AuthorizationDeniedError(identity, permission, requestedProjectId);
  }
  return requestedProjectId ? [requestedProjectId] : projectIds;
}

export function requireAuthorizedPageProjectScope(
  identity: AuthenticatedIdentity,
  permission: Permission,
  requestedProjectId?: string,
): string[] | undefined {
  try {
    return authorizedProjectScope(identity, permission, requestedProjectId);
  } catch {
    redirect("/forbidden");
  }
}

export function requireSameOrigin(request: Request): void {
  if (request.headers.get("authorization")?.startsWith("Bearer af_api_")) return;
  const originValue = request.headers.get("origin");
  if (!originValue) {
    throw new DomainError("CSRF_REJECTED", "缺少请求来源信息。");
  }
  let origin: URL;
  try {
    origin = new URL(originValue);
  } catch (error) {
    throw new DomainError("CSRF_REJECTED", "请求来源无效。", { cause: error });
  }
  const forwardedHost = firstHeader(request.headers.get("x-forwarded-host"));
  const expectedHost = forwardedHost ?? request.headers.get("host") ?? new URL(request.url).host;
  const forwardedProtocol = firstHeader(request.headers.get("x-forwarded-proto"));
  const expectedProtocol = `${forwardedProtocol ?? new URL(request.url).protocol.replace(":", "")}:`;
  if (origin.host !== expectedHost || origin.protocol !== expectedProtocol) {
    throw new DomainError("CSRF_REJECTED", "请求来源不受信任。");
  }
}

export function sessionCookie(token: string, expiresAt: string, request: Request, now: Date) {
  return {
    name: SESSION_COOKIE_NAME,
    value: token,
    httpOnly: true,
    sameSite: "strict" as const,
    secure: requestUsesHttps(request),
    path: "/",
    maxAge: Math.max(0, Math.floor((Date.parse(expiresAt) - now.getTime()) / 1_000)),
  };
}

export function sessionTokenFromRequest(request: Request): string {
  return requestCookie(request, SESSION_COOKIE_NAME);
}

export function expiredSessionCookie(request: Request) {
  return {
    name: SESSION_COOKIE_NAME,
    value: "",
    httpOnly: true,
    sameSite: "strict" as const,
    secure: requestUsesHttps(request),
    path: "/",
    maxAge: 0,
  };
}

export function requestId(request: Request): string {
  const value = request.headers.get("x-request-id")?.trim();
  return value && value.length <= 128 ? value : randomUUID();
}

export function clientAddress(request: Request): string {
  return firstHeader(request.headers.get("x-forwarded-for")) ?? "unknown";
}

function requestCookie(request: Request, name: string): string {
  const cookieHeader = request.headers.get("cookie") ?? "";
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return "";
    }
  }
  return "";
}

function firstHeader(value: string | null): string | undefined {
  return value?.split(",")[0]?.trim() || undefined;
}

function requestUsesHttps(request: Request): boolean {
  if (new URL(request.url).protocol === "https:") return true;
  const forwardedProtocol = firstHeader(request.headers.get("x-forwarded-proto"))?.toLowerCase();
  return forwardedProtocol === "https";
}
