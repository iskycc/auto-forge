import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import { uiPatterns } from "@/components/ui/patterns";
import { hasPermission } from "@autoforge/domain";

import { ProjectActions } from "@/components/project-actions";
import { ProjectStructureManager } from "@/components/project-structure-manager";
import {
  requireAuthorizedPageProjectScope,
  requirePageIdentity,
  requirePageProjectScope,
} from "@/lib/auth";
import { getPlatformServices } from "@/lib/services";
import { canCopyProjectVersion } from "@autoforge/application";
import {
  selectableProjectIds,
  selectedProjectHierarchy,
  selectedProjectId,
} from "@/lib/selected-project";
import { redirectWorkspacePage } from "@/lib/request-workspace-location";
import { projectRuntimeStructureView } from "@/lib/version-runtime-view";

export default async function ProjectsPage({
  searchParams,
}: {
  searchParams: Promise<{ section?: string; cursor?: string; query?: string }>;
}) {
  const parameters = await searchParams;
  const opensResources = parameters.section === "execution";
  const identity = opensResources
    ? await requirePageIdentity()
    : (await requirePageProjectScope("project.read")).identity;
  // Preserve saved member links while removing the duplicated management entry.
  if (parameters.section === "members") {
    const query = new URLSearchParams({ section: "users", scope: "project" });
    if (parameters.query) query.set("query", parameters.query.slice(0, 120));
    if (parameters.cursor) query.set("cursor", parameters.cursor.slice(0, 160));
    return redirectWorkspacePage(`/settings/access?${query}`);
  }
  const services = await getPlatformServices();
  const projects = opensResources
    ? await services.identities.listProjects(selectableProjectIds(identity))
    : await services.identityAccess.listProjects(identity);
  const projectId = await selectedProjectId(
    identity,
    projects,
    opensResources ? undefined : "project.read",
  );
  if (projectId && !opensResources)
    requireAuthorizedPageProjectScope(identity, "project.read", projectId);
  const project = projects.find((candidate) => candidate.id === projectId);
  const resourcesOnly =
    opensResources && (!project || !hasPermission(identity, "project.read", project.id));
  const structure = project ? await services.projectStructures.list(project.id) : undefined;
  const hierarchy = await selectedProjectHierarchy(structure);
  const canManage = Boolean(
    project && !project.archived && hasPermission(identity, "project.manage", project.id),
  );
  const delegatedRuntimeVersionIds =
    project && !project.archived && !canManage
      ? await services.versionRuntimeAccess.delegatedVersions(identity, project.id)
      : [];

  return (
    <section className={cn("page-stack", uiPatterns["page-stack"])}>
      <header
        className={cn(
          "page-header settings-page-header",
          uiPatterns["page-header"],
          uiPatterns["settings-page-header"],
        )}
      >
        <div>
          <p className={cn("eyebrow", uiPatterns["eyebrow"])}>Organization</p>
          <h1>{resourcesOnly ? "执行资源配置" : "项目设置"}</h1>
          <p>
            {resourcesOnly
              ? "按版本查看 JDK 与用例执行依赖。"
              : "管理项目名称、负责人、版本、测试阶段及执行资源。新建项目、版本和阶段请使用顶栏下拉列表。"}
          </p>
        </div>
      </header>
      {!resourcesOnly ? (
        <ProjectActions
          {...(project ? { project } : {})}
          canManage={canManage}
          key={project?.id ?? "none"}
        />
      ) : null}
      {project && structure ? (
        <ProjectStructureManager
          key={`${project.id}:${hierarchy.projectVersionId ?? "none"}`}
          canManage={canManage}
          resourcesOnly={resourcesOnly}
          delegatedRuntimeVersionIds={delegatedRuntimeVersionIds}
          canCopy={
            !resourcesOnly &&
            canManage &&
            projects.some(
              (target) =>
                !target.archived && canCopyProjectVersion(identity, project.id, target.id),
            )
          }
          initialStructure={canManage ? structure : projectRuntimeStructureView(structure)}
          {...(hierarchy.projectVersionId ? { initialVersionId: hierarchy.projectVersionId } : {})}
          projectId={project.id}
          baseUrl={services.configurationStore.read().web.publicBaseUrl}
          timeZone={services.configurationStore.read().web.timeZone}
        />
      ) : (
        <EmptyState className={cn("inline-empty", uiPatterns["inline-empty"])}>
          当前账号没有可访问的项目。
        </EmptyState>
      )}
    </section>
  );
}
