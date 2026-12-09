import {
  openExecutionCaseDetails,
  closeExecutionCaseDetails,
  selectExecutionRound,
} from "./support/execution-details";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { unzipSync, zipSync } from "fflate";
import { buildClassFile } from "../../packages/testng-discovery/test/class-fixture";
import { readExportedWorkbook, readExportedWorkbookText } from "./support/export-workbook";
import { selectJarForInspection } from "./support/jar-import";
import { dropCaseListFiles } from "./support/case-list-upload";
import { insertSuiteProgressFixture } from "./support/suite-progress-fixture";
import { attachCaseDetailHistoryFixture } from "./support/case-detail-fixture";
import { insertFailureAnalysisFixture } from "./support/failure-analysis-fixture";
import { insertExecutionCaseSortFixture } from "./support/execution-case-sort-fixture";
import {
  insertBatchRunnerFixture,
  insertSchedulingLogFixture,
} from "./support/batch-runner-fixture";
import { insertRunnerInstallationProfileFixture } from "./support/runner-installation-profile-fixture";
import { freshRunnerBootstrapToken } from "./support/runner-bootstrap";
import { legacyExecutionPath } from "./support/legacy-public-links";
import { openHistoryFixtureConnection } from "./support/history-fixture-connection";
import { randomUUID } from "node:crypto";

import {
  acceptSystemDialog,
  browserJson,
  ensureAdministrator,
  selectProjectContext,
  uniqueName,
} from "./support/session";
import {
  expectReadableText,
  expectUiIntegrity,
  inspectUiIntegrity,
  waitForUiTransitions,
} from "./support/ui-guard";
import { DEFAULT_PROJECT_ID } from "@autoforge/domain";

const primaryRoutes = [
  "/",
  "/cases",
  "/cases/import",
  "/case-debug",
  "/case-debug?tab=ddt",
  "/cases?tab=ddt&ddtView=cases",
  "/cases?tab=ddt&ddtView=templates",
  "/cases?tab=ddt&ddtView=search",
  "/cases?tab=ddt&ddtView=api",
  "/case-suites",
  "/objects",
  "/execution-records",
  "/runners",
  "/runners?section=groups",
  "/insights",
  "/case-analysis",
  "/settings/webhooks",
  "/audit",
  "/settings/access?section=users&scope=project",
  "/settings/projects",
  "/settings/access?section=users",
  "/settings/access?section=roles",
  "/settings/access?section=ldap",
  "/settings/access?section=sessions",
  "/settings/platform?section=configuration",
  "/settings/platform?section=accounts",
  "/settings/platform?section=retention",
  "/system-info",
  "/objects?section=storage",
  "/account/security",
] as const;

test("execution case column sorts ordinary class paths and preserves desktop table layout", async ({
  page,
  browser,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("class-path-sort");
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
    {
      method: "POST",
      body: { name: suffix },
    },
  );
  expect(version.status).toBe(201);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  const fixture = insertExecutionCaseSortFixture(directory, version.body.id, suffix);
  const caseNames = page.locator(".execution-case-table tbody tr .execution-case-heading strong");
  await page.goto(`/run-batches/${fixture.batchId}`);
  await openExecutionCaseDetails(page);
  for (const round of ["初始轮次", "总结", "全部轮次"]) {
    await selectExecutionRound(page, round);
    await expect(caseNames).toHaveText(fixture.originalNames);
    const sortButton = page
      .locator(".execution-case-table")
      .getByRole("button", { name: "用例", exact: true });
    await sortButton.click();
    await expect(caseNames).toHaveText(fixture.ascendingNames);
    await expect(page.locator('.execution-case-table th[aria-sort="ascending"]')).toContainText(
      "用例",
    );
    await sortButton.click();
    await expect(caseNames).toHaveText([...fixture.ascendingNames].reverse());
    await sortButton.click();
    await expect(caseNames).toHaveText(fixture.originalNames);
  }
  for (const theme of ["light", "dark"]) {
    await page
      .context()
      .addCookies([{ name: "autoforge-color-mode", value: theme, url: page.url() }]);
    await page.goto(`/run-batches/${fixture.batchId}`);
    await openExecutionCaseDetails(page);
    await expect(caseNames).toHaveCount(5);
    await page
      .locator(".execution-case-table")
      .getByRole("button", { name: "用例", exact: true })
      .click();
    await expect(caseNames).toHaveText(fixture.ascendingNames);
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 960 },
    ]) {
      await page.setViewportSize(viewport);
      await expectUiIntegrity(page);
      await page.evaluate(() => window.scrollTo(0, 0));
      await waitForUiTransitions(page);
      await captureUi(page, `execution-class-path-sort-${theme}`, viewport.width);
    }
  }
  const share = await browserJson<{ shareUrl: string }>(
    page,
    `/api/v1/run-batches/${fixture.batchId}/share`,
    { method: "POST" },
  );
  expect(share.status).toBe(200);
  const context = await browser.newContext();
  try {
    const publicPage = await context.newPage();
    await publicPage.goto(share.body.shareUrl);
    await openExecutionCaseDetails(publicPage);
    const publicNames = publicPage.locator(
      ".execution-case-table tbody tr .execution-case-heading strong",
    );
    await expect(publicNames).toHaveCount(5);
    const publicSort = publicPage
      .locator(".execution-case-table")
      .getByRole("button", { name: "用例", exact: true });
    await publicSort.click();
    await expect(publicNames).toHaveText(fixture.ascendingNames);
    await publicSort.click();
    await expect(publicNames).toHaveText([...fixture.ascendingNames].reverse());
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 960 },
    ]) {
      await publicPage.setViewportSize(viewport);
      await expectUiIntegrity(publicPage);
      await publicPage.evaluate(() => window.scrollTo(0, 0));
      await waitForUiTransitions(publicPage);
      await captureUi(publicPage, "public-execution-class-path-sort", viewport.width);
    }
  } finally {
    await context.close();
  }
});

test("global search popover wraps long result titles without losing keyboard navigation", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const title = `支付回归_${"PaymentRegression".repeat(12)}`;
  const href = "/runners?query=dialog-audit-search";
  await page.route("**/api/v1/search?**", (route) =>
    route.fulfill({
      json: {
        items: [{ kind: "runner", id: "dialog-audit-runner", title, subtitle: "linux", href }],
      },
    }),
  );
  for (const theme of ["light", "dark"]) {
    await page
      .context()
      .addCookies([{ name: "autoforge-color-mode", value: theme, url: page.url() }]);
    await page.goto("/");
    await page.setViewportSize({ width: 1536, height: 960 });
    const search = page.getByRole("searchbox", { name: "全局搜索", exact: true });
    await search.fill("PaymentRegression");
    const popup = page.locator(".search-results");
    const resultTitle = popup.locator("strong").filter({ hasText: title });
    await expect(resultTitle).toBeVisible();
    for (const width of [1536, 1920]) {
      await page.setViewportSize({ width, height: 960 });
      await waitForUiTransitions(page);
      expect(
        await resultTitle.evaluate((element) => {
          const titleBounds = element.getBoundingClientRect();
          const containerBounds = element.parentElement!.getBoundingClientRect();
          return titleBounds.right <= containerBounds.right + 1;
        }),
      ).toBe(true);
      expect(
        await resultTitle.evaluate((element) =>
          Number.parseFloat(getComputedStyle(element).lineHeight),
        ),
      ).toBeLessThanOrEqual(24);
      await expectUiIntegrity(page);
      await captureUi(page, `search-long-result-${theme}`, width, false);
    }
    await page.keyboard.press("Escape");
    await expect(popup).not.toBeVisible();
    await page.setViewportSize({ width: 1024, height: 768 });
    await expect(search).toBeHidden();
    await expectUiIntegrity(page);
    await captureUi(page, `search-compact-desktop-${theme}`, 1024, false);
    await page.setViewportSize({ width: 1536, height: 960 });
    await search.fill("PaymentRegression navigation");
    await expect(popup).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(popup.locator(`a[href="${href}"]`)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`${href.replace("?", "\\?")}$`));
  }
});

test("runner update contains long identities and preserves host verification and error recovery", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  const profile = await insertRunnerInstallationProfileFixture(directory);
  const name = uniqueName(`节点_${"PaymentRegression_".repeat(5)}`);
  const registration = await page.request.post("/api/v1/runner-agents/register", {
    headers: { authorization: `Bearer ${freshRunnerBootstrapToken()}` },
    data: {
      schemaVersion: 1,
      name,
      labels: [],
      capabilities: ["executor:process"],
      maxConcurrency: 1,
      os: "linux",
      architecture: "amd64",
      agentVersion: "0.1.0",
      protocolVersion: 1,
      terminalEnabled: false,
    },
  });
  expect(registration.status()).toBe(201);
  const { runnerId } = (await registration.json()) as { runnerId: string };
  const database = new DatabaseSync(resolve(directory, "db", "autoforge.sqlite"));
  try {
    database.exec("PRAGMA busy_timeout=5000");
    database
      .prepare("UPDATE runner_installation_profiles SET runner_id=? WHERE id=?")
      .run(runnerId, profile.id);
  } finally {
    database.close();
  }
  await page.route("**/api/v1/runners/installations/probe", (route) =>
    route.fulfill({
      json: {
        hostKeySha256: profile.fingerprint,
        operatingSystemId: "ubuntu",
        detectedOperatingSystemId: "ubuntu",
        operatingSystemName: "Ubuntu 24.04 LTS",
        architecture: "amd64",
        initSystem: "systemd",
        privilegeMode: "sudo",
        cgroupV2Available: true,
        bashPath: "/usr/bin/bash",
        forcedInstallationMode: false,
      },
    }),
  );
  await page.route(`**/api/v1/runners/${runnerId}/update`, (route) =>
    route.fulfill({
      status: 503,
      json: {
        error: { message: "连接暂时不可用，请重试。" },
      },
    }),
  );
  try {
    for (const theme of ["light", "dark"]) {
      await page
        .context()
        .addCookies([{ name: "autoforge-color-mode", value: theme, url: page.url() }]);
      await page.goto(`/runners?query=${encodeURIComponent(name)}`);
      await page.getByRole("button", { name: "更新", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: `更新 ${name} 的 Agent` });
      for (const width of [1024, 1536]) {
        await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await waitForUiTransitions(page);
        const bounds = await dialog.boundingBox();
        const close = await dialog.getByRole("button", { name: /^关闭/ }).boundingBox();
        expect(close!.x + close!.width).toBeLessThanOrEqual(bounds!.x + bounds!.width);
        expect(
          await dialog
            .locator(".runner-update-body")
            .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
        ).toBe(true);
        await expectUiIntegrity(page);
        await captureUi(page, `runner-update-${theme}`, width, false);
      }
      await dialog.getByLabel("SSH / sudo 密码").fill("Fixture!Password123");
      await dialog.getByRole("button", { name: "探测并核验主机" }).click();
      await expect(dialog.getByText(profile.fingerprint, { exact: true })).toBeVisible();
      const update = dialog.getByRole("button", { name: /^更新到 / });
      await expect(update).toBeDisabled();
      await dialog.getByLabel("我已通过可信渠道核对并确认上述 SSH 主机指纹").check();
      await update.click();
      await expect(dialog.getByText("连接暂时不可用，请重试。", { exact: true })).toBeVisible();
      await expect(update).toBeEnabled();
      for (const width of [1024, 1536]) {
        await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await dialog
          .getByText("连接暂时不可用，请重试。", { exact: true })
          .scrollIntoViewIfNeeded();
        await captureUi(page, `runner-update-error-${theme}`, width, false);
      }
      await dialog.getByRole("button", { name: /^关闭/ }).click();
      await expect(dialog).toHaveCount(0);
      await page.getByRole("button", { name: "批量更新", exact: true }).click();
      const batch = page.getByRole("dialog", { name: "批量更新执行机 Agent", exact: true });
      for (const checkbox of await batch.getByRole("checkbox").all()) {
        if (await checkbox.isChecked()) await checkbox.uncheck();
      }
      const target = batch
        .locator(".batch-runner-update-row")
        .filter({ hasText: name })
        .getByRole("checkbox");
      await target.check();
      for (const width of [1024, 1536]) {
        await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await waitForUiTransitions(page);
        expect(
          await batch
            .locator(".batch-runner-update-list")
            .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
        ).toBe(true);
        await expect(
          batch.locator(".action-dialog-footer").getByRole("button", { name: "更新 1 台" }),
        ).toBeVisible();
        await expectUiIntegrity(page);
        await captureUi(page, `batch-runner-update-${theme}`, width, false);
      }
      await target.uncheck();
      await expect(batch.getByRole("button", { name: "更新 0 台" })).toBeDisabled();
      await target.check();
      await page.route("**/api/v1/runners/updates", (route) => {
        expect(route.request().postDataJSON()).toEqual({ runnerIds: [runnerId] });
        return route.fulfill({
          status: 503,
          json: { error: { message: "批量更新暂时不可用，请重试。" } },
        });
      });
      await batch.getByRole("button", { name: "更新 1 台" }).click();
      await expect(batch.getByRole("alert")).toContainText("批量更新暂时不可用，请重试。");
      await expect(batch.getByRole("button", { name: "更新 1 台" })).toBeEnabled();
      await batch.getByRole("button", { name: /^关闭/ }).click();
    }
  } finally {
    await profile.dispose();
  }
});

test("batch runner panel separates round attempts from resource snapshots and contains long names", async ({
  page,
  browser,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("runner-panel");
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
    {
      method: "POST",
      body: { name: suffix },
    },
  );
  expect(version.status).toBe(201);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  const fixture = insertBatchRunnerFixture(directory, version.body.id, suffix);
  let telemetryRequests = 0;
  page.on("request", (request) => {
    if (/\/api\/v1\/runners\/[^/]+\/telemetry$/.test(request.url())) telemetryRequests += 1;
  });
  await page.goto(`/run-batches/${fixture.batchId}`);
  await selectExecutionRound(page, "初始轮次");
  const toolbar = page.locator(".round-tab-toolbar");
  await toolbar.getByText("执行机", { exact: true }).click();
  const panel = page.getByRole("region", { name: "本轮执行机状态" });
  await expect(panel).toBeVisible();
  await expect(panel.locator(".runner-card")).toHaveCount(8);
  await expect(panel.getByLabel("本轮尝试总数")).toHaveText("8");
  await expect(panel.getByLabel("本轮失败总数")).toHaveText("2");
  await expect(panel.getByLabel("本轮超时总数")).toHaveText("1");
  await expect(panel.getByLabel("本轮其他状态总数")).toHaveText("2");
  await expect(panel).toContainText("尚无资源快照");
  const node = panel.locator(".runner-card").filter({ hasText: fixture.longName });
  await expect(node.getByRole("progressbar", { name: "CPU 使用率" })).toHaveAttribute(
    "aria-valuenow",
    "12",
  );
  await expect(
    node.getByRole("button", { name: `查看 ${fixture.longName} 的资源监控`, exact: true }),
  ).toBeVisible();
  for (const appearance of ["light", "dark"]) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: appearance, url: "http://127.0.0.1:3100" },
      ]);
    await page.reload();
    await openExecutionCaseDetails(page);
    await toolbar.getByText("执行机", { exact: true }).click();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await waitForUiTransitions(page);
      await panel.scrollIntoViewIfNeeded();
      await expectUiIntegrity(page);
      expect(
        await panel
          .locator(".runner-card")
          .evaluateAll((cards) => cards.every((card) => card.scrollWidth <= card.clientWidth + 1)),
      ).toBe(true);
      await captureUi(page, `batch-runner-panel-${appearance}`, width);
      const screenshots = process.env.AUTOFORGE_UI_SCREENSHOT_DIR;
      if (screenshots) {
        await panel.evaluate((element) => element.scrollIntoView({ block: "start" }));
        await page.evaluate(() => window.scrollBy(0, -100));
        await page.screenshot({
          path: resolve(screenshots, `${width}-batch-runner-viewport-${appearance}.png`),
        });
      }
      await panel.getByRole("button", { name: "超时记录 (1)", exact: true }).click();
      const timeouts = page.getByRole("dialog", { name: "执行机超时记录", exact: true });
      await expect(timeouts).toContainText("EXECUTION_TIMEOUT");
      await expect(timeouts).toContainText("执行超过平台设定的时间限制");
      await expect(timeouts).toContainText("共 1 次超时");
      await expectUiIntegrity(page);
      await captureUi(page, `runner-timeouts-${appearance}`, width);
      await timeouts.getByRole("button", { name: /^关闭/ }).click();
      const tabPosition = (await toolbar.boundingBox())!;
      await toolbar.getByText("用例", { exact: true }).click();
      const caseTabPosition = (await toolbar.boundingBox())!;
      expect(Math.abs(caseTabPosition.x - tabPosition.x)).toBeLessThanOrEqual(1);
      await toolbar.getByText("执行机", { exact: true }).click();
    }
  }
  const timeoutQuery = new URLSearchParams({
    cached: "1",
    scope: "attempts",
    status: "timed_out",
    runnerId: `node-1-${suffix}`,
    executionRound: "1",
    pageSize: "1",
  });
  const casesUrl = `/api/v1/run-batches/${fixture.batchId}/cases`;
  expect(await (await page.request.get(`${casesUrl}?${timeoutQuery}`)).json()).toMatchObject({
    total: 1,
    items: [{ attempt: { resultCode: "EXECUTION_TIMEOUT" } }],
  });
  for (const filter of [{ runnerId: `node-0-${suffix}` }, { executionRound: "2" }]) {
    const emptyQuery = new URLSearchParams(timeoutQuery);
    for (const [name, value] of Object.entries(filter)) emptyQuery.set(name, value);
    expect(await (await page.request.get(`${casesUrl}?${emptyQuery}`)).json()).toMatchObject({
      total: 0,
      items: [],
    });
  }
  const share = await browserJson<{ shareUrl: string }>(
    page,
    `/api/v1/run-batches/${fixture.batchId}/share`,
    { method: "POST" },
  );
  expect(share.status).toBe(200);
  const anonymous = await browser.newContext();
  try {
    expect(
      (await anonymous.request.get(`http://127.0.0.1:3100${casesUrl}?${timeoutQuery}`)).status(),
    ).toBe(401);
    const sharedQuery = new URLSearchParams(timeoutQuery);
    sharedQuery.set("public", "1");
    const shared = await anonymous.request.get(`http://127.0.0.1:3100${casesUrl}?${sharedQuery}`);
    expect(shared.status()).toBe(200);
    expect(await shared.json()).toMatchObject({ total: 1 });
  } finally {
    await anonymous.close();
  }
  await panel.getByRole("button", { name: "超时记录 (1)", exact: true }).click();
  const timeoutDialog = page.getByRole("dialog", { name: "执行机超时记录", exact: true });
  const diagnosticRead = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname.endsWith("/logs") && url.searchParams.get("stream") === "agent";
  });
  const diagnosticButton = timeoutDialog.getByRole("button", { name: "查看超时诊断", exact: true });
  await diagnosticButton.click();
  expect((await diagnosticRead).status()).toBe(200);
  const diagnosticLog = page.getByRole("dialog", { name: /执行日志.*Agent 诊断/ });
  await expect(diagnosticLog).toBeVisible();
  await diagnosticLog.getByRole("button", { name: "关闭日志终端", exact: true }).click();
  await expect(timeoutDialog).toBeVisible();
  await expect(diagnosticButton).toBeFocused();
  await timeoutDialog.getByRole("button", { name: "查看用例日志", exact: true }).click();
  await expect(timeoutDialog).not.toBeVisible();
  await expect(page.getByRole("button", { name: "关闭日志终端", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "关闭日志终端", exact: true }).click();
  expect(telemetryRequests).toBe(0);
  await node
    .getByRole("button", { name: `查看 ${fixture.longName} 的资源监控`, exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: `${fixture.longName} · 资源监控`, exact: true });
  await expect(dialog).toContainText("暂无资源历史");
  await expectUiIntegrity(page);
  expect(telemetryRequests).toBeGreaterThan(0);
  await dialog.getByRole("button", { name: /^关闭/ }).click();
  await node.getByRole("button", { name: "调度日志", exact: true }).click();
  await expect(page.getByRole("dialog", { name: /调度日志/ })).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await waitForUiTransitions(page);
    await expect(page.getByRole("button", { name: "关闭日志终端", exact: true })).toBeInViewport({
      ratio: 1,
    });
    const titlebar = page.locator(".log-viewer-titlebar");
    expect(
      await titlebar.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    ).toBe(true);
    await captureUi(page, "long-runner-scheduling-log", width, false);
  }
  await page.getByRole("button", { name: "关闭日志终端", exact: true }).click();
  const overviewUrl = `/api/v1/run-batches/${fixture.batchId}/overview`;
  const overview = await (await page.request.get(overviewUrl)).json();
  await page.route(
    `**${overviewUrl}`,
    (route) =>
      route.fulfill({
        json: {
          ...overview,
          updatedAt: new Date().toISOString(),
          runnerRoundSummaries: [],
        },
      }),
    { times: 1 },
  );
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(panel).toContainText("本轮还没有执行机参与执行");
  await expect(panel.locator(".runner-card")).toHaveCount(0);
});

test("execution details show the recorded initiator without stretching the header or sharing account metadata", async ({
  page,
  browser,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("execution-initiator");
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
    {
      method: "POST",
      body: { name: suffix },
    },
  );
  expect(version.status).toBe(201);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  const scenarios = [
    { name: "local", username: "recorded-launcher", source: "local" },
    {
      name: "ldap",
      username: `ldap.${"execution.regression.operator.".repeat(4)}`,
      source: "ldap",
    },
    { name: "historical", username: undefined, source: undefined },
  ].map((scenario) => ({
    ...scenario,
    fixture: insertFailureAnalysisFixture(directory, version.body.id, `${suffix}-${scenario.name}`),
  }));
  const database = new DatabaseSync(resolve(directory, "db", "autoforge.sqlite"));
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    for (const scenario of scenarios) {
      database
        .prepare(
          "UPDATE run_batches SET scheduled_for = created_at, requested_by_username = ?, requested_by_source = ?, suite_name = ? WHERE id = ?",
        )
        .run(
          scenario.username ?? null,
          scenario.source ?? null,
          scenario.name === "ldap"
            ? `支付回归_${"PaymentRegression".repeat(8)}`
            : scenario.fixture.suiteName,
          scenario.fixture.batchId,
        );
      database
        .prepare(
          "UPDATE run_attempts SET started_at = created_at WHERE execution_run_id IN (SELECT id FROM execution_runs WHERE batch_id = ?)",
        )
        .run(scenario.fixture.batchId);
    }
  } finally {
    database.close();
  }
  for (const appearance of ["light", "dark"]) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: appearance, url: "http://127.0.0.1:3100" },
      ]);
    for (const scenario of scenarios) {
      await page.goto(`/run-batches/${scenario.fixture.batchId}`);
      const initiator = page.locator(".execution-batch-initiator");
      const username = initiator.locator(".execution-batch-initiator-username");
      await expect(initiator).toContainText("拉起人：");
      await expect(username).toHaveText(scenario.username ?? "未记录");
      await expect(initiator).not.toContainText("e2e-admin");
      for (const viewport of [
        { width: 1024, height: 768 },
        { width: 1536, height: 960 },
      ]) {
        await page.setViewportSize(viewport);
        await page.evaluate(() => window.scrollTo(0, 0));
        await waitForUiTransitions(page);
        await expectUiIntegrity(page);
        await page.screenshot({
          path: test
            .info()
            .outputPath(`initiator-${scenario.name}-${appearance}-${viewport.width}.png`),
        });
        if (scenario.name === "ldap") {
          expect(
            await username.evaluate((element) => element.scrollWidth > element.clientWidth),
          ).toBe(true);
          await username.focus();
          await expect(page.getByRole("tooltip")).toHaveText(scenario.username!);
          await username.evaluate((element) => (element as HTMLElement).blur());
          await expect(page.getByRole("tooltip")).not.toBeVisible();
        }
      }
      await selectExecutionRound(page, "初始轮次");
      await expect(page.locator(".execution-case-table tbody tr")).toHaveCount(5);
      await selectExecutionRound(page, "全部轮次");
      await expect(page.locator(".execution-case-table tbody tr")).toHaveCount(5);
      await closeExecutionCaseDetails(page);
      await expect(username).toHaveText(scenario.username ?? "未记录");
      await page.reload();
      await expect(username).toHaveText(scenario.username ?? "未记录");
    }
  }
  const recorded = scenarios[0]!;
  const share = await browserJson<{ shareUrl: string }>(
    page,
    `/api/v1/run-batches/${recorded.fixture.batchId}/share`,
    { method: "POST" },
  );
  expect(share.status).toBe(200);
  const anonymous = await browser.newContext();
  try {
    const sharedPage = await anonymous.newPage();
    await sharedPage.goto(share.body.shareUrl);
    await expect(
      sharedPage.getByRole("main").getByText("永久匿名只读执行详情", { exact: true }),
    ).toBeVisible();
    await expect(sharedPage.locator(".execution-batch-initiator")).toHaveCount(0);
    expect(await sharedPage.content()).not.toContain(recorded.username);
  } finally {
    await anonymous.close();
  }
});

test("anonymous execution details keep tables and actions within the page", async ({
  page,
  browser,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("shared-layout");
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
    {
      method: "POST",
      body: { name: suffix },
    },
  );
  expect(version.status).toBe(201);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  const fixture = insertFailureAnalysisFixture(directory, version.body.id, suffix, {
    caseNameSuffix: "支付订单_跨版本回归_".repeat(8),
    classNamePrefix: "com.autoforge.regression.payment.integration",
  });
  const database = new DatabaseSync(resolve(directory, "db", "autoforge.sqlite"));
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    // Historical participants may no longer appear in the active Runner list.
    database
      .prepare("UPDATE runners SET purged_at = ? WHERE id = ?")
      .run(new Date().toISOString(), `analysis-runner-${suffix}`);
    database
      .prepare("UPDATE run_batches SET scheduled_for = created_at, suite_name = ? WHERE id = ?")
      .run(`支付回归_${"PaymentRegression".repeat(10)}`, fixture.batchId);
    database
      .prepare(
        `UPDATE run_attempts SET started_at = created_at, duration_ms = 1500, testng_result_json = ?
      WHERE id = ?`,
      )
      .run(
        JSON.stringify({
          total: 1,
          passed: 0,
          failed: 1,
          skipped: 0,
          configurationFailures: 0,
          detailsTruncated: true,
          suites: [],
        }),
        `attempt-run-failed-0-${suffix}`,
      );
  } finally {
    database.close();
  }
  const share = await browserJson<{ shareUrl: string }>(
    page,
    `/api/v1/run-batches/${fixture.batchId}/share`,
    {
      method: "POST",
    },
  );
  expect(share.status).toBe(200);
  const context = await browser.newContext();
  try {
    const anonymousPage = await context.newPage();
    await anonymousPage.goto(share.body.shareUrl);
    await expect(
      anonymousPage.getByRole("main").getByText("永久匿名只读执行详情", { exact: true }),
    ).toBeVisible();
    await openExecutionCaseDetails(anonymousPage);
    await expect(anonymousPage.locator(".execution-case-table tbody tr")).toHaveCount(5);
    await expect(anonymousPage.locator(".execution-case-table")).toContainText(
      `分析 Runner ${suffix}`,
    );
    const renamedRunner = `支付回归执行节点-${suffix}`;
    const renameDatabase = new DatabaseSync(resolve(directory, "db", "autoforge.sqlite"));
    try {
      renameDatabase.exec("PRAGMA busy_timeout = 5000");
      renameDatabase
        .prepare("UPDATE runners SET name = ? WHERE id = ?")
        .run(renamedRunner, `analysis-runner-${suffix}`);
    } finally {
      renameDatabase.close();
    }
    await anonymousPage.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(anonymousPage.locator(".execution-case-table")).toContainText(renamedRunner);
    const overviewResponse = await anonymousPage.request.get(
      `/api/v1/run-batches/${fixture.batchId}/overview?public=1`,
    );
    expect(overviewResponse.status()).toBe(200);
    expect((await overviewResponse.json()).runnerNames).toEqual([
      { id: `analysis-runner-${suffix}`, name: renamedRunner },
    ]);
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 960 },
    ]) {
      await anonymousPage.setViewportSize(viewport);
      await waitForUiTransitions(anonymousPage);
      await captureUi(anonymousPage, "shared-execution-details", viewport.width);
      const columnWidths = await anonymousPage
        .locator(".execution-case-table tbody tr")
        .first()
        .locator("td")
        .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
      expect(
        columnWidths[0],
        "case content must have more space than read-only actions",
      ).toBeGreaterThan(columnWidths.at(-1)!);
      await expectUiIntegrity(anonymousPage);
      const actions = anonymousPage.locator(".round-row-actions").first();
      await expect(actions.getByRole("button", { name: "详情", exact: true })).toBeVisible();
      expect(
        await actions.evaluate((element) => element.scrollWidth - element.clientWidth),
      ).toBeLessThanOrEqual(1);
      await actions.getByRole("button", { name: "详情", exact: true }).click();
      await expect(anonymousPage.locator(".testng-results")).toBeVisible();
      await expectUiIntegrity(anonymousPage);
      await captureUi(anonymousPage, "shared-execution-expanded", viewport.width);
      await anonymousPage
        .getByRole("dialog", { name: "结构化执行详情", exact: true })
        .press("Escape");
      await selectExecutionRound(anonymousPage, "全部轮次");
      await expect(
        anonymousPage
          .locator(".execution-case-table")
          .getByRole("columnheader", { name: "轮次", exact: true }),
      ).toBeVisible();
      await expectUiIntegrity(anonymousPage);
      await captureUi(anonymousPage, "shared-execution-all-rounds", viewport.width);
      await selectExecutionRound(anonymousPage, "初始轮次");
    }
    await closeExecutionCaseDetails(anonymousPage);
    await anonymousPage.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    await openExecutionCaseDetails(anonymousPage);
    await waitForUiTransitions(anonymousPage);
    await expectUiIntegrity(anonymousPage);
    await captureUi(anonymousPage, "shared-execution-dark", 1536);
    await anonymousPage.locator(".round-tab-toolbar").getByText("执行机", { exact: true }).click();
    const runnerCard = anonymousPage.locator(".runner-card");
    await expect(runnerCard).toHaveCount(1);
    await expect(runnerCard.getByRole("button")).toHaveText("调度日志");
    await runnerCard.getByRole("button", { name: "调度日志", exact: true }).click();
    const scheduling = anonymousPage.getByRole("dialog", { name: /调度日志$/u });
    await expect(scheduling.getByRole("textbox", { name: "搜索调度日志" })).toBeVisible();
    await scheduling.getByRole("button", { name: "关闭日志终端", exact: true }).click();
    await expectUiIntegrity(anonymousPage);
    await anonymousPage.locator(".round-tab-toolbar").getByText("用例", { exact: true }).click();
    for (const executionPath of [share.body.shareUrl, legacyExecutionPath(fixture.batchId)]) {
      await anonymousPage.goto(executionPath);
      await openExecutionCaseDetails(anonymousPage);
      const publicLog = anonymousPage
        .getByRole("link", { name: "查看公开日志", exact: true })
        .first();
      await expect(publicLog).toHaveAttribute("target", "_blank");
      await expect(publicLog).toHaveAttribute("rel", "noopener noreferrer");
      const executionUrl = anonymousPage.url();
      const logHref = await publicLog.getAttribute("href");
      if (executionPath !== share.body.shareUrl) await publicLog.focus();
      const [logPage] = await Promise.all([
        anonymousPage.waitForEvent("popup"),
        executionPath === share.body.shareUrl ? publicLog.click() : publicLog.press("Enter"),
      ]);
      try {
        await expect(logPage).toHaveURL(new URL(logHref!, executionUrl).toString());
        await expect(logPage.locator(".share-log-output:visible")).toBeVisible();
        await expect(logPage.locator(".app-shell, .app-sidebar, .topbar")).toHaveCount(0);
        expect(await logPage.evaluate(() => window.opener === null)).toBe(true);
        await expect(anonymousPage).toHaveURL(executionUrl);
        await expect(anonymousPage.locator(".execution-case-table tbody tr")).toHaveCount(5);
      } finally {
        await logPage.close();
      }
    }
    await page.bringToFront();
    await page.goto(share.body.shareUrl);
    await expect(page).toHaveURL(share.body.shareUrl);
    await expect(
      page.getByRole("main").getByText("永久匿名只读执行详情", { exact: true }),
    ).toBeVisible();
    await expect(page.locator(".app-shell")).toHaveCount(0);
    await page.goto(`/run-batches/${fixture.batchId}`);
    await expect(page.getByRole("heading", { name: /^支付回归_/ })).toBeVisible();
    await expectUiIntegrity(page);
  } finally {
    await context.close();
  }
});

test("anonymous execution columns stay stable and show full failure stacks in dialogs", async ({
  page,
  browser,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("shared-columns");
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
    {
      method: "POST",
      body: { name: suffix },
    },
  );
  expect(version.status).toBe(201);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  const stack = [
    "java.lang.AssertionError: 支付金额校验失败，expected balance <100.00> but actual <99.00>, transaction reference: payment-regression-wallet-transfer-20260924",
    "    at com.autoforge.wallet.regression.TransferValidationTest.assertTransactionBalance(TransferValidationTest.java:128)",
    "    at com.autoforge.wallet.regression.TransferValidationTest.verifyCrossAccountPayment(TransferValidationTest.java:96)",
    "Caused by: java.lang.IllegalStateException: Account settlement has not completed; expected SETTLED but received PENDING",
  ].join("\n");
  const shares: string[] = [];
  const batches: string[] = [];
  const scenarios = [
    { summary: "断言失败", screenshot: "shared-short-status", singleFailure: false },
    { summary: stack, screenshot: "shared-failure-stack", singleFailure: false },
    { summary: stack, screenshot: "shared-single-failure-stack", singleFailure: true },
  ];
  for (const [index, scenario] of scenarios.entries()) {
    const fixture = insertFailureAnalysisFixture(directory, version.body.id, `${suffix}-${index}`, {
      caseNameSuffix: "支付金额校验",
      classNamePrefix: "com.autoforge.wallet.regression",
    });
    const database = new DatabaseSync(resolve(directory, "db", "autoforge.sqlite"));
    try {
      database.exec("PRAGMA busy_timeout = 5000");
      database
        .prepare("UPDATE run_batches SET scheduled_for = created_at WHERE id = ?")
        .run(fixture.batchId);
      database
        .prepare(
          `UPDATE run_attempts SET result_summary = ? WHERE outcome = 'failed' AND execution_run_id IN (SELECT id FROM execution_runs WHERE batch_id = ?)`,
        )
        .run(scenario.summary, fixture.batchId);
      if (scenario.singleFailure) {
        const failedRunId = `run-failed-0-${suffix}-${index}`;
        database
          .prepare(
            `UPDATE run_attempts SET status = 'succeeded', outcome = 'succeeded', result_summary = ?
             WHERE execution_run_id IN (SELECT id FROM execution_runs WHERE batch_id = ? AND id <> ?)`,
          )
          .run("未在成功行显示的执行摘要".repeat(40), fixture.batchId, failedRunId);
        database
          .prepare(
            `UPDATE execution_runs SET status = 'succeeded', terminal_outcome = 'succeeded'
             WHERE batch_id = ? AND id <> ?`,
          )
          .run(fixture.batchId, failedRunId);
      }
    } finally {
      database.close();
    }
    const share = await browserJson<{ shareUrl: string }>(
      page,
      `/api/v1/run-batches/${fixture.batchId}/share`,
      { method: "POST" },
    );
    expect(share.status).toBe(200);
    shares.push(share.body.shareUrl);
    batches.push(fixture.batchId);
  }
  const context = await browser.newContext();
  try {
    const anonymousPage = await context.newPage();
    for (const viewport of [
      { width: 1536, height: 960 },
      { width: 1024, height: 768 },
      { width: 1920, height: 1080 },
    ]) {
      await anonymousPage.setViewportSize(viewport);
      const widths: number[][] = [];
      const consoleScenarioWidths: number[][] = [];
      for (const [index, url] of shares.entries()) {
        await anonymousPage.goto(url);
        await openExecutionCaseDetails(anonymousPage);
        const rows = anonymousPage.locator(".execution-case-table tbody tr");
        await expect(rows).toHaveCount(5);
        await expect(rows.first().locator(".execution-case-status-preview small")).toHaveText(
          scenarios[index]!.summary,
        );
        await rows
          .first()
          .getByRole("button", { name: /^查看执行结果：/ })
          .click();
        const content = anonymousPage.getByRole("dialog", { name: "用例执行信息", exact: true });
        await expect(content).toContainText(scenarios[index]!.summary);
        await content.press("Escape");
        await expect(content).toHaveCount(0);
        await waitForUiTransitions(anonymousPage);
        await captureUi(anonymousPage, scenarios[index]!.screenshot, viewport.width);
        await expectUiIntegrity(anonymousPage);
        widths.push(
          await rows
            .first()
            .locator("td")
            .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width)),
        );
        await page.setViewportSize(viewport);
        await page.goto(`/run-batches/${batches[index]}`);
        await openExecutionCaseDetails(page);
        const consoleRows = page.locator(".execution-case-table tbody tr");
        await expect(consoleRows).toHaveCount(5);
        const consoleWidths = await consoleRows
          .first()
          .locator("td")
          .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
        consoleScenarioWidths.push(consoleWidths);
        expect(consoleWidths).toEqual(consoleScenarioWidths[0]);
        const rowHeights = await consoleRows.evaluateAll((elements) =>
          elements.map((element) => element.getBoundingClientRect().height),
        );
        expect(Math.max(...rowHeights) - Math.min(...rowHeights)).toBeLessThan(2);
        const consoleBody = page
          .getByRole("dialog", { name: "用例执行明细", exact: true })
          .locator(".round-cases");
        if (viewport.width === 1536) {
          const bodyBounds = (await consoleBody.boundingBox())!;
          const tableBounds = (await consoleBody.locator(".execution-case-table").boundingBox())!;
          expect(
            tableBounds.width,
            "charts must not squeeze the table on a standard desktop",
          ).toBeGreaterThan(bodyBounds.width - 2);
        }
        if (index === 0) {
          for (const measured of [widths[0]!, consoleWidths]) {
            expect(
              measured[1],
              "short results must not absorb all remaining table space",
            ).toBeLessThan(measured.reduce((total, width) => total + width, 0) * 0.4);
          }
        }
        await expectUiIntegrity(page);
        await captureUi(
          page,
          scenarios[index]!.screenshot.replace("shared-", "console-"),
          viewport.width,
        );
        if (index === 0) {
          for (const detailsPage of [anonymousPage, page]) {
            await selectExecutionRound(detailsPage, "全部轮次");
            await expect(detailsPage.locator(".execution-case-table tbody tr")).toHaveCount(5);
            await expect(
              detailsPage
                .locator(".execution-case-table")
                .getByRole("columnheader", { name: "轮次", exact: true }),
            ).toBeVisible();
            const allRoundWidths = await detailsPage
              .locator(".execution-case-table tbody tr")
              .first()
              .locator("td")
              .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
            expect(
              allRoundWidths[2],
              "adding a round column keeps short results compact",
            ).toBeLessThan(allRoundWidths.reduce((total, width) => total + width, 0) * 0.4);
            await expectUiIntegrity(detailsPage);
            await selectExecutionRound(detailsPage, "初始轮次");
          }
        }
      }
      expect(widths[1], "long failure stacks keep the same column layout").toEqual(widths[0]);
      expect(widths[2], "a single failure keeps the same column layout").toEqual(widths[0]);
      await anonymousPage.getByLabel("按名称搜索用例", { exact: true }).fill("通过用例");
      const filteredRows = anonymousPage.locator(".execution-case-table tbody tr");
      await expect(filteredRows).toHaveCount(1);
      const passedWidths = await filteredRows
        .first()
        .locator("td")
        .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
      expect(passedWidths, "filtering by result preserves column widths").toEqual(widths[2]);
      await expectUiIntegrity(anonymousPage);
      await captureUi(anonymousPage, "shared-passed-filter", viewport.width);
      await page.getByLabel("按名称搜索用例", { exact: true }).fill("通过用例");
      const consolePassedRows = page.locator(".execution-case-table tbody tr");
      await expect(consolePassedRows).toHaveCount(1);
      const consolePassedWidths = await consolePassedRows
        .first()
        .locator("td")
        .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
      expect(
        consolePassedWidths[1],
        "hidden successful summaries must not widen the result column",
      ).toBeLessThan(consolePassedWidths.reduce((total, width) => total + width, 0) * 0.4);
      await expectUiIntegrity(page);
      await captureUi(page, "console-passed-filter", viewport.width);
      await anonymousPage.getByLabel("按名称搜索用例", { exact: true }).fill("");
      await expect(filteredRows).toHaveCount(5);
      await selectExecutionRound(anonymousPage, "全部轮次");
      await expect(
        anonymousPage
          .locator(".execution-case-table")
          .getByRole("columnheader", { name: "轮次", exact: true }),
      ).toBeVisible();
      await captureUi(anonymousPage, "shared-failure-stack-all-rounds", viewport.width);
      await expectUiIntegrity(anonymousPage);
    }
    await anonymousPage.setViewportSize({ width: 1536, height: 960 });
    await closeExecutionCaseDetails(anonymousPage);
    await anonymousPage.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    await openExecutionCaseDetails(anonymousPage);
    await waitForUiTransitions(anonymousPage);
    await captureUi(anonymousPage, "shared-failure-stack-dark", 1536);
    await expectUiIntegrity(anonymousPage);
  } finally {
    await context.close();
  }
});

test("execution exports preserve DDT CaseName and SRID while leaving mixed standard cases blank", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("ddt-export-fields");
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
    { method: "POST", body: { name: suffix } },
  );
  expect(version.status).toBe(201);
  const stage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions/${version.body.id}/stages`,
    { method: "POST", body: { name: "导出验收" } },
  );
  expect(stage.status).toBe(201);
  await selectProjectContext(page, DEFAULT_PROJECT_ID, version.body.id, stage.body.id);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  const fixture = insertFailureAnalysisFixture(directory, version.body.id, suffix);
  const database = new DatabaseSync(resolve(directory, "db", "autoforge.sqlite"));
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    const now = new Date().toISOString();
    for (const [index, cells] of [
      [0, { CaseName: "  钱包中文名称\n保留原文  ", SRID: "000123" }],
      [1, { srNum: "Wallet" }],
    ] as const) {
      const runId = `run-failed-${index}-${suffix}`;
      database.prepare("UPDATE execution_runs SET case_type='ddt' WHERE id=?").run(runId);
      database
        .prepare(
          `INSERT INTO ddt_cases(id,project_id,project_version_id,test_stage_id,case_id,case_id_normalized,sr_num,sr_num_normalized,case_kind,data_json,created_at,updated_at) VALUES (?,?,?,?,?,?,'Wallet','wallet','standard',?,?,?)`,
        )
        .run(
          `case-${runId}`,
          DEFAULT_PROJECT_ID,
          version.body.id,
          stage.body.id,
          runId,
          runId.toLowerCase(),
          JSON.stringify(cells),
          now,
          now,
        );
    }
  } finally {
    database.close();
  }
  await page.goto(`/run-batches/${fixture.batchId}?round=summary`);
  await openExecutionCaseDetails(page);
  const dialog = page.getByRole("dialog", { name: "导出执行结果", exact: true });
  for (const template of ["results", "failure-analysis"] as const) {
    await page.getByRole("button", { name: "导出结果", exact: true }).click();
    await expect(dialog).toBeVisible();
    if (template === "failure-analysis")
      await dialog.getByRole("radio", { name: /^失败用例分析清单/u }).check();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await waitForUiTransitions(page);
      await expectUiIntegrity(page);
      await page.screenshot({
        path: test.info().outputPath(`ddt-export-${template}-${width}.png`),
      });
    }
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      dialog
        .getByRole("button", {
          name: template === "results" ? "导出 Excel" : "导出分析清单",
          exact: true,
        })
        .click(),
    ]);
    const path = test.info().outputPath(`mixed-${template}.xlsx`);
    await download.saveAs(path);
    const workbook = await readExportedWorkbook(await readFile(path));
    const sheet = workbook.worksheets[0]!;
    const headers = sheet.getRow(1).values as string[];
    expect(headers.slice(1, 5)).toEqual([
      template === "results" ? "用例路径" : "用例编号",
      template === "results" ? "名称" : "用例名称",
      "CaseName",
      "SRID",
    ]);
    for (const [names, color] of [
      [[template === "results" ? "用例路径" : "用例编号"], "FFE8EFF8"],
      [["CaseName", "SRID"], "FFE4F0EE"],
      [[template === "results" ? "错误描述" : "失败堆栈"], "FFF7EADC"],
      [
        [template === "results" ? "执行开始时间" : "分析结果"],
        template === "results" ? "FFEEE9F5" : "FFEBF0E2",
      ],
      [[template === "results" ? "日志链接" : "用例日志链接"], "FFE5EFF3"],
    ] as const)
      for (const name of names)
        expect(sheet.getCell(1, headers.indexOf(name)).fill).toMatchObject({
          fgColor: { argb: color },
        });
    expect(sheet.rowCount).toBe(5);
    const valuesByName = new Map<string, [unknown, unknown]>();
    sheet.eachRow((row, index) => {
      if (index > 1)
        valuesByName.set(row.getCell(2).text, [
          row.getCell(3).value ?? "",
          row.getCell(4).value ?? "",
        ]);
    });
    expect(valuesByName.get(fixture.failedNames[0])).toEqual([
      "  钱包中文名称\n保留原文  ",
      "000123",
    ]);
    expect(valuesByName.get(fixture.failedNames[1])).toEqual(["", ""]);
    expect(valuesByName.get(fixture.failedNames[2])).toEqual(["", ""]);
    expect(valuesByName.get(fixture.failedNames[3])).toEqual(["", ""]);
    expect(sheet.getCell(2, sheet.columnCount).hyperlink).toContain("/CaseLog?");
    if (template === "failure-analysis")
      expect(sheet.getCell(2, headers.indexOf("分析结果")).dataValidation.type).toBe("list");
    await expect(dialog).not.toBeVisible();
  }
});

test("execution export dialog keeps choices readable and downloads the selected results", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("export-layout");
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
    {
      method: "POST",
      body: { name: suffix },
    },
  );
  expect(version.status).toBe(201);
  await selectProjectContext(page, DEFAULT_PROJECT_ID, version.body.id);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  const fixture = insertFailureAnalysisFixture(directory, version.body.id, suffix);
  const analysisScope = {
    projectId: DEFAULT_PROJECT_ID,
    projectVersionId: version.body.id,
    batchId: fixture.batchId,
  };
  expect(
    (
      await browserJson(page, "/api/v1/failure-analysis/batches", {
        method: "POST",
        body: analysisScope,
      })
    ).status,
  ).toBe(201);
  const claimed = await browserJson<{ claimed: Array<{ id: string }> }>(
    page,
    "/api/v1/failure-analysis/claims",
    { method: "POST", body: { ...analysisScope, executionRunIds: [`run-failed-1-${suffix}`] } },
  );
  expect(claimed.status).toBe(201);
  const analysisId = claimed.body.claimed[0]!.id;
  expect(
    (
      await browserJson(page, `/api/v1/failure-analysis/claims/${analysisId}/start`, {
        method: "POST",
        body: { projectId: DEFAULT_PROJECT_ID, category: "case_fixed" },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await browserJson(page, "/api/v1/failure-analysis/claims/complete", {
        method: "POST",
        body: {
          projectId: DEFAULT_PROJECT_ID,
          analysisIds: [analysisId],
          category: "case_fixed",
          caseIssueConfirmed: true,
          issueDescription: "导出回归：断言数据过期",
          caseFixEvidence: "commit export-audit",
          remark: "保留已完成的分析信息",
        },
      })
    ).status,
  ).toBe(200);

  const exportDatabase = new DatabaseSync(resolve(directory, "db", "autoforge.sqlite"));
  try {
    exportDatabase.exec("PRAGMA busy_timeout = 5000");
    exportDatabase
      .prepare(
        `UPDATE run_attempts SET started_at = ?, finished_at = ?, duration_ms = ?
         WHERE execution_run_id IN (SELECT id FROM execution_runs WHERE batch_id = ?)`,
      )
      .run("2026-10-06T16:00:00.123Z", "2026-10-06T16:01:01.456Z", 61_333, fixture.batchId);
  } finally {
    exportDatabase.close();
  }
  await page.goto(`/run-batches/${fixture.batchId}?round=1`);
  await openExecutionCaseDetails(page);
  await page.getByRole("button", { name: "导出结果", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导出执行结果", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("radio", { name: /^当前轮次/ })).toBeChecked();
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 960 },
  ]) {
    await page.setViewportSize(viewport);
    await waitForUiTransitions(page);
    await page.screenshot({ path: test.info().outputPath(`export-results-${viewport.width}.png`) });
    await expectUiIntegrity(page);
    await expect(dialog.getByRole("button", { name: "导出 Excel", exact: true })).toBeInViewport({
      ratio: 1,
    });
    for (const choice of await dialog
      .locator('input[type="radio"], input[type="checkbox"]')
      .all()) {
      await expect(choice).toBeInViewport({ ratio: 1 });
    }
  }

  await dialog.getByRole("checkbox", { name: "失败", exact: true }).uncheck();
  await dialog.getByRole("checkbox", { name: "阻塞（异常结束）", exact: true }).uncheck();
  await expect(dialog.getByRole("button", { name: "导出 Excel", exact: true })).toBeDisabled();
  await expect(dialog.getByRole("status")).toContainText("请至少选择一种结果类型");
  await dialog.getByRole("checkbox", { name: "成功", exact: true }).check();
  await dialog.getByRole("checkbox", { name: "失败", exact: true }).check();
  await dialog.getByRole("checkbox", { name: "阻塞（异常结束）", exact: true }).check();

  const exportPath = `/api/v1/run-batches/${fixture.batchId}/export`;
  await page.route(
    `**${exportPath}?*`,
    (route) =>
      route.fulfill({
        status: 503,
        json: {
          error: {
            code: "PLATFORM_BUSY",
            message: "导出暂时繁忙，请稍后重试。",
            requestId: "export-layout",
          },
        },
      }),
    { times: 1 },
  );
  await dialog.getByRole("button", { name: "导出 Excel", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("导出暂时繁忙");
  await expect(dialog.getByRole("button", { name: "导出 Excel", exact: true })).toBeEnabled();
  await page.setViewportSize({ width: 1024, height: 560 });
  await waitForUiTransitions(page);
  await expect(dialog.getByRole("button", { name: "导出 Excel", exact: true })).toBeInViewport({
    ratio: 1,
  });
  await page.screenshot({ path: test.info().outputPath("export-error-short-desktop.png") });
  const [standardDownload, standardResponse] = await Promise.all([
    page.waitForEvent("download"),
    page.waitForResponse((response) => new URL(response.url()).pathname === exportPath),
    dialog.getByRole("button", { name: "导出 Excel", exact: true }).click(),
  ]);
  expect(standardResponse.status()).toBe(200);
  expect(standardDownload.suggestedFilename()).toContain(
    `${fixture.suiteName}_用例执行结果_第1轮_成功-失败-阻塞（异常结束）_批次991_`,
  );
  expect(standardDownload.suggestedFilename()).toMatch(/_\d{8}-\d{6}\.xlsx$/u);
  const standardQuery = new URL(standardResponse.url()).searchParams;
  expect(Object.fromEntries(standardQuery)).toMatchObject({
    template: "results",
    scope: "round",
    round: "1",
    outcomes: "succeeded,failed,blocked",
  });
  const standardWorkbookPath = test.info().outputPath("execution-results.xlsx");
  await standardDownload.saveAs(standardWorkbookPath);
  const standardArchive = unzipSync(await readFile(standardWorkbookPath));
  const standardStrings = await readExportedWorkbookText(await readFile(standardWorkbookPath));
  expect(standardStrings).toContain(fixture.passedName);
  expect(standardStrings).toContain(fixture.failedNames[0]);
  expect(standardStrings).toContain("2026-10-07 00:00:00.123");
  expect(standardStrings).toContain("2026-10-07 00:01:01.456");
  expect(standardStrings).not.toContain("2026-10-06T16:00:00.123Z");
  expect(new TextDecoder().decode(standardArchive["xl/styles.xml"])).not.toMatch(
    /\bindent="[1-9]\d*"/u,
  );
  const exportedWidths = [
    ...new TextDecoder()
      .decode(standardArchive["xl/worksheets/sheet1.xml"])
      .matchAll(/\bwidth="([\d.]+)"/gu),
  ].map((match) => Number(match[1]));
  expect(new Set(exportedWidths).size).toBeGreaterThan(3);
  expect(exportedWidths.at(-1)).toBeGreaterThanOrEqual(64);
  expect(exportedWidths.at(-1)).toBeLessThanOrEqual(120);
  await test.info().attach("execution-results", {
    path: standardWorkbookPath,
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  await expect(dialog).not.toBeVisible();

  await page.setViewportSize({ width: 1536, height: 960 });
  await selectExecutionRound(page, "全部轮次");
  await expect(page).toHaveURL(/round=all/);
  await expect(page.locator(".round-cases")).toBeVisible();
  await page.getByRole("button", { name: "导出结果", exact: true }).click();
  await expect(dialog.getByRole("radio", { name: /^全部轮次/ })).toBeChecked();
  await expect(dialog.getByRole("radio", { name: /^当前轮次/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await selectExecutionRound(page, "总结");
  await expect(page).toHaveURL(/round=summary/);
  await page.getByRole("button", { name: "导出结果", exact: true }).click();
  await expect(dialog.getByRole("radio", { name: /^最终结果/ })).toBeChecked();
  // Clicking the description must select the entire Ant Design radio card.
  await dialog
    .getByText("仅包含失败或异常结束的用例，附带可填写的分析字段", { exact: true })
    .click();
  await expect(dialog.getByRole("radio", { name: /^失败用例分析清单/ })).toBeChecked();
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await waitForUiTransitions(page);
    await expectUiIntegrity(page);
    await page.screenshot({ path: test.info().outputPath(`export-analysis-${width}.png`) });
  }
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await closeExecutionCaseDetails(page);
  await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
  await openExecutionCaseDetails(page);
  await page.getByRole("button", { name: "导出结果", exact: true }).click();
  await waitForUiTransitions(page);
  await page.screenshot({ path: test.info().outputPath("export-results-dark-1536.png") });
  await dialog.getByRole("radio", { name: /^失败用例分析清单/ }).check();
  const [analysisDownload, analysisResponse] = await Promise.all([
    page.waitForEvent("download"),
    page.waitForResponse((response) => new URL(response.url()).pathname === exportPath),
    dialog.getByRole("button", { name: "导出分析清单", exact: true }).click(),
  ]);
  expect(analysisResponse.status()).toBe(200);
  expect(analysisDownload.suggestedFilename()).toContain(
    `${fixture.suiteName}_失败用例分析清单_最终结果_批次991_`,
  );
  expect(new URL(analysisResponse.url()).searchParams.get("scope")).toBe("final");
  expect(new URL(analysisResponse.url()).searchParams.get("template")).toBe("failure-analysis");
  const analysisWorkbookPath = test.info().outputPath("failure-analysis.xlsx");
  await analysisDownload.saveAs(analysisWorkbookPath);
  const analysisArchive = unzipSync(await readFile(analysisWorkbookPath));
  const analysisStrings = await readExportedWorkbookText(await readFile(analysisWorkbookPath));
  expect(analysisStrings).toContain(fixture.failedNames[0]);
  expect(analysisStrings).not.toContain(fixture.passedName);
  for (const persisted of [
    "E2E Administrator（e2e-admin）",
    "用例问题已修改",
    "导出回归：断言数据过期",
    "commit export-audit",
    "保留已完成的分析信息",
  ])
    expect(analysisStrings).toContain(persisted);
  expect(new TextDecoder().decode(analysisArchive["xl/styles.xml"])).not.toMatch(
    /\bindent="[1-9]\d*"/u,
  );
  const analysisWidths = [
    ...new TextDecoder()
      .decode(analysisArchive["xl/worksheets/sheet1.xml"])
      .matchAll(/\bwidth="([\d.]+)"/gu),
  ].map((match) => Number(match[1]));
  expect(analysisWidths.at(-1)).toBeGreaterThanOrEqual(64);
  expect(analysisWidths.at(-1)).toBeLessThanOrEqual(120);
  await test.info().attach("failure-analysis", {
    path: analysisWorkbookPath,
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  await expect(dialog).not.toBeVisible();
});

test("management actions wait for hydration and respond to the first click", async ({ page }) => {
  await ensureAdministrator(page);
  let releaseScripts: () => void = () => undefined;
  const scriptsReady = new Promise<void>((resolve) => {
    releaseScripts = resolve;
  });
  await page.route("**/_next/static/**/*.js", async (route) => {
    await scriptsReady;
    await route.continue();
  });
  const createUser = page.getByRole("button", { name: "创建用户", exact: true });
  try {
    await page.goto("/settings/access?section=users", { waitUntil: "commit" });
    await expect(createUser).toBeVisible();
    await expect(createUser).toBeDisabled();
    await expect(page.getByRole("tab", { name: "目录配置" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  } finally {
    releaseScripts();
  }
  await createUser.click();
  await expect(page.getByRole("dialog", { name: "创建本地用户" })).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await expectUiIntegrity(page);
    await captureUi(page, "/hydrated-user-dialog", width, false);
  }
  await page.getByRole("button", { name: "关闭创建本地用户", exact: true }).click();
  await page.getByRole("link", { name: "目录配置", exact: true }).click();
  await expect(page.getByRole("heading", { name: "LDAP 目录", exact: true })).toBeVisible();
});

test("LDAP form waits for hydration before accepting the first checkbox change", async ({
  page,
}) => {
  await ensureAdministrator(page);
  let releaseScripts: () => void = () => undefined;
  const scriptsReady = new Promise<void>((resolve) => {
    releaseScripts = resolve;
  });
  await page.route("**/_next/static/**/*.js", async (route) => {
    await scriptsReady;
    await route.continue();
  });
  const enabled = page.getByLabel("启用 LDAP 登录");
  try {
    await page.goto("/settings/access?section=ldap", { waitUntil: "commit" });
    await expect(enabled).toBeVisible();
    await expect(enabled).toBeDisabled();
  } finally {
    releaseScripts();
  }
  await enabled.check();
  await expect(enabled).toBeChecked();
  await expect(page.locator('input[name="url"]')).toBeEditable();
});

test("LDAP actions span the form and remain below enabled and disabled configuration", async ({
  page,
}) => {
  await ensureAdministrator(page);
  for (const appearance of ["light", "dark"]) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: appearance, url: new URL(page.url()).origin },
      ]);
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 960 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto("/settings/access?section=ldap");
      const enabled = page.getByLabel("启用 LDAP 登录");
      const form = page.locator("#ldap form");
      const actions = form.locator(".settings-form-actions");
      const save = page.getByRole("button", { name: "保存 LDAP 配置", exact: true });
      for (const state of [false, true]) {
        await enabled.setChecked(state);
        await actions.scrollIntoViewIfNeeded();
        const [formBox, actionsBox, saveBox] = await Promise.all([
          form.boundingBox(),
          actions.boundingBox(),
          save.boundingBox(),
        ]);
        expect(
          Math.abs(actionsBox!.width - formBox!.width),
          "actions must occupy the full form row",
        ).toBeLessThanOrEqual(1);
        expect(
          Math.abs(saveBox!.x + saveBox!.width - formBox!.x - formBox!.width),
          "save must align with the right edge of the form",
        ).toBeLessThanOrEqual(1);
        const lastField = state
          ? page.getByLabel("用户 Group 属性").locator("..")
          : form.locator(".settings-note");
        const lastFieldBox = (await lastField.boundingBox())!;
        expect(
          actionsBox!.y - lastFieldBox.y - lastFieldBox.height,
          "actions must follow the fields",
        ).toBeGreaterThanOrEqual(12);
        const testConnection = page.getByRole("button", { name: "测试连接", exact: true });
        if (state) {
          await expect(testConnection).toBeEnabled();
          await save.click({ trial: true });
        } else await expect(testConnection).toBeDisabled();
        await expectUiIntegrity(page);
        await captureUi(
          page,
          `ldap-actions-${appearance}-${state ? "enabled" : "disabled"}`,
          viewport.width,
          false,
        );
      }
    }
  }
});

test("multiline notifications keep separate click targets at desktop widths", async ({ page }) => {
  await ensureAdministrator(page);
  const items = Array.from({ length: 3 }, (_, index) => ({
    id: `layout-notification-${index}`,
    kind: "batch.completed",
    severity: "info",
    title: `执行批次已完成 ${index + 1}`,
    message: "这是一条包含较长任务名称与执行说明的通知，用于检查多行内容是否挤压相邻通知。".repeat(
      2,
    ),
    createdAt: "2026-09-23T00:00:00Z",
    readAt: null,
  }));
  await page.route("**/api/v1/notifications?**", (route) =>
    route.fulfill({ json: { items, nextCursor: null } }),
  );
  await page.route("**/api/v1/notifications/*/read", (route) => route.fulfill({ status: 204 }));
  await page.goto("/runners");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await page.getByRole("button", { name: /^(通知|\d+ 条未读通知)$/u }).click();
    const notifications = page.locator(".notification-item");
    await expect(notifications).toHaveCount(3);
    const overflow = await notifications.evaluateAll(
      (buttons) =>
        buttons.filter((button) => {
          const bounds = button.getBoundingClientRect();
          return Array.from(button.querySelectorAll("strong, small, time")).some((text) => {
            const content = text.getBoundingClientRect();
            return content.top < bounds.top - 1 || content.bottom > bounds.bottom + 1;
          });
        }).length,
    );
    expect(overflow, "notification text must stay inside its own click target").toBe(0);
    await notifications.nth(1).click({ timeout: 5000 });
    await expect(notifications.nth(1)).toHaveClass(/\bread\b/u);
    await expectUiIntegrity(page);
    await captureUi(page, "/multiline-notifications", width, false);
    await page.getByRole("button", { name: "关闭通知", exact: true }).click();
  }
});

test("native-backed filters keep accessible names, keyboard selection and form values", async ({
  page,
}) => {
  await ensureAdministrator(page);
  await page.goto("/audit");
  const category = page.getByRole("combobox", { name: "审计分类", exact: true });
  const nativeCategory = page.locator('select[name="category"]');
  const option = await nativeCategory
    .locator("option")
    .nth(1)
    .evaluate((element) => ({
      value: (element as HTMLOptionElement).value,
      label: element.textContent ?? "",
    }));
  await category.focus();
  await page.keyboard.press("Space");
  const menuOption = page.getByRole("option", { name: option.label, exact: true });
  await expect(menuOption).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(nativeCategory).toHaveValue(option.value);
  await expect(category).toBeFocused();
  await page.getByRole("button", { name: "查询", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`category=${option.value}`));
  await expect(page.locator(".ui-select", { has: category })).toContainText(option.label);
  await page.getByRole("link", { name: "清空筛选", exact: true }).click();
  await expect(nativeCategory).toHaveValue("");
  await expect(page.locator(".ui-select", { has: category })).toContainText("全部分类");

  await page.getByText("人员与时间筛选", { exact: true }).click();
  const startsAt = page.getByRole("textbox", { name: "开始时间", exact: true });
  await startsAt.fill("2026/09/01 09:30");
  await expect(page.locator(".ant-picker-content th")).toHaveText([
    "一",
    "二",
    "三",
    "四",
    "五",
    "六",
    "日",
  ]);
  await expect(page.locator(".ant-picker-month-btn")).toHaveText("9月");
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    await captureUi(page, "date-picker", viewport.width, false);
  }
  await page.getByRole("button", { name: "确定", exact: true }).click();
  await expect(page.locator('input[name="recordedAfter"]')).toHaveValue("2026-09-01T09:30");
  await page
    .locator("form.audit-filter-panel")
    .evaluate((form) => (form as HTMLFormElement).reset());
  await expect(startsAt).toHaveValue("");
  await expect(page.locator('input[name="recordedAfter"]')).toHaveValue("");
  await startsAt.fill("2026/09/02 11:45");
  await page
    .locator("form.audit-filter-panel")
    .evaluate((form) => (form as HTMLFormElement).reset());
  await expect(startsAt).toHaveValue("");
  const search = page.getByLabel("搜索审计记录");
  await search.fill("尚未提交的筛选");
  await nativeCategory.selectOption(option.value);
  await page
    .locator("form.audit-filter-panel")
    .evaluate((form) => (form as HTMLFormElement).reset());
  await expect(search).toHaveValue("");
  await expect(nativeCategory).toHaveValue("");
  await expect(page.locator(".ui-select", { has: category })).toContainText("全部分类");
});

test("layout guard distinguishes floating actions from overlapping controls on the same surface", async ({
  page,
}) => {
  await page.setContent(`
    <style>
      body { margin: 0; min-height: 100vh; font: 14px sans-serif; }
      input, button { box-sizing: border-box; height: 36px; width: 160px; font: inherit; }
      input { position: absolute; left: 24px; bottom: 24px; }
      footer { position: fixed; bottom: 0; left: 0; right: 0; height: 84px; background: white; z-index: 2; }
      button { position: absolute; left: 24px; bottom: 24px; }
      button + button { left: 200px; }
    </style>
    <input aria-label="Scrolling field" />
    <footer><button>Save</button><button>Cancel</button></footer>
  `);
  await expectUiIntegrity(page);
  await page.getByRole("button", { name: "Save", exact: true }).click({ trial: true });

  await page.getByRole("button", { name: "Cancel", exact: true }).evaluate((button) => {
    button.style.left = "24px";
  });
  expect((await inspectUiIntegrity(page)).overlapViolations).toEqual([
    expect.objectContaining({ element: "button + button", label: "Save / Cancel" }),
  ]);

  await page.getByRole("button", { name: "Cancel", exact: true }).evaluate((button) => {
    button.style.left = "200px";
  });
  await page.locator("footer").evaluate((footer) => {
    footer.style.position = "absolute";
  });
  expect((await inspectUiIntegrity(page)).overlapViolations).toEqual([
    expect.objectContaining({ element: "input + button" }),
  ]);

  await page.locator("footer").evaluate((footer) => {
    footer.style.position = "fixed";
  });
  await page.getByLabel("Scrolling field").evaluate((input) => {
    const separateSurface = document.createElement("aside");
    separateSurface.style.cssText = "position: fixed; inset: 0; z-index: 1";
    input.before(separateSurface);
    separateSurface.append(input);
  });
  expect((await inspectUiIntegrity(page)).overlapViolations).toEqual([
    expect.objectContaining({ element: "input + button" }),
  ]);
  await page.setContent(`
    <style>
      body { margin: 0; min-height: 1600px; font: 14px sans-serif; }
      header { position: fixed; top: 0; left: 0; right: 0; height: 80px; z-index: 4; background: white; }
      footer { position: sticky; bottom: 12px; margin-top: 600px; height: 60px; background: white; }
      button { position: absolute; left: 24px; top: 24px; width: 160px; height: 36px; font: inherit; }
    </style>
    <header><button>Header action</button></header>
    <footer><button>Scrolling sticky save</button></footer>
  `);
  await page.evaluate(() => window.scrollTo(0, 600));
  // A bottom-only sticky footer scrolls away normally above its pinning boundary.
  // It is covered by the header just like ordinary content, not a second pinned bar.
  await expectUiIntegrity(page);
  await page.getByRole("button", { name: "Header action", exact: true }).click({ trial: true });
});

test("administration entries are exposed as four-character first-level navigation", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const navigation = page.getByRole("navigation", { name: "主导航" });

  for (const label of ["组织管理", "回调通知", "执行机组", "安全审计", "平台设置", "文件管理"]) {
    await expect(navigation.getByRole("link", { name: label, exact: true })).toBeVisible();
  }
  await expect(navigation.getByRole("button")).toHaveCount(0);
  await expect(navigation.getByRole("link", { name: /^(项目管理|访问管理)$/ })).toHaveCount(0);
  await expect(navigation.getByRole("link", { name: "运维计划", exact: true })).toHaveCount(0);
  await expect(navigation.locator(".nav-item-nested, .nav-group")).toHaveCount(0);

  await page.goto("/settings/access?section=roles");
  await expect(page.getByRole("heading", { name: "角色与权限", exact: true })).toBeVisible();
  await expect(navigation.getByRole("link", { name: "组织管理", exact: true })).toHaveClass(
    /nav-item-active/u,
  );
  await expect(page.locator(".settings-stack > .settings-section")).toHaveCount(1);

  await page.goto("/settings/platform?section=retention");
  await expect(navigation.getByRole("link", { name: "平台设置", exact: true })).toHaveClass(
    /nav-item-active/u,
  );
  await expect(page.getByRole("heading", { name: "数据保留", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "保留与清理策略" })).toBeVisible();

  await page.goto("/settings/automation");
  await expect(page).toHaveURL(/\/case-suites(?:\?|$)/u);
  await expect(page.getByRole("heading", { name: "用例任务", exact: true })).toBeVisible();
});

test("project member filters stay below stable section tabs", async ({ page }) => {
  await ensureAdministrator(page);
  const scope = await createUiProject(page);
  const memberName = uniqueName("tab-member");
  const member = await browserJson<{ id: string }>(page, "/api/v1/users", {
    method: "POST",
    body: {
      username: memberName,
      displayName: memberName,
      password: "UiMember!12345",
      forcePasswordChange: false,
    },
  });
  expect(member.status).toBe(201);
  const assigned = await browserJson(page, `/api/v1/users/${member.body.id}/project-roles`, {
    method: "POST",
    body: { projectId: scope.projectId, roleId: "00000000-0000-7000-8100-000000000005" },
  });
  expect(assigned.status).toBe(204);
  const tabs = page.getByRole("navigation", { name: "组织管理模块" });
  const memberSearch = page.getByLabel("搜索用户");

  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await page.goto("/settings/projects?section=members");
    await expect(memberSearch).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: memberName })).toBeVisible();
    await expectUiIntegrity(page);
    await captureUi(page, "project-members-search", width);
    const initialTabs = (await tabs.boundingBox())!;
    const searchBox = (await memberSearch.boundingBox())!;
    expect(searchBox.y).toBeGreaterThanOrEqual(initialTabs.y + initialTabs.height);

    await tabs.getByRole("link", { name: "角色权限", exact: true }).click();
    await expect(tabs.getByRole("link", { name: "角色权限", exact: true })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(memberSearch).not.toBeVisible();
    await expectUiIntegrity(page);
    const executionTabs = (await tabs.boundingBox())!;
    expect(Math.abs(executionTabs.y - initialTabs.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(executionTabs.x - initialTabs.x)).toBeLessThanOrEqual(1);
    await captureUi(page, "project-execution-tabs", width);

    await tabs.getByRole("link", { name: "用户管理", exact: true }).click();
    await page.getByRole("link", { name: "当前项目成员", exact: true }).click();
    await expect(memberSearch).toBeVisible();
    expect(Math.abs((await tabs.boundingBox())!.y - initialTabs.y)).toBeLessThanOrEqual(1);
    await memberSearch.fill("no-matching-project-member");
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await expect(page).toHaveURL(/section=users&scope=project&query=no-matching-project-member/);
    await expect(page.getByRole("row").filter({ hasText: memberName })).toHaveCount(0);
    await expect(memberSearch).toHaveValue("no-matching-project-member");
    expect(Math.abs((await tabs.boundingBox())!.y - initialTabs.y)).toBeLessThanOrEqual(1);
  }
});

test("dependency import opens the scoped Jenkins quick guide with a downloadable plugin and stable desktop layout", async ({
  page,
}, testInfo) => {
  await ensureAdministrator(page);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const scope = await createUiProject(page);
  const nextVersionName = "钱包 Wallet's v1.21 · 长期回归验证版本";
  const nextVersion = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${scope.projectId}/versions`,
    { method: "POST", body: { name: nextVersionName } },
  );
  expect(nextVersion.status).toBe(201);
  const asset = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${scope.projectId}/runtime-assets/url`,
    {
      method: "POST",
      body: {
        kind: "jar-bundle",
        archiveFormat: "zip",
        fileName: "wallet-test-dependencies-for-regression.zip",
        url: "http://runtime.invalid/wallet-dependencies.zip",
        sha256: "a".repeat(64),
        sizeBytes: 1234567,
      },
    },
  );
  expect(asset.status).toBe(201);
  const structurePath = `/api/v1/projects/${scope.projectId}/structure`;
  const structure = await browserJson<{
    versions: Array<{ id: string; adapterConfiguration: { revision: number } }>;
  }>(page, structurePath);
  const revision = structure.body.versions.find((version) => version.id === scope.projectVersionId)!
    .adapterConfiguration.revision;
  expect(
    (
      await browserJson(
        page,
        `/api/v1/projects/${scope.projectId}/versions/${scope.projectVersionId}/adapter-configuration`,
        { method: "PUT", body: { jarBundleAssetId: asset.body.id, expectedRevision: revision } },
      )
    ).status,
  ).toBe(200);
  const savedStructure = (await browserJson(page, structurePath)).body;
  const entry = page.getByRole("button", { name: "Jenkins 接入指导", exact: true });
  const dialog = page.getByRole("dialog", { name: "Jenkins 导入依赖接入快速指导", exact: true });
  for (const appearance of ["light", "dark"] as const) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: appearance, url: new URL(page.url()).origin },
      ]);
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page.goto("/settings/projects");
      await expect(page.locator(".project-runtime-summary")).toContainText(
        "wallet-test-dependencies-for-regression.zip",
      );
      await entry.scrollIntoViewIfNeeded();
      await expectUiIntegrity(page);
      await page.screenshot({
        path: testInfo.outputPath(`jenkins-dependency-entry-${appearance}-${width}.png`),
        animations: "disabled",
      });
      await entry.click();
      await expect(dialog).toContainText(scope.projectId);
      await expect(dialog).toContainText("UI 验证版本");
      await expect(dialog).toContainText("project.manage");
      await expectUiIntegrity(page);
      await page.screenshot({
        path: testInfo.outputPath(`jenkins-dependency-quick-${appearance}-${width}.png`),
        animations: "disabled",
      });
      await dialog.getByRole("button", { name: "查看 Pipeline 示例", exact: true }).click();
      const code = dialog.getByLabel("依赖发布 Pipeline 示例");
      await expect(code).toContainText(`projectId: '${scope.projectId}'`);
      await expect(code).toContainText("version: 'UI 验证版本'");
      await expect(code).toContainText("baseUrl: 'http://127.0.0.1:3100'");
      await expect(code).toContainText("filePath: 'target/autoforge-dependencies.zip'");
      await expect(code).toContainText("/opt/builds/dependencies.zip");
      await expect(code).toContainText("D:/builds/dependencies.zip");
      await expect(code).not.toContainText("archiveArtifacts");
      await expect(code).not.toContainText("dependencyUrl:");
      await code.locator(".ant-typography-copy").click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
        "autoforgePublishDependencies(",
      );
      await expectUiIntegrity(page);
      await page.screenshot({
        path: testInfo.outputPath(`jenkins-dependency-pipeline-${appearance}-${width}.png`),
        animations: "disabled",
      });
      await dialog.getByRole("tab", { name: "参数说明", exact: true }).click();
      await expect(dialog).toContainText("必填参数");
      await expect(dialog).toContainText("Linux／Windows 绝对路径");
      await expect(dialog.getByText("projectId", { exact: true })).toHaveCSS(
        "white-space",
        "nowrap",
      );
      await dialog.getByText("选填参数", { exact: true }).scrollIntoViewIfNeeded();
      await expect(dialog).toContainText("archiveFormat");
      await expectUiIntegrity(page);
      await page.screenshot({
        path: testInfo.outputPath(`jenkins-dependency-parameters-${appearance}-${width}.png`),
        animations: "disabled",
      });
      await dialog
        .getByRole("button", { name: "关闭Jenkins 导入依赖接入快速指导", exact: true })
        .click();
      await expect(dialog).toHaveCount(0);
      await expect(entry).toBeFocused();
      await expect(page).toHaveURL((url) => url.pathname === "/settings/projects");
    }
  }
  await page
    .getByRole("complementary", { name: "配置所属版本" })
    .getByRole("button", { name: new RegExp("钱包 Wallet's") })
    .click();
  await entry.click();
  await expect(dialog).toContainText(nextVersionName);
  await dialog.getByRole("tab", { name: "Pipeline 示例", exact: true }).click();
  await expect(dialog.getByLabel("依赖发布 Pipeline 示例")).toContainText(
    "version: '钱包 Wallet\\'s v1.21 · 长期回归验证版本'",
  );
  await dialog.getByRole("tab", { name: "快速接入", exact: true }).click();
  const downloadPromise = page.waitForEvent("download");
  await dialog.getByRole("link", { name: "下载依赖发布插件（HPI）", exact: true }).click();
  const plugin = await downloadPromise;
  expect(plugin.suggestedFilename()).toMatch(
    /^autoforge-jenkins-dependency-publisher-[0-9A-Za-z.-]+\.hpi$/,
  );
  expect(Object.keys(unzipSync(await readFile((await plugin.path())!)))).toContain(
    "META-INF/MANIFEST.MF",
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect((await browserJson(page, structurePath)).body).toEqual(savedStructure);
});

test("runtime archives show resource times and paginated project version usage without layout overflow", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const scope = await createUiProject(page);
  const origin = new URL(page.url()).origin;
  const jdkFileName = `${uniqueName("长期维护的共享执行工具链-JDK-17")}.zip`;
  const jdkResponse = await page.request.post(
    `/api/v1/projects/${scope.projectId}/runtime-assets/upload?kind=jdk&archiveFormat=zip`,
    {
      headers: {
        origin,
        "content-type": "application/zip",
        "x-autoforge-file-name": encodeURIComponent(jdkFileName),
      },
      data: Buffer.from(zipSync({ "jdk/bin/java": new TextEncoder().encode("fixture") })),
    },
  );
  expect(jdkResponse.status()).toBe(201);
  const jdk = (await jdkResponse.json()) as { id: string; createdAt: string };
  const dependency = await browserJson<{ id: string; createdAt: string }>(
    page,
    `/api/v1/projects/${scope.projectId}/runtime-assets/url`,
    {
      method: "POST",
      body: {
        kind: "jar-bundle",
        archiveFormat: "zip",
        fileName: "跨境支付与钱包回归依赖包-非常长的依赖名称.zip",
        url: "http://runtime.invalid/long-dependencies.zip",
        sha256: "a".repeat(64),
        sizeBytes: 128,
      },
    },
  );
  expect(dependency.status).toBe(201);
  expect(
    (
      await browserJson(
        page,
        `/api/v1/projects/${scope.projectId}/versions/${scope.projectVersionId}/adapter-configuration`,
        {
          method: "PUT",
          body: { jdkAssetId: jdk.id, jarBundleAssetId: dependency.body.id, expectedRevision: 0 },
        },
      )
    ).status,
  ).toBe(200);
  const inheritedVersions: string[] = [];
  for (let index = 0; index < 21; index++) {
    const version = await browserJson<{ id: string }>(
      page,
      `/api/v1/projects/${scope.projectId}/versions`,
      {
        method: "POST",
        body: { name: `共享版本 ${String(index).padStart(2, "0")} · 钱包与跨境支付长期维护回归集` },
      },
    );
    expect(version.status).toBe(201);
    inheritedVersions.push(version.body.id);
    expect(
      (
        await browserJson(
          page,
          `/api/v1/projects/${scope.projectId}/versions/${version.body.id}/inherit-runtime`,
          {
            method: "POST",
            body: { sourceProjectVersionId: scope.projectVersionId, expectedRevision: 0 },
          },
        )
      ).status,
    ).toBe(200);
  }
  const dataDirectory = process.env.AUTOFORGE_E2E_DATA_DIR;
  const other = await createUiProject(page, {
    name: uniqueName("共享 JDK 的第二个项目-跨境支付结算平台"),
    slug: uniqueName("runtime-other"),
  });
  if (dataDirectory && existsSync(resolve(dataDirectory, "db/autoforge.sqlite"))) {
    const database = new DatabaseSync(resolve(dataDirectory, "db/autoforge.sqlite"));
    try {
      database
        .prepare(
          "INSERT INTO project_version_runtime_assets(project_version_id,project_id,jdk_asset_id,jar_bundle_asset_id,revision,updated_at) VALUES (?,?,?,?,1,?)",
        )
        .run(
          other.projectVersionId,
          other.projectId,
          jdk.id,
          dependency.body.id,
          new Date().toISOString(),
        );
    } finally {
      database.close();
    }
  }
  await selectProjectContext(page, scope.projectId, scope.projectVersionId, scope.testStageId);
  const unauthorized = await page.context().browser()!.newContext();
  try {
    expect(
      (
        await unauthorized.request.get(
          `${origin}/api/v1/settings/storage/runtime-asset-usage?runtimeAssetId=${jdk.id}`,
        )
      ).status(),
    ).toBe(401);
  } finally {
    await unauthorized.close();
  }
  expect(
    (
      await page.request.get(
        `/api/v1/settings/storage/runtime-asset-usage?runtimeAssetId=${jdk.id}&limit=101`,
      )
    ).status(),
  ).toBe(400);

  for (const appearance of ["light", "dark"]) {
    await page
      .context()
      .addCookies([{ name: "autoforge-color-mode", value: appearance, url: origin }]);
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 960 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto("/settings/projects");
      const jdkCard = page.getByRole("region", { name: "当前JDK", exact: true });
      const dependencyCard = page.getByRole("region", { name: "当前依赖包", exact: true });
      await expect(jdkCard).toContainText("上传时间");
      await expect(jdkCard.locator("time")).toHaveAttribute("datetime", jdk.createdAt);
      await expect(dependencyCard).toContainText("更新时间");
      await expect(dependencyCard.locator("time")).toHaveAttribute(
        "datetime",
        dependency.body.createdAt,
      );
      await expectUiIntegrity(page);
      await captureUi(page, `runtime-times-${appearance}`, viewport.width);
      await page.goto(
        `/objects?section=storage&category=jdk&query=${encodeURIComponent(jdkFileName)}`,
      );
      await page.getByRole("button", { name: "重新扫描", exact: true }).click();
      const archive = page.locator(".storage-tree-file").filter({ hasText: jdkFileName });
      await expect(archive).toHaveCount(1);
      await archive.locator(".storage-tree-file-name").click();
      const usage = archive.getByRole("region", { name: "项目与版本引用", exact: true });
      await expect(usage).toHaveAttribute("aria-busy", "false");
      await expect(usage.locator("tbody tr.ant-table-row")).toHaveCount(20);
      await expect(usage).toContainText("使用项目与版本");
      await usage.scrollIntoViewIfNeeded();
      await waitForUiTransitions(page);
      await captureUi(page, `runtime-usage-${appearance}`, viewport.width, false);
      await expectUiIntegrity(page);
      await usage.getByRole("button", { name: "下一页", exact: true }).click();
      await expect(usage).toHaveAttribute("aria-busy", "false");
      await expect(usage).toContainText("第 2 页");
      expect(await usage.locator("tbody tr.ant-table-row").count()).toBeGreaterThanOrEqual(2);
      await captureUi(page, `runtime-usage-multiple-projects-${appearance}`, viewport.width, false);
      await usage.getByRole("button", { name: "上一页", exact: true }).click();
      await expect(usage).toHaveAttribute("aria-busy", "false");
      await expect(usage.locator("tbody tr.ant-table-row")).toHaveCount(20);
    }
  }
  const usage = page.getByRole("region", { name: "项目与版本引用", exact: true });
  const usageEndpoint = (url: URL) =>
    url.pathname === "/api/v1/settings/storage/runtime-asset-usage";
  await page.route(usageEndpoint, (route) =>
    route.fulfill({ status: 503, json: { error: { message: "模拟引用读取暂时不可用" } } }),
  );
  await usage.getByRole("button", { name: "刷新引用", exact: true }).click();
  await expect(usage.getByRole("alert")).toContainText("模拟引用读取暂时不可用");
  await page.unroute(usageEndpoint);
  await usage.getByRole("button", { name: "刷新引用", exact: true }).click();
  await expect(usage).toHaveAttribute("aria-busy", "false");
  await expect(usage.getByRole("alert")).toHaveCount(0);
  await expect(usage.locator("tbody tr.ant-table-row")).toHaveCount(20);
  // Current bindings are read live, independently of the storage filesystem snapshot.
  const before = await page.request.get(
    `/api/v1/settings/storage/runtime-asset-usage?runtimeAssetId=${dependency.body.id}&limit=100`,
  );
  const beforePage = (await before.json()) as { items: unknown[] };
  expect(
    (
      await page.request.delete(
        `/api/v1/projects/${scope.projectId}/versions/${inheritedVersions[0]}/adapter-configuration?kind=jar-bundle&expectedRevision=1`,
        { headers: { origin } },
      )
    ).status(),
  ).toBe(200);
  const after = await page.request.get(
    `/api/v1/settings/storage/runtime-asset-usage?runtimeAssetId=${dependency.body.id}&limit=100`,
  );
  expect(((await after.json()) as { items: unknown[] }).items).toHaveLength(
    beforePage.items.length - 1,
  );
});

test("storage explains why an inherited dependency is still held by a paused batch", async ({
  page,
}, testInfo) => {
  await ensureAdministrator(page);
  const { projectId, projectVersionId: sourceVersion } = await createUiProject(page);
  const origin = new URL(page.url()).origin;
  const fileName = `${uniqueName("继承前依赖包")}.zip`;
  const archive = await page.request.post(
    `/api/v1/projects/${projectId}/runtime-assets/upload?kind=jar-bundle&archiveFormat=zip`,
    {
      headers: {
        origin,
        "content-type": "application/zip",
        "x-autoforge-file-name": encodeURIComponent(fileName),
      },
      data: Buffer.from(zipSync({ "test-jars/fixture.jar": new Uint8Array([1]) })),
    },
  );
  expect(archive.status(), await archive.text()).toBe(201);
  const { id: oldAsset } = (await archive.json()) as { id: string };
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${projectId}/versions`,
    {
      method: "POST",
      body: { name: "继承后的版本" },
    },
  );
  expect(version.status).toBe(201);
  const targetVersion = version.body.id;
  const configurationUrl = (id: string) =>
    `/api/v1/projects/${projectId}/versions/${id}/adapter-configuration`;
  const bindBundle = (id: string, jarBundleAssetId: string, expectedRevision: number) =>
    browserJson(page, configurationUrl(id), {
      method: "PUT",
      body: { jarBundleAssetId, expectedRevision },
    });
  expect((await bindBundle(sourceVersion, oldAsset, 0)).status).toBe(200);
  const inherited = await browserJson(
    page,
    `/api/v1/projects/${projectId}/versions/${targetVersion}/inherit-runtime`,
    {
      method: "POST",
      body: { sourceProjectVersionId: sourceVersion, expectedRevision: 0 },
    },
  );
  expect(inherited.status).toBe(200);
  for (const id of [sourceVersion, targetVersion]) {
    const replacement = await browserJson<{ id: string }>(
      page,
      `/api/v1/projects/${projectId}/runtime-assets/url`,
      {
        method: "POST",
        body: {
          kind: "jar-bundle",
          archiveFormat: "zip",
          fileName: "updated-dependency.zip",
          url: "http://runtime.invalid/updated-dependency.zip",
          sha256: "a".repeat(64),
          sizeBytes: 128,
        },
      },
    );
    expect(replacement.status).toBe(201);
    expect((await bindBundle(id, replacement.body.id, 1)).status).toBe(200);
  }

  const fixture = await openHistoryFixtureConnection(
    process.env.AUTOFORGE_E2E_POSTGRES_URL
      ? { postgresUrl: process.env.AUTOFORGE_E2E_POSTGRES_URL }
      : { directory: process.env.AUTOFORGE_E2E_DATA_DIR },
  );
  const batchId = randomUUID();
  const batchName = "钱包与跨境支付回归 · 更新前创建并已暂停的执行批次";
  const now = new Date().toISOString();
  try {
    await fixture.execute(
      `INSERT INTO run_batches (id,project_id,suite_id,suite_name,suite_version,status,retry_limit,
        environment_json,total_runs,adapter_runtime_json,pause_requested_at,created_at,updated_at,sequence_number)
        VALUES (?,?,?,?,1,'queued',1,'[]',1,?,?,?,?,${fixture.nextBatchSequence})`,
      [
        batchId,
        projectId,
        randomUUID(),
        batchName,
        JSON.stringify({ jarBundle: { id: oldAsset } }),
        now,
        now,
        now,
      ],
    );
    await fixture.execute(
      `INSERT INTO execution_runs(id,batch_id,case_definition_id,case_version,display_name,class_name,status,created_at,updated_at)
       VALUES (?,?,?,1,'WalletBalanceTest','example.WalletBalanceTest','queued',?,?)`,
      [randomUUID(), batchId, randomUUID(), now, now],
    );
    const storageUrl = `/objects?section=storage&category=dependency&query=${encodeURIComponent(fileName)}`;
    const file = page.locator(".storage-tree-file").filter({ hasText: fileName });
    const usage = file.getByRole("region", { name: "项目与版本引用", exact: true });
    for (const [width, appearance] of [
      [1024, "light"],
      [1536, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page
        .context()
        .addCookies([{ name: "autoforge-color-mode", value: appearance, url: origin }]);
      await page.goto(storageUrl);
      await page.getByRole("button", { name: "重新扫描", exact: true }).click();
      if (process.env.AUTOFORGE_E2E_POSTGRES_URL) {
        for (const path of [
          "",
          ":projects",
          `:projects/${projectId}`,
          `:projects/${projectId}/runtime-assets`,
        ]) {
          await page
            .locator(`[data-tree-node-id="storage-location:object-store${path}"]`)
            .locator(":scope > .ant-collapse > .ant-collapse-item > .ant-collapse-header")
            .click();
        }
      }
      await file.locator(".storage-tree-file-name").click();
      await expect(usage.getByRole("link", { name: new RegExp(batchName, "u") })).toHaveAttribute(
        "href",
        `/run-batches/${batchId}`,
      );
      await expect(usage).toContainText("已暂停");
      await usage.scrollIntoViewIfNeeded();
      await expectUiIntegrity(page);
      await page.screenshot({
        path: testInfo.outputPath(`dependency-usage-${appearance}-${width}.png`),
        animations: "disabled",
      });
    }
    const deleteButton = file.getByRole("button", { name: `删除依赖包 ${fileName}` });
    await deleteButton.click();
    const refused = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/v1/settings/storage") &&
        response.request().method() === "DELETE",
    );
    await acceptSystemDialog(page, "删除依赖包", "确认永久删除");
    const refusedResponse = await refused;
    expect(refusedResponse.status()).toBe(409);
    expect(await refusedResponse.json()).toMatchObject({
      error: { code: "RUNTIME_ASSET_DELETE_CONFLICT", message: expect.stringContaining(batchName) },
    });
    await fixture.execute("UPDATE run_batches SET status='cancelled' WHERE id=?", [batchId]);
    await usage.getByRole("button", { name: "刷新引用", exact: true }).click();
    await expect(usage).toContainText("当前没有项目、版本或在途批次引用此资源");
    await deleteButton.click();
    await acceptSystemDialog(page, "删除依赖包", "确认永久删除");
    await expect(file).toHaveCount(0);
  } finally {
    await fixture.execute("DELETE FROM run_batches WHERE id=?", [batchId]);
    await fixture.close();
  }
});

test("many project versions stay compact and configure only the selected version", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const scope = await createUiProject(page);
  for (let index = 1; index <= 24; index += 1) {
    const version = await browserJson<{ id: string }>(
      page,
      `/api/v1/projects/${scope.projectId}/versions`,
      {
        method: "POST",
        body: { name: `版本 ${String(index).padStart(2, "0")} · 钱包支付与跨境结算长期回归验证` },
      },
    );
    expect(version.status).toBe(201);
    expect(
      (
        await browserJson(
          page,
          `/api/v1/projects/${scope.projectId}/versions/${version.body.id}/stages`,
          {
            method: "POST",
            body: { name: `专属阶段 ${index}`, description: "阶段说明与资源配置仅随所选版本展示" },
          },
        )
      ).status,
    ).toBe(201);
  }
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/settings/projects");
    const versions = page.getByRole("complementary", { name: "配置所属版本" });
    await expect(versions.getByRole("button")).toHaveCount(25);
    expect((await versions.boundingBox())!.height).toBeLessThan(620);
    await expect(page.locator(".project-stage-row")).toHaveCount(1);
    await page.getByLabel("搜索项目版本").fill("版本 24");
    await expect(versions.getByRole("button")).toHaveCount(1);
    await versions.getByRole("button").click();
    await expect(page.getByRole("heading", { name: /版本 24/ })).toBeVisible();
    await expect(page.locator(".project-stage-row")).toContainText("专属阶段 24");
    await page.getByLabel("搜索项目版本").fill("");
    const versionBounds = await versions.getByRole("button").evaluateAll((buttons) =>
      buttons.map((button) => {
        const { top, bottom } = button.getBoundingClientRect();
        return { top, bottom };
      }),
    );
    for (let index = 1; index < versionBounds.length; index += 1) {
      expect(
        versionBounds[index]!.top - versionBounds[index - 1]!.bottom,
        "adjacent versions need visible separation",
      ).toBeGreaterThanOrEqual(8);
    }
    const selectedVersion = versions.getByRole("button", { pressed: true });
    const railBox = (await page.locator(".project-version-options").boundingBox())!;
    const selectedBox = (await selectedVersion.boundingBox())!;
    expect(selectedBox.y).toBeGreaterThanOrEqual(railBox.y);
    expect(selectedBox.y + selectedBox.height).toBeLessThanOrEqual(railBox.y + railBox.height);
    await expectUiIntegrity(page);
    await captureUi(page, "organization-many-versions", viewport.width);
    await page.getByLabel("搜索项目版本").fill("没有这个版本");
    await expect(versions.getByText("没有匹配的版本")).toBeVisible();
    // Filtering must not silently change the configuration target.
    await expect(page.getByRole("heading", { name: /版本 24/ })).toBeVisible();
    await page.getByLabel("搜索项目版本").fill("");
    await page.locator(".project-picker-trigger").click();
    const picker = page.locator(".project-picker-options");
    await picker.getByLabel("搜索项目", { exact: true }).fill("ui-selection");
    await expect(picker.getByRole("option").first()).toBeVisible();
    await expectUiIntegrity(page);
    await captureUi(page, "organization-project-search", viewport.width, false);
    await picker.getByLabel("搜索项目", { exact: true }).fill("没有匹配的项目");
    await expect(picker.getByRole("option")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.locator(".project-picker-trigger")).toBeFocused();
  }
  // Changing the global version resets the configuration view to that version.
  await page.getByRole("button", { name: "当前项目版本", exact: true }).click();
  await page
    .getByRole("option", { name: "版本 23 · 钱包支付与跨境结算长期回归验证", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: /版本 23/ })).toBeVisible();
  await expect(page.locator(".project-stage-row")).toContainText("专属阶段 23");
  await page.getByText("登记内网资源链接", { exact: true }).click();
  const resourceForm = page.locator("form", {
    has: page.getByRole("button", { name: "登记链接并启用", exact: true }),
  });
  await resourceForm
    .getByLabel("资源类型")
    .and(resourceForm.locator("select"))
    .selectOption("jar-bundle");
  await resourceForm.getByLabel("压缩格式").and(resourceForm.locator("select")).selectOption("zip");
  await resourceForm.getByLabel("HTTP(S) 链接").fill("http://runtime.invalid/dependencies.zip");
  await resourceForm
    .getByLabel("文件名")
    .fill("dependencies-for-version-23-wallet-payment-and-cross-border-settlement-regression.zip");
  await resourceForm.getByLabel("SHA-256").fill("a".repeat(64));
  await resourceForm.getByLabel("大小（字节）").fill("128");
  let releaseSave!: () => void;
  const saving = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  await page.route("**/adapter-configuration", async (route) => {
    await saving;
    await route.continue();
  });
  try {
    const request = page.waitForRequest(
      (request) => request.method() === "PUT" && request.url().endsWith("/adapter-configuration"),
    );
    await resourceForm.getByRole("button", { name: "登记链接并启用", exact: true }).click();
    await request;
    await expect(page.getByRole("button", { name: /版本 24.*个阶段/ })).toBeDisabled();
  } finally {
    releaseSave();
  }
  await expect(
    page.getByText("运行时资源链接已登记并设为当前配置。", { exact: true }),
  ).toBeVisible();
  await page.unroute("**/adapter-configuration");
  await page.getByRole("button", { name: /版本 24.*个阶段/ }).click();
  const runtimeSummary = page.locator(".project-runtime-summary");
  await expect(runtimeSummary).not.toContainText(
    "dependencies-for-version-23-wallet-payment-and-cross-border-settlement-regression.zip",
  );
  await page.getByRole("button", { name: /版本 23.*个阶段/ }).click();
  await expect(runtimeSummary).toContainText(
    "dependencies-for-version-23-wallet-payment-and-cross-border-settlement-regression.zip",
  );
  for (const appearance of ["light", "dark"]) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: appearance, url: new URL(page.url()).origin },
      ]);
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 960 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto("/settings/projects");
      for (const disclosure of await page.locator(".management-disclosure").all()) {
        if ((await disclosure.getAttribute("data-open")) !== "true")
          await disclosure.getByRole("button").first().click();
      }
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      await waitForUiTransitions(page);
      await captureUi(page, `organization-configured-version-${appearance}`, viewport.width);
      await expectReadableText(page.locator('.project-version-option[aria-pressed="true"] strong'));
      for (const form of await page.locator(".project-structure-subform").all()) {
        const kind = (await form
          .locator("label")
          .filter({ has: page.locator('select[name="kind"]') })
          .boundingBox())!;
        const format = (await form
          .locator("label")
          .filter({ has: page.locator('select[name="archiveFormat"]') })
          .boundingBox())!;
        expect(
          Math.abs(kind.y - format.y),
          "resource type and format share a compact row",
        ).toBeLessThanOrEqual(2);
        expect(format.x).toBeGreaterThanOrEqual(kind.x + kind.width);
        const submit = (await form
          .getByRole("button", { name: /^(上传并启用|登记链接并启用)$/ })
          .boundingBox())!;
        expect(submit.height).toBeLessThanOrEqual(40);
        expect(submit.width).toBeLessThan(200);
      }
      await expect(page.getByRole("button", { name: "转移负责人", exact: true })).toBeVisible();
      await expectUiIntegrity(page);
    }
  }
  await page.getByRole("button", { name: /版本 24.*个阶段/ }).click();
  await page.getByRole("button", { name: "继承共享资源", exact: true }).click();
  await expect(page.locator(".project-runtime-summary")).toContainText(
    "dependencies-for-version-23-wallet-payment-and-cross-border-settlement-regression.zip",
  );
  await page.getByRole("button", { name: "删除当前依赖包", exact: true }).click();
  const deleteDialog = page.getByRole("dialog", { name: "删除依赖 JAR 压缩包", exact: true });
  await deleteDialog.getByRole("button", { name: "确认删除", exact: true }).click();
  await expect(page.getByRole("region", { name: "当前依赖包", exact: true })).toContainText(
    "未配置",
  );
  await page.getByRole("button", { name: /版本 23.*个阶段/ }).click();
  await expect(page.locator(".project-runtime-summary")).toContainText(
    "dependencies-for-version-23-wallet-payment-and-cross-border-settlement-regression.zip",
  );
  await page.getByRole("button", { name: "转移负责人", exact: true }).click();
  const transferDialog = page.getByRole("dialog", { name: "转移项目负责人", exact: true });
  await expect(transferDialog).toBeVisible();
  await transferDialog.getByRole("button", { name: "关闭转移项目负责人", exact: true }).click();
});

test("project settings preserve long project names and slugs within the administration bar", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const name = "跨境钱包支付与结算长期回归验证项目".repeat(7).slice(0, 120);
  const slug = uniqueName("long-project").padEnd(64, "x");
  await createUiProject(page, { name, slug });
  await page.goto("/settings/projects");
  for (const theme of ["light", "dark"]) {
    await page
      .context()
      .addCookies([{ name: "autoforge-color-mode", value: theme, url: page.url() }]);
    await page.reload();
    await expect(page.getByRole("button", { name: "修改项目名称", exact: true })).toBeEnabled();
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 960 },
    ]) {
      await page.setViewportSize(viewport);
      await captureUi(page, `project-long-identifiers-${theme}`, viewport.width);
      const summary = page.locator(".project-administration-summary");
      const bounds = await summary.evaluate((element) => ({
        width: element.clientWidth,
        contentWidth: element.scrollWidth,
      }));
      expect(bounds.contentWidth).toBeLessThanOrEqual(bounds.width + 2);
      expect((await summary.locator("strong").boundingBox())!.width).toBeGreaterThan(80);
      await expect(summary).toContainText(slug);
      await expectUiIntegrity(page);
    }
  }
});

test("topbar hierarchy selectors support keyboard opening, searching and focus restoration", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const scope = await createUiProject(page);
  expect(
    (
      await browserJson(page, `/api/v1/projects/${scope.projectId}/versions`, {
        method: "POST",
        body: { name: "另一个验证版本" },
      })
    ).status,
  ).toBe(201);
  await page.goto("/settings/projects");
  const trigger = page.getByRole("button", { name: "当前项目版本", exact: true });
  const listbox = page.getByRole("listbox", { name: "项目版本列表", exact: true });
  const contextSwitchRequests: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      new URL(request.url()).pathname === "/api/v1/selected-project"
    ) {
      contextSwitchRequests.push(request.url());
    }
  });
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    await expect(trigger).toBeEnabled();
    await trigger.focus();
    await trigger.press("ArrowDown");
    await expect(listbox).toBeVisible();
    await expect(listbox.getByRole("option", { name: "UI 验证版本", exact: true })).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(
      listbox.getByRole("option", { name: "另一个验证版本", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(listbox).toHaveCount(0);

    await trigger.press("Enter");
    const search = page.locator(".project-picker-options").getByLabel("搜索项目版本");
    await search.fill("UI 验证");
    await search.press("ArrowUp");
    await expect(listbox.getByRole("option")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(listbox).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(contextSwitchRequests).toEqual([]);
    await captureUi(page, "topbar-keyboard-selection", viewport.width, false);
  }
});

test("unified role scope selector exposes both system and project filters", async ({ page }) => {
  await ensureAdministrator(page);
  await page.goto("/settings/access?section=roles");
  const scope = page.getByRole("combobox", { name: "角色范围", exact: true });
  const systemRole = page.locator(".role-card").filter({ hasText: "system-admin" });
  const projectRole = page.locator(".role-card").filter({ hasText: "project-admin" });
  await expect(page.locator(".ui-select").filter({ has: scope })).toContainText("全部范围");
  await scope.click();
  await page.getByRole("option", { name: "系统", exact: true }).click();
  await expect(systemRole).toBeVisible();
  await expect(projectRole).toHaveCount(0);
  await scope.click();
  await page.getByRole("option", { name: "项目", exact: true }).click();
  await expect(projectRole).toBeVisible();
  await expect(systemRole).toHaveCount(0);
  await scope.click();
  await page.getByRole("option", { name: "全部范围", exact: true }).click();
  await expect(systemRole).toBeVisible();
  await expect(projectRole).toBeVisible();
});

test("runner installer keeps connection and installation content inside the dialog", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  const fixture = await insertRunnerInstallationProfileFixture(directory);
  let probeFails = false;
  let releaseInstallation: (() => void) | undefined;
  const installationRequests: Record<string, unknown>[] = [];
  await page.route("**/api/v1/runners/installations/probe", async (route) => {
    await route.fulfill({
      status: probeFails ? 502 : 200,
      json: probeFails
        ? { error: { message: "无法连接目标主机，请检查 SSH 地址与端口。" } }
        : {
            hostKeySha256: fixture.fingerprint,
            operatingSystemId: "ubuntu",
            detectedOperatingSystemId: "ubuntu",
            operatingSystemName: "Ubuntu 24.04 LTS",
            architecture: "amd64",
            initSystem: "systemd",
            privilegeMode: "sudo",
            cgroupV2Available: true,
            bashPath: "/usr/bin/bash",
            forcedInstallationMode: false,
          },
    });
  });
  await page.route("**/api/v1/runners/installations", async (route) => {
    installationRequests.push(route.request().postDataJSON() as Record<string, unknown>);
    await new Promise<void>((resolve) => {
      releaseInstallation = resolve;
    });
    await route.fulfill({
      json: {
        installed: true,
        host: fixture.host,
        operatingSystemName: "Ubuntu 24.04 LTS",
        architecture: "amd64",
        agentVersion: "1.18.16",
        serviceName: "autoforge-agent.service",
        profileId: fixture.id,
      },
    });
  });
  try {
    for (const appearance of ["light", "dark"]) {
      await page
        .context()
        .addCookies([{ name: "autoforge-color-mode", value: appearance, url: page.url() }]);
      for (const width of [1536, 1024]) {
        await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await page.goto("/runners");
        await page.getByRole("button", { name: "打开自动安装" }).click();
        const dialog = page.getByRole("dialog", { name: "自动安装执行机 Agent" });
        const body = dialog.locator(".action-dialog-body");
        const assertNoOverflow = async () => {
          await waitForUiTransitions(page);
          await expect
            .poll(() => body.evaluate((element) => element.scrollWidth - element.clientWidth))
            .toBeLessThanOrEqual(1);
          await expect(
            dialog.getByRole("heading", { name: "自动安装执行机 Agent" }),
          ).toBeInViewport({ ratio: 1 });
          await expect(
            dialog.getByRole("button", { name: "关闭自动安装执行机 Agent" }),
          ).toBeInViewport({ ratio: 1 });
          const box = await dialog.boundingBox();
          expect(box!.x).toBeGreaterThanOrEqual(0);
          expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        };
        await dialog.getByLabel("已保存连接").and(page.locator("select")).selectOption(fixture.id);
        await waitForUiTransitions(page);
        await captureUi(page, `installer-initial-${appearance}`, width, false);
        await assertNoOverflow();
        await expect(dialog.getByLabel("执行机 IP / 主机名")).toHaveValue(fixture.host);
        await expect(dialog.getByLabel("SSH / sudo 密码")).toHaveValue("");
        await dialog.getByRole("button", { name: "载入连接并探测" }).click();
        await expect(dialog.getByText(fixture.fingerprint, { exact: true })).toBeInViewport();
        await assertNoOverflow();
        await captureUi(page, `installer-probe-${appearance}`, width, false);
        const install = dialog.getByRole("button", { name: "按上述配置重新安装 Agent" });
        await expect(install).toBeDisabled();
        await dialog.getByLabel("我已通过可信渠道核对并确认上述 SSH 主机指纹").check();
        await dialog.getByLabel("允许管理员直连终端").check();
        await dialog.getByLabel("以 root 身份运行 Agent").check();
        await dialog.getByLabel("最大并发").fill("4");
        await dialog.getByLabel("工作目录").fill("/srv/autoforge-agent");
        await dialog
          .getByLabel("私有 CA 证书（可选，PEM）")
          .fill("-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----");
        await body.evaluate((element) => {
          element.scrollTop = element.scrollHeight;
        });
        await assertNoOverflow();
        await captureUi(page, `installer-options-${appearance}`, width, false);
        await install.click();
        await expect(dialog.getByLabel("执行机名称")).toBeDisabled();
        await expect(dialog.getByLabel("以 root 身份运行 Agent")).toBeDisabled();
        await expect(
          dialog.getByRole("button", { name: "关闭自动安装执行机 Agent" }),
        ).toBeDisabled();
        await page.keyboard.press("Escape");
        await expect(dialog).toBeVisible();
        await expect.poll(() => Boolean(releaseInstallation)).toBe(true);
        releaseInstallation!();
        releaseInstallation = undefined;
        await expect(dialog.getByRole("status").filter({ hasText: "服务已启动" })).toBeInViewport({
          ratio: 1,
        });
        expect(installationRequests.at(-1)).toMatchObject({
          profileId: fixture.id,
          expectedHostKeySha256: fixture.fingerprint,
          name: fixture.name,
          maxConcurrency: 4,
          terminalEnabled: true,
          runAsRoot: true,
          dataDirectory: "/srv/autoforge-agent",
        });
        expect(installationRequests.at(-1)).not.toHaveProperty("connection");
        await assertNoOverflow();
        await captureUi(page, `installer-success-${appearance}`, width, false);
        await dialog.getByLabel("执行机 IP / 主机名").fill("192.0.2.10");
        await expect(dialog.getByText(fixture.fingerprint, { exact: true })).toHaveCount(0);
        await dialog.getByLabel("SSH / sudo 密码").fill("Fixture!Password123");
        probeFails = true;
        await dialog.getByRole("button", { name: "探测并核验主机" }).click();
        await expect(dialog.getByRole("alert")).toHaveText(
          "无法连接目标主机，请检查 SSH 地址与端口。",
        );
        await expect(dialog.getByRole("alert")).toBeInViewport({ ratio: 1 });
        await assertNoOverflow();
        await captureUi(page, `installer-error-${appearance}`, width, false);
        probeFails = false;
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
      }
    }
  } finally {
    releaseInstallation?.();
    await page.context().clearCookies({ name: "autoforge-color-mode" });
    await fixture.dispose();
  }
});

test("audit findings use bounded, localized, and unambiguous controls", async ({ page }) => {
  await ensureAdministrator(page);

  await page.goto("/settings/platform?section=configuration");
  const deploymentMode = page.getByLabel("部署模式");
  await expect(deploymentMode).toContainText(/Lite|Full/u);
  await expect(deploymentMode.locator("select")).toHaveCount(0);
  await expect(page.getByRole("main")).not.toContainText("/opt/auto-forge/");

  await page.goto("/settings/access?section=ldap");
  if (!(await page.getByLabel("启用 LDAP 登录").isChecked())) {
    await expect(page.getByLabel("Group Search Base（可选）")).toBeHidden();
    await page.getByLabel("启用 LDAP 登录").check();
  }
  await expect(page.getByLabel("Group Search Base（可选）")).toBeVisible();
  await expect(page.getByText("Group 仅保存到用户档案", { exact: true })).toBeVisible();
  await expect(page.getByText("不会根据 Group 创建或修改任何权限绑定")).toBeVisible();
  await expect(page.getByRole("button", { name: /添加组映射|立即同步目录/ })).toHaveCount(0);
  const ldapEnabled = page.getByLabel("启用 LDAP 登录");
  if (!(await ldapEnabled.isChecked())) {
    await expect(page.getByLabel("Bind DN（可选）")).toBeDisabled();
    const testConnection = page.getByRole("button", { name: "测试连接" });
    await expect(testConnection).toBeDisabled();
    await expect(testConnection).toHaveCSS("opacity", "0.5");
    await ldapEnabled.check();
    await expect(page.getByLabel("Bind DN（可选）")).toBeEnabled();
  }
  const verifyTlsCertificate = page.getByLabel("校验 TLS 服务器证书");
  if (!(await verifyTlsCertificate.isChecked())) await verifyTlsCertificate.check();
  await verifyTlsCertificate.uncheck();
  await expect(page.getByText("中间人攻击风险", { exact: false })).toBeVisible();
  await page.getByLabel("Bind DN（可选）").fill("cn=service,dc=example,dc=test");
  await page.getByLabel("Bind 密码", { exact: true }).fill("Directory!Password123");
  await page.getByLabel("用户 Base DN").fill("ou=people,dc=example,dc=test");
  await page.getByLabel("用户过滤器").fill("(&(objectClass=person)(uid={{username}}))");
  await page.getByRole("button", { name: "保存 LDAP 配置" }).click();
  await expect(page.getByText("LDAP 配置已加密保存。")).toBeVisible();
  await expect(page.getByLabel("校验 TLS 服务器证书")).not.toBeChecked();

  await page.goto("/audit");
  await expect(page.getByRole("navigation", { name: "运维审计" })).toHaveCount(0);
  await page.getByText("人员与时间筛选", { exact: true }).click();
  await expect(page.locator('select[name="actorId"]')).toBeAttached();
  await expect(page.getByLabel("搜索审计记录")).toBeVisible();

  await page.goto("/runners");
  await expect(page.getByRole("navigation", { name: "执行资源视图" })).toHaveCount(0);
  await expect(page.getByLabel("执行机 IP / 主机名")).toHaveCount(0);
  await page.getByRole("button", { name: "打开自动安装" }).click();
  const installerDialog = page.getByRole("dialog", { name: "自动安装执行机 Agent" });
  await expect(installerDialog.getByLabel("执行机 IP / 主机名")).toBeVisible();
  await expectUiIntegrity(page);
  await page.keyboard.press("Escape");
  await expect(installerDialog).toHaveCount(0);

  await page.goto("/case-suites");
  await page.getByRole("button", { name: "创建任务" }).click();
  const suiteDialog = page.getByRole("dialog", { name: "创建用例任务" });
  await expect(suiteDialog.getByLabel("使用 CoTest TestNG Adapter")).toHaveCount(0);
  await expect(suiteDialog.getByText("TestNG Suite Name")).toBeVisible();

  await expect(suiteDialog.getByLabel("TestNG Suite Name", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.goto("/route-that-does-not-exist");
  await expect(page.getByRole("heading", { name: "页面不存在" })).toBeVisible();
  await expect(page.getByRole("link", { name: "返回工作概览" })).toBeVisible();
});

test("top-bar project context persists across pages and removes local project switchers", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("global-project");
  const projectName = `全局项目 ${suffix}`;
  const created = await browserJson<{ id: string }>(page, "/api/v1/projects", {
    method: "POST",
    body: { name: projectName, slug: suffix },
  });
  expect(created.status).toBe(201);
  const firstVersion = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${created.body.id}/versions`,
    { method: "POST", body: { name: "1.0.0" } },
  );
  expect(firstVersion.status).toBe(201);
  const firstStage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${created.body.id}/versions/${firstVersion.body.id}/stages`,
    { method: "POST", body: { name: "系统测试", description: "第一层级" } },
  );
  expect(firstStage.status).toBe(201);
  const secondVersion = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${created.body.id}/versions`,
    { method: "POST", body: { name: "2.0.0" } },
  );
  expect(secondVersion.status).toBe(201);
  const secondStage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${created.body.id}/versions/${secondVersion.body.id}/stages`,
    { method: "POST", body: { name: "回归测试", description: "第二层级" } },
  );
  expect(secondStage.status).toBe(201);
  const alternateStage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${created.body.id}/versions/${secondVersion.body.id}/stages`,
    { method: "POST", body: { name: "灰度验证", description: "手工切换目标" } },
  );
  expect(alternateStage.status).toBe(201);
  await selectProjectContext(page, DEFAULT_PROJECT_ID);

  await page.goto(
    "/cases?projectId=stale-project&cursor=stale-cursor&cursorPage=3&cursorTrail=%5B%22older-cursor%22%5D",
  );
  const switcher = page.locator(".global-project-switcher");
  await switcher.locator(".project-picker-trigger").click();
  const switched = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname === "/api/v1/selected-project",
  );
  await page.getByRole("option", { name: projectName }).click();
  expect((await switched).status()).toBe(200);
  await expect(switcher).toContainText(projectName);
  await expect(switcher).toContainText("1.0.0");
  await expect(switcher).toContainText("系统测试");
  await expect(page).not.toHaveURL(/projectId|cursor/u);

  await switcher.getByRole("button", { name: "当前项目版本" }).click();
  const versionSwitched = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname === "/api/v1/selected-project",
  );
  await page.getByRole("option", { name: "2.0.0", exact: true }).click();
  expect((await versionSwitched).status()).toBe(200);
  await expect(switcher).toContainText("2.0.0");
  await expect(switcher).toContainText("回归测试");
  // The picker updates optimistically; wait until the refreshed case page uses the new scope.
  await expect(page.getByLabel("当前用例层级")).toContainText("2.0.0");
  await expect(page.getByLabel("当前用例层级")).toContainText("回归测试");

  await switcher.getByRole("button", { name: "当前测试阶段" }).click();
  const stageSwitched = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname === "/api/v1/selected-project",
  );
  await page.getByRole("option", { name: "灰度验证", exact: true }).click();
  expect((await stageSwitched).status()).toBe(200);
  await expect(switcher).toContainText("灰度验证");
  await expect(page.getByLabel("当前用例层级")).toContainText("灰度验证");

  await expect(page.getByText("当前项目层级还没有用例")).toBeVisible();
  const emptyCard = page.locator(".case-library-empty-card");
  await expect(emptyCard).toBeVisible();
  // Snapshot publication can replace the visible card between visibility and measurement.
  await expect
    .poll(() => emptyCard.evaluateAll((cards) => cards[0]?.getBoundingClientRect().height ?? 0))
    .toBeGreaterThanOrEqual(320);

  await page.goto("/settings/projects?section=execution");
  await expect(page.getByRole("complementary", { name: "配置所属版本" })).toBeVisible();
  await expect(page.locator(".project-version-option")).toHaveCount(2);
  await expect(page.locator(".project-stage-row")).toHaveCount(2);
  await expect(page.getByRole("button", { name: /2.0.0.*个阶段/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByRole("button", { name: "继承用例" })).toBeVisible();

  for (const route of ["/", "/case-suites", "/execution-records", "/cases/import"]) {
    await page.goto(route);
    await expect(page.locator(".global-project-switcher")).toContainText(projectName);
    await expect(page.locator(".global-project-switcher")).toContainText("2.0.0");
    await expect(page.locator(".global-project-switcher")).toContainText("灰度验证");
    await expect(page.locator('select[name="projectId"]')).toHaveCount(0);
  }
  await expect(page.getByLabel("导入项目")).toHaveCount(0);
  await expect(page.locator(".import-card .ui-select")).toHaveCount(0);
  await expect(page.getByLabel("JAR 导入目标层级")).toContainText("2.0.0");
  await expect(page.getByLabel("JAR 导入目标层级")).toContainText("灰度验证");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
    await page.goto("/cases/import");
    await expectUiIntegrity(page);
    await captureUi(page, "/global-project-hierarchy", width);
  }
});

test("topbar creates project, version and stage and retries selection without duplicate creation", async ({
  page,
}) => {
  await ensureAdministrator(page);
  await selectProjectContext(page, DEFAULT_PROJECT_ID);
  await page.goto("/settings/access?section=users");
  const navigation = page.getByRole("navigation", { name: "主导航" });
  await expect(navigation.getByRole("link", { name: "组织管理", exact: true })).toHaveAttribute(
    "href",
    "/settings/access?section=users",
  );
  await expect(
    page
      .getByRole("navigation", { name: "组织管理模块" })
      .getByRole("link", { name: "项目与版本", exact: true }),
  ).toHaveCount(0);
  const navigationEntriesBefore = await page.evaluate(
    () => performance.getEntriesByType("navigation").length,
  );
  const suffix = uniqueName("topbar-project");
  const projectName = `顶栏项目 ${suffix}`;
  const switcher = page.locator(".global-project-switcher");
  const scopes = [
    {
      kind: "project",
      trigger: ".project-picker-trigger",
      label: "项目",
      nameLabel: "项目名称",
      name: projectName,
    },
    {
      kind: "version",
      trigger: '[aria-label="当前项目版本"]',
      label: "项目版本",
      nameLabel: "版本名称",
      name: "1.0.0-topbar",
    },
    {
      kind: "stage",
      trigger: '[aria-label="当前测试阶段"]',
      label: "测试阶段",
      nameLabel: "阶段名称",
      name: "顶栏回归测试",
    },
  ];
  let createProjectRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/v1/projects")
      createProjectRequests += 1;
  });
  for (const scope of scopes) {
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 1024 },
    ]) {
      await page.setViewportSize(viewport);
      await switcher.locator(scope.trigger).click();
      await expectUiIntegrity(page);
      await captureUi(page, `topbar-${scope.kind}-actions`, viewport.width, false);
      await page.getByRole("button", { name: `新建${scope.label}`, exact: true }).click();
      const dialog = page.getByRole("dialog", { name: `新建${scope.label}`, exact: true });
      await expectViewportDialog(
        page.locator(".ant-modal-wrap.action-dialog-backdrop"),
        dialog,
        viewport,
      );
      if (scope.kind !== "project") await expect(dialog).toContainText(projectName);
      if (scope.kind === "stage") await expect(dialog).toContainText("1.0.0-topbar");
      await captureUi(page, `topbar-${scope.kind}-create`, viewport.width, false);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    }
    await switcher.locator(scope.trigger).click();
    await page.getByRole("button", { name: `新建${scope.label}`, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `新建${scope.label}`, exact: true });
    await dialog.getByLabel(scope.nameLabel, { exact: true }).fill(scope.name);
    if (scope.kind === "project") {
      await dialog.getByLabel("Slug", { exact: true }).fill(suffix);
      await page.route(
        "**/api/v1/selected-project",
        (route) =>
          route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "PLATFORM_BUSY", message: "切换暂时不可用" } }),
          }),
        { times: 1 },
      );
    }
    if (scope.kind === "stage")
      await dialog.getByLabel("阶段说明").fill("直接在顶栏创建的测试阶段");
    await dialog.getByRole("button", { name: `新建${scope.label}`, exact: true }).click();
    if (scope.kind === "project") {
      await expect(dialog.getByRole("alert")).toContainText("项目已创建，但切换失败");
      await dialog.getByRole("button", { name: "切换到新建项目", exact: true }).click();
    }
    await expect(dialog).toHaveCount(0);
    if (scope.kind === "version") {
      const initialization = page.getByRole("dialog", { name: "版本初始化", exact: true });
      await expect(initialization).toBeVisible();
      await initialization.getByRole("button", { name: "稍后配置", exact: true }).click();
      await expect(initialization).toBeHidden();
      await expect(page.locator(".toast-card").filter({ hasText: "已进入项目版本" })).toBeVisible();
    } else {
      await expect(page.locator(".toast-card")).toContainText(`${scope.label}已创建并切换。`);
    }
    await expect(switcher.locator(scope.trigger)).toContainText(scope.name);
    if (scope.kind === "project") {
      expect(createProjectRequests).toBe(1);
      await expect(
        switcher.getByRole("button", { name: "当前项目版本", exact: true }),
      ).toBeEnabled();
      await expect(
        switcher.getByRole("button", { name: "当前测试阶段", exact: true }),
      ).toBeDisabled();
    }
  }
  expect(await page.evaluate(() => performance.getEntriesByType("navigation").length)).toBe(
    navigationEntriesBefore,
  );
  await switcher.getByRole("button", { name: "当前项目版本", exact: true }).click();
  await page.getByRole("link", { name: "执行资源配置", exact: true }).click();
  await expect(page.getByRole("heading", { name: "项目设置", exact: true })).toBeVisible();
  await expect(page.locator(".project-stage-row")).toContainText("顶栏回归测试");
  await expect(
    page
      .locator("main")
      .getByRole("button", { name: /创建项目|创建版本|创建阶段|新建项目|新建测试阶段/ }),
  ).toHaveCount(0);
});

test("homepage mirrors the designed six-card workspace and exposes global execution", async ({
  page,
}) => {
  await ensureAdministrator(page);
  await expect(page.getByRole("navigation", { name: "工作台快捷入口" })).toBeVisible();
  await expect(page.locator(".dashboard-date")).toBeVisible();
  await expect(page.locator('[aria-label="关键状态"] .dashboard-pulse')).toHaveCount(4);
  await expect(page.locator(".dashboard-focus")).toBeVisible();
  for (const heading of ["本周质量", "活动执行", "用例库", "执行机组", "失败洞察", "最近动态"]) {
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
  }
  await expect(page.locator(".quality-outcome-distribution")).toBeVisible();
  await expect(page.locator(".dashboard-library-overview")).toBeVisible();
  await expect(page.locator(".runner-capacity-overview")).toBeVisible();
  await expect(page.locator(".failure-action-strip")).toBeVisible();
  await expect(page.locator(".activity-summary-strip")).toBeVisible();
  await expect(page.getByRole("button", { name: "开始执行", exact: true })).toBeVisible();

  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
    { width: 2560, height: 1440 },
    { width: 3840, height: 2160 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/");
    const dashboardPage = page.locator(".dashboard-page");
    const sidebarRegion = page.locator(".sidebar");
    await expect(dashboardPage).toBeVisible();
    await expect(sidebarRegion).toBeVisible();
    await expect(page.locator(".dashboard-focus")).toBeVisible();
    await expect(page.locator('[aria-label="关键状态"] .dashboard-pulse')).toHaveCount(4);
    for (const donut of await page.locator(".failure-donut, .active-run-donut").all()) {
      const innerHole = await donut.evaluate((element) => {
        const style = getComputedStyle(element, "::after");
        const diameter = Math.min(parseFloat(style.width), parseFloat(style.height));
        const cornerRadii = [
          style.borderTopLeftRadius,
          style.borderTopRightRadius,
          style.borderBottomLeftRadius,
          style.borderBottomRightRadius,
        ].map((radius) =>
          radius.endsWith("%") ? (parseFloat(radius) / 100) * diameter : parseFloat(radius),
        );
        return { diameter, minimumRadius: Math.min(...cornerRadii) };
      });
      expect(
        innerHole.minimumRadius,
        "中心数字背景应为圆形，不能挡住圆环的四个斜角",
      ).toBeGreaterThanOrEqual(innerHole.diameter / 2);
    }
    const dashboard = await dashboardPage.boundingBox();
    const sidebar = await sidebarRegion.boundingBox();
    expect(dashboard).not.toBeNull();
    expect(sidebar).not.toBeNull();
    const availableWidth = viewport.width - sidebar!.width;
    // 4K 下工作台仍应占据主内容区至少 85%，不能退化成居中的窄小卡片岛。
    expect(dashboard!.width).toBeGreaterThanOrEqual(availableWidth * 0.85);
    if (viewport.width === 1024) {
      const failureCard = await page.locator(".design-failure-card").boundingBox();
      expect(failureCard).not.toBeNull();
      // 最小桌面视口下失败洞察独占一行，不能在右侧留下一个空 Bento 网格位。
      expect(failureCard!.width).toBeGreaterThanOrEqual(dashboard!.width * 0.9);
    }
    await expectUiIntegrity(page);
    await captureUi(page, "/", viewport.width);
  }

  await page.goto("/cases");
  await expect(page.getByRole("button", { name: "开始执行", exact: true })).toBeVisible();
});

test("topbar tools remain separate from execution controls across desktop widths", async ({
  page,
}) => {
  let unreadCount = 2;
  await page.route("**/api/v1/notifications/unread-count", (route) =>
    route.fulfill({ json: { count: unreadCount } }),
  );
  await ensureAdministrator(page);
  await expect(page.getByRole("button", { name: "2 条未读通知" })).toBeVisible();
  const topbar = page.getByRole("banner");
  const unreadBadge = topbar.locator(".notification-count");
  await expect(unreadBadge).toHaveCSS("border-width", "0px");
  await expect(unreadBadge).toHaveCSS("box-shadow", "none");
  await expectReadableText(unreadBadge);
  for (const width of [1024, 1180, 1181, 1280, 1500, 1501, 1536, 1920, 1024]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
    const tools = topbar.locator(".topbar-tools");
    const actions = topbar.locator(".topbar-actions");
    await expect(tools.getByRole("button", { name: "搜索配置" })).toBeVisible();
    await expect(tools.getByRole("button", { name: /通知$/ })).toBeVisible();
    await expect(actions.getByRole("button", { name: "开始执行", exact: true })).toBeVisible();
    const search = tools.getByRole("search");
    if (await search.isVisible()) {
      await captureUi(page, "/topbar-search-shortcut", width, false);
      const shortcut = search.getByRole("button", { name: "聚焦全局搜索" });
      const shortcutLayout = await shortcut.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(element);
        return {
          height: bounds.height,
          textHeight: range.getBoundingClientRect().height,
          overflows: element.scrollWidth > element.clientWidth + 1,
        };
      });
      expect(shortcutLayout.height, "search shortcut must stay compact").toBeLessThanOrEqual(32);
      expect(shortcutLayout.textHeight, "shortcut keys must stay on one line").toBeLessThanOrEqual(
        20,
      );
      expect(shortcutLayout.overflows).toBe(false);
      const input = await search.getByRole("searchbox").boundingBox();
      expect(
        input?.width,
        "expanded search must leave room to read the query",
      ).toBeGreaterThanOrEqual(80);
    }
    const toolbarGeometry = await tools.evaluate((toolbar) => {
      const bounds = toolbar.getBoundingClientRect();
      return Array.from(toolbar.querySelectorAll(".notification-shell")).map((control) => {
        const controlBounds = control.getBoundingClientRect();
        return {
          left: controlBounds.left - bounds.left,
          right: bounds.right - controlBounds.right,
        };
      });
    });
    for (const control of toolbarGeometry) {
      expect(control.left, "toolbar must reserve space for each icon").toBeGreaterThanOrEqual(0);
      expect(
        control.right,
        "toolbar icons must stay inside their allocated width",
      ).toBeGreaterThanOrEqual(0);
    }
    await expectUiIntegrity(page);
    await captureUi(page, "/topbar-controls", width, false);
  }
  await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
    await expect(unreadBadge).toHaveText("2");
    await expect(unreadBadge).toHaveCSS("border-width", "0px");
    await expect(unreadBadge).toHaveCSS("box-shadow", "none");
    await expectReadableText(unreadBadge);
    await expectUiIntegrity(page);
    await captureUi(page, "/topbar-controls-dark", width, false);
  }
  unreadCount = 128;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("button", { name: "128 条未读通知" })).toBeVisible();
  await expect(unreadBadge).toHaveAttribute("title", "128");
  await expect(unreadBadge).toHaveText("128");
  await expectUiIntegrity(page);
  await captureUi(page, "/topbar-controls-three-digit-count", 1536, false);
  unreadCount = 0;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(unreadBadge).toHaveCount(0);
  await expect(page.getByRole("button", { name: "通知", exact: true })).toBeVisible();
  const searchInput = page.getByRole("searchbox", { name: "全局搜索" });
  const shortcut = page.getByRole("button", { name: "聚焦全局搜索" });
  await shortcut.click();
  await expect(searchInput).toBeFocused();
  for (const modifier of ["Control", "Meta"]) {
    await page.keyboard.press("Tab");
    await expect(searchInput).not.toBeFocused();
    await page.keyboard.press(`${modifier}+k`);
    await expect(searchInput).toBeFocused();
  }
  const response = page.waitForResponse(
    (result) => new URL(result.url()).pathname === "/api/v1/search",
  );
  await searchInput.fill(uniqueName("shortcut-search"));
  expect((await response).ok()).toBe(true);
  await expect(page.getByRole("listbox", { name: "搜索结果" })).toHaveCount(0);
  await expect(page.getByText("没有匹配的可访问资源。", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText("没有匹配的可访问资源。", { exact: true })).not.toBeVisible();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
  });
  await page.reload();
  await expect(shortcut).toHaveText(/⌘\s*K/);
  await shortcut.click();
  await expect(searchInput).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Meta+k");
  await expect(searchInput).toBeFocused();
  await captureUi(page, "/topbar-search-shortcut-mac", 1536, false);
});

test("global execution dialog covers and centers within the whole viewport", async ({ page }) => {
  await ensureAdministrator(page);
  await page.goto("/cases");

  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
    { width: 2560, height: 1440 },
  ]) {
    await page.setViewportSize(viewport);
    await page.getByRole("button", { name: "开始执行", exact: true }).click();
    const backdrop = page.locator(".ant-modal-wrap.global-run-backdrop");
    const dialog = page.getByRole("dialog", { name: "开始执行" });
    await expect(backdrop).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(".global-run-loading")).toHaveCount(0);
    await dialog.getByRole("radio", { name: "用例任务", exact: true }).locator("..").click();

    await expectViewportDialog(backdrop, dialog, viewport);
    const insets = await dialog
      .locator(".global-run-dialog-header, .global-run-form-content, .global-run-dialog-actions")
      .evaluateAll((sections) =>
        sections.map((section) => {
          const style = getComputedStyle(section);
          return [style.paddingInlineStart, style.paddingInlineEnd];
        }),
      );
    expect(insets).toEqual([
      ["24px", "24px"],
      ["24px", "24px"],
      ["24px", "24px"],
    ]);
    expect(
      await page.evaluate(() =>
        document.elementFromPoint(8, 8)?.classList.contains("global-run-backdrop"),
      ),
    ).toBe(true);
    await dialog.getByRole("radio", { name: "倒计时执行", exact: true }).locator("..").click();
    await expect(dialog.getByLabel("倒计时分钟")).toBeVisible();
    await expect(dialog.getByLabel("倒计时秒")).toBeVisible();
    const countdown = dialog.locator(".delay-start-panel");
    await expect(countdown).toBeInViewport();
    expect(await countdown.evaluate((panel) => getComputedStyle(panel).padding)).toBe("12px");
    const startMode = dialog.getByRole("radiogroup", { name: "开始方式", exact: true });
    const startModeBounds = (await startMode.boundingBox())!;
    const countdownBounds = (await countdown.boundingBox())!;
    expect(countdownBounds.x - (startModeBounds.x + startModeBounds.width)).toBeCloseTo(12, 0);
    await captureUi(page, "/global-run-dialog-suite", viewport.width, false);
    await expectStartModeChoicesFit(dialog);

    await dialog.getByRole("radio", { name: "单个用例", exact: true }).locator("..").click();
    const adapterConfigurationField = dialog.getByLabel("单用例 Adapter Suite Name");
    await expect(adapterConfigurationField).toBeVisible();
    const environment = dialog.getByLabel("本次执行环境 IP", { exact: true });
    const adapterPanel = dialog.locator(".single-run-advanced");
    const environmentWidth = (await environment.boundingBox())!.width;
    const adapterPanelWidth = (await adapterPanel.boundingBox())!.width;
    expect(adapterPanelWidth - environmentWidth).toBeLessThanOrEqual(28);
    await expect(dialog.getByText("单用例参数覆盖")).toHaveCount(0);
    await expect(dialog.locator('[name="parameters"]')).toHaveCount(0);
    await dialog.locator(".global-run-form-content").evaluate((form) => {
      form.scrollTop = form.scrollHeight;
    });
    await expect(adapterConfigurationField).toBeInViewport();
    await expectViewportDialog(backdrop, dialog, viewport);
    await captureUi(page, "/global-run-dialog-single-case", viewport.width, false);
    await expectStartModeChoicesFit(dialog);

    if (viewport.width === 1024) {
      await dialog.getByRole("button", { name: "修改环境 IP", exact: true }).click();
      const addressDialog = page.getByRole("dialog", { name: "修改执行环境 IP", exact: true });
      await addressDialog
        .getByRole("textbox", { name: "环境 IP 1", exact: true })
        .fill("10.0.0.21");
      await addressDialog.getByRole("button", { name: "使用这些 IP", exact: true }).click();
      await expect(addressDialog).toBeHidden();
      await expect(environment).toContainText("10.0.0.21");
    }
    await page.keyboard.press("Escape");
    await expect(backdrop).toHaveCount(0);
  }
  await page.setViewportSize({ width: 1536, height: 960 });
  await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
  await page.getByRole("button", { name: "开始执行", exact: true }).click();
  const darkDialog = page.getByRole("dialog", { name: "开始执行" });
  await darkDialog.getByRole("radio", { name: "倒计时执行", exact: true }).locator("..").click();
  await darkDialog.getByRole("button", { name: "10 分钟", exact: true }).click();
  await expect(darkDialog.getByLabel("倒计时分钟")).toHaveValue("10");
  await expect(darkDialog.getByLabel("倒计时秒")).toHaveValue("0");
  await waitForUiTransitions(page);
  await expectStartModeChoicesFit(darkDialog);
  expect(
    await darkDialog.evaluate((root) =>
      Array.from(root.querySelectorAll<HTMLElement>("*"))
        .filter(
          (element) => element.scrollTop && !element.classList.contains("global-run-form-content"),
        )
        .map((element) => ({ className: element.className, scrollTop: element.scrollTop })),
    ),
    "only the form body should scroll; the dialog header and footer must stay visible",
  ).toEqual([]);
  await expect(darkDialog.getByRole("button", { name: "关闭执行弹窗" })).toBeInViewport();
  await expect(darkDialog.locator(".global-run-dialog-header")).toBeInViewport({ ratio: 1 });
  await expect(darkDialog.locator(".global-run-dialog-actions")).toBeInViewport({ ratio: 1 });
  await captureUi(page, "/global-run-dialog-countdown-dark", 1536, false);
  await darkDialog.getByRole("radio", { name: "立即执行", exact: true }).locator("..").click();
  await expect(darkDialog.locator(".delay-start-panel")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(darkDialog).not.toBeVisible();
});

async function expectStartModeChoicesFit(dialog: Locator): Promise<void> {
  const selector = dialog.getByRole("radiogroup", { name: "开始方式", exact: true });
  const overflow = await selector.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const styles = getComputedStyle(element);
    const paddingRight = Number.parseFloat(styles.paddingRight);
    const choices = Array.from(element.querySelectorAll('input[type="radio"]'));
    return choices.map((choice) => {
      const label = choice.closest("label")!;
      const choiceBounds = label.getBoundingClientRect();
      return {
        name: label.textContent,
        left: bounds.left - choiceBounds.left,
        right: choiceBounds.right - bounds.right,
        endGap: bounds.right - paddingRight - choiceBounds.right,
      };
    });
  });
  expect(overflow).toHaveLength(2);
  expect(
    overflow.at(-1)!.endGap,
    "last choice should fill the selector without a trailing background strip",
  ).toBeLessThanOrEqual(1);
  for (const choice of overflow) {
    expect(
      choice.left,
      `${choice.name} should fit inside the start-mode selector`,
    ).toBeLessThanOrEqual(1);
    expect(
      choice.right,
      `${choice.name} should fit inside the start-mode selector`,
    ).toBeLessThanOrEqual(1);
  }
}

test("project and user creation stay in centered low-frequency dialogs", async ({ page }) => {
  await ensureAdministrator(page);

  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/settings/projects");
    await expect(page.locator(".project-administration-bar > form")).toHaveCount(0);
    await page.locator(".project-picker-trigger").click();
    await page.getByRole("button", { name: "新建项目", exact: true }).click();
    const projectBackdrop = page.locator(".ant-modal-wrap.action-dialog-backdrop");
    const projectDialog = page.getByRole("dialog", { name: "新建项目" });
    await expect(projectDialog.getByLabel("项目名称")).toBeVisible();
    await expect(projectDialog.getByLabel("Slug")).toBeVisible();
    const submitProject = projectDialog.getByRole("button", { name: "新建项目", exact: true });
    const closeProject = projectDialog.getByRole("button", { name: "关闭新建项目", exact: true });
    await submitProject.focus();
    await page.keyboard.press("Tab");
    await expect(closeProject).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(projectDialog.getByLabel("项目名称")).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(closeProject).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(submitProject).toBeFocused();
    await expectViewportDialog(projectBackdrop, projectDialog, viewport);
    await captureUi(page, "/project-create-dialog", viewport.width, false);
    await page.keyboard.press("Escape");
    await expect(projectBackdrop).toHaveCount(0);

    await page.goto("/settings/access?section=users&scope=project");
    const administratorRow = page.getByRole("row").filter({ hasText: "E2E Administrator" });
    await administratorRow.getByRole("button", { name: "分配角色" }).click();
    const memberRoleBackdrop = page.locator(".ant-modal-wrap.action-dialog-backdrop");
    const memberRoleDialog = page.getByRole("dialog", {
      name: "分配用户角色",
    });
    await expect(memberRoleDialog.locator(".assigned-role-list")).toContainText("项目管理员");
    await expectViewportDialog(memberRoleBackdrop, memberRoleDialog, viewport);
    await captureUi(page, "/project-member-role-dialog", viewport.width, false);
    await page.keyboard.press("Escape");
    await expect(memberRoleBackdrop).toHaveCount(0);

    await page.goto("/settings/access?section=users");
    await page.getByRole("button", { name: "创建用户", exact: true }).click();
    const userBackdrop = page.locator(".ant-modal-wrap.action-dialog-backdrop");
    const userDialog = page.getByRole("dialog", { name: "创建本地用户" });
    await expect(userDialog.getByLabel("用户名", { exact: true })).toBeVisible();
    await expect(userDialog.getByLabel("显示名称", { exact: true })).toBeVisible();
    await expect(userDialog.getByLabel("初始密码")).toBeVisible();
    await expectViewportDialog(userBackdrop, userDialog, viewport);
    await captureUi(page, "/user-create-dialog", viewport.width, false);
    await page.keyboard.press("Escape");
    await expect(userBackdrop).toHaveCount(0);
  }
});

test("shared action dialog footers keep separate actions aligned to the right", async ({
  page,
}) => {
  await ensureAdministrator(page);
  await createUiProject(page);
  const dialogs = [
    { route: "/settings/access?section=users", trigger: "创建用户", title: "创建本地用户" },
    { route: "/settings/platform?section=accounts", trigger: "创建账号", title: "创建服务账号" },
    { route: "/case-suites", trigger: "创建任务", title: "创建用例任务" },
    { route: "/cases?tab=ddt", trigger: "继承用例", title: "从其他版本继承 DDT 用例" },
  ];
  for (const appearance of ["light", "dark"] as const) {
    if (appearance === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const [index, scenario] of dialogs.entries()) {
      await page.goto(scenario.route);
      await page.getByRole("button", { name: scenario.trigger, exact: true }).click();
      const dialog = page.getByRole("dialog", { name: scenario.title, exact: true });
      await expect(dialog).toBeVisible();
      for (const viewport of [
        { width: 1024, height: 768 },
        { width: 1536, height: 960 },
      ]) {
        await page.setViewportSize(viewport);
        await waitForUiTransitions(page);
        const layout = await dialog.locator(".action-dialog-footer").evaluate((footer) => {
          const buttons = Array.from(footer.querySelectorAll("button"));
          const bounds = buttons.map((button) => button.getBoundingClientRect());
          return {
            gaps: bounds.slice(1).map((button, index) => button.left - bounds[index]!.right),
            rightInset: footer.getBoundingClientRect().right - bounds.at(-1)!.right,
            paddingRight: Number.parseFloat(getComputedStyle(footer).paddingRight),
          };
        });
        expect(layout.gaps.length).toBeGreaterThan(0);
        expect(layout.gaps.every((gap) => gap >= 7)).toBe(true);
        expect(layout.rightInset).toBeCloseTo(layout.paddingRight, 0);
        await expectUiIntegrity(page);
        await captureUi(page, `action-footer-${index}-${appearance}`, viewport.width, false);
      }
      await dialog.getByRole("button", { name: `关闭${scenario.title}`, exact: true }).click();
      await expect(dialog).toBeHidden();
    }
  }
});

test("password controls preserve form values and keep account actions below the fields", async ({
  page,
}) => {
  await ensureAdministrator(page);
  await page.goto("/account/security");
  const form = page.locator("form", {
    has: page.getByRole("button", { name: "修改密码并重新登录" }),
  });
  const currentPassword = form.getByLabel("当前密码", { exact: true });
  const newPassword = form.getByLabel("新密码", { exact: true });
  await currentPassword.fill("Current!Password123");
  await newPassword.fill("Replacement!Password456");
  await form.getByLabel("确认新密码", { exact: true }).fill("Mismatch!Password789");
  const currentControl = currentPassword.locator("xpath=..");
  const reveal = currentControl.getByRole("button", { name: "显示", exact: true });
  await expect(reveal).toBeVisible();
  await reveal.focus();
  await page.keyboard.press("Enter");
  await expect(currentPassword).toHaveAttribute("type", "text");
  await expect(currentPassword).toHaveValue("Current!Password123");
  await currentControl.getByRole("button", { name: "隐藏", exact: true }).press("Space");
  await expect(currentPassword).toHaveAttribute("type", "password");
  expect(
    await form.evaluate((element) =>
      new FormData(element as HTMLFormElement).get("currentPassword"),
    ),
  ).toBe("Current!Password123");
  let passwordRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/auth/password") passwordRequests++;
  });
  await form.getByRole("button", { name: "修改密码并重新登录" }).click();
  await expect(form.getByRole("alert")).toContainText("两次输入的新密码不一致");
  expect(passwordRequests).toBe(0);
  await expect(currentPassword).toHaveValue("Current!Password123");
  for (const appearance of ["light", "dark"] as const) {
    if (appearance === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 960 },
    ]) {
      await page.setViewportSize(viewport);
      await waitForUiTransitions(page);
      const fieldsBottom = await form
        .locator("input")
        .evaluateAll((fields) =>
          Math.max(...fields.map((field) => field.getBoundingClientRect().bottom)),
        );
      const submit = await form.getByRole("button", { name: "修改密码并重新登录" }).boundingBox();
      expect(submit!.y).toBeGreaterThan(fieldsBottom);
      await expectUiIntegrity(page);
      await captureUi(page, `password-layout-${appearance}`, viewport.width, false);
    }
  }
  await reveal.click();
  await expect(currentPassword).toHaveAttribute("type", "text");
  await form.evaluate((element) => (element as HTMLFormElement).reset());
  await expect(currentPassword).toHaveValue("");
  await expect(currentPassword).toHaveAttribute("type", "password");
});

test("remaining low-frequency management actions expose reviewable dialogs", async ({ page }) => {
  await ensureAdministrator(page);
  await createUiProject(page);
  const viewport = { width: 1024, height: 768 };
  await page.setViewportSize(viewport);

  const dialogStates: Array<{
    route: string;
    trigger: string;
    dialog: string;
    screenshot: string;
    bottomAction?: string;
    dropdown?: string;
  }> = [
    {
      route: "/settings/webhooks",
      trigger: "新建 Webhook",
      dialog: "新建 Webhook",
      screenshot: "webhook-create-dialog",
      bottomAction: "创建端点",
    },
    {
      route: "/case-suites",
      trigger: "创建任务",
      dialog: "创建用例任务",
      screenshot: "suite-create-dialog",
      bottomAction: "创建任务",
    },
    {
      route: "/runners?section=groups",
      trigger: "创建机组",
      dialog: "新建执行机组",
      screenshot: "runner-group-create-dialog",
    },
    {
      route: "/settings/projects?section=members",
      trigger: "添加成员",
      dialog: "分配用户角色",
      screenshot: "project-member-dialog",
    },
    {
      route: "/settings/projects",
      trigger: "转移负责人",
      dialog: "转移项目负责人",
      screenshot: "project-owner-dialog",
    },
    {
      route: "/settings/projects?section=execution",
      dropdown: "当前项目版本",
      trigger: "新建项目版本",
      dialog: "新建项目版本",
      screenshot: "project-version-dialog",
    },
    {
      route: "/settings/projects?section=execution",
      dropdown: "当前测试阶段",
      trigger: "新建测试阶段",
      dialog: "新建测试阶段",
      screenshot: "test-stage-dialog",
    },
    {
      route: "/settings/access?section=users",
      trigger: "重置密码",
      dialog: "重置用户密码",
      screenshot: "user-password-dialog",
    },
    {
      route: "/settings/access?section=roles",
      trigger: "分配角色",
      dialog: "分配用户角色",
      screenshot: "role-assignment-dialog",
    },
    {
      route: "/settings/access?section=roles",
      trigger: "创建角色",
      dialog: "创建自定义角色",
      screenshot: "role-create-dialog",
    },
    {
      route: "/settings/platform?section=accounts",
      trigger: "创建账号",
      dialog: "创建服务账号",
      screenshot: "service-account-create-dialog",
      bottomAction: "创建服务账号",
    },
  ];

  for (const state of dialogStates) {
    await page.goto(state.route);
    if (state.dropdown)
      await page.getByRole("button", { name: state.dropdown, exact: true }).click();
    await page.getByRole("button", { name: state.trigger, exact: true }).click();
    const backdrop = page.locator(".ant-modal-wrap.action-dialog-backdrop");
    const dialog = page.getByRole("dialog", { name: state.dialog });
    await expect(dialog).toBeVisible();
    await expectViewportDialog(backdrop, dialog, viewport);
    await captureUi(page, `/${state.screenshot}`, viewport.width, false);
    if (state.dialog === "新建 Webhook") {
      const content = (await dialog.locator(".action-dialog-body").boundingBox())!;
      const actions = (await dialog
        .getByRole("button", { name: "创建端点", exact: true })
        .boundingBox())!;
      expect(
        content.y + content.height,
        "footer must not cover scrollable fields",
      ).toBeLessThanOrEqual(actions.y);
    }
    if (state.bottomAction) {
      await dialog.locator(".action-dialog-body").evaluate((body) => {
        body.scrollTop = body.scrollHeight;
      });
      await expect(
        dialog.getByRole("button", { name: state.bottomAction, exact: true }),
      ).toBeInViewport();
      await captureUi(page, `/${state.screenshot}-bottom`, viewport.width, false);
    }
    await page.keyboard.press("Escape");
    await expect(backdrop).toHaveCount(0);
  }
});

test("role cards keep long names and identifiers within desktop layout boundaries", async ({
  page,
}, testInfo) => {
  await ensureAdministrator(page);
  const roleName = uniqueName("ReleaseValidationRole".repeat(4));
  const created = await browserJson<{ id: string }>(page, "/api/v1/roles", {
    method: "POST",
    body: {
      key: `${uniqueName("layout-role")}-${"x".repeat(30)}`,
      name: roleName,
      scope: "project",
      permissions: ["case_suite.read"],
      description: "LongDescriptionWithoutSpaces".repeat(8),
    },
  });
  expect(created.status).toBe(201);
  await page.goto("/settings/access?section=roles");
  const card = page
    .locator(".role-card")
    .filter({ has: page.getByText(roleName, { exact: true }) });
  await expect(card).toBeVisible();
  for (const width of [1024, 1536, 1920]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
    // Card screenshots scroll the document; inspect the page before content passes under its sticky bar.
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await expectUiIntegrity(page);
    const bounds = await card.evaluate((element) => ({
      width: element.clientWidth,
      contentWidth: element.scrollWidth,
    }));
    expect(bounds.contentWidth).toBeLessThanOrEqual(bounds.width + 2);
    await card.screenshot({ path: testInfo.outputPath(`long-role-${width}.png`) });
  }
});

test("primary product and administration routes pass the shared layout guard", async ({ page }) => {
  test.setTimeout(300_000);
  await ensureAdministrator(page);
  await createUiProject(page);
  await page.emulateMedia({ reducedMotion: "reduce" });

  for (const colorMode of ["light", "dark"] as const) {
    if (colorMode === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const viewport of [
      { width: 1536, height: 1024 },
      { width: 1024, height: 768 },
    ]) {
      await page.setViewportSize(viewport);
      for (const route of primaryRoutes) {
        await page.goto(route);
        await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible();
        await expectUiIntegrity(page);
        await expect(page.locator("html")).toHaveAttribute("data-color-mode", colorMode);
        if (route === "/settings/access?section=users") {
          await expectReadableText(page.locator(".ant-menu-item-selected a").first());
          await expectReadableText(page.locator(".ant-tabs-tab-active .ant-tabs-tab-btn").first());
          await expectReadableText(
            page.getByRole("button", { name: "分配角色", exact: true }).first(),
          );
          await expectReadableText(page.getByRole("button", { name: "创建用户", exact: true }));
        }
        await captureUi(page, colorMode === "dark" ? `/dark${route}` : route, viewport.width);
      }
    }
  }
});

test("global dark appearance persists in SSR, login dialogs and public pages without external resources", async ({
  page,
  context,
  browser,
}) => {
  await ensureAdministrator(page);
  await page.goto("about:blank");
  await context.clearCookies();
  await page.goto("/");
  const appearanceToggle = page.getByRole("button", { name: "切换到深色模式", exact: true });
  await expect(appearanceToggle).toBeEnabled();
  await appearanceToggle.focus();
  await appearanceToggle.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-color-mode", "dark");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await page.reload();
  await expect(page.getByRole("button", { name: "切换到浅色模式", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "登录控制台", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "登录控制台", exact: true });
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 960 },
  ]) {
    await page.setViewportSize(viewport);
    await expectUiIntegrity(page);
    await expectDarkSurface(page.locator(".ant-modal-container"));
    await expectDarkSurface(dialog.locator(".ant-input").first());
    await captureUi(page, "/dark-login-dialog", viewport.width, false);
  }
  await dialog.getByRole("button", { name: "关闭登录控制台" }).click();
  const offlineRequests: string[] = [];
  await page.route("**/*", (route) => {
    if (new URL(route.request().url()).origin !== new URL(page.url()).origin) {
      offlineRequests.push(route.request().url());
      return route.abort();
    }
    return route.continue();
  });
  for (const route of [
    "/share/case/invalid",
    "/share/run/invalid",
    "/share/attempt-log/invalid",
    "/CaseLog",
    "/CaseLog?ExecutionId=missing",
    "/Execution",
    "/Execution?BatchId=missing",
  ]) {
    await page.goto(route);
    await expect(page.getByRole("heading", { name: "链接无效" })).toBeVisible();
    await expect(page.getByRole("button", { name: "切换到浅色模式" })).toBeVisible();
  }
  await page.getByRole("button", { name: "切换到浅色模式" }).click();
  await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
  await page.goto("/");
  await expect(page.getByRole("button", { name: "切换到深色模式" })).toBeVisible();
  expect(offlineRequests).toEqual([]);

  const serverRendered = await browser.newContext({ javaScriptEnabled: false });
  try {
    await serverRendered.addCookies([
      { name: "autoforge-color-mode", value: "dark", url: new URL(page.url()).origin },
    ]);
    const firstPaint = await serverRendered.newPage();
    await firstPaint.goto(new URL("/", page.url()).href);
    await expect(firstPaint.locator("html")).toHaveAttribute("data-color-mode", "dark");
    await expect(firstPaint.locator("html")).toHaveCSS("color-scheme", "dark");
    await expectDarkSurface(firstPaint.locator(".public-header").locator("..").first());
  } finally {
    await serverRendered.close();
  }
  await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
  await ensureAdministrator(page);
  await page.goto("/cases");
  await expect(page.locator("html")).toHaveAttribute("data-color-mode", "dark");
  await expect(page.getByRole("button", { name: "切换到浅色模式", exact: true })).toBeVisible();
  await page.locator(".project-picker-trigger").click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await expectDarkSurface(page.locator(".ant-popover-container"));
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureUi(page, "/dark-project-picker", width, false);
  }
});

async function expectDarkSurface(surface: Locator) {
  const channels = await surface.evaluate((element) =>
    getComputedStyle(element)
      .backgroundColor.match(/[\d.]+/gu)
      ?.map(Number),
  );
  expect(channels?.length).toBeGreaterThanOrEqual(3);
  expect(channels?.[3] ?? 1).toBe(1);
  expect(Math.max(...channels!.slice(0, 3))).toBeLessThan(100);
}

test("specified dense pages expose stable product controls", async ({ page }) => {
  await ensureAdministrator(page);

  await page.goto("/case-suites");
  await expect(page.locator('select[name="projectId"]')).toHaveCount(0);
  await page.locator(".project-picker-trigger").click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.getByRole("option", { name: "默认项目" }).click();

  await page.goto("/objects");
  await expect(page.getByRole("heading", { name: "TestNG JAR" })).toBeVisible();
  await expect(page.locator('select[name="projectId"]')).toHaveCount(0);

  await createUiProject(page);
  await page.goto("/insights");
  await expect(page.locator(".insight-metric-success")).toContainText("方法通过率");
  await expect(page.locator(".insight-metric-danger")).toContainText("方法失败率");
  const flakyFilter = page.locator(".insight-flaky-filter");
  await expect(flakyFilter.getByRole("combobox", { name: "指定任务" })).toBeVisible();
  await flakyFilter.locator('input[name="flakyCompletedAfter"]').fill("2026-08-01T00:00");
  await flakyFilter.locator('input[name="flakyCompletedBefore"]').fill("2026-08-24T23:59");
  await page.route(
    "**/insights?**",
    async (route) => {
      if (route.request().url().includes("flakyCompletedAfter=")) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_500));
      }
      await route.continue();
    },
    { times: 1 },
  );
  const flakySubmit = flakyFilter.locator('button[type="submit"]');
  await expect(flakySubmit).toContainText("筛选不稳定用例");
  const filtering = flakySubmit.click();
  await expect(flakySubmit).toHaveAttribute("aria-busy", "true");
  await expect(flakySubmit).toContainText("正在分析不稳定用例");
  await filtering;
  await expect(page).toHaveURL(/flakyCompletedAfter=.*flakyCompletedBefore=/u);
  await page.unroute("**/insights?**");
  await expect(page.locator(".insight-flaky-scope")).toContainText("2026");
  await page.setViewportSize({ width: 1536, height: 1024 });
  const trendCard = page.locator(".insight-trend-card");
  const failureCard = page.locator(".insight-failure-card");
  const flakyCard = page.locator(".insight-flaky-card");
  const metrics = page.locator(".insight-metrics");
  const caseOutcomeCard = page.locator(".insight-case-outcome-card");
  await Promise.all(
    [trendCard, failureCard, flakyCard, metrics, caseOutcomeCard].map((locator) =>
      expect(locator).toBeVisible(),
    ),
  );
  await expect
    .poll(async () => {
      const boxes = await Promise.all(
        [trendCard, failureCard, flakyCard, metrics, caseOutcomeCard].map((locator) =>
          locator.boundingBox(),
        ),
      );
      return boxes.every((box) => box !== null);
    })
    .toBe(true);
  const [trendBox, failureBox, flakyBox, metricsBox, caseOutcomeBox] = await Promise.all([
    trendCard.boundingBox(),
    failureCard.boundingBox(),
    flakyCard.boundingBox(),
    metrics.boundingBox(),
    caseOutcomeCard.boundingBox(),
  ]);
  expect(trendBox?.y).toBe(failureBox?.y);
  expect(flakyBox!.y).toBeGreaterThan(Math.max(trendBox!.y, failureBox!.y));
  expect(flakyBox?.y).toBe(caseOutcomeBox?.y);
  expect(Math.abs(trendBox!.height - failureBox!.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(flakyBox!.height - caseOutcomeBox!.height)).toBeLessThanOrEqual(1);
  expect(metricsBox!.y).toBeLessThan(caseOutcomeBox!.y);
  expect(trendBox!.y).toBeLessThan(caseOutcomeBox!.y);

  await trendCard.getByRole("button", { name: "查看明细" }).click();
  const trendDialog = page.getByRole("dialog", { name: "每日趋势明细" });
  await expect(trendDialog).toBeVisible();
  await expect(trendDialog.locator(".insight-data-table")).toBeVisible();
  await waitForUiTransitions(page);
  const [dialogBox, tableScrollBox, tableOverflow] = await Promise.all([
    trendDialog.boundingBox(),
    trendDialog.locator(".insight-detail-table-scroll").boundingBox(),
    trendDialog.locator(".insight-detail-table-scroll").evaluate((element) => ({
      overflowX: getComputedStyle(element).overflowX,
      overflowY: getComputedStyle(element).overflowY,
      fitsHorizontally: element.scrollWidth <= element.clientWidth,
    })),
  ]);
  expect(dialogBox!.width).toBeLessThanOrEqual(1536 - 24);
  expect(dialogBox!.width).toBeGreaterThanOrEqual(1_300);
  expect(dialogBox!.height).toBeLessThanOrEqual(1024 - 24);
  expect(tableScrollBox!.height).toBeLessThan(dialogBox!.height);
  expect(tableOverflow).toEqual({
    overflowX: "hidden",
    overflowY: "auto",
    fitsHorizontally: true,
  });
  await captureUi(page, "/insight-detail-desktop", 1536, false);
  await trendDialog.getByRole("button", { name: "关闭每日趋势明细" }).click();
  await expect(trendDialog).toHaveCount(0);

  await page.setViewportSize({ width: 1024, height: 768 });
  await waitForUiTransitions(page);
  const [compactTrendBox, compactFailureBox, compactFlakyBox, compactCaseOutcomeBox, pageHeight] =
    await Promise.all([
      trendCard.boundingBox(),
      failureCard.boundingBox(),
      flakyCard.boundingBox(),
      caseOutcomeCard.boundingBox(),
      page.evaluate(() => document.documentElement.scrollHeight),
    ]);
  expect(compactTrendBox?.y).toBe(compactFailureBox?.y);
  expect(compactFlakyBox?.y).toBe(compactCaseOutcomeBox?.y);
  expect(pageHeight).toBeLessThan(2_200);

  const detailButtons = page.getByRole("button", { name: "查看明细" });
  const detailCount = await detailButtons.count();
  for (let index = 0; index < detailCount; index += 1) {
    await detailButtons.nth(index).click();
    const activeDialog = page.getByRole("dialog");
    await expect(activeDialog).toBeVisible();
    await waitForUiTransitions(page);
    const activeDialogBox = await activeDialog.boundingBox();
    expect(activeDialogBox!.x).toBeGreaterThanOrEqual(12);
    expect(activeDialogBox!.x + activeDialogBox!.width).toBeLessThanOrEqual(1012);
    expect(activeDialogBox!.width).toBeGreaterThanOrEqual(980);
    expect(activeDialogBox!.y).toBeGreaterThanOrEqual(12);
    expect(activeDialogBox!.y + activeDialogBox!.height).toBeLessThanOrEqual(756);
    if (index === 2) {
      expect(
        activeDialogBox!.height,
        "empty insight details should fit their content instead of reserving a full-screen table",
      ).toBeLessThanOrEqual(320);
    }
    const scrollAreas = activeDialog.locator(".insight-detail-table-scroll");
    for (let areaIndex = 0; areaIndex < (await scrollAreas.count()); areaIndex += 1) {
      expect(
        await scrollAreas.nth(areaIndex).evaluate((element) => ({
          fitsHorizontally: element.scrollWidth <= element.clientWidth,
          overflowX: getComputedStyle(element).overflowX,
        })),
      ).toEqual({ fitsHorizontally: true, overflowX: "hidden" });
    }
    await captureUi(page, `/insight-detail-${index + 1}`, 1024, false);
    await activeDialog.getByRole("button", { name: /^关闭/ }).click();
    await expect(activeDialog).toHaveCount(0);
  }

  await page.goto("/runners");
  await expect(page.getByRole("heading", { name: "执行机列表" })).toBeVisible();

  await page.goto("/settings/projects?section=execution");
  await expect(page.getByRole("heading", { name: "项目设置" })).toBeVisible();
  await expect(page.locator(".project-structure-manager")).toBeVisible();
});

test("imported case selection keeps counts compact before adding to a task", async ({
  page,
}, testInfo) => {
  await ensureAdministrator(page);
  const scope = await createUiProject(page);
  const classes = Array.from(
    { length: 8 },
    (_, index) =>
      `com.example.selection.${index === 7 ? "LongCaseName".repeat(12) : `Selection${index}`}Test`,
  );
  const jar = zipSync(
    Object.fromEntries(
      classes.map((className) => [
        `${className.replaceAll(".", "/")}.class`,
        buildClassFile({
          className,
          methods: [{ name: "verify", annotations: [{ type: "Test", values: {} }] }],
        }),
      ]),
    ),
  );
  await page.goto("/cases/import");
  await selectJarForInspection(page, {
    name: "selection-layout.jar",
    mimeType: "application/java-archive",
    buffer: Buffer.from(jar),
  });
  await page.getByRole("button", { name: "扫描测试类" }).click();
  await expect(page.getByText(classes[0]!, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "确认导入" }).click();
  await expect(page.getByRole("status")).toContainText(/已导入|已返回现有用例/, {
    timeout: 60_000,
  });
  const suite = await createUiSuite(page, scope, "勾选布局验证任务");
  await page.goto("/cases");
  const pane = page.getByRole("region", { name: "用例目录工作区" });
  const checkbox = page.getByRole("checkbox", { name: "选择当前搜索结果中的全部用例" });
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
    { width: 1920, height: 1080 },
  ]) {
    await page.setViewportSize(viewport);
    const rows = pane.locator(".case-tree-case");
    await expect(rows).toHaveCount(8);
    const rowBounds = await rows.evaluateAll((elements) =>
      elements.map((element) => ({
        height: element.getBoundingClientRect().height,
        overflow: element.scrollWidth - element.clientWidth,
      })),
    );
    const directoryHeights = await pane
      .locator(".case-tree-directory > .ant-collapse > .ant-collapse-item > .ui-disclosure-header")
      .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
    const rootDirectory = pane.locator(".case-tree-directory").first();
    const nestedRows = rootDirectory.locator(
      ":scope > .ant-collapse > .ant-collapse-item > .ant-collapse-panel > .ui-disclosure-body > .case-tree-children",
    );
    await expect(nestedRows).toBeVisible();
    expect(
      await nestedRows.evaluate((branch) => getComputedStyle(branch).borderInlineStartWidth),
    ).toBe("1px");
    await pane.scrollIntoViewIfNeeded();
    await captureUi(page, "/compact-case-tree", viewport.width, false);
    expect(directoryHeights.length).toBeGreaterThan(0);
    expect(Math.max(...directoryHeights)).toBeLessThanOrEqual(32);
    expect(Math.max(...rowBounds.map((row) => row.height))).toBeLessThanOrEqual(40);
    expect(Math.max(...rowBounds.map((row) => row.overflow))).toBeLessThanOrEqual(1);
    const typicalName = rows.getByText("Selection0Test", { exact: true });
    expect(
      await typicalName.evaluate((name) => name.scrollWidth - name.clientWidth),
    ).toBeLessThanOrEqual(1);
    await pane.getByRole("button", { name: "快速预览 Selection0Test", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(
      page
        .locator(".case-inspector-header")
        .getByRole("heading", { name: "Selection0Test", exact: true }),
    ).toBeVisible();
    const folder = pane.locator(".case-tree-directory").first();
    const folderCheckbox = folder.getByRole("checkbox", { name: /^选择文件夹 com（/ });
    await folderCheckbox.check();
    await expect(folder).toHaveAttribute("data-open", "true");
    await expect(page.getByRole("status", { name: "已勾选用例的执行统计" })).toContainText(
      "已勾选 8 个用例",
    );
    await folderCheckbox.uncheck();
    if (viewport.width === 1024) {
      const folderLabel = folder.locator(
        ":scope > .ant-collapse > .ant-collapse-item > .ui-disclosure-header .ui-disclosure-label",
      );
      await folderLabel.getByText("com", { exact: true }).click();
      await expect(rows).toHaveCount(0);
      await folderLabel.getByText("com", { exact: true }).click();
      await expect(rows).toHaveCount(8);
    }
    if (viewport.width === 1536)
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    await page.getByRole("button", { name: "导入用例", exact: true }).click();
    const importDialog = page.getByRole("dialog", { name: "导入用例", exact: true });
    await expect(importDialog).toBeVisible();
    await waitForUiTransitions(page);
    await captureUi(page, "/case-list-inputs-empty", viewport.width, false);
    if (viewport.width < 1920) {
      const file = {
        name: `${"测试类路径清单-".repeat(12)}.csv`,
        mimeType: "text/csv",
        buffer: Buffer.from(`用例路径\n${classes.join("\n")}`),
      };
      if (viewport.width === 1024)
        await dropCaseListFiles(page, importDialog.locator(".ant-upload-drag, .ui-file"), [file]);
      else {
        const chooser = page.waitForEvent("filechooser");
        await importDialog.locator(".ant-upload-btn").focus();
        await page.keyboard.press("Enter");
        await (await chooser).setFiles(file);
      }
      await expect(importDialog.getByRole("status")).toContainText("共 8 条路径");
      await expect(importDialog.locator(".ui-file-name")).toHaveAttribute("title", file.name);
      if (viewport.width === 1024) {
        await dropCaseListFiles(page, importDialog.locator(".ant-upload-drag"), [file, file]);
        await expect(importDialog.getByRole("alert")).toContainText("每次只能选择一个用例清单文件");
        await expect(importDialog.getByRole("status")).toContainText("共 8 条路径");
        await dropCaseListFiles(page, importDialog.locator(".ant-upload-drag"), [
          {
            name: "unsupported.exe",
            mimeType: "application/octet-stream",
            buffer: Buffer.from("invalid"),
          },
        ]);
        await expect(importDialog.getByRole("alert")).toContainText(
          "仅支持 .xlsx、.csv、.tsv 或 .txt",
        );
        await expect(importDialog.getByRole("button", { name: "解析并预览" })).toBeDisabled();
        await dropCaseListFiles(page, importDialog.locator(".ant-upload-drag"), [file]);
        await expect(importDialog.getByRole("alert")).toBeHidden();
        await expect(importDialog.getByRole("status")).toContainText("共 8 条路径");
      }
    } else {
      await importDialog.getByLabel("粘贴用例路径").fill(classes.join("\n"));
    }
    await expectUiIntegrity(page);
    await captureUi(page, "/case-list-inputs-selected", viewport.width, false);
    await importDialog.getByRole("button", { name: "解析并预览" }).click();
    await importDialog.getByRole("button", { name: "勾选匹配用例" }).click();
    const stats = page.getByRole("status", { name: "已勾选用例的执行统计" });
    await expect(stats).toContainText("已勾选 8 个用例");
    await expect(stats).toContainText("未执行 8");
    await expect(checkbox).toBeChecked();
    await expect(page.getByRole("button", { name: "加入任务", exact: true })).toBeEnabled();
    await page.screenshot({
      path: testInfo.outputPath(`selected-cases-${viewport.width}.png`),
      fullPage: true,
    });
    await expectUiIntegrity(page);
    const [statsBox, treeBox, paneBox] = await Promise.all([
      stats.boundingBox(),
      pane.locator(".case-directory-scroll").boundingBox(),
      pane.boundingBox(),
    ]);
    expect(
      statsBox!.height,
      "selection counts must not stretch into the directory's free space",
    ).toBeLessThan(140);
    expect(treeBox!.height, "case directory remains usable after selection").toBeGreaterThan(160);
    expect(treeBox!.y).toBeGreaterThanOrEqual(statsBox!.y + statsBox!.height - 1);
    expect(treeBox!.y + treeBox!.height).toBeLessThanOrEqual(paneBox!.y + paneBox!.height);
    await checkbox.uncheck();
    await expect(stats).toHaveCount(0);
  }
  expect(
    (await browserJson<{ caseCount: number }>(page, `/api/v1/case-suites/${suite.id}`)).body
      .caseCount,
  ).toBe(0);
  const folderHeader = pane
    .locator(".case-tree-directory .ui-disclosure-header .ant-collapse-title[role='button']")
    .first();
  await folderHeader.focus();
  await expect(folderHeader).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(pane.locator(".case-tree-case")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(pane.locator(".case-tree-case")).toHaveCount(8);
  await pane.getByRole("link", { name: "查看 Selection0Test 详情", exact: true }).click();
  await expect(page).toHaveURL((url) => /^\/cases\/[^/]+$/u.test(url.pathname));
});

test("task execution shortcuts preselect the clicked task and preserve desktop layouts", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const scope = await createUiProject(page);
  const firstName = "立即执行 · 每日冒烟测试";
  const secondName = "立即执行 · 回归测试与环境恢复验证任务";
  const first = await createUiSuite(page, scope, firstName);
  const second = await createUiSuite(page, scope, secondName);
  for (const suite of [first, second]) {
    expect(
      (
        await browserJson(page, `/api/v1/case-suites/${suite.id}/pin`, {
          method: "PUT",
          body: { pinned: true },
        })
      ).status,
    ).toBe(200);
  }
  const disabled = await createUiSuite(page, scope, "停用任务");
  const archived = await createUiSuite(page, scope, "归档任务");
  for (const [suite, change] of [
    [disabled, { enabled: false }],
    [archived, { archived: true }],
  ] as const) {
    const current = await browserJson<{ revision: number }>(
      page,
      `/api/v1/case-suites/${suite.id}?view=summary`,
    );
    const updated = await browserJson(page, `/api/v1/case-suites/${suite.id}`, {
      method: "PATCH",
      body: { ...change, expectedRevision: current.body.revision },
    });
    expect(updated.status).toBe(200);
  }
  const dialog = page.getByRole("dialog", { name: "开始执行", exact: true });
  const selection = dialog.locator('select[aria-label="执行用例任务"]');
  const assertSelectedTask = async (id: string) => {
    await expect(selection).toHaveValue(id);
    await expect(dialog.getByRole("radio", { name: "用例任务", exact: true })).toBeChecked();
    await expect(dialog.getByRole("radio", { name: "立即执行", exact: true })).toBeChecked();
    // Missing resources still require editing the saved task, rather than bypassing preflight.
    await expect(dialog.getByRole("button", { name: "确认并开始执行" })).toBeDisabled();
  };
  await page.goto("/case-suites?status=archived");
  const archivedCard = page.getByRole("article", { name: "任务 归档任务", exact: true });
  await expect(
    archivedCard.getByRole("button", { name: "恢复任务 归档任务", exact: true }),
  ).toBeVisible();
  await expect(archivedCard.getByRole("button", { name: "立即执行", exact: true })).toHaveCount(0);
  for (const theme of ["light", "dark"]) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: theme, url: new URL("/", page.url()).href },
      ]);
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1280, height: 800 },
      { width: 1536, height: 960 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto("/case-suites");
      await expect(page.locator("html")).toHaveAttribute("data-color-mode", theme);
      await expect(
        page
          .getByRole("article", { name: "任务 停用任务", exact: true })
          .getByRole("button", { name: "立即执行", exact: true }),
      ).toBeDisabled();
      // Archived tasks belong to their own view; the active list must not render them.
      await expect(page.getByRole("article", { name: "任务 归档任务", exact: true })).toHaveCount(
        0,
      );
      await expectUiIntegrity(page);
      const actionGroupOffsets = await page
        .locator('.suite-card-actions, .suite-card-actions [aria-label="任务维护操作"]')
        .evaluateAll((groups) =>
          groups.map((group) => {
            const positions = Array.from(
              group.querySelectorAll(":scope > button"),
              (button) => button.getBoundingClientRect().top,
            );
            return Math.max(...positions) - Math.min(...positions);
          }),
        );
      for (const offset of actionGroupOffsets)
        expect(offset, "each task action group must stay aligned on one row").toBeLessThanOrEqual(
          1,
        );
      await captureUi(page, `task-execution-shortcuts-list-${theme}`, viewport.width, false);
      for (const { suite, name } of [
        { suite: first, name: firstName },
        { suite: second, name: secondName },
      ]) {
        const trigger = page
          .getByRole("article", { name: `任务 ${name}`, exact: true })
          .getByRole("button", { name: "立即执行", exact: true });
        await trigger.focus();
        await trigger.press("Enter");
        await assertSelectedTask(suite.id);
        // Reopening a shortcut must reset a previous single-case/countdown selection.
        await dialog.getByRole("radio", { name: "单个用例", exact: true }).locator("..").click();
        await dialog.getByRole("radio", { name: "倒计时执行", exact: true }).locator("..").click();
        await dialog.getByRole("button", { name: "关闭执行弹窗" }).click();
        await expect(dialog).toHaveCount(0);
        await expect(trigger).toBeFocused();
      }
      await page.goto(`/case-suites/${first.id}`);
      const detailTrigger = page.locator(".page-hero").getByRole("button", {
        name: "立即执行",
        exact: true,
      });
      await expect(detailTrigger).toBeEnabled();
      await expectUiIntegrity(page);
      await captureUi(page, `task-execution-shortcuts-detail-${theme}`, viewport.width, false);
      await detailTrigger.click();
      await assertSelectedTask(first.id);
      await expectUiIntegrity(page);
      await captureUi(page, `task-execution-shortcuts-dialog-${theme}`, viewport.width, false);
      await dialog.getByRole("button", { name: "关闭执行弹窗" }).click();
    }
  }
  // Opening an old detail URL must use the task's own project/version, even after switching context.
  await createUiProject(page);
  await page.goto(`/case-suites/${first.id}`);
  await page.locator(".page-hero").getByRole("button", { name: "立即执行", exact: true }).click();
  await assertSelectedTask(first.id);
  await dialog.getByRole("button", { name: "关闭执行弹窗" }).click();
  // The explicitly requested summary remains selectable when it is outside the bounded list page.
  const suiteListRoute = "**/api/v1/case-suites?limit=200*";
  await page.route(suiteListRoute, (route) => route.fulfill({ json: { items: [] } }));
  await page.locator(".page-hero").getByRole("button", { name: "立即执行", exact: true }).click();
  await assertSelectedTask(first.id);
  await dialog.getByRole("button", { name: "关闭执行弹窗" }).click();
  await page.unroute(suiteListRoute);
  // A stale button must report the current task state instead of selecting another enabled task.
  const current = await browserJson<{ revision: number }>(
    page,
    `/api/v1/case-suites/${first.id}?view=summary`,
  );
  expect(
    (
      await browserJson(page, `/api/v1/case-suites/${first.id}`, {
        method: "PATCH",
        body: { enabled: false, expectedRevision: current.body.revision },
      })
    ).status,
  ).toBe(200);
  await page.locator(".page-hero").getByRole("button", { name: "立即执行", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("该任务已停用或归档");
  await expect(selection).toHaveValue("");
  await expect(dialog.getByRole("button", { name: "确认并开始执行" })).toBeDisabled();
  await dialog.getByRole("button", { name: "关闭执行弹窗" }).click();
  await page.goto(`/case-suites/${disabled.id}`);
  await expect(
    page.locator(".page-hero").getByRole("button", { name: "立即执行", exact: true }),
  ).toBeDisabled();
  await page.goto(`/case-suites/${archived.id}`);
  await expect(
    page.locator(".page-hero").getByRole("button", { name: "立即执行", exact: true }),
  ).toBeDisabled();
});

test("execution dialog remembers the last chosen task across reopening, edits and project versions", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const scope = await createUiProject(page);
  const first = await createUiSuite(page, scope, "上次选择的任务");
  const newest = await createUiSuite(page, scope, "随后修改的任务");
  await page.goto("/case-suites");
  const open = () => page.getByRole("button", { name: "开始执行", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "开始执行", exact: true });
  const select = dialog.locator('select[aria-label="执行用例任务"]');
  await open();
  await select.selectOption(first.id);
  await dialog.getByRole("button", { name: "关闭执行弹窗" }).click();
  const current = await browserJson<{ revision: number }>(page, `/api/v1/case-suites/${newest.id}`);
  expect(
    (
      await browserJson(page, `/api/v1/case-suites/${newest.id}`, {
        method: "PATCH",
        body: { description: "最新修改不应改变执行选择", expectedRevision: current.body.revision },
      })
    ).status,
  ).toBe(200);
  await open();
  await expect(select).toHaveValue(first.id);
  await dialog.getByRole("button", { name: "关闭执行弹窗" }).click();
  await page.reload();
  await open();
  await expect(select).toHaveValue(first.id);
  await dialog.getByRole("button", { name: "关闭执行弹窗" }).click();
  const otherVersion = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${scope.projectId}/versions`,
    {
      method: "POST",
      body: { name: "独立记忆的项目版本" },
    },
  );
  expect(otherVersion.status).toBe(201);
  const versionTask = await createUiSuite(
    page,
    { ...scope, projectVersionId: otherVersion.body.id },
    "另一版本的任务",
  );
  await selectProjectContext(page, scope.projectId, otherVersion.body.id);
  await page.reload();
  await open();
  await select.selectOption(versionTask.id);
  await dialog.getByRole("button", { name: "关闭执行弹窗" }).click();
  await selectProjectContext(page, scope.projectId, scope.projectVersionId, scope.testStageId);
  await page.reload();
  await open();
  await expect(select).toHaveValue(first.id);
  await dialog.getByRole("button", { name: "关闭执行弹窗" }).click();
  const otherScope = await createUiProject(page);
  const otherTask = await createUiSuite(page, otherScope, "另一个项目的任务");
  await page.goto("/case-suites");
  await open();
  await select.selectOption(otherTask.id);
  await dialog.getByRole("button", { name: "关闭执行弹窗" }).click();
  await selectProjectContext(page, scope.projectId, scope.projectVersionId, scope.testStageId);
  await page.reload();
  await open();
  await expect(select).toHaveValue(first.id);
  await dialog.getByRole("button", { name: "关闭执行弹窗" }).click();
  const firstVersion = await browserJson<{ revision: number }>(
    page,
    `/api/v1/case-suites/${first.id}`,
  );
  expect(
    (
      await browserJson(page, `/api/v1/case-suites/${first.id}`, {
        method: "PATCH",
        body: { enabled: false, expectedRevision: firstVersion.body.revision },
      })
    ).status,
  ).toBe(200);
  await open();
  await expect(select).toHaveValue("");
  await expect(dialog).toContainText("上次选择的任务当前不可用，请重新选择可执行任务");
  await expect(dialog.getByRole("button", { name: "确认并开始执行" })).toBeDisabled();
});

test("task pass-rate bars keep their full track at zero, partial and complete values in both appearances", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const scope = await createUiProject(page);
  const suites = [];
  for (const passedRuns of [0, 1, 2]) {
    const name = `通过率 ${passedRuns * 50}% 验证任务`;
    const suite = await createUiSuite(page, scope, name);
    suites.push({ ...suite, name, passedRuns });
  }
  await createUiSuite(page, scope, "暂无执行记录的任务");
  await insertSuiteProgressFixture(process.env.AUTOFORGE_E2E_DATA_DIR!, scope, suites);
  await page.goto("/case-suites");
  const bars = page.getByRole("progressbar", { name: "近 7 天平均通过率", exact: true });
  await expect(bars).toHaveCount(3, { timeout: 30_000 });
  for (const appearance of ["light", "dark"] as const) {
    if (appearance === "dark") {
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    }
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 1024 },
    ]) {
      await page.setViewportSize(viewport);
      for (const suite of suites) {
        const card = page.getByRole("article", { name: `任务 ${suite.name}`, exact: true });
        const bar = card.getByRole("progressbar");
        await expect(bar).toHaveAttribute("aria-valuenow", String(suite.passedRuns * 50));
        await expect(card.locator(".suite-statistics dd").nth(1)).toHaveText(
          `${suite.passedRuns * 50}%`,
        );
        const geometry = await bar.evaluate((element) => {
          const root = element.getBoundingClientRect();
          const rail = element.querySelector(".ant-progress-rail")!.getBoundingClientRect();
          const track = element.querySelector(".ant-progress-track")!.getBoundingClientRect();
          return {
            topInset: rail.top - root.top,
            bottomInset: root.bottom - rail.bottom,
            height: track.height,
            fraction: track.width / rail.width,
          };
        });
        expect(geometry.topInset).toBeGreaterThanOrEqual(-0.5);
        expect(geometry.bottomInset, "任务卡片不能裁掉 Ant Design 的进度条").toBeGreaterThanOrEqual(
          -0.5,
        );
        expect(geometry.height).toBeGreaterThanOrEqual(6);
        expect(geometry.fraction).toBeCloseTo(suite.passedRuns / 2, 2);
      }
      const emptyCard = page.getByRole("article", { name: "任务 暂无执行记录的任务", exact: true });
      await expect(emptyCard).toContainText("暂无已结束执行，均值待统计");
      await expect(emptyCard.getByRole("progressbar")).toHaveCount(0);
      await expectUiIntegrity(page);
      await captureUi(page, `task-progress-${appearance}`, viewport.width);
    }
  }
});

test("configuration search keeps one scrollable result list across desktop sizes", async ({
  playwright,
  baseURL,
}, testInfo) => {
  const browser = await playwright.chromium.launch({
    ignoreDefaultArgs: ["--hide-scrollbars"],
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
  });
  try {
    const page = await browser.newPage({ baseURL: baseURL!, reducedMotion: "reduce" });
    await ensureAdministrator(page);
    for (const appearance of ["light", "dark"]) {
      await page
        .context()
        .addCookies([
          { name: "autoforge-color-mode", value: appearance, url: new URL(page.url()).origin },
        ]);
      for (const viewport of [
        { width: 2560, height: 1440 },
        { width: 1024, height: 768 },
        { width: 1536, height: 1024 },
      ]) {
        await page.setViewportSize(viewport);
        await page.goto("/settings/platform?section=configuration");
        const trigger = page.getByRole("button", { name: "搜索配置", exact: true });
        await trigger.click();
        const dialog = page.getByRole("dialog", { name: "配置搜索", exact: true });
        await expect(dialog).toBeVisible();
        await waitForUiTransitions(page);
        const results = dialog.locator(".configuration-search-results");
        await expect(results.getByRole("link")).toHaveCount(24);
        const scrollbars = await dialog.evaluate((element) => {
          const containers = [element, ...Array.from(element.querySelectorAll<HTMLElement>("*"))];
          for (let parent = element.parentElement; parent; parent = parent.parentElement)
            containers.push(parent);
          return containers.flatMap((container) => {
            const style = getComputedStyle(container);
            const vertical =
              /^(auto|scroll)$/.test(style.overflowY) &&
              container.scrollHeight > container.clientHeight + 1;
            const horizontal =
              /^(auto|scroll)$/.test(style.overflowX) &&
              container.scrollWidth > container.clientWidth + 1;
            return vertical || horizontal
              ? [{ className: container.className, vertical, horizontal }]
              : [];
          });
        });
        expect(scrollbars, `${appearance} ${viewport.width}: only results should scroll`).toEqual([
          {
            className: await results.getAttribute("class"),
            vertical: true,
            horizontal: false,
          },
        ]);
        const input = dialog.getByRole("searchbox", { name: "搜索配置项" });
        const before = await input.boundingBox();
        await results.getByRole("link").last().focus();
        await expect
          .poll(() => results.evaluate((element) => element.scrollTop))
          .toBeGreaterThan(0);
        expect(await input.boundingBox()).toEqual(before);
        await expectUiIntegrity(page);
        await page.screenshot({
          path: testInfo.outputPath(`configuration-search-${appearance}-${viewport.width}.png`),
          animations: "disabled",
        });
        await input.fill("内部访问地址");
        const match = dialog.getByRole("link", { name: /内部访问地址/ });
        await expect(match).toBeVisible();
        await match.click();
        await expect(dialog).toHaveCount(0);
        await expect(page).toHaveURL(/focus=runnerBaseUrl/);
      }
    }
  } finally {
    await browser.close();
  }
});

test("opening settings preserves page width, layout and scroll position", async ({
  playwright,
  baseURL,
}) => {
  // Headless Chromium normally hides native scrollbars, masking double compensation.
  const browser = await playwright.chromium.launch({
    ignoreDefaultArgs: ["--hide-scrollbars"],
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
  });
  try {
    const page = await browser.newPage({ baseURL: baseURL!, reducedMotion: "reduce" });
    page.setDefaultTimeout(30_000);
    await ensureAdministrator(page);
    const scrollbarWidth = await page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.cssText =
        "position:absolute;top:-9999px;width:100px;height:100px;overflow:scroll";
      document.body.append(probe);
      const width = probe.offsetWidth - probe.clientWidth;
      probe.remove();
      return width;
    });
    const geometry = () =>
      page.evaluate(() => {
        const main = document.querySelector("main")!.getBoundingClientRect();
        const topbar = document.querySelector(".topbar")!.getBoundingClientRect();
        return { mainWidth: main.width, mainX: main.x, topbarWidth: topbar.width, scrollY };
      });
    for (const appearance of ["light", "dark"]) {
      await page
        .context()
        .addCookies([
          { name: "autoforge-color-mode", value: appearance, url: new URL(page.url()).origin },
        ]);
      for (const viewport of [
        { width: 1024, height: 768 },
        { width: 1536, height: 960 },
      ]) {
        await page.setViewportSize(viewport);
        for (const route of ["/", "/insights", "/runners"]) {
          await page.goto(route);
          const trigger = page.getByRole("button", { name: "搜索配置", exact: true });
          await expect(trigger).toBeEnabled();
          // A stable gutter exists even on short pages, where clientWidth still
          // includes that empty space because there is no vertical scrollbar.
          await expect
            .poll(() => page.evaluate(() => document.documentElement.getBoundingClientRect().width))
            .toBe(viewport.width - scrollbarWidth);
          await page.evaluate(() => window.scrollTo(0, 80));
          const before = await geometry();
          await trigger.click();
          const dialog = page.getByRole("dialog", { name: "配置搜索", exact: true });
          await expect(dialog).toBeVisible();
          await expect.poll(geometry).toEqual(before);
          await expect
            .poll(() => page.evaluate(() => getComputedStyle(document.body).overflowY))
            .toBe("hidden");
          await dialog.getByRole("searchbox", { name: "搜索配置项" }).fill("并发");
          await expect(dialog.getByRole("link").first()).toBeVisible();
          await expectUiIntegrity(page);
          await captureUi(page, `settings-stable-${route}-${appearance}`, viewport.width);
          await page.keyboard.press("Escape");
          await expect(dialog).toBeHidden();
          await expect(trigger).toBeFocused();
          await expect.poll(geometry).toEqual(before);
          await expect
            .poll(() => page.evaluate(() => getComputedStyle(document.body).overflowY))
            .not.toBe("hidden");
        }
      }
    }
  } finally {
    await browser.close();
  }
});

test("populated tables keep page scrolling vertical and wide columns scrollable horizontally", async ({
  playwright,
  baseURL,
}) => {
  const browser = await playwright.chromium.launch({
    ignoreDefaultArgs: ["--hide-scrollbars"],
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
  });
  try {
    const page = await browser.newPage({ baseURL: baseURL! });
    page.setDefaultTimeout(30_000);
    await ensureAdministrator(page);
    const scope = await createUiProject(page);
    const suites = [];
    for (let index = 0; index < 8; index++) {
      const name = `滚动边界验证任务 ${index + 1}`;
      const suite = await createUiSuite(page, scope, name);
      suites.push({ ...suite, name, passedRuns: 2 });
    }
    await insertSuiteProgressFixture(process.env.AUTOFORGE_E2E_DATA_DIR!, scope, suites);
    const jar = zipSync({
      "com/example/ScrollBoundaryTest.class": buildClassFile({
        className: "com.example.ScrollBoundaryTest",
        methods: [{ name: "verify", annotations: [{ type: "Test", values: {} }] }],
      }),
    });
    await page.goto("/cases/import");
    await selectJarForInspection(page, {
      name: "scroll-boundary.jar",
      mimeType: "application/java-archive",
      buffer: Buffer.from(jar),
    });
    await page.getByRole("button", { name: "扫描测试类" }).click();
    await expect(page.getByText("com.example.ScrollBoundaryTest", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "确认导入" }).click();
    await expect(page.getByRole("status")).toContainText(/已导入|已返回现有用例/u, {
      timeout: 60_000,
    });

    for (const appearance of ["light", "dark"] as const) {
      if (appearance === "dark")
        await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
      for (const viewport of [
        { width: 1024, height: 768 },
        { width: 1536, height: 960 },
        { width: 1920, height: 1080 },
      ]) {
        await page.setViewportSize(viewport);
        for (const route of ["/execution-records", "/audit", "/objects"]) {
          await page.goto(route);
          const tables = page.locator(".table-scroll");
          await expect(tables.first()).toBeVisible();
          if (route === "/execution-records")
            await expect(page.locator(".execution-records-table tbody tr")).toHaveCount(8);
          if (route === "/objects")
            await expect(
              page.locator(".source-list-table").getByText("scroll-boundary.jar", { exact: true }),
            ).toBeVisible();
          if (route === "/objects") {
            for (const card of await page.locator(".management-table-card").all()) {
              const cardBox = (await card.boundingBox())!;
              const tableBox = (await card.locator(".table-scroll").boundingBox())!;
              const searchBox = (await card.locator("form").boundingBox())!;
              expect(
                tableBox.x - cardBox.x,
                "table needs an inset from the card edge",
              ).toBeGreaterThanOrEqual(16);
              expect(
                cardBox.x + cardBox.width - tableBox.x - tableBox.width,
              ).toBeGreaterThanOrEqual(16);
              expect(Math.abs(searchBox.x - tableBox.x)).toBeLessThanOrEqual(1);
            }
          }
          for (const table of await tables.all()) {
            const bounds = await table.evaluate((element: HTMLElement) => {
              const content = element.querySelector("table")!;
              const style = getComputedStyle(element);
              return {
                contentWidth: content.getBoundingClientRect().width,
                availableWidth: element.clientWidth,
                scrollWidth: element.scrollWidth,
                scrollbarHeight:
                  element.offsetHeight -
                  element.clientHeight -
                  parseFloat(style.borderTopWidth) -
                  parseFloat(style.borderBottomWidth),
              };
            });
            if (bounds.contentWidth <= bounds.availableWidth) {
              expect(bounds.scrollWidth, `${route}: fitting content must not create overflow`).toBe(
                bounds.availableWidth,
              );
              expect(bounds.scrollbarHeight, `${route}: no unnecessary horizontal scrollbar`).toBe(
                0,
              );
            }
            await expect
              .poll(
                () => table.evaluate((element) => element.scrollHeight - element.clientHeight),
                {
                  message: `${route} must not have an inner vertical scrollbar`,
                },
              )
              .toBe(0);
          }
          if (viewport.width === 1024 && route !== "/audit") {
            const horizontalRange = await tables.first().evaluate((element) => {
              element.scrollLeft = element.scrollWidth;
              return element.scrollLeft;
            });
            expect(horizontalRange, "wide columns must remain reachable").toBeGreaterThan(0);
            await tables.first().evaluate((element) => {
              element.scrollLeft = 0;
            });
          }
          if (viewport.width === 1024 && route === "/execution-records") {
            const handle = page.getByRole("separator", { name: "调整“操作”列宽" });
            const initialWidth = Number(await handle.getAttribute("aria-valuenow"));
            const minimumWidth = Number(await handle.getAttribute("aria-valuemin"));
            const draggedWidth = Math.max(minimumWidth, initialWidth - 10);
            await handle.press("ArrowRight");
            await expect(handle).toHaveAttribute("aria-valuenow", String(initialWidth + 20));
            const box = (await handle.boundingBox())!;
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await page.mouse.down();
            await page.mouse.move(box.x + box.width / 2 - 30, box.y + box.height / 2);
            await page.mouse.up();
            await expect(handle).toHaveAttribute("aria-valuenow", String(draggedWidth));
            await page.reload();
            await expect(handle).toHaveAttribute("aria-valuenow", String(draggedWidth));
            await page.getByRole("button", { name: "重置列宽", exact: true }).click();
            await expect(handle).toHaveAttribute("aria-valuenow", String(initialWidth));
          }
          await expectUiIntegrity(page);
          await tables.first().scrollIntoViewIfNeeded();
          await captureUi(page, `table-scroll-${route}-${appearance}`, viewport.width, false);
          if (route !== "/objects") {
            await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
            const pageScroll = await page.evaluate(() => ({
              available: document.documentElement.scrollHeight - window.innerHeight,
              actual: window.scrollY,
            }));
            if (pageScroll.available > 0) expect(pageScroll.actual).toBeGreaterThan(0);
            await expect(tables.first()).toHaveJSProperty("scrollTop", 0);
          }
        }
      }
    }
  } finally {
    await browser.close();
  }
});

test("populated webhook cards contain long names and keep adjacent actions reachable", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const scope = await createUiProject(page);
  const longName = "WalletPaymentRegressionCompletionNotification".repeat(2);
  for (const name of [longName, "每日回归完成通知"]) {
    const response = await browserJson(page, "/api/v1/webhooks", {
      method: "POST",
      body: {
        projectId: scope.projectId,
        name,
        description: "NotificationDescriptionWithoutSeparators".repeat(8),
        targetUrl: "http://127.0.0.1:9/notifications/wallet-payment-regression-completed",
        method: "POST",
        bodyTemplate: '{"status":"{{batch.displayStatus}}"}',
        enabled: false,
      },
    });
    expect(response.status).toBe(201);
  }
  for (const appearance of ["light", "dark"] as const) {
    await page.goto("/settings/webhooks");
    if (appearance === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: 960 });
      const cards = page.locator(".webhook-endpoint-card");
      await expect(cards).toHaveCount(2);
      for (const card of await cards.all()) {
        const overflow = await card.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          return Math.max(
            ...Array.from(element.querySelectorAll("h3, p, code, button")).map(
              (child) => child.getBoundingClientRect().right - bounds.right,
            ),
          );
        });
        expect(
          overflow,
          "card text and actions must stay inside their own card",
        ).toBeLessThanOrEqual(0);
      }
      await expectUiIntegrity(page);
      await captureUi(page, `webhooks-populated-${appearance}`, width);
    }
    await page
      .locator(".webhook-endpoint-card")
      .first()
      .getByRole("button", { name: "编辑", exact: true })
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("textbox", { name: "名称", exact: true })).toHaveValue(longName);
    await dialog.getByRole("button", { name: /^关闭/u }).click();
  }
});

test("task webhook choices contain long names and preserve saved selections", async ({ page }) => {
  await ensureAdministrator(page);
  const scope = await createUiProject(page);
  const suite = await createUiSuite(page, scope, uniqueName("webhook-choice-layout"));
  await page.goto(`/case-suites/${suite.id}`);
  const card = page.locator(".case-suite-webhooks-card");
  await expect(card.getByText("暂无可绑定端点", { exact: true })).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await card.scrollIntoViewIfNeeded();
    await expectUiIntegrity(page);
    await captureUi(page, "task-webhooks-empty", width, false);
  }
  const longName = "WalletPaymentRegressionCompletionNotification".repeat(2);
  const endpoint = await browserJson<{ id: string }>(page, "/api/v1/webhooks", {
    method: "POST",
    body: {
      projectId: scope.projectId,
      name: longName,
      targetUrl: `http://127.0.0.1:9/${"completion-callback-without-spaces".repeat(8)}`,
      method: "POST",
      bodyTemplate: '{"status":"{{batch.displayStatus}}"}',
      enabled: true,
    },
  });
  expect(endpoint.status).toBe(201);
  const disabledEndpoint = await browserJson(page, "/api/v1/webhooks", {
    method: "POST",
    body: {
      projectId: scope.projectId,
      name: "停用的通知端点",
      targetUrl: "http://127.0.0.1:9/disabled",
      method: "GET",
      enabled: false,
    },
  });
  expect(disabledEndpoint.status).toBe(201);
  await page.reload();
  const choice = card.getByRole("checkbox", { name: new RegExp(longName) });
  await expect(card.getByRole("checkbox", { name: /停用的通知端点/ })).toBeDisabled();
  for (const appearance of ["light", "dark"] as const) {
    if (appearance === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 960 },
    ]) {
      await page.setViewportSize(viewport);
      await card.scrollIntoViewIfNeeded();
      await waitForUiTransitions(page);
      await expectUiIntegrity(page);
      await captureUi(page, `task-webhooks-${appearance}`, viewport.width, false);
    }
  }
  // The entire named option, not only the small checkbox, must toggle the binding.
  await card.getByText(longName, { exact: true }).click();
  await expect(choice).toBeChecked();
  await card.getByRole("button", { name: "保存通知绑定" }).click();
  await expect(page.getByText("Webhook 绑定已保存。", { exact: true })).toBeVisible();
  await page.reload();
  await expect(choice).toBeChecked();
  const binding = await browserJson<{ webhookIds: string[] }>(
    page,
    `/api/v1/case-suites/${suite.id}/webhooks`,
  );
  expect(binding.body.webhookIds).toEqual([endpoint.body.id]);
  await expect(choice).toBeEnabled();
  await choice.focus();
  await choice.press("Space");
  await expect(choice).not.toBeChecked();
  await card.getByRole("button", { name: "保存通知绑定" }).click();
  await expect(card.getByText("当前配置已保存", { exact: true })).toBeVisible();
  await page.reload();
  await expect(choice).not.toBeChecked();
});

test("populated service accounts wrap long names without pushing token actions offscreen", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const name = uniqueName("ReleaseValidationServiceAccountWithoutBreak".repeat(2));
  const response = await browserJson<{ id: string }>(page, "/api/v1/service-accounts", {
    method: "POST",
    body: {
      name,
      description: "ServiceAccountDescriptionWithoutSeparators".repeat(8),
      systemPermissions: ["case.read"],
    },
  });
  expect(response.status).toBe(201);
  const tokenName = "WalletRegressionTokenWithoutSeparators".repeat(3);
  const issued = await browserJson(page, `/api/v1/service-accounts/${response.body.id}/tokens`, {
    method: "POST",
    body: {
      name: tokenName,
      scopes: ["case.read"],
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    },
  });
  expect(issued.status).toBe(201);
  await page.goto("/settings/platform?section=accounts");
  await page.getByRole("searchbox", { name: "搜索账号", exact: true }).fill(name);
  await page.getByRole("button", { name: "搜索", exact: true }).click();
  const account = page.locator(".service-account-list > article").filter({ hasText: name });
  for (const appearance of ["light", "dark"] as const) {
    if (appearance === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: 960 });
      await expect(account).toBeVisible();
      await expectUiIntegrity(page);
      await account.getByRole("button", { name: "令牌", exact: true }).click();
      await expect(account.locator(".token-row")).toContainText(tokenName);
      await expectUiIntegrity(page);
      await captureUi(page, `service-accounts-populated-${appearance}`, width);
    }
    await account.getByRole("button", { name: "编辑账号与权限", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator('input[name="name"]')).toHaveValue(name);
    await dialog.getByRole("button", { name: /^关闭/u }).click();
  }
});

test("runner facts align across different update actions and record filters keep actions together", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const prefix = uniqueName("aligned-runner");
  for (const agentVersion of ["0.1.0", "999.0.0"]) {
    const response = await page.request.post("/api/v1/runner-agents/register", {
      headers: { authorization: `Bearer ${freshRunnerBootstrapToken()}` },
      data: {
        schemaVersion: 1,
        name: `${prefix}-${agentVersion}`,
        labels: [],
        capabilities: [],
        maxConcurrency: 4,
        os: "linux",
        architecture: "amd64",
        agentVersion,
        protocolVersion: 1,
        terminalEnabled: false,
      },
    });
    expect(response.status()).toBe(201);
  }
  await page.goto(`/runners?query=${encodeURIComponent(prefix)}`);
  const rows = page.locator(".runner-list-item").filter({ hasText: prefix });
  await expect(rows).toHaveCount(2);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    const positions = await rows.locator(".runner-list-facts").evaluateAll((elements) =>
      elements.map((element) => {
        const { left, width } = element.getBoundingClientRect();
        return { left, width };
      }),
    );
    expect(Math.abs(positions[0]!.left - positions[1]!.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(positions[0]!.width - positions[1]!.width)).toBeLessThanOrEqual(1);
    await expectUiIntegrity(page);
    await captureUi(page, "runner-aligned-facts", width);
  }
  await page.goto("/execution-records");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    const submit = await page.getByRole("button", { name: "筛选记录", exact: true }).boundingBox();
    const reset = await page.getByRole("link", { name: "重置筛选", exact: true }).boundingBox();
    expect(Math.abs(submit!.y - reset!.y)).toBeLessThanOrEqual(1);
    await expectUiIntegrity(page);
    await captureUi(page, "record-filter-actions", width);
  }
});

async function createUiProject(page: Page, projectInput?: { name: string; slug: string }) {
  const name = uniqueName("ui-selection");
  const project = await browserJson<{ id: string }>(page, "/api/v1/projects", {
    method: "POST",
    body: projectInput ?? { name, slug: name },
  });
  expect(project.status).toBe(201);
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${project.body.id}/versions`,
    { method: "POST", body: { name: "UI 验证版本" } },
  );
  expect(version.status).toBe(201);
  const stage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${project.body.id}/versions/${version.body.id}/stages`,
    { method: "POST", body: { name: "UI 验证阶段" } },
  );
  expect(stage.status).toBe(201);
  await selectProjectContext(page, project.body.id, version.body.id, stage.body.id);
  return {
    projectId: project.body.id,
    projectVersionId: version.body.id,
    testStageId: stage.body.id,
  };
}

async function createUiSuite(
  page: Page,
  scope: { projectId: string; projectVersionId: string },
  name: string,
) {
  const result = await browserJson<{ id: string }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: { projectId: scope.projectId, projectVersionId: scope.projectVersionId, name },
  });
  expect(result.status).toBe(201);
  return result.body;
}

async function captureUi(page: Page, route: string, width: number, fullPage = true): Promise<void> {
  const screenshotDirectory = process.env.AUTOFORGE_UI_SCREENSHOT_DIR;
  if (!screenshotDirectory) return;
  await mkdir(screenshotDirectory, { recursive: true });
  const name =
    route
      .replace(/^\//, "")
      .replace(/[^a-zA-Z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "home";
  await page.screenshot({
    path: resolve(screenshotDirectory, `${width}-${name}.png`),
    fullPage,
  });
}

async function expectViewportDialog(
  backdrop: Locator,
  dialog: Locator,
  viewport: { width: number; height: number },
): Promise<void> {
  // Ant scales the dialog from its trigger during entry; verify the settled geometry.
  await waitForUiTransitions(dialog.page());
  await expect(async () => {
    const [backdropBox, dialogBox, contentWidth] = await Promise.all([
      backdrop.boundingBox(),
      dialog.boundingBox(),
      backdrop.page().evaluate(() => document.documentElement.getBoundingClientRect().width),
    ]);
    // A stable scrollbar gutter is outside the document's fixed-position containing block.
    expect(backdropBox).toEqual({ x: 0, y: 0, width: contentWidth, height: viewport.height });
    expect(dialogBox).not.toBeNull();
    expect(Math.abs(dialogBox!.x + dialogBox!.width / 2 - contentWidth / 2)).toBeLessThanOrEqual(1);
    expect(
      Math.abs(dialogBox!.y + dialogBox!.height / 2 - viewport.height / 2),
    ).toBeLessThanOrEqual(1);
  }).toPass({ timeout: 3_000 });
  // A centered dialog can be painted before Ant transfers focus from its opener.
  // Keyboard actions must target the active modal rather than a closing popover.
  await expect
    .poll(() => dialog.evaluate((element) => element.contains(document.activeElement)))
    .toBe(true);
}

test("runner dialogs remain clickable after repeated scheduling and telemetry switches", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("dialog-switch");
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
    {
      method: "POST",
      body: { name: suffix },
    },
  );
  expect(version.status).toBe(201);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  const fixture = insertBatchRunnerFixture(directory, version.body.id, suffix);
  for (const index of [0, 1, 3, 4, 5, 6, 7]) {
    insertSchedulingLogFixture(directory, fixture.batchId, `node-${index}-${suffix}`);
  }
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`/run-batches/${fixture.batchId}`);
  await selectExecutionRound(page, "初始轮次");
  await page.locator(".round-tab-toolbar").getByText("执行机", { exact: true }).click();
  const cards = page.getByRole("region", { name: "本轮执行机状态" }).locator(".runner-card");
  await expect(cards).toHaveCount(8);
  for (let cycle = 0; cycle < 3; cycle += 1) {
    for (const index of [0, 1, 3, 4, 5, 6, 7]) {
      const card = cards.nth(index);
      await card.getByRole("button", { name: "调度日志", exact: true }).click();
      const logs = page.getByRole("dialog", { name: /调度日志/ });
      await expect(logs).toBeVisible();
      await expect(logs.getByRole("log")).toContainText("调度事件 1500");
      if (cycle === 1) await logs.press("Escape");
      else await logs.getByRole("button", { name: "关闭日志终端" }).click();
      await expect(logs).not.toBeVisible();
      await card.getByRole("button", { name: /的资源监控/ }).click();
      const telemetry = page.getByRole("dialog", { name: /资源监控/ });
      await expect(telemetry).toContainText("暂无资源历史");
      await telemetry.getByRole("button", { name: /^关闭/ }).click();
      await expect(telemetry).not.toBeVisible();
    }
  }
  expect(errors).toEqual([]);
  await closeExecutionCaseDetails(page);
  await expect(page.locator(".ant-modal-wrap:visible")).toHaveCount(0);
});

test("scheduling logs bound history requests and search older message fragments on demand", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("scheduling-search");
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
    {
      method: "POST",
      body: { name: suffix },
    },
  );
  expect(version.status).toBe(201);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  const fixture = insertBatchRunnerFixture(directory, version.body.id, suffix);
  insertSchedulingLogFixture(directory, fixture.batchId, `node-0-${suffix}`);
  const requests: URL[] = [];
  page.on("request", (request) => {
    if (request.url().includes(`/run-batches/${fixture.batchId}/scheduling-events`))
      requests.push(new URL(request.url()));
  });
  await page.goto(`/run-batches/${fixture.batchId}`);
  await selectExecutionRound(page, "初始轮次");
  await page.locator(".round-tab-toolbar").getByText("执行机", { exact: true }).click();
  const node = page
    .getByRole("region", { name: "本轮执行机状态" })
    .locator(".runner-card")
    .filter({ hasText: fixture.longName });
  await node.getByRole("button", { name: "调度日志", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /调度日志/ });
  await expect(dialog.getByRole("log")).toContainText("调度事件 1500");
  expect(requests.filter((url) => url.searchParams.has("beforeId"))).toHaveLength(0);
  expect(requests).toHaveLength(1);
  expect(await dialog.locator(".scheduling-event").count()).toBeLessThan(100);
  await dialog.getByRole("log").evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(dialog.getByRole("log")).toContainText("调度事件 1001");
  await dialog.getByRole("button", { name: "返回最新", exact: true }).click();
  await expect(dialog.getByRole("log")).toContainText("调度事件 1500");
  await dialog.getByRole("button", { name: "更早日志", exact: true }).click();
  await expect(dialog).toContainText("历史浏览");
  await expect(dialog.getByRole("log")).toContainText("调度事件 501");
  await dialog.getByRole("button", { name: "返回最新", exact: true }).click();
  await expect(dialog.getByRole("log")).toContainText("调度事件 1500");
  const search = dialog.getByRole("textbox", { name: "搜索调度日志" });
  await search.fill("middle");
  expect(requests.filter((url) => url.searchParams.has("query"))).toHaveLength(0);
  await dialog.getByRole("button", { name: "搜索", exact: true }).click();
  await expect(dialog.getByRole("log")).toContainText("旧历史 MiDdLe");
  await expect(dialog.locator(".scheduling-event")).toHaveCount(3);
  const repeatSearch = page.waitForResponse(
    (response) => new URL(response.url()).searchParams.get("query") === "middle",
  );
  await dialog.getByRole("button", { name: "搜索", exact: true }).click();
  expect((await repeatSearch).status()).toBe(200);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await waitForUiTransitions(page);
    await expectUiIntegrity(page);
    await captureUi(page, "scheduling-log-search", width, false);
  }
  await search.fill("%_\\");
  await search.press("Enter");
  await expect(dialog.locator(".scheduling-event")).toHaveCount(3);
  await search.fill("does not exist");
  await search.press("Enter");
  await expect(dialog.getByRole("log")).toContainText("未找到匹配的调度日志");
  await dialog.getByRole("button", { name: "清空搜索", exact: true }).click();
  await expect(dialog.getByRole("log")).toContainText("调度事件 1500");
  await dialog.getByRole("button", { name: "关闭日志终端" }).click();
  await node.getByRole("button", { name: /的资源监控/ }).click();
  const telemetry = page.getByRole("dialog", { name: /资源监控/ });
  await expect(telemetry).toContainText("暂无资源历史");
  await telemetry.getByRole("button", { name: /^关闭/ }).click();
  await node.getByRole("button", { name: "调度日志", exact: true }).click();
  await expect(dialog.getByRole("log")).toContainText("调度事件 1500");
  await dialog.getByRole("button", { name: "关闭日志终端" }).click();
});

test("closing a pending scheduling request releases other runner dialogs and errors can retry", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("scheduling-pending");
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
    {
      method: "POST",
      body: { name: suffix },
    },
  );
  expect(version.status).toBe(201);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  const fixture = insertBatchRunnerFixture(directory, version.body.id, suffix);
  const endpoint = `**/run-batches/${fixture.batchId}/scheduling-events?*`;
  let requestStarted = false;
  await page.route(endpoint, () => {
    requestStarted = true;
  });
  await page.goto(`/run-batches/${fixture.batchId}`);
  await selectExecutionRound(page, "初始轮次");
  await page.locator(".round-tab-toolbar").getByText("执行机", { exact: true }).click();
  const cards = page.getByRole("region", { name: "本轮执行机状态" }).locator(".runner-card");
  await cards.first().getByRole("button", { name: "调度日志", exact: true }).click();
  await expect.poll(() => requestStarted).toBe(true);
  const requestCancelled = page.waitForEvent("requestfailed", {
    predicate: (request) => request.url().includes("/scheduling-events?"),
  });
  await page.getByRole("button", { name: "关闭日志终端" }).click();
  await requestCancelled;
  await expect(page.getByRole("dialog", { name: /调度日志/ })).not.toBeVisible();
  await expect(page.getByRole("dialog", { name: "用例执行明细", exact: true })).toBeVisible();
  await expect(page.locator(".ant-modal-wrap:visible")).toHaveCount(1);
  await cards
    .nth(1)
    .getByRole("button", { name: /的资源监控/ })
    .click();
  const telemetry = page.getByRole("dialog", { name: /资源监控/ });
  await expect(telemetry).toContainText("暂无资源历史");
  await telemetry.getByRole("button", { name: /^关闭/ }).click();
  await page.unroute(endpoint);
  let fail = true;
  await page.route(endpoint, async (route) => {
    await route.fulfill(
      fail
        ? { status: 503, json: { error: { code: "PLATFORM_BUSY", message: "调度日志暂时繁忙" } } }
        : { status: 200, json: { items: [] } },
    );
  });
  await cards.nth(1).getByRole("button", { name: "调度日志", exact: true }).click();
  const logs = page.getByRole("dialog", { name: /调度日志/ });
  await expect(logs).toContainText("调度日志暂时繁忙");
  fail = false;
  await logs.getByRole("button", { name: "重试", exact: true }).click();
  await expect(logs.getByRole("log")).toContainText("暂无调度日志");
  await logs.getByRole("button", { name: "关闭日志终端" }).click();
  await cards.first().getByRole("button", { name: "调度日志", exact: true }).click();
  await expect(logs.getByRole("log")).toContainText("暂无调度日志");
  await logs.press("Escape");
  await closeExecutionCaseDetails(page);
  await expect(page.locator(".ant-modal-wrap:visible")).toHaveCount(0);
});

test("case details keep long metadata, methods and expanded version snapshots within their sections", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await ensureAdministrator(page);
  const scope = await createUiProject(page);
  const className = `com.example.${"longpackage.".repeat(8)}${"PaymentCase".repeat(10)}Test`;
  const methodName = "verify" + "PaymentResult".repeat(9);
  for (const version of [1, 2]) {
    const jar = zipSync({
      "testng.xml": new TextEncoder().encode(
        `<suite name="layout"><parameter name="accountAlias" value="${"layout-read-only-".repeat(20)}"/><test name="layout"><classes><class name="${className}"/></classes></test></suite>`,
      ),
      [`${className.replaceAll(".", "/")}.class`]: buildClassFile({
        className,
        methods: [
          {
            name: methodName,
            descriptor: "(Ljava/lang/String;Ljava/util/Map;)V",
            annotations: [
              {
                type: "Test",
                values: { groups: ["regression", "long_group_".repeat(12)], priority: version },
              },
            ],
          },
        ],
      }),
    });
    await page.goto("/cases/import");
    await selectJarForInspection(page, {
      name: `detail-layout-${version}.jar`,
      mimeType: "application/java-archive",
      buffer: Buffer.from(jar),
    });
    await page.getByRole("button", { name: "扫描测试类" }).click();
    await expect(page.getByText(className, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "确认导入" }).click();
    await expect(page.getByRole("status")).toContainText(/已导入|已返回现有用例/, {
      timeout: 60_000,
    });
  }
  const definitions = await browserJson<{ items: Array<{ id: string; revision: number }> }>(
    page,
    `/api/v1/case-definitions?${new URLSearchParams({ ...scope, query: "PaymentCase" })}`,
  );
  expect(definitions.status).toBe(200);
  const definition = definitions.body.items[0]!;
  expect(definition).toBeTruthy();
  const displayName = "支付用例_" + "LongDisplayName".repeat(10);
  const update = await browserJson(page, `/api/v1/case-definitions/${definition.id}`, {
    method: "PATCH",
    body: {
      displayName,
      description: "验证长内容布局与编辑功能",
      tags: ["支付", "long-tag-".repeat(7)],
      expectedRevision: definition.revision,
    },
  });
  expect(update.status, JSON.stringify(update.body)).toBe(200);
  const restore = await browserJson(
    page,
    `/api/v1/case-definitions/${definition.id}/versions/1/restore`,
    { method: "POST" },
  );
  expect(restore.status).toBe(200);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  attachCaseDetailHistoryFixture(
    directory,
    scope.projectId,
    scope.projectVersionId,
    definition.id,
    uniqueName("detail-history"),
  );
  await page.goto(`/cases/${definition.id}`);
  await expect(page.getByRole("heading", { name: displayName, exact: true })).toBeVisible();
  await expect(page.locator(".case-definition-summary")).toContainText(
    "accountAlias=layout-read-only-",
  );
  for (const appearance of ["light", "dark"]) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: appearance, url: "http://127.0.0.1:3100" },
      ]);
    await page.reload();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await waitForUiTransitions(page);
      await captureUi(page, `case-detail-header-${appearance}`, width, false);
      const summaryColumns = await page
        .locator(".case-definition-summary .ant-descriptions-row")
        .first()
        .locator("th")
        .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
      expect(summaryColumns).toHaveLength(width === 1024 ? 2 : 4);
      expect(Math.max(...summaryColumns) - Math.min(...summaryColumns)).toBeLessThanOrEqual(1);
      const methods = page
        .locator('[data-slot="card"]')
        .filter({ has: page.getByRole("heading", { name: "测试方法（1）", exact: true }) });
      await methods.scrollIntoViewIfNeeded();
      await captureUi(page, `case-detail-methods-${appearance}`, width, false);
      expect(
        await methods
          .locator(".table-scroll")
          .evaluate((element) => element.scrollWidth - element.clientWidth),
      ).toBeLessThanOrEqual(1);
      await page.locator(".case-execution-history").scrollIntoViewIfNeeded();
      await captureUi(page, `case-detail-history-${appearance}`, width, false);
      const editor = page.locator(".case-detail-page .settings-grid-form");
      await editor.scrollIntoViewIfNeeded();
      await captureUi(page, `case-detail-editor-${appearance}`, width, false);
      const inset = await editor.evaluate((element) => {
        const card = element.closest('[data-slot="card"]')!;
        return element.getBoundingClientRect().left - card.getBoundingClientRect().left;
      });
      expect.soft(inset, "metadata fields need card padding").toBeGreaterThanOrEqual(16);
      const snapshot = page.getByText("查看快照与相邻差异", { exact: true }).first();
      if (width === 1024) await snapshot.click();
      await snapshot.scrollIntoViewIfNeeded();
      await captureUi(page, `case-detail-version-snapshot-${appearance}`, width, false);
      await expectUiIntegrity(page);
      expect
        .soft(
          await page
            .locator(".version-snapshot-details:visible")
            .first()
            .evaluate((element) => {
              const area = element.closest(".table-scroll")!;
              return area.scrollWidth - area.clientWidth;
            }),
          "expanded snapshots must not widen the version table",
        )
        .toBeLessThanOrEqual(1);
    }
  }
  await page.getByLabel("标签（逗号分隔）").fill("layout, regression");
  await page.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(page.getByText("用例已更新。", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("标签（逗号分隔）")).toHaveValue("layout, regression");
  await page.getByRole("button", { name: "匿名分享", exact: true }).click();
  await expect(page.getByRole("link", { name: "在新窗口打开永久分享链接" })).toBeVisible();
  await page.goto(`/cases?${new URLSearchParams(scope)}`);
  await page.getByLabel("页内搜索用例").fill("PaymentCase");
  await page.getByRole("button", { name: `快速预览 ${displayName}`, exact: true }).click();
  const inspector = page.locator(".case-inspector-pane");
  await expect(inspector.locator(".case-definition-summary")).toContainText("layout、regression");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await inspector.scrollIntoViewIfNeeded();
    await waitForUiTransitions(page);
    await expectUiIntegrity(page);
    await captureUi(page, "case-detail-inspector", width, false);
  }
  expect(pageErrors).toEqual([]);
});

test("execution case actions stay on one line in console and shared details", async ({
  page,
  browser,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("case-actions");
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
    { method: "POST", body: { name: suffix } },
  );
  expect(version.status).toBe(201);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("AUTOFORGE_E2E_DATA_DIR is required");
  const fixture = insertFailureAnalysisFixture(directory, version.body.id, suffix);
  const database = new DatabaseSync(resolve(directory, "db", "autoforge.sqlite"));
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    database
      .prepare(
        "UPDATE run_attempts SET testng_result_json=? WHERE execution_run_id IN (SELECT id FROM execution_runs WHERE batch_id=?)",
      )
      .run(
        JSON.stringify({
          total: 1,
          passed: 0,
          failed: 1,
          skipped: 0,
          configurationFailures: 0,
          detailsTruncated: true,
          suites: [],
        }),
        fixture.batchId,
      );
  } finally {
    database.close();
  }
  const share = await browserJson<{ shareUrl: string }>(
    page,
    `/api/v1/run-batches/${fixture.batchId}/share`,
    { method: "POST" },
  );
  expect(share.status).toBe(200);
  const anonymousContext = await browser.newContext();
  try {
    const anonymousPage = await anonymousContext.newPage();
    for (const [target, url, access, buttonCount] of [
      [page, `/run-batches/${fixture.batchId}`, "console", 3],
      [anonymousPage, share.body.shareUrl, "public", 2],
    ] as const) {
      await target.goto(url);
      await openExecutionCaseDetails(target);
      await expect(target.locator(".round-row-actions")).toHaveCount(5);
      for (const appearance of ["light", "dark"]) {
        await target
          .context()
          .addCookies([
            { name: "autoforge-color-mode", value: appearance, url: "http://127.0.0.1:3100" },
          ]);
        await target.reload();
        await openExecutionCaseDetails(target);
        for (const width of [1024, 1536]) {
          await target.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
          for (const round of ["初始轮次", "全部轮次"]) {
            const roundSelector = target.getByRole("button", { name: round, exact: true });
            await selectExecutionRound(target, round);
            // Both scopes have five rows; count alone can still observe the previous scope.
            await expect(roundSelector).toHaveAttribute("aria-current", "true");
            const actions = target.locator(".round-row-actions");
            await expect(actions).toHaveCount(5);
            await actions.first().evaluate((element) => {
              element.scrollIntoView({
                block: "nearest",
                inline: "nearest",
                behavior: "instant",
              });
            });
            await waitForUiTransitions(target);
            await captureUi(
              target,
              `case-actions-${access}-${appearance}-${round === "全部轮次" ? "all" : "initial"}`,
              width,
              false,
            );
            const layouts = await actions.evaluateAll((groups) =>
              groups.map((group) => {
                const buttons = Array.from(group.querySelectorAll("button, a")).map((button) => {
                  const { top, left, right, width } = button.getBoundingClientRect();
                  return { top, left, right, width };
                });
                const bounds = group.getBoundingClientRect();
                return {
                  count: buttons.length,
                  heightDifference:
                    Math.max(...buttons.map((button) => button.top)) -
                    Math.min(...buttons.map((button) => button.top)),
                  overflow: Math.max(...buttons.map((button) => button.right)) - bounds.right,
                  groupWidth: bounds.width,
                  buttonWidths: buttons.map((button) => button.width),
                };
              }),
            );
            for (const layout of layouts) {
              expect(layout.count).toBe(buttonCount);
              expect.soft(layout.heightDifference, JSON.stringify(layout)).toBeLessThanOrEqual(1);
              expect.soft(layout.overflow, JSON.stringify(layout)).toBeLessThanOrEqual(1);
            }
            await expectUiIntegrity(target);
          }
        }
      }
      const detail = target
        .locator(".round-row-actions")
        .first()
        .getByRole("button", { name: "详情", exact: true });
      await detail.click();
      await expect(target.locator(".testng-results")).toBeVisible();
      await target.getByRole("dialog", { name: "结构化执行详情", exact: true }).press("Escape");
      await expect(target.locator(".testng-results")).toHaveCount(0);
    }
    await page
      .locator(".round-row-actions")
      .first()
      .getByRole("button", { name: "查看日志", exact: true })
      .click();
    await expect(page.getByRole("dialog", { name: /^执行日志 ·/ })).toBeVisible();
    await page.getByRole("dialog", { name: /^执行日志 ·/ }).press("Escape");
    await expect(page.getByRole("dialog", { name: /^执行日志 ·/ })).toHaveCount(0);
  } finally {
    await anonymousContext.close();
  }
});

test("execution records keep their first visible column layout during hydration and navigation", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await ensureAdministrator(page);
  const scope = await createUiProject(page);
  const suite = await createUiSuite(page, scope, "首屏布局验证任务");
  await insertSuiteProgressFixture(process.env.AUTOFORGE_E2E_DATA_DIR!, scope, [
    { ...suite, name: "首屏布局验证任务", passedRuns: 0 },
  ]);
  await page.addInitScript(() => {
    const samples: number[][] = [];
    const deadline = performance.now() + 15_000;
    function sample() {
      const table = document.querySelector<HTMLElement>(".execution-records-table");
      if (table?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
        const widths = Array.from(
          table.querySelectorAll("thead th"),
          (cell) => cell.getBoundingClientRect().width,
        );
        if (JSON.stringify(widths) !== JSON.stringify(samples.at(-1))) samples.push(widths);
      }
      if (performance.now() < deadline) requestAnimationFrame(sample);
    }
    Object.assign(window, { executionRecordPaints: samples });
    requestAnimationFrame(sample);
  });
  const readPaints = () =>
    page.evaluate(
      () => (window as typeof window & { executionRecordPaints: number[][] }).executionRecordPaints,
    );
  async function expectStablePaints() {
    await expect(page.getByRole("separator", { name: "调整“操作”列宽" })).toBeVisible();
    await waitForUiTransitions(page);
    const samples = await readPaints();
    expect(samples.length).toBeGreaterThan(0);
    const finalWidths = await page
      .locator(".execution-records-table thead th")
      .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
    for (const sample of samples) {
      expect(sample).toHaveLength(finalWidths.length);
      sample.forEach((width, index) =>
        expect(Math.abs(width - finalWidths[index]!)).toBeLessThan(1),
      );
    }
  }
  await page.goto("/execution-records");
  await expect(page.getByRole("button", { name: "开始分析", exact: true })).toBeVisible();
  for (const appearance of ["light", "dark"]) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: appearance, url: "http://127.0.0.1:3100" },
      ]);
    for (const { width, savedWidths } of [
      { width: 1024, savedWidths: true },
      { width: 2560, savedWidths: false },
      { width: 2560, savedWidths: true },
    ]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page.evaluate((saved) => {
        const key = "autoforge.execution-records.column-widths.v1";
        if (saved)
          localStorage.setItem(key, JSON.stringify({ suite: 320, total: 140, actions: 190 }));
        else localStorage.removeItem(key);
      }, savedWidths);
      const scenario = `${appearance}-${savedWidths ? "saved" : "automatic"}`;
      let releaseScripts!: () => void;
      const scriptsReady = new Promise<void>((resolve) => {
        releaseScripts = resolve;
      });
      const delayScripts = async (route: import("@playwright/test").Route) => {
        await scriptsReady;
        await route.continue();
      };
      await page.route(/\/_next\/static\/.*\.js(?:\?|$)/, delayScripts);
      try {
        await page.goto("/execution-records", { waitUntil: "commit" });
        await expect(page.locator(".execution-records-table")).toBeAttached();
        await expect(page.locator(".resizable-table-scroll")).toHaveAttribute("aria-busy", "true");
        await expect(
          page.getByRole("status").filter({ hasText: "正在加载执行记录表格…" }),
        ).toBeVisible();
        // Hold hydration until the server-rendered state has had a chance to paint.
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            }),
        );
        await captureUi(page, `record-first-paint-${scenario}`, width, false);
      } finally {
        releaseScripts();
        await page.waitForLoadState("load");
        await page.unroute(/\/_next\/static\/.*\.js(?:\?|$)/, delayScripts);
      }
      await expectStablePaints();
      await captureUi(page, `record-hydrated-${scenario}`, width, false);
      await expectUiIntegrity(page);
      await page
        .getByRole("navigation", { name: "主导航" })
        .getByRole("link", { name: "用例任务", exact: true })
        .click();
      await expect(page).toHaveURL(/\/case-suites/);
      await page.evaluate(() => {
        (
          window as typeof window & { executionRecordPaints: number[][] }
        ).executionRecordPaints.length = 0;
      });
      await page
        .getByRole("navigation", { name: "主导航" })
        .getByRole("link", { name: "执行记录", exact: true })
        .click();
      await expect(page).toHaveURL(/\/execution-records/);
      await expectStablePaints();
    }
  }
  expect(pageErrors).toEqual([]);
});

test("execution record actions stay on one line after sharing and resizing saved columns", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await ensureAdministrator(page);
  const scope = await createUiProject(page);
  const suites = [];
  for (let index = 0; index < 5; index++) {
    const name = `操作布局任务 ${index + 1}`;
    const suite = await createUiSuite(page, scope, name);
    suites.push({ ...suite, name, passedRuns: index === 4 ? 0 : 2 });
  }
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR!;
  await insertSuiteProgressFixture(directory, scope, suites);
  const database = new DatabaseSync(resolve(directory, "db", "autoforge.sqlite"));
  try {
    database.exec("PRAGMA busy_timeout=5000");
    database.exec("BEGIN IMMEDIATE");
    // A queued batch must contain unfinished work. The lifecycle sweep correctly
    // settles a batch whose cases are all terminal, even if its header says queued.
    database
      .prepare(
        `UPDATE execution_runs SET status='queued',terminal_outcome=NULL
         WHERE batch_id IN (SELECT id FROM run_batches WHERE suite_id=?)`,
      )
      .run(suites[0]!.id);
    database
      .prepare("UPDATE run_batches SET status='queued',scheduled_for=? WHERE suite_id=?")
      .run(new Date(Date.now() + 86_400_000).toISOString(), suites[0]!.id);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close();
  }
  await page.goto("/execution-records");
  const widthKey = "autoforge.execution-records.column-widths.v1";
  await page.evaluate(
    (key) => localStorage.setItem(key, JSON.stringify({ actions: 190 })),
    widthKey,
  );
  const groups = page.locator(".execution-record-row-actions");
  const failedRow = page
    .locator(".execution-records-table tbody tr")
    .filter({ hasText: suites[4]!.name });
  const handle = page.getByRole("separator", { name: "调整“操作”列宽" });
  async function expectSingleLine() {
    await expect(groups).toHaveCount(5);
    await expect
      .poll(() =>
        groups.evaluateAll((elements) =>
          elements.every((element) => {
            const buttons = Array.from(element.querySelectorAll("button, a")).map((button) =>
              button.getBoundingClientRect(),
            );
            const cell = element.closest("td")!;
            const cellBounds = cell.getBoundingClientRect();
            const inset = parseFloat(getComputedStyle(cell).paddingRight);
            return (
              Math.max(...buttons.map((button) => button.top)) -
                Math.min(...buttons.map((button) => button.top)) <=
                1 &&
              Math.max(...buttons.map((button) => button.right)) <= cellBounds.right - inset + 1
            );
          }),
        ),
      )
      .toBe(true);
  }
  for (const appearance of ["light", "dark"]) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: appearance, url: "http://127.0.0.1:3100" },
      ]);
    for (const width of [1024, 1536, 2560]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page.reload();
      await expect(failedRow.getByRole("button", { name: "开始分析", exact: true })).toBeVisible();
      const headers = page.locator(".execution-records-table thead th");
      if (width === 2560) {
        await expect
          .poll(
            async () => {
              const taskWidth = await headers
                .nth(1)
                .evaluate((cell) => cell.getBoundingClientRect().width);
              const containerWidth = await page
                .locator(".resizable-table-scroll")
                .evaluate((container) => container.clientWidth);
              return taskWidth / containerWidth;
            },
            { message: "The task column must not absorb the whole desktop's spare width." },
          )
          .toBeLessThan(0.25);
      }
      const totalIndex = (await headers.allTextContents()).findIndex((label) =>
        label.includes("用例总数"),
      );
      expect(totalIndex).toBeGreaterThan(1);
      await expect(failedRow.locator("td").nth(totalIndex)).toHaveText("2");
      const totalHandle = page.getByRole("separator", { name: "调整“用例总数”列宽" });
      await totalHandle.press("ArrowRight");
      const totalWidth = await totalHandle.getAttribute("aria-valuenow");
      await page.reload();
      await expect(totalHandle).toHaveAttribute("aria-valuenow", totalWidth!);
      await totalHandle.press("Home");
      expect(
        await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}").total, widthKey),
      ).toBeUndefined();
      await groups.first().scrollIntoViewIfNeeded();
      await waitForUiTransitions(page);
      await captureUi(page, `record-actions-${appearance}`, width, false);
      await expectSingleLine();
      const widthBeforeSharing = Number(await handle.getAttribute("aria-valuenow"));
      await failedRow.getByRole("button", { name: /生成批次/ }).click();
      await expect(failedRow.getByRole("link", { name: /打开批次/ })).toBeVisible();
      await expectSingleLine();
      // Compact share controls may already fit; only widen when their minimum requires it.
      await expect
        .poll(async () => Number(await handle.getAttribute("aria-valuenow")))
        .toBeGreaterThanOrEqual(widthBeforeSharing);
      for (let index = 0; index < 15; index++) await handle.press("ArrowLeft");
      await expectSingleLine();
      await expect(handle).toHaveAttribute(
        "aria-valuenow",
        (await handle.getAttribute("aria-valuemin"))!,
      );
      await handle.press("ArrowRight");
      await handle.scrollIntoViewIfNeeded();
      await handle.hover();
      const resizeHandle = (await handle.boundingBox())!;
      await page.mouse.move(
        resizeHandle.x + resizeHandle.width / 2,
        resizeHandle.y + resizeHandle.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(resizeHandle.x - 300, resizeHandle.y + resizeHandle.height / 2);
      await page.mouse.up();
      await expectSingleLine();
      await expect(handle).toHaveAttribute(
        "aria-valuenow",
        (await handle.getAttribute("aria-valuemin"))!,
      );
      await handle.press("ArrowRight");
      const resizedWidth = await handle.getAttribute("aria-valuenow");
      await failedRow.getByRole("button", { name: /复制批次/ }).click();
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(await failedRow.getByRole("link", { name: /打开批次/ }).getAttribute("href"));
      await failedRow.scrollIntoViewIfNeeded();
      await captureUi(page, `record-actions-shared-${appearance}`, width, false);
      await expectUiIntegrity(page);
      await page.reload();
      await expect(handle).toHaveAttribute("aria-valuenow", resizedWidth!);
      await page.getByRole("button", { name: "重置列宽", exact: true }).click();
      await expectSingleLine();
      await expect
        .poll(async () => {
          const configured = Number(await handle.getAttribute("aria-valuenow"));
          const actual = await failedRow
            .locator("td")
            .last()
            .evaluate((cell) => cell.getBoundingClientRect().width);
          return Math.abs(actual - configured);
        })
        .toBeLessThan(2);
      await expect
        .poll(async () => Number(await handle.getAttribute("aria-valuenow")))
        .toBeLessThan(Number(resizedWidth));
    }
  }
  const activeRow = page
    .locator(".execution-records-table tbody tr")
    .filter({ hasText: suites[0]!.name });
  await activeRow.getByRole("button", { name: "终止任务", exact: true }).click();
  const confirmation = page.getByRole("dialog");
  await expect(confirmation).toContainText("确认终止");
  await confirmation.getByRole("button", { name: "取消", exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await failedRow.getByRole("link", { name: /查看批次/ }).click();
  await expect(page).toHaveURL(/\/run-batches\//);
  expect(pageErrors).toEqual([]);
});
