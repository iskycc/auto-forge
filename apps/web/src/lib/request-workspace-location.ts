import "server-only";

import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import type { TestStage } from "@autoforge/domain";
import { AUTHENTICATION_PAGE_PATH_HEADER } from "./authentication-return-path";
import {
  isWorkspacePage,
  matchesWorkspaceScope,
  readWorkspaceScope,
  relativeLocation,
  SELECTED_TEST_STAGE_COOKIE_NAME,
  workspaceHref,
  type WorkspaceScope,
} from "./workspace-location";

export const requestWorkspaceLocation = cache(async () => {
  const path = (await headers()).get(AUTHENTICATION_PAGE_PATH_HEADER) ?? "/";
  const url = new URL(path, "http://autoforge.local");
  return {
    url,
    scope: isWorkspacePage(url.pathname) ? readWorkspaceScope(url.searchParams) : undefined,
  };
});

/** Record links use the authenticated resource's scope even when opened without a prior selection. */
export async function canonicalWorkspaceResource(
  scope: WorkspaceScope,
  stages?: readonly TestStage[],
): Promise<WorkspaceScope> {
  const { url, scope: requested } = await requestWorkspaceLocation();
  const rememberedStageId =
    !requested && stages?.length
      ? (await cookies()).get(SELECTED_TEST_STAGE_COOKIE_NAME)?.value
      : undefined;
  const stage = requested?.testStageId
    ? stages?.find(({ id }) => id === requested.testStageId)
    : (stages?.find(({ id, status }) => id === rememberedStageId && status === "active") ??
      stages?.find(({ status }) => status === "active"));
  const resolved = { ...scope, testStageId: scope.testStageId ?? stage?.id };
  if (requested === null || (requested && !matchesWorkspaceScope(requested, resolved))) notFound();
  const current = relativeLocation(url);
  const canonical = workspaceHref(current, resolved);
  if (canonical !== current) redirect(canonical);
  return resolved;
}

export async function redirectWorkspacePage(
  href: string,
  preserveParameters?: readonly string[],
): Promise<never> {
  const { url } = await requestWorkspaceLocation();
  const target = new URL(href, url);
  for (const name of new Set(preserveParameters ?? url.searchParams.keys())) {
    if (!target.searchParams.has(name)) {
      for (const entry of url.searchParams.getAll(name)) target.searchParams.append(name, entry);
    }
  }
  redirect(relativeLocation(target));
}
