import "server-only";

import type {
  AuthenticatedIdentity,
  Permission,
  Project,
  ProjectStructure,
} from "@autoforge/domain";
import { projectIdsForPermission, projectIdsForContext } from "@autoforge/domain";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";

import { fallbackProjectId } from "./project-selection";
import { requestWorkspaceLocation } from "./request-workspace-location";
import {
  relativeLocation,
  SELECTED_TEST_STAGE_COOKIE_NAME,
  workspaceHref,
  workspaceListPath,
} from "./workspace-location";

export const SELECTED_PROJECT_COOKIE_NAME = "autoforge_project";
export const SELECTED_PROJECT_VERSION_COOKIE_NAME = "autoforge_project_version";
export { SELECTED_TEST_STAGE_COOKIE_NAME };

export type SelectedProjectHierarchy = {
  projectVersionId?: string;
  testStageId?: string;
};

export function selectableProjectIds(identity: AuthenticatedIdentity): string[] | undefined {
  return projectIdsForContext(identity);
}

export async function selectedProjectId(
  identity: AuthenticatedIdentity,
  projects: readonly Project[],
  permission?: Permission,
  options: { strict?: boolean } = {},
): Promise<string | undefined> {
  const { url, scope } = await requestWorkspaceLocation();
  if (scope === null && options.strict !== false) notFound();
  if (scope) {
    if (projects.some(({ id }) => id === scope.projectId)) return scope.projectId;
    if (options.strict !== false) redirect("/forbidden");
    return undefined;
  }
  const permittedProjectIds = permission
    ? projectIdsForPermission(identity, permission)
    : undefined;
  const accessibleProjects = permittedProjectIds
    ? projects.filter((project) => permittedProjectIds.includes(project.id))
    : projects;
  const requestedProjectId = (await cookies()).get(SELECTED_PROJECT_COOKIE_NAME)?.value;
  // Keep the page and top bar on the same selected project. The page must show
  // its permission boundary instead of silently loading another project's data.
  if (projects.some((project) => project.id === requestedProjectId)) return requestedProjectId;
  const fallback = fallbackProjectId(accessibleProjects);
  if (fallback && fallback !== fallbackProjectId(projects) && options.strict !== false) {
    const current = relativeLocation(url);
    const destination = workspaceHref(current, { projectId: fallback });
    if (destination !== current) redirect(destination);
  }
  return fallback;
}

export async function selectedProjectHierarchy(
  structure: ProjectStructure | undefined,
  options: { strict?: boolean } = {},
): Promise<SelectedProjectHierarchy> {
  const { url, scope } = await requestWorkspaceLocation();
  const historical = workspaceListPath(url.pathname) !== url.pathname;
  const cookieStore = scope ? undefined : await cookies();
  const activeVersions = structure?.versions.filter((version) => version.status === "active") ?? [];
  const requestedVersionId =
    scope?.projectVersionId ?? cookieStore?.get(SELECTED_PROJECT_VERSION_COOKIE_NAME)?.value;
  const versions =
    historical && scope?.projectVersionId ? (structure?.versions ?? []) : activeVersions;
  const requestedVersion = versions.find((candidate) => candidate.id === requestedVersionId);
  if (scope?.projectVersionId && !requestedVersion && options.strict !== false) notFound();
  const version = requestedVersion ?? activeVersions[0];
  if (!version) return {};
  const activeStages = version.stages.filter((stage) => stage.status === "active");
  const requestedStageId =
    scope?.testStageId ?? cookieStore?.get(SELECTED_TEST_STAGE_COOKIE_NAME)?.value;
  const stages = historical && scope?.testStageId ? version.stages : activeStages;
  const requestedStage = stages.find((candidate) => candidate.id === requestedStageId);
  if (scope?.testStageId && !requestedStage && options.strict !== false) notFound();
  const stage = requestedStage ?? activeStages[0];
  return {
    projectVersionId: version.id,
    ...(stage ? { testStageId: stage.id } : {}),
  };
}
