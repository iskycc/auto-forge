export const workspaceScopeKeys = ["projectId", "projectVersionId", "testStageId"] as const;
export const SELECTED_TEST_STAGE_COOKIE_NAME = "autoforge_test_stage";

export type WorkspaceScope = {
  projectId: string;
  projectVersionId?: string | undefined;
  testStageId?: string | undefined;
};

const localOrigin = "http://autoforge.local";

const workspacePages = new Set([
  "/",
  "/account/security",
  "/audit",
  "/case-analysis",
  "/case-debug",
  "/case-sources",
  "/case-suites",
  "/cases",
  "/execution-records",
  "/insights",
  "/logs",
  "/objects",
  "/run-batches",
  "/runners",
  "/settings",
  "/system-info",
]);

export function isWorkspacePage(pathname: string): boolean {
  return workspacePages.has(pathname) || workspacePages.has("/" + pathname.split("/")[1]);
}

export function workspaceListPath(pathname: string): string {
  if (pathname.startsWith("/case-suites/")) return "/case-suites";
  if (pathname.startsWith("/run-batches/")) return "/execution-records";
  if (pathname.startsWith("/case-sources/")) return "/objects";
  if (pathname.startsWith("/case-analysis/")) return "/case-analysis";
  if (
    pathname.startsWith("/cases/") &&
    !["/cases/import", "/cases/ddt-associations"].includes(pathname)
  )
    return "/cases";
  return pathname;
}

/** undefined is a legacy address; null is an explicitly malformed scope. */
export function readWorkspaceScope(
  parameters: Pick<URLSearchParams, "getAll">,
): WorkspaceScope | undefined | null {
  const scope = workspaceScopeKeys.map((key) => parameters.getAll(key));
  if (scope.every((values) => values.length === 0)) return undefined;
  for (const values of scope) {
    if (values.length > 1 || values.some((value) => !value.trim() || value.length > 128))
      return null;
  }
  const [projectId, projectVersionId, testStageId] = scope.map((values) => values[0]);
  if (!projectId || (testStageId && !projectVersionId)) return null;
  return { projectId, projectVersionId, testStageId };
}

export function matchesWorkspaceScope(expected: WorkspaceScope, resolved: WorkspaceScope): boolean {
  return workspaceScopeKeys.every(
    (key) => expected[key] === undefined || expected[key] === resolved[key],
  );
}

export function workspaceHref(href: string, scope: WorkspaceScope): string {
  const url = localWorkspaceUrl(href);
  if (!url) return href;
  for (const key of workspaceScopeKeys) {
    const value = scope[key];
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  return relativeLocation(url);
}

/** A resource ID can resolve its own scope. Context-free navigation to a list inherits the current one. */
export function inheritWorkspaceHref(href: string, scope: WorkspaceScope | undefined): string {
  const url = localWorkspaceUrl(href);
  if (!url || !scope || workspaceListPath(url.pathname) !== url.pathname) return href;
  const requested = readWorkspaceScope(url.searchParams);
  if (requested === null || (requested && !matchesWorkspaceScope(requested, scope))) return href;
  return workspaceHref(href, scope);
}

export function relativeLocation(url: URL): string {
  return `${url.pathname}${url.search}${url.hash}`;
}

const scopeDependentQuery = new Set([
  "caseProjectId",
  "caseProjectVersionId",
  "resourceVersionId",
  "suiteId",
  "targetSuiteId",
  "missingSuiteId",
  "sourceId",
  "caseId",
  "caseDefinitionId",
  "runCase",
  "webhookId",
  "ddtCaseId",
  "ddtPanel",
  "ddtCategory",
  "round",
  "details",
  "detailTab",
  "detailStatus",
  "detailQuery",
  "detailSort",
  "detailDirection",
  "detailPage",
  "detailPageSize",
  "testngBatch",
  "testngScope",
  "ddtBatch",
  "ddtScope",
  "leftBatchId",
  "rightBatchId",
]);

export function switchWorkspaceHref(current: URL, scope: WorkspaceScope): string {
  const pathname = workspaceListPath(current.pathname);
  if (pathname !== current.pathname) return workspaceHref(pathname, scope);
  const parameters = new URLSearchParams(current.search);
  for (const key of [...parameters.keys()]) {
    if (/(?:cursor(?:page|trail)?|^page$)/iu.test(key) || scopeDependentQuery.has(key)) {
      parameters.delete(key);
    }
  }
  return workspaceHref(`${pathname}?${parameters}`, scope);
}

function localWorkspaceUrl(href: string): URL | undefined {
  if (!href.startsWith("/") || href.startsWith("//") || href.includes("\\")) return undefined;
  const url = new URL(href, localOrigin);
  if (url.origin !== localOrigin || !isWorkspacePage(url.pathname)) return undefined;
  return url;
}
