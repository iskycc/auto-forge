import { openExecutionCaseDetails } from "./support/execution-details";
import { buildAssociationWorkbookFixture } from "../../packages/ddt-import/test/association-fixture";
import { parseDdtAssociationSpreadsheet } from "../../packages/ddt-import/src";
import { ddtCaseEditableData } from "../../packages/domain/src";
import { buildSrTagSpreadsheetFixture } from "../../packages/ddt-import/test/sr-tag-fixture";
import { randomUUID } from "node:crypto";
import { freshRunnerBootstrapToken } from "./support/runner-bootstrap";
import { configureTaskExecution } from "./support/task-execution";
import { associateDdtSr, setUnlinkedSrFilter } from "./support/ddt-associations";
import { expectLogCaseDetail } from "./support/log-case-detail";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { readExportedCsv, readExportedWorkbook } from "./support/export-workbook";

import { expect, test, type Locator, type Page, type Request, type Route } from "@playwright/test";
import { zipSync, unzipSync, strFromU8 } from "fflate";

import {
  buildExportWorkbook,
  parseSpreadsheet,
  parseSrTagSpreadsheet,
  readSpreadsheetWorkbook,
} from "../../packages/ddt-import/src";
import { buildClassFile } from "../../packages/testng-discovery/test/class-fixture";
import { selectJarForInspection } from "./support/jar-import";
import { dropCaseListFiles } from "./support/case-list-upload";
import {
  acceptSystemDialog,
  browserJson,
  E2E_ADMIN_USERNAME,
  E2E_ADMIN_PASSWORD,
  ensureAdministrator,
  selectProjectContext,
  uniqueName,
} from "./support/session";
import { expectReadableText, expectUiIntegrity, waitForUiTransitions } from "./support/ui-guard";
import { insertDdtImportJobFixture } from "./support/ddt-import-job-fixture";
import { insertCaseExecutionHistoryFixture } from "./support/case-execution-history-fixture";
import type { ClaimAssignmentsResponse, DdtExecutionStatistics } from "@autoforge/contracts";

test("DDT history retains each case's last executed result in interrupted tasks on detail and preview", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  const caseId = `钱包-历史-${hierarchy.suffix}`;
  await importDdtApiFixture(page, hierarchy, caseId, 1);
  const item = await browserJson<{ id: string }>(
    page,
    ddtPath(hierarchy, `cases/${encodeURIComponent(caseId)}`),
  );
  expect(item.status).toBe(200);
  const runner = await registerDdtTaskRunner(page);
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  const postgresUrl = process.env.AUTOFORGE_E2E_POSTGRES_URL;
  await insertCaseExecutionHistoryFixture({
    ...(directory ? { directory } : {}),
    ...(postgresUrl ? { postgresUrl } : {}),
    projectId: hierarchy.projectId,
    projectVersionId: hierarchy.versionId,
    caseId: item.body.id,
    caseType: "ddt",
    runnerId: runner.runnerId,
    completedCount: 7,
  });
  const api = await browserJson<{
    items: Array<{ status: string; attempts: Array<{ executionRound: number }> }>;
  }>(page, ddtPath(hierarchy, `cases/${encodeURIComponent(caseId)}/executions`));
  expect(api.status).toBe(200);
  expect(api.body.items).toHaveLength(7);
  expect(api.body.items[0]).toMatchObject({
    status: "cancelled",
    attempts: [{ executionRound: 1 }],
  });
  expect(api.body.items[2]).toMatchObject({ status: "failed", attempts: [{ executionRound: 2 }] });
  expect(api.body.items[3]).toMatchObject({
    status: "succeeded",
    attempts: [{ executionRound: 3 }],
  });
  await page.goto(
    `/cases/ddt?${new URLSearchParams({
      caseId,
      projectId: hierarchy.projectId,
      projectVersionId: hierarchy.versionId,
      testStageId: hierarchy.stageId,
    })}`,
  );
  const history = page.locator(".case-execution-history");
  const assertHistory = async () => {
    await expect(history.locator("tbody tr")).toHaveCount(7);
    await expect(history).toContainText("第 3 轮");
    await expect(history).toContainText("执行已取消");
    await expect(history).not.toContainText("隐藏历史");
    const lastFailure = history.locator("tbody tr").filter({ hasText: "已完成历史 5" });
    await expect(lastFailure).toContainText("第 2 轮");
    await expect(lastFailure).toContainText("TestNG 断言失败");
    await expect(lastFailure).not.toContainText("TestNG 通过");
  };
  await assertHistory();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await history.locator("thead").evaluate((element) => {
      element.scrollIntoView({ block: "center", behavior: "instant" });
    });
    await page.mouse.move(0, 0);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-last-history-detail-${width}`);
  }
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt&ddtView=cases");
  await page.getByRole("button", { name: `快速预览 ${caseId}`, exact: true }).click();
  await assertHistory();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await history.locator("thead").evaluate((element) => {
      element.scrollIntoView({ block: "center", behavior: "instant" });
    });
    await page.mouse.move(0, 0);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-last-history-preview-${width}`);
  }
});

test("DDT inheritance copies another version with pause, recovery and safe duplicate handling", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await ensureAdministrator(page);
  const source = await createHierarchy(page);
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${source.projectId}/versions`,
    {
      method: "POST",
      body: { name: "DDT 目标版本" },
    },
  );
  expect(version.status).toBe(201);
  const stage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${source.projectId}/versions/${version.body.id}/stages`,
    {
      method: "POST",
      body: { name: "目标验收", description: "继承目标" },
    },
  );
  expect(stage.status).toBe(201);
  const target = { ...source, versionId: version.body.id, stageId: stage.body.id };
  const rows = Array.from({ length: 70 }, (_, index) => ({
    CaseID: `COPY-${String(index).padStart(3, "0")}`,
    srNum: "COPY-SR",
    marker: "source",
  }));
  await importDdtApiFixture(page, source, "COPY-000", 0, rows);
  await importDdtApiFixture(page, target, "copy-000", 0, [
    { CaseID: "copy-000", srNum: "COPY-SR", marker: "target-kept" },
  ]);
  await selectProjectContext(page, target.projectId, target.versionId, target.stageId);
  await page.goto("/cases?tab=ddt&ddtView=cases");
  const trigger = page.getByRole("button", { name: "继承用例", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "从其他版本继承 DDT 用例", exact: true });
  await expect(dialog.getByRole("button", { name: "开始继承", exact: true })).toBeDisabled();
  await expect(
    dialog.getByLabel("来源版本").locator("option", { hasText: "DDT 目标版本" }),
  ).toHaveCount(0);
  await dialog.getByLabel("来源版本").and(dialog.locator("select")).selectOption(source.versionId);
  await dialog
    .getByLabel("来源测试阶段")
    .and(dialog.locator("select"))
    .selectOption(source.stageId);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-inheritance-ready-${width}`);
  }
  const pattern = "**/api/v1/ddt/cases/inherit?*";
  let startLabel = "开始继承";
  // Only a declared priority deferral may be retried. Every run still verifies
  // a real pause boundary and an injected failure after partial persistence.
  await expect
    .poll(
      async () => {
        if (startLabel === "继续继承")
          await expect(dialog.getByRole("alert")).toContainText("高优先级工作");
        let release!: () => void;
        const hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route(
          pattern,
          async (route) => {
            await hold;
            await route.continue();
          },
          { times: 1 },
        );
        try {
          await dialog.getByRole("button", { name: startLabel, exact: true }).click();
          await expect(dialog.getByRole("button", { name: "关闭", exact: true })).toBeDisabled();
          await dialog.getByRole("button", { name: "暂停继承", exact: true }).click();
        } finally {
          release();
        }
        await expect(dialog.getByRole("status")).toContainText("继承已暂停");
        startLabel = "继续继承";
        return dialog.getByRole("status").textContent();
      },
      { timeout: 30_000, intervals: [500, 1_000, 2_000] },
    )
    .toContain("新增 63 条 · 跳过 1 条");
  const cursors: string[] = [];
  await page.route(
    pattern,
    async (route) => {
      cursors.push(route.request().postDataJSON().cursor);
      await route.fulfill({
        status: 503,
        json: {
          error: {
            code: "PLATFORM_BUSY",
            message: "平台正在处理高优先级工作，请稍后继续继承。",
          },
        },
      });
    },
    { times: 1 },
  );
  await dialog.getByRole("button", { name: "继续继承", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("已完成部分已保留");
  await expect(dialog.getByRole("status")).toContainText("新增 63 条 · 跳过 1 条");
  expect(cursors).toEqual(["copy-063"]);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-inheritance-recovery-${width}`);
  }
  await expect
    .poll(
      async () => {
        const resume = dialog.getByRole("button", { name: "继续继承", exact: true });
        if (await resume.isVisible()) {
          await expect(dialog.getByRole("alert")).toContainText("高优先级工作");
          await resume.click();
        }
        return dialog.getByRole("status").textContent();
      },
      { timeout: 30_000, intervals: [500, 1_000, 2_000] },
    )
    .toContain("继承完成");
  await expect(dialog.getByRole("status")).toContainText("新增 69 条 · 跳过 1 条");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-inheritance-complete-${width}`);
  }
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(trigger).toBeFocused();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-inheritance-workspace-${width}`);
    const tabTops = await page
      .getByRole("tablist", { name: "DDT 功能", exact: true })
      .getByRole("tab")
      .evaluateAll((tabs) => tabs.map((tab) => tab.getBoundingClientRect().top));
    expect(Math.max(...tabTops) - Math.min(...tabTops)).toBeLessThan(2);
  }
  const existing = await page.request.get(ddtPath(target, "cases/COPY-000"));
  expect((await existing.json()).data.marker).toBe("target-kept");
  const original = await page.request.get(ddtPath(source, "cases/COPY-000"));
  expect((await original.json()).data.marker).toBe("source");
  const copied = await page.request.get(ddtPath(target, "cases/COPY-069"));
  expect((await copied.json()).data.marker).toBe("source");
  await page.route(
    pattern,
    (route) =>
      route.fulfill({
        status: 503,
        json: {
          error: {
            code: "PLATFORM_BUSY",
            message: "平台正在处理高优先级工作，请稍后继续继承。",
          },
        },
      }),
    { times: 1 },
  );
  // Worker admission can defer even invalid inheritance requests before the
  // application checks their scope. Only that explicit deferral is retryable.
  const selfValidationDeadline = Date.now() + 30_000;
  for (;;) {
    const self = await browserJson<{ error?: { code?: string; message?: string } }>(
      page,
      ddtPath(target, "cases/inherit"),
      {
        method: "POST",
        body: { sourceProjectVersionId: target.versionId, sourceTestStageId: target.stageId },
      },
    );
    const priorityDeferred =
      self.status === 503 &&
      self.body.error?.code === "PLATFORM_BUSY" &&
      self.body.error.message === "平台正在处理高优先级工作，请稍后继续继承。";
    if (!priorityDeferred) {
      expect(self.status).toBe(400);
      break;
    }
    expect(Date.now(), "DDT self-inheritance validation remained deferred").toBeLessThan(
      selfValidationDeadline,
    );
    await page.waitForTimeout(500);
  }
  const invalid = await browserJson(page, ddtPath(target, "cases/inherit"), {
    method: "POST",
    body: { sourceProjectVersionId: source.versionId, sourceTestStageId: target.stageId },
  });
  expect(invalid.status).toBe(404);
  const token = await issueDdtApiToken(page, target.projectId, ["case.read"]);
  const denied = await page.request.post(ddtPath(target, "cases/inherit"), {
    headers: { Authorization: `Bearer ${token}` },
    data: { sourceProjectVersionId: source.versionId, sourceTestStageId: source.stageId },
  });
  expect(denied.status()).toBe(403);
});

test("DDT refreshes stale case summaries when observing a completed import", async ({ page }) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await importDdtApiFixture(page, hierarchy, "COMMITTED-CASE", 1);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  let caseReads = 0;
  await page.route("**/api/v1/ddt/cases?*", async (route) => {
    caseReads += 1;
    // The first parallel list read represents the snapshot just before the
    // import committed; the imports endpoint already reports its terminal state.
    if (caseReads === 1) await route.fulfill({ json: { items: [] } });
    else await route.continue();
  });
  await page.goto("/cases?tab=ddt&ddtView=cases");
  await expect(
    page
      .getByRole("region", { name: "DDT 用例详情" })
      .getByRole("heading", { name: "COMMITTED-CASE", exact: true }),
  ).toBeVisible();
  expect(caseReads).toBe(2);
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(page.getByRole("button", { name: "刷新", exact: true })).toBeEnabled();
  expect(caseReads).toBe(3);
});

test("DDT template dialog keeps focus and protects unsaved edits", async ({ page }) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt&ddtView=templates");
  const trigger = page.getByRole("button", { name: "新建模板", exact: true });
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await expectReadableText(trigger.locator("span").filter({ hasText: "新建模板" }));
    await captureDdtUi(page, `ddt-template-action-${width}`);
    await page.getByRole("tab", { name: "导入任务", exact: true }).click();
    await expectReadableText(
      page
        .getByRole("button", { name: "新建导入", exact: true })
        .locator("span")
        .filter({ hasText: "新建导入" }),
    );
    await captureDdtUi(page, `ddt-import-action-${width}`);
    await page.getByRole("tab", { name: "字段模板", exact: true }).click();
  }
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "新建字段模板", exact: true });
  await expect(dialog).toBeVisible();
  await expect
    .poll(() => dialog.evaluate((element) => element.contains(document.activeElement)))
    .toBe(true);
  await dialog.getByLabel("srNum", { exact: true }).fill("PAYMENT");
  await dialog.getByLabel("模板名称", { exact: true }).fill("支付字段草稿");
  await dialog.getByRole("button", { name: "创建模板", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect
    .poll(() => dialog.evaluate((element) => element.contains(document.activeElement)))
    .toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog.getByText("放弃未保存的修改？", { exact: true })).toBeVisible();
  const guardActions = dialog
    .getByRole("button", { name: "继续编辑", exact: true })
    .or(dialog.getByRole("button", { name: "放弃修改并关闭", exact: true }));
  // Measure both controls in one frame and allow the dialog transition to settle.
  await expect
    .poll(() =>
      guardActions.evaluateAll((buttons) => {
        const continueButton = buttons.find((button) => button.textContent === "继续编辑");
        const discardButton = buttons.find((button) => button.textContent === "放弃修改并关闭");
        if (!continueButton || !discardButton) return -1;
        const continueBounds = continueButton.getBoundingClientRect();
        const discardBounds = discardButton.getBoundingClientRect();
        return discardBounds.left - continueBounds.right;
      }),
    )
    .toBeGreaterThanOrEqual(8);
  await dialog.getByRole("button", { name: "继续编辑", exact: true }).click();
  await expect(dialog.getByLabel("模板名称", { exact: true })).toHaveValue("支付字段草稿");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await captureDdtUi(page, `ddt-template-guard-${width}`);
    const save = dialog.getByRole("button", { name: "创建模板", exact: true });
    const bounds = (await dialog.boundingBox())!;
    const saveBounds = (await save.boundingBox())!;
    expect(bounds.x + bounds.width - saveBounds.x - saveBounds.width).toBeLessThan(32);
  }
  for (let index = 0; index < 12; index++)
    await dialog.getByRole("button", { name: "添加字段", exact: true }).click();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expect(dialog.getByRole("button", { name: "创建模板", exact: true })).toBeInViewport({
      ratio: 1,
    });
    await captureDdtUi(page, `ddt-template-many-fields-${width}`);
  }
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.getByRole("button", { name: "放弃修改并关闭", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect.poll(() => page.evaluate(() => document.body.style.overflow)).not.toBe("hidden");
  await trigger.click();
  await expect(dialog.getByLabel("模板名称", { exact: true })).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("DDT candidate classes save selected items sequentially and report partial conflicts", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const candidates = [1, 2, 3].map((number) => ({
    caseDefinitionId: `class-${number}`,
    className: `audit.Example${number}Test`,
    displayName: `候选类 ${number}`,
    enabled: true,
    archived: false,
  }));
  const included = new Set<string>();
  let revision = 0;
  let conflict = true;
  const writes: Array<{ caseDefinitionId: string; expectedRevision: number }> = [];
  await page.route("**/api/v1/ddt/execution-classes?*", (route) =>
    route.fulfill({ json: { items: candidates } }),
  );
  await page.route("**/api/v1/ddt/execution-range?*", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        json: { revision, items: candidates.filter((item) => included.has(item.caseDefinitionId)) },
      });
      return;
    }
    const input = route.request().postDataJSON();
    writes.push(input);
    expect(input.expectedRevision).toBe(revision);
    if (input.caseDefinitionId === "class-2" && conflict) {
      conflict = false;
      await route.fulfill({
        status: 409,
        json: { error: { code: "CONCURRENT_MODIFICATION", message: "候选范围已被其他用户修改。" } },
      });
      return;
    }
    included.add(input.caseDefinitionId);
    revision++;
    await route.fulfill({ json: { saved: true } });
  });
  await page.goto("/cases/ddt-associations");
  await page.getByRole("button", { name: "配置测试类范围" }).click();
  const dialog = page.getByRole("dialog", { name: "测试类候选范围", exact: true });
  await dialog.getByRole("button", { name: "全选可加入", exact: true }).click();
  expect(writes).toHaveLength(0);
  await dialog.getByRole("button", { name: "加入选中（3）", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("已保存 1 / 3 项");
  expect(writes.map((item) => item.caseDefinitionId)).toEqual(["class-1", "class-2"]);
  await expect(dialog.getByLabel("选择加入 audit.Example1Test", { exact: true })).not.toBeChecked();
  await dialog.getByRole("button", { name: "加入选中（2）", exact: true }).click();
  await expect(
    dialog
      .getByRole("region", { name: "候选测试类范围" })
      .getByRole("button", { name: /^移除 audit/ }),
  ).toHaveCount(3);
  expect(writes.map((item) => item.expectedRevision)).toEqual([0, 1, 1, 2]);
  await dialog.getByRole("button", { name: "完成", exact: true }).click();
  await expect(dialog).toBeHidden();
});

test("execution history finds ordinary and DDT cases only on explicit search", async ({ page }) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const searches: string[] = [];
  for (const kind of ["case-definitions", "ddt/cases"]) {
    await page.route(`**/api/v1/${kind}?*`, async (route) => {
      const url = new URL(route.request().url());
      searches.push(url.pathname);
      expect(url.searchParams.get("projectId")).toBe(hierarchy.projectId);
      expect(url.searchParams.get("projectVersionId")).toBe(hierarchy.versionId);
      expect(url.searchParams.get("limit")).toBe("30");
      await route.fulfill({
        json: {
          items: [
            kind === "ddt/cases"
              ? { id: "ddt-internal-id", caseId: "PAY-009", srNum: "钱包" }
              : { id: "ordinary-id", displayName: "钱包测试", className: "wallet.PaymentTest" },
          ],
        },
      });
    });
  }
  await page.goto("/execution-records");
  await page.getByRole("button", { name: "查找用例", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "查找执行用例", exact: true });
  await dialog.getByLabel("查找关键词", { exact: true }).fill("wallet");
  expect(searches).toEqual([]);
  await dialog.getByRole("button", { name: "搜索用例", exact: true }).click();
  await dialog.getByRole("button", { name: /钱包测试.*wallet.PaymentTest/ }).click();
  await expect(page.getByLabel("用例 ID", { exact: true })).toHaveValue("ordinary-id");
  await page.getByRole("button", { name: "查找用例", exact: true }).click();
  await dialog.getByRole("combobox", { name: "用例类型", exact: true }).click();
  await page.getByRole("option", { name: "DDT 用例", exact: true }).click();
  await dialog.getByLabel("查找关键词", { exact: true }).fill("PAY");
  expect(searches).toHaveLength(1);
  await dialog.getByRole("button", { name: "搜索用例", exact: true }).click();
  await dialog.getByRole("button", { name: /PAY-009.*钱包/ }).click();
  await expect(page.getByLabel("用例 ID", { exact: true })).toHaveValue("ddt-internal-id");
  await page.getByRole("button", { name: "筛选记录", exact: true }).click();
  await expect(page).toHaveURL(/caseDefinitionId=ddt-internal-id/);
  await page.getByRole("link", { name: "重置筛选", exact: true }).click();
  await expect(page.getByLabel("用例 ID", { exact: true })).toHaveValue("");
});

test("DDT overview shows seven-day execution snapshots without periodic dashboard requests", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt");
  const chart = page.getByRole("article", { name: "DDT 近 7 日执行统计" });
  await expect(chart).toContainText("近 7 日暂无 DDT 执行记录", { timeout: 20_000 });
  await expect(chart.locator(".ddt-execution-day")).toHaveCount(7);
  await expect(chart.locator(".ddt-execution-updated time")).toHaveAttribute("datetime", /T/);
  await expect(page.getByText("近 7 日新增", { exact: true })).toHaveCount(0);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-execution-empty-${width}`);
  }

  // Control result density for visual review; the real empty endpoint above and
  // dual-database integration tests cover query generation and scope isolation.
  const generatedAt = "2026-09-18T12:00:00.000Z";
  const execution: DdtExecutionStatistics = {
    generatedAt,
    timeline: Array.from({ length: 7 }, (_, index) => ({
      date: `2026-09-${12 + index}`,
      total: 0,
      passed: 0,
      failed: 0,
      cancelled: 0,
      pending: 0,
    })),
  };
  execution.timeline[0] = {
    date: "2026-09-12",
    total: 100000,
    passed: 85000,
    failed: 10000,
    cancelled: 4000,
    pending: 1000,
  };
  execution.timeline[3] = {
    date: "2026-09-15",
    total: 65000,
    passed: 40000,
    failed: 24000,
    cancelled: 0,
    pending: 1000,
  };
  execution.timeline[6] = {
    date: "2026-09-18",
    total: 20000,
    passed: 0,
    failed: 0,
    cancelled: 0,
    pending: 20000,
  };
  let dashboardRequests = 0;
  await page.route("**/api/v1/ddt/dashboard?**", async (route) => {
    dashboardRequests++;
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), execution } });
  });
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(chart.locator(".ddt-execution-total")).toContainText("185,000");
  await expect(chart.getByLabel("执行结果汇总")).toContainText("通过 125,000");
  await expect(chart.getByLabel("执行结果汇总")).toContainText("不通过 34,000");
  await expect(chart.locator(".ddt-execution-updated time")).toHaveAttribute(
    "datetime",
    generatedAt,
  );
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-execution-populated-${width}`);
  }
  const requestsBeforeWaiting = dashboardRequests;
  await page.clock.install();
  await page.clock.fastForward(125_000);
  await expect(page.getByRole("button", { name: "刷新", exact: true })).toBeEnabled();
  expect(dashboardRequests).toBe(requestsBeforeWaiting);
  await expect(chart.locator(".ddt-execution-updated time")).toHaveAttribute(
    "datetime",
    generatedAt,
  );
  await page.getByRole("tab", { name: "用例", exact: true }).click();
  await page.getByRole("tab", { name: "概览", exact: true }).click();
  expect(dashboardRequests).toBe(requestsBeforeWaiting);
  await page.clock.resume();
  execution.generatedAt = "2026-09-18T12:02:00.000Z";
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(chart.locator(".ddt-execution-updated time")).toHaveAttribute(
    "datetime",
    execution.generatedAt,
  );
  expect(dashboardRequests).toBe(requestsBeforeWaiting + 1);
});

test("DDT spreadsheet import contains long file names, strategies and footer actions", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);

  for (const appearance of ["light", "dark"]) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: appearance, url: "http://127.0.0.1:3100" },
      ]);
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page.goto("/cases?tab=ddt");
      await page.getByRole("button", { name: "导入表格", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "导入 DDT 用例", exact: true });
      await expect(dialog.getByRole("button", { name: "开始预检" })).toBeDisabled();
      await captureDdtUi(page, `ddt-import-empty-${appearance}-${width}`);

      if (width === 1024 && appearance === "light") {
        await dialog.locator('input[type="file"]').setInputFiles(
          Array.from({ length: 20 }, (_, index) => ({
            name: `批量表格-${index}.csv`,
            mimeType: "text/csv",
            buffer: Buffer.from(`CaseID,srNum\nMANY-${index},PAYMENT\n`),
          })),
        );
        const fileList = dialog.locator(".ddt-picked-files");
        expect(
          await fileList.evaluate((element) => element.scrollHeight - element.clientHeight),
        ).toBeGreaterThan(0);
        const footerButton = await dialog.getByRole("button", { name: "开始预检" }).boundingBox();
        expect(footerButton!.y + footerButton!.height).toBeLessThanOrEqual(768);
        await captureDdtUi(page, "ddt-import-many-files-light-1024");
      }

      const caseId = `LAYOUT-${appearance}-${width}-${hierarchy.suffix}`;
      const fileName = `payment-${"transaction_regression_".repeat(6)}${appearance}-${width}.xlsx`;
      const workbook = buildExportWorkbook([{ CaseID: caseId, srNum: "PAYMENT", 金额: 20 }]);
      await dialog.locator('input[type="file"]').setInputFiles([
        {
          name: fileName,
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          buffer: Buffer.from(workbook),
        },
        { name: "缺少必要字段.csv", mimeType: "text/csv", buffer: Buffer.from("金额\n30\n") },
      ]);
      await expect(dialog.locator(".ddt-picked-files")).toContainText(fileName);
      await captureDdtUi(page, `ddt-import-selected-${appearance}-${width}`);
      for (const fileSize of await dialog.locator(".ddt-picked-files small").all()) {
        expect(
          await fileSize.evaluate((element) => element.getBoundingClientRect().height),
        ).toBeLessThanOrEqual(24);
      }
      await dialog.getByRole("button", { name: "开始预检" }).click();
      await expect(dialog.locator(".ddt-preview-summary")).toContainText("1 / 2");
      await expect(dialog.locator(".ddt-preview-files")).toContainText(fileName);
      await dialog.getByRole("radio", { name: "跳过已有用例", exact: true }).check();
      await expect(dialog.getByRole("radio", { name: "跳过已有用例", exact: true })).toBeChecked();
      await captureDdtUi(page, `ddt-import-preview-${appearance}-${width}`);

      const geometry = await dialog.evaluate((element) => {
        const body = element.querySelector<HTMLElement>(".action-dialog-body")!;
        const footer = element.querySelector<HTMLElement>("footer")!;
        const buttons = footer.querySelectorAll("button");
        const lastButton = buttons[buttons.length - 1]!;
        const choices = Array.from(
          element.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
        );
        return {
          overflow: body.scrollWidth - body.clientWidth,
          actionRightGap:
            footer.getBoundingClientRect().right - lastButton.getBoundingClientRect().right,
          choiceHeights: choices.map(
            (choice) => choice.closest("label")!.getBoundingClientRect().height,
          ),
          nestedChoiceLabels: choices.filter((choice) =>
            choice.closest("label")!.parentElement?.closest("label"),
          ).length,
          footerBottom: footer.getBoundingClientRect().bottom,
          viewportHeight: window.innerHeight,
          headingTop: element.querySelector("h2")!.getBoundingClientRect().top,
        };
      });
      expect.soft(geometry.overflow).toBeLessThanOrEqual(1);
      expect.soft(geometry.actionRightGap).toBeLessThanOrEqual(25);
      expect.soft(geometry.nestedChoiceLabels).toBe(0);
      expect.soft(geometry.footerBottom).toBeLessThanOrEqual(geometry.viewportHeight);
      expect.soft(geometry.headingTop).toBeGreaterThanOrEqual(0);
      for (const height of geometry.choiceHeights) expect.soft(height).toBeLessThanOrEqual(48);

      const confirmResponse = page.waitForResponse(
        (response) =>
          response.url().includes("/confirm?") && response.request().method() === "POST",
      );
      await dialog.getByRole("button", { name: "确认并后台导入" }).click();
      const confirmation = await confirmResponse;
      expect(confirmation.status()).toBe(200);
      const importJob = (await confirmation.json()) as { id: string };
      await expect(dialog).toBeHidden();
      await expect
        .poll(
          async () => {
            const result = await browserJson<{ status: string }>(
              page,
              ddtPath(hierarchy, `imports/${importJob.id}`),
            );
            expect(result.status).toBe(200);
            return result.body.status;
          },
          { timeout: 30_000 },
        )
        .toBe("partially_succeeded");
      const importedCase = await browserJson<{ data: { CaseID: string } }>(
        page,
        ddtPath(hierarchy, `cases/${caseId}`),
      );
      expect(importedCase.status).toBe(200);
      expect(importedCase.body.data.CaseID).toBe(caseId);
    }
  }
});

test("large DDT import file lists stay unmounted until opened and render one page at a time", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  const scope = {
    projectId: hierarchy.projectId,
    projectVersionId: hierarchy.versionId,
    testStageId: hierarchy.stageId,
  };
  const jobId = await insertDdtImportJobFixture(scope, 1001);
  const fileRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.endsWith(`/imports/${jobId}/files`))
      fileRequests.push(request.url());
  });
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const summaryResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/v1/ddt/imports" && url.searchParams.get("view") === "summary";
  });
  await page.goto("/cases?tab=ddt&ddtView=imports");
  const summary = await (await summaryResponse).json();
  expect(summary.items[0]).not.toHaveProperty("files");
  expect(summary.items[0]).not.toHaveProperty("uploads");
  const job = page.locator(".ddt-job");
  await expect(job).toHaveCount(1);
  await expect(job.locator(".ddt-file-row")).toHaveCount(0);
  expect(fileRequests).toHaveLength(0);
  await job.getByRole("button", { name: "逐文件结果", exact: true }).click();
  await expect(job.locator(".ddt-file-row")).toHaveCount(50);
  await expect(job).toContainText("结果-00001.csv");
  await job.getByRole("button", { name: "下一页", exact: true }).click();
  await expect(job).toContainText("结果-00051.csv");
  await expect(job.locator(".ddt-file-row")).toHaveCount(50);
  await job.getByRole("button", { name: "上一页", exact: true }).click();
  await expect(job).toContainText("结果-00001.csv");
  expect(fileRequests).toHaveLength(3);
  expect(fileRequests.every((url) => new URL(url).searchParams.get("limit") === "50")).toBe(true);
  const fileUrl = `/api/v1/ddt/imports/${jobId}/files?${new URLSearchParams(scope)}`;
  expect((await page.request.get(`${fileUrl}&limit=101`)).status()).toBe(400);
  expect((await page.request.get(`${fileUrl}&cursor=invalid`)).status()).toBe(400);
  expect(
    (await page.request.get(`${fileUrl.replace(scope.testStageId, "other-stage")}`)).status(),
  ).toBe(404);
  for (const theme of ["light", "dark"]) {
    if (theme === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await job.scrollIntoViewIfNeeded();
      await page.mouse.move(190, 80);
      await expectUiIntegrity(page);
      await captureDdtUi(page, `ddt-import-files-${theme}-${width}`);
    }
  }
  await job.getByRole("button", { name: "逐文件结果", exact: true }).click();
  await expect(job.locator(".ddt-file-row")).toHaveCount(0);
});

test("DDT import file paging recovers from a read error and cancels pending reads when collapsed", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await insertDdtImportJobFixture(
    {
      projectId: hierarchy.projectId,
      projectVersionId: hierarchy.versionId,
      testStageId: hierarchy.stageId,
    },
    3,
  );
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt&ddtView=imports");
  const job = page.locator(".ddt-job");
  let attempts = 0;
  await page.route("**/api/v1/ddt/imports/*/files?*", async (route) => {
    attempts += 1;
    if (attempts === 1) {
      await route.fulfill({
        status: 503,
        json: {
          error: { code: "TEST_READ_FAILURE", message: "文件清单读取暂时失败", requestId: "test" },
        },
      });
    } else await route.continue();
  });
  await job.getByRole("button", { name: "逐文件结果", exact: true }).click();
  await expect(job.getByRole("alert")).toContainText("文件清单读取暂时失败");
  await job.getByRole("button", { name: "重试", exact: true }).click();
  await expect(job.locator(".ddt-file-row")).toHaveCount(3);
  await expect(job).toContainText("最后一个文件的数据格式有误");
  await expect(job.getByRole("button", { name: "上一页", exact: true })).toBeDisabled();
  await expect(job.getByRole("button", { name: "下一页", exact: true })).toBeDisabled();
  await job.getByRole("button", { name: "逐文件结果", exact: true }).click();
  await expect(job.locator(".ddt-file-row")).toHaveCount(0);
  await job.getByRole("button", { name: "逐文件结果", exact: true }).click();
  await expect(job.locator(".ddt-file-row")).toHaveCount(3);
  expect(attempts).toBe(3);

  await job.getByRole("button", { name: "逐文件结果", exact: true }).click();
  let releaseRead!: () => void;
  const pendingRead = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  const delayRead = async (route: Route) => {
    await pendingRead;
    await route.continue();
  };
  const filePattern = "**/api/v1/ddt/imports/*/files?*";
  await page.route(filePattern, delayRead);
  try {
    const requested = page.waitForRequest((request) =>
      new URL(request.url()).pathname.endsWith("/files"),
    );
    await job.getByRole("button", { name: "逐文件结果", exact: true }).click();
    const request = await requested;
    await expect(job.getByRole("status")).toContainText("正在读取文件清单");
    const cancelled = page.waitForEvent("requestfailed", (failed) => failed === request);
    await job.getByRole("button", { name: "逐文件结果", exact: true }).click();
    releaseRead();
    await cancelled;
    await expect(job.locator(".ddt-file-row")).toHaveCount(0);
  } finally {
    releaseRead();
    await page.unroute(filePattern, delayRead);
  }
  await job.getByRole("button", { name: "逐文件结果", exact: true }).click();
  await expect(job.locator(".ddt-file-row")).toHaveCount(3);
  await expect(job.getByRole("alert")).toHaveCount(0);
});

test("DDT import resolves duplicate column names before background import", async ({ page }) => {
  test.setTimeout(120_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=testng");
  await page.getByRole("link", { name: "DDT 用例", exact: true }).click();

  await page.getByRole("button", { name: "导入表格" }).click();
  const importDialog = page.getByRole("dialog", { name: "导入 DDT 用例" });
  const fileName = `ddt-duplicate-columns-${hierarchy.suffix}.csv`;
  await importDialog.locator('input[type="file"]').setInputFiles({
    name: fileName,
    mimeType: "text/csv",
    buffer: Buffer.from(
      `CaseID,srNum,环境,环境\nDUPLICATE-${hierarchy.suffix},CORE,test,production\n`,
      "utf8",
    ),
  });
  await importDialog.getByRole("button", { name: "开始预检" }).click();

  const conflictDialog = page.getByRole("dialog", { name: "解决重复列名" });
  await expect(conflictDialog).toBeVisible();
  await expect(conflictDialog).toContainText("1 个文件 · 1 组冲突 · 2 个重复列");
  const columnChoices = conflictDialog.locator(".ddt-column-choice");
  await expect(columnChoices).toHaveCount(2);
  await expect(columnChoices.nth(0)).toContainText("test");
  await expect(columnChoices.nth(1)).toContainText("production");
  await expect(columnChoices.nth(0)).toContainText("1 个非空单元格");
  await expect(columnChoices.nth(1)).toContainText("1 个非空单元格");
  const firstColumn = conflictDialog.getByLabel(`${fileName} Sheet1 Sheet 第 3 列的新列名`);
  const secondColumn = conflictDialog.getByLabel(`${fileName} Sheet1 Sheet 第 4 列的新列名`);
  await expect(firstColumn).toHaveValue("环境");
  await expect(secondColumn).toHaveValue("环境_2");

  await secondColumn.fill("环境");
  await expect(conflictDialog.getByRole("alert")).toContainText("仍然重复");
  await expectBelow(
    conflictDialog.locator(".ddt-column-conflict-list"),
    conflictDialog.getByRole("alert"),
  );
  await expect(conflictDialog.locator(".ddt-column-resolution-summary")).toBeHidden();
  await expect(conflictDialog.getByRole("button", { name: "应用并重新预检" })).toBeDisabled();
  await firstColumn.fill("测试环境");
  await columnChoices.nth(0).getByRole("button", { name: "仅保留此列" }).click();
  await expect(firstColumn).toHaveValue("测试环境");
  const firstDelete = conflictDialog.getByLabel(`${fileName} Sheet1 Sheet 删除第 3 列 环境`);
  const secondDelete = conflictDialog.getByLabel(`${fileName} Sheet1 Sheet 删除第 4 列 环境`);
  await firstDelete.check();
  await secondDelete.check();
  await expect(conflictDialog.getByRole("alert")).toContainText("至少需要保留一列");
  await firstDelete.uncheck();
  await expect(secondDelete).toBeChecked();
  await expect(secondColumn).toBeDisabled();
  await expect(columnChoices.nth(1)).toContainText("该列将在导入时忽略");
  await expect(conflictDialog.getByRole("alert")).toBeHidden();

  await conflictDialog.getByRole("button", { name: "暂不处理" }).click();
  await expect(conflictDialog).toBeHidden();
  await expect(importDialog.getByRole("button", { name: "确认并后台导入" })).toBeDisabled();
  await expectBelow(
    importDialog.locator(".ddt-preview-files"),
    importDialog.locator(".ddt-column-conflict-notice"),
  );
  for (const width of [1536, 1024]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-import-conflict-notice-${width}`);
  }
  await importDialog.getByRole("button", { name: "处理重复列名" }).click();
  await expect(firstColumn).toHaveValue("测试环境");
  await expect(secondDelete).toBeChecked();
  await page.setViewportSize({ width: 1536, height: 960 });
  await captureDdtUi(page, "ddt-duplicate-column-resolution-1536");
  await page.setViewportSize({ width: 1024, height: 768 });
  await captureDdtUi(page, "ddt-duplicate-column-resolution-1024");
  await expectUiIntegrity(page);

  let releaseResolution!: () => void;
  const resolutionMayFinish = new Promise<void>((resolve) => {
    releaseResolution = resolve;
  });
  await page.route(
    "**/imports/*/resolve-columns?*",
    async (route) => {
      await resolutionMayFinish;
      await route.fulfill({
        status: 503,
        json: {
          error: {
            code: "PLATFORM_BUSY",
            message: "平台暂时繁忙，请重试。",
            requestId: "ddt-resolution-retry",
          },
        },
      });
    },
    { times: 1 },
  );
  try {
    await conflictDialog.getByRole("button", { name: "应用并重新预检" }).click();
    await expect(conflictDialog.locator(".ui-operation-progress")).toContainText(
      "正在应用并重新预检",
    );
    await expect(firstColumn).toBeDisabled();
    await expect(firstDelete).toBeDisabled();
    await expect(conflictDialog.getByRole("button", { name: "关闭弹窗" })).toBeDisabled();
    await expect(conflictDialog.getByRole("button", { name: "全部按建议改名" })).toBeDisabled();
  } finally {
    releaseResolution();
  }
  await expect(conflictDialog.getByRole("alert")).toContainText("平台暂时繁忙，请重试。");
  await expectBelow(
    conflictDialog.locator(".ddt-column-conflict-list"),
    conflictDialog.getByRole("alert"),
  );
  await expect(firstColumn).toHaveValue("测试环境");
  await expect(firstColumn).toBeEnabled();
  await expect(secondDelete).toBeChecked();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-column-resolution-retry-${width}`);
  }
  await conflictDialog.getByRole("button", { name: "应用并重新预检" }).click();

  await expect(conflictDialog).toBeHidden();
  await expect(importDialog.locator(".ddt-preview-summary")).toContainText("1 / 1");
  await expect(importDialog.locator(".ddt-preview-files")).toContainText("可导入");
  await expect(importDialog.getByRole("button", { name: "确认并后台导入" })).toBeEnabled();
  await importDialog.getByRole("button", { name: "确认并后台导入" }).click();

  await expect(page.locator(".ddt-status.succeeded", { hasText: "已完成" })).toBeVisible({
    timeout: 30_000,
  });
  const importJobs = await browserJson<{
    items: Array<{
      uploads: Array<{
        columnResolutions?: Array<{
          sheetName: string;
          columnIndex: number;
          resolvedName: string;
          deleteColumn?: boolean;
        }>;
      }>;
    }>;
  }>(page, ddtPath(hierarchy, "imports"));
  expect(importJobs.status).toBe(200);
  expect(importJobs.body.items).toHaveLength(1);
  expect(importJobs.body.items[0]?.uploads[0]?.columnResolutions).toContainEqual({
    sheetName: "Sheet1",
    columnIndex: 3,
    resolvedName: "环境",
    deleteColumn: true,
  });
  const imported = await browserJson<{
    caseId: string;
    data: Record<string, unknown>;
  }>(page, ddtPath(hierarchy, `cases/${encodeURIComponent(`DUPLICATE-${hierarchy.suffix}`)}`));
  expect(imported.status).toBe(200);
  expect(imported.body.data).toEqual({
    CaseID: `DUPLICATE-${hierarchy.suffix}`,
    srNum: "CORE",
    测试环境: "test",
  });
});

for (const theme of ["light", "dark"] as const) {
  test(`DDT import automatically removes blank and identical columns before confirming different values (${theme})`, async ({
    page,
  }) => {
    await ensureAdministrator(page);
    const hierarchy = await createHierarchy(page);
    await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: theme, url: new URL("/", page.url()).href },
      ]);
    await page.goto("/cases?tab=ddt");
    await page.getByRole("button", { name: "导入表格" }).click();
    const importDialog = page.getByRole("dialog", { name: "导入 DDT 用例" });
    const fileName = `blank-conflicts-${hierarchy.suffix}.csv`;
    const caseId = `BLANK-${hierarchy.suffix}`;
    const headers = [
      "CaseID",
      "caseid",
      "srNum",
      "srnum",
      "左空",
      "左空",
      "右空",
      "右空",
      "全空",
      "全空",
      "混合",
      "混合",
      "混合",
      "双非空",
      "双非空",
      "数值",
      "数值",
      "非冲突空白",
      "相同",
      "相同",
    ];
    const cells = [
      "",
      caseId,
      "",
      "CORE",
      " ",
      "生产",
      "测试",
      "",
      " ",
      "",
      "甲",
      "",
      "乙",
      "red",
      "blue",
      "",
      "0",
      "",
      "保留一次",
      "保留一次",
    ];
    await importDialog.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: "text/csv",
      buffer: Buffer.from(`${headers.join(",")}\n${cells.join(",")}\n`),
    });
    await importDialog.getByRole("button", { name: "开始预检" }).click();
    const conflictDialog = page.getByRole("dialog", { name: "解决重复列名" });
    await expect(conflictDialog).toContainText("1 个文件 · 2 组冲突 · 4 个重复列");
    await expect(
      conflictDialog.getByRole("button", { name: "一键删除空白冲突列", exact: true }),
    ).toHaveCount(0);
    const deleteChoices = conflictDialog.getByRole("checkbox");
    await expect(deleteChoices).toHaveCount(4);
    for (const columnIndex of [10, 12, 13, 14]) {
      await expect(
        conflictDialog.getByLabel(
          `${fileName} Sheet1 Sheet 删除第 ${columnIndex + 1} 列 ${headers[columnIndex]}`,
        ),
      ).not.toBeChecked();
    }
    const changedName = conflictDialog.getByLabel(`${fileName} Sheet1 Sheet 第 13 列的新列名`);
    await changedName.fill("保留乙");
    await conflictDialog.getByRole("button", { name: "暂不处理" }).click();
    await importDialog.getByRole("button", { name: "处理重复列名" }).click();
    await expect(changedName).toHaveValue("保留乙");
    await expect(page.locator("html")).toHaveAttribute("data-color-mode", theme);
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 960 },
    ]) {
      await page.setViewportSize(viewport);
      await expectUiIntegrity(page);
      await expect(conflictDialog.getByRole("button", { name: "应用并重新预检" })).toBeInViewport();
      await captureDdtUi(page, `ddt-auto-columns-manual-conflict-${theme}-${viewport.width}`);
    }
    await conflictDialog.getByRole("button", { name: "应用并重新预检" }).click();
    await expect(conflictDialog).toBeHidden();
    await expect(importDialog.locator(".ddt-preview-summary")).toContainText("1 / 1");
    await importDialog.getByRole("button", { name: "确认并后台导入" }).click();
    await expect(page.locator(".ddt-status.succeeded", { hasText: "已完成" })).toBeVisible({
      timeout: 30_000,
    });
    const imported = await browserJson<{ data: Record<string, unknown> }>(
      page,
      ddtPath(hierarchy, `cases/${encodeURIComponent(caseId)}`),
    );
    expect(imported.status).toBe(200);
    expect(imported.body.data).toEqual({
      CaseID: caseId,
      srNum: "CORE",
      左空: "生产",
      右空: "测试",
      混合: "甲",
      保留乙: "乙",
      双非空: "red",
      双非空_2: "blue",
      数值: "0",
      相同: "保留一次",
    });
  });
}

test("DDT ZIP import removes blank and identical columns without opening a conflict dialog", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt");
  await page.getByRole("button", { name: "导入表格" }).click();
  const importDialog = page.getByRole("dialog", { name: "导入 DDT 用例" });
  await importDialog.locator('input[type="file"]').setInputFiles({
    name: `blank-conflicts-${hierarchy.suffix}.zip`,
    mimeType: "application/zip",
    buffer: Buffer.from(
      zipSync({
        "一/冲突.csv": new TextEncoder().encode(
          `CaseID,srNum,环境,环境\nZIP-A-${hierarchy.suffix},CORE,,production\n`,
        ),
        "二/冲突.csv": new TextEncoder().encode(
          `CaseID,srNum,环境,环境\nZIP-B-${hierarchy.suffix},CORE,test,test\n`,
        ),
        "正常.csv": new TextEncoder().encode(
          `CaseID,srNum,环境\nZIP-C-${hierarchy.suffix},CORE,unchanged\n`,
        ),
      }),
    ),
  });
  await importDialog.getByRole("button", { name: "开始预检" }).click();
  const conflictDialog = page.getByRole("dialog", { name: "解决重复列名" });
  await expect(importDialog.locator(".ddt-preview-summary")).toContainText("3 / 3");
  await expect(conflictDialog).toBeHidden();
  await expect(importDialog.getByRole("button", { name: "处理重复列名" })).toHaveCount(0);
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 960 },
  ]) {
    await page.setViewportSize(viewport);
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-auto-columns-ready-${viewport.width}`);
  }
  await importDialog.getByRole("button", { name: "确认并后台导入" }).click();
  await expect(page.locator(".ddt-status.succeeded", { hasText: "已完成" })).toBeVisible({
    timeout: 30_000,
  });
  for (const [prefix, value] of [
    ["ZIP-A", "production"],
    ["ZIP-B", "test"],
    ["ZIP-C", "unchanged"],
  ]) {
    const imported = await browserJson<{ data: Record<string, unknown> }>(
      page,
      ddtPath(hierarchy, `cases/${prefix}-${hierarchy.suffix}`),
    );
    expect(imported.status).toBe(200);
    expect(imported.body.data).toEqual({
      CaseID: `${prefix}-${hierarchy.suffix}`,
      srNum: "CORE",
      环境: value,
    });
  }
});

test("DDT ZIP import resolves conflicts in multiple archive entries", async ({ page }) => {
  test.setTimeout(120_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt");

  await page.getByRole("button", { name: "导入表格" }).click();
  const importDialog = page.getByRole("dialog", { name: "导入 DDT 用例" });
  const archiveName = `ddt-column-conflicts-${hierarchy.suffix}.zip`;
  await importDialog.locator('input[type="file"]').setInputFiles({
    name: archiveName,
    mimeType: "application/zip",
    buffer: Buffer.from(
      zipSync({
        "支付/冲突一.csv": new TextEncoder().encode(
          `CaseID,srNum,环境,环境\nZIP-A-${hierarchy.suffix},PAY,test,production\n`,
        ),
        "订单/冲突二.csv": new TextEncoder().encode(
          `CaseID,srNum,负责人,负责人\nZIP-B-${hierarchy.suffix},ORDER,alice,bob\n`,
        ),
        "正常.csv": new TextEncoder().encode(
          `CaseID,srNum,场景\nZIP-C-${hierarchy.suffix},CORE,健康检查\n`,
        ),
      }),
    ),
  });
  await importDialog.getByRole("button", { name: "开始预检" }).click();

  const conflictDialog = page.getByRole("dialog", { name: "解决重复列名" });
  await expect(conflictDialog).toBeVisible();
  await expect(conflictDialog).toContainText("2 个文件 · 2 组冲突 · 4 个重复列");
  await expect(conflictDialog).toContainText("支付/冲突一.csv");
  await expect(conflictDialog).toContainText("订单/冲突二.csv");
  await expect(conflictDialog.getByText(archiveName, { exact: false }).first()).toBeVisible();
  for (const viewport of [
    { width: 1536, height: 960 },
    { width: 1024, height: 768 },
  ]) {
    await page.setViewportSize(viewport);
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-zip-column-resolution-${viewport.width}`);
  }
  const lastGroup = conflictDialog.locator(".ddt-column-conflict-list > section").last();
  const lastColumnName = lastGroup.getByRole("textbox").last();
  await lastColumnName.scrollIntoViewIfNeeded();
  await expect(lastColumnName).toBeInViewport();
  await expect(conflictDialog.getByRole("button", { name: "应用并重新预检" })).toBeInViewport();
  await captureDdtUi(page, "ddt-zip-column-resolution-last-group-1024");
  await conflictDialog.getByRole("button", { name: "应用并重新预检" }).click();

  await expect(conflictDialog).toBeHidden();
  await expect(importDialog.locator(".ddt-preview-summary")).toContainText("3 / 3");
  await expect(importDialog.locator(".ddt-preview-files")).toContainText("支付/冲突一.csv");
  await expect(importDialog.locator(".ddt-preview-files")).toContainText("订单/冲突二.csv");
  await expect(importDialog.locator(".ddt-preview-files")).toContainText("正常.csv");
  await importDialog.getByRole("button", { name: "确认并后台导入" }).click();

  await expect(page.locator(".ddt-status.succeeded", { hasText: "已完成" })).toBeVisible({
    timeout: 30_000,
  });
  const expectedImportedData = new Map<string, Record<string, unknown>>([
    ["ZIP-A", { 环境: "test", 环境_2: "production" }],
    ["ZIP-B", { 负责人: "alice", 负责人_2: "bob" }],
    ["ZIP-C", { 场景: "健康检查" }],
  ]);
  for (const [caseId, expectedData] of expectedImportedData) {
    const imported = await browserJson<{ data: Record<string, unknown> }>(
      page,
      ddtPath(hierarchy, `cases/${encodeURIComponent(`${caseId}-${hierarchy.suffix}`)}`),
    );
    expect(imported.status).toBe(200);
    expect(imported.body.data).toMatchObject(expectedData);
  }
});

test("DDT conflict resolution preserves identity choices when renaming reveals another conflict", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt");
  await page.getByRole("button", { name: "导入表格" }).click();
  const importDialog = page.getByRole("dialog", { name: "导入 DDT 用例" });
  const fileName = `identity-conflicts-${hierarchy.suffix}.csv`;
  const caseId = `IDENTITY-${hierarchy.suffix}`;
  await importDialog.locator('input[type="file"]').setInputFiles({
    name: fileName,
    mimeType: "text/csv",
    buffer: Buffer.from(
      `CaseID,caseid,srNum,srnum,环境,环境,负责人\nwrong-id,${caseId},wrong-sr,CORE,test,production,alice\n`,
      "utf8",
    ),
  });
  await importDialog.getByRole("button", { name: "开始预检" }).click();
  const conflictDialog = page.getByRole("dialog", { name: "解决重复列名" });
  const groups = conflictDialog.locator(".ddt-column-conflict-list > section");
  await expect(groups).toHaveCount(3);
  const identityGroup = groups.filter({ has: page.getByText("“CaseID”重复", { exact: false }) });
  const srGroup = groups.filter({ has: page.getByText("“srNum”重复", { exact: false }) });
  await identityGroup
    .locator(".ddt-column-choice")
    .nth(1)
    .getByRole("button", { name: "仅保留此列" })
    .click();
  await srGroup
    .locator(".ddt-column-choice")
    .nth(1)
    .getByRole("button", { name: "仅保留此列" })
    .click();
  await expect(conflictDialog.getByLabel(`${fileName} Sheet1 Sheet 第 2 列的新列名`)).toHaveValue(
    "CaseID",
  );
  const srName = conflictDialog.getByLabel(`${fileName} Sheet1 Sheet 第 4 列的新列名`);
  await expect(srName).toHaveValue("srNum");
  await srName.fill("业务组");
  await expect(conflictDialog.getByRole("alert")).toContainText("必须保留一列名为 srNum");
  await expect(conflictDialog.getByRole("button", { name: "应用并重新预检" })).toBeDisabled();
  await srName.fill("srNum");
  await conflictDialog.getByLabel(`${fileName} Sheet1 Sheet 第 6 列的新列名`).fill("负责人");
  await conflictDialog.getByRole("button", { name: "应用并重新预检" }).click();
  await expect(groups).toHaveCount(1);
  await expect(groups).toContainText("负责人");
  await expect(conflictDialog.getByLabel(`${fileName} Sheet1 Sheet 第 7 列的新列名`)).toHaveValue(
    "负责人_2",
  );
  await conflictDialog.getByRole("button", { name: "应用并重新预检" }).click();
  await expect(conflictDialog).toBeHidden();
  await expect(importDialog.locator(".ddt-preview-summary")).toContainText("1 / 1");
  await importDialog.getByRole("button", { name: "确认并后台导入" }).click();
  await expect(page.locator(".ddt-status.succeeded", { hasText: "已完成" })).toBeVisible({
    timeout: 30_000,
  });
  const imported = await browserJson<{ data: Record<string, unknown> }>(
    page,
    ddtPath(hierarchy, `cases/${encodeURIComponent(caseId)}`),
  );
  expect(imported.status).toBe(200);
  expect(imported.body.data).toEqual({
    CaseID: caseId,
    srNum: "CORE",
    环境: "test",
    负责人: "production",
    负责人_2: "alice",
  });
  const jobs = await browserJson<{ items: Array<{ id: string }> }>(
    page,
    ddtPath(hierarchy, "imports"),
  );
  expect(jobs.body.items).toHaveLength(1);
});

test("DDT recycle folders paginate and safely clear all pages with recoverable failures", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const removed = Array.from({ length: 236 }, (_, index) => ({
    CaseID: `REC-${String(index).padStart(3, "0")}`,
    srNum: index < 205 ? "Wallet" : `Z-SR-${String(index - 204).padStart(2, "0")}`,
    marker: index,
  }));
  await importDdtApiFixture(page, hierarchy, "ACTIVE", 1, [
    ...removed,
    { CaseID: "ACTIVE", srNum: "Wallet", marker: 999 },
  ]);
  expect(
    (
      await browserJson(page, ddtPath(hierarchy, "cases/bulk-delete"), {
        method: "POST",
        body: { caseIds: removed.map((row) => row.CaseID) },
      })
    ).status,
  ).toBe(200);
  const otherStage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${hierarchy.projectId}/versions/${hierarchy.versionId}/stages`,
    { method: "POST", body: { name: "回收隔离阶段" } },
  );
  expect(otherStage.status).toBe(201);
  const other = { ...hierarchy, stageId: otherStage.body.id };
  await importDdtApiFixture(page, other, "OTHER", 1);
  expect(
    (
      await browserJson(page, ddtPath(other, "cases/bulk-delete"), {
        method: "POST",
        body: { caseIds: ["OTHER"] },
      })
    ).status,
  ).toBe(200);

  const caseReads: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/ddt/recycle" && request.method() === "GET")
      caseReads.push(request.url());
  });
  await page.goto("/cases?tab=ddt&ddtView=recycle");
  const recycle = page.getByRole("region", { name: "DDT 回收站", exact: true });
  await expect(recycle).toContainText("共 236 条用例，32 个 SR");
  expect(caseReads).toHaveLength(0);
  await expect(recycle.locator(".ddt-recycle-table")).toHaveCount(0);
  await recycle.getByRole("button", { name: "下一页SR 文件夹", exact: true }).click();
  await expect(recycle).toContainText("第 2 页");
  await recycle.getByRole("button", { name: "上一页SR 文件夹", exact: true }).click();
  await recycle.getByRole("tab", { name: /Wallet/u }).click();
  const rows = recycle.locator(".ddt-recycle-table tbody tr");
  await expect(rows).toHaveCount(60);
  for (const appearance of ["light", "dark"]) {
    if (appearance === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      await page.mouse.move(0, 0);
      await waitForUiTransitions(page);
      await captureDdtUi(page, `ddt-recycle-folders-${appearance}-${width}`);
    }
  }
  await page.getByRole("button", { name: "切换到浅色模式", exact: true }).click();
  await recycle.getByRole("button", { name: "下一页SR 用例", exact: true }).click();
  await expect(recycle.getByRole("navigation", { name: "SR 用例分页" })).toContainText("第 2 页");
  await expect(rows).toHaveCount(60);
  const restoredId = await rows.first().locator("td").first().innerText();
  await rows.first().getByRole("button", { name: "恢复", exact: true }).click();
  await expect(recycle).toContainText("共 235 条用例");
  expect(
    (await browserJson(page, ddtPath(hierarchy, `cases/${encodeURIComponent(restoredId)}`))).status,
  ).toBe(200);
  await rows.first().getByRole("button", { name: "永久删除", exact: true }).click();
  await page
    .getByRole("dialog", { name: "永久删除 DDT 用例", exact: true })
    .getByRole("button", { name: "永久删除", exact: true })
    .click();
  await expect(recycle).toContainText("共 234 条用例");
  await recycle.getByRole("button", { name: "清空回收站", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: "清空 DDT 回收站", exact: true });
  await expect(confirmation).toContainText("全部用例（当前 234 条）");
  await confirmation.getByRole("button", { name: "取消", exact: true }).click();
  await expect(recycle).toContainText("共 234 条用例");

  let clearRequests = 0;
  await page.route("**/api/v1/ddt/recycle?*", async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    clearRequests++;
    if (clearRequests === 2)
      return route.fulfill({
        status: 503,
        json: {
          error: {
            code: "PLATFORM_BUSY",
            message: "清空验收：数据库暂时繁忙",
            requestId: "recycle-retry",
          },
        },
      });
    return route.continue();
  });
  await recycle.getByRole("button", { name: "清空回收站", exact: true }).click();
  await confirmation.getByRole("button", { name: "确认清空", exact: true }).click();
  await expect(recycle.getByRole("alert")).toContainText("已清理 200 条");
  await expect(recycle).toContainText("共 34 条用例");
  await recycle.getByRole("button", { name: "清空回收站", exact: true }).click();
  await confirmation.getByRole("button", { name: "确认清空", exact: true }).click();
  await expect(recycle).toContainText("回收站为空");
  await expect(recycle.getByRole("button", { name: /清空回收站$/u })).toBeDisabled();
  expect(clearRequests).toBe(3);
  expect((await browserJson(page, ddtPath(other, "recycle/groups"))).body).toMatchObject({
    totalCases: 1,
  });
  expect((await browserJson(page, ddtPath(hierarchy, "cases/ACTIVE"))).status).toBe(200);
  expect(
    (await browserJson(page, ddtPath(hierarchy, `cases/${encodeURIComponent(restoredId)}`))).status,
  ).toBe(200);
});

test("DDT import refreshes an already opened case and shows its persisted change history", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const caseId = `HISTORY-${hierarchy.suffix}`;
  await importDdtApiFixture(page, hierarchy, caseId, 1);
  await page.goto("/cases?tab=ddt&ddtView=cases");
  const detail = page.getByRole("region", { name: "DDT 用例详情", exact: true });
  await expect(detail).toContainText(caseId);
  await expect(detail.locator(".ddt-history")).toContainText("暂无修改历史");
  await page.getByRole("button", { name: "导入表格", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导入 DDT 用例", exact: true });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "history-overwrite.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(`CaseID,srNum,marker\n${caseId},API-SR,2\n`),
  });
  await dialog.getByRole("button", { name: "开始预检", exact: true }).click();
  await expect(dialog.locator(".ddt-preview-summary")).toContainText("预计更新1");
  await dialog
    .getByRole("textbox", { name: "覆盖说明（选填）", exact: true })
    .fill("修正钱包预期结果，关联变更单 SR-2026");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-overwrite-reason-light-${width}`);
  }
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) => response.url().includes("/confirm?") && response.request().method() === "POST",
    ),
    dialog.getByRole("button", { name: /确认并后台导入/u }).click(),
  ]);
  expect(response.status()).toBe(200);
  const job = (await response.json()) as { id: string };
  await expect
    .poll(
      async () =>
        (await browserJson<{ status: string }>(page, ddtPath(hierarchy, `imports/${job.id}`))).body
          .status,
      // Background protection may defer claiming for five seconds plus queue polling.
      { timeout: 30_000 },
    )
    .toBe("succeeded");
  const persisted = await browserJson<{ items: Array<{ changeType: string }> }>(
    page,
    ddtPath(hierarchy, `cases/${encodeURIComponent(caseId)}/history`),
  );
  expect(persisted.body.items).toHaveLength(1);
  expect(persisted.body.items[0]!.changeType).toBe("import_overwrite");
  await expect(page.locator(".ddt-job").first()).toContainText("已完成");
  await page.getByRole("tab", { name: "用例", exact: true }).click();
  await page.screenshot({ path: test.info().outputPath("import-history-return.png") });
  await expect(detail.locator(".ddt-history article")).toHaveCount(1);
  await expect(detail.locator(".ddt-history")).toContainText("导入覆盖");
  await expect(detail.locator(".ddt-history")).toContainText("history-overwrite.csv");
  await expect(detail.locator(".ddt-field-card", { hasText: "marker" }).locator("pre")).toHaveText(
    "2",
  );
  await expect(detail.locator(".ddt-history")).toContainText("操作人：e2e-admin");
  await expect(detail.locator(".ddt-history")).toContainText(
    "修正钱包预期结果，关联变更单 SR-2026",
  );
  for (const theme of ["light", "dark"]) {
    await detail.getByRole("button", { name: "查看变更", exact: true }).click();
    const changes = page.getByRole("dialog", { name: "字段变更详情", exact: true });
    await expect(changes).toContainText("操作人：e2e-admin");
    await expect(changes).toContainText("覆盖理由：修正钱包预期结果");
    await expect(changes.getByRole("row", { name: /marker/u })).toContainText("1");
    await expect(changes.getByRole("row", { name: /marker/u })).toContainText("2");
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      await captureDdtUi(page, `ddt-history-diff-${theme}-${width}`);
    }
    await changes.getByRole("button", { name: "关闭", exact: true }).click();
    if (theme === "light")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
  }
  await detail.getByRole("button", { name: "编辑字段 marker", exact: true }).click();
  await detail.getByRole("textbox", { name: "marker 的值", exact: true }).fill("99");
  await importDdtApiFixture(page, hierarchy, caseId, 3);
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await page
    .getByRole("dialog", { name: "放弃未保存的修改", exact: true })
    .getByRole("button", { name: "继续编辑", exact: true })
    .click();
  await expect(page.getByRole("button", { name: "刷新", exact: true })).toBeEnabled();
  await expect(detail.getByRole("textbox", { name: "marker 的值", exact: true })).toHaveValue("99");
  await detail.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(detail.locator(".ddt-history article")).toHaveCount(2);
  await expect(detail.locator(".ddt-field-card", { hasText: "marker" }).locator("pre")).toHaveText(
    "3",
  );
  await importDdtApiFixture(page, hierarchy, caseId, 3);
  const unchanged = await browserJson<{ items: unknown[] }>(
    page,
    ddtPath(hierarchy, `cases/${encodeURIComponent(caseId)}/history`),
  );
  expect(unchanged.body.items).toHaveLength(2);
});

test("DDT import CaseID download identifies UTF-8 for Excel and preserves Chinese identifiers", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const caseIds = [
    "钱包支付-中文用例😀",
    '中文,带"引号"-001',
    "000012345",
    "路由/支付?场景=退款",
    ...Array.from({ length: 4997 }, (_, index) => `导入范围-${String(index).padStart(5, "0")}`),
  ];
  const target = await browserJson<{ id: string }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: {
      projectId: hierarchy.projectId,
      projectVersionId: hierarchy.versionId,
      name: "本次导入的目标任务",
    },
  });
  const archived = await browserJson<{ id: string; revision: number }>(
    page,
    "/api/v1/case-suites",
    {
      method: "POST",
      body: {
        projectId: hierarchy.projectId,
        projectVersionId: hierarchy.versionId,
        name: "不可添加的归档任务",
      },
    },
  );
  expect(
    (
      await browserJson(page, `/api/v1/case-suites/${archived.body.id}`, {
        method: "PATCH",
        body: { expectedRevision: archived.body.revision, archived: true },
      })
    ).status,
  ).toBe(200);
  await importDdtApiFixture(page, hierarchy, "不属于本次导入的用例", 1);
  const source = buildExportWorkbook(
    caseIds.map((CaseID) => ({ CaseID, srNum: "中文SR", 内容: "保留原始字段" })),
  );
  await page.goto("/cases?tab=ddt");
  await page.getByRole("button", { name: "导入表格", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导入 DDT 用例", exact: true });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "中文CaseID来源.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: source,
  });
  const previewResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/imports/preview?") && response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "开始预检", exact: true }).click();
  const preview = await previewResponse;
  expect(preview.status()).toBe(201);
  const { id: jobId } = (await preview.json()) as { id: string };
  await dialog.getByRole("button", { name: "确认并后台导入", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(
      async () => {
        const response = await page.request.get(ddtPath(hierarchy, `imports/${jobId}`));
        expect(response.status()).toBe(200);
        return ((await response.json()) as { status: string }).status;
      },
      { timeout: 30_000 },
    )
    .toBe("succeeded");
  const sourceResponse = await page.request.get(ddtPath(hierarchy, `imports/${jobId}/case-ids`));
  expect(sourceResponse.status()).toBe(200);
  const imported = (await sourceResponse.json()) as {
    items: Array<{ caseId: string; outcome: string }>;
  };
  expect(new Set(imported.items.map((item) => item.caseId))).toEqual(new Set(caseIds));
  expect(imported.items.every((item) => item.outcome === "inserted")).toBe(true);

  for (const appearance of ["light", "dark"]) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: appearance, url: new URL(page.url()).origin },
      ]);
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page.goto("/cases?tab=ddt&ddtView=imports");
      const job = page.getByRole("article", { name: `导入任务 ${jobId}`, exact: true });
      const downloadEvent = page.waitForEvent("download");
      await job.getByRole("button", { name: "导出本任务 CaseID", exact: true }).click();
      const download = await downloadEvent;
      expect(download.suggestedFilename()).toBe(`DDT-import-${jobId}-CaseIDs.csv`);
      await download.saveAs(test.info().outputPath(`CaseIDs-${appearance}-${width}.csv`));
      const path = await download.path();
      if (!path) throw new Error("CaseID download was not saved.");
      const bytes = await readFile(path);
      expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      const sheet = await readExportedCsv(bytes);
      const rows: unknown[][] = [];
      sheet.eachRow((row) => rows.push((row.values as unknown[]).slice(1)));
      expect(rows).toEqual([
        ["CaseID", "结果"],
        ...imported.items.map((item) => [item.caseId, item.outcome]),
      ]);
      await expectUiIntegrity(page);
      await captureDdtUi(page, `ddt-import-caseids-${appearance}-${width}`);
      await job.getByRole("button", { name: "加入用例任务", exact: true }).click();
      const addDialog = page.getByRole("dialog", {
        name: `将 ${caseIds.length} 条 DDT 用例加入任务`,
        exact: true,
      });
      await expect(addDialog).toContainText("范围来自本次导入记录");
      await expect(addDialog.locator(`option[value="${archived.body.id}"]`)).toHaveCount(0);
      await addDialog
        .getByLabel("目标用例任务")
        .and(addDialog.locator("select"))
        .selectOption(target.body.id);
      await expectUiIntegrity(page);
      await captureDdtUi(page, `ddt-import-add-task-${appearance}-${width}`);
      if (appearance === "light" && width === 1024) {
        const memberUrl = `**/api/v1/case-suites/${target.body.id}/ddt-cases`;
        const requests: number[] = [];
        let failed = false;
        await page.route(memberUrl, async (route) => {
          const ids = (route.request().postDataJSON() as { caseIds: string[] }).caseIds;
          requests.push(ids.length);
          if (ids.length === 1 && !failed) {
            failed = true;
            await route.fulfill({
              status: 503,
              json: {
                error: {
                  code: "PLATFORM_BUSY",
                  message: "临时写入失败，请继续重试。",
                  requestId: "import-add-retry",
                },
              },
            });
          } else await route.continue();
        });
        await addDialog.getByLabel("加入原因（必填）").fill("补充 DDT 验证范围");
        await addDialog.getByRole("button", { name: "加入任务", exact: true }).click();
        await expect(addDialog).toContainText("临时写入失败，请继续重试。");
        await expect(addDialog.getByRole("status")).toContainText("5,000 / 5,001");
        await addDialog.getByRole("button", { name: "加入任务", exact: true }).click();
        await expect(addDialog).not.toBeVisible();
        await page.unroute(memberUrl);
        expect(requests).toEqual([5000, 1, 1]);
        const members = await browserJson<{ caseCount: number }>(
          page,
          `/api/v1/case-suites/${target.body.id}?view=summary`,
        );
        expect(members.status).toBe(200);
        expect(members.body.caseCount).toBe(caseIds.length);
        const exportedMembers = await page.request.get(
          `/api/v1/case-suites/${target.body.id}/export`,
        );
        expect(exportedMembers.status()).toBe(200);
        const memberWorkbook = await readExportedWorkbook(await exportedMembers.body());
        const actualIds: string[] = [];
        memberWorkbook.worksheets[0]!.eachRow((row, index) => {
          if (index > 1) actualIds.push(row.getCell(2).text);
        });
        expect(new Set(actualIds)).toEqual(new Set(caseIds));
      } else if (appearance === "dark" && width === 1536) {
        await addDialog
          .getByLabel("目标用例任务")
          .and(addDialog.locator("select"))
          .selectOption("new");
        await addDialog.getByLabel("新任务名称").fill("从本次导入新建任务");
        await addDialog.getByLabel("加入原因（必填）").fill("补充 DDT 验证范围");
        await addDialog.getByRole("button", { name: "加入任务", exact: true }).click();
        await expect(addDialog).not.toBeVisible();
      } else await addDialog.getByRole("button", { name: "取消", exact: true }).click();
    }
  }
});

test("DDT CaseID conflict strategies preserve existing data and report the outcome", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt");
  const existingCaseId = `EXISTING-${hierarchy.suffix}`;
  const addedCaseId = `ADDED-${hierarchy.suffix}`;
  const originalData = { CaseID: existingCaseId, srNum: "CORE", 环境: "original" };

  const submitImport = async (fileName: string, csv: string, strategy: string) => {
    await page.getByRole("button", { name: "导入表格", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "导入 DDT 用例" });
    await dialog.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: "text/csv",
      buffer: Buffer.from(csv, "utf8"),
    });
    await dialog.getByRole("button", { name: "开始预检" }).click();
    if (fileName !== "original.csv") {
      const conflicts = page.getByRole("dialog", { name: "解决重复列名" });
      await expect(conflicts).toBeVisible();
      await waitForUiTransitions(page);
      await conflicts.getByRole("button", { name: "应用并重新预检" }).click();
      await expect(conflicts).toBeHidden();
      await expect(dialog.locator(".ddt-preview-summary")).toContainText("预计更新1");
    }
    await dialog.getByRole("radio", { name: strategy, exact: true }).check();
    const confirmation = page.waitForResponse(
      (response) => response.url().includes("/confirm?") && response.request().method() === "POST",
    );
    await dialog.getByRole("button", { name: "确认并后台导入" }).click();
    const response = await confirmation;
    expect(response.status()).toBe(200);
    const job = (await response.json()) as { id: string };
    await expect(dialog).toBeHidden();
    return job.id;
  };
  const waitForImport = async (id: string, status: "succeeded" | "failed") => {
    await expect
      .poll(
        async () => {
          const response = await browserJson<{ status: string }>(
            page,
            ddtPath(hierarchy, `imports/${id}`),
          );
          expect(response.status).toBe(200);
          return response.body.status;
        },
        { timeout: 30_000 },
      )
      .toBe(status);
  };
  const readCase = (caseId: string) =>
    browserJson<{ data: Record<string, unknown> }>(
      page,
      ddtPath(hierarchy, `cases/${encodeURIComponent(caseId)}`),
    );
  const originalJob = await submitImport(
    "original.csv",
    `CaseID,srNum,环境\n${existingCaseId},CORE,original\n`,
    "覆盖并保留历史",
  );
  await waitForImport(originalJob, "succeeded");
  const replacementCsv = `CaseID,srNum,环境,环境\n${addedCaseId},CORE,new,secondary\n${existingCaseId},CORE,replaced,production\n`;

  const rejectedJob = await submitImport("conflict-error.csv", replacementCsv, "遇到冲突终止");
  await waitForImport(rejectedJob, "failed");
  expect((await readCase(existingCaseId)).body.data).toEqual(originalData);
  expect((await readCase(addedCaseId)).status).toBe(404);
  const failedCard = page.locator(".ddt-job").filter({ has: page.locator(".ddt-status.failed") });
  await failedCard.getByRole("button", { name: "逐文件结果", exact: true }).click();
  await expect(failedCard.getByText("conflict-error.csv", { exact: true })).toBeVisible();
  await expect(failedCard).toContainText("当前范围已存在相同 CaseID");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-case-id-conflict-${width}`);
  }

  const skippedJob = await submitImport("conflict-skip.csv", replacementCsv, "跳过已有用例");
  await waitForImport(skippedJob, "succeeded");
  expect((await readCase(existingCaseId)).body.data).toEqual(originalData);
  expect((await readCase(addedCaseId)).body.data).toEqual({
    CaseID: addedCaseId,
    srNum: "CORE",
    环境: "new",
    环境_2: "secondary",
  });
  const skippedCard = page.locator(".ddt-job").first();
  await skippedCard.getByRole("button", { name: "逐文件结果", exact: true }).click();
  await expect(skippedCard.getByText("conflict-skip.csv", { exact: true })).toBeVisible();
  await expect(skippedCard.locator(".ddt-job-results")).toContainText("跳过 1");

  const replacedJob = await submitImport(
    "conflict-overwrite.csv",
    `CaseID,srNum,环境,环境\n${existingCaseId},CORE,replaced,production\n`,
    "覆盖并保留历史",
  );
  await waitForImport(replacedJob, "succeeded");
  const replacementData = {
    CaseID: existingCaseId,
    srNum: "CORE",
    环境: "replaced",
    环境_2: "production",
  };
  expect((await readCase(existingCaseId)).body.data).toEqual(replacementData);
  const history = await browserJson<{
    items: Array<{
      changeType: string;
      before: Record<string, unknown>;
      after: Record<string, unknown>;
    }>;
  }>(page, ddtPath(hierarchy, `cases/${encodeURIComponent(existingCaseId)}/history`));
  expect(history.status).toBe(200);
  expect(history.body.items).toHaveLength(1);
  expect(history.body.items[0]).toMatchObject({
    changeType: "import_overwrite",
    before: originalData,
    after: replacementData,
  });
});

test("DDT workspace imports, edits, validates and recovers version-scoped cases", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const executionClassName = `com.example.DdtExecution${Date.now()}Test`;
  const executionClass = await importExecutionClass(page, hierarchy, executionClassName);
  const suite = await createDdtSuite(page, hierarchy, executionClass.id);

  await page.goto("/cases?tab=testng");
  const testngSearch = page.getByLabel("页内搜索用例");
  await testngSearch.fill(executionClassName);
  await expect(testngSearch).toHaveValue(executionClassName);
  const casePageDocumentRequests: string[] = [];
  const observeCasePageReload = (request: Request) => {
    if (new URL(request.url()).pathname === "/cases" && request.resourceType() === "document") {
      casePageDocumentRequests.push(request.url());
    }
  };
  page.on("request", observeCasePageReload);
  await page.getByRole("link", { name: "DDT 用例", exact: true }).click();
  await expect(page.getByText("CaseID 在当前项目版本与测试阶段内唯一")).toBeVisible();
  await page.getByRole("link", { name: "普通用例", exact: true }).click();
  await expect(testngSearch).toHaveValue(executionClassName);
  await page.getByRole("link", { name: "DDT 用例", exact: true }).click();
  page.off("request", observeCasePageReload);
  expect(casePageDocumentRequests).toEqual([]);
  await expect(page).toHaveURL(/tab=ddt(?:&|$)/u);
  await expect(page.getByRole("link", { name: "DDT 用例", exact: true })).toHaveClass(
    /(?:^|\s)active(?:\s|$)/u,
  );
  await expect(page.getByText("CaseID 在当前项目版本与测试阶段内唯一")).toBeVisible();

  await page.getByRole("button", { name: "导入表格" }).click();
  const importDialog = page.getByRole("dialog", { name: "导入 DDT 用例" });
  const workbook = buildExportWorkbook([
    {
      CaseID: `LOGIN-${hierarchy.suffix}`,
      srNum: "AUTH",
      username: "alice",
      expected: "success",
    },
    {
      CaseID: `ORDER-${hierarchy.suffix}`,
      srNum: "ORDER",
      action: "pay",
    },
  ]);
  const workbookFile = {
    name: `ddt-${hierarchy.suffix}.xlsx`,
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: workbook,
  };
  const dropzone = importDialog.locator(".ddt-dropzone .ant-upload-drag");
  await dispatchFileDrag(dropzone, "dragover", workbookFile);
  await expect(dropzone).toHaveClass(/ant-upload-drag-hover/u);
  await expect(dropzone.getByText("选择或拖入表格、ZIP 压缩包")).toBeVisible();
  await dispatchFileDrag(dropzone.locator(".ant-upload-btn"), "drop", workbookFile);
  await expect(dropzone).not.toHaveClass(/ant-upload-drag-hover/u);
  await expect(importDialog.getByText(`ddt-${hierarchy.suffix}.xlsx`)).toBeVisible();
  const previewRoute = "**/api/v1/ddt/imports/preview?**";
  const delayPreview = async (route: Route) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.continue();
  };
  await page.route(previewRoute, delayPreview);
  await importDialog.getByRole("button", { name: "开始预检" }).click();
  await expect(importDialog.getByRole("progressbar")).toBeVisible();
  await expect(importDialog.locator(".ui-operation-progress")).toContainText(/上传|解析并预检/u);
  await expect(importDialog.getByText("2", { exact: true }).first()).toBeVisible();
  await page.unroute(previewRoute, delayPreview);
  await expect(importDialog.getByText("覆盖并保留历史")).toBeVisible();
  await importDialog.getByRole("button", { name: "确认并后台导入" }).click();

  await expect(page.locator(".ddt-status.succeeded", { hasText: "已完成" })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole("tab", { name: "用例", exact: true }).click();
  await expect(
    page.getByRole("button", { name: `LOGIN-${hierarchy.suffix}`, exact: true }),
  ).toBeVisible();

  const orderCaseId = `ORDER-${hierarchy.suffix}`;
  await associateDdtSr(page, "ORDER", executionClassName);

  await page.getByLabel(`选择 ${orderCaseId}`).check();
  // Returning to the browser must not poll a hidden TestNG panel or clear DDT selection.
  const hiddenPanelRequests: string[] = [];
  const observeHiddenPanelRequest = (request: Request) => {
    if (new URL(request.url()).pathname === "/api/v1/read-models/status")
      hiddenPanelRequests.push(request.url());
  };
  page.on("request", observeHiddenPanelRequest);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  expect(hiddenPanelRequests).toEqual([]);
  page.off("request", observeHiddenPanelRequest);
  await expect(page.getByLabel(`选择 ${orderCaseId}`)).toBeChecked();
  await page.getByRole("button", { name: "加入用例任务" }).click();
  const suiteDialog = page.getByRole("dialog", { name: /将 1 条 DDT 用例加入任务/u });
  await suiteDialog
    .getByLabel("目标用例任务")
    .and(suiteDialog.locator("select"))
    .selectOption(suite.id);
  await suiteDialog.getByLabel("加入原因（必填）").fill("补充 DDT 验证范围");
  await suiteDialog.getByRole("button", { name: "加入任务" }).click();
  await expect(page.getByText(`已将 1 条 DDT 用例加入任务“${suite.name}”。`)).toBeVisible();

  const suiteDetails = await browserJson<{
    caseCount: number;
    items: Array<{ caseDefinition: { className: string } }>;
    ddtItems: Array<{
      ddtCase: { caseId: string; srNum: string; executionClass?: { className: string } };
    }>;
  }>(page, `/api/v1/case-suites/${encodeURIComponent(suite.id)}`);
  expect(suiteDetails.status).toBe(200);
  expect(suiteDetails.body).toMatchObject({
    caseCount: 2,
    items: [{ caseDefinition: { className: executionClassName } }],
    ddtItems: [
      {
        ddtCase: {
          caseId: orderCaseId,
          srNum: "ORDER",
          executionClass: { className: executionClassName },
        },
      },
    ],
  });
  await page.goto(`/case-suites/${encodeURIComponent(suite.id)}`);
  // Task membership uses a background snapshot; resource protection may defer its refresh.
  await expect(page.getByRole("region", { name: "普通用例树" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("region", { name: "DDT 用例树" })).toBeVisible();
  await page.getByText("com.example", { exact: true }).click();
  await page.getByText("SR · ORDER", { exact: true }).click();
  await expect(page.getByText(orderCaseId, { exact: true })).toBeVisible();
  await expect(page.getByText(executionClassName, { exact: true })).toHaveCount(2);

  await page.goto("/cases?tab=ddt");
  await page.getByRole("tab", { name: "用例", exact: true }).click();

  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    await expectUiIntegrity(page);
  }

  await page.getByRole("button", { name: `LOGIN-${hierarchy.suffix}`, exact: true }).click();
  const caseDetail = page.getByRole("region", { name: "DDT 用例详情" });
  await expect(page.locator(".ddt-case-browser")).toBeVisible();
  await expect(page.locator(".ddt-case-navigation")).toBeVisible();
  await expect(page.getByRole("dialog", { name: `LOGIN-${hierarchy.suffix}` })).toHaveCount(0);
  await expect(caseDetail.getByText("username", { exact: true })).toBeVisible();
  await caseDetail.getByRole("button", { name: "编辑动态字段" }).click();
  await caseDetail.getByLabel("用例数据 JSON").fill(
    JSON.stringify(
      {
        CaseID: `LOGIN-${hierarchy.suffix}`,
        srNum: "AUTH",
        username: "alice",
        expected: "success",
        owner: "quality-team",
      },
      null,
      2,
    ),
  );
  const ddtCaseMutationUrl = `**/api/v1/ddt/cases/${encodeURIComponent(`LOGIN-${hierarchy.suffix}`)}?**`;
  let conflictServed = false;
  await page.route(ddtCaseMutationUrl, async (route) => {
    if (route.request().method() !== "PATCH" || conflictServed) {
      await route.fallback();
      return;
    }
    conflictServed = true;
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "DDT_CASE_REVISION_CONFLICT",
          message: "DDT 用例已被他人修改，请刷新后重试。",
          requestId: "ddt-case-conflict-e2e",
        },
      }),
    });
  });
  await caseDetail.getByRole("button", { name: "保存修改" }).click();
  const conflictDialog = page.getByRole("dialog", { name: "DDT 用例已被其他人修改" });
  await expect(conflictDialog).toBeVisible();
  await expectUiIntegrity(page);
  await conflictDialog.getByRole("button", { name: "暂不重新加载" }).click();
  await expect(caseDetail.getByLabel("用例数据 JSON")).toHaveValue(/quality-team/u);
  await caseDetail.getByRole("button", { name: "保存修改" }).click();
  await expect(page.getByText(`已保存 LOGIN-${hierarchy.suffix}`)).toBeVisible();
  await expect(caseDetail.getByText("quality-team", { exact: true })).toBeVisible();
  await expect(caseDetail.getByText("人工编辑", { exact: true })).toBeVisible();
  // Keep interception stable until the save's follow-up reads have completed.
  await page.unroute(ddtCaseMutationUrl);
  await page.getByRole("button", { name: orderCaseId, exact: true }).click();
  await expect(caseDetail.getByRole("heading", { name: orderCaseId, exact: true })).toBeVisible();
  await expect(caseDetail.locator(".ddt-field-card", { hasText: "action" })).toContainText("pay");
  await caseDetail.getByRole("button", { name: "编辑字段 action", exact: true }).click();
  await caseDetail.getByLabel("action 的值").fill("paid");
  await caseDetail.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(caseDetail.locator(".ddt-field-card", { hasText: "action" })).toContainText("paid");
  await caseDetail.getByRole("button", { name: "编辑字段 srNum", exact: true }).click();
  await caseDetail.getByLabel("srNum 的值").fill("ORDER-UPDATED");
  await caseDetail.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(
    caseDetail.getByRole("button", { name: "编辑字段 srNum", exact: true }),
  ).toBeEnabled();
  const savedOrder = await browserJson<{ data: { srNum: string; action: string } }>(
    page,
    ddtPath(hierarchy, `cases/${encodeURIComponent(orderCaseId)}`),
  );
  expect(savedOrder.body.data).toMatchObject({ srNum: "ORDER-UPDATED", action: "paid" });
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
    await page.locator(".ddt-case-browser").scrollIntoViewIfNeeded();
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-case-workspace-fields-${width}`);
    const navigation = await page.locator(".ddt-case-navigation").boundingBox();
    const detail = await caseDetail.boundingBox();
    expect(navigation!.x + navigation!.width).toBeLessThanOrEqual(detail!.x);
  }

  await page.getByRole("tab", { name: "字段模板" }).click();
  await page.getByRole("button", { name: "新建模板" }).click();
  const templateDialog = page.getByRole("dialog", { name: "新建字段模板" });
  await templateDialog.getByLabel("srNum").fill("AUTH");
  await templateDialog.getByLabel("模板名称").fill("认证用例字段");
  await templateDialog.getByLabel("字段 1 名称").fill("owner");
  await templateDialog.getByLabel("必填").check();
  await templateDialog.getByRole("button", { name: "创建模板" }).click();
  await expect(page.getByText("认证用例字段", { exact: true })).toBeVisible();

  await page.getByRole("tab", { name: "用例", exact: true }).click();
  await page.getByLabel(`选择 LOGIN-${hierarchy.suffix}`).check();
  await page.getByRole("button", { name: "批量修改" }).click();
  const bulkDialog = page.getByRole("dialog", { name: /批量修改 1 条用例/u });
  await bulkDialog.getByLabel("字段名").fill("owner");
  await bulkDialog.getByLabel("新值").fill("release-team");
  await bulkDialog.getByRole("button", { name: "应用修改" }).click();
  await expect(bulkDialog).toBeHidden();

  await page.getByLabel(`选择 LOGIN-${hierarchy.suffix}`).check();
  const deleteRoute = "**/api/v1/ddt/cases/bulk-delete?**";
  const delayDelete = async (route: Route) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.continue();
  };
  await page.route(deleteRoute, delayDelete);
  await page.getByRole("button", { name: "移入回收站" }).click();
  await acceptSystemDialog(page, "删除 DDT 用例", "移入回收站");
  await expect(page.getByRole("progressbar", { name: "正在移入回收站进度" })).toBeVisible();
  await expect(page.getByText("已处理 0 / 1 条用例")).toBeVisible();
  await expect(page.getByText(`已将 1 条用例移入回收站。`)).toBeVisible();
  await page.unroute(deleteRoute, delayDelete);
  await page.getByRole("tab", { name: /回收站/u }).click();
  await page
    .getByRole("region", { name: "DDT 回收站", exact: true })
    .getByRole("tab", { name: /^AUTH/u })
    .click();
  const deletedRow = page.getByRole("row", { name: new RegExp(`LOGIN-${hierarchy.suffix}`) });
  await expect(deletedRow).toBeVisible();
  for (const appearance of ["light", "dark"] as const) {
    if (appearance === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
      const caseIdFits = await deletedRow
        .getByRole("cell")
        .first()
        .evaluate((cell) => {
          const range = document.createRange();
          range.selectNodeContents(cell);
          const cellBounds = cell.getBoundingClientRect();
          return Array.from(range.getClientRects()).every(
            (line) => line.left >= cellBounds.left && line.right <= cellBounds.right,
          );
        });
      expect(caseIdFits, "The recycled CaseID must remain fully readable").toBe(true);
      const actionsFit = await deletedRow
        .getByRole("cell")
        .last()
        .evaluate((cell) => {
          const cellBounds = cell.getBoundingClientRect();
          return Array.from(cell.querySelectorAll("button")).every(
            (button) => button.getBoundingClientRect().right <= cellBounds.right,
          );
        });
      expect(actionsFit, "Restore and permanent delete must both remain inside the table").toBe(
        true,
      );
      await expectUiIntegrity(page);
      await captureDdtUi(page, `ddt-recycle-populated-${appearance}-${width}`);
    }
  }
  await deletedRow.getByRole("button", { name: "恢复" }).click();
  await expect(deletedRow).toHaveCount(0);
  await page.getByRole("tab", { name: "用例", exact: true }).click();
  await expect(
    page.getByRole("button", { name: `LOGIN-${hierarchy.suffix}`, exact: true }),
  ).toBeVisible();

  const apiResult = await browserJson<{
    caseId: string;
    revision: number;
    data: Record<string, unknown> & { owner?: string };
  }>(page, ddtPath(hierarchy, `cases/${encodeURIComponent(`LOGIN-${hierarchy.suffix}`)}`));
  expect(apiResult.status).toBe(200);
  expect(apiResult.body.data.owner).toBe("release-team");

  const apiToken = await issueDdtApiToken(page, hierarchy.projectId);
  const tokenHeaders = { authorization: `Bearer ${apiToken}` };
  const tokenRead = await page.request.get(
    ddtPath(hierarchy, `cases/${encodeURIComponent(`LOGIN-${hierarchy.suffix}`)}`),
    { headers: tokenHeaders },
  );
  expect(tokenRead.status()).toBe(200);
  const tokenUpdate = await page.request.patch(
    ddtPath(hierarchy, `cases/${encodeURIComponent(`LOGIN-${hierarchy.suffix}`)}`),
    {
      headers: tokenHeaders,
      data: {
        expectedRevision: apiResult.body.revision,
        data: { ...apiResult.body.data, owner: "api-automation" },
      },
    },
  );
  expect(tokenUpdate.status()).toBe(200);

  const isolatedVersion = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${hierarchy.projectId}/versions`,
    { method: "POST", body: { name: "DDT isolated version" } },
  );
  expect(isolatedVersion.status).toBe(201);
  const isolatedStage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${hierarchy.projectId}/versions/${isolatedVersion.body.id}/stages`,
    { method: "POST", body: { name: "DDT isolated stage", description: "scope guard" } },
  );
  expect(isolatedStage.status).toBe(201);
  const isolatedRead = await page.request.get(
    ddtPath(
      { ...hierarchy, versionId: isolatedVersion.body.id, stageId: isolatedStage.body.id },
      `cases/${encodeURIComponent(`LOGIN-${hierarchy.suffix}`)}`,
    ),
    { headers: tokenHeaders },
  );
  expect(isolatedRead.status()).toBe(404);
});

test("DDT import retains consecutive drops, removes a selected file and submits the combined selection", async ({
  page,
}, testInfo) => {
  await ensureAdministrator(page);
  const scope = await createHierarchy(page);
  await selectProjectContext(page, scope.projectId, scope.versionId, scope.stageId);
  await page.goto("/cases?tab=ddt&ddtView=cases");
  await page.getByRole("button", { name: "导入表格", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导入 DDT 用例", exact: true });
  const dropzone = dialog.locator(".ant-upload-drag .ant-upload-btn");
  const upload = (name: string) => ({
    name: `${name}.csv`,
    mimeType: "text/csv",
    buffer: Buffer.from(`CaseID,srNum\n${name},SR\n`),
  });
  await dispatchFileDrag(dropzone, "drop", upload("FIRST"));
  await expect(
    dialog.getByRole("button", { name: "移除文件 FIRST.csv", exact: true }),
  ).toBeVisible();
  await dispatchFileDrag(dropzone, "drop", upload("SECOND"));
  await expect(dialog.getByRole("button", { name: /移除文件 / })).toHaveCount(2);
  await dialog.locator('input[type="file"]').setInputFiles([upload("THIRD"), upload("FOURTH")]);
  await expect(dialog.getByRole("button", { name: /移除文件 / })).toHaveCount(4);
  await dialog.getByRole("button", { name: "移除文件 THIRD.csv", exact: true }).click();
  await expect(dialog.getByRole("button", { name: /移除文件 / })).toHaveCount(3);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await expectUiIntegrity(page);
    await page.screenshot({ path: testInfo.outputPath(`incremental-import-${width}.png`) });
  }
  const response = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith("/imports/preview"),
  );
  await dialog.getByRole("button", { name: "开始预检", exact: true }).click();
  const preview = await response;
  expect(preview.status()).toBe(201);
  expect(await preview.json()).toMatchObject({ totalFiles: 3, totalRows: 3, validFiles: 3 });
  await dialog.getByRole("button", { name: "重新选择", exact: true }).click();
});

async function dispatchFileDrag(
  dropzone: Locator,
  eventType: "dragenter" | "dragover" | "drop",
  file: { name: string; mimeType: string; buffer: Buffer },
): Promise<void> {
  await dropzone.evaluate(
    (element, payload) => {
      const binary = window.atob(payload.base64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], payload.name, { type: payload.mimeType }));
      element.dispatchEvent(
        new DragEvent(payload.eventType, {
          bubbles: true,
          cancelable: true,
          dataTransfer: transfer,
        }),
      );
    },
    {
      eventType,
      name: file.name,
      mimeType: file.mimeType,
      base64: file.buffer.toString("base64"),
    },
  );
}

test("DDT SR category filters union labels and add all matching pages to a task", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const className = `com.example.CategoryFilter${Date.now()}Test`;
  const definition = await importExecutionClass(page, hierarchy, className);
  const walletCount = 207;
  await importDdtApiFixture(
    page,
    hierarchy,
    "CATEGORY-000",
    1,
    Array.from({ length: walletCount + 5 }, (_, index) => ({
      CaseID: `CATEGORY-${String(index).padStart(3, "0")}`,
      srNum:
        index < walletCount
          ? index % 2
            ? "WALLET-B"
            : "WALLET-A"
          : index < walletCount + 3
            ? "PAYMENTS"
            : index === walletCount + 3
              ? "PRO"
              : "NONE",
      CaseName: "Wallet occurs in every case name",
    })),
  );
  expect(
    (
      await browserJson(page, ddtPath(hierarchy, "execution-range"), {
        method: "POST",
        body: { caseDefinitionId: definition.id, className, included: true, expectedRevision: 0 },
      })
    ).status,
  ).toBe(200);
  const categories = new Map<string, string>();
  for (const name of ["Wallet", "Payments", "WalletPro"]) {
    const result = await browserJson<{ id: string }>(
      page,
      ddtPath(hierarchy, "requirement-categories"),
      { method: "POST", body: { name, className, expectedRevision: 0 } },
    );
    expect(result.status).toBe(200);
    categories.set(name, result.body.id);
  }
  for (const [srNum, category] of [
    ["WALLET-A", "Wallet"],
    ["WALLET-B", "Wallet"],
    ["PAYMENTS", "Payments"],
    ["PRO", "WalletPro"],
  ]) {
    expect(
      (
        await browserJson(page, ddtPath(hierarchy, "sr-categories"), {
          method: "POST",
          body: { srNum: srNum!, categoryId: categories.get(category!)!, expectedRevision: 0 },
        })
      ).status,
    ).toBe(200);
  }
  await page.goto("/cases?tab=ddt&ddtView=cases");
  const advancedFilters = page.locator(".ddt-advanced-filters .ant-collapse-header");
  await advancedFilters.click();
  const selector = page.getByRole("combobox", { name: "DDT 需求分类", exact: true });
  await selector.fill("Wal");
  await page.locator(".ant-select-dropdown:visible").getByTitle("Wallet", { exact: true }).click();
  await selector.press("Escape");
  await expect(page).toHaveURL(new RegExp(`ddtCategory=${categories.get("Wallet")}`));
  await expect(page.locator(".ddt-case-list-row")).toHaveCount(60);
  await page.getByRole("button", { name: "选择全部筛选结果", exact: true }).click();
  await expect(page.locator(".ddt-loaded-selection")).toContainText(`已选 ${walletCount} 条`);
  await page.getByRole("button", { name: "清空选择", exact: true }).click();
  await selector.fill("Pay");
  await page
    .locator(".ant-select-dropdown:visible")
    .getByTitle("Payments", { exact: true })
    .click();
  await selector.press("Escape");
  await page.getByRole("button", { name: "选择全部筛选结果", exact: true }).click();
  await expect(page.locator(".ddt-loaded-selection")).toContainText(`已选 ${walletCount + 3} 条`);
  expect(new URL(page.url()).searchParams.getAll("ddtCategory")).toEqual([
    categories.get("Wallet"),
    categories.get("Payments"),
  ]);
  await expect(page.locator(".toast-card")).toHaveCount(0);
  await advancedFilters.click();
  for (const theme of ["light", "dark"]) {
    if (theme === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page.mouse.move(190, 80);
      try {
        await expectUiIntegrity(page);
      } catch (failure) {
        await test.info().attach("active-ui-animations", {
          body: JSON.stringify(
            await page.evaluate(() =>
              document.getAnimations().map((animation) => {
                const target =
                  animation.effect instanceof KeyframeEffect ? animation.effect.target : null;
                return {
                  playState: animation.playState,
                  currentTime: animation.currentTime,
                  timing: animation.effect?.getTiming(),
                  target: target instanceof Element ? target.outerHTML.slice(0, 500) : null,
                };
              }),
            ),
          ),
          contentType: "application/json",
        });
        throw failure;
      }
      await captureDdtUi(page, `ddt-category-filter-${theme}-${width}`);
    }
    await advancedFilters.click();
    await expect(selector).toBeVisible();
    await captureDdtUi(page, `ddt-category-filter-expanded-${theme}`);
    await advancedFilters.click();
  }
  await page.getByRole("button", { name: "加入用例任务", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: `将 ${walletCount + 3} 条 DDT 用例加入任务`,
    exact: true,
  });
  const taskName = `Wallet and Payments ${hierarchy.suffix}`;
  await dialog.getByRole("textbox", { name: "新任务名称", exact: true }).fill(taskName);
  const added = page.waitForResponse(
    (response) => response.url().includes("/ddt-cases") && response.request().method() === "POST",
  );
  await dialog.getByLabel("加入原因（必填）").fill("补充 DDT 验证范围");
  await dialog.getByRole("button", { name: "加入任务", exact: true }).click();
  const response = await added;
  expect(response.status()).toBe(200);
  const createdTask = await response.json();
  expect(createdTask.caseCount).toBe(walletCount + 3);
  expect(response.request().postDataJSON().caseIds).toHaveLength(walletCount + 3);
  await expect(dialog).toBeHidden();
  await page.reload();
  await advancedFilters.click();
  await expect(selector).toHaveValue("");
  await expect(page.getByTitle("Wallet", { exact: true })).toBeVisible();
  await expect(page.getByTitle("Payments", { exact: true })).toBeVisible();
  await advancedFilters.click();
  await page.getByRole("button", { name: "选择全部筛选结果", exact: true }).click();
  await expect(page.locator(".ddt-loaded-selection")).toContainText(`已选 ${walletCount + 3} 条`);
  await page.getByRole("button", { name: "加入用例任务", exact: true }).click();
  const existingDialog = page.getByRole("dialog", {
    name: `将 ${walletCount + 3} 条 DDT 用例加入任务`,
    exact: true,
  });
  await expect(existingDialog.locator("select")).toHaveValue(createdTask.id);
  const repeated = page.waitForResponse(
    (response) =>
      response.url().includes(`/case-suites/${createdTask.id}/ddt-cases`) &&
      response.request().method() === "POST",
  );
  await existingDialog.getByLabel("加入原因（必填）").fill("补充 DDT 验证范围");
  await existingDialog.getByRole("button", { name: "加入任务", exact: true }).click();
  const repeatedResponse = await repeated;
  expect(repeatedResponse.status()).toBe(200);
  expect((await repeatedResponse.json()).caseCount).toBe(walletCount + 3);
  await expect(existingDialog).toBeHidden();
});

test("DDT CaseID search matches fragments across pages and preserves literal filters", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const rows = Array.from({ length: 62 }, (_, index) => ({
    CaseID: `PAY-${String(index).padStart(3, "0")}-WaLLeT-Flow`,
    srNum: "PAY",
    CaseName: `钱包支付验证 ${index}`,
    描述: "验证支付后账户余额与订单状态一致",
  }));
  const literalCaseId = "PAY-LITERAL%_\\-TAIL";
  await importDdtApiFixture(page, hierarchy, rows[0]!.CaseID, 1, [
    ...rows,
    { CaseID: literalCaseId, srNum: "PAY", CaseName: "特殊字符" },
    { CaseID: "PAY-中文场景-尾部", srNum: "PAY", CaseName: "中文用例" },
    { CaseID: "UNRELATED", srNum: "OTHER", CaseName: "WaLLeT is only a value" },
  ]);

  // Existing callers that omit queryMatch must also get scoped substring matching.
  const apiSearch = await browserJson<{ items: Array<{ caseId: string }> }>(
    page,
    `${ddtPath(hierarchy, "cases")}&query=wallet&limit=200`,
  );
  expect(apiSearch.status).toBe(200);
  expect(apiSearch.body.items.map((item) => item.caseId)).toEqual(rows.map((row) => row.CaseID));

  const searches: URL[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/v1/ddt/cases" && url.searchParams.has("query")) searches.push(url);
  });
  await page.goto("/cases?tab=ddt&ddtView=cases");
  const navigation = page.getByRole("region", { name: "DDT 用例导航" });
  const input = navigation.getByLabel("搜索 DDT 用例");
  const caseRows = navigation.locator(".ddt-case-list-row");
  const details = page.getByRole("region", { name: "DDT 用例详情" });
  await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/api/v1/ddt/cases" &&
        url.searchParams.get("query") === "wAlLeT" &&
        response.status() === 200
      );
    }),
    input.fill(" wAlLeT "),
  ]);
  await expect(caseRows).toHaveCount(60);
  await expect(caseRows.last()).toContainText(rows[59]!.CaseID);
  await navigation.getByRole("button", { name: "加载更多", exact: true }).click();
  await expect(caseRows).toHaveCount(62);
  await navigation.getByRole("button", { name: rows[61]!.CaseID, exact: true }).click();
  await expect(details.getByRole("heading", { name: rows[61]!.CaseID, exact: true })).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-case-fragment-search-${width}`);
  }
  await page.reload();
  await expect(input).toHaveValue(" wAlLeT ");
  await expect(caseRows).toHaveCount(60);
  await selectDdtGroup(navigation, "OTHER");
  await expect(caseRows).toHaveCount(0);
  await selectDdtGroup(navigation, "PAY");
  await expect(caseRows).toHaveCount(60);
  await input.fill("061");
  await expect(caseRows).toHaveCount(1);
  await expect(caseRows).toContainText(rows[61]!.CaseID);
  await input.fill("%_\\");
  await expect(caseRows).toHaveCount(1);
  await expect(caseRows).toContainText(literalCaseId);
  await input.fill("场景");
  await expect(caseRows).toHaveCount(1);
  await expect(caseRows).toContainText("PAY-中文场景-尾部");
  expect(searches.some((url) => url.searchParams.has("cursor"))).toBe(true);
  expect(searches.every((url) => url.searchParams.get("queryMatch") === "contains")).toBe(true);
});

test("DDT split workspace loads details on demand and keeps field edits and navigation consistent", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt");
  await page.getByRole("button", { name: "导入表格" }).click();
  const dialog = page.getByRole("dialog", { name: "导入 DDT 用例" });
  const rows = Array.from({ length: 62 }, (_, index) => ({
    CaseID: `CASE-${String(index).padStart(3, "0")}`,
    srNum: index === 61 ? "PAYMENT" : "AUTH",
    描述:
      index === 0
        ? "验证登录后能够查看用户资料。预期返回完整的姓名、角色与访问权限。"
        : `用例 ${index}`,
    enabled: true,
    retries: 2,
  }));
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "workspace-cases.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: buildExportWorkbook(rows),
  });
  await dialog.getByRole("button", { name: "开始预检" }).click();
  await expect(dialog.getByRole("button", { name: "确认并后台导入" })).toBeEnabled();
  await dialog.getByRole("button", { name: "确认并后台导入" }).click();
  await expect(page.locator(".ddt-status.succeeded")).toBeVisible({ timeout: 30_000 });

  const numericCase = await browserJson<{ revision: number; data: Record<string, string> }>(
    page,
    ddtPath(hierarchy, "cases/CASE-000"),
  );
  const typedUpdate = await browserJson(page, ddtPath(hierarchy, "cases/CASE-000"), {
    method: "PATCH",
    body: {
      expectedRevision: numericCase.body.revision,
      data: { ...numericCase.body.data, retries: 2, enabled: true },
    },
  });
  expect(typedUpdate.status).toBe(200);

  const detailRequests: string[] = [];
  page.on("request", (request) => {
    if (/\/ddt\/cases\/CASE-/u.test(new URL(request.url()).pathname))
      detailRequests.push(new URL(request.url()).pathname);
  });
  await page.getByRole("tab", { name: "用例", exact: true }).click();
  const workspace = page.locator(".ddt-case-browser");
  const details = page.getByRole("region", { name: "DDT 用例详情" });
  const navigation = page.getByRole("region", { name: "DDT 用例导航" });
  await expect(details.getByRole("heading", { name: "CASE-000", exact: true })).toBeVisible();
  await expect(navigation.locator(".ddt-case-list-row")).toHaveCount(60);
  expect(detailRequests).toHaveLength(2);
  expect(detailRequests.every((path) => path.includes("CASE-000"))).toBe(true);
  await expect(workspace.getByRole("table")).toHaveCount(0);
  await expectResponsiveDdtSidebar(page);
  expect(detailRequests).toHaveLength(2);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
    await workspace.scrollIntoViewIfNeeded();
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-case-workspace-fields-${width}`);
  }

  await details.getByRole("button", { name: "编辑字段 描述", exact: true }).click();
  await details.getByLabel("描述 的值").fill("保存前切换用例仍应保留此草稿");
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(details.getByLabel("描述 的值")).toHaveValue("保存前切换用例仍应保留此草稿");
  await page.setViewportSize({ width: 1536, height: 1024 });
  await navigation.getByRole("button", { name: "CASE-001", exact: true }).click();
  const discard = page.getByRole("dialog", { name: "放弃未保存的修改" });
  await discard.getByRole("button", { name: "继续编辑" }).click();
  await expect(details.getByLabel("描述 的值")).toHaveValue("保存前切换用例仍应保留此草稿");
  let releaseStatistics!: () => void;
  const statisticsMayFinish = new Promise<void>((resolve) => {
    releaseStatistics = resolve;
  });
  await page.route(
    "**/ddt/dashboard?*",
    async (route) => {
      await statisticsMayFinish;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await details.getByRole("button", { name: "保存修改", exact: true }).click();
    await expect(
      details.getByRole("button", { name: "编辑字段 retries", exact: true }),
    ).toBeEnabled();
    await expect(details.locator(".ddt-field-card", { hasText: "描述" })).toContainText(
      "保存前切换用例仍应保留此草稿",
    );
  } finally {
    releaseStatistics();
  }
  await details.getByRole("button", { name: "编辑字段 retries", exact: true }).click();
  await details.getByLabel("retries 的值").fill("not-a-number");
  await details.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(details.getByRole("alert")).toContainText("请输入有效的数字");
  await details.getByLabel("retries 的值").fill("4");
  await details.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(
    details.getByRole("button", { name: "编辑字段 retries", exact: true }),
  ).toBeEnabled();
  const stored = await browserJson<{ data: { retries: number; enabled: boolean; 描述: string } }>(
    page,
    ddtPath(hierarchy, "cases/CASE-000"),
  );
  expect(stored.body.data).toMatchObject({
    retries: 4,
    enabled: true,
    描述: "保存前切换用例仍应保留此草稿",
  });

  await details
    .locator(".ddt-history article")
    .last()
    .getByRole("button", { name: "恢复此版本" })
    .click();
  await expect(
    details.locator(".ddt-field-card", { hasText: "retries" }).locator("pre"),
  ).toHaveText("2");

  // A delayed response for an older selection must never replace the newer detail.
  let releaseOld!: () => void;
  const oldMayFinish = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  let oldRequested = false;
  await page.route(
    "**/ddt/cases/CASE-001?*",
    async (route) => {
      const response = await route.fetch();
      oldRequested = true;
      await oldMayFinish;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  try {
    await navigation.getByRole("button", { name: "CASE-001", exact: true }).click();
    await expect.poll(() => oldRequested).toBe(true);
    await navigation.getByRole("button", { name: "CASE-002", exact: true }).click();
    await expect(details.getByRole("heading", { name: "CASE-002", exact: true })).toBeVisible();
  } finally {
    releaseOld();
  }
  await expect(details.getByRole("heading", { name: "CASE-002", exact: true })).toBeVisible();
  await page.route(
    "**/ddt/cases/CASE-004?*",
    async (route) => {
      await route.fulfill({
        status: 503,
        json: {
          error: {
            code: "PLATFORM_BUSY",
            message: "平台暂时繁忙，请重试。",
            requestId: "ddt-detail-retry",
          },
        },
      });
    },
    { times: 1 },
  );
  await navigation.getByRole("button", { name: "CASE-004", exact: true }).click();
  await expect(details.getByRole("alert")).toContainText("平台暂时繁忙");
  await expect(details.getByRole("heading", { name: "CASE-002", exact: true })).toHaveCount(0);
  await details.getByRole("button", { name: "重试读取用例" }).click();
  await expect(details.getByRole("heading", { name: "CASE-004", exact: true })).toBeVisible();
  await navigation.getByRole("button", { name: "CASE-002", exact: true }).click();
  await navigation.getByRole("button", { name: "CASE-002", exact: true }).press("ArrowDown");
  await expect(details.getByRole("heading", { name: "CASE-003", exact: true })).toBeVisible();
  await expect(page).toHaveURL((url) => url.searchParams.get("ddtCaseId") === "CASE-003");
  await page.reload();
  await expect(details.getByRole("heading", { name: "CASE-003", exact: true })).toBeVisible();
  await page.goBack();
  await expect(details.getByRole("heading", { name: "CASE-002", exact: true })).toBeVisible();
  await page.goForward();
  await expect(details.getByRole("heading", { name: "CASE-003", exact: true })).toBeVisible();

  await navigation.getByRole("button", { name: "加载更多", exact: true }).click();
  await expect(navigation.locator(".ddt-case-list-row")).toHaveCount(62);
  await expect(navigation.getByRole("button", { name: "加载更多", exact: true })).toBeHidden();
  await selectDdtGroup(navigation, "PAYMENT");
  await expect(navigation.locator(".ddt-case-list-row")).toHaveCount(1);
  await expect(details.getByRole("heading", { name: "CASE-061", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/ddtGroup=PAYMENT/u);
  await page.reload();
  await expect(details.getByRole("heading", { name: "CASE-061", exact: true })).toBeVisible();
  await selectDdtGroup(navigation, "AUTH");
  await expect(details.getByRole("heading", { name: "CASE-000", exact: true })).toBeVisible();
  await details.getByRole("button", { name: "编辑字段 描述", exact: true }).click();
  await details.getByLabel("描述 的值").fill("浏览器后退保留草稿");
  await page.goBack();
  await page
    .getByRole("dialog", { name: "放弃未保存的修改" })
    .getByRole("button", { name: "继续编辑" })
    .click();
  await expect(details.getByLabel("描述 的值")).toHaveValue("浏览器后退保留草稿");
  await expect(page).toHaveURL(/ddtGroup=AUTH/u);
  await details.getByRole("button", { name: "取消", exact: true }).click();
  await selectDdtGroup(navigation, "PAYMENT");
  await expect(details.getByRole("heading", { name: "CASE-061", exact: true })).toBeVisible();
  await selectDdtGroup(navigation, "AUTH");
  await expect(details.getByRole("heading", { name: "CASE-000", exact: true })).toBeVisible();
  await page.goBack();
  await expect(details.getByRole("heading", { name: "CASE-061", exact: true })).toBeVisible();
  await navigation.getByLabel("搜索 DDT 用例").fill("DOES-NOT-EXIST");
  await expect(navigation.locator(".ddt-case-list-row")).toHaveCount(0);
  await expect(details.getByText("选择用例查看详情", { exact: true })).toBeVisible();
  await navigation.getByLabel("搜索 DDT 用例").fill("");
  await expect(details.getByRole("heading", { name: "CASE-061", exact: true })).toBeVisible();

  await navigation
    .locator(
      ".ddt-advanced-filters > .ant-collapse > .ant-collapse-item > .ant-collapse-header .ui-disclosure-label",
    )
    .click();
  await navigation.getByLabel("DDT 动态字段", { exact: true }).fill("描述");
  await navigation.getByLabel("动态字段值", { exact: true }).fill("用例 61");
  await expect(details.getByRole("heading", { name: "CASE-061", exact: true })).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
    await workspace.scrollIntoViewIfNeeded();
    // The filter popover intentionally covers navigation rows; check its own bounds.
    const filterBounds = await navigation.locator(".ddt-advanced-filter-fields").boundingBox();
    const workspaceBounds = await workspace.boundingBox();
    expect(filterBounds!.x).toBeGreaterThanOrEqual(workspaceBounds!.x);
    expect(filterBounds!.x + filterBounds!.width).toBeLessThanOrEqual(
      workspaceBounds!.x + workspaceBounds!.width,
    );
    expect(filterBounds!.y + filterBounds!.height).toBeLessThanOrEqual(
      workspaceBounds!.y + workspaceBounds!.height,
    );
    await captureDdtUi(page, `ddt-case-workspace-filter-${width}`);
    await navigation.getByRole("combobox", { name: "动态字段匹配方式", exact: true }).click();
    await navigation.page().getByRole("option", { name: "小于等于", exact: true }).click();
    await navigation.getByRole("combobox", { name: "动态字段匹配方式", exact: true }).click();
    await navigation.page().getByRole("option", { name: "包含", exact: true }).click();
  }
  await navigation.getByLabel("DDT 动态字段", { exact: true }).fill("");
  await navigation
    .locator(
      ".ddt-advanced-filters > .ant-collapse > .ant-collapse-item > .ant-collapse-header .ui-disclosure-label",
    )
    .click();
  const resizer = workspace.getByRole("separator", { name: "调整 CaseID 列表宽度" });
  await resizer.focus();
  const previousWidth = (await navigation.boundingBox())!.width;
  await resizer.press("ArrowRight");
  await expect
    .poll(async () => (await navigation.boundingBox())!.width)
    .toBeCloseTo(previousWidth + 20, 0);
  await navigation.getByRole("button", { name: "收起 CaseID 列表" }).click();
  await expect(navigation.locator(".ddt-case-navigation-content")).toBeHidden();
  await expect(details.getByRole("heading", { name: "CASE-061", exact: true })).toBeVisible();
  await navigation.getByRole("button", { name: "展开 CaseID 列表" }).click();
  await navigation.getByLabel("选择 CASE-061", { exact: true }).check();
  await expect(details.getByRole("heading", { name: "已选择 1 条用例" })).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
    await workspace.scrollIntoViewIfNeeded();
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-case-workspace-selection-${width}`);
  }
  await details.getByRole("button", { name: "清空选择" }).click();
  await expect(details.getByRole("heading", { name: "CASE-061", exact: true })).toBeVisible();
  expect(pageErrors).toEqual([]);
});

async function expectDdtSearchWidth(
  page: Page,
  input: Locator,
  screenshotName: string,
): Promise<void> {
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 1024 });
    await expectUiIntegrity(page);
    await expect.poll(async () => (await input.boundingBox())!.width).toBeGreaterThan(240);
    await captureDdtUi(page, `${screenshotName}-${width}`);
  }
}

async function selectDdtGroup(navigation: Locator, group: string): Promise<void> {
  await navigation.getByRole("combobox", { name: "DDT 业务分组", exact: true }).click();
  await navigation.page().getByRole("option", { name: group, exact: true }).click();
}

async function expectResponsiveDdtSidebar(page: Page): Promise<void> {
  const workspace = page.locator(".ddt-case-browser");
  const navigation = page.getByRole("region", { name: "DDT 用例导航" });
  const sizes: Array<{ width: number; height: number }> = [];
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
    { width: 2560, height: 1440 },
  ]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-responsive-sidebar-${viewport.width}`);
    const bounds = await workspace.boundingBox();
    expect(bounds).not.toBeNull();
    expect(
      bounds!.y + bounds!.height,
      "DDT workspace must fit the available viewport height",
    ).toBeLessThanOrEqual(viewport.height);
    expect(
      await navigation.locator(".ddt-case-list").evaluate((list) => list.clientHeight),
      "Filters must leave room to browse several cases at the minimum desktop size",
    ).toBeGreaterThanOrEqual(140);
    const sidebar = await navigation.boundingBox();
    sizes.push({ width: sidebar!.width, height: sidebar!.height });
  }
  expect(sizes[1]!.width, "DDT sidebar must grow with its workspace").toBeGreaterThan(
    sizes[0]!.width + 40,
  );
  expect(sizes[2]!.width).toBeGreaterThan(sizes[1]!.width);
  expect(sizes[1]!.height).toBeGreaterThan(sizes[0]!.height);
  await page.setViewportSize({ width: 1536, height: 1024 });
  const resizer = workspace.getByRole("separator", { name: "调整 CaseID 列表宽度" });
  // Ant Splitter reports its accessible value as a percentage; verify pixel
  // behavior from the visible panel, not the previous resizer implementation.
  const sidebarWidth = async () => (await navigation.boundingBox())!.width;
  await expect.poll(sidebarWidth).toBeCloseTo(sizes[1]!.width, 0);
  await expect
    .poll(async () => {
      const splitWidth = await workspace
        .locator(".ant-splitter")
        .evaluate((split) => split.clientWidth);
      return (
        Number(await resizer.getAttribute("aria-valuenow")) -
        Math.round(((await sidebarWidth()) / splitWidth) * 100)
      );
    })
    .toBe(0);
  const beforeDrag = await sidebarWidth();
  const handle = await resizer.boundingBox();
  await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + 20);
  await page.mouse.down();
  await page.mouse.move(handle!.x + handle!.width / 2 + 60, handle!.y + 20);
  await page.mouse.up();
  await expect.poll(sidebarWidth).toBeGreaterThan(beforeDrag + 40);
  const expandedWidth = await sidebarWidth();
  const expandedWorkspaceWidth = await workspace.evaluate((element) => element.clientWidth);
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect.poll(sidebarWidth).toBeLessThan(expandedWidth);
  const reducedWorkspaceWidth = await workspace.evaluate((element) => element.clientWidth);
  const reducedWidth = await sidebarWidth();
  expect(reducedWidth / reducedWorkspaceWidth).toBeCloseTo(
    expandedWidth / expandedWorkspaceWidth,
    2,
  );
  expect((await navigation.boundingBox())!.width).toBeCloseTo(reducedWidth, 0);
  await navigation.getByRole("button", { name: "收起 CaseID 列表" }).click();
  await page.setViewportSize({ width: 1536, height: 1024 });
  await expect(navigation.locator(".ddt-case-navigation-content")).toBeHidden();
  await navigation.getByRole("button", { name: "展开 CaseID 列表" }).click();
  await expect.poll(sidebarWidth).toBe(expandedWidth);
  await resizer.press("Home");
  await expect.poll(sidebarWidth).toBe(beforeDrag);
  await page
    .getByRole("navigation", { name: "用例类型" })
    .getByRole("link", { name: "普通用例", exact: true })
    .click();
  await expect(workspace).toBeHidden();
  await page.setViewportSize({ width: 1024, height: 768 });
  await page
    .getByRole("navigation", { name: "用例类型" })
    .getByRole("link", { name: "DDT 用例", exact: true })
    .click();
  await expect(workspace).toBeVisible();
  await expect.poll(async () => (await navigation.boundingBox())!.width).toBe(sizes[0]!.width);
  await page.setViewportSize({ width: 1536, height: 768 });
  await expect
    .poll(async () => (await workspace.boundingBox())!.height)
    .toBeLessThan(sizes[1]!.height - 200);
  await page.setViewportSize({ width: 1536, height: 1024 });
}

async function issueDdtApiToken(
  page: Page,
  projectId: string,
  permissions = ["case.read", "case.manage"],
): Promise<string> {
  const account = await browserJson<{ id: string }>(page, "/api/v1/service-accounts", {
    method: "POST",
    body: {
      name: uniqueName("ddt-api"),
      description: "DDT authenticated API E2E",
      projectPermissions: { [projectId]: permissions },
    },
  });
  expect(account.status).toBe(201);
  const token = await browserJson<{ token: string }>(
    page,
    `/api/v1/service-accounts/${encodeURIComponent(account.body.id)}/tokens`,
    {
      method: "POST",
      body: {
        name: "ddt-api-e2e",
        scopes: permissions,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    },
  );
  expect(token.status).toBe(201);
  expect(token.body.token).toMatch(/^af_api_/u);
  return token.body.token;
}

test("SR associations restrict candidates and automatically cover imported and moved DDT cases", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const className = `com.example.SrExecution${Date.now()}Test`;
  const definition = await importExecutionClass(page, hierarchy, className);
  await page.goto("/cases/ddt-associations");
  await page.getByRole("button", { name: "配置测试类范围" }).click();
  const searchDialog = page.getByRole("dialog", { name: "测试类候选范围", exact: true });
  await expectDdtSearchWidth(page, searchDialog.getByLabel("搜索测试类"), "ddt-class-search");
  await searchDialog.getByLabel("搜索测试类").fill("missing-class");
  await searchDialog.getByRole("button", { name: "搜索", exact: true }).click();
  await expect(searchDialog).toContainText("没有匹配的测试类");
  await searchDialog.getByLabel("搜索测试类").fill("example.srexecution");
  await searchDialog.getByRole("button", { name: "搜索", exact: true }).click();
  await expect(
    searchDialog.getByRole("button", { name: `加入 ${className}`, exact: true }),
  ).toBeEnabled();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-class-keyword-search-${width}`);
  }
  await searchDialog.getByRole("button", { name: "完成", exact: true }).click();
  const caseIds = [`SR-A-${hierarchy.suffix}`, `SR-B-${hierarchy.suffix}`];
  const importRows = async (ids: string[]) => {
    await page.goto("/cases?tab=ddt");
    await page.getByRole("button", { name: "导入表格" }).click();
    const dialog = page.getByRole("dialog", { name: "导入 DDT 用例", exact: true });
    await dialog.locator('input[type="file"]').setInputFiles({
      name: `sr-${ids.length}-${Date.now()}.xlsx`,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: buildExportWorkbook(
        ids.map((CaseID) => ({ CaseID, srNum: "PAYMENTS", description: "支付场景" })),
      ),
    });
    await dialog.getByRole("button", { name: "开始预检" }).click();
    const confirmation = page.waitForResponse(
      (response) => response.url().includes("/confirm?") && response.request().method() === "POST",
    );
    await dialog.getByRole("button", { name: "确认并后台导入" }).click();
    const response = await confirmation;
    expect(response.status()).toBe(200);
    const job = (await response.json()) as { id: string };
    // This helper imports twice; an older success card must not finish the newer import wait.
    await expect
      .poll(
        async () => {
          const result = await browserJson<{ status: string }>(
            page,
            ddtPath(hierarchy, `imports/${job.id}`),
          );
          expect(result.status).toBe(200);
          return result.body.status;
        },
        { timeout: 30_000 },
      )
      .toBe("succeeded");
  };
  await importRows(caseIds);
  const rejected = await browserJson<{ error: { code: string } }>(
    page,
    ddtPath(hierarchy, "sr-mappings"),
    { method: "POST", body: { srNum: "PAYMENTS", className, expectedRevision: 0 } },
  );
  expect(rejected.status).toBe(400);
  expect(rejected.body.error.code).toBe("DDT_EXECUTION_CLASS_OUT_OF_RANGE");
  const oldEndpoint = await browserJson<{ error: { code: string } }>(
    page,
    ddtPath(hierarchy, "cases/execution-class"),
    { method: "POST", body: { caseIds: [caseIds[0]!], className } },
  );
  expect(oldEndpoint.body.error.code).toBe("DDT_SR_MAPPING_REQUIRED");
  await associateDdtSr(page, "PAYMENTS", className);
  // A replacement JAR keeps the definition and its associations, but is not automatically promoted.
  const replacement = await importExecutionClass(
    page,
    hierarchy,
    className,
    "executeUpdatedDdtCase",
  );
  expect(replacement.id).toBe(definition.id);
  const searchAfterImport = await browserJson<{
    items: Array<{ caseDefinitionId: string; currentVersion: number }>;
  }>(page, `${ddtPath(hierarchy, "execution-classes")}&query=srexecution`);
  expect(searchAfterImport.body.items).toMatchObject([
    { caseDefinitionId: definition.id, currentVersion: 2 },
  ]);
  await page.goto("/cases?tab=ddt&ddtView=cases");
  await page.getByRole("button", { name: `快速预览 ${caseIds[0]}`, exact: true }).click();
  const inspector = page.locator(".ddt-execution-inspector");
  await expect(inspector.getByRole("heading", { name: caseIds[0]!, exact: true })).toBeVisible();
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expectUiIntegrity(page);
    const bounds = await inspector.boundingBox();
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport.height);
    await captureDdtUi(page, `ddt-responsive-inspector-${viewport.width}`);
  }
  await expect(inspector.getByRole("tab", { name: "执行与分析", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(
    inspector.getByRole("heading", { name: "全部执行历史", exact: true }),
  ).toBeInViewport();
  await expect(inspector.locator(".case-definition-summary")).toHaveCount(0);
  await inspector.getByRole("tab", { name: "测试类详情", exact: true }).click();
  await expect(inspector.locator(".case-definition-summary")).toBeVisible();
  await expect(inspector).toContainText("executeUpdatedDdtCase");
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("ddtCaseId") === caseIds[0] &&
      url.searchParams.get("ddtPanel") === "definition",
  );
  await page.reload();
  await expect(inspector.getByRole("tab", { name: "测试类详情", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(inspector).toContainText("executeUpdatedDdtCase");
  await inspector.getByRole("tab", { name: "执行与分析", exact: true }).click();
  await expect(inspector.locator(".case-execution-history")).toContainText("当前用例尚无执行记录");
  const readerToken = await issueDdtApiToken(page, hierarchy.projectId, ["case.read"]);
  const readerHeaders = { authorization: `Bearer ${readerToken}` };
  expect(
    (
      await page.request.get(ddtPath(hierarchy, "requirement-categories"), {
        headers: readerHeaders,
      })
    ).status(),
  ).toBe(200);
  expect(
    (
      await page.request.post(ddtPath(hierarchy, "requirement-categories"), {
        headers: readerHeaders,
        data: { name: "未授权分类", className, expectedRevision: 0 },
      })
    ).status(),
  ).toBe(403);
  const firstCasePath = `cases/${encodeURIComponent(caseIds[0]!)}`;
  const previewResponse = await page.request.get(ddtPath(hierarchy, `${firstCasePath}/workspace`), {
    headers: readerHeaders,
  });
  expect(previewResponse.status()).toBe(200);
  const preview = await previewResponse.json();
  expect(preview.item.data).toBeUndefined();
  expect(preview.executionDetail).toMatchObject({
    definition: { id: definition.id },
    canRun: false,
    canManage: false,
    canReadLogs: false,
    canReadSource: false,
    executionHistory: { items: [] },
    failureAnalysisHistory: { items: [] },
  });
  for (const endpoint of ["summary", "executions", "failure-analyses"]) {
    expect(
      (
        await page.request.get(ddtPath(hierarchy, `${firstCasePath}/${endpoint}`), {
          headers: readerHeaders,
        })
      ).status(),
    ).toBe(200);
  }
  expect(
    (
      await page.request.post(ddtPath(hierarchy, `${firstCasePath}/execute`), {
        headers: readerHeaders,
        data: {},
      })
    ).status(),
  ).toBe(403);
  expect(
    (
      await page.request.get(ddtPath(hierarchy, "sr-mappings"), { headers: readerHeaders })
    ).status(),
  ).toBe(200);
  for (const [path, body] of [
    ["sr-mappings", { srNum: "PAYMENTS", className: null, expectedRevision: 1 }],
    [
      "execution-range",
      { caseDefinitionId: definition.id, className, included: false, expectedRevision: 1 },
    ],
  ] as const) {
    expect(
      (
        await page.request.post(ddtPath(hierarchy, path), { headers: readerHeaders, data: body })
      ).status(),
    ).toBe(403);
  }
  const getCase = (id: string) =>
    browserJson<{
      revision: number;
      data: Record<string, string>;
      executionClass?: { caseDefinitionId: string };
    }>(page, ddtPath(hierarchy, `cases/${encodeURIComponent(id)}`));
  for (const id of caseIds)
    expect((await getCase(id)).body).toMatchObject({
      revision: 1,
      executionClass: { caseDefinitionId: definition.id },
    });
  const newCaseId = `SR-LATER-${hierarchy.suffix}`;
  await importRows([newCaseId]);
  await expect
    .poll(async () => (await getCase(newCaseId)).body.executionClass?.caseDefinitionId)
    .toBe(definition.id);
  const newCase = (await getCase(newCaseId)).body;
  const moved = await browserJson(
    page,
    ddtPath(hierarchy, `cases/${encodeURIComponent(newCaseId)}`),
    {
      method: "PATCH",
      body: { expectedRevision: newCase.revision, data: { ...newCase.data, srNum: "OTHER" } },
    },
  );
  expect(moved.status).toBe(200);
  expect((await getCase(newCaseId)).body.executionClass).toBeUndefined();
  const unboundPreview = await page.request.get(
    ddtPath(hierarchy, `cases/${encodeURIComponent(newCaseId)}/workspace`),
    { headers: readerHeaders },
  );
  expect(unboundPreview.status()).toBe(200);
  expect(await unboundPreview.json()).toMatchObject({
    historyDetail: {
      canRun: false,
      canReadLogs: false,
      canReadAnalysisEvidence: false,
      executionHistory: { items: [] },
      failureAnalysisHistory: { items: [] },
    },
  });
  await page.goto("/cases?tab=ddt&ddtView=cases");
  await page.getByRole("button", { name: `快速预览 ${newCaseId}`, exact: true }).click();
  await expect(inspector).toContainText("尚未关联执行类");
  await expect(inspector.locator(".case-execution-history")).toContainText("当前用例尚无执行记录");
  await expect(inspector.getByRole("button", { name: "立即执行", exact: true })).toHaveCount(0);
  await expect(inspector.getByRole("tab", { name: "测试类详情", exact: true })).toBeDisabled();

  await page.goto("/cases/ddt-associations");
  await setUnlinkedSrFilter(page, false);
  const srRow = page.locator('.ddt-sr-row[data-sr="PAYMENTS"]');
  await expect(srRow).toContainText(className);
  await page.getByLabel("搜索 SR", { exact: true }).fill("PAY");
  await page.getByRole("button", { name: "搜索", exact: true }).click();
  await expect(page).toHaveURL(/query=PAY/);
  await expect(page.locator('.ddt-sr-row[data-sr="OTHER"]')).toHaveCount(0);
  await page.goBack();
  await expect(page.getByLabel("搜索 SR", { exact: true })).toHaveValue("");
  await expect(page.locator('.ddt-sr-row[data-sr="OTHER"]')).toBeVisible();
  await page.route("**/api/v1/ddt/sr-mappings?**", async (route) => {
    const response = await route.fetch();
    const snapshot = (await response.json()) as {
      items: Array<{ srNum: string; executionClass?: unknown }>;
    };
    for (const item of snapshot.items) if (item.srNum === "PAYMENTS") delete item.executionClass;
    await route.fulfill({ response, json: snapshot });
  });
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(srRow).toContainText("分类执行类已删除");
  await expect(
    page.getByRole("button", { name: "解除 PAYMENTS 的关联", exact: true }),
  ).toBeVisible();
  await page.unroute("**/api/v1/ddt/sr-mappings?**");
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(srRow).toContainText(className);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 1024 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-sr-associations-${width}`);
  }
  await page.getByRole("button", { name: "配置需求分类", exact: true }).click();
  const categoryDialog = page.getByRole("dialog", { name: "需求分类", exact: true });
  await expectDdtSearchWidth(
    page,
    categoryDialog.getByLabel("搜索需求分类"),
    "ddt-category-search",
  );
  await categoryDialog.getByRole("button", { name: "删除分类 PAYMENTS 分类", exact: true }).click();
  await acceptSystemDialog(page, "删除分类“PAYMENTS 分类”", "删除分类");
  await expect(categoryDialog.getByRole("alert")).toContainText("仍使用此分类");
  await categoryDialog.getByRole("button", { name: "编辑分类 PAYMENTS 分类", exact: true }).click();
  await categoryDialog.getByLabel("分类名称", { exact: true }).fill("钱包与支付");
  await expectDdtSearchWidth(
    page,
    categoryDialog.getByLabel("搜索分类执行类"),
    "ddt-category-class-search",
  );
  await categoryDialog.getByLabel("搜索分类执行类").fill("srexecution");
  await categoryDialog.getByRole("button", { name: "搜索", exact: true }).click();
  await expect(categoryDialog.getByRole("radio", { name: className, exact: true })).toBeChecked();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-category-editor-${width}`);
  }
  await categoryDialog.getByRole("button", { name: "保存分类", exact: true }).click();
  await expect(
    categoryDialog.getByRole("button", { name: "编辑分类 钱包与支付", exact: true }),
  ).toBeVisible();
  await categoryDialog.getByRole("button", { name: "新建分类", exact: true }).click();
  await categoryDialog.getByLabel("分类名称", { exact: true }).fill("钱包与支付");
  await categoryDialog.getByRole("radio", { name: className, exact: true }).check();
  await categoryDialog.getByRole("button", { name: "保存分类", exact: true }).click();
  await expect(categoryDialog.getByRole("alert")).toContainText("同名需求分类");
  await categoryDialog.getByRole("button", { name: "返回分类列表", exact: true }).click();
  await categoryDialog.getByRole("button", { name: "编辑分类 钱包与支付", exact: true }).click();
  await categoryDialog.getByLabel("分类名称", { exact: true }).fill("PAYMENTS 分类");
  await categoryDialog.getByRole("button", { name: "保存分类", exact: true }).click();
  await expect(
    categoryDialog.getByRole("button", { name: "编辑分类 PAYMENTS 分类", exact: true }),
  ).toBeVisible();
  await categoryDialog.getByRole("button", { name: "完成", exact: true }).click();
  await page.getByRole("button", { name: "配置测试类范围" }).click();
  const range = page.getByRole("dialog", { name: "测试类候选范围", exact: true });
  await range.getByRole("button", { name: `移除 ${className}`, exact: true }).click();
  await expect(range.getByRole("alert")).toContainText("仍使用此测试类");
  await expect(page.locator(".toast-viewport")).toContainText("仍使用此测试类");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 1024 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-sr-range-${width}`);
  }
  await range.getByRole("button", { name: "完成", exact: true }).click();
  await page.getByRole("button", { name: "设置 PAYMENTS 的分类", exact: true }).click();
  const mapping = page.getByRole("dialog", { name: "设置 SR PAYMENTS 的分类", exact: true });
  await mapping.getByRole("radio", { name: "PAYMENTS 分类", exact: true }).check();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-sr-category-choice-${width}`);
  }
  const concurrent = await browserJson(page, ddtPath(hierarchy, "sr-mappings"), {
    method: "POST",
    body: { srNum: "PAYMENTS", className, expectedRevision: 1 },
  });
  expect(concurrent.status).toBe(200);
  await mapping.getByRole("button", { name: "保存 SR 分类" }).click();
  await expect(mapping.getByRole("alert")).toContainText("已被修改");
  await mapping.getByRole("button", { name: "取消" }).click();
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await page.getByRole("button", { name: "解除 PAYMENTS 的关联", exact: true }).click();
  await acceptSystemDialog(page, "解除 PAYMENTS 的关联", "解除关联");
  await expect(srRow).toContainText("未关联");
  for (const id of caseIds) expect((await getCase(id)).body.executionClass).toBeUndefined();
  await page.getByRole("button", { name: "配置需求分类", exact: true }).click();
  const categories = page.getByRole("dialog", { name: "需求分类", exact: true });
  await categories.getByRole("button", { name: "删除分类 PAYMENTS 分类", exact: true }).click();
  await acceptSystemDialog(page, "删除分类“PAYMENTS 分类”", "删除分类");
  await expect(
    categories.getByRole("button", { name: "删除分类 PAYMENTS 分类", exact: true }),
  ).toHaveCount(0);
  await categories.getByRole("button", { name: "完成", exact: true }).click();
  await page.getByRole("button", { name: "配置测试类范围" }).click();
  await range.getByRole("button", { name: `移除 ${className}`, exact: true }).click();
  await expect(range.getByRole("button", { name: `移除 ${className}`, exact: true })).toHaveCount(
    0,
  );
  await expect(range.getByRole("region", { name: "候选测试类范围" })).toContainText("候选范围为空");
});

test("public logs rerun failed Chinese DDT cases and their manual reruns without blocking HTTP", async ({
  page,
  browser,
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const caseId = "订单支付_中文场景_001";
  const className = "com.example.ChineseDdtRerun";
  const definition = await importExecutionClass(page, hierarchy, className);
  await importDdtApiFixture(page, hierarchy, caseId, 1);
  expect(
    (
      await browserJson(page, ddtPath(hierarchy, "execution-range"), {
        method: "POST",
        body: { caseDefinitionId: definition.id, className, included: true, expectedRevision: 0 },
      })
    ).status,
  ).toBe(200);
  const category = await browserJson<{ id: string }>(
    page,
    ddtPath(hierarchy, "requirement-categories"),
    {
      method: "POST",
      body: { name: "支付", className, expectedRevision: 0 },
    },
  );
  expect(category.status).toBe(200);
  expect(
    (
      await browserJson(page, ddtPath(hierarchy, "sr-categories"), {
        method: "POST",
        body: { srNum: "API-SR", categoryId: category.body.id, expectedRevision: 0 },
      })
    ).status,
  ).toBe(200);
  await uploadDdtTaskDependencies(page, hierarchy.projectId);
  const runner = await registerDdtTaskRunner(page);
  type ClaimedCase = ClaimAssignmentsResponse["assignments"][number];
  async function claimCase(batchId: string): Promise<ClaimedCase> {
    let claimed: ClaimedCase | undefined;
    await expect
      .poll(
        async () => {
          const response = await page.request.post(
            `/api/v1/runner-agents/${runner.runnerId}/claims`,
            {
              headers: { authorization: `Bearer ${runner.credential}` },
              data: {
                schemaVersion: 1,
                requestId: randomUUID(),
                availableSlots: 1,
                labels: ["linux", "java", "testng"],
                capabilities: ddtTaskCapabilities,
                waitSeconds: 0,
              },
            },
          );
          expect(response.status()).toBe(200);
          claimed = ((await response.json()) as ClaimAssignmentsResponse).assignments.find(
            (item) => item.assignment.executionSpec.batchId === batchId,
          );
          return Boolean(claimed);
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    expect(claimed!.assignment.executionSpec.className).toBe(className);
    expect(claimed!.assignment.executionSpec.adapter?.caseId).toBe(caseId);
    return claimed!;
  }
  async function completeCase(claim: ClaimedCase, status: "failed" | "succeeded"): Promise<void> {
    const response = await page.request.post(
      `/api/v1/run-attempts/${claim.assignment.attemptId}/complete`,
      {
        headers: {
          authorization: `Bearer ${runner.credential}`,
          "x-autoforge-runner-id": runner.runnerId,
        },
        data: {
          schemaVersion: 1,
          completionId: randomUUID(),
          leaseToken: claim.lease.token,
          result: {
            status,
            resultCode: status === "failed" ? "TESTNG_ASSERTIONS_FAILED" : "TESTNG_SUCCEEDED",
            summary: "中文 DDT 日志重跑验收",
            durationMs: 10,
            artifacts: [],
          },
        },
      },
    );
    expect(response.status()).toBe(200);
  }
  let firstLogVisit = true;
  let currentPublicLogUrl = "";
  async function capturePublicLog(target: Page, name: string): Promise<void> {
    const directory = process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? testInfo.outputPath("screenshots");
    await mkdir(directory, { recursive: true });
    await expectUiIntegrity(target);
    await target.screenshot({ path: resolve(directory, `${name}.png`), animations: "disabled" });
  }
  async function openLog(attemptId: string): Promise<void> {
    const shared = await browserJson<{ shareUrl: string }>(
      page,
      `/api/v1/run-attempts/${attemptId}/log-share`,
      { method: "POST" },
    );
    expect(shared.status).toBe(200);
    const publicLogUrl = new URL(shared.body.shareUrl, page.url()).href;
    currentPublicLogUrl = publicLogUrl;
    if (firstLogVisit) {
      firstLogVisit = false;
      const externalUrl = "http://outside.autoforge.test/public-log-link";
      let releaseSessionCheck!: () => void;
      const sessionCheckGate = new Promise<void>((resolve) => {
        releaseSessionCheck = resolve;
      });
      const documentRequests: string[] = [];
      const recordDocument = (request: import("@playwright/test").Request) => {
        if (
          request.isNavigationRequest() &&
          request.frame() === page.mainFrame() &&
          request.url() === publicLogUrl
        )
          documentRequests.push(request.url());
      };
      page.on("request", recordDocument);
      const sessionUrl = new URL("/api/v1/auth/session", publicLogUrl).href;
      await page.route(sessionUrl, async (route) => {
        await sessionCheckGate;
        await route.continue();
      });
      await page.route(externalUrl, (route) =>
        route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<a href="${publicLogUrl.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}">查看公开用例日志</a>`,
        }),
      );
      try {
        await page.goto(externalUrl);
        const navigation = page.waitForRequest(
          (request) => request.isNavigationRequest() && request.url() === publicLogUrl,
        );
        await page.getByRole("link", { name: "查看公开用例日志", exact: true }).click();
        const headers = await (await navigation).allHeaders();
        expect(Boolean(headers.cookie?.includes("autoforge_session="))).toBe(false);
        await expect(page.getByRole("button", { name: /正在确认登录状态…/u })).toBeVisible();
        for (const width of [1024, 1536]) {
          await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
          await capturePublicLog(page, `public-log-session-checking-${width}`);
        }
      } finally {
        releaseSessionCheck();
        await page.unroute(externalUrl);
      }
      await expect(page.getByRole("button", { name: "执行此用例", exact: true })).toBeVisible();
      await page.unroute(sessionUrl);
      page.off("request", recordDocument);
      expect(
        documentRequests,
        "recovering Strict cookies must preserve the current log document",
      ).toHaveLength(1);
    } else {
      await page.goto(publicLogUrl);
    }
    await expect(page.getByRole("heading", { name: caseId, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "执行此用例", exact: true })).toBeVisible();
  }
  try {
    const suite = await browserJson<{ id: string }>(page, "/api/v1/case-suites", {
      method: "POST",
      body: {
        projectId: hierarchy.projectId,
        projectVersionId: hierarchy.versionId,
        name: uniqueName("中文DDT重跑"),
      },
    });
    expect(suite.status).toBe(201);
    expect(
      (
        await browserJson(page, `/api/v1/case-suites/${suite.body.id}/ddt-cases`, {
          method: "POST",
          body: { testStageId: hierarchy.stageId, caseIds: [caseId], remark: "准备任务验证数据" },
        })
      ).status,
    ).toBe(200);
    await configureTaskExecution(page, suite.body.id, runner.runnerId, {
      concurrency: 1,
      retryLimit: 0,
      adapter: {
        enabled: true,
        suiteName: "Chinese DDT",
        testName: "Log rerun",
        environmentAddresses: ["10.0.0.21", "10.0.0.22"],
      },
    });
    const source = await browserJson<{ id: string }>(page, "/api/v1/run-batches", {
      method: "POST",
      body: { suiteId: suite.body.id },
    });
    expect(source.status).toBe(201);
    let claim = await claimCase(source.body.id);
    await completeCase(claim, "failed");
    await openLog(claim.assignment.attemptId);
    const detailPath = `/cases/ddt?${new URLSearchParams({
      caseId,
      projectId: hierarchy.projectId,
      projectVersionId: hierarchy.versionId,
      testStageId: hierarchy.stageId,
    })}`;
    await expectLogCaseDetail(page, detailPath, caseId, "ddt-case-history");
    for (const status of ["failed", "succeeded"] as const) {
      const submitted = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            `/api/v1/run-attempts/${claim.assignment.attemptId}/rerun`,
      );
      const controls = page.getByRole("region", { name: "手动执行环境", exact: true });
      await expect(controls).toContainText(status === "failed" ? "10.0.0.21" : "10.0.0.88");
      if (status === "failed") {
        await controls.getByRole("button", { name: "设置重跑环境 IP", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "设置重跑环境 IP", exact: true });
        const ip = dialog.getByRole("textbox", { name: "本次重跑环境 IP", exact: true });
        await expect(ip).toHaveValue("10.0.0.21");
        await expect(ip).toHaveAttribute("readonly", "");
        await dialog.getByRole("button", { name: "修改", exact: true }).click();
        await ip.fill("10.0.0.88");
        await dialog.getByRole("button", { name: "保存设置", exact: true }).click();
      }
      await controls.getByRole("button", { name: "执行此用例", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "执行此用例", exact: true })).toHaveCount(0);
      const health = await page.request.get("/api/v1/health/live", { timeout: 5_000 });
      expect(health.status()).toBe(200);
      const response = await submitted;
      expect(response.status(), await response.text()).toBe(201);
      const manual = (await response.json()) as { batchId: string };
      claim = await claimCase(manual.batchId);
      expect(claim.assignment.executionSpec.adapter?.environmentAddress).toBe("10.0.0.88");
      await completeCase(claim, status);
      await openLog(claim.assignment.attemptId);
      await expectLogCaseDetail(page, detailPath, caseId);
    }
    const apiRun = await browserJson<{ batchId: string; statusUrl: string }>(
      page,
      `/api/v1/projects/${hierarchy.projectId}/versions/${hierarchy.versionId}/case-executions`,
      {
        method: "POST",
        body: { caseId, environmentIp: "10.0.0.21" },
      },
    );
    expect(apiRun.status).toBe(201);
    const apiClaim = await claimCase(apiRun.body.batchId);
    expect(apiClaim.assignment.executionSpec.adapter).toMatchObject({
      environmentAddress: "10.0.0.21",
    });
    expect(apiClaim.assignment.executionSpec.adapter?.suiteName).toBeTruthy();
    expect(apiClaim.assignment.executionSpec.adapter?.testName).toContain(" - ");
    await completeCase(apiClaim, "failed");
    const apiResult = await browserJson(page, apiRun.body.statusUrl);
    expect(apiResult.status).toBe(200);
    expect(apiResult.body).toMatchObject({
      execution: { caseType: "ddt", displayName: caseId, attempt: { outcome: "failed" } },
    });
    const duplicateStage = await browserJson<{ id: string }>(
      page,
      `/api/v1/projects/${hierarchy.projectId}/versions/${hierarchy.versionId}/stages`,
      {
        method: "POST",
        body: { name: "同名用例阶段", description: "验证执行 API 自动定位的歧义提示" },
      },
    );
    expect(duplicateStage.status).toBe(201);
    await importDdtApiFixture(page, { ...hierarchy, stageId: duplicateStage.body.id }, caseId, 2);
    const requestInput = { caseId, environmentIp: "10.0.0.21" };
    const versionEndpoint = `/api/v1/projects/${hierarchy.projectId}/versions/${hierarchy.versionId}/case-executions`;
    const ambiguous = await browserJson(page, versionEndpoint, {
      method: "POST",
      body: requestInput,
    });
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.body).toMatchObject({ error: { code: "DDT_CASE_SCOPE_CONFLICT" } });
    const explicitStage = await browserJson<{ batchId: string }>(
      page,
      versionEndpoint.replace("/case-executions", `/stages/${hierarchy.stageId}/case-executions`),
      {
        method: "POST",
        body: requestInput,
      },
    );
    expect(explicitStage.status).toBe(201);
    await completeCase(await claimCase(explicitStage.body.batchId), "succeeded");
    const original = await browserJson<{
      status: string;
      totalRuns: number;
      failedRuns: number;
      succeededRuns: number;
    }>(page, `/api/v1/run-batches/${source.body.id}`);
    // TestNG assertion failures finish normally; their failed outcome remains authoritative.
    expect(original.body).toMatchObject({
      status: "succeeded",
      totalRuns: 1,
      failedRuns: 1,
      succeededRuns: 0,
    });
    for (const theme of ["light", "dark"]) {
      await page
        .context()
        .addCookies([{ name: "autoforge-color-mode", value: theme, url: currentPublicLogUrl }]);
      await page.reload();
      await expect(page.getByRole("button", { name: "执行此用例", exact: true })).toBeVisible();
      await expectLogCaseDetail(page, detailPath, caseId, `ddt-case-history-${theme}`);
      for (const width of [1024, 1536]) {
        await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await capturePublicLog(page, `chinese-ddt-log-rerun-${theme}-${width}`);
      }
    }
    const anonymous = await browser.newContext();
    try {
      const anonymousPage = await anonymous.newPage();
      let sessionChecks = 0;
      await anonymousPage.route(
        new URL("/api/v1/auth/session", currentPublicLogUrl).href,
        async (route) => {
          sessionChecks += 1;
          if (sessionChecks === 1)
            await route.fulfill({ status: 503, json: { error: { code: "UNAVAILABLE" } } });
          else await route.continue();
        },
      );
      await anonymousPage.goto(currentPublicLogUrl);
      const retrySession = anonymousPage.getByRole("button", {
        name: "登录状态确认失败，重试",
        exact: true,
      });
      await expect(retrySession).toBeVisible();
      for (const width of [1024, 1536]) {
        await anonymousPage.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await capturePublicLog(anonymousPage, `public-log-session-error-${width}`);
      }
      await retrySession.click();
      await expect(
        anonymousPage.getByRole("button", { name: "登录后执行此用例", exact: true }),
      ).toBeVisible();
      await expect(anonymousPage.getByRole("link", { name: "用例详情", exact: true })).toHaveCount(
        0,
      );
      await anonymousPage.getByRole("button", { name: "登录后查看用例详情", exact: true }).click();
      await expect(
        anonymousPage.getByRole("dialog", { name: "登录控制台", exact: true }),
      ).toBeVisible();
      expect(new URL(anonymousPage.url()).pathname).toBe(new URL(currentPublicLogUrl).pathname);
      await anonymousPage
        .getByRole("dialog", { name: "登录控制台", exact: true })
        .getByRole("button", { name: "关闭登录控制台", exact: true })
        .click();
      expect(anonymousPage.url()).toBe(currentPublicLogUrl);
      expect(sessionChecks).toBe(2);
      await expect(
        anonymousPage.getByRole("button", { name: "执行此用例", exact: true }),
      ).toHaveCount(0);
      for (const width of [1024, 1536]) {
        await anonymousPage.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await capturePublicLog(anonymousPage, `public-log-session-anonymous-${width}`);
      }
      await anonymousPage.getByRole("button", { name: "登录后查看用例详情", exact: true }).click();
      const loginDialog = anonymousPage.getByRole("dialog", { name: "登录控制台", exact: true });
      await loginDialog.getByLabel("用户名", { exact: true }).fill(E2E_ADMIN_USERNAME);
      await loginDialog.getByLabel("密码", { exact: true }).fill(E2E_ADMIN_PASSWORD);
      await loginDialog.getByRole("button", { name: "登录", exact: true }).click();
      await expect(
        anonymousPage.getByRole("link", { name: "用例详情", exact: true }),
      ).toBeVisible();
      expect(anonymousPage.url()).toBe(currentPublicLogUrl);
      await expectLogCaseDetail(anonymousPage, detailPath, caseId);
    } finally {
      await anonymous.close();
    }
  } finally {
    expect(
      (
        await browserJson(page, `/api/v1/runners/${runner.runnerId}`, {
          method: "PATCH",
          body: { state: "disabled" },
        })
      ).status,
    ).toBe(200);
  }
});

test("personal debug separates DDT and journey imports, drafts and data APIs", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/case-debug?tab=ddt");
  const standardCase = { CaseID: "个人普通用例", srNum: "SR123", account: "测试账号" };
  const standardPanel = page.getByRole("region", { name: "DDT调试配置", exact: true });
  const standardPicker = standardPanel.locator('select[aria-label="调试DDT 用例"]');
  await page.getByRole("button", { name: "导入表格", exact: true }).click();
  const standardImporter = page.getByRole("dialog", { name: "导入 DDT 用例", exact: true });
  await standardImporter.locator('input[type="file"]').setInputFiles({
    name: "个人普通用例.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: buildExportWorkbook([standardCase]),
  });
  await standardImporter.getByRole("button", { name: "开始预检", exact: true }).click();
  await standardImporter.getByRole("button", { name: "确认并后台导入", exact: true }).click();
  await expect(standardPanel.getByLabel("调试表格导入进度")).toContainText("导入完成", {
    timeout: 30_000,
  });
  await standardPicker.selectOption(standardCase.CaseID);
  await expect(standardPicker).toHaveValue(standardCase.CaseID);
  await page.getByRole("tab", { name: "DDT 用户旅程调试", exact: true }).click();
  await expect(page).toHaveURL(/tab=ddt-journey/u);
  const journeyPanel = page.getByRole("region", { name: "DDT 用户旅程调试配置", exact: true });
  const journeyPicker = journeyPanel.locator('select[aria-label="调试DDT 用户旅程用例"]');
  await expect(journeyPicker.locator("option")).toHaveCount(1);
  await page.getByRole("button", { name: "导入用户旅程", exact: true }).click();
  const importer = page.getByRole("dialog", { name: "导入 DDT 用户旅程用例", exact: true });
  const cases = [
    {
      caseId: "SR123_个人付款旅程",
      fields: { STEP1_action: "提交付款", STEP2_action: "查询回执" },
    },
    {
      caseId: "SR123-个人退款旅程",
      fields: { STEP1_action: "申请退款", STEP2_action: "查询退款" },
    },
  ];
  await importer.locator('input[type="file"]').setInputFiles(
    cases.map(({ caseId, fields }) => ({
      name: `${caseId}.xlsx`,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: buildExportWorkbook([fields]),
    })),
  );
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `journey-personal-import-${width}`);
  }
  await importer.getByRole("button", { name: "开始预检", exact: true }).click();
  await importer.getByRole("button", { name: "确认并后台导入", exact: true }).click();
  await expect(journeyPanel.getByLabel("调试表格导入进度")).toContainText("导入完成", {
    timeout: 30_000,
  });

  await expect(journeyPicker.locator("option")).toHaveCount(cases.length + 1);
  await journeyPicker.selectOption(cases[0]!.caseId);
  await expect(journeyPicker).toHaveValue(cases[0]!.caseId);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await page.getByRole("combobox", { name: "调试DDT 用户旅程用例" }).scrollIntoViewIfNeeded();
    await expectUiIntegrity(page);
    await captureDdtUi(page, `journey-debug-separated-${width}`);
  }

  const access = await browserJson<{ ownerUserId: string; accessKey: string }>(
    page,
    ddtPath(hierarchy, "workspace").replace("/api/v1/ddt/", "/api/v1/case-debug/ddt/"),
  );
  expect(access.status).toBe(200);
  const personalApi = `/api/v1/public/ddt/projects/${hierarchy.projectId}/versions/${hierarchy.versionId}/stages/${hierarchy.stageId}/users/${access.body.ownerUserId}/debug/${access.body.accessKey}/case`;
  await expect(journeyPanel.getByLabel("个人 DDT API")).toContainText(personalApi);
  for (const { caseId, fields } of cases) {
    const formalPath = `${ddtPath(hierarchy, `cases/${encodeURIComponent(caseId)}`)}&caseKind=journey`;
    const personalPath = formalPath.replace("/api/v1/ddt/", "/api/v1/case-debug/ddt/");
    const personal = await browserJson(page, personalPath);
    expect(personal.status).toBe(200);
    expect(personal.body).toMatchObject({
      caseId,
      kind: "journey",
      data: {
        CaseID: caseId,
        srNum: "SR123",
        用户旅程: { step2: { action: fields.STEP2_action } },
      },
    });
    expect((await browserJson(page, formalPath)).status).toBe(404);
    const standardPath = personalPath.replace("caseKind=journey", "caseKind=standard");
    expect((await browserJson(page, standardPath)).status).toBe(404);
    const raw = await page.request.get(`${personalApi}?${new URLSearchParams({ caseId })}`);
    expect(raw.status()).toBe(200);
    expect(await raw.json()).toEqual(fields);
  }
  await page.getByRole("tab", { name: "DDT 调试", exact: true }).click();
  await expect(standardPicker.locator("option")).toHaveCount(2);
  await expect(standardPicker).toHaveValue(standardCase.CaseID);
  await page.goBack();
  await expect(page).toHaveURL(/tab=ddt-journey/u);
  await expect(journeyPicker).toHaveValue(cases[0]!.caseId);
});

test("DDT journeys use dedicated import, steps and execution classes", async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const standardId = "DDT-付款";
  const srNum = "SR605";
  const journeyId = `${srNum}_付款-回执`;
  const refundJourneyId = `${srNum}-退款_回执`;
  const standardClass = "com.example.ddt.PaymentTest";
  const journeyClass = "com.example.journey.PaymentJourneyTest";
  const standardDefinition = await importExecutionClass(page, hierarchy, standardClass);
  await importExecutionClass(page, hierarchy, journeyClass);
  const suite = await createDdtSuite(page, hierarchy, standardDefinition.id);
  await importDdtApiFixture(page, hierarchy, standardId, 1, [
    { CaseID: standardId, srNum, amount: 42 },
  ]);

  await page.goto("/cases?tab=ddt&ddtView=cases");
  const nav = page.getByRole("navigation", { name: "用例类型" });
  await expect(nav.getByRole("tab")).toHaveCount(3);
  await expect(nav.getByRole("link", { name: "普通用例", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: standardId, exact: true })).toBeVisible();
  await associateDdtSr(page, srNum, standardClass);
  await nav.getByRole("link", { name: "DDT 用户旅程用例", exact: true }).click();
  await expect(page).toHaveURL(/tab=ddt-journey/u);
  await expect(page.getByRole("button", { name: standardId, exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "导入表格", exact: true }).click();
  const importer = page.getByRole("dialog", { name: "导入 DDT 用户旅程用例" });
  const journeyFile = {
    name: "钱包旅程清单.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(
      zipSync({
        [`付款/${journeyId}.xlsx`]: buildExportWorkbook([
          {
            owner: "回归测试",
            STEP1_action: "提交付款",
            STEP2_action: "查询回执",
            STEP2_expected: "付款完成",
            STEP3_action: "核对记录",
          },
        ]),
        [`退款/${refundJourneyId}.xlsx`]: buildExportWorkbook([
          {
            CaseID: "表格中的旧标识",
            srNum: "OLD-GROUP",
            owner: "退款回归",
            step01_action: "提交退款",
            STEP2_action: "核对退款回执",
          },
        ]),
      }),
    ),
  };
  await importer.locator('input[type="file"]').setInputFiles(journeyFile);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `journey-import-${width}`);
  }
  await importer.getByRole("button", { name: "开始预检" }).click();
  await importer.getByRole("button", { name: "确认并后台导入" }).click();
  await expect(page.locator(".ddt-status.succeeded").first()).toBeVisible({ timeout: 30_000 });
  await page.getByRole("tab", { name: "用例", exact: true }).click();
  await expect(page.getByRole("button", { name: journeyId, exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: refundJourneyId, exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "表格中的旧标识", exact: true })).toHaveCount(0);
  const detail = page.getByRole("region", { name: "DDT 用例详情", exact: true });
  await page.getByRole("button", { name: journeyId, exact: true }).click();
  await expect(detail.getByText("提交付款", { exact: true })).toBeVisible();
  await detail.getByRole("tab", { name: "STEP2", exact: true }).click();
  await expect(detail.getByText("查询回执", { exact: true })).toBeVisible();
  await expect(detail.getByText("提交付款", { exact: true })).toHaveCount(0);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await detail.getByText("查询回执", { exact: true }).scrollIntoViewIfNeeded();
    await captureDdtUi(page, `journey-step-details-${width}`);
  }
  await detail.getByRole("tab", { name: "共享字段", exact: true }).click();
  await expect(detail.getByText("回归测试", { exact: true })).toBeVisible();

  const journeyPath = (path: string) => `${ddtPath(hierarchy, path)}&caseKind=journey`;
  const standardPath = (path: string) => `${ddtPath(hierarchy, path)}&caseKind=standard`;
  const range = await browserJson<{ revision: number; items: unknown[] }>(
    page,
    journeyPath("execution-range"),
  );
  expect(range.body.items).toEqual([]);
  const rejected = await browserJson(page, journeyPath("execution-range"), {
    method: "POST",
    body: {
      caseDefinitionId: standardDefinition.id,
      className: standardClass,
      included: true,
      expectedRevision: range.body.revision,
    },
  });
  expect(rejected.status).toBeGreaterThanOrEqual(400);
  await associateDdtSr(page, srNum, journeyClass, "journey");
  const duplicate = await page.request.post(standardPath("imports/preview"), {
    headers: { origin: new URL(page.url()).origin },
    multipart: {
      files: {
        name: "普通用例.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        buffer: buildExportWorkbook([{ CaseID: journeyId, srNum, owner: "另一个用例" }]),
      },
    },
  });
  expect(duplicate.status()).toBe(201);
  expect(await duplicate.json()).toMatchObject({
    validFiles: 0,
    files: [{ errorSummary: expect.stringContaining("已用于另一种 DDT 用例") }],
  });
  const list = async (path: string) => {
    let items: unknown[] = [];
    await expect
      .poll(
        async () => {
          const response = await browserJson<{ items: unknown[]; error?: { code: string } }>(
            page,
            path,
          );
          if (response.status === 503 && response.body.error?.code === "PLATFORM_BUSY") {
            return response.status;
          }
          expect(response.status).toBe(200);
          items = response.body.items;
          return response.status;
        },
        { timeout: 15_000 },
      )
      .toBe(200);
    return items;
  };
  expect(await list(standardPath("cases"))).toEqual([
    expect.objectContaining({
      caseId: standardId,
      kind: "standard",
      executionClass: expect.objectContaining({ className: standardClass }),
    }),
  ]);
  const journeys = await list(journeyPath("cases"));
  expect(journeys).toHaveLength(2);
  expect(journeys).toEqual(
    expect.arrayContaining(
      [journeyId, refundJourneyId].map((caseId) =>
        expect.objectContaining({
          caseId,
          srNum,
          kind: "journey",
          executionClass: expect.objectContaining({ className: journeyClass }),
        }),
      ),
    ),
  );
  async function readPublicCase(caseId: string) {
    const response = await request.get(
      `/api/v1/public/ddt/projects/${hierarchy.projectId}/versions/${hierarchy.versionId}/stages/${hierarchy.stageId}/case?${new URLSearchParams({ caseId })}`,
    );
    expect(response.status()).toBe(200);
    return response.json();
  }
  const payment = await readPublicCase(journeyId);
  const refund = await readPublicCase(refundJourneyId);
  expect(payment).toEqual({
    owner: "回归测试",
    STEP1_action: "提交付款",
    STEP2_action: "查询回执",
    STEP2_expected: "付款完成",
    STEP3_action: "核对记录",
  });
  expect(refund).toEqual({
    CaseID: "表格中的旧标识",
    srNum: "OLD-GROUP",
    owner: "退款回归",
    step01_action: "提交退款",
    STEP2_action: "核对退款回执",
  });

  const exported = await page.request.get(journeyPath("export"));
  expect(exported.status()).toBe(200);
  expect(exported.headers()["content-type"]).toBe("application/zip");
  const entries = unzipSync(await exported.body());
  const paymentFilename = `${journeyId}.xlsx`;
  const refundFilename = `${refundJourneyId}.xlsx`;
  expect(Object.keys(entries).sort()).toEqual([paymentFilename, refundFilename].sort());
  const exportedFile = Buffer.from(entries[paymentFilename]!);
  const workbook = await readExportedWorkbook(exportedFile);
  expect(readSpreadsheetWorkbook(exportedFile, paymentFilename).SheetNames).toEqual(["data"]);
  expect(workbook.worksheets[0]!.rowCount).toBe(2);
  for (const [caseId, filename] of [
    [journeyId, paymentFilename],
    [refundJourneyId, refundFilename],
  ] as const) {
    const detail = await page.request.get(journeyPath(`cases/${encodeURIComponent(caseId)}`));
    expect(detail.status()).toBe(200);
    const parsed = parseSpreadsheet(Buffer.from(entries[filename]!), filename, [], {
      caseKind: "journey",
    });
    expect(parsed.rows.map(ddtCaseEditableData)).toEqual([
      ddtCaseEditableData((await detail.json()).data),
    ]);
  }

  const scope = new URLSearchParams({
    projectId: hierarchy.projectId,
    projectVersionId: hierarchy.versionId,
    testStageId: hierarchy.stageId,
    caseId: journeyId,
  });
  await page.goto(`/cases/ddt?${scope}`);
  await page.getByRole("button", { name: "查看旅程字段" }).click();
  const fieldsDialog = page.getByRole("dialog", { name: "用户旅程用例数据" });
  await expect(fieldsDialog).toContainText("提交付款");
  await fieldsDialog.getByRole("combobox", { name: "用户旅程步骤" }).click();
  await page.getByRole("option", { name: "STEP3", exact: true }).click();
  await expect(fieldsDialog).toContainText("核对记录");
  await expect(fieldsDialog).not.toContainText("提交付款");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `journey-full-detail-${width}`);
  }
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "返回用户旅程用例" }).click();
  await expect(page).toHaveURL(/tab=ddt-journey/u);

  const membership = await browserJson(page, `/api/v1/case-suites/${suite.id}/ddt-cases`, {
    method: "POST",
    body: {
      caseIds: [standardId, journeyId, refundJourneyId],
      testStageId: hierarchy.stageId,
      remark: "验证类型隔离",
    },
  });
  expect(membership.status, JSON.stringify(membership.body)).toBe(200);
  await page.goto(`/case-suites/${suite.id}`);
  await expect(page.getByRole("link", { name: "添加用户旅程", exact: true })).toBeVisible();
  const taskGroup = page.getByText(`SR · ${srNum}`, { exact: true });
  await expect(taskGroup).toBeVisible({ timeout: 30_000 });
  await taskGroup.click();
  await expect(page.getByText("用户旅程用例", { exact: true })).toHaveCount(2, { timeout: 30_000 });
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `journey-task-${width}`);
  }
  await uploadDdtTaskDependencies(page, hierarchy.projectId);
  const runner = await registerDdtTaskRunner(page);
  await configureTaskExecution(page, suite.id, runner.runnerId, {
    concurrency: 4,
    retryLimit: 0,
    adapter: {
      enabled: true,
      suiteName: "DDT cases",
      testName: "Journey",
      environmentAddresses: ["127.0.0.1"],
    },
  });
  const batch = await browserJson<{ id: string }>(page, "/api/v1/run-batches", {
    method: "POST",
    body: { suiteId: suite.id },
  });
  expect(batch.status, JSON.stringify(batch.body)).toBe(201);
  const runnerHeaders = {
    authorization: `Bearer ${runner.credential}`,
    "x-autoforge-runner-id": runner.runnerId,
  };
  const classByCase = new Map<string, string>();
  for (let index = 0; index < 4; index++) {
    let claim: ClaimAssignmentsResponse["assignments"][number] | undefined;
    await expect
      .poll(
        async () => {
          const response = await page.request.post(
            `/api/v1/runner-agents/${runner.runnerId}/claims`,
            {
              headers: runnerHeaders,
              data: {
                schemaVersion: 1,
                requestId: randomUUID(),
                availableSlots: 1,
                labels: ["linux", "java", "testng"],
                capabilities: ddtTaskCapabilities,
                waitSeconds: 0,
              },
            },
          );
          expect(response.status()).toBe(200);
          claim = ((await response.json()) as ClaimAssignmentsResponse).assignments[0];
          return Boolean(claim);
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    const execution = claim!.assignment;
    classByCase.set(
      execution.executionSpec.adapter?.caseId ?? "TestNG",
      execution.executionSpec.className,
    );
    const completed = await page.request.post(
      `/api/v1/run-attempts/${execution.attemptId}/complete`,
      {
        headers: runnerHeaders,
        data: {
          schemaVersion: 1,
          completionId: randomUUID(),
          leaseToken: claim!.lease.token,
          result: {
            status: "succeeded",
            resultCode: "TESTNG_SUCCEEDED",
            summary: "Journey protocol acceptance",
            durationMs: 12,
            artifacts: [],
          },
        },
      },
    );
    expect(completed.status()).toBe(200);
  }
  expect(classByCase).toEqual(
    new Map([
      [standardId, standardClass],
      [journeyId, journeyClass],
      [refundJourneyId, journeyClass],
      ["TestNG", standardClass],
    ]),
  );
  await expect
    .poll(async () => {
      return (await browserJson<{ status: string }>(page, `/api/v1/run-batches/${batch.body.id}`))
        .body.status;
    })
    .toBe("succeeded");
  await page.goto(`/run-batches/${batch.body.id}`);
  await openExecutionCaseDetails(page);
  await expect(page.getByRole("row", { name: new RegExp(journeyId, "u") })).toContainText(
    "用户旅程用例",
  );
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `journey-batch-${width}`);
  }
});

test("mixed and DDT-only tasks share execution and reject unbound members", async ({ page }) => {
  test.setTimeout(240_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const className = `com.example.Mixed${Date.now()}Test`;
  const definition = await importExecutionClass(page, hierarchy, className);
  const mixed = await createDdtSuite(page, hierarchy, definition.id);
  const caseIds = [`DDT-A-${hierarchy.suffix}`, `DDT-B-${hierarchy.suffix}`];
  await page.goto("/cases?tab=ddt");
  await page.getByRole("button", { name: "导入表格" }).click();
  const importer = page.getByRole("dialog", { name: "导入 DDT 用例", exact: true });
  await importer.locator('input[type="file"]').setInputFiles({
    name: "mixed.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      `CaseID,srNum,value\n${caseIds[0]},MIXED,first\n${caseIds[1]},MIXED,second\n`,
    ),
  });
  await importer.getByRole("button", { name: "开始预检" }).click();
  await importer.getByRole("button", { name: "确认并后台导入" }).click();
  await expect(page.locator(".ddt-status.succeeded").first()).toBeVisible({ timeout: 30_000 });

  await page.goto(`/case-suites/${mixed.id}`);
  await page.getByRole("link", { name: "添加普通用例", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`targetSuiteId=${mixed.id}`));
  await expect(page.locator('select[aria-label="目标用例任务"]')).toHaveValue(mixed.id);
  await page.goto(`/case-suites/${mixed.id}`);
  await page.getByRole("link", { name: "添加 DDT 用例", exact: true }).click();
  for (const id of caseIds) await page.getByLabel(`选择 ${id}`, { exact: true }).check();
  await page.getByRole("button", { name: "加入用例任务", exact: true }).click();
  const addDialog = page.getByRole("dialog", { name: "将 2 条 DDT 用例加入任务", exact: true });
  await expect(addDialog.locator("select")).toHaveValue(mixed.id);
  await expect(addDialog.getByRole("button", { name: "加入任务", exact: true })).toBeDisabled();
  await addDialog.getByRole("textbox", { name: "加入原因（必填）" }).fill("增加跨类型回归覆盖");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `mixed-task-add-${width}`);
  }
  await addDialog.getByRole("button", { name: "加入任务", exact: true }).click();
  await expect(addDialog).toBeHidden();
  const memberChanges = await browserJson<{ items: unknown[] }>(
    page,
    `/api/v1/case-suites/${mixed.id}/member-changes`,
  );
  expect(memberChanges.body.items[0]).toMatchObject({
    kind: "ddt",
    operation: "add",
    count: 2,
    remark: "增加跨类型回归覆盖",
  });
  const rejected = await browserJson<{
    error: { code: string; details: { blockers: Array<{ code: string }> } };
  }>(page, "/api/v1/run-batches", { method: "POST", body: { suiteId: mixed.id } });
  expect(rejected.status).toBe(400);
  expect(rejected.body.error.code).toBe("RUN_BATCH_PREFLIGHT_FAILED");
  expect(
    rejected.body.error.details.blockers.filter(
      (blocker) => blocker.code === "DDT_EXECUTION_CLASS_REQUIRED",
    ),
  ).toHaveLength(2);

  for (const id of caseIds) await page.getByLabel(`选择 ${id}`, { exact: true }).check();
  await page.getByRole("button", { name: "加入用例任务", exact: true }).click();
  await addDialog.locator("select").selectOption("new");
  const pureName = `DDT only ${hierarchy.suffix}`;
  await addDialog.getByLabel("新任务名称").fill(pureName);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-task-create-${width}`);
  }
  let failAddition = true;
  const membershipRoute = "**/api/v1/case-suites/*/ddt-cases";
  await page.route(membershipRoute, async (route) => {
    if (failAddition) {
      failAddition = false;
      await route.fulfill({
        status: 503,
        json: {
          error: {
            code: "PLATFORM_BUSY",
            message: "添加用例暂时失败，请重试。",
            requestId: "ddt-membership-retry",
          },
        },
      });
    } else await route.continue();
  });
  await addDialog.getByLabel("加入原因（必填）").fill("补充 DDT 验证范围");
  await addDialog.getByRole("button", { name: "加入任务", exact: true }).click();
  await expect(addDialog).toContainText("添加用例暂时失败，请重试。");
  await expect(addDialog).toContainText(`任务“${pureName}”已创建`);
  await expect(addDialog.getByLabel("新任务名称")).toBeDisabled();
  await captureDdtUi(page, "ddt-task-membership-retry-1536");
  await addDialog.getByRole("button", { name: "加入任务", exact: true }).click();
  await expect(addDialog).toBeHidden();
  await expect(page.getByRole("status").filter({ hasText: pureName })).toBeVisible();
  await page.unroute(membershipRoute);
  const suites = await browserJson<{ items: Array<{ id: string; name: string }> }>(
    page,
    `/api/v1/case-suites?projectId=${hierarchy.projectId}&projectVersionId=${hierarchy.versionId}`,
  );
  expect(suites.body.items.filter((suite) => suite.name === pureName)).toHaveLength(1);
  const pure = suites.body.items.find((suite) => suite.name === pureName)!;
  expect(pure).toBeTruthy();
  await associateDdtSr(page, "MIXED", className);
  await uploadDdtTaskDependencies(page, hierarchy.projectId);
  const runner = await registerDdtTaskRunner(page);
  try {
    for (const suite of [mixed, pure]) {
      await configureTaskExecution(page, suite.id, runner.runnerId, {
        concurrency: 4,
        retryLimit: 0,
        adapter: {
          enabled: true,
          suiteName: "Mixed DDT",
          testName: "Regression",
          environmentAddresses: ["127.0.0.1"],
        },
      });
      const created = await browserJson<{ id: string }>(page, "/api/v1/run-batches", {
        method: "POST",
        body: { suiteId: suite.id },
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const runCount = suite.id === mixed.id ? 3 : 2;
      const values: string[] = [];
      const ddtAttempts: Array<{ attemptId: string; caseId: string }> = [];
      for (let index = 0; index < runCount; index++) {
        type Assignment = {
          assignment: {
            attemptId: string;
            batchId: string;
            executionSpec: {
              className: string;
              adapter?: { caseId?: string };
              inputs: Array<{ inputId: string; kind: string }>;
            };
          };
          lease: { token: string };
        };
        let claim: Assignment | undefined;
        await expect
          .poll(
            async () => {
              const response = await page.request.post(
                `/api/v1/runner-agents/${runner.runnerId}/claims`,
                {
                  headers: {
                    authorization: `Bearer ${runner.credential}`,
                    "x-autoforge-runner-id": runner.runnerId,
                  },
                  data: {
                    schemaVersion: 1,
                    requestId: randomUUID(),
                    availableSlots: 1,
                    labels: ["linux", "java", "testng"],
                    capabilities: ddtTaskCapabilities,
                    waitSeconds: 0,
                  },
                },
              );
              expect(response.status()).toBe(200);
              claim = ((await response.json()) as { assignments: Assignment[] }).assignments[0];
              return Boolean(claim);
            },
            { timeout: 20_000 },
          )
          .toBe(true);
        expect(claim!.assignment.executionSpec.className).toBe(className);
        expect(
          claim!.assignment.executionSpec.inputs.some((input) => input.kind === "class-data"),
        ).toBe(false);
        const caseId = claim!.assignment.executionSpec.adapter?.caseId;
        if (caseId) {
          expect(claim!.assignment.executionSpec.adapter).toHaveProperty("ddtScope", {
            projectId: hierarchy.projectId,
            projectVersionId: hierarchy.versionId,
            testStageId: hierarchy.stageId,
          });
          // The test fetches its own data; Runner receives only the CaseID.
          const response = await page.request.get(
            `/api/v1/public/ddt/projects/${hierarchy.projectId}/versions/${hierarchy.versionId}/stages/${hierarchy.stageId}/case?${new URLSearchParams({ caseId })}`,
          );
          expect(response.status()).toBe(200);
          const content = (await response.json()) as { CaseID: string; value: string };
          expect(caseIds).toContain(content.CaseID);
          values.push(content.value);
          ddtAttempts.push({ attemptId: claim!.assignment.attemptId, caseId: content.CaseID });
        } else expect(claim!.assignment.executionSpec.adapter).not.toHaveProperty("ddtScope");
        const completed = await page.request.post(
          `/api/v1/run-attempts/${claim!.assignment.attemptId}/complete`,
          {
            headers: {
              authorization: `Bearer ${runner.credential}`,
              "x-autoforge-runner-id": runner.runnerId,
            },
            data: {
              schemaVersion: 1,
              completionId: randomUUID(),
              leaseToken: claim!.lease.token,
              result: {
                status: "succeeded",
                resultCode: "TESTNG_SUCCEEDED",
                summary: "Mixed DDT protocol acceptance",
                durationMs: 10,
                artifacts: [],
              },
            },
          },
        );
        expect(completed.status()).toBe(200);
      }
      expect(values.sort()).toEqual(["first", "second"]);
      await expect
        .poll(async () => {
          const batch = await browserJson<{ status: string; totalRuns: number }>(
            page,
            `/api/v1/run-batches/${created.body.id}`,
          );
          expect(batch.body.totalRuns).toBe(runCount);
          return batch.body.status;
        })
        .toBe("succeeded");
      const ddtAttempt = ddtAttempts[0]!;
      const share = await browserJson<{ shareUrl: string }>(
        page,
        `/api/v1/run-attempts/${ddtAttempt.attemptId}/log-share`,
        { method: "POST" },
      );
      expect(share.status).toBe(200);
      const anonymous = await page.context().browser()!.newContext();
      try {
        const publicPage = await anonymous.newPage();
        await publicPage.goto(new URL(share.body.shareUrl, page.url()).toString());
        await expect(
          publicPage.getByRole("heading", { name: ddtAttempt.caseId, exact: true }),
        ).toBeVisible();
        await expect(
          publicPage
            .getByRole("complementary")
            .locator(".share-log-fact")
            .filter({ hasText: "执行类路径" }),
        ).toContainText(className);
        await expect(
          publicPage
            .getByRole("complementary")
            .locator(".share-log-fact")
            .filter({ hasText: "用例名称（CaseID）" }),
        ).toContainText(ddtAttempt.caseId);
        for (const width of [1024, 1536]) {
          await publicPage.setViewportSize({ width, height: 960 });
          await expectUiIntegrity(publicPage);
          for (const status of await publicPage.locator(".batch-status").all()) {
            await expectReadableText(status);
          }
          await captureDdtUi(
            publicPage,
            `ddt-public-log-${suite.id === mixed.id ? "mixed" : "pure"}-${width}`,
          );
        }
      } finally {
        await anonymous.close();
      }
      await page.goto(`/run-batches/${created.body.id}`);
      await openExecutionCaseDetails(page);
      const executionRows = page.locator(".execution-case-table tbody tr");
      await expect(executionRows).toHaveCount(runCount);
      for (const width of [1024, 1536]) {
        await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await executionRows.first().scrollIntoViewIfNeeded();
        await captureDdtUi(
          page,
          `ddt-execution-metadata-${suite.id === mixed.id ? "mixed" : "pure"}-${width}`,
        );
        for (const caseId of caseIds) {
          const cell = executionRows
            .filter({ has: page.getByText(caseId, { exact: true }) })
            .locator("td")
            .first();
          const metadata = cell.locator("small");
          await expect(metadata).toHaveCount(1);
          await expect(metadata).toContainText(className);
          await expect(cell).not.toContainText("SR · MIXED");
        }
        await expectUiIntegrity(page);
      }
      await page.goto(`/case-suites/${suite.id}`);
      for (const width of [1024, 1536]) {
        await page.setViewportSize({ width, height: 960 });
        await expectUiIntegrity(page);
        await captureDdtUi(
          page,
          `${suite.id === mixed.id ? "mixed" : "ddt-only"}-task-details-${width}`,
        );
      }
    }
  } finally {
    // Keep this simulated Runner from accepting work after the test.
    await browserJson(page, `/api/v1/runners/${runner.runnerId}`, {
      method: "PATCH",
      body: { state: "disabled" },
    });
  }
});

const ddtTaskCapabilities = [
  "executor:testng-v1",
  "adapter:cotest-testng-v1",
  "adapter:ddt-insight-url-v1",
  "adapter:ddt-case-id-v1",
  "runtime:project-assets-v1",
  "isolation:cgroup-v2",
  "java:21.0.8",
  "testng:7.11.0",
];

test("DDT public API reads raw cases within URL scope and provides a responsive API tab", async ({
  page,
  request,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  const otherProject = await createHierarchy(page);
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${hierarchy.projectId}/versions`,
    {
      method: "POST",
      body: { name: "API 第二版本" },
    },
  );
  expect(version.status).toBe(201);
  const scopes = [hierarchy, otherProject];
  for (const versionId of [hierarchy.versionId, version.body.id]) {
    const stage = await browserJson<{ id: string }>(
      page,
      `/api/v1/projects/${hierarchy.projectId}/versions/${versionId}/stages`,
      {
        method: "POST",
        body: { name: "API 第二阶段" },
      },
    );
    expect(stage.status).toBe(201);
    scopes.push({ ...hierarchy, versionId, stageId: stage.body.id });
  }
  const caseId = "API-支付/%2F?#+& 空格";
  const origin = new URL(page.url()).origin;
  const publicBase = (scope: typeof hierarchy) =>
    `${origin}/api/v1/public/ddt/projects/${scope.projectId}/versions/${scope.versionId}/stages/${scope.stageId}`;
  const publicUrl = (scope: typeof hierarchy) =>
    `${publicBase(scope)}/case?${new URLSearchParams({ caseId })}`;
  for (const [index, scope] of scopes.entries()) {
    await importDdtApiFixture(page, scope, caseId, index);
    const response = await request.get(publicUrl(scope));
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({
      CaseID: caseId,
      srNum: "API-SR",
      marker: String(index),
    });
    expect(response.headers()["cache-control"]).toContain("no-store");
    expect(response.headers()["access-control-allow-origin"]).toBe("*");
    const pathResponse = await request.get(
      `${publicBase(scope)}/cases/${encodeURIComponent(caseId)}`,
    );
    expect(pathResponse.status()).toBe(200);
    expect(await pathResponse.json()).toEqual(await response.json());
  }
  const override = await request.get(`${publicUrl(hierarchy)}&projectId=${otherProject.projectId}`);
  expect(await override.json()).toMatchObject({ marker: "0" });
  const wrongScope = await request.get(
    publicUrl({ ...hierarchy, projectId: otherProject.projectId }),
  );
  expect(wrongScope.status()).toBe(404);
  const missing = await request.get(`${publicBase(hierarchy)}/case`);
  expect(missing.status()).toBe(400);
  const options = await request.fetch(publicUrl(hierarchy), {
    method: "OPTIONS",
    headers: { Origin: "https://caller.invalid", "Access-Control-Request-Method": "GET" },
  });
  expect(options.status()).toBe(204);
  for (const method of ["PATCH", "POST", "DELETE", "PUT"]) {
    expect((await request.fetch(publicUrl(hierarchy), { method, data: {} })).status()).toBe(405);
    expect(
      (
        await request.fetch(`${publicBase(hierarchy)}/cases/${encodeURIComponent(caseId)}`, {
          method,
          data: {},
        })
      ).status(),
    ).toBe(405);
  }
  const managementPath = ddtPath(hierarchy, `cases/${encodeURIComponent(caseId)}`);
  expect((await request.get(managementPath)).status()).toBe(401);
  expect((await request.get(ddtPath(hierarchy, "cases"))).status()).toBe(401);
  expect((await request.get(ddtPath(hierarchy, "recycle"))).status()).toBe(401);
  expect(
    (
      await request.get(`${managementPath.split("?")[0]}/history?${managementPath.split("?")[1]}`)
    ).status(),
  ).toBe(401);

  const current = await browserJson<{ revision: number }>(page, managementPath);
  const updatedData = {
    CaseID: caseId,
    srNum: "API-SR",
    amount: 12,
    enabled: false,
    note: null,
    Action: "确认支付",
  };
  const update = await browserJson(page, managementPath, {
    method: "PATCH",
    body: { expectedRevision: current.body.revision, data: updatedData },
  });
  expect(update.status).toBe(200);
  expect(await (await request.get(publicUrl(hierarchy))).json()).toEqual(updatedData);

  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const managementReads: string[] = [];
  const recordManagementRead = (observed: Request) => {
    if (/\/api\/v1\/ddt\/(cases|dashboard|templates|imports|recycle)(\?|$)/u.test(observed.url()))
      managementReads.push(observed.url());
  };
  page.on("request", recordManagementRead);
  await page.goto("/cases?tab=ddt&ddtView=api");
  const api = page.getByRole("region", { name: "DDT 开放 API", exact: true });
  await expect(api).toBeVisible();
  await expect(page.getByRole("tab", { name: "开放 API", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(api).toContainText("无需登录或 API Key");
  expect(managementReads).toEqual([]);
  page.off("request", recordManagementRead);
  await api.getByLabel("CaseID", { exact: true }).fill(caseId);
  await api.getByRole("button", { name: "查询用例", exact: true }).click();
  await expect(api.getByRole("region", { name: "查询结果" })).toContainText("HTTP 200");
  await expect(api.getByRole("region", { name: "查询结果" })).toContainText('"Action"');
  await api.getByRole("button", { name: "复制查询参数形式地址" }).click();
  await expect(page.locator(".toast-viewport")).toContainText("已复制到剪贴板");
  await page.getByRole("button", { name: "关闭通知", exact: true }).last().click();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-open-api-${width}`);
    await api.getByRole("combobox", { name: "示例语言", exact: true }).click();
    await page.getByRole("option", { name: "Groovy", exact: true }).click();
    await alignDdtSectionBelowTopbar(
      api.locator(".ddt-api-guide-grid").getByRole("article").first(),
    );
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-open-api-example-${width}`);
  }
  await api.getByLabel("CaseID", { exact: true }).fill(`CASE-${"很长的用例标识".repeat(60)}`);
  await api.getByRole("button", { name: "查询用例", exact: true }).click();
  await expect(api.getByRole("region", { name: "查询结果" })).toContainText("HTTP 404");
  for (const width of [1536, 1024]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await alignDdtSectionBelowTopbar(api.locator("form"));
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-open-api-long-case-id-${width}`);
  }

  await page.getByRole("tab", { name: "用例", exact: true }).click();
  await expect(page.locator(".ddt-case-browser")).toBeVisible();
  const details = page.getByRole("region", { name: "DDT 用例详情", exact: true });
  await details.getByRole("button", { name: "编辑字段 amount", exact: true }).click();
  await details.getByLabel("amount 的值").fill("123");
  await page.goBack();
  await page
    .getByRole("dialog", { name: "放弃未保存的修改" })
    .getByRole("button", { name: "继续编辑" })
    .click();
  await expect(details.getByLabel("amount 的值")).toHaveValue("123");
  await details.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("tab", { name: "开放 API", exact: true }).click();
  await expect(api).toBeVisible();
  await page.goBack();
  await expect(page.locator(".ddt-case-browser")).toBeVisible();
  await page.goForward();
  await expect(api).toBeVisible();
  await page.reload();
  await expect(api).toBeVisible();
  await selectProjectContext(
    page,
    otherProject.projectId,
    otherProject.versionId,
    otherProject.stageId,
  );
  await page.goto("/cases?tab=ddt&ddtView=api");
  await expect(api.locator(".ddt-api-endpoint").first()).toContainText(publicBase(otherProject));
  // A previously copied address remains independent of the browser's selected scope.
  expect(await (await request.get(publicUrl(hierarchy))).json()).toEqual(updatedData);

  const deleted = await browserJson(page, managementPath, { method: "DELETE" });
  expect(deleted.status).toBe(200);
  expect((await request.get(publicUrl(hierarchy))).status()).toBe(404);
  const recycle = await browserJson<{ items: Array<{ id: string }> }>(
    page,
    ddtPath(hierarchy, "recycle"),
  );
  const restored = await browserJson(
    page,
    ddtPath(hierarchy, `recycle/${recycle.body.items[0]!.id}/restore`),
    { method: "POST", body: {} },
  );
  expect(restored.status).toBe(200);
  expect(await (await request.get(publicUrl(hierarchy))).json()).toEqual(updatedData);
});

test("DDT public viewer opens scoped standard and journey fields without a session", async ({
  page,
  browser,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  const caseId = "支付确认 /?#%2F";
  const caseName = "钱包支付与订单回执";
  const longValue = `回执前缀${"字段内容".repeat(2_100)}回执末尾`;
  await importDdtApiFixture(page, hierarchy, caseId, 0, [
    {
      CaseID: caseId,
      CaseName: caseName,
      srNum: "WALLET",
      支付方式: "钱包余额",
      期望结果: "支付成功，订单状态更新为已支付",
      备注: "验证支付通知和订单回执\n核对金额及交易流水",
      长响应: longValue,
    },
  ]);
  const journeyId = "SR607_钱包付款旅程";
  const origin = new URL(page.url()).origin;
  const preview = await page.request.post(
    `${ddtPath(hierarchy, "imports/preview")}&caseKind=journey`,
    {
      headers: { origin },
      multipart: {
        files: {
          name: `${journeyId}.xlsx`,
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          buffer: buildExportWorkbook([
            {
              场景: "结账与回执",
              STEP1_操作: "提交付款",
              STEP2_操作: "核对回执",
            },
          ]),
        },
      },
    },
  );
  expect(preview.status()).toBe(201);
  const { id: jobId } = (await preview.json()) as { id: string };
  const jobPath = ddtPath(hierarchy, `imports/${jobId}`);
  const confirmation = await page.request.post(
    `${ddtPath(hierarchy, `imports/${jobId}/confirm`)}&caseKind=journey`,
    {
      headers: { origin },
      data: { conflictStrategy: "overwrite" },
    },
  );
  expect(confirmation.status()).toBe(200);
  await expect
    .poll(async () => (await (await page.request.get(jobPath)).json()).status, { timeout: 30_000 })
    .toBe("succeeded");

  const base = `${origin}/api/v1/public/ddt/projects/${hierarchy.projectId}/versions/${hierarchy.versionId}/stages/${hierarchy.stageId}`;
  const caseQuery = new URLSearchParams({ caseId });
  const viewUrl = `${base}/case/view?${caseQuery}`;
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt&ddtView=api");
  const api = page.getByRole("region", { name: "DDT 开放 API" });
  await api.getByLabel("CaseID", { exact: true }).fill(caseId);
  const viewerLink = api.getByRole("link", { name: "打开查看页" });
  await expect(viewerLink).toHaveAttribute("href", viewUrl);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await alignDdtSectionBelowTopbar(api.locator("form"));
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-open-api-view-entry-${width}`);
  }
  const popupReady = page.waitForEvent("popup");
  await viewerLink.click();
  const popup = await popupReady;
  try {
    await expect(popup.getByRole("heading", { name: caseName })).toBeVisible();
    await expect(popup.getByRole("navigation", { name: "主导航" })).toHaveCount(0);
  } finally {
    await popup.close();
  }

  const anonymous = await browser.newContext({ reducedMotion: "reduce" });
  try {
    const view = await anonymous.newPage();
    const response = await view.goto(viewUrl);
    expect(response?.status()).toBe(200);
    expect(response?.headers()["content-type"]).toContain("text/html");
    expect(response?.headers()["cache-control"]).toContain("no-store");
    expect(response?.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
    await expect(view.getByRole("heading", { name: caseName })).toBeVisible();
    await expect(view.getByRole("link", { name: "原始 JSON" })).toHaveAttribute(
      "href",
      `${new URL(base).pathname}/case?${caseQuery}`,
    );
    await expect(view.getByRole("link", { name: "使用说明" })).toHaveAttribute(
      "href",
      "/docs/ddt-cases#open-api-view",
    );
    const search = view.getByRole("textbox", { name: "搜索字段名" });
    await search.fill("长响应");
    const longRow = view.getByRole("row", { name: /长响应/u });
    await expect(longRow).not.toContainText("回执末尾");
    await longRow.getByRole("button", { name: /显示更多内容/u }).click();
    await expect(longRow).toContainText("回执末尾");
    await search.fill("期望结果");
    await expect(view.getByRole("cell", { name: "支付成功，订单状态更新为已支付" })).toBeVisible();
    await expect(view.getByRole("cell", { name: "支付方式" })).toHaveCount(0);
    await search.clear();
    await search.blur();
    await view.mouse.move(1, 1);
    for (const width of [1024, 1536]) {
      await view.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(view);
      await captureDdtUi(view, `ddt-public-view-${width}`);
    }

    expect((await view.goto(`${base}/cases/${encodeURIComponent(caseId)}/view`))?.status()).toBe(
      200,
    );
    await expect(view.getByRole("heading", { name: caseName })).toBeVisible();
    await view.goto(`${base}/case/view?${new URLSearchParams({ caseId: journeyId })}`);
    await expect(view.getByRole("heading", { name: journeyId })).toBeVisible();
    const rawJourney = await view.request.get(`${base}/cases/${encodeURIComponent(journeyId)}`);
    expect(rawJourney.status()).toBe(200);
    expect(await rawJourney.json()).toEqual({
      场景: "结账与回执",
      STEP1_操作: "提交付款",
      STEP2_操作: "核对回执",
    });
    await expect(view.getByRole("cell", { name: "提交付款" })).toBeVisible();
    await view.getByRole("tab", { name: "STEP2" }).click();
    await expect(view.getByRole("cell", { name: "核对回执" })).toBeVisible();
    await expect(view.getByRole("cell", { name: "提交付款" })).toHaveCount(0);
    for (const width of [1024, 1536]) {
      await view.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(view);
      await captureDdtUi(view, `ddt-public-journey-${width}`);
    }
    await view.getByRole("tab", { name: "共享字段" }).click();
    await expect(view.getByRole("cell", { name: "结账与回执" })).toBeVisible();
    await view.getByRole("button", { name: "切换到深色模式" }).click();
    await expect(view.locator("html")).toHaveAttribute("data-color-mode", "dark");
    await expectUiIntegrity(view);
    await captureDdtUi(view, "ddt-public-journey-dark-1536");

    const wrongScopeUrl =
      viewUrl.replace(`/stages/${hierarchy.stageId}/`, "/stages/unknown-stage/") +
      `&testStageId=${hierarchy.stageId}`;
    for (const invalidUrl of [`${base}/case/view`, wrongScopeUrl]) {
      const unavailable = await view.goto(invalidUrl);
      expect(unavailable?.headers()["content-type"]).toContain("text/html");
      await expect(view.getByRole("heading", { name: "找不到 DDT 用例" })).toBeVisible();
    }
  } finally {
    await anonymous.close();
  }
});

async function alignDdtSectionBelowTopbar(section: Locator) {
  await section.evaluate((element) => {
    element.scrollIntoView({ block: "start" });
    const topbarBottom = document.querySelector(".topbar")?.getBoundingClientRect().bottom ?? 0;
    window.scrollBy(0, -topbarBottom);
  });
}

test("DDT navigation bounds rendering, retries pages and exports every case independently of selection", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  const rows = Array.from({ length: 190 }, (_, index) => ({
    CaseID: `CASE-${String(index).padStart(3, "0")}`,
    srNum: index < 100 ? "WALLET" : "PAYMENT",
    CaseName: `原始用例 ${index}`,
    SRID: `需求-${index}`,
  }));
  await importDdtApiFixture(page, hierarchy, "CASE-000", 0, rows);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt&ddtView=cases");
  const navigation = page.getByRole("region", { name: "DDT 用例导航", exact: true });
  await expect(navigation.getByText("60 条已加载", { exact: true })).toBeVisible();
  await page.route(
    "**/api/v1/ddt/cases?*",
    async (route) => {
      if (!new URL(route.request().url()).searchParams.has("cursor")) return route.continue();
      await route.fulfill({
        status: 503,
        json: { error: { code: "PLATFORM_BUSY", message: "用例读取繁忙，请重试。" } },
      });
    },
    { times: 1 },
  );
  await navigation.getByRole("button", { name: "加载更多", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "DDT 管理工作台", exact: true }).getByRole("alert"),
  ).toContainText("用例读取繁忙");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-pagination-retry-${width}`);
  }
  await expect(navigation.getByText("60 条已加载", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "关闭错误", exact: true }).click();
  for (const count of [120, 180, 190]) {
    await navigation.getByRole("button", { name: "加载更多", exact: true }).click();
    await expect(navigation.getByText(`${count} 条已加载`, { exact: true })).toBeVisible();
  }
  await expect(navigation.getByRole("button", { name: "加载更多", exact: true })).toHaveCount(0);
  expect(await navigation.locator(".ddt-case-list-row").count()).toBeLessThan(50);
  await navigation.locator(".ddt-case-list").evaluate((element) => {
    element.scrollTop = 0;
  });
  await navigation.getByRole("button", { name: "CASE-000", exact: true }).click();
  await navigation.getByRole("button", { name: "CASE-000", exact: true }).press("ArrowDown");
  await expect(
    page
      .getByRole("region", { name: "DDT 用例详情", exact: true })
      .getByRole("heading", { name: "CASE-001", exact: true }),
  ).toBeVisible();
  for (const theme of ["light", "dark"]) {
    if (theme === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page.mouse.move(190, 80);
      await expect(page.locator(".ant-tooltip:visible")).toHaveCount(0);
      await expectUiIntegrity(page);
      await captureDdtUi(page, `ddt-paged-export-${theme}-${width}`);
    }
  }
  await navigation.getByRole("textbox", { name: "搜索 DDT 用例" }).fill("CASE-000");
  await expect(navigation.getByText("1 条已加载", { exact: true })).toBeVisible();
  await navigation.getByLabel("选择 CASE-000", { exact: true }).check();
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出全部用例", exact: true }).click();
  const download = await downloadEvent;
  expect(await download.failure()).toBeNull();
  await download.saveAs(test.info().outputPath("ddt-all-cases.xlsx"));
  expect(download.suggestedFilename()).toMatch(
    /^DDT 1\.1-DDT 验收_DDT用例清单_全部用例_\d{8}-\d{6}\.xlsx$/u,
  );
  const content = await readFile((await download.path())!);
  const exported = parseSpreadsheet(content, download.suggestedFilename());
  expect(exported.rows).toEqual(rows);
  await expect(page.getByRole("button", { name: "导出全部用例", exact: true })).toBeEnabled();
  await expect(navigation.getByLabel("选择 CASE-000", { exact: true })).toBeChecked();
  const selectedDownloadEvent = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出当前范围", exact: true }).click();
  const selectedDownload = await selectedDownloadEvent;
  expect(selectedDownload.suggestedFilename()).toMatch(
    /^DDT 1\.1-DDT 验收_DDT用例清单_已选用例_\d{8}-\d{6}\.xlsx$/u,
  );
  const selectedRows = parseSpreadsheet(
    await readFile((await selectedDownload.path())!),
    selectedDownload.suggestedFilename(),
  ).rows;
  expect(selectedRows).toEqual([rows[0]]);
  const filtered = await page.request.get(`${ddtPath(hierarchy, "export")}&srNum=WALLET`);
  expect(filtered.status()).toBe(200);
  expect(parseSpreadsheet(await filtered.body(), "wallet.xlsx").rows).toEqual(
    rows.filter((row) => row.srNum === "WALLET"),
  );
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    "**/api/v1/ddt/export?*",
    async (route) => {
      await pending;
      await route.abort("aborted");
    },
    { times: 1 },
  );
  try {
    await page.getByRole("button", { name: "导出全部用例", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "正在准备全部用例…" })).toBeVisible();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      await captureDdtUi(page, `ddt-export-preparing-${width}`);
    }
    await page.getByRole("button", { name: "取消导出", exact: true }).click();
    await expect(page.getByRole("button", { name: "导出全部用例", exact: true })).toBeEnabled();
  } finally {
    release();
  }
});

test("DDT full and current-range exports preserve heterogeneous SR schemas without expanding blank cells", async ({
  page,
}, testInfo) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  const fileCount = 128;
  const entries = Object.fromEntries(
    Array.from({ length: fileCount }, (_, index) => {
      const suffix = String(index).padStart(3, "0");
      return [
        `SR-${suffix}.csv`,
        Buffer.from(
          `CaseID,srNum,参数_${suffix}\nSCHEMA-${suffix}-0,Wallet-${suffix},值-${suffix}-0\nSCHEMA-${suffix}-1,Wallet-${suffix},值-${suffix}-1\n`,
        ),
      ];
    }),
  );
  const headers = { origin: new URL(page.url()).origin };
  const preview = await page.request.post(ddtPath(hierarchy, "imports/preview"), {
    headers,
    multipart: {
      files: {
        name: "schemas.zip",
        mimeType: "application/zip",
        buffer: Buffer.from(zipSync(entries)),
      },
    },
  });
  expect(preview.status()).toBe(201);
  const job = (await preview.json()) as { id: string };
  expect(
    (
      await page.request.post(ddtPath(hierarchy, `imports/${job.id}/confirm`), {
        headers,
        data: { conflictStrategy: "overwrite" },
      })
    ).status(),
  ).toBe(200);
  await expect
    .poll(
      async () =>
        (
          (await (await page.request.get(ddtPath(hierarchy, `imports/${job.id}`))).json()) as {
            status: string;
          }
        ).status,
      { timeout: 60_000 },
    )
    .toBe("succeeded");
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt&ddtView=cases");
  await expect(
    page
      .getByRole("region", { name: "DDT 用例导航", exact: true })
      .getByText("60 条已加载", { exact: true }),
  ).toBeVisible();
  for (const name of ["导出全部用例", "导出当前范围"]) {
    const event = page.waitForEvent("download");
    await page.getByRole("button", { name, exact: true }).click();
    const download = await event;
    expect(await download.failure()).toBeNull();
    const path = testInfo.outputPath(
      name === "导出全部用例" ? "heterogeneous-all.xlsx" : "heterogeneous-current.xlsx",
    );
    await download.saveAs(path);
    const bytes = await readFile(path);
    const sheet = strFromU8(unzipSync(bytes)["xl/worksheets/sheet1.xml"]!);
    expect([...sheet.matchAll(/<c\s/g)]).toHaveLength(fileCount * 2 * 3 + fileCount + 2);
    const exported = parseSpreadsheet(bytes, download.suggestedFilename());
    expect(exported.rows).toHaveLength(fileCount * 2);
    expect(exported.columns).toHaveLength(fileCount + 2);
    expect(exported.columns).toEqual([
      "CaseID",
      "srNum",
      ...Array.from({ length: fileCount }, (_, index) => `参数_${String(index).padStart(3, "0")}`),
    ]);
    const remainingIds = new Set(
      Array.from({ length: fileCount }, (_, index) =>
        [0, 1].map((offset) => `SCHEMA-${String(index).padStart(3, "0")}-${offset}`),
      ).flat(),
    );
    for (const row of exported.rows) {
      const caseId = String(row.CaseID);
      expect(remainingIds.delete(caseId)).toBe(true);
      const [, suffix, offset] = caseId.split("-");
      expect(row).toEqual({
        CaseID: caseId,
        srNum: `Wallet-${suffix}`,
        ...Object.fromEntries(
          Array.from({ length: fileCount }, (_, index) => {
            const columnSuffix = String(index).padStart(3, "0");
            return [
              `参数_${columnSuffix}`,
              columnSuffix === suffix ? `值-${suffix}-${offset}` : "",
            ];
          }),
        ),
      });
    }
    expect(remainingIds.size).toBe(0);
    if (name === "导出全部用例") {
      const target = await createHierarchy(page);
      const reimport = await page.request.post(ddtPath(target, "imports/preview"), {
        headers,
        multipart: {
          files: {
            name: "full-export.xlsx",
            mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            buffer: bytes,
          },
        },
      });
      expect(reimport.status()).toBe(201);
      const reimportJob = (await reimport.json()) as {
        id: string;
        totalRows: number;
        validFiles: number;
      };
      expect(reimportJob).toMatchObject({ totalRows: fileCount * 2, validFiles: 1 });
      expect(
        (
          await page.request.post(ddtPath(target, `imports/${reimportJob.id}/confirm`), {
            headers,
            data: { conflictStrategy: "overwrite" },
          })
        ).status(),
      ).toBe(200);
      await expect
        .poll(
          async () =>
            (
              (await (
                await page.request.get(ddtPath(target, `imports/${reimportJob.id}`))
              ).json()) as { status: string }
            ).status,
          { timeout: 60_000 },
        )
        .toBe("succeeded");
      const roundTrip = await page.request.get(ddtPath(target, "export"));
      expect(roundTrip.status()).toBe(200);
      expect(parseSpreadsheet(await roundTrip.body(), "roundtrip.xlsx").rows).toEqual(
        exported.rows,
      );
    }
    await expect(page.getByRole("button", { name: "导出全部用例", exact: true })).toBeEnabled();
  }
  for (const theme of ["light", "dark"]) {
    if (theme === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      await page.screenshot({
        path: testInfo.outputPath(`ddt-schema-export-${theme}-${width}.png`),
      });
    }
  }
});

test("DDT full-scope export merges column aliases and can be imported again", async ({ page }) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await importDdtApiFixture(page, hierarchy, "EXPORT-A", 0, [
    { CaseID: "EXPORT-A", srNum: "EXPORT", CaseName: "First", owner: "Alice" },
  ]);
  await importDdtApiFixture(page, hierarchy, "EXPORT-B", 0, [
    { CaseID: "EXPORT-B", srNum: "EXPORT", casename: "Second", Owner: "Bob" },
  ]);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt&ddtView=cases");
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出当前范围", exact: true }).click();
  const download = await downloadPromise;
  expect(await download.failure()).toBeNull();
  const content = await readFile((await download.path())!);
  const exported = parseSpreadsheet(content, download.suggestedFilename());
  expect(exported.columns).toEqual(["CaseID", "srNum", "CaseName", "owner"]);
  const expectedRows = [
    { CaseID: "EXPORT-A", srNum: "EXPORT", CaseName: "First", owner: "Alice" },
    { CaseID: "EXPORT-B", srNum: "EXPORT", CaseName: "Second", owner: "Bob" },
  ];
  expect(exported.rows).toEqual(expectedRows);

  const selected = await page.request.get(`${ddtPath(hierarchy, "export")}&caseId=EXPORT-B`);
  expect(selected.status()).toBe(200);
  expect(parseSpreadsheet(await selected.body(), "selected.xlsx").rows).toEqual([
    { CaseID: "EXPORT-B", srNum: "EXPORT", casename: "Second", Owner: "Bob" },
  ]);
  const target = await createHierarchy(page);
  const headers = { origin: new URL(page.url()).origin };
  const preview = await page.request.post(ddtPath(target, "imports/preview"), {
    headers,
    multipart: {
      files: {
        name: "exported.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        buffer: content,
      },
    },
  });
  expect(preview.status()).toBe(201);
  const job = (await preview.json()) as { id: string; validFiles: number; totalRows: number };
  expect(job).toMatchObject({ validFiles: 1, totalRows: 2 });
  expect(
    (
      await page.request.post(ddtPath(target, `imports/${job.id}/confirm`), {
        headers,
        data: { conflictStrategy: "overwrite" },
      })
    ).status(),
  ).toBe(200);
  await expect
    .poll(
      async () => {
        const response = await page.request.get(ddtPath(target, `imports/${job.id}`));
        return ((await response.json()) as { status: string }).status;
      },
      { timeout: 30_000 },
    )
    .toBe("succeeded");
  for (const expected of expectedRows) {
    const stored = await page.request.get(
      ddtPath(target, `cases/${encodeURIComponent(expected.CaseID)}`),
    );
    expect(stored.status()).toBe(200);
    expect(((await stored.json()) as { data: unknown }).data).toEqual(expected);
  }
  const roundTrip = await page.request.get(ddtPath(target, "export"));
  expect(roundTrip.status()).toBe(200);
  expect(parseSpreadsheet(await roundTrip.body(), "round-trip.xlsx").rows).toEqual(expectedRows);
  const original = await page.request.get(ddtPath(hierarchy, "cases/EXPORT-B"));
  expect(original.status()).toBe(200);
  expect(((await original.json()) as { data: unknown }).data).toEqual({
    CaseID: "EXPORT-B",
    srNum: "EXPORT",
    casename: "Second",
    Owner: "Bob",
  });
});

test("DDT advanced search replaces exact values across cases and journey steps", async ({
  page,
  request,
}) => {
  test.setTimeout(150_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  const caseId = "SR721-精确替换示例";
  const fields = {
    CaseID: caseId,
    srNum: "SR721",
    exact: "abc",
    second: "abc",
    short: "ab",
    longer: "abcd",
    uppercase: "ABC",
    abc: "字段名保留",
    padded: " abc ",
    number: 42,
    numberText: "42",
  };
  await importDdtApiFixture(page, hierarchy, caseId, 0, [
    fields,
    ...Array.from({ length: 16 }, (_, index) => ({
      CaseID: `SR721-match-${index}`,
      srNum: "SR721",
      exact: "abc",
    })),
    { CaseID: "abc", srNum: "abc", exact: "abcd" },
  ]);
  const journeyId = "SR722_用户旅程替换示例";
  await importDdtApiFixture(
    page,
    hierarchy,
    journeyId,
    0,
    [{ STEP1_结果: "abc", STEP2_结果: "abcd", STEP2_abc: "字段名保留" }],
    "journey",
  );
  const origin = new URL(page.url()).origin;
  const standardPath = `${ddtPath(hierarchy, `cases/${encodeURIComponent(caseId)}`)}&caseKind=standard`;
  const journeyPath = `${ddtPath(hierarchy, `cases/${encodeURIComponent(journeyId)}`)}&caseKind=journey`;
  const original = (await (await page.request.get(standardPath)).json()) as { revision: number };
  const saved = await page.request.patch(standardPath, {
    headers: { origin },
    data: { expectedRevision: original.revision, data: fields },
  });
  expect(saved.status()).toBe(200);
  const journeyBefore = (await (await page.request.get(journeyPath)).json()).data;

  const readerToken = await issueDdtApiToken(page, hierarchy.projectId, ["case.read"]);
  const previewUrl = `${ddtPath(hierarchy, "value-replacement")}&caseKind=standard`;
  expect(
    (
      await request.post(previewUrl, {
        headers: { origin, authorization: `Bearer ${readerToken}` },
        data: { operation: "preview", originalValue: "abc", replacementValue: "edf" },
      })
    ).status(),
  ).toBe(403);
  expect(
    (
      await page.request.post(ddtPath(hierarchy, "value-replacement"), {
        headers: { origin },
        data: { operation: "preview", originalValue: "abc", replacementValue: "edf" },
      })
    ).status(),
  ).toBe(400);

  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const deferOnce = new Set(["preview", "apply"]);
  await page.route("**/api/v1/ddt/value-replacement?**", async (route) => {
    const { operation } = route.request().postDataJSON() as { operation: string };
    if (!deferOnce.delete(operation)) return route.continue();
    await route.fulfill({
      status: 503,
      json: {
        error: { code: "DDT_VALUE_REPLACEMENT_DEFERRED", message: "字段值替换繁忙，请稍后重试。" },
      },
    });
  });
  const dialog = page.getByRole("dialog", { name: "精确替换字段值" });
  for (const kind of ["standard", "journey"] as const) {
    const tab = kind === "standard" ? "ddt" : "ddt-journey";
    await page.goto(`/cases?tab=${tab}&ddtView=search`);
    await page.getByLabel("关键词", { exact: true }).fill("abc");
    await page.getByRole("button", { name: "替换字段值", exact: true }).click();
    await expect(dialog.getByLabel("原字段值")).toHaveValue("abc");
    await dialog.getByLabel("替换为").fill("edf");
    await expect(dialog.getByRole("button", { name: "确认替换" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "预览匹配" }).click();
    await expect(
      dialog.getByText(
        kind === "standard" ? "匹配 17 个用例中的 18 个字段值" : "匹配 1 个用例中的 1 个字段值",
      ),
    ).toBeVisible({ timeout: 20_000 });

    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 960 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(dialog).toBeInViewport({ ratio: 1 });
      await captureDdtUi(page, `exact-replacement-${kind}-${viewport.width}`);
    }
    const path = kind === "standard" ? standardPath : journeyPath;
    const before = kind === "standard" ? fields : journeyBefore;
    expect((await (await page.request.get(path)).json()).data).toEqual(before);

    await dialog.getByRole("button", { name: "确认替换" }).click();
    await expect(
      dialog.getByText(
        kind === "standard" ? "已替换 17 个用例中的 18 个字段值" : "已替换 1 个用例中的 1 个字段值",
      ),
    ).toBeVisible({ timeout: 20_000 });
    await dialog.getByRole("button", { name: "关闭", exact: true }).last().click();
    await expect(dialog).toBeHidden();

    if (kind === "standard") {
      expect((await (await page.request.get(path)).json()).data).toEqual({
        ...fields,
        exact: "edf",
        second: "edf",
      });
      expect((await (await page.request.get(journeyPath)).json()).data).toEqual(journeyBefore);
      const unaffected = await page.request.get(ddtPath(hierarchy, "cases/abc"));
      expect((await unaffected.json()).data).toMatchObject({
        CaseID: "abc",
        srNum: "abc",
        exact: "abcd",
      });
      const history = await page.request.get(
        ddtPath(hierarchy, `cases/${encodeURIComponent(caseId)}/history`),
      );
      expect((await history.json()).items[0]).toMatchObject({
        sourceName: "DDT 精确替换",
        actorName: expect.any(String),
        changes: [
          expect.objectContaining({ field: "exact", before: "abc", after: "edf" }),
          expect.objectContaining({ field: "second", before: "abc", after: "edf" }),
        ],
      });
    } else {
      expect((await (await page.request.get(path)).json()).data).toEqual({
        ...journeyBefore,
        用户旅程: {
          ...journeyBefore.用户旅程,
          step1: { ...journeyBefore.用户旅程.step1, 结果: "edf" },
        },
      });
    }
  }

  await page.goto("/cases?tab=ddt&ddtView=search");
  await page.getByRole("button", { name: "替换字段值" }).click();
  await dialog.getByLabel("值格式").click();
  await page.getByText("JSON 值", { exact: true }).click();
  await dialog.getByLabel("原字段值").fill("42");
  await dialog.getByLabel("替换为").fill("99");
  await dialog.getByRole("button", { name: "预览匹配" }).click();
  await expect(dialog.getByText("匹配 1 个用例中的 1 个字段值")).toBeVisible({ timeout: 20_000 });
  await dialog.getByRole("button", { name: "确认替换" }).click();
  await expect(dialog.getByText("已替换 1 个用例中的 1 个字段值")).toBeVisible({ timeout: 20_000 });
  expect(deferOnce.size).toBe(0);
  expect((await (await page.request.get(standardPath)).json()).data).toMatchObject({
    number: 99,
    numberText: "42",
  });
  await page.goto("/docs/ddt-cases#replace-field-values");
  await expect(
    page.locator("#replace-field-values").getByRole("heading", { name: "精确替换用例字段值" }),
  ).toBeVisible();
});

test("DDT advanced search submits explicitly, searches only values and handles scoped results", async ({
  page,
  request,
}) => {
  test.setTimeout(150_000);
  await page.addInitScript(() => {
    // Plain HTTP deployments do not expose this secure-context-only API.
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      configurable: true,
      value: undefined,
    });
  });
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  const longCaseId = "AAA-" + "支付用例".repeat(65);
  const longCaseName = "验证账户余额与交易明细保持一致".repeat(24);
  const longKey = "很长的字段名称".repeat(24);
  const rows = Array.from({ length: 23 }, (_, index) => ({
    CaseID: index === 0 ? longCaseId : `VALUE-${String(index).padStart(3, "0")}`,
    srNum: "VALUE-SR",
    ...(index === 1 ? { CaseName: "查询账户交易明细" } : {}),
    KEY_ONLY: "other",
    description: "钱包支付成功",
  }));
  await importDdtApiFixture(page, hierarchy, longCaseId, 0, rows);
  const itemUrl = ddtPath(hierarchy, `cases/${encodeURIComponent(longCaseId)}`);
  const current = await page.request.get(itemUrl);
  const item = (await current.json()) as { revision: number };
  const saved = await page.request.patch(itemUrl, {
    headers: { origin: new URL(page.url()).origin },
    data: {
      expectedRevision: item.revision,
      data: {
        ...rows[0],
        [longKey]: "开始".repeat(80) + "钱包支付" + "结束".repeat(100),
        CaseName: longCaseName,
        nestedKey: "钱包确认",
        enabled: false,
        amount: 0,
        optional: null,
        longValue: "内容".repeat(5_000) + "正文终点",
        ...Object.fromEntries(Array.from({ length: 55 }, (_, index) => [`field${index}`, index])),
        tailMarker: "字段末尾",
      },
    },
  });
  expect(saved.status()).toBe(200);
  const anonymous = await request.get(ddtPath(hierarchy, "value-search") + "&keyword=钱包");
  expect(anonymous.status()).toBe(401);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const searchRequests: string[] = [];
  const unrelatedRequests: string[] = [];
  page.on("request", (observed) => {
    if (observed.url().includes("/api/v1/ddt/value-search?")) searchRequests.push(observed.url());
    if (/\/api\/v1\/ddt\/(cases|dashboard|templates|imports|recycle)(\?|$)/u.test(observed.url()))
      unrelatedRequests.push(observed.url());
  });
  await page.goto("/cases?tab=ddt&ddtView=search");
  const panel = page.getByRole("region", { name: "DDT 高级检索" });
  await expect(panel).toBeVisible();
  await expect(page.getByRole("tab", { name: "高级检索" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const keyword = panel.getByLabel("关键词", { exact: true });
  await keyword.fill("钱包");
  await page.waitForTimeout(500);
  expect(searchRequests).toHaveLength(0);
  expect(unrelatedRequests).toHaveLength(0);
  await page.route(
    "**/api/v1/ddt/value-search?**",
    (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "PLATFORM_BUSY",
            message: "平台正在处理高优先级工作，请稍后重试检索。",
            requestId: "search-priority-deferral",
          },
        }),
      }),
    { times: 1 },
  );
  await panel.getByRole("button", { name: "搜索", exact: true }).click();
  await expectSearchResultsAfterPriorityDeferral(panel, 20);
  await expect(panel.locator("article").first()).toContainText("nestedKey");
  await expect(panel.locator("article").first()).toContainText(longKey);
  await expect(panel.locator("article").first().locator("header")).toContainText(
    `CaseName · ${longCaseName}`,
  );
  await expect(panel.locator("article").nth(1).locator("header")).toContainText(
    "CaseName · 查询账户交易明细",
  );
  await expect(panel.locator("article").nth(2).locator("header")).toContainText(
    "CaseName · 未填写",
  );
  await expect(page).toHaveURL(/ddtSearch=/);
  const pagination = panel.getByRole("navigation", { name: "检索结果分页" });
  await expect(pagination).toContainText("共 23 条 · 共 2 页 · 第 1 页");
  await expect(pagination.getByRole("button", { name: "上一页" })).toBeDisabled();
  await expect(pagination.getByRole("button", { name: "第 1 页", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  const indexedRequests = () =>
    searchRequests.filter((url) => new URL(url).searchParams.has("indexOffset")).length;
  const initialIndexRequests = indexedRequests();

  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 960 },
  ]) {
    await page.setViewportSize(viewport);
    await expectBelow(panel.locator(".ddt-value-search-results"), pagination);
    await expectUiIntegrity(page);
    await captureDdtUi(page, `value-search-${viewport.width}`);
    await captureDdtUi(page, `value-search-results-${viewport.width}`, { fullPage: true });
    await panel
      .locator("article")
      .nth(1)
      .evaluate((element) => {
        element.scrollIntoView({ block: "start" });
        window.scrollBy(0, -96);
      });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `value-search-compact-results-${viewport.width}`);
    await page.evaluate(() => window.scrollTo(0, 0));
  }
  const searchPattern = "**/api/v1/ddt/value-search?**";
  await page.route(
    searchPattern,
    (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "PLATFORM_BUSY",
            message: "分页读取繁忙，请重试。",
            requestId: "page-test",
          },
        }),
      }),
    { times: 1 },
  );
  await panel.getByRole("button", { name: "下一页" }).click();
  await expect(panel.getByRole("alert")).toContainText("分页读取繁忙");
  await expect(panel.locator("article")).toHaveCount(20);
  await expect(pagination).toContainText("第 1 页");
  await panel.getByRole("button", { name: "重试检索" }).click();
  await expectSearchResultsAfterPriorityDeferral(panel, 3);
  await expect(panel.getByRole("status")).toContainText("检索完成");
  await expect(pagination).toContainText("共 23 条 · 共 2 页 · 第 2 页");
  await expect(pagination.getByRole("button", { name: "下一页" })).toBeDisabled();
  await expect(page).toHaveURL(/ddtSearchPage=2/);
  expect(indexedRequests()).toBe(initialIndexRequests);
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 960 },
  ]) {
    await page.setViewportSize(viewport);
    await pagination.scrollIntoViewIfNeeded();
    await expect(pagination).toBeInViewport({ ratio: 1 });
    await expectBelow(panel.locator(".ddt-value-search-results"), pagination);
    await expectUiIntegrity(page);
    await captureDdtUi(page, `value-search-pagination-${viewport.width}`);
  }

  const lastBatchRequests = searchRequests.length;
  const lastBatchPreview = panel
    .locator("article")
    .first()
    .getByRole("button", { name: "查看用例" });
  await lastBatchPreview.click();
  const dataDialog = page.getByRole("dialog", { name: "DDT 用例数据", exact: true });
  await expect(dataDialog).toContainText("VALUE-020");
  await expect(dataDialog).toContainText("钱包支付成功");
  await expect(dataDialog.getByRole("button", { name: "关闭DDT 用例数据" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dataDialog).toBeHidden();
  await expect(lastBatchPreview).toBeFocused();
  await expect(panel.locator("article")).toHaveCount(3);
  expect(searchRequests).toHaveLength(lastBatchRequests);
  await panel.getByRole("button", { name: "上一页" }).click();
  await expect(panel.locator("article")).toHaveCount(20);
  expect(searchRequests).toHaveLength(lastBatchRequests);
  await page.goBack();
  await expect(panel.locator("article")).toHaveCount(3);
  await expect(pagination).toContainText("第 2 页");
  await page.goForward();
  await expect(panel.locator("article")).toHaveCount(20);
  await pagination.getByRole("button", { name: "第 2 页", exact: true }).click();
  await expect(panel.locator("article")).toHaveCount(3);
  await pagination.getByRole("button", { name: "第 1 页", exact: true }).click();
  await expect(panel.locator("article")).toHaveCount(20);
  expect(searchRequests).toHaveLength(lastBatchRequests);

  const beforeTyping = searchRequests.length;
  await keyword.fill("KEY_ONLY");
  await page.waitForTimeout(400);
  expect(searchRequests).toHaveLength(beforeTyping);
  await keyword.press("Enter");
  await expectSearchResultsAfterPriorityDeferral(panel, 0);
  await expect(panel.getByRole("navigation", { name: "检索结果分页" })).toContainText(
    "共 0 条 · 共 0 页",
  );
  await expect(panel.getByRole("status")).toContainText("检索完成");
  await expect(panel.locator("article")).toHaveCount(0);
  await page.goBack();
  await expect(keyword).toHaveValue("钱包");
  await expect(panel.locator("article")).toHaveCount(20);
  const beforeReturn = searchRequests.length;
  await page.getByRole("tab", { name: "开放 API", exact: true }).click();
  await expect(page.getByRole("tab", { name: "开放 API", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.getByRole("tab", { name: "高级检索", exact: true }).click();
  await expect(panel.locator("article")).toHaveCount(20);
  expect(searchRequests).toHaveLength(beforeReturn);
  expect(unrelatedRequests).toHaveLength(0);
  await page.route(
    searchPattern,
    (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "PLATFORM_BUSY",
            message: "检索繁忙，请稍后重试。",
            requestId: "search-test",
          },
        }),
      }),
    { times: 1 },
  );
  await keyword.fill("钱包");
  await panel.getByRole("button", { name: "搜索", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("检索繁忙");
  await panel.getByRole("button", { name: "重试检索" }).click();
  await expectSearchResultsAfterPriorityDeferral(panel, 20);
  await expect(panel.getByRole("alert")).toBeHidden();
  let heldRequest: Route | undefined;
  await page.route(
    searchPattern,
    (route) => {
      heldRequest = route;
    },
    { times: 1 },
  );
  await panel.getByRole("button", { name: "搜索", exact: true }).click();
  await expect.poll(() => Boolean(heldRequest)).toBe(true);
  await panel.getByRole("button", { name: "取消检索" }).click();
  await heldRequest!.abort();
  await expect(panel.getByRole("button", { name: "搜索", exact: true })).toBeEnabled();
  await expect(panel.getByRole("status")).toContainText("检索尚未完成");
  await panel.getByRole("button", { name: "搜索", exact: true }).click();
  await expectSearchResultsAfterPriorityDeferral(panel, 20);
  const selectedPreview = panel.locator("article").nth(1).getByRole("button", { name: "查看用例" });
  await selectedPreview.scrollIntoViewIfNeeded();
  await selectedPreview.focus();
  const progressBeforePreview = {
    url: page.url(),
    scrollY: await page.evaluate(() => window.scrollY),
    searchRequests: searchRequests.length,
    caseIds: await panel.locator("article h3").allTextContents(),
  };
  const previewPattern = "**/api/v1/ddt/cases/VALUE-001?**";
  await page.route(
    previewPattern,
    (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "PLATFORM_BUSY",
            message: "用例数据暂时无法读取，请重试。",
            requestId: "preview-test",
          },
        }),
      }),
    { times: 1 },
  );
  await selectedPreview.click();
  await expect(dataDialog.getByRole("alert")).toContainText("用例数据暂时无法读取");
  await dataDialog.getByRole("button", { name: "重新加载" }).click();
  await expect(dataDialog).toContainText("查询账户交易明细");
  await expect(dataDialog).toContainText("钱包支付成功");
  await expect(dataDialog.getByRole("button", { name: /保存|执行|编辑/ })).toHaveCount(0);
  await expect(page).toHaveURL(progressBeforePreview.url);
  await page.keyboard.press("Escape");
  await expect(dataDialog).toBeHidden();
  await expect(selectedPreview).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(progressBeforePreview.scrollY);
  expect(await panel.locator("article h3").allTextContents()).toEqual(
    progressBeforePreview.caseIds,
  );
  expect(searchRequests).toHaveLength(progressBeforePreview.searchRequests);

  let heldPreview: Route | undefined;
  await page.route(
    previewPattern,
    (route) => {
      heldPreview = route;
    },
    { times: 1 },
  );
  await selectedPreview.click();
  await expect(dataDialog.getByRole("status")).toContainText("正在读取用例数据");
  await expect.poll(() => Boolean(heldPreview)).toBe(true);
  await page.keyboard.press("Escape");
  await heldPreview!.abort();
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 960 },
  ]) {
    await page.setViewportSize(viewport);
    await selectedPreview.click();
    await expect(dataDialog).toContainText("查询账户交易明细");
    await expectUiIntegrity(page);
    await captureDdtUi(page, `value-search-data-standard-${viewport.width}`);
    await dataDialog.getByRole("button", { name: "关闭DDT 用例数据" }).click();
    await panel.locator("article").first().getByRole("button", { name: "查看用例" }).click();
    await expect(dataDialog).toContainText(longCaseName);
    await expect(dataDialog).toContainText(longKey);
    await expectUiIntegrity(page);
    expect(await dataDialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    await captureDdtUi(page, `value-search-data-long-fields-${viewport.width}`);
    await expect(dataDialog).toContainText("false");
    await expect(dataDialog).toContainText("空值");
    await expect(dataDialog).not.toContainText("字段末尾");
    await expect(dataDialog).not.toContainText("正文终点");
    await dataDialog.getByRole("button", { name: /^显示更多字段/ }).click();
    await expect(dataDialog).toContainText("字段末尾");
    await dataDialog.getByRole("button", { name: /^显示更多内容/ }).click();
    await expect(dataDialog).toContainText("正文终点");
    await dataDialog.getByRole("button", { name: "关闭DDT 用例数据" }).click();
  }
  await expect(page.getByRole("tab", { name: "高级检索", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(keyword).toHaveValue("钱包");
  expect(searchRequests).toHaveLength(progressBeforePreview.searchRequests);
  expect(unrelatedRequests).toHaveLength(0);

  let pausedIndexRequest: Route | undefined;
  await page.route(
    searchPattern,
    (route) => {
      pausedIndexRequest = route;
    },
    { times: 1 },
  );
  await page.route(
    searchPattern,
    (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          items: [],
          scannedCount: 7,
          nextCursor: "value-006",
          index: { matchedCount: 7, pageCursors: [""] },
        }),
      }),
    { times: 1 },
  );
  await panel.getByRole("button", { name: "搜索", exact: true }).click();
  await expect.poll(() => Boolean(pausedIndexRequest)).toBe(true);
  await panel.getByRole("button", { name: "取消检索" }).click();
  await pausedIndexRequest!.abort();
  await expect(panel.getByRole("status")).toContainText("已匹配 7 条（总数统计中）");
  await expect(pagination).not.toContainText("共 7 条");
  await page.route(
    searchPattern,
    (route) =>
      route.fulfill({
        status: 503,
        json: {
          error: {
            code: "PLATFORM_BUSY",
            message: "平台正在处理高优先级工作，请稍后重试检索。",
            requestId: "resume-priority-deferral",
          },
        },
      }),
    { times: 1 },
  );
  await panel.getByRole("button", { name: "继续统计" }).click();
  await expect(panel.getByRole("alert")).toContainText(
    "平台正在处理高优先级工作，请稍后重试检索。",
  );
  await expect(panel.getByRole("status")).toContainText("已匹配 7 条（总数统计中）");
  await expectSearchResultsAfterPriorityDeferral(panel, 20);
  await expect(pagination).toContainText("共 23 条 · 共 2 页");
  expect(searchRequests.some((url) => new URL(url).searchParams.get("indexOffset") === "7")).toBe(
    true,
  );
});

test("DDT advanced search unions added conditions and preserves pagination and cached history", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  const rows = Array.from({ length: 25 }, (_, index) => ({
    CaseID: `UNION-${String(index).padStart(3, "0")}`,
    srNum: "UNION-SR",
    CaseName:
      index === 0 ? "验证多条件搜索结果不会重复并能保持分页进度".repeat(25) : `检索用例 ${index}`,
    KEY_ONLY: "different",
    description:
      index < 10
        ? "钱包"
        : index < 20
          ? "支付"
          : index < 23
            ? "钱包支付"
            : index === 23
              ? "unmatched"
              : "a,b",
  }));
  await importDdtApiFixture(page, hierarchy, rows[0]!.CaseID, 0, rows);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const searches: URL[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/ddt/value-search?")) searches.push(new URL(request.url()));
  });
  await page.goto("/cases?tab=ddt&ddtView=search");
  const panel = page.getByRole("region", { name: "DDT 高级检索" });
  const firstKeyword = panel.getByLabel("关键词", { exact: true });
  const add = panel.getByRole("button", { name: "添加搜索条件" });
  const submit = panel.getByRole("button", { name: "搜索", exact: true });
  const pagination = panel.getByRole("navigation", { name: "检索结果分页" });
  await firstKeyword.fill("钱包");
  for (const [index, keyword] of ["支付", "KEY_ONLY", "钱包", ""].entries()) {
    await add.click();
    const input = panel.getByLabel(`关键词 ${index + 2}`, { exact: true });
    await expect(input).toBeFocused();
    await input.fill(keyword);
  }
  await page.waitForTimeout(300);
  expect(searches).toHaveLength(0);
  await page.route(
    "**/api/v1/ddt/value-search?**",
    (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "PLATFORM_BUSY",
            message: "多条件检索繁忙，请重试。",
            requestId: "union-search",
          },
        }),
      }),
    { times: 1 },
  );
  await submit.click();
  await expect(panel.getByRole("alert")).toContainText("多条件检索繁忙");
  await panel.getByLabel("关键词 3", { exact: true }).fill("尚未提交的新条件");
  await panel.getByRole("button", { name: "重试检索" }).click();
  await expect(pagination).toContainText("共 23 条 · 共 2 页 · 第 1 页");
  await expect(panel.locator("article")).toHaveCount(20);
  expect(
    searches.every(
      (url) =>
        JSON.stringify(url.searchParams.getAll("keyword")) ===
        JSON.stringify(["钱包", "支付", "KEY_ONLY"]),
    ),
  ).toBe(true);
  expect(new URL(page.url()).searchParams.getAll("ddtSearch")).toEqual([
    "钱包",
    "支付",
    "KEY_ONLY",
  ]);
  const requestsBeforeRemoval = searches.length;
  await panel.getByLabel("关键词 3", { exact: true }).fill("KEY_ONLY");
  await panel.getByRole("button", { name: "移除搜索条件 5" }).click();
  await panel.getByRole("button", { name: "移除搜索条件 4" }).click();
  await page.waitForTimeout(300);
  expect(searches).toHaveLength(requestsBeforeRemoval);
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 960 },
  ]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => window.scrollTo(0, 0));
    const inputBounds = await panel
      .locator(".ddt-value-search-condition input")
      .evaluateAll((inputs) =>
        inputs.map((input) => {
          const { left, top } = input.getBoundingClientRect();
          return { left, top };
        }),
      );
    expect(inputBounds).toHaveLength(3);
    expect(inputBounds[0]!.top).toBeCloseTo(inputBounds[1]!.top, 1);
    expect(inputBounds[0]!.left).toBeCloseTo(inputBounds[2]!.left, 1);
    expect(inputBounds[1]!.left).toBeGreaterThan(inputBounds[0]!.left);
    expect(inputBounds[2]!.top).toBeGreaterThan(inputBounds[0]!.top);
    await expectUiIntegrity(page);
    await captureDdtUi(page, `value-search-union-${viewport.width}`);
  }
  await panel.getByRole("button", { name: "下一页" }).click();
  await expect(pagination).toContainText("共 23 条 · 共 2 页 · 第 2 页");
  await expect(panel.locator("article")).toHaveCount(3);
  await expect(panel.locator("article h3")).toHaveText(["UNION-020", "UNION-021", "UNION-022"]);
  for (const item of await panel.locator("article").all())
    await expect(item).toContainText("1 个字段匹配");
  const requestsBeforeHistory = searches.length;
  await page.goBack();
  await expect(pagination).toContainText("第 1 页");
  await page.goForward();
  await expect(pagination).toContainText("第 2 页");
  expect(searches).toHaveLength(requestsBeforeHistory);
  await panel.locator("article").first().getByRole("button", { name: "查看用例" }).click();
  const dialog = page.getByRole("dialog", { name: "DDT 用例数据", exact: true });
  await expect(dialog).toContainText("钱包支付");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(pagination).toContainText("第 2 页");
  await panel.getByRole("button", { name: "移除搜索条件 3" }).click();
  await panel.getByRole("button", { name: "移除搜索条件 2" }).click();
  await submit.click();
  await expect(pagination).toContainText("共 13 条 · 共 1 页 · 第 1 页");
  const requestsBeforeBack = searches.length;
  await page.goBack();
  await expect(pagination).toContainText("共 23 条 · 共 2 页 · 第 2 页");
  await expect(panel.getByLabel("关键词 2", { exact: true })).toHaveValue("支付");
  await expect(panel.getByLabel("关键词 3", { exact: true })).toHaveValue("KEY_ONLY");
  expect(searches).toHaveLength(requestsBeforeBack);
  await panel.getByRole("button", { name: "移除搜索条件 3" }).click();
  await panel.getByRole("button", { name: "移除搜索条件 2" }).click();
  await firstKeyword.fill("a,b");
  await firstKeyword.press("Enter");
  await expect(pagination).toContainText("共 1 条 · 共 1 页 · 第 1 页");
  await expect(panel.locator("article h3")).toHaveText(["UNION-024"]);
  for (let index = 1; index < 12; index += 1) await add.click();
  await expect(add).toBeDisabled();
  await firstKeyword.fill("a".repeat(300));
  await panel.getByLabel("关键词 2", { exact: true }).fill("b".repeat(300));
  const requestsBeforeInvalid = searches.length;
  await submit.click();
  await expect(panel.getByRole("alert")).toContainText("合计不能超过 512 个字符");
  expect(searches).toHaveLength(requestsBeforeInvalid);
  const invalidQuery = new URLSearchParams();
  for (let index = 0; index < 13; index += 1) invalidQuery.append("keyword", String(index));
  const invalidResponse = await page.request.get(
    `${ddtPath(hierarchy, "value-search")}&${invalidQuery}`,
  );
  expect(invalidResponse.status()).toBe(400);
});

test("DDT list selection removes only matched members from the chosen task with preview, cancellation and retry", async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  const rows = Array.from({ length: 205 }, (_, index) => ({
    CaseID: `REMOVE-${String(index).padStart(3, "0")}`,
    srNum: "REMOVE-SR",
  }));
  await importDdtApiFixture(page, hierarchy, rows[0]!.CaseID, 0, [
    ...rows,
    { CaseID: "中文-Case", srNum: "REMOVE-SR" },
  ]);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const ordinary = await importExecutionClass(
    page,
    hierarchy,
    `com.example.RemovalOrdinary${Date.now()}Test`,
  );
  const createTask = async (name: string) => {
    const result = await browserJson<{ id: string }>(page, "/api/v1/case-suites", {
      method: "POST",
      body: {
        projectId: hierarchy.projectId,
        projectVersionId: hierarchy.versionId,
        name: `${name} ${hierarchy.suffix}`,
      },
    });
    expect(result.status).toBe(201);
    return { id: result.body.id, name: `${name} ${hierarchy.suffix}` };
  };
  const target = await createTask("移除目标");
  const other = await createTask("其他任务");
  const empty = await createTask("空任务");
  for (const [suiteId, caseIds] of [
    [target.id, ["REMOVE-000", "REMOVE-203", "中文-Case"]],
    [other.id, ["REMOVE-203"]],
  ] as const) {
    expect(
      (
        await browserJson(page, `/api/v1/case-suites/${suiteId}/ddt-cases`, {
          method: "POST",
          body: {
            testStageId: hierarchy.stageId,
            caseIds: [...caseIds],
            remark: "准备任务验证数据",
          },
        })
      ).status,
    ).toBe(200);
  }
  expect(
    (
      await browserJson(page, `/api/v1/case-suites/${target.id}/cases`, {
        method: "POST",
        body: { caseDefinitionIds: [ordinary.id], remark: "准备任务验证数据" },
      })
    ).status,
  ).toBe(200);
  const stage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${hierarchy.projectId}/versions/${hierarchy.versionId}/stages`,
    { method: "POST", body: { name: "保留其他阶段" } },
  );
  expect(stage.status).toBe(201);
  await importDdtApiFixture(page, { ...hierarchy, stageId: stage.body.id }, "REMOVE-203", 0, [
    { CaseID: "REMOVE-203", srNum: "REMOVE-SR" },
  ]);
  expect(
    (
      await browserJson(page, `/api/v1/case-suites/${target.id}/ddt-cases`, {
        method: "POST",
        body: { testStageId: stage.body.id, caseIds: ["REMOVE-203"], remark: "准备任务验证数据" },
      })
    ).status,
  ).toBe(200);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto(`/cases?tab=ddt&ddtView=cases&targetSuiteId=${target.id}`);
  const navigation = page.getByRole("region", { name: "DDT 用例导航" });
  await expect(navigation.locator(".ddt-case-list-row")).toHaveCount(60);
  await page.getByRole("button", { name: "按清单选择", exact: true }).click();
  const selection = page.getByRole("dialog", { name: "按清单选择 DDT 用例", exact: true });
  await selection
    .getByLabel("粘贴 DDT CaseID")
    .fill("CaseID\nremove-203\n中文-case\nREMOVE-001\nMISSING");
  await selection.getByRole("button", { name: "解析并预览", exact: true }).click();
  await expect(selection.getByRole("status")).toHaveText("匹配 3 个 · 未匹配 1 个");
  await selection.getByRole("button", { name: "勾选匹配用例", exact: true }).click();
  await expect(page.getByRole("heading", { name: "已选择 3 条用例", exact: true })).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-task-removal-actions-${width}`);
  }
  await page.getByRole("button", { name: "从用例任务移除", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "从任务移除 3 条 DDT 用例", exact: true });
  const confirm = dialog.getByRole("button", { name: /确认移除/u });
  await expect(confirm).toBeDisabled();
  const matchingUrl = `/api/v1/case-suites/${target.id}/ddt-cases/matching`;
  const anonymous = await request.post(matchingUrl, {
    headers: { Origin: new URL(page.url()).origin },
    data: {
      projectVersionId: hierarchy.versionId,
      testStageId: hierarchy.stageId,
      caseIds: ["REMOVE-203"],
    },
  });
  expect(anonymous.status()).toBe(401);
  const foreignVersion = await browserJson<{ error: { code: string } }>(page, matchingUrl, {
    method: "POST",
    body: {
      projectVersionId: "foreign-version",
      testStageId: hierarchy.stageId,
      caseIds: ["REMOVE-203"],
    },
  });
  expect(foreignVersion.body.error.code).toBe("DDT_CASE_VERSION_MISMATCH");
  await page.route(
    `**${matchingUrl}`,
    (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: "PLATFORM_BUSY", message: "任务匹配暂时繁忙，请重试。" } },
      }),
    { times: 1 },
  );
  await dialog.getByRole("button", { name: "预览匹配", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("任务匹配暂时繁忙");
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("button", { name: "预览匹配", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("匹配 2 条任务成员 · 跳过 1 条");
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  type Members = {
    items: Array<{ caseDefinition: { id: string } }>;
    ddtItems: Array<{ ddtCase: { id: string; caseId: string; testStageId: string } }>;
  };
  const before = await browserJson<Members>(page, `/api/v1/case-suites/${target.id}`);
  expect(before.body.ddtItems).toHaveLength(4);
  await page.getByRole("button", { name: "从用例任务移除", exact: true }).click();
  const taskPicker = dialog.getByRole("combobox", { name: "移除用例的目标任务", exact: true });
  await taskPicker.click();
  await page
    .locator(".ant-select-dropdown:visible")
    .getByTitle(empty.name, { exact: true })
    .click();
  await dialog.getByRole("button", { name: "预览匹配", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("匹配 0 条任务成员 · 跳过 3 条");
  await expect(confirm).toBeDisabled();
  await taskPicker.click();
  await page
    .locator(".ant-select-dropdown:visible")
    .getByTitle(target.name, { exact: true })
    .click();
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("button", { name: "预览匹配", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("匹配 2 条任务成员 · 跳过 1 条");
  for (const theme of ["light", "dark"]) {
    if (theme === "dark") {
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
      await page.getByRole("button", { name: "从用例任务移除", exact: true }).click();
      await dialog.getByRole("button", { name: "预览匹配", exact: true }).click();
      await expect(dialog.getByRole("status")).toContainText("匹配 2 条任务成员 · 跳过 1 条");
    }
    await dialog.getByRole("textbox", { name: "移除原因（必填）" }).fill("排除已迁移的 DDT 用例");
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      await captureDdtUi(page, `ddt-task-removal-preview-${theme}-${width}`);
    }
  }
  await page.route(
    `**/api/v1/case-suites/${target.id}/ddt-cases`,
    (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: "PLATFORM_BUSY", message: "移除暂时繁忙，请重试。" } },
      }),
    { times: 1 },
  );
  await confirm.click();
  await expect(dialog.getByRole("alert")).toContainText("移除暂时繁忙");
  await expect(confirm).toBeEnabled();
  const removed = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/case-suites/${target.id}/ddt-cases`) &&
      response.request().method() === "DELETE",
  );
  await confirm.click();
  expect((await removed).status()).toBe(200);
  await expect(dialog).toBeHidden();
  const after = await browserJson<Members>(page, `/api/v1/case-suites/${target.id}`);
  expect(after.body.items.map((item) => item.caseDefinition.id)).toEqual([ordinary.id]);
  expect(
    after.body.ddtItems.map((item) => [item.ddtCase.caseId, item.ddtCase.testStageId]).sort(),
  ).toEqual(
    [
      ["REMOVE-000", hierarchy.stageId],
      ["REMOVE-203", stage.body.id],
    ].sort(),
  );
  expect(
    (await browserJson<Members>(page, `/api/v1/case-suites/${other.id}`)).body.ddtItems,
  ).toHaveLength(1);
  expect((await browserJson(page, ddtPath(hierarchy, "cases/REMOVE-203"))).status).toBe(200);
  const history = await browserJson<{ items: Array<{ id: string; operation: string }> }>(
    page,
    `/api/v1/case-suites/${target.id}/member-changes`,
  );
  const removal = history.body.items.find((event) => event.operation === "remove");
  expect(removal).toMatchObject({ kind: "ddt", count: 2, remark: "排除已迁移的 DDT 用例" });
  const affected = await browserJson<{ items: Array<{ caseLabel: string }> }>(
    page,
    `/api/v1/case-suites/${target.id}/member-changes?changeId=${removal!.id}`,
  );
  expect(affected.body.items.map(({ caseLabel }) => caseLabel).sort()).toEqual(
    ["REMOVE-203", "中文-Case"].sort(),
  );
  await page.reload();
  await expect(navigation.locator(".ddt-case-list-row")).toHaveCount(60);
});

test("DDT selects existing cases from Excel or text across unloaded pages and adds them to a task", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  const otherScope = await createHierarchy(page);
  const rows = Array.from({ length: 205 }, (_, index) => ({
    CaseID: `LIST-${String(index).padStart(3, "0")}`,
    srNum: "LIST-SR",
    CaseName: `清单选择用例 ${index}`,
  }));
  await importDdtApiFixture(page, hierarchy, rows[0]!.CaseID, 0, rows);
  await importDdtApiFixture(page, otherScope, "OTHER-SCOPE-ONLY", 0);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt&ddtView=cases");
  const navigation = page.getByRole("region", { name: "DDT 用例导航" });
  await expect(navigation.locator(".ddt-case-list-row")).toHaveCount(60);
  await page.getByLabel("选择 LIST-000", { exact: true }).check();
  await page.getByRole("button", { name: "按清单选择", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "按清单选择 DDT 用例" });
  const search = dialog.getByRole("button", { name: "解析并预览" });
  const apply = dialog.getByRole("button", { name: "勾选匹配用例" });
  await expect(dialog).toBeVisible();
  await waitForUiTransitions(page);
  await captureDdtUi(page, "ddt-case-list-input-method");
  const inputMethod = dialog.locator(".segmented-control");
  const emptyTrackWidth = await inputMethod.evaluate((element) => {
    const choices = Array.from(element.querySelectorAll(".ant-segmented-item"));
    const first = choices[0]!.getBoundingClientRect();
    const last = choices.at(-1)!.getBoundingClientRect();
    return element.getBoundingClientRect().width - (last.right - first.left);
  });
  expect(
    emptyTrackWidth,
    "input method selector must not leave an empty track",
  ).toBeLessThanOrEqual(8);
  await dialog.getByRole("radio", { name: "上传表格", exact: true }).locator("..").click();
  const longMissing = `MISSING-${"超长用例编号".repeat(65)}`;
  const workbook = {
    name: `${"选择已有用例清单".repeat(10)}.xlsx`,
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: buildExportWorkbook(
      ["LIST-203", "list-204", "LIST-204", "OTHER-SCOPE-ONLY", longMissing].map((CaseID) => ({
        CaseID,
        srNum: "ignored-column",
      })),
    ),
  };
  await dropCaseListFiles(page, dialog.locator(".ant-upload-drag, .ui-file"), [workbook]);
  await expect(dialog.locator(".ui-file-name")).toContainText(workbook.name);
  await dropCaseListFiles(page, dialog.locator(".ant-upload-drag"), [
    workbook,
    { ...workbook, name: "second.xlsx" },
  ]);
  await expect(dialog.getByRole("alert")).toContainText("每次只能选择一个用例清单文件");
  await expect(dialog.locator(".ui-file-name")).toHaveAttribute("title", workbook.name);
  await expect(apply).toBeDisabled();
  await dropCaseListFiles(page, dialog.locator(".ant-upload-drag"), [
    {
      name: "unsupported.exe",
      mimeType: "application/octet-stream",
      buffer: Buffer.from("LIST-203"),
    },
  ]);
  await search.click();
  await expect(dialog.getByRole("alert")).toContainText("仅支持 .xlsx、.csv、.tsv 或 .txt");
  await expect(apply).toBeDisabled();
  const chooser = page.waitForEvent("filechooser");
  await dialog.locator(".ant-upload-btn").click();
  await (await chooser).setFiles(workbook);
  await expect(dialog.getByRole("alert")).toBeHidden();
  const searchRoute = "**/api/v1/ddt/cases/search?*";
  await page.route(
    searchRoute,
    (route) =>
      route.fulfill({
        status: 503,
        json: {
          error: {
            code: "PLATFORM_BUSY",
            message: "匹配暂时繁忙，请重试。",
            requestId: "selection-retry",
          },
        },
      }),
    { times: 1 },
  );
  await search.click();
  await expect(dialog.getByRole("alert")).toContainText("匹配暂时繁忙，请重试。");
  await expect(apply).toBeDisabled();
  await search.click();
  await expect(dialog.getByRole("status")).toHaveText("匹配 2 个 · 未匹配 2 个");
  await expect(dialog.getByRole("alert")).toBeHidden();
  await expect(dialog.getByText("LIST-204", { exact: true })).toBeVisible();
  await dialog.getByRole("radio", { name: "粘贴文本", exact: true }).locator("..").click();
  await expect(apply).toBeDisabled();
  await dialog.getByRole("radio", { name: "上传表格", exact: true }).locator("..").click();
  await expect(dialog.locator(".ui-file-name")).toContainText("选择已有用例清单");
  await search.click();
  await expect(dialog.getByRole("status")).toHaveText("匹配 2 个 · 未匹配 2 个");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    await captureDdtUi(page, `ddt-case-list-preview-${width}`);
  }
  await apply.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("heading", { name: "已选择 3 条用例" })).toBeVisible();
  await expect(navigation.locator(".ddt-case-list-row")).toHaveCount(60);
  await page.getByLabel("选择已加载的全部 DDT 用例").check();
  await expect(page.getByRole("heading", { name: "已选择 62 条用例" })).toBeVisible();
  await page.getByLabel("选择已加载的全部 DDT 用例").uncheck();
  await expect(page.getByRole("heading", { name: "已选择 2 条用例" })).toBeVisible();
  await page.getByRole("button", { name: "加入用例任务", exact: true }).click();
  const add = page.getByRole("dialog", { name: "将 2 条 DDT 用例加入任务", exact: true });
  await add.locator("select").selectOption("new");
  await add.getByLabel("新任务名称").fill(`清单任务 ${hierarchy.suffix}`);
  const membershipResponse = page.waitForResponse(
    (response) => response.url().includes("/ddt-cases") && response.request().method() === "POST",
  );
  await add.getByLabel("加入原因（必填）").fill("补充 DDT 验证范围");
  await add.getByRole("button", { name: "加入任务", exact: true }).click();
  const membership = await membershipResponse;
  expect(membership.status()).toBe(200);
  expect(membership.request().postDataJSON().caseIds).toEqual(["LIST-203", "LIST-204"]);
  const createdSuite = (await membership.json()) as { id: string };
  const savedMembers = await browserJson<{ ddtItems: Array<{ ddtCase: { caseId: string } }> }>(
    page,
    `/api/v1/case-suites/${createdSuite.id}`,
  );
  expect(savedMembers.status).toBe(200);
  expect(savedMembers.body.ddtItems.map((item) => item.ddtCase.caseId).sort()).toEqual([
    "LIST-203",
    "LIST-204",
  ]);
  await expect(add).toBeHidden();
  await expect(
    page.getByRole("status").filter({ hasText: "已将 2 条 DDT 用例加入任务" }),
  ).toBeVisible();

  const requests: string[][] = [];
  page.on("request", (request) => {
    if (request.url().includes("/ddt/cases/search?")) requests.push(request.postDataJSON().caseIds);
  });
  await page.getByRole("button", { name: "按清单选择", exact: true }).click();
  await dialog
    .getByLabel("粘贴 DDT CaseID")
    .fill(`CaseID\n${rows.map((item) => item.CaseID).join("\n")}\nlist-204\nOTHER-SCOPE-ONLY`);
  expect(requests).toHaveLength(0);
  await search.click();
  await expect(dialog.getByRole("status")).toHaveText("匹配 205 个 · 未匹配 1 个");
  expect(requests.map((batch) => batch.length)).toEqual([200, 6]);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-case-list-text-${width}`);
  }
  await apply.click();
  await expect(page.getByRole("heading", { name: "已选择 205 条用例" })).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-case-list-selected-${width}`);
  }
  await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
  await page.getByRole("button", { name: "按清单选择", exact: true }).click();
  await dialog.getByRole("radio", { name: "上传表格", exact: true }).locator("..").click();
  await dropCaseListFiles(page, dialog.locator(".ant-upload-drag"), [workbook]);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-case-list-file-dark-${width}`);
  }
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    searchRoute,
    async (route) => {
      await held;
      await route.fulfill({ json: { items: [] } });
    },
    { times: 1 },
  );
  try {
    await search.click();
    await expect(dialog.getByLabel("选择 DDT 用例清单文件")).toBeDisabled();
    await dropCaseListFiles(page, dialog.locator(".ant-upload-drag"), [
      { ...workbook, name: "ignored-while-matching.xlsx" },
    ]);
    await expect(dialog.locator(".ui-file-name")).toHaveAttribute("title", workbook.name);
    await dialog.getByRole("button", { name: "取消匹配", exact: true }).click();
    await expect(dialog).toBeHidden();
  } finally {
    release();
  }
  await expect(page.getByRole("heading", { name: "已选择 205 条用例" })).toBeVisible();
});

test("DDT selection copies full matched and unmatched CaseIDs including results beyond the preview", async ({
  page,
  context,
}) => {
  await ensureAdministrator(page);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const hierarchy = await createHierarchy(page);
  const matched = Array.from({ length: 12 }, (_, index) =>
    index === 0 ? `PAY/0001-${"完整CaseId_".repeat(35)}-最后字符` : `MATCH-${index}`,
  );
  const unmatched = Array.from({ length: 12 }, (_, index) =>
    index === 0 ? `MISSING/0001-${"未匹配CaseId_".repeat(30)}-最后字符` : `MISSING-${index}`,
  );
  await importDdtApiFixture(
    page,
    hierarchy,
    matched[0]!,
    0,
    matched.map((CaseID) => ({
      CaseID,
      srNum: "COPY-SR",
    })),
  );
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt&ddtView=cases");
  const clipboard = await page.evaluateHandle(() => navigator.clipboard);
  const readClipboard = () => clipboard.evaluate((clipboard) => clipboard.readText());
  await page.getByRole("button", { name: "按清单选择", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "按清单选择 DDT 用例" });
  await dialog.getByLabel("粘贴 DDT CaseID").fill([...matched, ...unmatched].join("\n"));
  await dialog.getByRole("button", { name: "解析并预览" }).click();
  await expect(dialog.getByRole("status")).toHaveText("匹配 12 个 · 未匹配 12 个");
  const matchedPreview = dialog.getByRole("region", { name: "已匹配 CaseID", exact: true });
  const unmatchedPreview = dialog.getByRole("region", { name: "未匹配 CaseID", exact: true });
  // Ant keeps the previous notice mounted until its exit animation finishes.
  const latestNotice = page.locator(".toast-card").last();
  for (const [preview, ids] of [
    [matchedPreview, matched],
    [unmatchedPreview, unmatched],
  ] as const) {
    await expect(preview.locator("li")).toHaveCount(10);
    await preview.getByRole("button", { name: `复制 CaseID ${ids[0]}`, exact: true }).click();
    await expect.poll(readClipboard).toBe(ids[0]);
    await expect(latestNotice).toContainText("已复制完整 CaseID");
    await preview.getByRole("button", { name: /^复制全部/ }).click();
    await expect.poll(readClipboard).toBe(ids.join("\n"));
    await expect(latestNotice).toContainText("已复制 12 个");
  }
  await matchedPreview.locator("code").first().click();
  await page.keyboard.press("Control+C");
  await expect.poll(readClipboard).toBe(matched[0]);
  // Plain HTTP deployments have no navigator.clipboard; exercise the selection fallback.
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    }),
  );
  await unmatchedPreview.getByRole("button", { name: /^复制全部/ }).click();
  await expect.poll(readClipboard).toBe(unmatched.join("\n"));
  await page.evaluate(() => {
    document.execCommand = () => false;
  });
  await matchedPreview.getByRole("button", { name: /^复制全部/ }).click();
  await expect(latestNotice).toContainText("复制失败");
  await expect(dialog.getByRole("status")).toHaveText("匹配 12 个 · 未匹配 12 个");
  await latestNotice.getByRole("button", { name: "关闭通知", exact: true }).click();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await matchedPreview.scrollIntoViewIfNeeded();
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-case-list-copy-${width}`);
  }
  await dialog.getByLabel("粘贴 DDT CaseID").fill(unmatched[0]!);
  await dialog.getByRole("button", { name: "解析并预览" }).click();
  await expect(matchedPreview.getByRole("button", { name: /^复制全部/ })).toBeDisabled();
  await expect(unmatchedPreview.getByRole("button", { name: /^复制全部/ })).toBeEnabled();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
  await page.getByRole("button", { name: "按清单选择", exact: true }).click();
  await dialog.getByLabel("粘贴 DDT CaseID").fill([matched[0], unmatched[0]].join("\n"));
  await dialog.getByRole("button", { name: "解析并预览" }).click();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-case-list-copy-dark-${width}`);
  }
  await clipboard.dispose();
});

async function importDdtApiFixture(
  page: Page,
  hierarchy: { projectId: string; versionId: string; stageId: string },
  caseId: string,
  marker: number,
  rows: Parameters<typeof buildExportWorkbook>[0] = [{ CaseID: caseId, srNum: "API-SR", marker }],
  kind?: "standard" | "journey",
) {
  const headers = { origin: new URL(page.url()).origin };
  const importPath = (path: string) =>
    `${ddtPath(hierarchy, path)}${kind ? `&caseKind=${kind}` : ""}`;
  const preview = await page.request.post(importPath("imports/preview"), {
    headers,
    multipart: {
      files: {
        name: kind === "journey" ? `${caseId}.xlsx` : "public-api.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        buffer: buildExportWorkbook(rows),
      },
    },
  });
  expect(preview.status()).toBe(201);
  const job = (await preview.json()) as { id: string };
  const confirmation = await page.request.post(importPath(`imports/${job.id}/confirm`), {
    headers,
    data: { conflictStrategy: "overwrite" },
  });
  expect(confirmation.status()).toBe(200);
  await expect
    .poll(
      async () => {
        const response = await page.request.get(importPath(`imports/${job.id}`));
        return ((await response.json()) as { status: string }).status;
      },
      { timeout: 30_000 },
    )
    .toBe("succeeded");
}

async function createHierarchy(page: Page) {
  const suffix = uniqueName("ddt");
  const project = await browserJson<{ id: string }>(page, "/api/v1/projects", {
    method: "POST",
    body: { name: `DDT project ${suffix}`, slug: suffix },
  });
  expect(project.status).toBe(201);
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${project.body.id}/versions`,
    { method: "POST", body: { name: "DDT 1.1" } },
  );
  expect(version.status).toBe(201);
  const stage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${project.body.id}/versions/${version.body.id}/stages`,
    { method: "POST", body: { name: "DDT 验收", description: "DDT E2E" } },
  );
  expect(stage.status).toBe(201);
  return { suffix, projectId: project.body.id, versionId: version.body.id, stageId: stage.body.id };
}

async function importExecutionClass(
  page: Page,
  hierarchy: { projectId: string; versionId: string; stageId: string; suffix: string },
  className: string,
  methodName = "executeDdtCase",
): Promise<{ id: string }> {
  const jar = zipSync({
    [`${className.replaceAll(".", "/")}.class`]: buildClassFile({
      className,
      methods: [
        {
          name: methodName,
          annotations: [{ type: "Test", values: { groups: ["ddt"] } }],
        },
      ],
    }),
  });
  await page.goto(
    `/cases/import?${new URLSearchParams({
      projectId: hierarchy.projectId,
      projectVersionId: hierarchy.versionId,
      testStageId: hierarchy.stageId,
    }).toString()}`,
  );
  const fileName = `ddt-execution-${hierarchy.suffix}.jar`;
  await selectJarForInspection(page, {
    name: fileName,
    mimeType: "application/java-archive",
    buffer: Buffer.from(jar),
  });
  await page.getByRole("button", { name: "扫描测试类" }).click();
  await expect(page.getByText(className)).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "确认导入" }).click();
  await expect(page.getByRole("status")).toContainText(/已导入|已返回现有用例/u, {
    timeout: 60_000,
  });
  const sources = await browserJson<{
    items: Array<{ id: string; originalFileName: string; authoritative: boolean }>;
  }>(
    page,
    `/api/v1/case-sources?${new URLSearchParams({
      projectId: hierarchy.projectId,
      projectVersionId: hierarchy.versionId,
      testStageId: hierarchy.stageId,
      limit: "200",
    }).toString()}`,
  );
  const source = sources.body.items.find((item) => item.originalFileName === fileName);
  expect(source).toBeTruthy();
  expect(source!.authoritative).toBe(false);
  const definitions = await browserJson<{
    items: Array<{ id: string; className: string }>;
  }>(
    page,
    `/api/v1/case-definitions?${new URLSearchParams({
      projectId: hierarchy.projectId,
      projectVersionId: hierarchy.versionId,
      testStageId: hierarchy.stageId,
      query: className,
      limit: "100",
    }).toString()}`,
  );
  const definition = definitions.body.items.find((item) => item.className === className);
  expect(definition).toBeTruthy();
  return definition!;
}

async function createDdtSuite(
  page: Page,
  hierarchy: { projectId: string; versionId: string; suffix: string },
  caseDefinitionId: string,
): Promise<{ id: string; name: string }> {
  const name = `DDT mixed suite ${hierarchy.suffix}`;
  const suite = await browserJson<{ id: string; name: string }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: {
      projectId: hierarchy.projectId,
      projectVersionId: hierarchy.versionId,
      name,
    },
  });
  expect(suite.status).toBe(201);
  const addition = await browserJson(
    page,
    `/api/v1/case-suites/${encodeURIComponent(suite.body.id)}/cases`,
    { method: "POST", body: { caseDefinitionIds: [caseDefinitionId], remark: "准备任务验证数据" } },
  );
  expect(addition.status).toBe(200);
  return { id: suite.body.id, name };
}

function ddtPath(
  hierarchy: { projectId: string; versionId: string; stageId: string },
  path: string,
): string {
  const query = new URLSearchParams({
    projectId: hierarchy.projectId,
    projectVersionId: hierarchy.versionId,
    testStageId: hierarchy.stageId,
  });
  return `/api/v1/ddt/${path}?${query.toString()}`;
}

async function captureDdtUi(
  page: Page,
  name: string,
  options: { fullPage?: boolean } = {},
): Promise<void> {
  const screenshotDirectory = process.env.AUTOFORGE_UI_SCREENSHOT_DIR;
  if (!screenshotDirectory) return;
  const directory = resolve(screenshotDirectory);
  await mkdir(directory, { recursive: true });
  await page.screenshot({
    path: resolve(directory, `${name}.png`),
    fullPage: options.fullPage ?? false,
    animations: "disabled",
  });
}

async function expectSearchResultsAfterPriorityDeferral(
  panel: Locator,
  expectedCount: number,
): Promise<void> {
  // Initial and resumed scans can both yield to high-priority execution work.
  // Exercise the visible recovery action only for that response, within a fixed
  // budget; unrelated errors and persistent deferral must still fail the test.
  await expect
    .poll(
      async () => {
        await expect(panel.getByRole("button", { name: "搜索", exact: true })).toBeEnabled();
        const alert = panel.getByRole("alert");
        if (await alert.isVisible()) {
          await expect(alert).toContainText("平台正在处理高优先级工作，请稍后重试检索。");
          await panel.getByRole("button", { name: "重试检索" }).click();
          await expect(panel.getByRole("button", { name: "搜索", exact: true })).toBeEnabled();
        }
        return panel.locator("article").count();
      },
      { timeout: 30_000, intervals: [500, 1_000, 2_000] },
    )
    .toBe(expectedCount);
}

async function expectBelow(list: Locator, feedback: Locator): Promise<void> {
  await expect(feedback).toBeVisible();
  await expect
    .poll(async () => {
      const [listBox, feedbackBox] = await Promise.all([
        list.boundingBox(),
        feedback.boundingBox(),
      ]);
      return listBox && feedbackBox ? feedbackBox.y - (listBox.y + listBox.height) : -1;
    })
    .toBeGreaterThanOrEqual(0);
}

async function registerDdtTaskRunner(
  page: Page,
): Promise<{ runnerId: string; credential: string }> {
  const registration = await page.request.post("/api/v1/runner-agents/register", {
    headers: { authorization: `Bearer ${freshRunnerBootstrapToken()}` },
    data: {
      schemaVersion: 1,
      name: "E2E DDT Task Runner",
      labels: ["linux", "java", "testng"],
      capabilities: ddtTaskCapabilities,
      maxConcurrency: 4,
      os: "linux",
      architecture: "amd64",
      agentVersion: "0.7.2",
      protocolVersion: 1,
      terminalEnabled: false,
    },
  });
  expect(registration.status()).toBe(201);
  const runner = (await registration.json()) as { runnerId: string; credential: string };
  const heartbeat = await page.request.post(
    `/api/v1/runner-agents/${encodeURIComponent(runner.runnerId)}/heartbeat`,
    {
      headers: {
        authorization: `Bearer ${runner.credential}`,
        "x-autoforge-runner-id": runner.runnerId,
      },
      data: {
        schemaVersion: 1,
        busySlots: 0,
        labels: ["linux", "java", "testng"],
        capabilities: ddtTaskCapabilities,
        maxConcurrency: 4,
        agentVersion: "0.7.2",
        terminalEnabled: false,
        resourceSnapshot: {
          cpuUtilizationPercent: 10,
          memoryUtilizationPercent: 20,
          loadAverage1m: 0.1,
          logicalCpuCount: 4,
          observedAt: new Date().toISOString(),
        },
      },
    },
  );
  expect(heartbeat.status()).toBe(200);
  return runner;
}

async function uploadDdtTaskDependencies(page: Page, projectId: string): Promise<void> {
  const dependencyJar = zipSync({
    "META-INF/MANIFEST.MF": new TextEncoder().encode("Manifest-Version: 1.0\n"),
  });
  const dependencyArchive = zipSync({ "lib/e2e-placeholder.jar": dependencyJar });
  await page.goto(
    `/settings/projects?${new URLSearchParams({
      projectId,
      section: "execution",
    }).toString()}`,
  );
  await page.getByText("上传本地压缩包", { exact: true }).click();
  const uploadForm = page.locator("form", {
    has: page.getByRole("button", { name: "上传并启用" }),
  });
  await uploadForm
    .getByLabel("资源类型")
    .and(uploadForm.locator("select"))
    .selectOption("jar-bundle");
  await uploadForm.getByLabel("压缩格式").and(uploadForm.locator("select")).selectOption("zip");
  await uploadForm.getByLabel("本地文件").setInputFiles({
    name: "single-case-dependencies.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(dependencyArchive),
  });
  await uploadForm.getByRole("button", { name: "上传并启用" }).click();
  await expect(page.getByText("运行时资源已上传并设为当前配置。")).toBeVisible({
    timeout: 60_000,
  });
  await expect(
    uploadForm.getByRole("progressbar", { name: "运行时资源上传完成进度" }),
  ).toHaveAttribute("aria-valuenow", "100");
}

test("SR assignments retain expanded pages and default to unlinked requirements", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const className = `com.example.PagedSr${Date.now()}Test`;
  const definition = await importExecutionClass(page, hierarchy, className);
  await importDdtApiFixture(
    page,
    hierarchy,
    "SR-CASE-000",
    0,
    Array.from({ length: 70 }, (_, index) => ({
      CaseID: `SR-CASE-${String(index).padStart(3, "0")}`,
      srNum: `SR-${String(index).padStart(3, "0")}`,
      CaseName: "SR 分类分页保留验证",
    })),
  );
  expect(
    (
      await browserJson(page, ddtPath(hierarchy, "execution-range"), {
        method: "POST",
        body: { caseDefinitionId: definition.id, className, included: true, expectedRevision: 0 },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await browserJson(page, ddtPath(hierarchy, "requirement-categories"), {
        method: "POST",
        body: { name: "钱包", className, expectedRevision: 0 },
      })
    ).status,
  ).toBe(200);
  await page.goto("/cases/ddt-associations");
  const filter = page.getByRole("switch", { name: "仅显示未关联 SR" });
  await expect(filter).toBeChecked();
  const rows = page.locator(".ddt-sr-row[data-sr]");
  await expect(rows).toHaveCount(60);
  await page.getByRole("button", { name: "加载更多 SR", exact: true }).click();
  await expect(rows).toHaveCount(70);
  await page.getByRole("button", { name: "设置 SR-065 的分类", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置 SR SR-065 的分类", exact: true });
  await dialog.getByRole("radio", { name: "钱包", exact: true }).check();
  await dialog.getByRole("button", { name: "保存 SR 分类" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(rows).toHaveCount(69);
  await expect(page.locator('.ddt-sr-row[data-sr="SR-069"]')).toBeVisible();
  await expect(page.locator('.ddt-sr-row[data-sr="SR-065"]')).toHaveCount(0);
  await page.getByRole("button", { name: "设置 SR-069 的分类", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "取消", exact: true }).click();
  await expect(rows).toHaveCount(69);
  await setUnlinkedSrFilter(page, false);
  await expect(rows).toHaveCount(60);
  await page.getByRole("button", { name: "加载更多 SR", exact: true }).click();
  await expect(rows).toHaveCount(70);
  await page.getByRole("button", { name: "设置 SR-066 的分类", exact: true }).click();
  await page.getByRole("dialog").getByRole("radio", { name: "钱包", exact: true }).check();
  await page.getByRole("dialog").getByRole("button", { name: "保存 SR 分类" }).click();
  await expect(rows).toHaveCount(70);
  await expect(page.locator('.ddt-sr-row[data-sr="SR-066"]')).toContainText(className);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expectUiIntegrity(page);
    await captureDdtUi(page, `sr-expanded-filter-${width}`);
  }
  await page.reload();
  await expect(filter).not.toBeChecked();
  await setUnlinkedSrFilter(page, true);
  await expect(rows).toHaveCount(60);
  await page.getByRole("button", { name: "加载更多 SR", exact: true }).click();
  await expect(rows).toHaveCount(68);
});

test("DDT long CaseIDs remain readable and the sidebar expands in both directions", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const caseId = "CASE-000-ORDER-PAYMENT-REFUND-CONFIRMATION-跨版本支付回归测试-20260924";
  const fields = Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [`参数_${index + 1}`, `示例值 ${index + 1}`]),
  );
  await importDdtApiFixture(
    page,
    hierarchy,
    caseId,
    0,
    Array.from({ length: 62 }, (_, index) => ({
      CaseID: index === 0 ? caseId : `CASE-${String(index).padStart(3, "0")}`,
      srNum: "PAYMENTS",
      CaseName: "支付退款回归",
      ...fields,
    })),
  );
  await page.goto("/cases?tab=ddt&ddtView=cases");
  const workspace = page.locator(".ddt-case-browser");
  const navigation = page.getByRole("region", { name: "DDT 用例导航" });
  const details = page.getByRole("region", { name: "DDT 用例详情" });
  await expect(details.getByRole("heading", { name: caseId, exact: true })).toBeVisible();
  const resizer = workspace.getByRole("separator");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await resizer.press("Home");
    await expect
      .poll(() =>
        details
          .locator(".ddt-field-cards")
          .evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length),
      )
      .toBe(3);
    const title = details.locator(".ddt-detail-toolbar > span > strong");
    await expect(title).toHaveText(caseId);
    expect(await title.evaluate((element) => getComputedStyle(element).textOverflow)).not.toBe(
      "ellipsis",
    );
    expect(
      await title.evaluate((element) => element.scrollWidth - element.clientWidth),
    ).toBeLessThanOrEqual(1);
    await expect(navigation.getByRole("textbox", { name: "搜索 DDT 用例" })).toBeVisible();
    const before = (await navigation.boundingBox())!.width;
    let handle = (await resizer.boundingBox())!;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + 24);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 + 140, handle.y + 24, { steps: 8 });
    await page.mouse.up();
    await expect
      .poll(async () => (await navigation.boundingBox())!.width)
      .toBeGreaterThan(before + 110);
    const expanded = (await navigation.boundingBox())!.width;
    handle = (await resizer.boundingBox())!;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + 24);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 - 80, handle.y + 24, { steps: 8 });
    await page.mouse.up();
    await expect
      .poll(async () => (await navigation.boundingBox())!.width)
      .toBeLessThan(expanded - 60);
    await resizer.press("Home");
    await expectUiIntegrity(page);
    await captureDdtUi(page, `ddt-long-id-${width}`);
    await details.locator(".ddt-case-detail-scroll").evaluate((element) => {
      element.scrollTop = 300;
    });
    await captureDdtUi(page, `ddt-three-column-fields-${width}`);
    await navigation
      .getByRole("button", { name: "加载更多", exact: true })
      .scrollIntoViewIfNeeded();
    await captureDdtUi(page, `ddt-load-more-${width}`);
  }
  await navigation.getByRole("button", { name: "加载更多", exact: true }).click();
  await expect(navigation.locator(".ddt-case-list-row")).toHaveCount(62);
  await expect(navigation.getByRole("button", { name: "加载更多", exact: true })).toHaveCount(0);
});

test("independent SR tags persist across stages and select only matching or untagged task members", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  const rows = [
    { CaseID: "TAG-1", srNum: "Wallet-SR" },
    { CaseID: "TAG-2", srNum: "Wallet-SR" },
    { CaseID: "TAG-3", srNum: "Other-SR" },
    { CaseID: "TAG-4", srNum: "Untagged-SR" },
    { CaseID: "TAG-5", srNum: "Wallet-Other-SR" },
  ];
  await importDdtApiFixture(page, hierarchy, "TAG-1", 0, rows);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  const ordinary = await importExecutionClass(
    page,
    hierarchy,
    `com.example.SrTagOrdinary${Date.now()}Test`,
  );
  await page.goto("/cases?tab=ddt&ddtView=cases");
  await page.getByRole("button", { name: "SR 标签", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "SR 标签", exact: true });
  await dialog.getByRole("textbox", { name: "新标签名称" }).fill("Wallet");
  const created = page.waitForResponse(
    (response) => response.url().includes("/ddt/sr-tags") && response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "新建标签", exact: true }).click();
  const tag = (await (await created).json()) as { id: string };
  for (const srNum of ["Wallet-SR", "Wallet-Other-SR"]) {
    const selector = dialog.getByRole("combobox", { name: `SR ${srNum} 的标签`, exact: true });
    await expect(selector).toBeEnabled();
    await selector.click();
    const assigned = page.waitForResponse(
      (response) =>
        response.url().includes("/ddt/sr-tags") && response.request().method() === "POST",
    );
    await page
      .locator(".ant-select-dropdown:visible")
      .getByTitle("Wallet", { exact: true })
      .click();
    expect((await assigned).status()).toBe(200);
    await selector.press("Escape");
    await expect(selector).toBeEnabled();
  }
  await expect(dialog.getByTitle("Wallet", { exact: true })).toHaveCount(2);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `sr-tag-manager-light-${width}`);
  }
  await dialog.getByRole("button", { name: "关闭SR 标签", exact: true }).click();
  await expect(dialog).toBeHidden();
  const task = await browserJson<{ id: string; revision: number }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: {
      projectId: hierarchy.projectId,
      projectVersionId: hierarchy.versionId,
      name: `SR tags ${hierarchy.suffix}`,
    },
  });
  expect(task.status).toBe(201);
  expect(
    (
      await browserJson(page, `/api/v1/case-suites/${task.body.id}/cases`, {
        method: "POST",
        body: { caseDefinitionIds: [ordinary.id], remark: "准备任务验证数据" },
      })
    ).status,
  ).toBe(200);
  const added = await browserJson<{ revision: number }>(
    page,
    `/api/v1/case-suites/${task.body.id}/ddt-cases`,
    {
      method: "POST",
      body: {
        testStageId: hierarchy.stageId,
        caseIds: rows.map((row) => row.CaseID),
        remark: "准备任务验证数据",
      },
    },
  );
  expect(added.status).toBe(200);
  const stage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${hierarchy.projectId}/versions/${hierarchy.versionId}/stages`,
    { method: "POST", body: { name: "SR 标签共享验证" } },
  );
  expect(stage.status).toBe(201);
  await importDdtApiFixture(page, { ...hierarchy, stageId: stage.body.id }, "TAG-SECOND-STAGE", 0, [
    { CaseID: "TAG-SECOND-STAGE", srNum: "wallet-sr" },
  ]);
  expect(
    (
      await browserJson(page, `/api/v1/case-suites/${task.body.id}/ddt-cases`, {
        method: "POST",
        body: {
          testStageId: stage.body.id,
          caseIds: ["TAG-SECOND-STAGE"],
          remark: "准备任务验证数据",
        },
      })
    ).status,
  ).toBe(200);
  const taskUrl = `/api/v1/case-suites/${task.body.id}/sr-tags`;
  const second = await browserJson<Record<string, Array<{ id: string }>>>(
    page,
    `${taskUrl}?view=lookup&srNum=wallet-sr`,
  );
  expect(second.body["wallet-sr"]).toEqual([{ id: tag.id, name: "Wallet" }]);
  await page.goto(`/case-suites/${task.body.id}`);
  await page.getByRole("checkbox", { name: "选择包 com.example", exact: true }).check();
  await expect(page.getByRole("button", { name: "批量移除（1）", exact: true })).toBeVisible();
  const tree = page.getByRole("tree", { name: "按 SR 分组的 DDT 用例" });
  await expect(tree.getByText("Wallet", { exact: true }).first()).toBeVisible();
  const walletSr = page.getByRole("checkbox", { name: "选择 SR Wallet-SR", exact: true });
  const sharedSr = page.getByRole("checkbox", { name: "选择 SR wallet-sr", exact: true });
  const otherWalletSr = page.getByRole("checkbox", {
    name: "选择 SR Wallet-Other-SR",
    exact: true,
  });
  const otherSr = page.getByRole("checkbox", { name: "选择 SR Other-SR", exact: true });
  const untaggedSr = page.getByRole("checkbox", { name: "选择 SR Untagged-SR", exact: true });
  const walletGroup = tree.getByRole("treeitem").filter({ has: walletSr });
  await expect(walletGroup).toHaveAttribute("data-open", "false");
  await expect(walletSr).not.toBeChecked();
  await tree.getByRole("button", { name: "勾选带 Wallet 标签的 SR", exact: true }).first().click();
  await expect(walletSr).toBeChecked();
  await expect(sharedSr).toBeChecked();
  await expect(otherWalletSr).toBeChecked();
  await expect(otherSr).not.toBeChecked();
  await expect(untaggedSr).not.toBeChecked();
  await expect(walletGroup).toHaveAttribute("data-open", "false");
  await expect(page.getByRole("button", { name: "批量移除（4）", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "批量移除（1）", exact: true })).toBeVisible();
  await expect(
    page.getByText("已勾选 3 个 SR 分组，包含 4 个 DDT 用例", { exact: true }),
  ).toBeVisible();
  const picker = page.getByRole("combobox", { name: "DDT SR 标签", exact: true });
  await picker.focus();
  await picker.press("Backspace");
  await picker.fill("Wal");
  await page.locator(".ant-select-dropdown:visible").getByTitle("Wallet", { exact: true }).click();
  await picker.press("Escape");
  await page.getByRole("button", { name: "勾选带标签的 SR", exact: true }).click();
  await expect(page.getByRole("button", { name: "批量移除（4）", exact: true })).toBeVisible();
  await expect(walletSr).toBeChecked();
  await expect(sharedSr).toBeChecked();
  await expect(otherWalletSr).toBeChecked();
  await page.getByRole("button", { name: "勾选不带标签的 SR", exact: true }).click();
  await expect(page.getByRole("button", { name: "批量移除（2）", exact: true })).toBeVisible();
  await expect(walletSr).not.toBeChecked();
  await expect(sharedSr).not.toBeChecked();
  await expect(otherWalletSr).not.toBeChecked();
  await expect(otherSr).toBeChecked();
  await expect(untaggedSr).toBeChecked();
  await expect(page.getByRole("button", { name: "批量移除（1）", exact: true })).toBeVisible();
  for (const theme of ["light", "dark"]) {
    if (theme === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page.getByRole("region", { name: "DDT 用例树", exact: true }).scrollIntoViewIfNeeded();
      const quickSelection = tree
        .getByRole("button", { name: "勾选带 Wallet 标签的 SR", exact: true })
        .first();
      await quickSelection.press("Enter");
      await expect(walletSr).toBeChecked();
      await expect(sharedSr).toBeChecked();
      await expect(otherWalletSr).toBeChecked();
      await expect(otherSr).not.toBeChecked();
      await expect(untaggedSr).not.toBeChecked();
      await expect(walletGroup).toHaveAttribute("data-open", "false");
      await expectUiIntegrity(page);
      await captureDdtUi(page, `suite-sr-tags-matched-${theme}-${width}`);
      await page.getByRole("button", { name: "勾选不带标签的 SR", exact: true }).click();
      await expect(otherSr).toBeChecked();
      await expect(untaggedSr).toBeChecked();
      await expect(walletSr).not.toBeChecked();
      await expect(sharedSr).not.toBeChecked();
      await expect(otherWalletSr).not.toBeChecked();
      await expectUiIntegrity(page);
      await captureDdtUi(page, `suite-sr-tags-${theme}-${width}`);
    }
  }
  const removed = page.waitForResponse(
    (response) =>
      response.url().includes(`/case-suites/${task.body.id}/ddt-cases`) &&
      response.request().method() === "DELETE",
  );
  await page.getByRole("button", { name: "批量移除（2）", exact: true }).click();
  await acceptSystemDialog(page, "移除 DDT 用例", "确认移除", {
    label: "移除原因（必填）",
    value: "调整任务验证范围",
  });
  expect((await removed).status()).toBe(200);
  await expect(page.getByRole("button", { name: "批量移除（1）", exact: true })).toBeVisible();
  await page.reload();
  await expect(
    page
      .getByRole("tree", { name: "按 SR 分组的 DDT 用例" })
      .getByText("Wallet", { exact: true })
      .first(),
  ).toBeVisible();
});

test("SR tag spreadsheets validate headers and duplicate pairs, import classifications and export an idempotent round trip", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  await importDdtApiFixture(page, hierarchy, "SHEET-1", 0, [
    { CaseID: "SHEET-1", srNum: "钱包-SR" },
    { CaseID: "SHEET-2", srNum: "Other-SR" },
  ]);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases?tab=ddt&ddtView=cases");
  await page.getByRole("button", { name: "SR 标签", exact: true }).click();
  const manager = page.getByRole("dialog", { name: "SR 标签", exact: true });
  const downloads = resolve(
    process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? test.info().outputDir,
    "downloads",
  );
  await mkdir(downloads, { recursive: true });
  const templateEvent = page.waitForEvent("download");
  await manager.getByRole("button", { name: "下载模板", exact: true }).click();
  const template = await templateEvent;
  expect(template.suggestedFilename()).toContain("SR标签导入模板");
  const templatePath = resolve(downloads, "sr-tags-template.xlsx");
  await template.saveAs(templatePath);
  expect(
    parseSrTagSpreadsheet(await readFile(templatePath), "template.xlsx").issues[0]!.reason,
  ).toContain("没有可导入的数据");
  await manager.getByRole("button", { name: "导入分类", exact: true }).click();
  const importer = page.getByRole("dialog", { name: "导入 SR 标签分类", exact: true });
  async function previewRows(rows: Parameters<typeof buildExportWorkbook>[0]) {
    await importer.locator('input[type="file"]').setInputFiles({
      name: "sr-labels.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: buildSrTagSpreadsheetFixture(rows),
    });
    await importer.getByRole("button", { name: "预览校验", exact: true }).click();
    await expect(importer.getByRole("button", { name: "预览校验", exact: true })).toBeEnabled();
  }
  await previewRows([{ Wrong: "钱包-SR", 标签: "Wallet" }]);
  await expect(importer.getByText(/第一行必须是表头/)).toBeVisible();
  await expect(importer.getByRole("button", { name: "确认导入", exact: true })).toBeDisabled();
  await previewRows([
    { SR: "钱包-SR", 标签: "Wallet" },
    { SR: "钱包-sr", 标签: " wallet " },
  ]);
  await expect(importer.getByText(/相同标签重复/)).toBeVisible();
  await expect(importer.getByRole("button", { name: "确认导入", exact: true })).toBeDisabled();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `sr-tag-import-duplicate-${width}`);
  }
  const tagUrl = `/api/v1/ddt/sr-tags?${new URLSearchParams({ projectId: hierarchy.projectId, projectVersionId: hierarchy.versionId })}`;
  expect((await browserJson<{ items: unknown[] }>(page, tagUrl)).body.items).toEqual([]);
  const rejected = await page.request.post(`${tagUrl.replace("?", "/import?")}&action=import`, {
    headers: { origin: new URL(page.url()).origin },
    multipart: {
      file: {
        name: "duplicates.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        buffer: buildSrTagSpreadsheetFixture([
          { SR: "钱包-SR", 标签: "Wallet" },
          { SR: "钱包-sr", 标签: "wallet" },
        ]),
      },
    },
  });
  expect(rejected.status()).toBe(400);
  expect((await rejected.json()).error.code).toBe("SR_TAG_IMPORT_INVALID");
  expect((await browserJson<{ items: unknown[] }>(page, tagUrl)).body.items).toEqual([]);

  await previewRows([{ SR: "Missing-SR", 标签: "Wallet" }]);
  await expect(importer.getByText(/当前项目版本不存在此 SR/)).toBeVisible();
  const valid = [
    { SR: "钱包-SR", 标签: "Wallet" },
    { SR: "钱包-SR", 标签: "Smoke" },
    { SR: "Other-SR", 标签: "Wallet" },
  ];
  await previewRows(valid);
  await expect(importer.getByText(/校验通过，可以导入/)).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `sr-tag-import-valid-light-${width}`);
  }
  await importer.getByRole("button", { name: "确认导入", exact: true }).click();
  await expect(importer).toBeHidden();
  await expect(manager.getByText(/新增 3 条关联，复用 0 条已有关联/)).toBeVisible();
  await expect(manager.getByTitle("Smoke", { exact: true })).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `sr-tag-import-result-${width}`);
  }
  const exportedEvent = page.waitForEvent("download");
  await manager.getByRole("button", { name: "导出分类", exact: true }).click();
  const download = await exportedEvent;
  expect(download.suggestedFilename()).toContain("SR标签分类_全部关联");
  const filename = resolve(downloads, "sr-tags-classifications.xlsx");
  await download.saveAs(filename);
  const exported = parseSrTagSpreadsheet(await readFile(filename), "classifications.xlsx");
  expect(exported.issueCount).toBe(0);
  expect(exported.rows).toHaveLength(3);
  expect(exported.rows.map(({ srNum, tagName }) => `${srNum}:${tagName}`).sort()).toEqual(
    valid.map((row) => `${row.SR}:${row.标签}`).sort(),
  );
  await manager.getByRole("button", { name: "导入分类", exact: true }).click();
  await importer.locator('input[type="file"]').setInputFiles(filename);
  await importer.getByRole("button", { name: "预览校验", exact: true }).click();
  await expect(importer.getByText(/校验通过，可以导入/)).toBeVisible();
  await importer.getByRole("button", { name: "确认导入", exact: true }).click();
  await expect(importer).toBeHidden();
  await expect(manager.getByText(/新增 0 条关联，复用 3 条已有关联/)).toBeVisible();
  await manager.getByRole("button", { name: "关闭SR 标签", exact: true }).click();
  await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
  await page.getByRole("button", { name: "SR 标签", exact: true }).click();
  await manager.getByRole("button", { name: "导入分类", exact: true }).click();
  await previewRows(valid);
  await expect(importer.getByText(/校验通过，可以导入/)).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `sr-tag-import-valid-dark-${width}`);
  }
});

test("SR association Excel transfers every configuration with preview and stable desktop layouts", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const hierarchy = await createHierarchy(page);
  const className = "com.autoforge.PortableWalletCase";
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await importExecutionClass(page, hierarchy, className);
  await importDdtApiFixture(page, hierarchy, "portable-1", 1, [
    { CaseID: "portable-1", srNum: "钱包-SR", marker: 1 },
    { CaseID: "portable-2", srNum: "0007", marker: 2 },
    { CaseID: "portable-3", srNum: "未分类-SR", marker: 3 },
  ]);
  await selectProjectContext(page, hierarchy.projectId, hierarchy.versionId, hierarchy.stageId);
  await page.goto("/cases/ddt-associations?srAssociation=all");
  await expect(page.locator(".ddt-sr-row[data-sr]")).toHaveCount(3);
  await page.getByRole("button", { name: "导入配置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导入 SR 关联配置", exact: true });
  const sheet = (name: string, bytes: Buffer) =>
    dialog.locator('input[type="file"]').setInputFiles({
      name,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: bytes,
    });
  await sheet(
    "invalid.xlsx",
    buildAssociationWorkbookFixture({
      SR直接关联: [
        ["SR", "测试类路径", "异常说明"],
        ["钱包-SR", "com.NotImported", ""],
      ],
    }),
  );
  await dialog.getByRole("button", { name: "预览校验", exact: true }).click();
  await expect(dialog).toContainText("目标阶段没有可执行的测试类");
  await expect(dialog.getByRole("button", { name: "确认导入", exact: true })).toBeDisabled();
  const bytes = buildAssociationWorkbookFixture({
    候选测试类: [
      ["测试类路径", "异常说明"],
      [className, ""],
    ],
    分类执行类: [
      ["需求分类", "测试类路径", "异常说明"],
      ["钱包分类", className, ""],
    ],
    SR需求分类: [
      ["SR", "需求分类", "异常说明"],
      ["钱包-SR", "钱包分类", ""],
      ["未分类-SR", "", ""],
    ],
    SR直接关联: [
      ["SR", "测试类路径", "异常说明"],
      ["0007", className, ""],
    ],
  });
  await sheet("associations.xlsx", bytes);
  await dialog.getByRole("button", { name: "预览校验", exact: true }).click();
  await expect(dialog).toContainText("共 5 行，0 项问题");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `sr-association-import-${width}`);
  }
  await dialog.getByRole("button", { name: "确认导入", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "导入完成" })).toContainText("变更 4 项");
  await expect(page.locator('.ddt-sr-row[data-sr="钱包-SR"]')).toContainText("钱包分类");
  await expect(page.locator('.ddt-sr-row[data-sr="0007"]')).toContainText("历史直接关联");
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出配置", exact: true }).click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toContain("SR测试类关联");
  const exported = await parseDdtAssociationSpreadsheet(
    await readFile((await download.path())!),
    download.suggestedFilename(),
  );
  expect(exported.issueCount).toBe(0);
  expect(exported.rows).toHaveLength(5);
  expect(exported.rows).toContainEqual(
    expect.objectContaining({ section: "srClasses", srNum: "0007", className }),
  );
  expect(exported.rows).toContainEqual(
    expect.objectContaining({ section: "categories", categoryName: "钱包分类", className }),
  );
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
    await expectUiIntegrity(page);
    await captureDdtUi(page, `sr-association-workbench-${width}`);
  }
  await page.getByRole("button", { name: "导入配置", exact: true }).click();
  await sheet("associations.xlsx", bytes);
  await dialog.getByRole("button", { name: "预览校验", exact: true }).click();
  await expect(dialog).toContainText("共 5 行，0 项问题");
  await dialog.getByRole("button", { name: "确认导入", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "导入完成" })).toContainText("变更 0 项");
  await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
  await page.getByRole("button", { name: "导入配置", exact: true }).click();
  await sheet("associations.xlsx", bytes);
  await dialog.getByRole("button", { name: "预览校验", exact: true }).click();
  await expect(dialog).toContainText("共 5 行，0 项问题");
  await captureDdtUi(page, "sr-association-import-dark-1536");
});
