import {
  CaseSuiteMarkersDialogButton,
  CaseSuiteMemberHistory,
} from "@/components/case-suite-membership-panels";
import { SuiteExecutionEnvironment } from "@/components/suite-execution-environment";
import { CaseSuiteLockButton } from "@/components/case-suite-lock-button";
import { CaseSuiteLockEditorsButton } from "@/components/case-suite-lock-editors-button";
import { Notice } from "@/components/ui/notice";
import { TaskExecutionAccess } from "@/components/task-execution-access";
import { cn } from "@/lib/utils";
import { uiPatterns } from "@/components/ui/patterns";
import { ArrowLeft, BookOpenText } from "lucide-react";
import { WorkspaceLink as Link } from "@/components/workspace-navigation";
import { notFound, redirect } from "next/navigation";
import { LinkButton } from "@/components/ui/link-button";

import { CachedSuiteDirectory } from "@/components/cached-suite-directory";
import { OpenRunDialogButton } from "@/components/global-run-dialog";
import { suiteDirectoryManifestSchema, DIRECTORY_CHUNK_SIZE } from "@autoforge/contracts";
import { CaseSuiteEditor } from "@/components/case-suite-editor";
import { CaseSuiteRevisionProvider } from "@/components/case-suite-revision";
import { CaseSuiteWebhookBindings } from "@/components/case-suite-webhook-bindings";
import { CaseSuiteSchedulePanel } from "@/components/case-suite-schedule-panel";
import { getPlatformServices } from "@/lib/services";
import { requirePageIdentity } from "@/lib/auth";
import {
  canEditCaseSuiteLock,
  canManageCaseSuiteLock,
  hasCaseSuitePermission,
  isDomainError,
  hasPermission,
} from "@autoforge/domain";
import { canonicalWorkspaceResource } from "@/lib/request-workspace-location";
import { workspaceHref } from "@/lib/workspace-location";
import {
  CaseSuiteSectionLocation,
  CaseSuiteSectionLink,
} from "@/components/case-suite-section-location";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ suiteId: string }> };

export default async function CaseSuitePage({ params }: Props) {
  const identity = await requirePageIdentity();
  const { suiteId } = await params;
  const services = await getPlatformServices();
  const suite = await services.caseSuites
    .getAuthorizedSummary(suiteId, identity, "case_suite.read")
    .catch((error: unknown) => {
      if (isDomainError(error) && error.code === "CASE_SUITE_NOT_FOUND") notFound();
      if (isDomainError(error) && error.code === "AUTH_FORBIDDEN") redirect("/forbidden");
      throw error;
    });
  const projectStructure = await services.projectStructures.list(suite.projectId);
  const projectVersion = projectStructure.versions.find(
    (version) => version.id === suite.policy.projectVersionId,
  );
  const scope = await canonicalWorkspaceResource(
    { projectId: suite.projectId, projectVersionId: suite.policy.projectVersionId },
    projectVersion?.stages,
  );
  const directory = await services.readModels.read({
    kind: "suite_directory",
    projectId: suite.projectId,
    suiteId,
    chunkSize: DIRECTORY_CHUNK_SIZE,
    tree: true,
    search: "",
  });
  const canReadProjectTasks = hasPermission(identity, "case_suite.read", suite.projectId);
  const canManageProjectTasks = hasPermission(identity, "case_suite.manage", suite.projectId);
  const canManageLock = canManageProjectTasks && canManageCaseSuiteLock(suite, identity.user.id);
  const canEdit =
    suite.status === "active" &&
    hasCaseSuitePermission(identity, suite, "case_suite.manage") &&
    canEditCaseSuiteLock(suite, identity.user.id);
  const canBrowseCases = hasPermission(identity, "case.read", suite.projectId);
  const canExecute = hasPermission(identity, "run.create", suite.projectId);
  const [runners, runnerGroups, webhookConfigurations, webhookIds, schedule, projects] =
    await Promise.all([
      services.runnerControl.list(500),
      services.runnerGroups.list(),
      canReadProjectTasks ? services.webhooks.listConfigurations(suite.projectId) : [],
      canReadProjectTasks ? services.webhooks.listSuiteBindings(suiteId, [suite.projectId]) : [],
      canReadProjectTasks ? services.platformOperations.readSuiteSchedule(identity, suite) : null,
      services.identities.listProjects([suite.projectId]),
    ]);
  const suiteUrl = workspaceHref(`/case-suites/${encodeURIComponent(suiteId)}`, scope);
  return (
    <div
      className={cn(
        "page-stack suite-detail-page",
        uiPatterns["page-stack"],
        pageStyles["suite-detail-page"],
      )}
    >
      <section className={cn("page-hero", uiPatterns["page-hero"])}>
        <div>
          {canReadProjectTasks ? (
            <Link
              className={cn("back-link", pageStyles["back-link"])}
              href={suite.status === "archived" ? "/case-suites?status=archived" : "/case-suites"}
            >
              <ArrowLeft size={15} /> 用例任务
            </Link>
          ) : null}
          <h1>{suite.name}</h1>
          <p>
            {suite.description || "未填写任务说明。"} · 项目版本
            {projectVersion ? `「${projectVersion.name}」` : "未关联"}
          </p>
        </div>
        {canManageLock || canEdit || canExecute ? (
          <div className={cn("button-row", uiPatterns["button-row"], "justify-end")}>
            {canManageLock && suite.lockedBy ? (
              <CaseSuiteLockEditorsButton suiteId={suite.id} suiteName={suite.name} />
            ) : null}
            {canManageLock ? <CaseSuiteLockButton suite={suite} /> : null}
            {canEdit && canBrowseCases ? (
              <>
                <LinkButton
                  className={cn(
                    "button button-secondary",
                    uiPatterns["button"],
                    uiPatterns["button-secondary"],
                  )}
                  href={workspaceHref(
                    `/cases?targetSuiteId=${encodeURIComponent(suite.id)}`,
                    scope,
                  )}
                >
                  <BookOpenText size={17} /> 添加普通用例
                </LinkButton>
                <LinkButton
                  variant="default"
                  className={cn(
                    "button button-secondary",
                    uiPatterns["button"],
                    uiPatterns["button-secondary"],
                  )}
                  href={workspaceHref(
                    `/cases?tab=ddt&ddtView=cases&targetSuiteId=${encodeURIComponent(suite.id)}`,
                    scope,
                  )}
                >
                  <BookOpenText size={17} /> 添加 DDT 用例
                </LinkButton>
                <LinkButton
                  variant="default"
                  className={cn(
                    "button button-secondary",
                    uiPatterns["button"],
                    uiPatterns["button-secondary"],
                  )}
                  href={workspaceHref(
                    `/cases?tab=ddt-journey&ddtView=cases&targetSuiteId=${encodeURIComponent(suite.id)}`,
                    scope,
                  )}
                >
                  <BookOpenText size={17} /> 添加用户旅程
                </LinkButton>
              </>
            ) : null}
            {canExecute ? (
              <OpenRunDialogButton
                suiteId={suite.id}
                disabled={!suite.enabled || suite.status !== "active"}
                variant="primary"
              >
                立即执行
              </OpenRunDialogButton>
            ) : null}
          </div>
        ) : null}
      </section>
      {suite.lockedBy ? (
        <Notice tone="info">
          任务已由 {suite.lockedByName ?? suite.lockedBy} 锁定。
          {suite.lockedBy === identity.user.id
            ? "您可以在「可编辑人」中授权其他账号编辑当前任务。"
            : canEdit
              ? "您已获授权，可以编辑本任务的配置与用例范围。名单和锁定状态由锁定人管理。"
              : "锁定人及其授权的可编辑人可以修改配置和用例范围。"}
        </Notice>
      ) : null}
      <SuiteExecutionEnvironment suite={suite} userId={identity.user.id} canExecute={canExecute} />
      <CaseSuiteRevisionProvider initialRevision={suite.revision} key={suite.id}>
        <CaseSuiteSectionLocation />
        <nav className={cn("section-links", pageStyles["section-links"])} aria-label="任务分区">
          <CaseSuiteSectionLink href={suiteUrl} section="members">
            用例列表
          </CaseSuiteSectionLink>
          {canReadProjectTasks ? (
            <CaseSuiteMarkersDialogButton
              suiteId={suiteId}
              canManage={canManageProjectTasks && suite.status === "active"}
            />
          ) : null}
          <CaseSuiteSectionLink href={suiteUrl} section="member-history">
            变更记录
          </CaseSuiteSectionLink>
          <CaseSuiteSectionLink href={suiteUrl} section="settings">
            任务配置
          </CaseSuiteSectionLink>
          {canReadProjectTasks ? (
            <>
              <CaseSuiteSectionLink href={suiteUrl} section="schedule">
                执行计划
              </CaseSuiteSectionLink>
              <CaseSuiteSectionLink href={suiteUrl} section="notifications">
                完成通知
              </CaseSuiteSectionLink>
            </>
          ) : null}
          <CaseSuiteSectionLink href={suiteUrl} section="access">
            执行接入
          </CaseSuiteSectionLink>
        </nav>
        <div id="suite-members">
          <CachedSuiteDirectory
            key={suite.id}
            canManage={canEdit}
            canReadSrTags={canReadProjectTasks}
            suite={suite}
            snapshot={directory.status}
            manifest={
              directory.payload ? suiteDirectoryManifestSchema.parse(directory.payload) : null
            }
          />
        </div>
        <div id="suite-settings">
          <CaseSuiteEditor
            key={`${suite.id}:${suite.status}:${suite.lockedBy ?? ""}`}
            projectName={projects.find((project) => project.id === suite.projectId)?.name ?? ""}
            selectedTestStageId={scope.testStageId}
            canManage={canEdit}
            canManageLifecycle={canManageLock}
            canUseProjectSettings={canManageProjectTasks}
            projectVersions={
              canReadProjectTasks
                ? projectStructure.versions
                : projectVersion
                  ? [projectVersion]
                  : []
            }
            runnerGroups={runnerGroups}
            runners={runners}
            suite={suite}
          />
        </div>
        {canReadProjectTasks ? (
          <div id="suite-schedule">
            <CaseSuiteSchedulePanel
              key={suite.id}
              canManage={canEdit && canManageProjectTasks}
              canReadExecutions={hasPermission(identity, "run.read", suite.projectId)}
              initialSchedule={schedule}
              suite={{
                id: suite.id,
                name: suite.name,
                projectId: suite.projectId,
                projectVersionId: suite.policy.projectVersionId ?? "",
                enabled: suite.enabled,
                archived: suite.status === "archived",
              }}
            />
          </div>
        ) : null}
        {canReadProjectTasks ? (
          <div id="suite-notifications">
            <CaseSuiteWebhookBindings
              canManage={canEdit && canManageProjectTasks}
              configurations={webhookConfigurations}
              initialWebhookIds={webhookIds}
              suiteId={suiteId}
            />
          </div>
        ) : null}
        <div id="suite-access">
          <TaskExecutionAccess
            suiteId={suite.id}
            baseUrl={services.configurationStore.read().web.publicBaseUrl}
            canPublish={canManageLock && canEdit && canExecute}
          />
        </div>
        <div id="suite-member-history">
          <CaseSuiteMemberHistory
            suiteId={suiteId}
            timeZone={services.configurationStore.read().web.timeZone}
          />
        </div>
      </CaseSuiteRevisionProvider>
    </div>
  );
}

const pageStyles = {
  "back-link":
    "text-muted-foreground font-semibold inline-flex items-center gap-1.5 mb-[5px] text-sm w-fit [&:hover]:[text-decoration:underline]",
  "section-links":
    "flex items-center justify-start flex-wrap gap-3 text-muted-foreground text-sm border-b border-solid border-border pb-3 [&_a]:py-2 [&_a]:px-3 [&_a]:rounded-lg [&_a]:bg-card",
  "suite-detail-page": '[&_[id^="suite-"]]:[scroll-margin-top:calc(20px_*_5)]',
} as const;
