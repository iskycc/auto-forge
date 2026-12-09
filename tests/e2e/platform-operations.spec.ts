import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, resolve } from "node:path";

import {
  acceptSystemDialog,
  browserJson,
  ensureAdministrator,
  expandAdministrationGroup,
  uniqueName,
} from "./support/session";
import {
  expectPageFitsViewport,
  expectUiIntegrity,
  waitForUiTransitions,
} from "./support/ui-guard";
import {
  cleanupUnusedRuntimeAssetsResultSchema,
  infrastructureUsageSchema,
  systemDiagnosticSchema,
} from "@autoforge/contracts";
import { openE2eObjectStore } from "./support/platform-object-store";
import { openHistoryFixtureConnection } from "./support/history-fixture-connection";

const SQLITE_FIXTURE_LATEST_MODIFIED_AT = "2026-09-01T02:00:00.000Z";
const SQLITE_FIXTURE_BATCH_ID = "00000000-0000-7000-8000-000000918273";
const SQLITE_FIXTURE_BATCH_AGE_MS = 90 * 24 * 60 * 60 * 1_000;
const SQLITE_FIXTURE_BATCH_SEQUENCE_NUMBER = 918_273;
const STORAGE_JDK_ASSET_ID = "e2e-storage-jdk-delete";
const STORAGE_JDK_FILE_NAME = "e2e-removable-jdk.zip";
const STORAGE_JDK_KEEPER_ASSET_ID = "e2e-storage-jdk-keeper";
const STORAGE_JDK_KEEPER_FILE_NAME = "e2e-removable-jdk-keeper.zip";
const STORAGE_DEPENDENCY_ASSET_ID = "e2e-storage-dependency-delete";
const STORAGE_DEPENDENCY_FILE_NAME = "e2e-removable-dependencies.tar.gz";
const STORAGE_DEPENDENCY_ASSET_ID_SECOND = "e2e-storage-dependency-delete-second";
const STORAGE_DEPENDENCY_FILE_NAME_SECOND = "e2e-removable-dependencies-second.tar.gz";

test("system diagnostics shows build provenance, bounded snapshots and resilient desktop layouts", async ({
  page,
}) => {
  await ensureAdministrator(page);
  await page.goto("/settings/platform?section=diagnostics");
  const report = page.getByRole("region", { name: "系统信息报告", exact: true });
  await expect(report).toHaveAttribute("aria-busy", "false");
  const response = await page.request.get("/api/v1/settings/diagnostics");
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe("private, no-store");
  const diagnostic = systemDiagnosticSchema.parse(await response.json());
  expect(diagnostic.version).not.toBe("0.2.2");
  expect(diagnostic.build?.kind).toMatch(/release|development/);
  expect(diagnostic.runtime?.cpuCapacity).toBeGreaterThan(0);
  expect(diagnostic.runtime?.memoryCapacityBytes).toBeGreaterThan(0);
  expect(diagnostic.queueDepth).toBeDefined();
  expect(diagnostic.information?.traffic.requests).toBeGreaterThan(0);
  expect(diagnostic.information?.execution.projectMaximumConcurrency).toBeGreaterThan(0);
  expect(diagnostic.runtime?.processId).toBeGreaterThan(0);
  await expect(page.getByLabel("运行摘要", { exact: true })).toContainText("累计请求");
  expect(diagnostic.database.ready).toBe(true);
  await expect(page.getByRole("region", { name: "节点与构建", exact: true })).toContainText(
    diagnostic.runtime!.hostname,
  );
  const cached = await page.request.get("/api/v1/settings/diagnostics");
  expect((await cached.json()).generatedAt).toBe(diagnostic.generatedAt);
  for (const viewport of [
    { width: 1536, height: 1024 },
    { width: 1024, height: 768 },
  ]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expectUiIntegrity(page);
    await captureDiagnosticUi(page, `diagnostics-normal-${viewport.width}`);
    const configuration = page.getByRole("button", { name: "执行配置与进程内存", exact: true });
    await configuration.click();
    await expect(page.getByText("项目在途上限", { exact: true })).toBeVisible();
    await captureDiagnosticUi(page, `system-runtime-details-${viewport.width}`);
    await configuration.click();
    await page.getByRole("region", { name: "平台时间基准", exact: true }).scrollIntoViewIfNeeded();
    // The fixed application header intentionally overlays scrolled content. Inspect its
    // painted result in the viewport capture; the top-of-page guard already checks controls.
    await captureDiagnosticUi(page, `diagnostics-details-${viewport.width}`, false);
  }

  const matchesDiagnostics = (url: URL) => url.pathname === "/api/v1/settings/diagnostics";
  await page.route(matchesDiagnostics, (route) =>
    route.fulfill({ status: 503, json: { error: { message: "模拟诊断请求暂时失败" } } }),
  );
  await page.getByRole("button", { name: "刷新信息" }).click();
  await expect(report.getByRole("alert")).toContainText("当前保留上次系统信息");
  await expect(page.getByRole("heading", { name: "资源与容量", exact: true })).toBeVisible();
  await page.unroute(matchesDiagnostics);

  const longError = "连接失败_" + "node-with-a-very-long-diagnostic-message_".repeat(18);
  await page.route(matchesDiagnostics, (route) =>
    route.fulfill({
      json: {
        ...diagnostic,
        version: "1.17.999",
        build: { kind: "release", revision: "a".repeat(40), createdAt: "2026-09-18T00:00:00.000Z" },
        database: { ready: false, detail: longError, provider: "PostgreSQL", durationMs: 3000 },
        dataDisk: undefined,
        recentErrors: [
          { timestamp: diagnostic.generatedAt, code: "DATABASE_UNAVAILABLE", summary: longError },
        ],
      },
    }),
  );
  await page.getByRole("button", { name: "刷新信息" }).click();
  await expect(report).toHaveAttribute("aria-busy", "false");
  await expect(page.getByRole("heading", { name: "部分检查不可用" })).toBeVisible();
  await expect(page.locator(".diagnostic-summary")).toContainText("1.17.999");
  await expect(page.getByText("平台数据卷容量读取失败。", { exact: true })).toBeVisible();
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expectUiIntegrity(page);
    await captureDiagnosticUi(page, `diagnostics-degraded-${viewport.width}`);
  }
  await page.unroute(matchesDiagnostics);
  await page.getByRole("button", { name: "刷新信息" }).click();
  await expect(report).toHaveAttribute("aria-busy", "false");
  await expect(page.getByText(longError, { exact: true })).toHaveCount(0);

  const liteDataDirectory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (diagnostic.mode === "lite" && liteDataDirectory) {
    await verifyQueueDetails(page, liteDataDirectory);
  }
});

async function captureDiagnosticUi(page: Page, name: string, fullPage = true): Promise<void> {
  const directory = process.env.AUTOFORGE_UI_SCREENSHOT_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  if (fullPage) await page.evaluate(() => window.scrollTo(0, 0));
  await waitForUiTransitions(page);
  await page.screenshot({
    path: resolve(directory, `${name}.png`),
    fullPage,
    animations: "disabled",
  });
}

test("configuration conflicts, diagnostics and retention controls remain observable", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const concurrentPage = await page.context().newPage();
  await Promise.all([page.goto("/settings/platform"), concurrentPage.goto("/settings/platform")]);

  await page.getByRole("button", { name: "搜索配置" }).click();
  const configurationSearch = page.getByRole("dialog", { name: "配置搜索" });
  await configurationSearch.getByLabel("搜索配置项").fill("内部访问地址");
  await captureUi(page, "configuration-search-1536");
  await configurationSearch.getByRole("link", { name: /内部访问地址/u }).click();
  await expect(page).toHaveURL(/section=configuration&focus=runnerBaseUrl/u);
  await expect(configurationSearch).not.toBeVisible();
  await expect(page.locator('input[name="runnerBaseUrl"]')).toBeFocused();

  await page.getByLabel("公开大盘刷新间隔（秒）").fill("6");
  await page.getByRole("button", { name: "保存平台配置" }).click();
  await expect(page.locator(".toast-card", { hasText: /平台配置已保存/ }).last()).toBeVisible();

  await concurrentPage.getByLabel("公开大盘刷新间隔（秒）").fill("7");
  await concurrentPage.getByRole("button", { name: "保存平台配置" }).click();
  const conflictDialog = concurrentPage.getByRole("dialog", {
    name: "平台配置已被其他人修改",
  });
  await expect(conflictDialog).toContainText(/避免覆盖|重新加载|尚未保存/);
  await expectUiIntegrity(concurrentPage);
  await conflictDialog.getByRole("button", { name: "暂不重新加载" }).click();
  await expect(concurrentPage.getByLabel("公开大盘刷新间隔（秒）")).toHaveValue("7");

  await page.getByLabel("公开大盘刷新间隔（秒）").fill("8");
  await page.getByRole("button", { name: "保存平台配置" }).click();
  await expect(page.locator(".toast-card", { hasText: /平台配置已保存/ }).last()).toBeVisible();
  await concurrentPage.close();

  const timeZone = page.getByLabel("平台时区");
  const originalTimeZone = await timeZone.inputValue();
  const testTimeZone = originalTimeZone === "UTC" ? "Asia/Shanghai" : "UTC";
  await timeZone.fill(testTimeZone);
  await page.getByRole("button", { name: "保存平台配置" }).click();
  await expect(page.getByText(/平台时区已立即生效.*无需重启/)).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-time-zone", testTimeZone);
  // Reopen without the earlier configuration-search focus target. Its delayed
  // hydration focus must not redirect the next fill into the Runner URL field.
  await page.goto("/settings/platform?section=configuration");
  await expect(page.getByLabel("平台时区")).toHaveValue(testTimeZone);
  await page.getByLabel("平台时区").fill(originalTimeZone);
  await page.getByRole("button", { name: "保存平台配置" }).click();
  await expect(page.getByText(/平台时区已立即生效.*无需重启/)).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-time-zone", originalTimeZone);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expectUiIntegrity(page);
    await captureUi(page, `platform-configuration-saved-${width}`);
  }

  const ddtImportFileLimit = page.getByLabel("DDT 单次上传文件上限");
  const ddtImportZipSpreadsheetLimit = page.getByLabel("DDT 单个 ZIP 表格上限");
  const originalDdtImportFileLimit = await ddtImportFileLimit.inputValue();
  const originalDdtImportZipSpreadsheetLimit = await ddtImportZipSpreadsheetLimit.inputValue();
  await ddtImportFileLimit.fill(originalDdtImportFileLimit === "321" ? "322" : "321");
  await ddtImportZipSpreadsheetLimit.fill(
    originalDdtImportZipSpreadsheetLimit === "654" ? "655" : "654",
  );
  await page.getByRole("button", { name: "保存平台配置" }).click();
  await expect(page.getByText(/DDT 导入数量限制已立即生效.*无需重启/)).toBeVisible();
  const savedDdtLimits = await page.request.get("/api/v1/settings/platform");
  expect(savedDdtLimits.status()).toBe(200);
  expect(await savedDdtLimits.json()).toMatchObject({
    limits: {
      ddtImportFileLimit: Number(await ddtImportFileLimit.inputValue()),
      ddtImportZipSpreadsheetLimit: Number(await ddtImportZipSpreadsheetLimit.inputValue()),
    },
  });
  await ddtImportFileLimit.fill(originalDdtImportFileLimit);
  await ddtImportZipSpreadsheetLimit.fill(originalDdtImportZipSpreadsheetLimit);
  await page.getByRole("button", { name: "关闭通知", exact: true }).last().click();
  await expect(page.getByText(/DDT 导入数量限制已立即生效.*无需重启/)).toHaveCount(0);
  await page.getByRole("button", { name: "保存平台配置" }).click();
  await expect(page.getByText(/DDT 导入数量限制已立即生效.*无需重启/)).toBeVisible();

  const publicBaseUrl = page.locator('input[name="publicBaseUrl"]');
  const runnerBaseUrl = page.locator('input[name="runnerBaseUrl"]');
  const originalPublicBaseUrl = await publicBaseUrl.inputValue();
  const originalRunnerBaseUrl = await runnerBaseUrl.inputValue();
  const testPublicBaseUrl =
    originalPublicBaseUrl === "http://127.0.0.1:3199"
      ? "http://127.0.0.1:3197"
      : "http://127.0.0.1:3199";
  const testRunnerBaseUrl =
    originalRunnerBaseUrl === "http://10.20.30.40:3000"
      ? "http://10.20.30.41:3000"
      : "http://10.20.30.40:3000";
  const artifactCollection = page.getByLabel(/启用产物收集/);
  await expect(artifactCollection).toHaveCount(0);
  await publicBaseUrl.fill(testPublicBaseUrl);
  await runnerBaseUrl.fill(testRunnerBaseUrl);
  await page.getByRole("button", { name: "保存平台配置" }).click();
  await expect(page.getByText(/外部访问地址、内部访问地址已立即生效.*无需重启/)).toBeVisible();
  const savedConfiguration = await page.request.get("/api/v1/settings/platform");
  expect(savedConfiguration.status()).toBe(200);
  expect(await savedConfiguration.json()).toMatchObject({
    web: { publicBaseUrl: testPublicBaseUrl, runnerBaseUrl: testRunnerBaseUrl },
  });
  await page.goto("/runners");
  await page.getByRole("button", { name: "打开自动安装" }).click();
  const installerDialog = page.getByRole("dialog", { name: "自动安装执行机 Agent" });
  await expect(installerDialog.locator(".runner-control-url code")).toHaveText(testRunnerBaseUrl);
  await installerDialog.getByRole("button", { name: "关闭自动安装执行机 Agent" }).click();
  await expect(installerDialog).toHaveCount(0);
  await page.goto("/settings/platform");
  await page.locator('input[name="publicBaseUrl"]').fill(originalPublicBaseUrl);
  await page.locator('input[name="runnerBaseUrl"]').fill(originalRunnerBaseUrl);
  await page.getByRole("button", { name: "保存平台配置" }).click();
  await expect(page.getByText(/外部访问地址、内部访问地址已立即生效.*无需重启/)).toBeVisible();

  await expandAdministrationGroup(page, "平台运维");
  await page.getByRole("link", { name: "系统信息" }).click();
  await expect(page.getByRole("heading", { name: "系统信息" })).toBeVisible();
  await expect(page.locator(".diagnostic-summary")).toContainText(/LITE|FULL/);
  await page.getByRole("button", { name: "刷新信息" }).click();
  await expect(page.locator(".diagnostic-grid")).toContainText("就绪");
  const diagnostic = await page.request.get("/api/v1/settings/diagnostics?download=1");
  expect(diagnostic.status()).toBe(200);
  expect(diagnostic.headers()["content-disposition"]).toContain("attachment");
  const diagnosticBody = (await diagnostic.json()) as Record<string, unknown>;
  expect(diagnosticBody).toHaveProperty("deadLetters");
  expect(Array.isArray(diagnosticBody.deadLetters)).toBe(true);
  expect(diagnosticBody).not.toHaveProperty("secrets");
  expect(JSON.stringify(diagnosticBody)).not.toContain("adminBootstrapToken");
  expect(JSON.stringify(diagnosticBody)).not.toContain("databaseUrl");

  const liteDataDirectory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (diagnosticBody.mode === "lite" && liteDataDirectory) {
    insertSqliteStorageFixture(liteDataDirectory);
  }

  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "文件管理", exact: true })
    .click();
  await page.getByRole("link", { name: "存储空间", exact: true }).click();
  await expect(page.getByRole("heading", { name: "存储空间" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "空间概览" })).toBeVisible();
  // Direct fixture writes do not invalidate a snapshot prepared by an earlier scenario.
  await page.getByRole("button", { name: "重新扫描", exact: true }).click();
  await expect(page.locator(".storage-inventory")).toHaveAttribute("aria-busy", "false", {
    timeout: 30_000,
  });
  await expect(page.locator(".storage-summary-grid")).toContainText("平台实际占用");
  const storageTree = page.locator(".storage-inventory-tree");
  await expect(storageTree).toBeVisible();
  await expect(storageTree.getByRole("treeitem").first()).toContainText(/数据目录|对象存储/);
  await expect(page.locator(".storage-pagination")).toHaveCount(0);
  await page.setViewportSize({ width: 1024, height: 768 });
  await expectUiIntegrity(page);
  const storageResponse = await page.request.get("/api/v1/settings/storage?limit=1");
  expect(storageResponse.status()).toBe(200);
  const storageBody = (await storageResponse.json()) as {
    items: Array<{
      logicalPath: string;
      storagePath: string;
      sizeBytes: number;
      createdAt?: string;
      modifiedAt?: string;
      runBatchId?: string;
      runBatchSequenceNumber?: number;
    }>;
    nextCursor?: string;
    summary: { fileCount: number; allocatedBytes: number; dataDirectory: string };
  };
  expect(storageBody.items).toHaveLength(1);
  expect(storageBody.summary.fileCount).toBeGreaterThan(0);
  expect(storageBody.summary.allocatedBytes).toBeGreaterThan(0);
  expect(storageBody.items[0]?.storagePath).toContain(storageBody.summary.dataDirectory);
  expect(storageBody.items[0]?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
  expect(storageBody.items[0]?.modifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
  if (diagnosticBody.mode === "lite") {
    await page.getByRole("combobox", { name: "按文件类型筛选" }).click();
    await page.getByRole("option", { name: "用例日志库" }).click();
    await page.getByLabel("搜索文件名称或路径").fill(SQLITE_FIXTURE_BATCH_ID);
    await page.getByRole("button", { name: "应用筛选" }).click();
    await expect(page).toHaveURL(
      new RegExp(`section=storage.*category=execution-log.*query=${SQLITE_FIXTURE_BATCH_ID}`, "u"),
    );
    const sqliteGroup = storageTree
      .locator(".ui-disclosure.storage-tree-sqlite-group")
      .filter({ hasText: `${SQLITE_FIXTURE_BATCH_ID}.sqlite` });
    await expect(sqliteGroup).toHaveCount(1);
    await expect(sqliteGroup).not.toHaveAttribute("data-open", "true");
    const sqliteSummary = sqliteGroup.locator(
      ":scope > .ant-collapse > .ant-collapse-item > .ant-collapse-header .ui-disclosure-label",
    );
    await expect(sqliteSummary).toContainText("3 个文件");
    await expect(sqliteSummary).toContainText("23 B");
    await expect(sqliteSummary).toContainText(`任务批次 #${SQLITE_FIXTURE_BATCH_SEQUENCE_NUMBER}`);
    await expect(sqliteSummary.locator(".storage-tree-file-batch")).not.toContainText(
      SQLITE_FIXTURE_BATCH_ID,
    );
    await expect(
      sqliteSummary.locator(`time[datetime="${SQLITE_FIXTURE_LATEST_MODIFIED_AT}"]`),
    ).toHaveCount(1);
    await sqliteSummary.click();
    const sqliteComponents = sqliteGroup.locator(".storage-sqlite-components");
    await expect(sqliteComponents).toContainText("已合并计入上方大小");
    await expect(sqliteComponents.locator("li")).toHaveCount(3);
    await expect(sqliteComponents.locator(".storage-sqlite-component-role")).toHaveText([
      "主文件",
      "WAL",
      "SHM",
    ]);
    await expect(sqliteGroup.locator(".storage-tree-file-detail")).toContainText("创建时间");
    await expect(sqliteGroup.locator(".storage-tree-file-detail")).toContainText("最新修改时间");
    await expect(sqliteGroup.locator(".storage-tree-file-detail")).toContainText(
      `关联任务批次查看任务批次 #${SQLITE_FIXTURE_BATCH_SEQUENCE_NUMBER}`,
    );
    const batchLink = sqliteGroup.getByRole("link", {
      name: `查看任务批次 #${SQLITE_FIXTURE_BATCH_SEQUENCE_NUMBER}`,
    });
    await expect(batchLink).toHaveAttribute(
      "href",
      `/run-batches/${encodeURIComponent(SQLITE_FIXTURE_BATCH_ID)}`,
    );
    const logInventoryResponse = await page.request.get(
      `/api/v1/settings/storage?category=execution-log&query=${SQLITE_FIXTURE_BATCH_ID}&limit=3`,
    );
    expect(logInventoryResponse.status()).toBe(200);
    const logInventory = (await logInventoryResponse.json()) as {
      items: Array<{ runBatchId?: string; runBatchSequenceNumber?: number }>;
    };
    expect(logInventory.items).toHaveLength(3);
    expect(logInventory.items.every((item) => item.runBatchId === SQLITE_FIXTURE_BATCH_ID)).toBe(
      true,
    );
    expect(
      logInventory.items.every(
        (item) => item.runBatchSequenceNumber === SQLITE_FIXTURE_BATCH_SEQUENCE_NUMBER,
      ),
    ).toBe(true);
    await expectUiIntegrity(page);
    await batchLink.click();
    await expect(page).toHaveURL(
      (url) => url.pathname === `/run-batches/${encodeURIComponent(SQLITE_FIXTURE_BATCH_ID)}`,
    );
    await expect(
      page.getByText(`批次 #${SQLITE_FIXTURE_BATCH_SEQUENCE_NUMBER}`, { exact: false }).first(),
    ).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("heading", { name: "存储空间" })).toBeVisible();
    await expect(storageTree).toBeVisible();

    if (liteDataDirectory) {
      const jdkObjectPath = runtimeAssetObjectPath(liteDataDirectory, STORAGE_JDK_ASSET_ID, "zip");
      await verifyRuntimeAssetDeletion({
        page,
        storageTree,
        category: "JDK 包",
        fileName: STORAGE_JDK_FILE_NAME,
        objectPath: jdkObjectPath,
      });
      const dependencyObjectPaths = [
        runtimeAssetObjectPath(liteDataDirectory, STORAGE_DEPENDENCY_ASSET_ID, "tar.gz"),
        runtimeAssetObjectPath(liteDataDirectory, STORAGE_DEPENDENCY_ASSET_ID_SECOND, "tar.gz"),
      ];
      await verifyRuntimeAssetBatchDeletion({
        page,
        storageTree,
        assetIds: [STORAGE_DEPENDENCY_ASSET_ID, STORAGE_DEPENDENCY_ASSET_ID_SECOND],
        fileNames: [STORAGE_DEPENDENCY_FILE_NAME, STORAGE_DEPENDENCY_FILE_NAME_SECOND],
        objectPaths: dependencyObjectPaths,
      });
      const deletionAudit = await page.request.get(
        "/api/v1/audit-events?action=storage.runtime_asset_delete&limit=10",
      );
      expect(deletionAudit.status()).toBe(200);
      expect(await deletionAudit.json()).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({
            action: "storage.runtime_asset_delete",
            resourceId: STORAGE_JDK_ASSET_ID,
          }),
          expect.objectContaining({
            action: "storage.runtime_asset_delete",
            resourceId: STORAGE_DEPENDENCY_ASSET_ID,
          }),
          expect.objectContaining({
            action: "storage.runtime_asset_delete",
            resourceId: STORAGE_DEPENDENCY_ASSET_ID_SECOND,
          }),
        ]),
      });
    }
  }

  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "平台设置", exact: true })
    .click();
  await page.getByRole("link", { name: "数据保留" }).click();
  const logRetention = page.locator(".retention-policy-grid form").filter({ hasText: "日志" });
  await logRetention.getByRole("button", { name: "影响预览" }).click();
  await expect(logRetention).toContainText(/当前将影响 \d+ 条/);
  await logRetention.getByLabel("保留天数").fill("31");
  await logRetention.getByRole("button", { name: "保存" }).click();
  await expect(page.getByText("保留策略已更新，请重新预览后清理。")).toBeVisible();

  await logRetention.getByRole("button", { name: "影响预览" }).click();
  if (diagnosticBody.mode === "lite" && liteDataDirectory) {
    await expect(logRetention).toContainText(/当前将影响 [1-9]\d* 条/);
  }
  await logRetention.getByRole("button", { name: "执行清理" }).click();
  const [cleanupResponse] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/settings/retention/log/execute",
    ),
    acceptSystemDialog(page, /清理/, "确认清理"),
  ]);
  expect(cleanupResponse.status()).toBe(200);
  await expect(page.getByText(/清理已完成：删除 \d+ 条记录/)).toBeVisible();
  if (diagnosticBody.mode === "lite" && liteDataDirectory) {
    expect(await cleanupResponse.json()).toMatchObject({
      category: "log",
      deletedRecords: expect.any(Number),
    });
    for (const suffix of ["", "-wal", "-shm"]) {
      expect(
        existsSync(
          resolve(liteDataDirectory, "attempt-logs", `${SQLITE_FIXTURE_BATCH_ID}.sqlite${suffix}`),
        ),
      ).toBe(false);
    }
  }
  const cleanupAudit = await page.request.get(
    "/api/v1/audit-events?action=retention.execute&limit=10",
  );
  expect(cleanupAudit.status()).toBe(200);
  expect(await cleanupAudit.json()).toMatchObject({
    items: [expect.objectContaining({ action: "retention.execute", resourceId: "log" })],
  });
});

async function verifyQueueDetails(page: Page, dataDirectory: string) {
  insertLiteDeadLetterFixture(dataDirectory);
  await page.getByRole("button", { name: "刷新信息" }).click();
  const queueSummary = page.getByRole("region", { name: "队列快照", exact: true });
  await expect(queueSummary.getByText("死信", { exact: true })).toBeVisible();
  await expect(page.locator(".diagnostic-dead-letters")).toHaveCount(0);
  await queueSummary.getByRole("button", { name: "查看队列详情", exact: true }).click();
  const queueDetails = page.getByRole("dialog", { name: "队列详情", exact: true });
  const deadLetterPanel = queueDetails.locator(".diagnostic-dead-letters");
  await expect(deadLetterPanel).toContainText("对象清理");
  await expect(deadLetterPanel).toContainText("E2E_DEAD_LETTER");
  await expect(deadLetterPanel).toContainText("模拟可恢复死信");
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 960 },
  ]) {
    await page.setViewportSize(viewport);
    await expectUiIntegrity(page);
    await captureDiagnosticUi(page, `queue-dead-letter-details-${viewport.width}`, false);
  }
  await deadLetterPanel.getByRole("button", { name: "重新投递（最多 100 条）" }).click();
  await acceptSystemDialog(page, "重新投递死信任务", "重新投递");
  await expect(page.locator(".toast-card", { hasText: "已重新投递 1 个死信任务" })).toBeVisible();
  await expect(deadLetterPanel).toHaveCount(0);
  await expect(queueDetails.getByText("暂无死信任务", { exact: true })).toBeVisible();
  await queueDetails.getByRole("button", { name: "关闭队列详情", exact: true }).click();
}

function insertLiteDeadLetterFixture(dataDirectory: string): void {
  const database = new DatabaseSync(resolve(dataDirectory, "db", "autoforge.sqlite"));
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    const now = new Date().toISOString();
    database
      .prepare(
        `INSERT INTO queue_jobs
          (message_id, run_id, attempt, schema_version, kind, payload_json, priority,
           deduplication_key, status, available_at, delivery_attempts, maximum_deliveries,
           last_error_code, last_error_summary, created_at, updated_at)
         VALUES (?, ?, 1, 1, 'object-cleanup', ?, 0, ?, 'dead_letter', ?, 8, 8, ?, ?, ?, ?)`,
      )
      .run(
        "e2e-diagnostic-dead-letter",
        "e2e-cleanup-missing",
        JSON.stringify({ cleanupJobId: "e2e-cleanup-missing" }),
        "e2e-dead-letter-fixture",
        now,
        "E2E_DEAD_LETTER",
        "模拟可恢复死信",
        now,
        now,
      );
  } finally {
    database.close();
  }
}

function insertSqliteStorageFixture(dataDirectory: string): void {
  const expiredBatchAt = new Date(Date.now() - SQLITE_FIXTURE_BATCH_AGE_MS).toISOString();
  const mainPath = resolve(dataDirectory, "attempt-logs", `${SQLITE_FIXTURE_BATCH_ID}.sqlite`);
  const files = [
    { path: mainPath, bytes: 11, modifiedAt: "2026-09-01T00:00:00.000Z" },
    { path: `${mainPath}-wal`, bytes: 7, modifiedAt: "2026-09-01T01:00:00.000Z" },
    { path: `${mainPath}-shm`, bytes: 5, modifiedAt: SQLITE_FIXTURE_LATEST_MODIFIED_AT },
  ];
  mkdirSync(dirname(mainPath), { recursive: true });
  for (const file of files) {
    writeFileSync(file.path, Buffer.alloc(file.bytes, 1));
    const timestamp = new Date(file.modifiedAt);
    utimesSync(file.path, timestamp, timestamp);
  }

  const runtimeAssets = [
    {
      id: STORAGE_JDK_ASSET_ID,
      kind: "jdk",
      fileName: STORAGE_JDK_FILE_NAME,
      archiveFormat: "zip",
      bytes: 19,
    },
    {
      id: STORAGE_JDK_KEEPER_ASSET_ID,
      kind: "jdk",
      fileName: STORAGE_JDK_KEEPER_FILE_NAME,
      archiveFormat: "zip",
      bytes: 17,
    },
    {
      id: STORAGE_DEPENDENCY_ASSET_ID,
      kind: "jar-bundle",
      fileName: STORAGE_DEPENDENCY_FILE_NAME,
      archiveFormat: "tar.gz",
      bytes: 23,
    },
    {
      id: STORAGE_DEPENDENCY_ASSET_ID_SECOND,
      kind: "jar-bundle",
      fileName: STORAGE_DEPENDENCY_FILE_NAME_SECOND,
      archiveFormat: "tar.gz",
      bytes: 29,
    },
  ] as const;
  const database = new DatabaseSync(resolve(dataDirectory, "db", "autoforge.sqlite"));
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    database
      .prepare(
        `INSERT INTO run_batches
          (id, sequence_number, suite_id, suite_name, suite_version, status, retry_limit,
           environment_json, secret_bindings_json, total_runs, project_id, created_at, updated_at)
         VALUES (?, ?, 'e2e-storage-suite', '存储空间关联任务', 1, 'succeeded', 0,
                 '[]', '[]', 1, '00000000-0000-7000-8000-000000000001', ?, ?)`,
      )
      .run(
        SQLITE_FIXTURE_BATCH_ID,
        SQLITE_FIXTURE_BATCH_SEQUENCE_NUMBER,
        expiredBatchAt,
        expiredBatchAt,
      );
    const insert = database.prepare(
      `INSERT INTO project_runtime_assets
       (id, project_id, kind, source_type, file_name, object_key, sha256, size_bytes,
        archive_format, created_at)
       VALUES (?, '00000000-0000-7000-8000-000000000001', ?, 'upload', ?, ?, ?, ?, ?, ?)`,
    );
    for (const asset of runtimeAssets) {
      const objectKey = runtimeAssetObjectKey(asset.id, asset.archiveFormat);
      const objectPath = resolve(dataDirectory, "objects", objectKey);
      mkdirSync(dirname(objectPath), { recursive: true });
      writeFileSync(objectPath, Buffer.alloc(asset.bytes, 2));
      insert.run(
        asset.id,
        asset.kind,
        asset.fileName,
        objectKey,
        asset.kind === "jdk" ? "e".repeat(64) : "f".repeat(64),
        asset.bytes,
        asset.archiveFormat,
        "2026-09-01T03:00:00.000Z",
      );
    }
  } finally {
    database.close();
  }
}

async function verifyRuntimeAssetDeletion(input: {
  page: Page;
  storageTree: Locator;
  category: "JDK 包" | "依赖包";
  fileName: string;
  objectPath: string;
}): Promise<void> {
  await input.page.getByRole("combobox", { name: "按文件类型筛选" }).click();
  await input.page.getByRole("option", { name: input.category, exact: true }).click();
  await input.page
    .getByLabel("搜索文件名称或路径")
    .fill(input.category === "JDK 包" ? "e2e-removable-jdk" : input.fileName);
  if (input.category === "JDK 包") {
    await applyStorageFilterWithDelayedPage(input.page);
  } else {
    await input.page.getByRole("button", { name: "应用筛选" }).click();
  }
  const file = input.storageTree
    .locator(".ui-disclosure.storage-tree-file")
    .filter({ hasText: input.fileName });
  await expect(file).toHaveCount(1);
  if (input.category === "JDK 包") {
    await expect(
      input.storageTree.getByText(STORAGE_JDK_KEEPER_FILE_NAME, { exact: true }),
    ).toBeVisible();
  }
  await file
    .locator(
      ":scope > .ant-collapse > .ant-collapse-item > .ant-collapse-header .ui-disclosure-label",
    )
    .click();
  const deleteButton = file.getByRole("button", { name: `删除${input.category}` });
  await deleteButton.click();
  const preservedTreeState = await input.storageTree.evaluate((tree) => ({
    openNodeIds: Array.from(
      tree.querySelectorAll<HTMLElement>('.ui-disclosure[data-tree-node-id][data-open="true"]'),
      (element) => element.dataset.treeNodeId,
    ),
    scrollY: window.scrollY,
  }));
  const confirmation = input.page.getByRole("dialog", { name: `删除${input.category}` });
  await expect(confirmation).toContainText(input.fileName);
  await expect(confirmation).toContainText("无法恢复");
  await confirmation.getByRole("button", { name: "取消" }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(file).toHaveCount(1);
  expect(existsSync(input.objectPath)).toBe(true);

  await deleteButton.click();
  const inventoryGetRequests: string[] = [];
  const observeInventoryReads = (request: Request) => {
    if (request.url().includes("/api/v1/settings/storage?") && request.method() === "GET") {
      inventoryGetRequests.push(request.url());
    }
  };
  input.page.on("request", observeInventoryReads);
  const deleteResponsePromise = input.page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/v1/settings/storage") &&
      response.request().method() === "DELETE",
  );
  await acceptSystemDialog(input.page, `删除${input.category}`, "确认永久删除");
  expect((await deleteResponsePromise).status()).toBe(200);
  await expect(
    input.page.locator(".toast-card", { hasText: new RegExp(`${input.category}已永久删除`, "u") }),
  ).toBeVisible();
  await expect(file).toHaveCount(0);
  for (const nodeId of preservedTreeState.openNodeIds) {
    await expect(
      input.storageTree.locator(`.ui-disclosure[data-tree-node-id="${nodeId}"]`),
    ).toHaveAttribute("data-open", "true");
  }
  const scrollPosition = await input.page.evaluate(() => ({
    current: window.scrollY,
    maximum: Math.max(0, document.documentElement.scrollHeight - window.innerHeight),
  }));
  expect(scrollPosition.current).toBeCloseTo(
    Math.min(preservedTreeState.scrollY, scrollPosition.maximum),
    -1,
  );
  expect(scrollPosition.current).toBeGreaterThan(0);
  await captureUi(
    input.page,
    input.category === "JDK 包"
      ? "storage-after-jdk-deletion-1536"
      : "storage-after-dependency-deletion-1536",
  );
  expect(existsSync(input.objectPath)).toBe(false);
  await input.page.waitForTimeout(100);
  input.page.off("request", observeInventoryReads);
  expect(inventoryGetRequests).toEqual([]);
}

async function captureUi(page: Page, name: string): Promise<void> {
  const screenshotDirectory = process.env.AUTOFORGE_UI_SCREENSHOT_DIR;
  if (!screenshotDirectory) return;
  mkdirSync(screenshotDirectory, { recursive: true });
  await page.screenshot({ path: resolve(screenshotDirectory, `${name}.png`), fullPage: false });
}

async function applyStorageFilterWithDelayedPage(page: Page): Promise<void> {
  let releasePage: () => void = () => undefined;
  let requestedNextPage = false;
  const nextPageGate = new Promise<void>((resolve) => {
    releasePage = resolve;
  });
  const matchesInventory = (url: URL) =>
    url.pathname === "/api/v1/settings/storage" &&
    url.searchParams.get("query") === "e2e-removable-jdk";
  await page.route(matchesInventory, async (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set("limit", "1");
    if (url.searchParams.has("cursor")) {
      requestedNextPage = true;
      await nextPageGate;
    }
    await route.continue({ url: url.toString() });
  });
  try {
    await page.getByRole("button", { name: "应用筛选" }).click();
    await expect.poll(() => requestedNextPage).toBe(true);
    await expect(page.locator(".storage-inventory")).toHaveAttribute("aria-busy", "true");
    await expect(page.getByLabel("选择当前结果中的全部可删除资源")).toBeDisabled();
  } finally {
    releasePage();
    await page.unrouteAll({ behavior: "wait" });
  }
  await expect(page.locator(".storage-inventory")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByLabel("选择当前结果中的全部可删除资源")).toBeEnabled();
}

async function verifyRuntimeAssetBatchDeletion(input: {
  page: Page;
  storageTree: Locator;
  assetIds: readonly string[];
  fileNames: readonly string[];
  objectPaths: readonly string[];
}): Promise<void> {
  await input.page.getByRole("combobox", { name: "按文件类型筛选" }).click();
  await input.page.getByRole("option", { name: "依赖包", exact: true }).click();
  await input.page.getByLabel("搜索文件名称或路径").fill("e2e-removable-dependencies");
  await input.page.getByRole("button", { name: "应用筛选" }).click();
  const files = input.storageTree.locator(".ui-disclosure.storage-tree-file");
  await expect(files).toHaveCount(input.fileNames.length);
  for (const [index, fileName] of input.fileNames.entries()) {
    await input.page.getByLabel(`选择依赖包 ${fileName}`).check();
    await expect(files.nth(index)).not.toHaveAttribute("data-open", "true");
  }

  const floatingAction = input.page.getByRole("region", { name: "批量删除存储资源" });
  await expect(floatingAction).toBeVisible();
  await expect(floatingAction).toContainText(`已选择 ${input.fileNames.length} 项`);
  const priorToastDismiss = input.page.getByRole("button", { name: "关闭通知" });
  if (await priorToastDismiss.isVisible()) await priorToastDismiss.click();
  await expectUiIntegrity(input.page);
  await floatingAction.getByRole("button", { name: "批量删除", exact: true }).click();
  const confirmation = input.page.getByRole("dialog", { name: "批量删除存储资源" });
  await expect(confirmation).toContainText(`${input.fileNames.length} 项`);
  await confirmation.getByRole("button", { name: "取消" }).click();
  await expect(files).toHaveCount(input.fileNames.length);

  await floatingAction.getByRole("button", { name: "批量删除", exact: true }).click();
  const inventoryGetRequests: string[] = [];
  const observeInventoryReads = (request: Request) => {
    if (request.url().includes("/api/v1/settings/storage?") && request.method() === "GET") {
      inventoryGetRequests.push(request.url());
    }
  };
  input.page.on("request", observeInventoryReads);
  const deleteResponsePromise = input.page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/v1/settings/storage") &&
      response.request().method() === "DELETE",
  );
  await acceptSystemDialog(input.page, "批量删除存储资源", `永久删除 ${input.fileNames.length} 项`);
  const deleteResponse = await deleteResponsePromise;
  expect(deleteResponse.status()).toBe(200);
  expect(deleteResponse.request().postDataJSON()).toEqual({ runtimeAssetIds: input.assetIds });
  expect(await deleteResponse.json()).toMatchObject({
    deletedCount: input.fileNames.length,
    failedCount: 0,
  });
  await expect(
    input.page.locator(".toast-card", {
      hasText: `已永久删除 ${input.fileNames.length} 项`,
    }),
  ).toBeVisible();
  await expect(files).toHaveCount(0);
  await expect(floatingAction).toHaveCount(0);
  for (const objectPath of input.objectPaths) expect(existsSync(objectPath)).toBe(false);
  await input.page.waitForTimeout(100);
  input.page.off("request", observeInventoryReads);
  expect(inventoryGetRequests).toEqual([]);
}

function runtimeAssetObjectPath(
  dataDirectory: string,
  assetId: string,
  archiveFormat: "zip" | "tar.gz",
): string {
  return resolve(dataDirectory, "objects", runtimeAssetObjectKey(assetId, archiveFormat));
}

function runtimeAssetObjectKey(assetId: string, archiveFormat: "zip" | "tar.gz"): string {
  return `projects/00000000-0000-7000-8000-000000000001/runtime-assets/${assetId}.${archiveFormat}`;
}

test("platform save bar and file scope badge keep their rounded desktop layout", async ({
  page,
}) => {
  await ensureAdministrator(page);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await page.goto("/settings/platform?section=configuration");
    const bar = page.locator(".settings-form-actions.management-sticky-actions");
    await expect(bar).toBeVisible();
    const corners = await bar.evaluate((element) => {
      const style = getComputedStyle(element);
      return [
        style.borderTopLeftRadius,
        style.borderTopRightRadius,
        style.borderBottomLeftRadius,
        style.borderBottomRightRadius,
      ].map(parseFloat);
    });
    expect(corners.every((radius) => radius >= 10)).toBe(true);
    await bar.getByRole("button", { name: "保存平台配置" }).click({ trial: true });
    await captureUi(page, `rounded-save-bar-${width}`);
    // The fixed header/footer intentionally paint over scrolling fields, so
    // use hit testing for the actions and last field, plus actual screenshots.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page
      .getByRole("spinbutton", { name: "后台工作排空期限（毫秒）", exact: true })
      .click({ trial: true });
    await bar.getByRole("button", { name: "保存平台配置" }).click({ trial: true });
    await expectPageFitsViewport(page);
    await captureUi(page, `rounded-save-bar-bottom-${width}`);
    await page.goto("/objects");
    const scope = page.getByText("范围：当前项目", { exact: true });
    const geometry = await scope.evaluate((element) => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return {
        height: box.height,
        left: parseFloat(style.paddingLeft),
        right: parseFloat(style.paddingRight),
      };
    });
    expect(geometry.height).toBeLessThanOrEqual(32);
    expect(geometry.left).toBeGreaterThanOrEqual(4);
    expect(geometry.right).toBeGreaterThanOrEqual(4);
    await expectUiIntegrity(page);
    await captureUi(page, `file-scope-badge-${width}`);
  }
});

for (const nodeId of [undefined, "00000000-0000-7000-8000-000000000123"]) {
  test(`storage snapshot expiry restarts pagination without mixing files (${nodeId ? "pinned owner" : "single node"})`, async ({
    page,
  }) => {
    await ensureAdministrator(page);
    const requests: URL[] = [];
    let replaced = false;
    await page.route("**/api/v1/settings/storage?**", (route) => {
      const url = new URL(route.request().url());
      requests.push(url);
      const cursor = url.searchParams.get("cursor");
      if (cursor?.startsWith(INVENTORY_OLD_GENERATION)) {
        replaced = true;
        return route.fulfill({ status: 409, json: inventoryExpiredResponse });
      }
      const generation = replaced ? INVENTORY_NEW_GENERATION : INVENTORY_OLD_GENERATION;
      const name = !replaced ? "old-file.txt" : cursor ? "new-last.txt" : "new-first.txt";
      return route.fulfill({
        json: inventoryPageFixture({ generation, name, nodeId, more: !cursor }),
      });
    });
    await page.goto("/settings/platform?section=storage");
    const inventory = page.locator(".storage-inventory");
    await expect(inventory).toHaveAttribute("aria-busy", "false");
    await expect(inventory.getByRole("alert")).toHaveCount(0);
    const tree = page.locator(".storage-inventory-tree");
    await tree
      .locator(".storage-tree-location > .ant-collapse > .ant-collapse-item > .ant-collapse-header")
      .click();
    await expect(tree).toContainText("new-first.txt");
    await expect(tree).toContainText("new-last.txt");
    await expect(tree).not.toContainText("old-file.txt");
    expect(requests).toHaveLength(4);
    expect(requests.map((url) => url.searchParams.get("cursor"))).toEqual([
      null,
      `${INVENTORY_OLD_GENERATION}:0`,
      null,
      `${INVENTORY_NEW_GENERATION}:0`,
    ]);
    for (const url of requests.slice(1)) {
      expect(url.searchParams.get("nodeId")).toBe(nodeId ?? null);
      expect(url.searchParams.has("refresh")).toBe(false);
    }
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      await captureUi(page, `storage-expiry-${nodeId ? "owner" : "single"}-${width}`);
      await tree.scrollIntoViewIfNeeded();
      await captureUi(page, `storage-expiry-tree-${nodeId ? "owner" : "single"}-${width}`);
      await page.evaluate(() => window.scrollTo(0, 0));
    }
  });
}

test("storage snapshot expiry stops automatic retries and permits explicit recovery", async ({
  page,
}) => {
  await ensureAdministrator(page);
  let requests = 0;
  let recovered = false;
  await page.route("**/api/v1/settings/storage?**", (route) => {
    requests += 1;
    if (!recovered && new URL(route.request().url()).searchParams.has("cursor"))
      return route.fulfill({ status: 409, json: inventoryExpiredResponse });
    return route.fulfill({
      json: inventoryPageFixture({
        generation: recovered ? INVENTORY_NEW_GENERATION : INVENTORY_OLD_GENERATION,
        name: "retained-file.txt",
        more: !recovered,
      }),
    });
  });
  await page.goto("/settings/platform?section=storage");
  const inventory = page.locator(".storage-inventory");
  await expect(inventory).toHaveAttribute("aria-busy", "false");
  await expect(inventory.getByRole("alert")).toContainText("存储清单快照已过期");
  await expect(inventory.getByRole("alert")).not.toContainText("节点");
  expect(requests).toBe(6);
  await page.waitForTimeout(1200);
  expect(requests).toBe(6);
  recovered = true;
  await page.getByRole("button", { name: "重新扫描", exact: true }).click();
  await expect(inventory).toHaveAttribute("aria-busy", "false");
  await expect(inventory.getByRole("alert")).toHaveCount(0);
  expect(requests).toBe(7);
});

test("MinIO storage browsing only requests opened levels and loads another page on demand", async ({
  page,
}, testInfo) => {
  test.skip(!process.env.AUTOFORGE_E2E_PLATFORM_CONFIG_DIR, "Requires the Full object store.");
  const objects = await openE2eObjectStore();
  test.skip(objects.storageKind !== "minio", "Requires MinIO.");
  const path = `storage-ui-${randomUUID()}`;
  const nestedPath = `${path}/子目录`;
  const keys = [`${path}/readme.txt`, `${nestedPath}/用例.txt`, `${nestedPath}/深层/leaf.txt`];
  const content = Buffer.from("storage browser fixture");
  const sha256 = createHash("sha256").update(content).digest("hex");
  try {
    for (const objectKey of keys) {
      await objects.putObject({
        objectKey,
        sha256,
        sizeBytes: content.length,
        mediaType: "text/plain",
        content: (async function* () {
          yield content;
        })(),
      });
    }
    await ensureAdministrator(page);
    const requests: Array<{ prefix: string; continuation: boolean }> = [];
    await page.route(
      (url) => url.pathname === "/api/v1/settings/storage/objects",
      async (route) => {
        const url = new URL(route.request().url());
        const prefix = url.searchParams.get("prefix") ?? "";
        requests.push({ prefix, continuation: url.searchParams.has("cursor") });
        if (prefix === `${path}/`) url.searchParams.set("limit", "1");
        await route.continue({ url: url.toString() });
      },
    );
    await page.goto("/objects?section=storage");
    const tree = page.getByRole("tree", { name: "存储文件目录" });
    const branch = (id: string) =>
      tree.locator(`[data-tree-node-id="storage-location:object-store${id}"]`);
    const header = (id: string) =>
      branch(id).locator(":scope > .ant-collapse > .ant-collapse-item > .ant-collapse-header");
    await expect(branch("")).toHaveAttribute("data-open", "false");
    expect(requests).toEqual([]);
    await header("").click();
    await expect(header(`:${path}`)).toBeVisible();
    expect(requests).toEqual([{ prefix: "", continuation: false }]);
    await waitForUiTransitions(page);
    await header(`:${path}`).click();
    const next = branch(`:${path}`).getByRole("button", { name: "加载更多本层条目" });
    await expect(next).toBeVisible();
    expect(requests).toEqual([
      { prefix: "", continuation: false },
      { prefix: `${path}/`, continuation: false },
    ]);
    await next.click();
    await expect(tree.getByText("readme.txt", { exact: true })).toBeVisible();
    await expect(header(`:${nestedPath}`)).toBeVisible();
    await expect(tree.getByText("用例.txt", { exact: true })).toHaveCount(0);
    await waitForUiTransitions(page);
    await header(`:${nestedPath}`).click();
    const file = tree.getByText("用例.txt", { exact: true });
    await expect(file).toBeVisible();
    await expect(tree.getByText("leaf.txt", { exact: true })).toHaveCount(0);
    expect(requests.slice(2)).toEqual([
      { prefix: `${path}/`, continuation: true },
      { prefix: `${nestedPath}/`, continuation: false },
    ]);
    for (const viewport of [
      { width: 1024, height: 768 },
      { width: 1536, height: 960 },
    ]) {
      await page.setViewportSize(viewport);
      await expectUiIntegrity(page);
      await file.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: testInfo.outputPath(`storage-minio-level-${viewport.width}.png`),
      });
      await captureUi(page, `storage-minio-level-${viewport.width}`);
    }
    await header(`:${nestedPath}`).click();
    await expect(file).toHaveCount(0);
    expect(requests).toHaveLength(4);
  } finally {
    for (const key of keys) await objects.delete(key);
  }
});

test("nested storage file rows retain independent columns, disclosure state and bounded long paths", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const longName = `payment-dependencies-${"2026-release-".repeat(12)}.tar.gz`;
  const fixture = inventoryPageFixture({
    generation: INVENTORY_NEW_GENERATION,
    name: longName,
    more: false,
  });
  const deepDirectory = Array.from({ length: 16 }, (_, index) => `level-${index}`).join("/");
  fixture.items = [
    longName,
    "runtime/nested/notes.txt",
    "runtime/platform.sqlite",
    `${deepDirectory}/deep-log.txt`,
  ].map((path) => ({
    ...fixture.items[0]!,
    id: path,
    name: path.split("/").at(-1)!,
    logicalPath: path,
    storagePath: `/data/${path}`,
    sizeBytes: 8_192,
    allocatedBytes: 12_288,
    createdAt: "2026-09-22T01:00:00Z",
    modifiedAt: "2026-09-22T02:00:00Z",
  }));
  fixture.summary.fileCount = fixture.items.length;
  await page.route("**/api/v1/settings/storage?**", (route) => route.fulfill({ json: fixture }));
  await page.goto("/settings/platform?section=storage");
  const tree = page.getByRole("tree", { name: "存储文件目录" });
  const location = tree.locator(".storage-tree-location");
  await expect(location).toHaveAttribute("data-open", "false");
  await expect(tree.locator(".storage-tree-directory, .storage-tree-file")).toHaveCount(0);
  await location
    .locator(":scope > .ant-collapse > .ant-collapse-item > .ant-collapse-header")
    .click();
  const directoryHeader = (path: string) =>
    tree.locator(".ui-disclosure-label").filter({
      has: page.locator("code").and(page.getByText(path, { exact: true })),
    });
  const runtime = directoryHeader("runtime");
  await expect(runtime.locator(".storage-tree-chevron")).toHaveCSS("transform", "none");
  await expect(directoryHeader("runtime/nested")).toHaveCount(0);
  await runtime.click();
  const nested = directoryHeader("runtime/nested");
  await expect(tree.getByText("notes.txt", { exact: true })).toHaveCount(0);
  await expect(nested.locator(".storage-tree-chevron")).toHaveCSS("transform", "none");
  await nested.click();
  await expect(tree.getByText("notes.txt", { exact: true })).toBeVisible();
  const file = tree.locator(".storage-tree-file").filter({ hasText: longName });
  const row = file.locator(".ui-disclosure-label").first();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expect(row.locator(".storage-tree-chevron")).toHaveCSS("transform", "none");
    const geometry = await row.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const headerBounds = element.closest(".ui-disclosure-header")!.getBoundingClientRect();
      return {
        columns: getComputedStyle(element).gridTemplateColumns.split(" ").length,
        height: bounds.height,
        overflow: element.scrollWidth - element.clientWidth,
        headerOverflow: bounds.right - headerBounds.right,
        childrenContained: Array.from(element.children).every((child) => {
          const box = child.getBoundingClientRect();
          return !box.width || (box.left >= bounds.left && box.right <= bounds.right + 1);
        }),
      };
    });
    expect(geometry.columns).toBe(width === 1024 ? 7 : 8);
    expect(geometry.height).toBeLessThanOrEqual(76);
    expect(geometry.overflow).toBeLessThanOrEqual(1);
    expect(geometry.headerOverflow).toBeLessThanOrEqual(1);
    expect(geometry.childrenContained).toBe(true);
    await row.click();
    await expect(file.locator(".storage-tree-file-detail")).toContainText(`/data/${longName}`);
    await expectUiIntegrity(page);
    await row.scrollIntoViewIfNeeded();
    await captureUi(page, `storage-nested-files-${width}`);
    await row.click();
  }
  await nested.click();
  await expect(tree.getByText("notes.txt", { exact: true })).toHaveCount(0);
  for (let depth = 0; depth < 16; depth++) {
    const path = Array.from({ length: depth + 1 }, (_, index) => `level-${index}`).join("/");
    const branch = directoryHeader(path);
    // An ancestor's expanding height can scroll this row after its own box is
    // stable. Finish that transition before clicking the next nested header.
    await waitForUiTransitions(page);
    await expect(branch.locator(".storage-tree-chevron")).toHaveCSS("transform", "none");
    await branch.click();
    await expect(branch.locator(".storage-tree-chevron")).toHaveClass(/\brotate-90\b/);
  }
  await page.setViewportSize({ width: 1024, height: 768 });
  const deepFile = tree.locator(".storage-tree-file").filter({ hasText: "deep-log.txt" });
  const deepOverflow = await deepFile.evaluate(
    (element) => element.scrollWidth - element.clientWidth,
  );
  expect(deepOverflow).toBeLessThanOrEqual(1);
  await deepFile.scrollIntoViewIfNeeded();
  await captureUi(page, "storage-deep-file-1024");
  await page.reload();
  await expect(location).toHaveAttribute("data-open", "false");
  await expect(tree.locator(".storage-tree-directory, .storage-tree-file")).toHaveCount(0);
  await page.getByLabel("搜索文件名称或路径").fill("deep-log");
  await page.getByRole("button", { name: "应用筛选", exact: true }).click();
  await expect(deepFile).toBeVisible();
});

const INVENTORY_OLD_GENERATION = "00000000-0000-7000-8000-000000000101";
const INVENTORY_NEW_GENERATION = "00000000-0000-7000-8000-000000000102";
const inventoryExpiredResponse = {
  error: {
    code: "STORAGE_INVENTORY_SNAPSHOT_EXPIRED",
    message: "存储清单快照已过期，请刷新清单后重试。",
    requestId: "inventory-expiry",
  },
};

function inventoryPageFixture(input: {
  generation: string;
  name: string;
  nodeId?: string | undefined;
  more: boolean;
}): import("@autoforge/contracts").StorageInventoryPage {
  return {
    generation: input.generation,
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    snapshotState: "ready",
    ...(input.more ? { nextCursor: `${input.generation}:0` } : {}),
    items: [
      {
        id: input.name,
        name: input.name,
        category: "other",
        location: "data-directory",
        logicalPath: input.name,
        storagePath: `/data/${input.name}`,
        sizeBytes: 1,
        allocatedBytes: 1,
      },
    ],
    summary: {
      generatedAt: "2026-09-22T00:00:00Z",
      dataDirectory: "/data",
      objectStore: "local",
      objectStoreRoot: "/data/objects",
      fileCount: 2,
      logicalBytes: 2,
      allocatedBytes: 2,
      externalReferenceCount: 0,
      externalReferenceBytes: 0,
      categories: [],
    },
  };
}

test("middleware usage opens lazily with real counters, bounded failure handling and desktop layouts", async ({
  page,
}) => {
  await ensureAdministrator(page);
  await page.goto("/settings/platform?section=diagnostics");
  const report = page.getByRole("region", { name: "系统信息报告", exact: true });
  await expect(report).toHaveAttribute("aria-busy", "false");
  for (const [dependency, label] of [
    ["database", "数据库"],
    ["objectStore", "对象存储"],
    ["queue", "任务队列"],
    ["cache", "缓存"],
  ] as const) {
    const response = await page.request.get(
      `/api/v1/settings/diagnostics/usage?dependency=${dependency}`,
    );
    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toBe("private, no-store");
    const usage = infrastructureUsageSchema.parse(await response.json());
    expect(usage.status).not.toBe("unavailable");
    expect(usage.metrics.length).toBeGreaterThan(0);
    await page.getByRole("button", { name: `查看${label}使用详情`, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `${label}使用详情`, exact: true });
    await expect(dialog.getByText(usage.metrics[0]!.label, { exact: true })).toBeVisible();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
      await expectPageFitsViewport(page);
      await waitForUiTransitions(page);
      await captureDiagnosticUi(page, `middleware-${dependency}-${width}`, false);
    }
    await dialog.getByRole("button", { name: `关闭${label}使用详情`, exact: true }).click();
    await expect(dialog).toHaveCount(0);
  }
  await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
  await page.getByRole("button", { name: "查看缓存使用详情", exact: true }).click();
  const darkDialog = page.getByRole("dialog", { name: "缓存使用详情", exact: true });
  await expect(darkDialog.locator(".ant-descriptions")).toBeVisible();
  await waitForUiTransitions(page);
  await captureDiagnosticUi(page, "middleware-cache-dark-1536", false);
  await darkDialog.getByRole("button", { name: "关闭缓存使用详情", exact: true }).click();
  await expect(darkDialog).toHaveCount(0);
  await page.route("**/api/v1/settings/diagnostics/usage?**", (route) =>
    route.fulfill({
      status: 503,
      json: {
        error: { code: "PLATFORM_BUSY", message: "测试：指标暂不可用", requestId: "usage-e2e" },
      },
    }),
  );
  await page.getByRole("button", { name: "查看缓存使用详情", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "缓存使用详情", exact: true });
  await expect(dialog).toContainText("测试：指标暂不可用");
  await page.unroute("**/api/v1/settings/diagnostics/usage?**");
  await dialog.getByRole("button", { name: /刷新指标/u }).click();
  await expect(dialog).not.toContainText("测试：指标暂不可用");
  await expect(dialog.locator(".ant-descriptions")).toBeVisible();
});

test("global storage cleanup paginates and protects bound and in-flight runtime packages", async ({
  page,
  browser,
}, testInfo) => {
  await ensureAdministrator(page);
  const projectName = uniqueName("runtime-package-cleanup");
  const project = await browserJson<{ id: string }>(page, "/api/v1/projects", {
    method: "POST",
    body: { name: projectName, slug: projectName },
  });
  expect(project.status).toBe(201);
  const projectId = project.body.id;
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${projectId}/versions`,
    {
      method: "POST",
      body: { name: "保留依赖的版本" },
    },
  );
  expect(version.status).toBe(201);
  const endpoint = "/api/v1/settings/storage";
  const origin = new URL(page.url()).origin;
  const anonymous = await browser.newContext();
  try {
    expect(
      (
        await anonymous.request.delete(`${origin}${endpoint}`, {
          headers: { origin },
          data: { cleanupUnused: true },
        })
      ).status(),
    ).toBe(401);
  } finally {
    await anonymous.close();
  }

  const postgresUrl = process.env.AUTOFORGE_E2E_POSTGRES_URL;
  const fixture = await openHistoryFixtureConnection(
    postgresUrl ? { postgresUrl } : { directory: process.env.AUTOFORGE_E2E_DATA_DIR },
  );
  const objects = await openE2eObjectStore();
  const content = Buffer.from("runtime package cleanup fixture");
  const digest = createHash("sha256").update(content).digest("hex");
  const old = "2000-01-01T00:00:00.000Z";
  const cutoff = "2000-01-02T00:00:00.000Z";
  const now = new Date().toISOString();
  const batchId = randomUUID();
  const copyId = randomUUID();
  const createdObjects: string[] = [];
  async function upload(kind: "jdk" | "jar-bundle", createdAt = old, versionCopyId?: string) {
    const id = randomUUID();
    const directory = versionCopyId ? `version-copies/${versionCopyId}/objects` : "runtime-assets";
    const objectKey = `projects/${projectId}/${directory}/${id}.zip`;
    createdObjects.push(objectKey);
    await objects.putObject({
      objectKey,
      sha256: digest,
      sizeBytes: content.length,
      mediaType: "application/zip",
      content: (async function* () {
        yield content;
      })(),
    });
    await fixture.execute(
      `INSERT INTO project_runtime_assets(id,project_id,kind,source_type,file_name,object_key,sha256,size_bytes,archive_format,created_at)
       VALUES (?,?,?,'upload',?,?,?,?,'zip',?)`,
      [
        id,
        projectId,
        kind,
        `${projectName}-${id}.zip`,
        objectKey,
        digest,
        content.length,
        createdAt,
      ],
    );
    return { id, objectKey };
  }
  try {
    const unused = [];
    for (let index = 0; index < 21; index++)
      unused.push(await upload(index % 2 === 0 ? "jdk" : "jar-bundle"));
    const bound = await upload("jdk");
    const paused = await upload("jar-bundle");
    const later = await upload("jar-bundle", now);
    const copyTarget = await browserJson<{ id: string }>(
      page,
      `/api/v1/projects/${projectId}/versions`,
      { method: "POST", body: { name: "等待复制恢复的版本" } },
    );
    expect(copyTarget.status).toBe(201);
    await fixture.execute(
      `INSERT INTO project_version_copies
        (id,source_project_id,source_version_id,source_version_name,target_project_id,target_version_id,
         target_version_name,request_key,requested_by,status,phase,created_at,updated_at)
       VALUES (?,?,?,'来源版本',?,?,'等待复制恢复的版本',?,'e2e','failed','records',?,?)`,
      [copyId, projectId, version.body.id, projectId, copyTarget.body.id, copyId, old, old],
    );
    const copying = await upload("jar-bundle", old, copyId);
    await fixture.execute(
      "INSERT INTO project_version_runtime_assets(project_version_id,project_id,jdk_asset_id,updated_at) VALUES (?,?,?,?)",
      [version.body.id, projectId, bound.id, now],
    );
    await fixture.execute(
      `INSERT INTO run_batches
        (id,project_id,suite_id,suite_name,suite_version,status,retry_limit,environment_json,total_runs,
         adapter_runtime_json,pause_requested_at,created_at,updated_at,sequence_number)
       VALUES (?,?,?,'暂停用例回归',1,'queued',0,'[]',1,?,?,?,?,${fixture.nextBatchSequence})`,
      [
        batchId,
        projectId,
        randomUUID(),
        JSON.stringify({ jarBundle: { id: paused.id } }),
        now,
        now,
        now,
      ],
    );
    const external = await browserJson<{ id: string }>(
      page,
      `/api/v1/projects/${projectId}/runtime-assets/url`,
      {
        method: "POST",
        body: {
          kind: "jar-bundle",
          archiveFormat: "zip",
          fileName: `${projectName}-external.zip`,
          url: "http://runtime.invalid/external.zip",
          sha256: digest,
          sizeBytes: content.length,
        },
      },
    );
    expect(external.status).toBe(201);
    await fixture.execute("UPDATE project_runtime_assets SET created_at=? WHERE id=?", [
      old,
      external.body.id,
    ]);

    const requests: string[] = [];
    await page.route(
      (url) => url.pathname === endpoint,
      async (route) => {
        if (route.request().method() !== "DELETE") return route.continue();
        const input = route.request().postDataJSON() as {
          cleanupUnused: true;
          continuation?: { afterId: string; createdBefore: string };
        };
        expect(input.cleanupUnused).toBe(true);
        requests.push(input.continuation?.afterId ?? "");
        // Use a historical cutoff so the global operation only touches this test's fixtures.
        return route.continue({
          postData: JSON.stringify({
            cleanupUnused: true,
            continuation: input.continuation ?? { afterId: "0", createdBefore: cutoff },
          }),
        });
      },
    );
    const action = page.getByRole("button", { name: "清理未使用运行包", exact: true });
    for (const [width, mode] of [
      [1024, "light"],
      [1536, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page.context().addCookies([{ name: "autoforge-color-mode", value: mode, url: origin }]);
      await page.goto("/objects?section=storage&category=dependency&query=only-this-filter");
      await expect(action).toBeEnabled();
      await expectUiIntegrity(page);
      await page.screenshot({ path: testInfo.outputPath(`runtime-cleanup-entry-${width}.png`) });
      await action.click();
      const dialog = page.getByRole("dialog", { name: "清理未使用运行包", exact: true });
      await expect(dialog).toContainText("全平台");
      await expectUiIntegrity(page);
      await page.screenshot({ path: testInfo.outputPath(`runtime-cleanup-confirm-${width}.png`) });
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
    }
    expect(requests).toEqual([]);
    const firstPage = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === endpoint && response.request().method() === "DELETE",
    );
    await action.click();
    await acceptSystemDialog(page, "清理未使用运行包", "确认清理");
    const response = await firstPage;
    expect(response.status()).toBe(200);
    expect(cleanupUnusedRuntimeAssetsResultSchema.parse(await response.json()).inspectedCount).toBe(
      20,
    );
    const result = page.locator(".toast-card");
    await expect(result).toContainText("已删除 21 个运行包");
    await expect(result).toContainText("保留 2 个使用中的运行包");
    expect(requests).toHaveLength(2);
    for (const { objectKey } of unused) expect(await objects.exists(objectKey)).toBe(false);
    for (const { objectKey } of [bound, paused, later, copying])
      expect(await objects.exists(objectKey)).toBe(true);
    // The copy worker can still need a previous source archive while it reads its snapshot files.
    await fixture.execute("UPDATE project_version_copies SET phase='files' WHERE id=?", [copyId]);
    await fixture.execute("UPDATE project_runtime_assets SET created_at=? WHERE id=?", [
      old,
      later.id,
    ]);
    const duringCopy = await page.request.delete(endpoint, {
      headers: { origin },
      data: { cleanupUnused: true, continuation: { createdBefore: cutoff, afterId: "0" } },
    });
    expect(duringCopy.status()).toBe(200);
    expect(cleanupUnusedRuntimeAssetsResultSchema.parse(await duringCopy.json()).deletedCount).toBe(
      0,
    );
    expect(await objects.exists(later.objectKey)).toBe(true);
    const externalDelete = await page.request.delete(endpoint, {
      headers: { origin },
      data: { runtimeAssetId: external.body.id },
    });
    expect(externalDelete.status()).toBe(200);
  } finally {
    await fixture.execute("DELETE FROM run_batches WHERE id=?", [batchId]);
    await fixture.execute("DELETE FROM project_version_copies WHERE id=?", [copyId]);
    await fixture.execute("DELETE FROM projects WHERE id=?", [projectId]);
    for (const key of createdObjects) await objects.delete(key);
    await fixture.close();
  }
});
