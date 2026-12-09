import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import { uiPatterns } from "@/components/ui/patterns";
import { hasPermission } from "@autoforge/domain";

import { ProjectActions } from "@/components/project-actions";
import { ProjectStructureManager } from "@/components/project-structure-manager";
import { requireAuthorizedPageProjectScope, requirePageProjectScope } from "@/lib/auth";
import { getPlatformServices } from "@/lib/services";
import { canCopyProjectVersion } from "@autoforge/application";
import { selectedProjectHierarchy, selectedProjectId } from "@/lib/selected-project";
import { redirectWorkspacePage } from "@/lib/request-workspace-location";

export default async function ProjectsPage({
  searchParams,
}: {
  searchParams: Promise<{ section?: string; cursor?: string; query?: string }>;
}) {
  const { identity } = await requirePageProjectScope("project.read");
  const parameters = await searchParams;
  // Preserve saved member links while removing the duplicated management entry.
  if (parameters.section === "members") {
    const query = new URLSearchParams({ section: "users", scope: "project" });
    if (parameters.query) query.set("query", parameters.query.slice(0, 120));
    if (parameters.cursor) query.set("cursor", parameters.cursor.slice(0, 160));
    return redirectWorkspacePage(`/settings/access?${query}`);
  }
  const services = await getPlatformServices();
  const projects = await services.identityAccess.listProjects(identity);
  const projectId = await selectedProjectId(identity, projects, "project.read");
  if (projectId) requireAuthorizedPageProjectScope(identity, "project.read", projectId);
  const project = projects.find((candidate) => candidate.id === projectId);
  const structure = project ? await services.projectStructures.list(project.id) : undefined;
  const hierarchy = await selectedProjectHierarchy(structure);
  const canManage = Boolean(
    project && !project.archived && hasPermission(identity, "project.manage", project.id),
  );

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
          <h1>项目设置</h1>
          <p>管理项目名称、负责人及版本执行资源；新建项目、版本和阶段请使用顶栏下拉列表。</p>
        </div>
      </header>
      <ProjectActions
        {...(project ? { project } : {})}
        canManage={canManage}
        key={project?.id ?? "none"}
      />
      {project && structure ? (
        <ProjectStructureManager
          key={`${project.id}:${hierarchy.projectVersionId ?? "none"}`}
          canManage={canManage}
          canCopy={
            canManage &&
            projects.some(
              (target) =>
                !target.archived && canCopyProjectVersion(identity, project.id, target.id),
            )
          }
          initialStructure={structure}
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
