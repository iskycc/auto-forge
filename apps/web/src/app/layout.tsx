import type { Metadata } from "next";
import type { ReactNode } from "react";
import { hasPermission, hasPermissionInAnyScope, permissionsForProject } from "@autoforge/domain";
import { connection } from "next/server";
import { cookies, headers } from "next/headers";
import { authenticationFragmentCaptureScript } from "@/lib/authentication-fragment";
import { COLOR_MODE_COOKIE, parseColorMode } from "@/lib/color-mode";

import { PlatformTimeProvider } from "@/components/platform-time";
import { AppShell } from "@/components/app-shell";
import { AntDesignProvider } from "@/components/ant-design-provider";
import { UiFeedbackProvider } from "@/components/ui-feedback";
import { LoginDialogProvider } from "@/components/login-dialog-provider";
import { currentIdentity } from "@/lib/auth";
import { getPlatformServices } from "@/lib/services";
import { requestWorkspaceLocation } from "@/lib/request-workspace-location";
import {
  selectableProjectIds,
  selectedProjectHierarchy,
  selectedProjectId,
} from "@/lib/selected-project";

import "./theme.css";

export const metadata: Metadata = {
  title: {
    default: "AutoForge",
    template: "%s · AutoForge",
  },
  description: "离线优先的自动化用例工厂",
};

export default async function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  // Authentication and platform services are request-bound. Enter dynamic
  // rendering before opening SQLite so parallel prerender workers never race
  // while configuring the same database.
  await connection();
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const colorMode = parseColorMode((await cookies()).get(COLOR_MODE_COOKIE)?.value);
  const services = await getPlatformServices();
  const platformTimeZone = services.configurationStore.read().web.timeZone;
  const identity = await currentIdentity();
  const projects = identity
    ? await services.identities.listProjects(selectableProjectIds(identity)).catch(() => [])
    : [];
  const activeProjectId = identity
    ? await selectedProjectId(identity, projects, undefined, { strict: false })
    : undefined;
  const permissions = identity ? permissionsForProject(identity, activeProjectId) : undefined;
  const activeProjectStructure = activeProjectId
    ? await services.projectStructures.list(activeProjectId).catch(() => undefined)
    : undefined;
  const activeHierarchy = await selectedProjectHierarchy(activeProjectStructure, { strict: false });
  const { scope: requestWorkspaceScope } = await requestWorkspaceLocation();
  const projectVersions =
    activeProjectStructure?.versions
      .filter(
        (version) => version.status === "active" || version.id === activeHierarchy.projectVersionId,
      )
      .map((version) => ({
        id: version.id,
        name: version.name,
        stages: version.stages
          .filter((stage) => stage.status === "active" || stage.id === activeHierarchy.testStageId)
          .map(({ id, name }) => ({ id, name })),
      })) ?? [];
  return (
    <html data-time-zone={platformTimeZone} data-color-mode={colorMode} lang="zh-CN">
      <head>
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{ __html: authenticationFragmentCaptureScript() }}
        />
      </head>
      <body>
        <AntDesignProvider initialColorMode={colorMode}>
          <PlatformTimeProvider serverTime={services.clock.now().toISOString()}>
            <UiFeedbackProvider>
              <LoginDialogProvider hasSession={Boolean(identity)}>
                <AppShell
                  mode={services.config.mode}
                  timeZone={platformTimeZone}
                  {...(identity
                    ? {
                        userName: identity.user.displayName,
                        userId: identity.user.id,
                        permissions,
                        canRunAnyProject: hasPermissionInAnyScope(identity, "run.create"),
                        canCreateProject: hasPermission(identity, "project.manage"),
                        canManageSelectedProject: Boolean(
                          activeProjectId &&
                          !projects.find((project) => project.id === activeProjectId)?.archived &&
                          hasPermission(identity, "project.manage", activeProjectId),
                        ),
                        canReadSelectedProject: Boolean(
                          activeProjectId &&
                          hasPermission(identity, "project.read", activeProjectId),
                        ),
                        forcePasswordChange: identity.user.forcePasswordChange,
                        projects: projects.map(({ id, name }) => ({ id, name })),
                        selectedProjectId: activeProjectId,
                        requestWorkspaceScope,
                        projectVersions,
                        selectedProjectVersionId: activeHierarchy.projectVersionId,
                        selectedTestStageId: activeHierarchy.testStageId,
                      }
                    : {})}
                >
                  {children}
                </AppShell>
              </LoginDialogProvider>
            </UiFeedbackProvider>
          </PlatformTimeProvider>
        </AntDesignProvider>
      </body>
    </html>
  );
}
