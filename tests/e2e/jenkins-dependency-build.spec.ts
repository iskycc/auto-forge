import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { zipSync } from "fflate";
import { DEFAULT_PROJECT_ID } from "@autoforge/domain";
import type { JenkinsDependencyView } from "@autoforge/contracts";
import {
  browserJson,
  ensureAdministrator,
  login,
  selectProjectContext,
  uniqueName,
} from "./support/session";
import { expectUiIntegrity, waitForUiTransitions } from "./support/ui-guard";
import { createInitializationProject } from "./support/version-initialization";

test("version dependency pipeline submits real HTTP parameters, preserves credentials, and displays exact queued and finished builds", async ({
  page,
}, testInfo) => {
  await ensureAdministrator(page);
  const versionName = uniqueName("钱包依赖回归版本");
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
    { method: "POST", body: { name: versionName } },
  );
  expect(version.status).toBe(201);
  await selectProjectContext(page, DEFAULT_PROJECT_ID, version.body.id);
  let phase: "queued" | "running" | "succeeded" | "failed" | "uncertain" = "queued";
  const submissions: Array<{ authorization: string; parameters: string }> = [];
  let queueId = 0;
  let buildNumber = 100;
  const server = createServer(async (request, response) => {
    const path = new URL(request.url!, "http://jenkins.local").pathname;
    if (
      request.headers.authorization !==
      `Basic ${Buffer.from("builder:e2e-private-token").toString("base64")}`
    ) {
      response.writeHead(401).end();
      return;
    }
    if (request.method === "POST" && path.endsWith("/buildWithParameters")) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      submissions.push({
        authorization: request.headers.authorization,
        parameters: Buffer.concat(chunks).toString("utf8"),
      });
      queueId++;
      buildNumber++;
      if (phase === "uncertain") {
        response.writeHead(503).end();
        return;
      }
      response.writeHead(201, { location: `/jenkins/queue/item/${queueId}/` }).end();
      return;
    }
    response.setHeader("content-type", "application/json");
    if (path.includes("/queue/item/")) {
      response.end(
        JSON.stringify(
          phase === "queued"
            ? { cancelled: false }
            : { executable: { number: buildNumber, url: `${jobUrl}${buildNumber}/` } },
        ),
      );
      return;
    }
    if (/\/\d+\/api\/json$/.test(path)) {
      response.end(
        JSON.stringify({
          number: buildNumber,
          url: `${jobUrl}${buildNumber}/`,
          queueId,
          building: phase === "running",
          result: phase === "running" ? null : phase === "failed" ? "FAILURE" : "SUCCESS",
          timestamp: 1793959200000,
          duration: 12345,
        }),
      );
      return;
    }
    response.end(JSON.stringify({ name: "update-dependencies", buildable: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Jenkins fixture address unavailable");
  const jobUrl = `http://127.0.0.1:${address.port}/jenkins/job/folder/job/update-dependencies/`;
  const base = `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions/${version.body.id}/jenkins-dependency`;
  const entry = page.getByRole("button", { name: "Jenkins 构建依赖", exact: true });
  const dialog = page.getByRole("dialog", { name: "Jenkins 构建依赖", exact: true });
  try {
    await page.goto("/settings/projects");
    await entry.click();
    await expect(dialog.getByLabel("Jenkins 任务地址", { exact: true })).toBeVisible();
    await dialog.getByLabel("Jenkins 任务地址", { exact: true }).fill(jobUrl);
    await dialog.getByLabel("用户名", { exact: true }).fill("builder");
    await dialog.getByLabel("API 密钥").fill("e2e-private-token");
    for (const [index, parameter] of [
      { name: "VERSION", value: "钱包 中文 &+" },
      { name: "EMPTY", value: "" },
      { name: "LONG_DESCRIPTION", value: "依赖更新需要传递的较长中文说明与构建参数 ".repeat(5) },
    ].entries()) {
      await dialog.getByRole("button", { name: "添加参数", exact: true }).click();
      await dialog.getByLabel(`参数名 ${index + 1}`, { exact: true }).fill(parameter.name);
      await dialog.getByLabel(`参数值 ${index + 1}`).fill(parameter.value);
    }
    await dialog.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "触发构建", exact: true })).toBeEnabled();
    const saved = await browserJson<JenkinsDependencyView>(page, base);
    expect(JSON.stringify(saved.body)).not.toContain("e2e-private-token");
    expect(saved.body.configuration?.apiTokenConfigured).toBe(true);
    await dialog.getByRole("tab", { name: "流水线配置", exact: true }).click();
    await expect(dialog.getByLabel("API 密钥")).toHaveValue("");
    await dialog.getByRole("button", { name: "检查连接", exact: true }).click();
    await expect(dialog).toContainText("连接成功，任务「update-dependencies」可构建。");
    for (const theme of ["light", "dark"]) {
      await page
        .context()
        .addCookies([
          { name: "autoforge-color-mode", value: theme, url: new URL(page.url()).origin },
        ]);
      for (const width of [1024, 1536]) {
        await dialog.getByRole("button", { name: "关闭Jenkins 构建依赖", exact: true }).click();
        await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await page.reload();
        await entry.scrollIntoViewIfNeeded();
        await waitForUiTransitions(page);
        await expectUiIntegrity(page);
        await page.screenshot({
          path: testInfo.outputPath(`jenkins-build-entry-${theme}-${width}.png`),
          animations: "disabled",
        });
        await entry.click();
        await expect(dialog.getByRole("button", { name: "触发构建", exact: true })).toBeEnabled();
        await dialog.getByRole("tab", { name: "流水线配置", exact: true }).click();
        await expectUiIntegrity(page);
        await page.screenshot({
          path: testInfo.outputPath(`jenkins-build-config-${theme}-${width}.png`),
          animations: "disabled",
        });
      }
    }
    await dialog.getByRole("tab", { name: "构建状态", exact: true }).click();
    await dialog.getByRole("button", { name: "触发构建", exact: true }).click();
    await expect(dialog).toContainText("排队中");
    expect(submissions).toHaveLength(1);
    const parameters = new URLSearchParams(submissions[0]!.parameters);
    expect(parameters.get("VERSION")).toBe("钱包 中文 &+");
    expect(parameters.has("EMPTY")).toBe(true);
    expect(parameters.get("EMPTY")).toBe("");
    expect(
      (
        await browserJson(page, `${base}/trigger`, {
          method: "POST",
          body: { requestId: "duplicate-other", expectedRevision: 1, expectedBuildRevision: 0 },
        })
      ).status,
    ).toBe(409);
    await dialog.getByRole("button", { name: "关闭Jenkins 构建依赖", exact: true }).click();
    await entry.click();
    await expect(dialog).toContainText("排队中");
    phase = "running";
    await dialog.getByRole("button", { name: "刷新状态", exact: true }).click();
    await expect(dialog).toContainText("构建中");
    await expect(dialog.getByRole("link", { name: "#101" })).toHaveAttribute("target", "_blank");
    for (const theme of ["light", "dark"])
      for (const width of [1024, 1536]) {
        await dialog.getByRole("button", { name: "关闭Jenkins 构建依赖", exact: true }).click();
        await page
          .context()
          .addCookies([
            { name: "autoforge-color-mode", value: theme, url: new URL(page.url()).origin },
          ]);
        await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await page.reload();
        await entry.click();
        await expect(dialog).toContainText("构建中");
        await expect(
          dialog.getByRole("button", { name: "关闭Jenkins 构建依赖", exact: true }),
        ).toBeVisible();
        const jobLabel = dialog
          .locator(".ant-descriptions-item-label")
          .filter({ hasText: "Jenkins 任务" });
        await expect(jobLabel).toHaveCSS("white-space", "nowrap");
        expect((await jobLabel.boundingBox())!.width).toBeGreaterThanOrEqual(110);
        await expectUiIntegrity(page);
        await page.screenshot({
          path: testInfo.outputPath(`jenkins-build-running-${theme}-${width}.png`),
          animations: "disabled",
        });
      }
    phase = "succeeded";
    await dialog.getByRole("button", { name: "刷新状态", exact: true }).click();
    await expect(dialog).toContainText("构建成功");
    await expect(dialog.getByRole("button", { name: "触发构建", exact: true })).toBeEnabled();
    phase = "failed";
    await dialog.getByRole("button", { name: "触发构建", exact: true }).click();
    await dialog.getByRole("button", { name: "刷新状态", exact: true }).click();
    await expect(dialog).toContainText("构建失败");
    phase = "uncertain";
    await dialog.getByRole("button", { name: "触发构建", exact: true }).click();
    await expect(dialog).toContainText("提交待核对");
    await expect(dialog.getByRole("button", { name: "触发构建", exact: true })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "解除提交保护", exact: true })).toBeDisabled();
    await dialog.getByRole("checkbox").check();
    await dialog.getByRole("button", { name: "解除提交保护", exact: true }).click();
    await expect(dialog).toContainText("已人工核对");
    expect(submissions).toHaveLength(3);
    await dialog.getByRole("button", { name: "关闭Jenkins 构建依赖", exact: true }).click();
    const nextVersion = await browserJson<{ id: string }>(
      page,
      `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
      { method: "POST", body: { name: uniqueName("独立版本") } },
    );
    expect(
      (
        await browserJson<JenkinsDependencyView>(
          page,
          `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions/${nextVersion.body.id}/jenkins-dependency`,
        )
      ).body.configuration,
    ).toBeUndefined();
    const anonymous = await page.context().browser()!.newContext();
    try {
      expect((await anonymous.request.get(new URL(base, page.url()).toString())).status()).toBe(
        401,
      );
    } finally {
      await anonymous.close();
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("project operators can view runtime assets and a version whitelist grants only upload and Jenkins builds", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  await ensureAdministrator(page);
  const { projectId } = await createInitializationProject(page);
  const outside = await createInitializationProject(page);
  const primary = await createVersion(page, projectId, "授权版本");
  const secondary = await createVersion(page, projectId, "独立版本");
  const privateVersion = await createVersion(page, outside.projectId, "其他项目的版本");
  const resourceApi = `/api/v1/projects/${projectId}/versions/${primary.id}`;
  const secondaryApi = `/api/v1/projects/${projectId}/versions/${secondary.id}`;
  const rosterApi = `${resourceApi}/runtime-editors`;
  const jenkinsApi = `${resourceApi}/jenkins-dependency`;
  const resourcePage = `/settings/projects?${new URLSearchParams({ section: "execution", projectId, projectVersionId: primary.id })}`;
  const operator = await createRuntimeOperator(page, projectId);
  await selectProjectContext(page, projectId, primary.id);
  await page.goto(resourcePage);
  expect((await uploadRuntimeFixture(page, resourceApi, "jdk", "已配置 JDK.zip", 0)).status()).toBe(
    201,
  );
  expect(
    (await uploadRuntimeFixture(page, resourceApi, "jar-bundle", "已配置依赖.zip", 1)).status(),
  ).toBe(201);

  let submissions = 0;
  const jenkins = createServer((request, response) => {
    if (request.method === "POST" && request.url?.endsWith("/buildWithParameters")) {
      request.resume();
      submissions++;
      response.writeHead(201, { location: "/queue/item/1/" }).end();
      return;
    }
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ cancelled: false }));
  });
  await new Promise<void>((listen) => jenkins.listen(0, "127.0.0.1", listen));
  const address = jenkins.address();
  if (!address || typeof address === "string")
    throw new Error("Jenkins fixture address unavailable");
  const pipeline = {
    expectedRevision: 0,
    jobUrl: `http://127.0.0.1:${address.port}/job/version-runtime/`,
    username: "ci-builder",
    apiToken: "fixture-jenkins-token",
    parameters: [{ name: "BUILD_SOURCE", value: "内部构建参数" }],
  };
  const operatorContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const screenshots = process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? testInfo.outputPath("screenshots");
  await mkdir(screenshots, { recursive: true });
  try {
    expect((await browserJson(page, jenkinsApi, { method: "PUT", body: pipeline })).status).toBe(
      200,
    );
    await page.reload();
    const reader = await operatorContext.newPage();
    await reader.goto("/login");
    await login(reader, operator.username, operator.password);
    await selectProjectContext(reader, projectId, primary.id);
    await reader.reload();
    await reader.getByRole("button", { name: "当前项目版本", exact: true }).click();
    await reader.getByRole("link", { name: "执行资源配置", exact: true }).click();
    await expect(reader.getByRole("heading", { name: "执行资源配置", exact: true })).toBeVisible();
    await expect(reader.getByText("只读", { exact: true })).toBeVisible();
    await expect(reader.getByText("已配置依赖.zip", { exact: true })).toBeVisible();
    await expect(
      reader.getByRole("button", { name: "删除当前依赖包", exact: true }),
    ).toBeDisabled();
    await screenshotRuntimeView(reader, screenshots, "runtime-read-only");
    await reader.getByRole("button", { name: "Jenkins 构建状态", exact: true }).click();
    const readDialog = reader.getByRole("dialog", { name: "Jenkins 构建状态", exact: true });
    await expect(readDialog.getByText("已配置", { exact: true })).toBeVisible();
    await expect(readDialog.getByRole("button", { name: "触发构建" })).toHaveCount(0);
    await readDialog.getByRole("button", { name: "关闭Jenkins 构建状态", exact: true }).click();
    expect((await uploadRuntimeFixture(reader, resourceApi, "jdk", "未授权.zip", 2)).status()).toBe(
      403,
    );
    expect(
      (
        await browserJson(
          reader,
          `/api/v1/projects/${outside.projectId}/versions/${privateVersion.id}/adapter-configuration`,
        )
      ).status,
    ).toBe(403);

    await page.getByRole("button", { name: "执行资源白名单", exact: true }).click();
    const roster = page.getByRole("dialog", { name: "执行资源白名单", exact: true });
    await roster.getByRole("combobox", { name: "白名单用户", exact: true }).fill(operator.username);
    await page
      .locator(".ant-select-dropdown:visible")
      .getByText(`${operator.displayName}（${operator.username}）`, { exact: true })
      .click();
    await expect(page.locator(".ant-select-dropdown:visible")).toHaveCount(0);
    await screenshotRuntimeView(page, screenshots, "runtime-whitelist");
    await roster.getByRole("button", { name: "保存白名单", exact: true }).click();
    await expect(roster).toHaveCount(0);

    await reader.goto(resourcePage);
    await expect(
      reader.getByRole("button", { name: "Jenkins 构建依赖", exact: true }),
    ).toBeVisible();
    await expect(reader.getByRole("button", { name: "执行资源白名单", exact: true })).toHaveCount(
      0,
    );
    await reader.getByText("上传本地压缩包", { exact: true }).click();
    const uploadForm = reader
      .locator("form")
      .filter({ has: reader.getByRole("button", { name: "上传并启用", exact: true }) });
    await uploadForm.locator('select[name="kind"]').selectOption("jar-bundle");
    await uploadForm.locator('select[name="archiveFormat"]').selectOption("zip");
    await uploadForm.locator('input[type="file"]').setInputFiles({
      name: "白名单更新的依赖.zip",
      mimeType: "application/zip",
      buffer: runtimeArchive(),
    });
    await uploadForm.getByRole("button", { name: "上传并启用", exact: true }).click();
    await expect(
      reader
        .getByRole("region", { name: "当前依赖包", exact: true })
        .getByText("白名单更新的依赖.zip", { exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(reader.getByText("已配置 JDK.zip", { exact: true })).toBeVisible();
    await expect(reader.getByText("登记内网资源链接", { exact: true })).toHaveCount(0);
    expect(
      (await uploadRuntimeFixture(reader, resourceApi, "jdk", "白名单更新的 JDK.zip", 3)).status(),
    ).toBe(201);
    expect(
      (await uploadRuntimeFixture(reader, resourceApi, "jdk", "并发旧版本.zip", 3)).status(),
    ).toBe(409);
    expect(
      (
        await uploadRuntimeFixture(reader, secondaryApi, "jar-bundle", "禁止跨版本.zip", 0)
      ).status(),
    ).toBe(403);
    expect((await browserJson(reader, rosterApi)).status).toBe(403);
    expect((await browserJson(reader, jenkinsApi, { method: "PUT", body: pipeline })).status).toBe(
      403,
    );
    expect(
      (
        await browserJson(reader, `${resourceApi}/adapter-configuration`, {
          method: "PUT",
          body: { expectedRevision: 4 },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await reader.request.delete(
          `${resourceApi}/adapter-configuration?kind=jdk&expectedRevision=4`,
          { headers: { origin: new URL(reader.url()).origin } },
        )
      ).status(),
    ).toBe(403);
    await reader.reload();
    await expect(reader.getByText("白名单更新的 JDK.zip", { exact: true })).toBeVisible();
    await screenshotRuntimeView(reader, screenshots, "runtime-delegated");
    const safeView = await browserJson<JenkinsDependencyView>(reader, jenkinsApi);
    expect(safeView.body).toMatchObject({ configured: true });
    expect(safeView.body.configuration).toBeUndefined();
    await reader.getByRole("button", { name: "Jenkins 构建依赖", exact: true }).click();
    const build = reader.getByRole("dialog", { name: "Jenkins 构建依赖", exact: true });
    await expect(build.getByRole("tab", { name: "流水线配置", exact: true })).toHaveCount(0);
    await build.getByRole("button", { name: "触发构建", exact: true }).click();
    await expect(build.getByText("排队中", { exact: true })).toBeVisible();
    await expect(build.getByText(operator.username, { exact: true })).toBeVisible();
    expect(submissions).toBe(1);
    await screenshotRuntimeView(reader, screenshots, "runtime-delegated-jenkins");
    expect(
      (
        await browserJson(page, rosterApi, {
          method: "PUT",
          body: { expectedRevision: 1, userIds: [] },
        })
      ).status,
    ).toBe(200);
    expect((await uploadRuntimeFixture(reader, resourceApi, "jdk", "撤销后.zip", 4)).status()).toBe(
      403,
    );
    expect(
      (
        await browserJson(reader, `${jenkinsApi}/trigger`, {
          method: "POST",
          body: { requestId: "revoked-editor", expectedRevision: 1, expectedBuildRevision: 2 },
        })
      ).status,
    ).toBe(403);
    await reader.reload();
    await expect(reader.getByText("只读", { exact: true })).toBeVisible();
    expect(submissions).toBe(1);
  } finally {
    await operatorContext.close();
    jenkins.closeAllConnections();
    await new Promise<void>((close) => jenkins.close(() => close()));
  }
});

async function createVersion(page: Page, projectId: string, name: string) {
  const created = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${projectId}/versions`,
    { method: "POST", body: { name } },
  );
  expect(created.status).toBe(201);
  return { id: created.body.id, name };
}

async function createRuntimeOperator(page: Page, projectId: string) {
  const username = uniqueName("runtime-operator");
  const displayName = "执行资源协作者";
  const password = "RuntimeOperator!123";
  const user = await browserJson<{ id: string }>(page, "/api/v1/users", {
    method: "POST",
    body: { username, displayName, password, forcePasswordChange: false },
  });
  expect(user.status).toBe(201);
  const role = await browserJson<{ id: string }>(page, "/api/v1/roles", {
    method: "POST",
    body: {
      key: uniqueName("runtime-reader"),
      name: uniqueName("执行查看角色"),
      scope: "project",
      permissions: ["run.read"],
    },
  });
  expect(role.status).toBe(201);
  expect(
    (
      await browserJson(page, `/api/v1/users/${user.body.id}/project-roles`, {
        method: "POST",
        body: { projectId, roleId: role.body.id },
      })
    ).status,
  ).toBe(204);
  return { username, displayName, password };
}

function runtimeArchive() {
  return Buffer.from(
    zipSync({ "runtime-fixture.txt": new TextEncoder().encode("runtime fixture") }),
  );
}

function uploadRuntimeFixture(
  page: Page,
  base: string,
  kind: "jdk" | "jar-bundle",
  fileName: string,
  expectedRevision: number,
) {
  const query = new URLSearchParams({
    kind,
    archiveFormat: "zip",
    expectedRevision: String(expectedRevision),
  });
  return page.request.post(`${base}/runtime-assets/upload?${query}`, {
    headers: {
      origin: new URL(page.url()).origin,
      "content-type": "application/zip",
      "x-autoforge-file-name": encodeURIComponent(fileName),
    },
    data: runtimeArchive(),
  });
}

async function screenshotRuntimeView(page: Page, directory: string, name: string) {
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await waitForUiTransitions(page);
    await expectUiIntegrity(page);
    await page.screenshot({
      path: resolve(directory, `${name}-${width}.png`),
      animations: "disabled",
    });
  }
}
