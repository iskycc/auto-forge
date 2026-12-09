import { expect, test, type Page } from "@playwright/test";
import { zipSync } from "fflate";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import { buildClassFile } from "../../packages/testng-discovery/test/class-fixture";
import { freshRunnerBootstrapToken } from "./support/runner-bootstrap";
import {
  browserJson,
  ensureAdministrator,
  login,
  logout,
  selectProjectContext,
  uniqueName,
} from "./support/session";
import { configureTaskExecution, createTaskRun } from "./support/task-execution";
import { expectUiIntegrity } from "./support/ui-guard";

const testngRunnerCapabilities = [
  "executor:testng-v1",
  "isolation:cgroup-v2",
  "java:21.0.8",
  "testng:7.11.0",
  "adapter:cotest-testng-v1",
  "runtime:project-assets-v1",
];

const VIEWER_ROLE_ID = "00000000-0000-7000-8100-000000000005";

test("workspace links restore the task configuration and hierarchy across accounts", async ({
  page,
  browser,
}, testInfo) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("workspace-location");
  const project = await createProject(page, "项目 " + suffix, suffix);
  const otherProject = await createProject(page, "其他项目 " + suffix, `other-${suffix}`);
  const versionName = "链接指定版本";
  const stageName = "链接指定阶段";
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${project.id}/versions`,
    {
      method: "POST",
      body: { name: versionName },
    },
  );
  expect(version.status).toBe(201);
  const stage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${project.id}/versions/${version.body.id}/stages`,
    { method: "POST", body: { name: stageName } },
  );
  expect(stage.status).toBe(201);
  const scope = {
    projectId: project.id,
    projectVersionId: version.body.id,
    testStageId: stage.body.id,
  };
  const suiteName = "链接定位的用例任务";
  const suite = await browserJson<{ id: string }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: {
      projectId: scope.projectId,
      projectVersionId: scope.projectVersionId,
      name: suiteName,
      adapter: {
        enabled: true,
        suiteName: project.name,
        testName: `${versionName} - ${stageName}`,
      },
    },
  });
  expect(suite.status).toBe(201);
  const hiddenName = "无权限的用例任务";
  const hiddenSuite = await browserJson<{ id: string }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: {
      projectId: otherProject.id,
      projectVersionId: otherProject.versionId,
      name: hiddenName,
    },
  });
  expect(hiddenSuite.status).toBe(201);
  const username = uniqueName("workspace-viewer");
  const password = "Workspace!Viewer123";
  const member = await createUser(page, username, password);
  expect(
    (
      await browserJson(page, `/api/v1/users/${member.id}/project-roles`, {
        method: "POST",
        body: { projectId: project.id, roleId: VIEWER_ROLE_ID },
      })
    ).status,
  ).toBe(204);

  await selectProjectContext(page, otherProject.id, otherProject.versionId, otherProject.stageId);
  await page.goto(`/case-suites?${new URLSearchParams(scope)}`);
  const task = page.getByRole("link", { name: new RegExp(suiteName) });
  await expect(task).toBeVisible();
  await expect(page.getByRole("heading", { name: hiddenName, exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "当前项目版本" })).toContainText(versionName);
  await expect(page.getByRole("button", { name: "当前测试阶段" })).toContainText(stageName);
  await page.getByRole("button", { name: "当前项目版本" }).click();
  await page.getByRole("option", { name: `${project.name} version`, exact: true }).click();
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("projectVersionId") === project.versionId,
  );
  await expect(task).toHaveCount(0);
  await page.goBack();
  await expect(task).toBeVisible();
  await expect(page.getByRole("button", { name: "当前项目版本" })).toContainText(versionName);
  await task.click();
  const configuration = page.getByRole("link", { name: "任务配置", exact: true });
  const link = (await configuration.getAttribute("href"))!;
  const address = new URL(link, page.url());
  expect(address.pathname).toBe(`/case-suites/${suite.body.id}`);
  expect(Object.fromEntries(address.searchParams)).toMatchObject({ ...scope, section: "settings" });
  await configuration.click();
  await expect(page).toHaveURL(address.href);
  await expect(page.locator("#suite-settings")).toBeInViewport();
  await expect(
    page.locator("#suite-settings").getByRole("button", { name: "保存修改" }),
  ).toBeVisible();

  const screenshots = process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? testInfo.outputPath("screenshots");
  await mkdir(screenshots, { recursive: true });
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await page.reload();
    await expect(page.locator("#suite-settings")).toBeInViewport();
    // The form's native bridge and Ant styles settle together when its controls hydrate.
    await expect(
      page.locator("#suite-settings").getByRole("button", { name: "保存修改" }),
    ).toBeEnabled();
    await expectUiIntegrity(page);
    await page.screenshot({
      path: resolve(screenshots, `workspace-task-link-${width}.png`),
      animations: "disabled",
    });
  }

  const reader = await browser.newContext();
  try {
    const opened = await reader.newPage();
    await opened.goto(address.href);
    const submit = opened.getByRole("button", { name: "登录", exact: true });
    await expect(submit).toBeVisible();
    await opened.getByLabel("用户名", { exact: true }).fill(username);
    await opened.getByLabel("密码", { exact: true }).fill(password);
    await submit.click();
    await expect(opened).toHaveURL(address.href);
    await expect(opened.locator("#suite-settings")).toBeInViewport();
    await expect(opened.getByRole("button", { name: "当前项目版本" })).toContainText(versionName);
    await expect(
      opened.locator("#suite-settings").getByRole("button", { name: "保存修改" }),
    ).toHaveCount(0);
    await expect(opened.getByRole("link", { name: "添加普通用例", exact: true })).toHaveCount(0);
    await opened.goto(`/case-suites/${hiddenSuite.body.id}?section=settings`);
    await expect(opened.getByRole("heading", { name: "页面不存在" })).toBeVisible();
    await expect(opened.getByRole("heading", { name: hiddenName })).toHaveCount(0);
  } finally {
    await reader.close();
  }

  await registerRunner(page, suffix);
  await page.reload();
  const editor = page.locator("#suite-settings");
  await editor.getByRole("checkbox", { name: new RegExp(`Isolation Runner ${suffix}`) }).check();
  await editor.locator('select[name="projectVersionId"]').selectOption(project.versionId);
  await editor.getByRole("button", { name: "保存修改" }).click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === address.pathname &&
      url.searchParams.get("projectVersionId") === project.versionId &&
      url.searchParams.get("testStageId") === project.stageId &&
      url.searchParams.get("section") === "settings",
  );
  await expect(editor.locator('select[name="projectVersionId"]')).toHaveValue(project.versionId);
});

test("project member cannot observe another project's assets through pages or direct IDs", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await ensureAdministrator(page);
  const suffix = uniqueName("isolation");
  const projectA = await createProject(page, `Project A ${suffix}`, `project-a-${suffix}`);
  const projectB = await createProject(page, `Project B ${suffix}`, `project-b-${suffix}`);
  const username = uniqueName("project-a-viewer");
  const password = "ProjectViewer!Password123";
  const user = await createUser(page, username, password);
  expect(
    (
      await browserJson(page, `/api/v1/users/${user.id}/project-roles`, {
        method: "POST",
        body: { projectId: projectA.id, roleId: VIEWER_ROLE_ID },
      })
    ).status,
  ).toBe(204);

  const classA = `com.example.ProjectA${Date.now()}Test`;
  const classB = `com.example.ProjectB${Date.now()}Test`;
  await importJar(page, projectA, classA, `project-a-${suffix}.jar`);
  await importJar(page, projectB, classB, `project-b-${suffix}.jar`);

  const casesA = await browserJson<{ items: Array<{ id: string; sourceId: string }> }>(
    page,
    `/api/v1/case-definitions?projectId=${projectA.id}`,
  );
  const casesB = await browserJson<{ items: Array<{ id: string; sourceId: string }> }>(
    page,
    `/api/v1/case-definitions?projectId=${projectB.id}`,
  );
  const caseA = casesA.body.items.at(-1)!;
  const caseB = casesB.body.items.at(-1)!;
  const sourceA = (
    await browserJson<{ items: Array<{ id: string; objectKey: string }> }>(
      page,
      `/api/v1/case-sources?projectId=${projectA.id}`,
    )
  ).body.items.at(-1)!;
  const sourceB = (
    await browserJson<{ items: Array<{ id: string; objectKey: string }> }>(
      page,
      `/api/v1/case-sources?projectId=${projectB.id}`,
    )
  ).body.items.at(-1)!;
  const suiteA = await createSuite(page, projectA.id, `Suite A ${suffix}`);
  const suiteB = await createSuite(page, projectB.id, `Suite B ${suffix}`);
  await addCaseToSuite(page, suiteA.id, caseA.id);
  await addCaseToSuite(page, suiteB.id, caseB.id);
  const runnerId = await registerRunner(page, suffix);
  const batchA = await createBatch(page, suiteA.id, runnerId);
  const batchB = await createBatch(page, suiteB.id, runnerId);

  await logout(page);
  await login(page, username, password);

  await page.goto("/cases");
  await expect(
    page.locator(".global-project-switcher").getByRole("button", { name: projectA.name }),
  ).toBeVisible();
  await expect(page.locator(".case-directory-tree").getByText(classA)).toBeVisible();
  await expect(page.getByText(classB)).toHaveCount(0);
  await expect(page.getByRole("link", { name: "导入 JAR" })).toHaveCount(0);
  await expect(page.getByLabel("选择本页全部用例")).toHaveCount(0);
  await page.goto("/objects");
  await expect(page.locator(`.object-link[href="/case-sources/${sourceA.id}"]`)).toHaveText(
    `project-a-${suffix}.jar`,
  );
  await expect(page.locator(`a[href="/case-sources/${sourceB.id}"]`)).toHaveCount(0);
  await expect(page.getByText(sourceB.objectKey, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "导入 JAR" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "设为全量来源" })).toHaveCount(0);
  await page.goto(`/case-sources/${sourceA.id}`);
  await expect(page.getByRole("button", { name: "归档来源" })).toHaveCount(0);
  await page.goto("/case-suites");
  await expect(page.getByRole("link", { name: suiteA.name })).toBeVisible();
  await expect(page.getByRole("link", { name: suiteB.name })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "创建任务" })).toHaveCount(0);
  await page.getByRole("link", { name: suiteA.name }).click();
  await expect(page.getByRole("link", { name: /添加普通用例|添加 DDT 用例/u })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "移除" })).toHaveCount(0);
  await page.goto("/execution-records");
  const suiteOptions = await page.getByLabel("用例任务").last().locator("option").allTextContents();
  expect(suiteOptions.some((option) => option.includes(suiteA.name))).toBe(true);
  expect(suiteOptions.some((option) => option.includes(suiteB.name))).toBe(false);
  await page.goto("/run-batches");
  await expect(page.getByRole("button", { name: "开始执行", exact: true })).toHaveCount(0);

  await expectForbidden(page, `/api/v1/case-definitions?projectId=${projectB.id}`);
  await expectNotFoundOrForbidden(page, `/api/v1/case-definitions/${caseB.id}`);
  await expectNotFoundOrForbidden(page, `/api/v1/case-sources/${sourceB.id}`);
  await expectForbidden(page, `/api/v1/case-suites?projectId=${projectB.id}`);
  await expectNotFoundOrForbidden(page, `/api/v1/case-suites/${suiteB.id}`);
  await expectNotFoundOrForbidden(page, `/api/v1/run-batches/${batchB.id}`);
  const forbiddenAnalytics = await browserJson<{ error?: { code?: string } }>(
    page,
    `/api/v1/analytics?projectId=${projectB.id}`,
  );
  expect(forbiddenAnalytics.status).toBe(403);
  expect(forbiddenAnalytics.body.error?.code).toBe("AUTH_FORBIDDEN");

  const hiddenSearch = await browserJson<{ items: Array<{ projectId?: string; title: string }> }>(
    page,
    `/api/v1/search?query=${encodeURIComponent(classB)}`,
  );
  expect(hiddenSearch.status).toBe(200);
  expect(hiddenSearch.body.items).toHaveLength(0);
  const visibleSearch = await browserJson<{
    items: Array<{ projectId?: string; title: string }>;
  }>(page, `/api/v1/search?query=${encodeURIComponent(classA)}`);
  expect(visibleSearch.body.items).toContainEqual(
    expect.objectContaining({ projectId: projectA.id }),
  );

  const visibleObjects = await browserJson<{
    items: Array<{ objectKey: string }>;
  }>(page, "/api/v1/objects?limit=200");
  expect(visibleObjects.status).toBe(200);
  expect(visibleObjects.body.items.map((item) => item.objectKey)).toContain(sourceA.objectKey);
  expect(visibleObjects.body.items.map((item) => item.objectKey)).not.toContain(sourceB.objectKey);
  const visibleBatches = await browserJson<{ items: Array<{ id: string; projectId: string }> }>(
    page,
    "/api/v1/run-batches?limit=200",
  );
  expect(visibleBatches.body.items.map((item) => item.id)).toContain(batchA.id);
  expect(visibleBatches.body.items.map((item) => item.id)).not.toContain(batchB.id);
  expect(caseA.sourceId).toBe(sourceA.id);

  await logout(page);
  await login(page, "e2e-admin", "E2e!Administrator123");
  const owner = await createUser(page, uniqueName("transferred-owner"), "Owner!Password12345");
  const transfer = await browserJson(page, `/api/v1/projects/${projectA.id}/owner`, {
    method: "POST",
    body: { ownerUserId: owner.id },
  });
  expect(transfer.status).toBe(200);
  const removalStatus = await page.evaluate(
    async (path) =>
      (
        await fetch(path, {
          method: "DELETE",
        })
      ).status,
    `/api/v1/users/${user.id}/project-roles/${projectA.id}/${VIEWER_ROLE_ID}`,
  );
  expect(removalStatus).toBe(204);
  const archive = await browserJson(page, `/api/v1/projects/${projectA.id}`, {
    method: "DELETE",
  });
  expect(archive.status).toBe(200);

  await logout(page);
  await login(page, username, password);
  await expectNotFoundOrForbidden(page, `/api/v1/case-definitions/${caseA.id}`);
  await expectNotFoundOrForbidden(page, `/api/v1/run-batches/${batchA.id}`);

  await logout(page);
  await login(page, "e2e-admin", "E2e!Administrator123");
  const historicalCase = await browserJson<{ projectId: string }>(
    page,
    `/api/v1/case-definitions/${caseA.id}`,
  );
  expect(historicalCase.body.projectId).toBe(projectA.id);
  const transferAudit = await browserJson<{
    items: Array<{ action: string; resourceId?: string; projectId?: string }>;
  }>(page, `/api/v1/audit-events?action=project.transfer_owner&limit=20`);
  expect(transferAudit.body.items).toContainEqual(
    expect.objectContaining({ resourceId: projectA.id, projectId: projectA.id }),
  );
  const archiveAudit = await browserJson<{
    items: Array<{ action: string; resourceId?: string; projectId?: string }>;
  }>(page, `/api/v1/audit-events?action=project.archive&limit=20`);
  expect(archiveAudit.body.items).toContainEqual(
    expect.objectContaining({ resourceId: projectA.id, projectId: projectA.id }),
  );
});

async function createProject(page: Page, name: string, slug: string) {
  const response = await browserJson<{ id: string; name: string }>(page, "/api/v1/projects", {
    method: "POST",
    body: { name, slug },
  });
  expect(response.status).toBe(201);
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${encodeURIComponent(response.body.id)}/versions`,
    { method: "POST", body: { name: `${name} version` } },
  );
  expect(version.status).toBe(201);
  const stage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${encodeURIComponent(response.body.id)}/versions/${encodeURIComponent(version.body.id)}/stages`,
    { method: "POST", body: { name: `${name} stage` } },
  );
  expect(stage.status).toBe(201);
  return {
    ...response.body,
    versionId: version.body.id,
    stageId: stage.body.id,
  };
}

async function createUser(page: Page, username: string, password: string) {
  const response = await browserJson<{ id: string }>(page, "/api/v1/users", {
    method: "POST",
    body: {
      username,
      displayName: username,
      password,
      forcePasswordChange: false,
    },
  });
  expect(response.status).toBe(201);
  return response.body;
}

async function createSuite(page: Page, projectId: string, name: string) {
  const response = await browserJson<{ id: string; name: string }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: { projectId, name },
  });
  expect(response.status).toBe(201);
  return response.body;
}

async function addCaseToSuite(
  page: Page,
  suiteId: string,
  caseDefinitionId: string,
): Promise<void> {
  const response = await browserJson(page, `/api/v1/case-suites/${suiteId}/cases`, {
    method: "POST",
    body: { caseDefinitionIds: [caseDefinitionId], remark: "准备任务验证数据" },
  });
  expect(response.status).toBe(200);
}

async function registerRunner(page: Page, suffix: string): Promise<string> {
  const registration = await page.request.post("/api/v1/runner-agents/register", {
    headers: { authorization: `Bearer ${freshRunnerBootstrapToken()}` },
    data: {
      schemaVersion: 1,
      name: `Isolation Runner ${suffix}`,
      labels: ["linux", "java", "testng", "isolation"],
      capabilities: testngRunnerCapabilities,
      maxConcurrency: 4,
      os: "linux",
      architecture: "amd64",
      agentVersion: "0.3.3-e2e",
      protocolVersion: 1,
      terminalEnabled: false,
    },
  });
  expect(registration.status()).toBe(201);
  const identity = (await registration.json()) as { runnerId: string; credential: string };
  const heartbeat = await page.request.post(
    `/api/v1/runner-agents/${encodeURIComponent(identity.runnerId)}/heartbeat`,
    {
      headers: { authorization: `Bearer ${identity.credential}` },
      data: {
        schemaVersion: 1,
        busySlots: 0,
        labels: ["linux", "java", "testng", "isolation"],
        capabilities: testngRunnerCapabilities,
        maxConcurrency: 4,
        agentVersion: "0.3.3-e2e",
        terminalEnabled: false,
        resourceSnapshot: {
          cpuUtilizationPercent: 5,
          memoryUtilizationPercent: 10,
          loadAverage1m: 0.1,
          logicalCpuCount: 4,
          observedAt: new Date().toISOString(),
        },
      },
    },
  );
  expect(heartbeat.status()).toBe(200);
  return identity.runnerId;
}

async function createBatch(page: Page, suiteId: string, runnerId: string) {
  await configureTaskExecution(page, suiteId, runnerId, { retryLimit: 0 });
  return createTaskRun(page, suiteId);
}

async function importJar(
  page: Page,
  project: { id: string; name: string; versionId: string; stageId: string },
  className: string,
  fileName: string,
): Promise<void> {
  await selectProjectContext(page, project.id);
  const jar = zipSync({
    [`${className.replaceAll(".", "/")}.class`]: buildClassFile({
      className,
      methods: [{ name: "isolated", annotations: [{ type: "Test", values: {} }] }],
    }),
  });
  await page.goto(
    `/cases/import?${new URLSearchParams({
      projectId: project.id,
      projectVersionId: project.versionId,
      testStageId: project.stageId,
    }).toString()}`,
  );
  await expect(page.locator(".global-project-switcher")).toContainText(project.name);
  await page.locator('input[type="file"]').setInputFiles({
    name: fileName,
    mimeType: "application/java-archive",
    buffer: Buffer.from(jar),
  });
  await page.getByRole("button", { name: "扫描测试类" }).click();
  await expect(page.getByText(className)).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "确认导入" }).click();
  await expect(page.getByRole("status")).toContainText(/已导入|已返回现有用例/, {
    timeout: 60_000,
  });
}

async function expectForbidden(page: Page, path: string): Promise<void> {
  const response = await browserJson<{ error?: { code?: string } }>(page, path);
  expect(response.status).toBe(403);
  expect(response.body.error?.code).toBe("AUTH_FORBIDDEN");
}

async function expectNotFoundOrForbidden(page: Page, path: string): Promise<void> {
  const response = await browserJson<{ error?: { code?: string } }>(page, path);
  expect([403, 404]).toContain(response.status);
}
