import { fillEnvironmentAddressList } from "./support/environment-addresses";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { unzipSync, zipSync } from "fflate";
import { COTEST_ADAPTER_CAPABILITY } from "@autoforge/domain";
import type { CaseSuiteMarkerMember, ClaimAssignmentsResponse } from "@autoforge/contracts";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer } from "node:http";

import { buildClassFile } from "../../packages/testng-discovery/test/class-fixture";
import {
  addSelectedTestngCasesToTask,
  acceptSystemDialog,
  browserJson,
  ensureAdministrator,
  E2E_ADMIN_USERNAME,
  login,
  selectProjectContext,
  uniqueName,
} from "./support/session";
import { freshRunnerBootstrapToken } from "./support/runner-bootstrap";
import { selectJarForInspection } from "./support/jar-import";
import { configureTaskExecution, createTaskRun } from "./support/task-execution";
import { readExportedWorkbook } from "./support/export-workbook";
import { expectUiIntegrity } from "./support/ui-guard";
import { insertCaseExecutionHistoryFixture } from "./support/case-execution-history-fixture";
import { openHistoryFixtureConnection } from "./support/history-fixture-connection";

const lifecycleRunnerCapabilities = [
  "runtime:project-assets-v1",
  "executor:testng-v1",
  "java:21.0.8",
  "testng:7.11.0",
  COTEST_ADAPTER_CAPABILITY,
];

test("task member changes preserve remarks and marker workbooks round-trip through the task UI", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  await ensureAdministrator(page);
  const suffix = uniqueName("suite-markers");
  const project = await createProject(page, suffix);
  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  const className = `example.Marker${Date.now()}Test`;
  await importJar(page, project, `${suffix}.jar`, className, ["verify"]);
  await findVersionCase(page, project.id, project.versionId, project.stageId, className);
  const result = await browserJson<{ id: string }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: {
      projectId: project.id,
      projectVersionId: project.versionId,
      name: "钱包任务 · 成员标识与变更记录",
    },
  });
  expect(result.status).toBe(201);
  const suite = result.body;
  const base = `/api/v1/case-suites/${suite.id}`;
  const markerReads: string[] = [];
  let memberWrites = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === `${base}/markers`) {
      markerReads.push(url.search);
    }
    if (request.method() === "POST" && url.pathname === `${base}/cases`) memberWrites++;
  });
  await page.goto(`/cases?targetSuiteId=${suite.id}`);
  await page.getByRole("button", { name: "导入用例", exact: true }).click();
  const importer = page.getByRole("dialog", { name: "导入用例", exact: true });
  await importer.getByLabel("粘贴用例路径").fill(className);
  await importer.getByRole("button", { name: "解析并预览" }).click();
  await importer.getByRole("button", { name: "勾选匹配用例" }).click();
  const checkbox = page.getByLabel(`选择 ${className.split(".").at(-1)!}`, { exact: true });
  await expect(checkbox).toBeChecked();
  const add = page.getByRole("button", { name: "加入任务", exact: true });
  await expect(add).toBeEnabled();
  await add.click();
  const addition = page.getByRole("dialog", { name: "将普通用例加入任务", exact: true });
  await expect(addition).toContainText("钱包任务 · 成员标识与变更记录");
  await expect(addition).toContainText("1 个普通用例");
  const reason = addition.getByRole("textbox", { name: "加入任务原因（必填）", exact: true });
  const confirm = addition.getByRole("button", { name: "确认加入", exact: true });
  await expect(confirm).toBeDisabled();
  await reason.fill("  ");
  await expect(confirm).toBeDisabled();
  await addition.getByRole("button", { name: "取消", exact: true }).click();
  await expect(addition).toBeHidden();
  await expect(checkbox).toBeChecked();
  expect(memberWrites).toBe(0);
  await add.click();
  await reason.fill("补充钱包支付回归");
  const directory = process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? testInfo.outputPath("screenshots");
  await mkdir(directory, { recursive: true });
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await page.screenshot({
      path: resolve(directory, `testng-add-reason-${width}.png`),
      animations: "disabled",
    });
  }
  await confirm.click();
  await expect(page.locator(".toast-viewport")).toContainText("已将 1 个用例加入任务");
  expect(memberWrites).toBe(1);
  await page.goto(`/case-suites/${suite.id}`);
  const history = page.locator("#suite-member-history");
  await expect(history).toContainText("补充钱包支付回归");
  await expect(history).toContainText(E2E_ADMIN_USERNAME);
  await history.getByRole("button", { name: "查看用例" }).click();
  const audited = page.getByRole("dialog", { name: /新增的普通用例/u });
  await expect(audited).toContainText(className);
  await audited.getByRole("button", { name: "关闭", exact: true }).last().click();

  const opener = page
    .getByRole("navigation", { name: "任务分区" })
    .getByRole("button", { name: "用例标识", exact: true });
  const markers = page.getByRole("dialog", { name: "任务用例标识", exact: true });
  await expect(markers).toHaveCount(0);
  await expect(page.getByRole("button", { name: "编辑标识", exact: true })).toHaveCount(0);
  expect(markerReads).toHaveLength(0);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await opener.scrollIntoViewIfNeeded();
    await expectUiIntegrity(page);
    await page.screenshot({
      path: resolve(directory, `task-marker-entry-${width}.png`),
      animations: "disabled",
    });
  }
  await opener.focus();
  await opener.press("Enter");
  await expect(markers).toContainText(className);
  expect(markerReads).toHaveLength(1);
  await markers.getByRole("button", { name: "编辑标识", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑用例标识" });
  await editor.getByLabel("标识2", { exact: true }).fill("Wallet · 支付");
  await editor.getByLabel("标识5", { exact: true }).fill("回归重点");
  await editor.getByRole("button", { name: "保存标识", exact: true }).click();
  await expect(editor).toContainText("请填写标识变更原因");
  await editor.getByLabel("标识变更原因", { exact: true }).fill("标注钱包支付回归范围");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
    await expectUiIntegrity(page);
    await page.screenshot({
      path: resolve(directory, `task-marker-dialog-${width}.png`),
      animations: "disabled",
    });
  }
  await editor.getByRole("button", { name: "保存标识", exact: true }).click();
  await expect(editor).toBeHidden();
  await expect(markers).toContainText("用例标识已保存");
  await expect(markers).toContainText("回归重点");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await expect(
      markers.getByRole("button", { name: "关闭", exact: true }).last(),
    ).toBeInViewport();
    await page.screenshot({
      path: resolve(directory, `task-marker-list-${width}.png`),
      animations: "disabled",
    });
  }
  await page.keyboard.press("Escape");
  await expect(markers).toBeHidden();
  const markerChange = history.getByRole("row").filter({ hasText: "标注钱包支付回归范围" });
  await expect(markerChange).toContainText("修改标识");
  await expect(markerChange).toContainText(E2E_ADMIN_USERNAME);
  await expect(opener).toBeFocused();
  const readsBeforeReload = markerReads.length;
  await page.reload();
  await expect(opener).toBeVisible();
  await expect(markers).toHaveCount(0);
  expect(markerReads).toHaveLength(readsBeforeReload);
  await opener.click();
  await expect(markers).toContainText("Wallet · 支付");

  const downloadPromise = page.waitForEvent("download");
  await markers.getByRole("link", { name: "导出标识", exact: true }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/任务用例标识\.xlsx$/u);
  const workbook = await readExportedWorkbook(await readFile(await download.path()));
  const importDialog = page.getByRole("dialog", { name: "导入用例标识", exact: true });
  async function confirmMarkerImport(reason: string) {
    await importDialog.getByLabel("标识变更原因", { exact: true }).fill(reason);
    await importDialog.getByRole("button", { name: "确认导入", exact: true }).click();
  }
  const sheet = workbook.getWorksheet("任务用例标识")!;
  expect(sheet.columnCount).toBe(6);
  expect(sheet.getCell("A1").text).toBe("用例");
  expect(sheet.getCell("F1").text).toBe("标识5");
  expect(sheet.getCell("A2").text).toBe(className);
  expect(sheet.getCell("C2").text).toBe("Wallet · 支付");
  sheet.getCell("A2").value = `${className}Missing`;
  await markers.locator('input[type="file"]').setInputFiles({
    name: "标识用例不匹配.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from(await workbook.xlsx.writeBuffer()),
  });
  await importDialog.getByRole("button", { name: "确认导入", exact: true }).click();
  await expect(importDialog).toContainText("请填写标识变更原因");
  await confirmMarkerImport("验证错误用例不会修改标识");
  await expect(importDialog).toContainText("第 2 行的用例不在当前任务中");
  await importDialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(markers).toContainText("Wallet · 支付");
  sheet.getCell("A2").value = className;
  sheet.getCell("B2").value = "00017";
  sheet.getCell("C2").value = "";
  await markers.locator('input[type="file"]').setInputFiles({
    name: "钱包标识.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from(await workbook.xlsx.writeBuffer()),
  });
  await confirmMarkerImport("更新钱包标识编号");
  await expect(markers).toContainText("已导入 1 条用例标识。");
  await expect(markers).toContainText("00017");
  await expect(markers.getByText("Wallet · 支付", { exact: true })).toHaveCount(0);
  await markers.getByRole("button", { name: "关闭", exact: true }).last().click();
  await expect(markers).toBeHidden();

  const runner = await registerRunner(page, suffix);
  await configureTaskExecution(page, suite.id, runner.id);
  const batch = await createTaskRun(page, suite.id);
  const claim = await claimDeletionAttempt(page, runner);
  await uploadDeletionLog(page, runner, claim, "member markers export browser fixture");
  await completeDeletionAttempt(page, runner, claim, "failed");
  await expect
    .poll(async () => {
      const progress = await browserJson<{ active: boolean }>(
        page,
        `/api/v1/run-batches/${batch.id}/progress`,
      );
      return progress.body.active;
    })
    .toBe(false);

  const ddtCaseId = "钱包-支付-00008";
  const postgresUrl = process.env.AUTOFORGE_E2E_POSTGRES_URL;
  const db = await openHistoryFixtureConnection(
    postgresUrl ? { postgresUrl } : { directory: process.env.AUTOFORGE_E2E_DATA_DIR },
  );
  try {
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO ddt_cases(id,project_id,project_version_id,test_stage_id,case_id,case_id_normalized,sr_num,sr_num_normalized,case_kind,data_json,created_at,updated_at)
       VALUES (?,?,?,?,?,?,'Wallet','wallet','standard',?,?,?)`,
      [
        uniqueName("marker-ddt"),
        project.id,
        project.versionId,
        project.stageId,
        ddtCaseId,
        ddtCaseId,
        JSON.stringify({ CaseID: ddtCaseId, srNum: "Wallet" }),
        now,
        now,
      ],
    );
  } finally {
    await db.close();
  }
  const joined = await browserJson(page, `${base}/ddt-cases`, {
    method: "POST",
    body: { testStageId: project.stageId, caseIds: [ddtCaseId], remark: "准备任务验证数据" },
  });
  expect(joined.status).toBe(200);
  await page.reload();
  await opener.click();
  await expect(markers).toContainText("00017");
  const mixedDownloadPromise = page.waitForEvent("download");
  await markers.getByRole("link", { name: "导出标识", exact: true }).click();
  const mixed = await readExportedWorkbook(
    await readFile(await (await mixedDownloadPromise).path()),
  );
  const mixedSheet = mixed.getWorksheet("任务用例标识")!;
  expect(mixedSheet.columnCount).toBe(6);
  expect(mixedSheet.getCell("A2").text).toBe(className);
  expect(mixedSheet.getCell("A3").text).toBe(ddtCaseId);
  mixedSheet.getCell("B2").value = "普通-回归";
  mixedSheet.getCell("D3").value = "DDT-支付";
  await markers.locator('input[type="file"]').setInputFiles({
    name: "混合任务标识.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from(await mixed.xlsx.writeBuffer()),
  });
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await page.screenshot({
      path: resolve(directory, `task-marker-import-${width}.png`),
      animations: "disabled",
    });
  }
  await confirmMarkerImport("批量更新普通和 DDT 支付标识");
  await expect(markers).toContainText("已导入 2 条用例标识。");
  await expect(markers).toContainText("普通-回归");
  const ddtMarkers = await browserJson(page, `${base}/markers?kind=ddt`);
  expect(ddtMarkers.body).toMatchObject({
    items: [{ caseLabel: ddtCaseId, markers: ["", "", "DDT-支付", "", ""] }],
  });
  await markers.getByRole("button", { name: "关闭", exact: true }).last().click();
  await expect(
    history.getByRole("row").filter({ hasText: "批量更新普通和 DDT 支付标识" }),
  ).toHaveCount(2);

  for (const template of ["failure-analysis", "results"]) {
    const query = new URLSearchParams({ scope: "final", template, outcomes: "failed" });
    const report = await page.request.get(`/api/v1/run-batches/${batch.id}/export?${query}`);
    expect(report.status()).toBe(200);
    const sheet = (await readExportedWorkbook(await report.body())).worksheets[0]!;
    const exportedMarkers: Record<string, string> = {};
    sheet.getRow(1).eachCell((cell, index) => {
      if (cell.text.startsWith("标识")) exportedMarkers[cell.text] = sheet.getCell(2, index).text;
    });
    expect(exportedMarkers).toEqual({ 标识1: "普通-回归", 标识5: "回归重点" });
  }

  const copyName = "钱包任务 · 成员标识副本";
  await page.getByRole("button", { name: "复制任务", exact: true }).click();
  const copyDialog = page.getByRole("dialog", { name: "复制用例任务", exact: true });
  await copyDialog.getByLabel("复制为新任务").fill(copyName);
  await expect(copyDialog.getByLabel("仅复制配置，不复制用例", { exact: true })).not.toBeChecked();
  await copyDialog.getByRole("button", { name: "复制任务", exact: true }).click();
  await expect(page.getByRole("heading", { name: copyName, exact: true })).toBeVisible();
  const copiedSuiteId = new URL(page.url()).pathname.split("/").at(-1)!;
  const copiedBase = `/api/v1/case-suites/${copiedSuiteId}`;
  for (const kind of ["standard", "ddt"] as const) {
    const original = await browserJson<{ items: CaseSuiteMarkerMember[] }>(
      page,
      `${base}/markers?kind=${kind}`,
    );
    const copied = await browserJson<{ items: CaseSuiteMarkerMember[] }>(
      page,
      `${copiedBase}/markers?kind=${kind}`,
    );
    expect(copied.status).toBe(200);
    expect(copied.body.items).toHaveLength(1);
    expect(copied.body.items[0]).toMatchObject({
      caseLabel: original.body.items[0]!.caseLabel,
      markers: original.body.items[0]!.markers,
    });
    expect(copied.body.items[0]!.memberId).not.toBe(original.body.items[0]!.memberId);
  }
  await expect(history).toContainText("暂无用例变更记录");
  await opener.click();
  await expect(markers).toContainText("普通-回归");
  await expect(markers).toContainText("回归重点");
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await page.screenshot({
      path: resolve(directory, `copied-task-markers-${width}.png`),
      animations: "disabled",
    });
  }
  const copiedDownload = page.waitForEvent("download");
  await markers.getByRole("link", { name: "导出标识", exact: true }).click();
  const copiedWorkbook = await readExportedWorkbook(
    await readFile(await (await copiedDownload).path()),
  );
  const copiedSheet = copiedWorkbook.getWorksheet("任务用例标识")!;
  expect(copiedSheet.getCell("B2").text).toBe("普通-回归");
  expect(copiedSheet.getCell("F2").text).toBe("回归重点");
  expect(copiedSheet.getCell("D3").text).toBe("DDT-支付");
  await markers.getByRole("button", { name: "编辑标识", exact: true }).click();
  await editor.getByLabel("标识1", { exact: true }).fill("副本独立标识");
  await editor.getByLabel("标识变更原因", { exact: true }).fill("验证副本独立维护");
  await editor.getByRole("button", { name: "保存标识", exact: true }).click();
  await expect(markers).toContainText("副本独立标识");
  expect((await browserJson(page, `${base}/markers?kind=standard`)).body).toMatchObject({
    items: [{ markers: ["普通-回归", "", "", "", "回归重点"] }],
  });

  const configurationCopy = await browserJson<{ id: string; caseCount: number }>(
    page,
    `${base}/copy`,
    { method: "POST", body: { name: "钱包任务 · 仅配置副本", includeCases: false } },
  );
  expect(configurationCopy.status).toBe(201);
  expect(configurationCopy.body.caseCount).toBe(0);
  for (const kind of ["standard", "ddt"]) {
    const emptyMarkers = await browserJson<{ items: CaseSuiteMarkerMember[] }>(
      page,
      `/api/v1/case-suites/${configurationCopy.body.id}/markers?kind=${kind}`,
    );
    expect(emptyMarkers.status).toBe(200);
    expect(emptyMarkers.body.items).toEqual([]);
  }

  await page.goto(`/cases?targetSuiteId=${suite.id}`);
  await checkbox.check();
  await page.getByRole("button", { name: "从任务中排除", exact: true }).click();
  const removal = page.getByRole("dialog", { name: "从任务中排除用例", exact: true });
  await expect(removal.getByRole("button", { name: "确认排除", exact: true })).toBeDisabled();
  await removal.getByRole("textbox", { name: "移除原因（必填）" }).fill("换用新版支付用例");
  await removal.getByRole("button", { name: "确认排除", exact: true }).click();
  await expect(removal).toBeHidden();
  await expect(page.locator(".toast-viewport")).toContainText("已从任务排除");
  await page.goto(`/case-suites/${suite.id}`);
  await expect(history).toContainText("换用新版支付用例");
  await expect(history).toContainText("补充钱包支付回归");
  await opener.click();
  await expect(markers).toContainText("没有匹配的任务用例");
  await markers.getByRole("button", { name: "关闭", exact: true }).last().click();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 1024 });
    await history.scrollIntoViewIfNeeded();
    await expectUiIntegrity(page);
    await page.screenshot({
      path: resolve(directory, `task-member-history-${width}.png`),
      animations: "disabled",
    });
  }
});

test("a fixed public task link can move to a new version without changing its address", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  await ensureAdministrator(page);
  const project = await createProject(page, uniqueName("fixed-task-link"));
  const versionName = "回归验证新版本";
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
    {
      method: "POST",
      body: { name: "新版本验证阶段" },
    },
  );
  expect(stage.status).toBe(201);
  const next = { ...project, versionId: version.body.id, stageId: stage.body.id };
  const runner = await registerRunner(page, uniqueName("fixed-link-runner"));
  async function prepareSuite(
    context: typeof project,
    name: string,
    className: string,
    ip: string,
  ) {
    await selectProjectContext(page, context.id, context.versionId, context.stageId);
    await importJar(page, context, `fixed-link-${context.versionId}.jar`, className, ["verify"]);
    const definition = await findVersionCase(
      page,
      context.id,
      context.versionId,
      context.stageId,
      className,
    );
    const suite = await createVersionSuite(
      page,
      context.id,
      context.versionId,
      name,
      definition.id,
    );
    await configureTaskExecution(page, suite.id, runner.id, {
      concurrency: 1,
      retryLimit: 0,
      adapter: { enabled: true, suiteName: name, testName: "回归验证", environmentAddresses: [ip] },
    });
    return suite;
  }
  const originalName = "原版本回归任务";
  const nextName = "新版本回归任务";
  const original = await prepareSuite(
    project,
    originalName,
    "example.OriginalLinkTest",
    "192.0.2.21",
  );
  const originalAccess = `/api/v1/case-suites/${original.id}/execution-link`;
  const classic = await browserJson<{ url: string }>(page, originalAccess, { method: "POST" });
  expect(classic.status).toBe(200);
  await page.goto(`/case-suites/${original.id}`);
  const access = page.getByRole("region", { name: "任务公开执行链接" });
  await access.getByRole("textbox", { name: "自定义后缀" }).fill("Regression-Check");
  await access.getByRole("button", { name: "生成固定链接" }).click();
  const fixedAddress = access.getByRole("textbox", { name: "固定执行链接", exact: true });
  await expect(fixedAddress).toHaveValue(new RegExp(`/RunTask/${project.id}/regression-check$`));
  const stableUrl = await fixedAddress.inputValue();
  const publisherId = new URL(classic.body.url).searchParams.get("PublisherId")!;
  const oldQuery = new URLSearchParams({
    PublisherId: publisherId,
    Suffix: "regression-check",
    LinkRevision: "1",
  });
  const oldPublicApi = `/api/v1/public/case-suites/${original.id}`;
  const changed = await browserJson(page, `${oldPublicApi}/environment?${oldQuery}`, {
    method: "PUT",
    body: { revision: 0, addresses: ["192.0.2.29"] },
  });
  expect(changed.status).toBe(200);

  const account = { username: uniqueName("fixed-link-visitor"), password: "FixedLink!Visitor123" };
  expect(
    (
      await browserJson(page, "/api/v1/users", {
        method: "POST",
        body: { ...account, displayName: "固定链接协作者", forcePasswordChange: false },
      })
    ).status,
  ).toBe(201);
  const visitorContext = await browser.newContext();
  try {
    const visitor = await visitorContext.newPage();
    await visitor.goto(stableUrl);
    await expect(visitor.getByRole("heading", { name: originalName, exact: true })).toBeVisible();
    await expect(visitor.getByText("192.0.2.29", { exact: true })).toBeVisible();
    await visitor.getByRole("button", { name: "登录后执行任务", exact: true }).click();
    const loginDialog = visitor.getByRole("dialog", { name: "登录控制台" });
    await loginDialog.getByLabel("用户名", { exact: true }).fill(account.username);
    await loginDialog.getByLabel("密码", { exact: true }).fill(account.password);
    await loginDialog.getByRole("button", { name: "登录", exact: true }).click();
    await expect(visitor).toHaveURL(stableUrl);
    await expect(visitor.getByRole("button", { name: "执行任务", exact: true })).toBeEnabled();

    const target = await prepareSuite(next, nextName, "example.NextLinkTest", "192.0.2.31");
    await page.goto("/case-suites");
    await page
      .getByRole("article", { name: `任务 ${nextName}`, exact: true })
      .getByRole("button", { name: "执行接入" })
      .click();
    const dialog = page.getByRole("dialog", { name: "任务执行接入" });
    await dialog.getByRole("textbox", { name: "自定义后缀" }).fill("regression-check");
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      await captureUi(page, `fixed-task-link-settings-${width}`);
    }
    await dialog.getByRole("button", { name: "生成固定链接" }).click();
    const confirmation = page.getByRole("dialog", { name: "切换固定链接目标" });
    await expect(confirmation).toContainText(originalName);
    await confirmation.getByRole("button", { name: "取消", exact: true }).click();
    await expect(visitor.getByRole("heading", { name: originalName, exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "生成固定链接" }).click();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      await captureUi(page, `fixed-task-link-move-${width}`);
    }
    const targetAccess = `**/api/v1/case-suites/${target.id}/execution-link`;
    await page.route(
      targetAccess,
      (route) =>
        route.fulfill({
          status: 409,
          json: {
            error: {
              code: "PUBLIC_SUITE_ALIAS_REVISION_CONFLICT",
              message: "链接绑定已变化，请重新确认。",
              requestId: "fixed-link-conflict",
            },
          },
        }),
      { times: 1 },
    );
    await confirmation.getByRole("button", { name: "确认切换" }).click();
    const conflict = page.getByRole("dialog", { name: "固定执行链接已被其他人修改" });
    await expect(conflict).toBeVisible();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      await captureUi(page, `fixed-task-link-conflict-${width}`);
    }
    await conflict.getByRole("button", { name: "暂不重新加载" }).click();
    await expect(visitor.getByRole("heading", { name: originalName, exact: true })).toBeVisible();
    await expect(dialog.getByRole("textbox", { name: "自定义后缀" })).toHaveValue(
      "regression-check",
    );
    await dialog.getByRole("button", { name: "生成固定链接" }).click();
    await expect(confirmation).toContainText(originalName);
    await confirmation.getByRole("button", { name: "确认切换" }).click();
    await expect(dialog.getByRole("textbox", { name: "固定执行链接", exact: true })).toHaveValue(
      stableUrl,
    );
    const oldLink = await browserJson(page, originalAccess);
    expect(oldLink.body).toEqual({ url: classic.body.url, customLink: null });

    const stale = await browserJson<{ error?: { code: string } }>(
      visitor,
      `${oldPublicApi}/executions?${oldQuery}`,
      {
        method: "POST",
        body: { requestKey: crypto.randomUUID() },
      },
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe("PUBLIC_SUITE_ALIAS_REVISION_CONFLICT");
    await expect(visitor.getByRole("button", { name: "执行任务", exact: true })).toBeDisabled({
      timeout: 15000,
    });
    await visitor.getByRole("button", { name: "刷新链接" }).click();
    await expect(visitor).toHaveURL(stableUrl);
    await expect(visitor.getByRole("heading", { name: nextName, exact: true })).toBeVisible();
    await expect(visitor.getByText(`· ${versionName}`)).toBeVisible();
    await expect(visitor.getByText("192.0.2.31", { exact: true })).toBeVisible();
    await expect(visitor.getByText("192.0.2.29", { exact: true })).toHaveCount(0);
    await refreshRunnerHeartbeat(page, runner);
    const started = visitor.waitForResponse(
      (response) =>
        response.url().includes(`/public/case-suites/${target.id}/executions?`) &&
        response.request().method() === "POST",
    );
    await visitor.getByRole("button", { name: "执行任务", exact: true }).click();
    expect((await started).status()).toBe(201);
    await expect(
      visitor.getByRole("link", { name: "新标签页查看执行进展", exact: true }),
    ).toHaveAttribute("target", "_blank");
    for (const width of [1024, 1536]) {
      await visitor.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(visitor);
      await captureUi(visitor, `fixed-task-link-public-${width}`);
    }
    await visitor.goto(classic.body.url);
    await expect(visitor.getByRole("heading", { name: originalName, exact: true })).toBeVisible();
    await expect(visitor.getByText("192.0.2.21", { exact: true })).toBeVisible();
  } finally {
    await visitorContext.close();
  }
});

test("public task links execute with login only, share live status, record actors and provide embedded Jenkins plugins", async ({
  page,
  browser,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("public-task");
  const project = await createProject(page, suffix);
  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  const className = `example.PublicTask${Date.now()}Test`;
  await importJar(page, project, `${suffix}.jar`, className, ["verify"]);
  const definition = await findVersionCase(
    page,
    project.id,
    project.versionId,
    project.stageId,
    className,
  );
  const name = `Wallet 支付与账户回归 · ${"多环境长任务名称验证".repeat(5)}`;
  const suite = await createVersionSuite(page, project.id, project.versionId, name, definition.id);
  const runner = await registerRunner(page, suffix);
  const originalAddresses = ["10.0.0.11", "10.0.0.12", "2001:db8:85a3:8d3:1319:8a2e:370:7348"];
  const overrideAddresses = ["10.20.0.21", "2001:db8::21"];
  const dependencyJar = zipSync({
    "example/Dependency.class": buildClassFile({ className: "example.Dependency", methods: [] }),
  });
  const dependency = await page.request.post(
    `/api/v1/projects/${project.id}/runtime-assets/upload?kind=jar-bundle&archiveFormat=zip`,
    {
      headers: {
        origin: new URL(page.url()).origin,
        "content-type": "application/octet-stream",
        "x-autoforge-file-name": "public-task-runtime.zip",
      },
      data: Buffer.from(zipSync({ "dependency.jar": dependencyJar })),
    },
  );
  expect(dependency.status(), await dependency.text()).toBe(201);
  const dependencyId = ((await dependency.json()) as { id: string }).id;
  expect(
    (
      await browserJson(
        page,
        `/api/v1/projects/${project.id}/versions/${project.versionId}/adapter-configuration`,
        { method: "PUT", body: { jarBundleAssetId: dependencyId, expectedRevision: 0 } },
      )
    ).status,
  ).toBe(200);
  await configureTaskExecution(page, suite.id, runner.id, {
    concurrency: 1,
    retryLimit: 0,
    adapter: {
      enabled: true,
      suiteName: "Public task suite",
      testName: "Public task test",
      environmentAddresses: originalAddresses,
    },
  });
  const username = `visitor-${Date.now()}`;
  const password = "PublicTask!Visitor123";
  expect(
    (
      await browserJson(page, "/api/v1/users", {
        method: "POST",
        body: { username, displayName: "公开执行验证用户", password, forcePasswordChange: false },
      })
    ).status,
  ).toBe(201);
  await page.goto(`/case-suites/${suite.id}`);
  const access = page.getByRole("region", { name: "任务公开执行链接" });
  await access.getByRole("button", { name: "生成本人的公开执行链接" }).click();
  const address = access.getByRole("textbox", { name: "公开执行链接" });
  await expect(address).toHaveValue(/\/RunTask\?SuiteId=/);
  const url = await address.inputValue();
  const parsed = new URL(url);
  const publisherId = parsed.searchParams.get("PublisherId")!;
  expect(parsed.searchParams.get("SuiteId")).toBe(suite.id);
  const unlockedSuite = await browserJson<{ revision: number }>(
    page,
    `/api/v1/case-suites/${suite.id}?view=summary`,
  );
  const lockedSuite = await browserJson<{ revision: number; lockedBy: string }>(
    page,
    `/api/v1/case-suites/${suite.id}/lock`,
    {
      method: "PUT",
      body: { expectedRevision: unlockedSuite.body.revision, locked: true },
    },
  );
  expect(lockedSuite.status).toBe(200);
  expect(lockedSuite.body.lockedBy).toBe(publisherId);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await access.scrollIntoViewIfNeeded();
    await captureUi(page, `task-execution-access-${width}`);
    await expectUiIntegrity(page);
  }
  await page.goto("/case-suites");
  const card = page.getByRole("article", { name: `任务 ${name}`, exact: true });
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await card.scrollIntoViewIfNeeded();
    await captureUi(page, `task-list-public-execution-${width}`);
    await expectUiIntegrity(page);
  }
  await card.getByRole("button", { name: "执行接入" }).click();
  await expect(page.getByRole("dialog", { name: "任务执行接入" })).toBeVisible();
  await page.getByRole("tab", { name: "Jenkins 对接", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("Jenkins 对接指导与插件下载")).toBeVisible();
  await page.getByRole("dialog").getByText("Jenkins 对接指导与插件下载", { exact: true }).click();
  await expect(
    page.getByRole("dialog").getByText("创建服务账号和 Jenkins 凭据", { exact: true }),
  ).toBeVisible();
  const jenkinsAddressExample = page.getByRole("dialog").getByText(/environmentAddresses:/u);
  await expect(jenkinsAddressExample).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await jenkinsAddressExample.scrollIntoViewIfNeeded();
    await expect
      .poll(() =>
        page.getByRole("dialog").evaluate((element) => element.scrollWidth - element.clientWidth),
      )
      .toBeLessThanOrEqual(0);
    await captureUi(page, `task-list-execution-access-${width}`);
    await expectUiIntegrity(page);
  }
  await page.getByRole("dialog").getByRole("button", { name: "关闭任务执行接入" }).click();

  const context = await browser.newContext();
  // LAN HTTP deployments expose getRandomValues but not the secure-context randomUUID API.
  await context.addInitScript(() => {
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      value: undefined,
      configurable: true,
    });
  });
  const observerContext = await browser.newContext();
  const visitor = await context.newPage();
  const observer = await observerContext.newPage();
  const startPath = `/api/v1/public/case-suites/${suite.id}/executions?PublisherId=${publisherId}`;
  try {
    await visitor.goto(url);
    await expect(visitor.getByRole("heading", { name, exact: true })).toBeVisible();
    expect(
      (
        await browserJson(visitor, startPath, {
          method: "POST",
          body: { requestKey: crypto.randomUUID(), environmentAddresses: overrideAddresses },
        })
      ).status,
    ).toBe(401);
    await visitor.getByRole("button", { name: "登录后执行任务", exact: true }).click();
    const loginDialog = visitor.getByRole("dialog", { name: "登录控制台" });
    await loginDialog.getByLabel("用户名", { exact: true }).fill(username);
    await loginDialog.getByLabel("密码", { exact: true }).fill(password);
    await loginDialog.getByRole("button", { name: "登录", exact: true }).click();
    await expect(loginDialog).toHaveCount(0);
    await expect(visitor).toHaveURL(url);
    const execute = visitor.getByRole("button", { name: "执行任务", exact: true });
    await expect(execute).toBeEnabled();
    const concurrencyField = visitor.getByRole("textbox", { name: "本次执行并发", exact: true });
    await expect(concurrencyField).toHaveAttribute("placeholder", "任务默认 1");
    await concurrencyField.fill("0");
    await expect(execute).toBeDisabled();
    await expect(concurrencyField).toHaveAttribute("aria-invalid", "true");
    await concurrencyField.fill("2");
    await expect(execute).toBeEnabled();
    expect(await visitor.evaluate(() => typeof globalThis.crypto.randomUUID)).toBe("undefined");
    expect(
      (
        await browserJson(visitor, "/api/v1/run-batches", {
          method: "POST",
          body: { suiteId: suite.id },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await browserJson(visitor, `/api/v1/case-suites/${suite.id}/execution-link`, {
          method: "POST",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await browserJson(visitor, `/api/v1/case-suites/${suite.id}/cases`, {
          method: "POST",
          body: { caseDefinitionIds: [definition.id], remark: "准备任务验证数据" },
        })
      ).status,
    ).toBe(403);
    await observer.goto(
      process.env.E2E_SECONDARY_BASE_URL
        ? new URL(
            new URL(url).pathname + new URL(url).search,
            process.env.E2E_SECONDARY_BASE_URL,
          ).toString()
        : url,
    );
    for (const width of [1024, 1536]) {
      await visitor.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await captureUi(visitor, `public-task-ready-${width}`);
      await expectUiIntegrity(visitor);
      await visitor.getByRole("button", { name: "切换到深色模式" }).click();
      await captureUi(visitor, `public-task-ready-dark-${width}`);
      await visitor.getByRole("button", { name: "切换到浅色模式" }).click();
    }
    const environment = visitor.getByRole("region", { name: "执行环境", exact: true });
    await expect(environment).toContainText("本次执行环境 IP");
    for (const address of originalAddresses) await expect(environment).toContainText(address);
    await environment.getByRole("button", { name: "修改环境 IP", exact: true }).click();
    const environmentDialog = visitor.getByRole("dialog", {
      name: "修改执行环境 IP",
      exact: true,
    });
    await fillEnvironmentAddressList(environmentDialog, ["10.0.0.1", "10.0.0.1"]);
    await environmentDialog.getByRole("button", { name: "使用这些 IP", exact: true }).click();
    await expect(environmentDialog.getByRole("alert")).toContainText("不能为空或重复");
    await fillEnvironmentAddressList(environmentDialog, overrideAddresses);
    for (const width of [1024, 1536]) {
      await visitor.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await captureUi(visitor, `public-task-environment-dialog-${width}`);
      await expectUiIntegrity(visitor);
      await environmentDialog.getByRole("button", { name: "取消", exact: true }).click();
      await visitor.getByRole("button", { name: "切换到深色模式" }).click();
      await environment.getByRole("button", { name: "修改环境 IP", exact: true }).click();
      await fillEnvironmentAddressList(environmentDialog, overrideAddresses);
      await captureUi(visitor, `public-task-environment-dialog-dark-${width}`);
      await environmentDialog.getByRole("button", { name: "取消", exact: true }).click();
      await visitor.getByRole("button", { name: "切换到浅色模式" }).click();
      await environment.getByRole("button", { name: "修改环境 IP", exact: true }).click();
      await fillEnvironmentAddressList(environmentDialog, overrideAddresses);
    }
    await environmentDialog.getByRole("button", { name: "使用这些 IP", exact: true }).click();
    await expect(environment).toContainText("链接共享配置");
    await expect(environment.getByLabel("环境 IP 修改记录")).toContainText(username);
    await visitor.reload();
    await expect(concurrencyField).toHaveValue("");
    for (const address of overrideAddresses) await expect(environment).toContainText(address);
    await expect(environment.getByLabel("环境 IP 修改记录")).toContainText(username);
    // The same link shares the IP through the database, including across Web replicas.
    await observer.bringToFront();
    const observerEnvironment = observer.getByRole("region", { name: "执行环境", exact: true });
    for (const address of overrideAddresses)
      await expect(observerEnvironment).toContainText(address, { timeout: 15000 });
    await expect(observerEnvironment.getByLabel("环境 IP 修改记录")).toContainText(username);
    await visitor.bringToFront();
    for (const width of [1024, 1536]) {
      await visitor.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await captureUi(visitor, `public-task-shared-environment-${width}`);
      await expectUiIntegrity(visitor);
    }
    const environmentPath = `/api/v1/public/case-suites/${suite.id}/environment?PublisherId=${publisherId}`;
    const sharedView = await browserJson<{ environment: { revision: number } }>(
      visitor,
      `/api/v1/public/case-suites/${suite.id}?PublisherId=${publisherId}`,
    );
    await environment.getByRole("button", { name: "修改环境 IP", exact: true }).click();
    await fillEnvironmentAddressList(environmentDialog, ["10.0.0.99"]);
    overrideAddresses.reverse();
    const adminEdit = await browserJson<{ revision: number }>(page, environmentPath, {
      method: "PUT",
      body: { revision: sharedView.body.environment.revision, addresses: overrideAddresses },
    });
    expect(adminEdit.status).toBe(200);
    await environmentDialog.getByRole("button", { name: "使用这些 IP", exact: true }).click();
    const conflictDialog = visitor.getByRole("dialog", {
      name: "公开链接的环境 IP 已更新",
      exact: true,
    });
    await expect(conflictDialog).toBeVisible();
    await captureUi(visitor, "public-task-shared-environment-conflict-1536");
    await conflictDialog.getByRole("button", { name: "暂不重新加载", exact: true }).click();
    await expect(environmentDialog.getByRole("textbox").first()).toHaveValue("10.0.0.99");
    await environmentDialog.getByRole("button", { name: "取消", exact: true }).click();
    expect(
      (
        await browserJson(visitor, environmentPath, {
          method: "PUT",
          body: { revision: sharedView.body.environment.revision, addresses: ["10.0.0.99"] },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await browserJson(visitor, startPath, {
          method: "POST",
          body: {
            requestKey: crypto.randomUUID(),
            environmentRevision: sharedView.body.environment.revision,
          },
        })
      ).status,
    ).toBe(409);
    await visitor.getByRole("button", { name: "刷新任务状态" }).click();
    await expect(environment.getByLabel("环境 IP 修改记录")).toContainText(E2E_ADMIN_USERNAME);
    for (const width of [1024, 1536]) {
      await visitor.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await environment.scrollIntoViewIfNeeded();
      await captureUi(visitor, `public-task-shared-modifier-${width}`);
      await visitor.getByRole("button", { name: "切换到深色模式" }).click();
      await captureUi(visitor, `public-task-shared-modifier-dark-${width}`);
      await visitor.getByRole("button", { name: "切换到浅色模式" }).click();
      await expectUiIntegrity(visitor);
    }
    await concurrencyField.fill("2");
    await visitor.evaluate(() => {
      const original = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
      globalThis.crypto.getRandomValues = () => {
        globalThis.crypto.getRandomValues = original;
        throw new Error("验证请求标识失败后的恢复");
      };
    });
    await execute.click();
    await expect(visitor.getByText("验证请求标识失败后的恢复", { exact: true })).toBeVisible();
    await expect(execute).toBeEnabled();
    await expect(concurrencyField).toHaveValue("2");
    const startResponse = visitor.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith(`/case-suites/${suite.id}/executions`),
    );
    await refreshRunnerHeartbeat(page, runner);
    await execute.click();
    const created = await startResponse;
    expect(created.status()).toBe(201);
    const first = (await created.json()) as { batchId: string; progressPath: string };
    for (const address of overrideAddresses) await expect(environment).toContainText(address);
    const originalRequest = created.request().postDataJSON() as {
      requestKey: string;
      delaySeconds: number;
      concurrency?: number;
    };
    expect(originalRequest.concurrency).toBe(2);
    await expect(concurrencyField).toHaveValue("");
    expect(
      (await browserJson(visitor, startPath, { method: "POST", body: originalRequest })).body,
    ).toMatchObject({ batchId: first.batchId });
    expect(
      (
        await browserJson(visitor, startPath, {
          method: "POST",
          body: { requestKey: crypto.randomUUID(), environmentAddresses: overrideAddresses },
        })
      ).status,
    ).toBe(409);
    await observer.bringToFront();
    await expect(observer.getByText(/任务正在执行或等待启动/)).toBeVisible({
      timeout: 15000,
    });
    await expect(observer.getByRole("button", { name: "终止执行", exact: true })).toBeDisabled();
    await visitor.bringToFront();
    const popupPromise = visitor.waitForEvent("popup");
    await visitor.getByRole("link", { name: "新标签页查看执行进展" }).click();
    const popup = await popupPromise;
    await expect(popup).toHaveURL(new RegExp(`/Execution\\?BatchId=${first.batchId}`));
    await expect(popup.getByRole("heading", { name, exact: true })).toBeVisible();
    for (const address of overrideAddresses) {
      await expect(popup.getByRole("region", { name: "本次执行环境", exact: true })).toContainText(
        address,
      );
      await expect(observer.getByRole("article", { name: /执行批次/ }).first()).toContainText(
        address,
      );
    }
    await popup.close();
    // Resume foreground animations after opening the public progress tab.
    await visitor.bringToFront();
    // The selected environment persists, so it conflicts until explicitly changed.
    await expect(execute).toBeDisabled();
    await environment.getByRole("button", { name: "修改环境 IP", exact: true }).click();
    await fillEnvironmentAddressList(environmentDialog, [overrideAddresses[0]!, "10.88.0.1"]);
    await environmentDialog.getByRole("button", { name: "使用这些 IP", exact: true }).click();
    await expect(execute).toBeDisabled();
    await expect(
      visitor.getByText("环境 IP 有重叠，请修改本次环境 IP 后再执行。", { exact: true }),
    ).toBeVisible();
    for (const width of [1024, 1536]) {
      await visitor.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(visitor);
      await captureUi(visitor, `public-task-environment-conflict-${width}`);
    }
    await environment.getByRole("button", { name: "修改环境 IP", exact: true }).click();
    await fillEnvironmentAddressList(environmentDialog, ["10.88.0.1", "10.88.0.2"]);
    await environmentDialog.getByRole("button", { name: "使用这些 IP", exact: true }).click();
    await visitor.getByLabel("启动方式", { exact: true }).click();
    await visitor.getByRole("option", { name: "倒计时执行", exact: true }).click();
    await visitor.getByRole("spinbutton", { name: "倒计时秒数" }).fill("600");
    // Cancel only the real loading icon's exit transition. Its missing end
    // event models the retained decorative node seen in CI without delaying
    // unrelated UI transitions or the actual submission.
    const interruptedLoadingExit = await visitor.addStyleTag({
      content: ".ant-btn-loading-icon-motion-leave-active { transition: none !important; }",
    });
    const concurrentResponse = visitor.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith(`/case-suites/${suite.id}/executions`),
    );
    await refreshRunnerHeartbeat(page, runner);
    await visitor.getByRole("button", { name: "开始倒计时", exact: true }).click();
    const concurrentCreated = await concurrentResponse;
    expect(concurrentCreated.status()).toBe(201);
    const concurrent = (await concurrentCreated.json()) as { batchId: string };
    await expect(visitor.getByRole("button", { name: "终止执行", exact: true })).toHaveCount(2);
    // Public pages suspend polling in hidden tabs. Activate the observer and wait
    // through its bounded refresh interval before checking cross-user publication.
    await observer.bringToFront();
    await expect(observer.getByRole("button", { name: "终止执行", exact: true })).toHaveCount(2, {
      timeout: 15_000,
    });
    await visitor.bringToFront();
    for (const width of [1024, 1536]) {
      await visitor.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(visitor);
      await captureUi(visitor, `public-task-concurrent-${width}`);
      await visitor.getByRole("button", { name: "切换到深色模式" }).click();
      await captureUi(visitor, `public-task-concurrent-dark-${width}`);
      await visitor.getByRole("button", { name: "切换到浅色模式" }).click();
    }
    const overlap = await browserJson<{ error: { message: string } }>(visitor, startPath, {
      method: "POST",
      body: { requestKey: crypto.randomUUID(), environmentAddresses: ["10.88.0.1", "10.88.0.2"] },
    });
    expect(overlap.status).toBe(409);
    expect(JSON.stringify(overlap.body)).toContain("10.88.0.1");
    const concurrentStopPath = `/api/v1/public/case-suites/${suite.id}/executions/${concurrent.batchId}/terminate?PublisherId=${publisherId}`;
    const missingStopConfirmation = await browserJson<{ error: { code: string } }>(
      page,
      concurrentStopPath,
      { method: "POST" },
    );
    expect(missingStopConfirmation.status).toBe(400);
    expect(missingStopConfirmation.body.error.code).toBe(
      "PUBLIC_SUITE_TERMINATION_CONFIRMATION_REQUIRED",
    );
    for (const confirmation of [
      { initiatorUsername: username, environmentAddresses: ["10.88.0.1"] },
      { initiatorUsername: username, environmentAddresses: originalAddresses },
      { initiatorUsername: E2E_ADMIN_USERNAME, environmentAddresses: ["10.88.0.1", "10.88.0.2"] },
    ])
      expect(
        (await browserJson(page, concurrentStopPath, { method: "POST", body: { confirmation } }))
          .status,
      ).toBe(400);
    const concurrentSummary = await browserJson<{
      sequenceNumber: number;
      terminationRequestedAt: string | null;
    }>(page, `/api/v1/run-batches/${concurrent.batchId}?view=summary`);
    expect(concurrentSummary.body.terminationRequestedAt).toBeFalsy();
    await page.goto(url);
    const concurrentCard = page.getByRole("article", {
      name: `执行批次 ${concurrentSummary.body.sequenceNumber}`,
      exact: true,
    });
    await concurrentCard.getByRole("button", { name: "终止执行", exact: true }).click();
    const otherStopDialog = page.getByRole("dialog", { name: "终止任务执行", exact: true });
    await expect(otherStopDialog.getByText("您不是此批次的拉起人", { exact: true })).toBeVisible();
    await expect(
      otherStopDialog.getByRole("button", { name: "确认终止", exact: true }),
    ).toBeDisabled();
    await expect(
      otherStopDialog.getByRole("textbox", { name: "拉起人账号", exact: true }),
    ).toHaveValue("");
    await otherStopDialog
      .getByRole("textbox", { name: "拉起人账号", exact: true })
      .fill("wrong-user");
    await otherStopDialog
      .getByRole("textbox", { name: "本批次环境 IP 1", exact: true })
      .fill("10.88.0.1");
    await otherStopDialog
      .getByRole("textbox", { name: "本批次环境 IP 2", exact: true })
      .fill("10.0.0.99");
    await expect(
      otherStopDialog.getByRole("button", { name: "确认终止", exact: true }),
    ).toBeDisabled();
    await expect(otherStopDialog).toContainText("账号与本批次拉起人不一致");
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await captureUi(page, `public-task-other-stop-invalid-${width}`);
      await expectUiIntegrity(page);
    }
    await otherStopDialog.getByRole("button", { name: "返回", exact: true }).click();
    await concurrentCard.getByRole("button", { name: "终止执行", exact: true }).click();
    await expect(
      otherStopDialog.getByRole("textbox", { name: "拉起人账号", exact: true }),
    ).toHaveValue("");
    await otherStopDialog.getByRole("textbox", { name: "拉起人账号", exact: true }).fill(username);
    // Address order does not matter, but every address in this batch is required.
    await otherStopDialog
      .getByRole("textbox", { name: "本批次环境 IP 1", exact: true })
      .fill("10.88.0.2");
    await expect(
      otherStopDialog.getByRole("button", { name: "确认终止", exact: true }),
    ).toBeDisabled();
    await otherStopDialog
      .getByRole("textbox", { name: "本批次环境 IP 2", exact: true })
      .fill("10.88.0.1");
    await expect(
      otherStopDialog.getByRole("button", { name: "确认终止", exact: true }),
    ).toBeEnabled();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await captureUi(page, `public-task-other-stop-${width}`);
      await expectUiIntegrity(page);
    }
    await otherStopDialog.getByRole("button", { name: "返回", exact: true }).click();
    await page.getByRole("button", { name: "切换到深色模式" }).click();
    await concurrentCard.getByRole("button", { name: "终止执行", exact: true }).click();
    await otherStopDialog.getByRole("textbox", { name: "拉起人账号", exact: true }).fill(username);
    await otherStopDialog
      .getByRole("textbox", { name: "本批次环境 IP 1", exact: true })
      .fill("10.88.0.2");
    await otherStopDialog
      .getByRole("textbox", { name: "本批次环境 IP 2", exact: true })
      .fill("10.88.0.1");
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await captureUi(page, `public-task-other-stop-dark-${width}`);
      await expectUiIntegrity(page);
    }
    await otherStopDialog.getByRole("button", { name: "确认终止", exact: true }).click();
    await expect(otherStopDialog).toHaveCount(0);
    await page.getByRole("button", { name: "切换到浅色模式" }).click();
    expect((await browserJson(visitor, concurrentStopPath, { method: "POST" })).status).toBe(200);
    expect(
      (await browserJson(page, `/api/v1/run-batches/${concurrent.batchId}?view=summary`)).body,
    ).toMatchObject({ terminatedBy: { username: E2E_ADMIN_USERNAME } });
    await visitor.getByRole("button", { name: "刷新任务状态" }).click();
    await expect(visitor.getByRole("button", { name: "终止执行", exact: true })).toHaveCount(1);
    await visitor.getByLabel("启动方式", { exact: true }).click();
    await visitor.getByRole("option", { name: "立即执行", exact: true }).click();
    await refreshRunnerHeartbeat(page, runner);
    const claim = await claimDeletionAttempt(page, runner);
    expect(overrideAddresses).toContain(claim.assignment.executionSpec.adapter?.environmentAddress);
    await uploadDeletionLog(page, runner, claim, "Public task execution functional test\n");
    await completeDeletionAttempt(page, runner, claim, "succeeded");
    const rerunEnvironment = await browserJson<{ environmentIp: string }>(
      page,
      `/api/v1/run-attempts/${claim.assignment.attemptId}/rerun`,
    );
    expect(rerunEnvironment.status).toBe(200);
    expect(rerunEnvironment.body.environmentIp).toBe(
      claim.assignment.executionSpec.adapter?.environmentAddress,
    );
    await expect(execute).toBeEnabled({ timeout: 15000 });
    await expect(execute).toHaveAttribute("aria-busy", "false");
    await expect(execute.locator(".ant-btn-loading-icon")).toHaveCount(1);
    await interruptedLoadingExit.evaluate((style) => {
      style.parentNode?.removeChild(style);
    });
    const firstSummary = await browserJson(
      page,
      `/api/v1/run-batches/${first.batchId}?view=summary`,
    );
    expect(firstSummary.body).toMatchObject({
      environmentAddresses: overrideAddresses,
      policy: { concurrency: 2 },
      publicExecution: {
        publisher: { id: publisherId, username: E2E_ADMIN_USERNAME },
        initiator: { username },
        environmentChange: {
          addresses: overrideAddresses,
          modifiedBy: { username: E2E_ADMIN_USERNAME },
        },
      },
      requestedBy: { username },
    });
    await page.goto(`/run-batches/${first.batchId}`);
    await expect(page.getByLabel("执行操作人")).toContainText(E2E_ADMIN_USERNAME);
    await expect(page.getByLabel("执行操作人")).toContainText(username);
    await expect(page.getByLabel("执行操作人")).toContainText(
      `环境 IP 修改人：${E2E_ADMIN_USERNAME}`,
    );
    for (const address of overrideAddresses)
      await expect(page.getByRole("region", { name: "本次执行环境", exact: true })).toContainText(
        address,
      );
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page
        .getByRole("region", { name: "本次执行环境", exact: true })
        .scrollIntoViewIfNeeded();
      await captureUi(page, `execution-environment-${width}`);
      await expectUiIntegrity(page);
      await page.getByRole("button", { name: "切换到深色模式" }).click();
      await captureUi(page, `execution-environment-dark-${width}`);
      await page.getByRole("button", { name: "切换到浅色模式" }).click();
    }
    await visitor.bringToFront();
    await expect(environment).toContainText("10.88.0.1");
    await expect(environment).toContainText("链接共享配置");
    await environment.getByRole("button", { name: "恢复任务配置", exact: true }).click();
    for (const address of originalAddresses) await expect(environment).toContainText(address);
    const savedSuite = await browserJson<{
      policy: { adapter: { environmentAddresses: string[] } };
      lockedBy: string;
      revision: number;
      caseCount: number;
    }>(page, `/api/v1/case-suites/${suite.id}?view=summary`);
    expect(savedSuite.body.policy.adapter.environmentAddresses).toEqual(originalAddresses);
    expect(savedSuite.body).toMatchObject({
      lockedBy: publisherId,
      revision: lockedSuite.body.revision,
      caseCount: 1,
      policy: { concurrency: 1 },
    });
    await environment.getByRole("button", { name: "修改环境 IP", exact: true }).click();
    await fillEnvironmentAddressList(environmentDialog, overrideAddresses);
    await environmentDialog.getByRole("button", { name: "使用这些 IP", exact: true }).click();
    await visitor.getByLabel("启动方式", { exact: true }).click();
    await visitor.getByRole("option", { name: "倒计时执行", exact: true }).click();
    await visitor.getByRole("spinbutton", { name: "倒计时秒数" }).fill("3");
    await concurrencyField.fill("3");
    const delayedResponse = visitor.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith(`/case-suites/${suite.id}/executions`),
    );
    await refreshRunnerHeartbeat(page, runner);
    await visitor.getByRole("button", { name: "开始倒计时", exact: true }).click();
    const delayed = await delayedResponse;
    expect(delayed.status()).toBe(201);
    const second = (await delayed.json()) as { batchId: string };
    const delayedSummary = await browserJson<{
      scheduledFor: string;
      createdAt: string;
      sequenceNumber: number;
    }>(page, `/api/v1/run-batches/${second.batchId}?view=summary`);
    expect(
      Date.parse(delayedSummary.body.scheduledFor) - Date.parse(delayedSummary.body.createdAt),
    ).toBe(3000);
    expect(delayedSummary.body).toMatchObject({ policy: { concurrency: 3 } });
    expect(
      (delayed.request().postDataJSON() as { environmentRevision: number }).environmentRevision,
    ).toBeGreaterThan(0);
    // Closing the initiating document does not cancel the persisted countdown.
    await visitor.reload();
    for (const address of overrideAddresses) await expect(environment).toContainText(address);
    await expect(environment).toContainText("链接共享配置");
    const runningClaim = await claimDeletionAttempt(page, runner);
    expect(overrideAddresses).toContain(
      runningClaim.assignment.executionSpec.adapter?.environmentAddress,
    );
    await expect(visitor.getByRole("button", { name: "终止执行", exact: true })).toBeEnabled({
      timeout: 15000,
    });
    await visitor.getByRole("button", { name: "暂停任务", exact: true }).click();
    await expect(visitor.getByRole("button", { name: "继续调度", exact: true })).toBeVisible();
    await observer.bringToFront();
    await expect(observer.getByText("暂停中", { exact: true })).toBeVisible({ timeout: 15000 });
    await visitor.bringToFront();
    for (const width of [1024, 1536]) {
      await visitor.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(visitor);
      await captureUi(visitor, `public-task-pausing-${width}`);
    }
    await visitor.getByRole("button", { name: "继续调度", exact: true }).click();
    await expect(visitor.getByRole("button", { name: "暂停任务", exact: true })).toBeVisible();
    await visitor.getByRole("button", { name: "终止执行", exact: true }).click();
    const confirm = visitor.getByRole("dialog", { name: "终止任务执行" });
    await expect(confirm).toContainText("已领取的用例");
    await expect(confirm.getByRole("textbox")).toHaveCount(0);
    await captureUi(visitor, "public-task-terminate-dialog-1536");
    await confirm.getByRole("button", { name: "确认终止", exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await uploadDeletionLog(
      page,
      runner,
      runningClaim,
      "Finishing the already claimed case after termination\n",
    );
    await completeDeletionAttempt(page, runner, runningClaim, "succeeded");
    await expect(
      visitor
        .getByRole("article", {
          name: `执行批次 ${delayedSummary.body.sequenceNumber}`,
          exact: true,
        })
        .getByText(`终止人：${username}`, { exact: true }),
    ).toBeVisible({
      timeout: 15000,
    });
    await page.goto(`/run-batches/${second.batchId}`);
    await expect(page.getByLabel("执行操作人")).toContainText(`任务终止人：${username}`);
    await expect(
      page.getByRole("region", { name: "批次操作" }).getByText("任务已终止", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("任务正在终止", { exact: true })).toHaveCount(0);
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page.getByLabel("执行操作人").scrollIntoViewIfNeeded();
      await captureUi(page, `execution-public-actors-${width}`);
    }

    await visitor.bringToFront();
    await environment.getByRole("button", { name: "恢复任务配置", exact: true }).click();
    for (const address of originalAddresses) await expect(environment).toContainText(address);
    const defaultRun = await browserJson<{ batchId: string }>(visitor, startPath, {
      method: "POST",
      body: { requestKey: crypto.randomUUID(), delaySeconds: 3600 },
    });
    expect(defaultRun.status).toBe(201);
    const defaultSummary = await browserJson<{ environmentAddresses: string[] }>(
      page,
      `/api/v1/run-batches/${defaultRun.body.batchId}?view=summary`,
    );
    expect(defaultSummary.body.environmentAddresses).toEqual(originalAddresses);
    expect(defaultSummary.body).toMatchObject({ policy: { concurrency: 1 } });
    expect(
      (
        await browserJson(
          visitor,
          `/api/v1/public/case-suites/${suite.id}/executions/${defaultRun.body.batchId}/terminate?PublisherId=${publisherId}`,
          { method: "POST" },
        )
      ).status,
    ).toBe(200);
    await expect
      .poll(
        async () =>
          (
            await browserJson<{ status: string }>(
              page,
              `/api/v1/run-batches/${defaultRun.body.batchId}?view=summary`,
            )
          ).body.status,
      )
      .toBe("cancelled");
    const noEnvironmentSuite = await createVersionSuite(
      page,
      project.id,
      project.versionId,
      `${suffix} 无环境终止确认`,
      definition.id,
    );
    await configureTaskExecution(page, noEnvironmentSuite.id, runner.id, {
      concurrency: 1,
      retryLimit: 0,
    });
    const noEnvironmentLink = await browserJson<{ url: string }>(
      page,
      `/api/v1/case-suites/${noEnvironmentSuite.id}/execution-link`,
      { method: "POST" },
    );
    expect(noEnvironmentLink.status).toBe(200);
    await refreshRunnerHeartbeat(page, runner);
    const noEnvironmentStart = await browserJson<{ batchId: string }>(
      visitor,
      `/api/v1/public/case-suites/${noEnvironmentSuite.id}/executions?PublisherId=${publisherId}`,
      { method: "POST", body: { requestKey: crypto.randomUUID(), delaySeconds: 3600 } },
    );
    expect(noEnvironmentStart.status, JSON.stringify(noEnvironmentStart.body)).toBe(201);
    // Current CoTest execution requires an IP; retain coverage of historical batches without one.
    await clearHistoricalBatchEnvironment(page, noEnvironmentStart.body.batchId);
    await page.goto(noEnvironmentLink.body.url);
    await page.getByRole("button", { name: "终止执行", exact: true }).click();
    const noEnvironmentDialog = page.getByRole("dialog", { name: "终止任务执行", exact: true });
    await noEnvironmentDialog
      .getByRole("textbox", { name: "拉起人账号", exact: true })
      .fill(username);
    await expect(
      noEnvironmentDialog.getByRole("button", { name: "确认终止", exact: true }),
    ).toBeDisabled();
    await noEnvironmentDialog
      .getByRole("textbox", { name: "环境 IP 确认", exact: true })
      .fill("未配置环境 IP");
    await expect(
      noEnvironmentDialog.getByRole("button", { name: "确认终止", exact: true }),
    ).toBeEnabled();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await captureUi(page, `public-task-other-stop-no-environment-${width}`);
      await expectUiIntegrity(page);
    }
    await noEnvironmentDialog.getByRole("button", { name: "确认终止", exact: true }).click();
    await expect(noEnvironmentDialog).toHaveCount(0);
    expect(
      (
        await browserJson(
          page,
          `/api/v1/run-batches/${noEnvironmentStart.body.batchId}?view=summary`,
        )
      ).body,
    ).toMatchObject({ terminatedBy: { username: E2E_ADMIN_USERNAME } });
    await visitor.getByText("Jenkins 对接指导与插件下载", { exact: true }).click();
    await expect(visitor.getByText("创建服务账号和 Jenkins 凭据", { exact: true })).toBeVisible();
    await expect(visitor.getByText(/environmentAddresses:/u)).toBeVisible();
    await expect(visitor.locator("pre")).toContainText(suite.id);
    for (const kind of ["execution", "dependency-publisher"]) {
      const download = await context.request.get(
        `${parsed.origin}/api/v1/integrations/jenkins/${kind}/download`,
      );
      expect(download.status()).toBe(200);
      expect(download.headers()["content-disposition"]).toMatch(/\.hpi/);
      expect((await download.body()).subarray(0, 2).toString()).toBe("PK");
    }
    for (const width of [1024, 1536]) {
      await visitor.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      const guidance = visitor.getByRole("region", { name: "Jenkins 对接指导", exact: true });
      await guidance.scrollIntoViewIfNeeded();
      if (process.env.AUTOFORGE_UI_SCREENSHOT_DIR)
        await guidance.screenshot({
          path: resolve(
            process.env.AUTOFORGE_UI_SCREENSHOT_DIR,
            `public-task-jenkins-${width}.png`,
          ),
        });
      await expectUiIntegrity(visitor);
      await visitor.getByRole("button", { name: "切换到深色模式" }).click();
      await captureUi(visitor, `public-task-dark-${width}`);
      if (process.env.AUTOFORGE_UI_SCREENSHOT_DIR)
        await guidance.screenshot({
          path: resolve(
            process.env.AUTOFORGE_UI_SCREENSHOT_DIR,
            `public-task-jenkins-dark-${width}.png`,
          ),
        });
      await visitor.getByRole("button", { name: "切换到浅色模式" }).click();
    }
    await visitor.goto(url);
    await expect(visitor.getByRole("button", { name: "执行任务", exact: true })).toBeEnabled();
    await context.clearCookies();
    await visitor.getByRole("button", { name: "执行任务", exact: true }).click();
    const expiredLogin = visitor.getByRole("dialog", { name: "登录控制台", exact: true });
    await expect(expiredLogin).toBeVisible();
    await expiredLogin.getByLabel("用户名", { exact: true }).fill(username);
    await expiredLogin.getByLabel("密码", { exact: true }).fill(password);
    await expiredLogin.getByRole("button", { name: "登录", exact: true }).click();
    await expect(expiredLogin).toHaveCount(0);
    await expect(visitor).toHaveURL(url);
    const policy = await browserJson<{ revision: number; policy: Record<string, unknown> }>(
      page,
      `/api/v1/case-suites/${suite.id}?view=summary`,
    );
    expect(
      (
        await browserJson(page, `/api/v1/case-suites/${suite.id}`, {
          method: "PATCH",
          body: { enabled: false, expectedRevision: policy.body.revision },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await browserJson(visitor, startPath, {
          method: "POST",
          body: { requestKey: crypto.randomUUID() },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await browserJson(page, `/api/v1/case-suites/${suite.id}/execution-link`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(200);
    await visitor.reload();
    await expect(visitor.getByText("公开执行链接不可用", { exact: true })).toBeVisible();
    expect(
      (
        await browserJson(observer, startPath, {
          method: "POST",
          body: { requestKey: crypto.randomUUID() },
        })
      ).status,
    ).toBe(401);
  } finally {
    await context.close();
    await observerContext.close();
  }
});

test("locked tasks allow one-execution environment editing from task pages and the run dialog", async ({
  page,
  browser,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("next-execution-ip");
  const project = await createProject(page, suffix);
  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  const className = `example.NextEnvironment${Date.now()}Test`;
  await importJar(page, project, `${suffix}.jar`, className, ["verify"]);
  const definition = await findVersionCase(
    page,
    project.id,
    project.versionId,
    project.stageId,
    className,
  );
  const name = `锁定任务的下一次执行环境 · ${suffix}`;
  const suite = await createVersionSuite(page, project.id, project.versionId, name, definition.id);
  const runner = await registerRunner(page, suffix);
  const dependencyJar = zipSync({
    "example/Dependency.class": buildClassFile({ className: "example.Dependency", methods: [] }),
  });
  const uploaded = await page.request.post(
    `/api/v1/projects/${project.id}/runtime-assets/upload?kind=jar-bundle&archiveFormat=zip`,
    {
      headers: {
        origin: new URL(page.url()).origin,
        "content-type": "application/octet-stream",
        "x-autoforge-file-name": "next-environment.zip",
      },
      data: Buffer.from(zipSync({ "dependency.jar": dependencyJar })),
    },
  );
  expect(uploaded.status()).toBe(201);
  const dependency = (await uploaded.json()) as { id: string };
  expect(
    (
      await browserJson(
        page,
        `/api/v1/projects/${project.id}/versions/${project.versionId}/adapter-configuration`,
        { method: "PUT", body: { jarBundleAssetId: dependency.id, expectedRevision: 0 } },
      )
    ).status,
  ).toBe(200);
  const defaults = ["10.0.0.21", "10.0.0.22", "2001:db8::22"];
  await configureTaskExecution(page, suite.id, runner.id, {
    concurrency: 1,
    retryLimit: 0,
    adapter: {
      enabled: true,
      suiteName: "Next IP suite",
      testName: "Next IP test",
      environmentAddresses: defaults.slice(0, 2),
    },
  });
  await page.goto(`/case-suites/${suite.id}`);
  await page
    .getByLabel("任务默认环境 IP", { exact: true })
    .getByRole("button", { name: "修改环境 IP", exact: true })
    .click();
  const defaultEditor = page.getByRole("dialog", { name: "修改任务默认环境 IP", exact: true });
  await fillEnvironmentAddressList(defaultEditor, defaults);
  await defaultEditor.getByRole("button", { name: "取消", exact: true }).click();
  await expect(defaultEditor).toBeHidden();
  await expect(page.getByText("任务配置已保存", { exact: true })).toBeVisible();
  await expect(page.getByLabel("任务默认环境 IP", { exact: true })).not.toContainText(defaults[2]!);
  await page
    .getByLabel("任务默认环境 IP", { exact: true })
    .getByRole("button", { name: "修改环境 IP", exact: true })
    .click();
  await fillEnvironmentAddressList(defaultEditor, defaults);
  await page.setViewportSize({ width: 1024, height: 768 });
  await expectUiIntegrity(page);
  await captureUi(page, "task-default-ip-editor-1024");
  await defaultEditor.getByRole("button", { name: "保留到任务配置", exact: true }).click();
  const savedDefaults = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/api/v1/case-suites/${suite.id}`,
  );
  await page.getByRole("button", { name: "保存修改", exact: true }).click();
  expect((await savedDefaults).status()).toBe(200);
  const summary = await browserJson<{ revision: number }>(
    page,
    `/api/v1/case-suites/${suite.id}?view=summary`,
  );
  const locked = await browserJson<{ revision: number; lockedBy: string }>(
    page,
    `/api/v1/case-suites/${suite.id}/lock`,
    { method: "PUT", body: { locked: true, expectedRevision: summary.body.revision } },
  );
  expect(locked.status).toBe(200);
  const username = uniqueName("next-ip-peer");
  const password = "NextEnvironment!Password123";
  const peer = await browserJson<{ id: string }>(page, "/api/v1/users", {
    method: "POST",
    body: { username, displayName: "其他执行操作人", password, forcePasswordChange: false },
  });
  expect(peer.status).toBe(201);
  expect(
    (
      await browserJson(page, `/api/v1/users/${peer.body.id}/project-roles`, {
        method: "POST",
        body: { projectId: project.id, roleId: "00000000-0000-7000-8100-000000000002" },
      })
    ).status,
  ).toBe(204);
  const context = await browser.newContext();
  try {
    const other = await context.newPage();
    await login(other, username, password);
    await selectProjectContext(other, project.id, project.versionId, project.stageId);
    await other.goto("/case-suites");
    const card = other.getByRole("article", { name: `任务 ${name}`, exact: true });
    await card.getByRole("button", { name: "环境 IP", exact: true }).click();
    const edit = other.getByRole("dialog", { name: /^修改(?:下次|本次)执行环境 IP$/u });
    await fillEnvironmentAddressList(edit, ["10.99.0.1", "10.99.0.1"]);
    await edit.getByRole("button", { name: "使用这些 IP", exact: true }).click();
    await expect(edit.getByRole("alert")).toContainText("不能为空或重复");
    await fillEnvironmentAddressList(edit, ["bad-ip"]);
    await edit.getByRole("button", { name: "使用这些 IP", exact: true }).click();
    await expect(edit.getByRole("alert")).toBeVisible();
    const temporary = ["10.99.0.1", "2001:db8:85a3:8d3:1319:8a2e:370:7348"];
    await fillEnvironmentAddressList(edit, temporary);
    for (const width of [1024, 1536]) {
      await other.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(other);
      await captureUi(other, `next-task-ip-editor-${width}`);
    }
    await edit.getByRole("button", { name: "使用这些 IP", exact: true }).click();
    await expect(card).toContainText("下次使用自定义 IP");
    await captureUi(other, "next-task-ip-list-1536");
    await card.locator("a").first().click();
    await expect(other).toHaveURL((url) => url.pathname === `/case-suites/${suite.id}`);
    const environment = other
      .getByRole("main")
      .getByRole("region", { name: "下次执行环境", exact: true });
    await expect(environment).toContainText(temporary[0]!);
    await expect(other.getByRole("button", { name: "保存修改", exact: true })).toHaveCount(0);
    const forbidden = await browserJson<{ error: { code: string } }>(
      other,
      `/api/v1/case-suites/${suite.id}`,
      {
        method: "PATCH",
        body: {
          expectedRevision: locked.body.revision,
          policy: { adapter: { enabled: true, environmentAddresses: temporary } },
        },
      },
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe("CASE_SUITE_LOCKED");
    for (const width of [1024, 1536]) {
      await other.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await environment.scrollIntoViewIfNeeded();
      await expectUiIntegrity(other);
      await captureUi(other, `next-task-ip-detail-${width}`);
    }
    await other.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    await expect(other.locator("html")).toHaveAttribute("data-color-mode", "dark");
    for (const width of [1024, 1536]) {
      await other.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await environment.scrollIntoViewIfNeeded();
      await captureUi(other, `next-task-ip-detail-dark-${width}`);
      await other
        .locator(".page-hero")
        .getByRole("button", { name: "立即执行", exact: true })
        .click();
      const darkRun = other.getByRole("dialog", { name: "开始执行", exact: true });
      await expectUiIntegrity(other);
      await captureUi(other, `next-task-ip-run-dark-${width}`);
      await darkRun.getByRole("button", { name: "修改本次执行环境 IP", exact: true }).click();
      await expect(
        other.getByRole("dialog", { name: "修改本次执行环境 IP", exact: true }),
      ).toBeVisible();
      await expect(darkRun).not.toContainText("下一次执行环境 IP");
      await expect(edit.getByRole("textbox").first()).toBeEditable();
      await expectUiIntegrity(other);
      await captureUi(other, `next-task-ip-editor-dark-${width}`);
      await other.keyboard.press("Escape");
      await expect(edit).toBeHidden();
      await expect(darkRun).toBeVisible();
      await darkRun.getByRole("button", { name: "取消", exact: true }).click();
      await expect(darkRun).toBeHidden();
    }
    await other.getByRole("button", { name: "切换到浅色模式", exact: true }).click();
    await other
      .locator(".page-hero")
      .getByRole("button", { name: "立即执行", exact: true })
      .click();
    const run = other.getByRole("dialog", { name: "开始执行", exact: true });
    await expect(run.getByRole("region", { name: "本次执行环境" })).toContainText(temporary[0]!);
    await run.getByRole("button", { name: "取消", exact: true }).click();
    await expect(run).toBeHidden();
    await expect(environment).toContainText(temporary[0]!);
    await other
      .locator(".page-hero")
      .getByRole("button", { name: "立即执行", exact: true })
      .click();
    await other.route(
      "**/api/v1/run-batches/preflight",
      (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ready: false, blockers: [{ message: "测试预检暂时失败" }] }),
        }),
      { times: 1 },
    );
    await run.getByRole("button", { name: "确认并开始执行", exact: true }).click();
    await expect(run.getByRole("alert")).toContainText("测试预检暂时失败");
    await expect(run.getByRole("region", { name: "本次执行环境" })).toContainText(temporary[0]!);
    await other.route(
      "**/api/v1/run-batches",
      (route) =>
        route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: { message: "测试提交失败" } }),
        }),
      { times: 1 },
    );
    await refreshRunnerHeartbeat(other, runner);
    await run.getByRole("button", { name: "确认并开始执行", exact: true }).click();
    await expect(run.getByRole("alert")).toContainText("测试提交失败");
    await expect(run.getByRole("region", { name: "本次执行环境" })).toContainText(temporary[0]!);
    for (let execution = 0; execution < 3; execution++) {
      if (execution > 0)
        await other
          .locator(".page-hero")
          .getByRole("button", { name: "立即执行", exact: true })
          .click();
      if (execution === 1) {
        await run.getByRole("button", { name: "修改本次执行环境 IP", exact: true }).click();
        await fillEnvironmentAddressList(edit, ["10.99.0.2"]);
        await edit.getByRole("button", { name: "使用这些 IP", exact: true }).click();
      }
      const expected = execution === 0 ? temporary : execution === 1 ? ["10.99.0.2"] : defaults;
      await expect(
        run
          .locator(".execution-config-summary")
          .getByText(`${expected.length} 个`, { exact: true }),
      ).toBeVisible();
      if (execution === 0) {
        await run.getByRole("region", { name: "本次执行环境" }).scrollIntoViewIfNeeded();
        await captureUi(other, "next-task-ip-run-1536");
      }
      await refreshRunnerHeartbeat(other, runner);
      if (execution === 1) {
        await run.getByRole("radio", { name: "倒计时执行", exact: true }).locator("..").click();
        await run.getByRole("spinbutton", { name: "倒计时分钟", exact: true }).fill("0");
        await run.getByRole("spinbutton", { name: "倒计时秒", exact: true }).fill("3");
      }
      const response = other.waitForResponse(
        (value) =>
          value.request().method() === "POST" &&
          new URL(value.url()).pathname === "/api/v1/run-batches",
      );
      await run
        .getByRole("button", {
          name: execution === 1 ? "确认倒计时执行" : "确认并开始执行",
          exact: true,
        })
        .click();
      const accepted = await response;
      expect(accepted.status()).toBe(201);
      expect(accepted.request().postDataJSON()).toEqual({
        suiteId: suite.id,
        delaySeconds: execution === 1 ? 3 : 0,
        ...(execution < 2 ? { environmentAddresses: expected } : {}),
      });
      const batch = (await accepted.json()) as { id: string };
      await expect(other).toHaveURL((url) => url.pathname === `/run-batches/${batch.id}`);
      const claim = await claimDeletionAttempt(other, runner);
      expect(claim.assignment.executionSpec.adapter?.environmentAddress).toBe(expected[0]);
      await uploadDeletionLog(other, runner, claim, "Next environment verified.\n");
      await completeDeletionAttempt(other, runner, claim, "succeeded");
      await other.goBack();
      await expect(other).toHaveURL((url) => url.pathname === `/case-suites/${suite.id}`);
      await expect(environment).toContainText(defaults[0]!);
      await expect(environment).not.toContainText("仅下次执行");
    }
    await environment.getByRole("button", { name: "修改下次执行 IP", exact: true }).click();
    await fillEnvironmentAddressList(edit, ["10.99.0.3"]);
    await edit.getByRole("button", { name: "使用这些 IP", exact: true }).click();
    await other.reload();
    await expect(environment).toContainText(defaults[0]!);
    const unchanged = await browserJson<{
      revision: number;
      lockedBy: string;
      policy: { adapter: { environmentAddresses: string[] } };
    }>(page, `/api/v1/case-suites/${suite.id}?view=summary`);
    expect(unchanged.body).toMatchObject({
      revision: locked.body.revision,
      lockedBy: locked.body.lockedBy,
    });
    expect(unchanged.body.policy.adapter.environmentAddresses).toEqual(defaults);
    // CoTest remains enabled when legacy configuration requests otherwise; keep the in-page IP.
    await environment.getByRole("button", { name: "修改下次执行 IP", exact: true }).click();
    await fillEnvironmentAddressList(edit, ["10.99.0.4"]);
    await edit.getByRole("button", { name: "使用这些 IP", exact: true }).click();
    await configureTaskExecution(page, suite.id, runner.id, {
      concurrency: 1,
      retryLimit: 0,
      adapter: {
        enabled: false,
        suiteName: "Next IP suite",
        testName: "Next IP test",
        environmentAddresses: defaults,
      },
    });
    await other
      .locator(".page-hero")
      .getByRole("button", { name: "立即执行", exact: true })
      .click();
    await expect(run.getByRole("region", { name: "本次执行环境" })).toContainText("10.99.0.4");
    await refreshRunnerHeartbeat(other, runner);
    const legacyConfigurationResponse = other.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/run-batches",
    );
    await run.getByRole("button", { name: "确认并开始执行", exact: true }).click();
    const legacyConfiguration = await legacyConfigurationResponse;
    expect(legacyConfiguration.status()).toBe(201);
    expect(legacyConfiguration.request().postDataJSON()).toEqual({
      suiteId: suite.id,
      delaySeconds: 0,
      environmentAddresses: ["10.99.0.4"],
    });
    const legacyConfigurationClaim = await claimDeletionAttempt(other, runner);
    expect(legacyConfigurationClaim.assignment.executionSpec.adapter?.environmentAddress).toBe(
      "10.99.0.4",
    );
    await uploadDeletionLog(other, runner, legacyConfigurationClaim, "CoTest remains enabled.\n");
    await completeDeletionAttempt(other, runner, legacyConfigurationClaim, "succeeded");
  } finally {
    await context.close();
  }
});

test("reexecuting a task from execution details uses the source batch environment", async ({
  page,
}, testInfo) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("reexecute-environment");
  const project = await createProject(page, suffix);
  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  const className = `example.ReexecuteEnvironment${Date.now()}Test`;
  await importJar(page, project, `${suffix}.jar`, className, ["verify"]);
  const definition = await findVersionCase(
    page,
    project.id,
    project.versionId,
    project.stageId,
    className,
  );
  const suite = await createVersionSuite(
    page,
    project.id,
    project.versionId,
    `批次环境复用 · ${suffix}`,
    definition.id,
  );
  const runner = await registerRunner(page, suffix);
  const adapter = {
    enabled: true,
    suiteName: "Batch environment suite",
    testName: "Batch environment test",
    environmentAddresses: ["10.0.0.21"],
  };
  await configureTaskExecution(page, suite.id, runner.id, { concurrency: 1, adapter });
  const sourceAddresses = ["10.99.0.1", "2001:db8:85a3:8d3:1319:8a2e:370:7348"];
  const source = await browserJson<{ id: string }>(page, "/api/v1/run-batches", {
    method: "POST",
    body: { suiteId: suite.id, environmentAddresses: sourceAddresses, concurrency: 2 },
  });
  expect(source.status, JSON.stringify(source.body)).toBe(201);
  const sourceClaim = await claimDeletionAttempt(page, runner);
  expect(sourceAddresses).toContain(
    sourceClaim.assignment.executionSpec.adapter?.environmentAddress,
  );
  await uploadDeletionLog(page, runner, sourceClaim, "Source batch environment\n");
  await completeDeletionAttempt(page, runner, sourceClaim, "succeeded");

  const newDefaults = ["10.0.0.22"];
  await configureTaskExecution(page, suite.id, runner.id, {
    adapter: { ...adapter, environmentAddresses: newDefaults },
  });
  const sourcePath = `/run-batches/${source.body.id}`;
  await page.goto(sourcePath);
  const action = page.getByRole("button", { name: "再次执行", exact: true });
  const environment = page.getByRole("region", { name: "本次执行环境", exact: true });
  for (const address of sourceAddresses) await expect(environment).toContainText(address);
  await expect(action).toBeEnabled({ timeout: 20_000 });
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await action.scrollIntoViewIfNeeded();
    await expectUiIntegrity(page);
    await page.screenshot({
      path: testInfo.outputPath(`reexecute-environment-${width}.png`),
      animations: "disabled",
    });
  }

  const newBatchResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/v1/run-batches",
  );
  await action.click();
  const response = await newBatchResponse;
  expect(response.status(), await response.text()).toBe(201);
  const rerun = (await response.json()) as { id: string };
  expect(rerun.id).not.toBe(source.body.id);
  await expect(page).toHaveURL((url) => url.pathname === `/run-batches/${rerun.id}`);
  const rerunSummary = await browserJson(page, `/api/v1/run-batches/${rerun.id}?view=summary`);
  expect(rerunSummary.status).toBe(200);
  expect(rerunSummary.body).toMatchObject({
    environmentAddresses: sourceAddresses,
    policy: { concurrency: 1 },
  });
  for (const address of sourceAddresses) await expect(environment).toContainText(address);
  const rerunClaim = await claimDeletionAttempt(page, runner);
  expect(rerunClaim.assignment.executionSpec.batchId).toBe(rerun.id);
  expect(sourceAddresses).toContain(
    rerunClaim.assignment.executionSpec.adapter?.environmentAddress,
  );
  await uploadDeletionLog(page, runner, rerunClaim, "Reused source batch environment\n");
  await completeDeletionAttempt(page, runner, rerunClaim, "succeeded");

  const task = await browserJson(page, `/api/v1/case-suites/${suite.id}?view=summary`);
  expect(task.body).toMatchObject({ policy: { adapter: { environmentAddresses: newDefaults } } });

  await clearHistoricalBatchEnvironment(page, source.body.id);
  const historical = await browserJson(page, "/api/v1/run-batches", {
    method: "POST",
    body: { suiteId: suite.id, environmentSourceBatchId: source.body.id, delaySeconds: 3600 },
  });
  expect(historical.status, JSON.stringify(historical.body)).toBe(201);
  expect(historical.body).toMatchObject({ environmentAddresses: newDefaults });
});

test("task list and detail execution shortcuts submit the selected task through preflight with per-run concurrency", async ({
  page,
}, testInfo) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("task-execution-shortcut");
  const project = await createProject(page, suffix);
  const className = `example.ExecutionShortcut${Date.now()}Test`;
  const secondClassName = className.replace(/Test$/u, "SecondTest");
  await importJar(
    page,
    project,
    `${suffix}.jar`,
    className,
    ["verify"],
    [{ className: secondClassName, methodNames: ["verify"] }],
  );
  const definition = await findVersionCase(
    page,
    project.id,
    project.versionId,
    project.stageId,
    className,
  );
  const secondDefinition = await findVersionCase(
    page,
    project.id,
    project.versionId,
    project.stageId,
    secondClassName,
  );
  const runner = await registerRunner(page, suffix);
  const suites: Array<{ id: string; name: string }> = [];
  for (const name of ["立即执行 · 列表验证", "立即执行 · 详情验证"]) {
    const suite = await createVersionSuite(
      page,
      project.id,
      project.versionId,
      name,
      definition.id,
    );
    expect(
      (
        await browserJson(page, `/api/v1/case-suites/${suite.id}/cases`, {
          method: "POST",
          body: { caseDefinitionIds: [secondDefinition.id], remark: "验证两例的并发派发" },
        })
      ).status,
    ).toBe(200);
    await configureTaskExecution(page, suite.id, runner.id, {
      concurrency: 2,
      retryLimit: 0,
      adapter: { enabled: false, suiteName: "", testName: "", environmentAddresses: [] },
    });
    suites.push({ ...suite, name });
  }
  const [listSuite, detailSuite] = suites;
  for (const { suite, path } of [
    { suite: listSuite!, path: "/case-suites" },
    { suite: detailSuite!, path: `/case-suites/${detailSuite!.id}` },
  ]) {
    await page.goto(path);
    const trigger =
      path === "/case-suites"
        ? page.getByRole("article", { name: `任务 ${suite.name}`, exact: true })
        : page.locator(".page-hero");
    await trigger.getByRole("button", { name: "立即执行", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "开始执行", exact: true });
    await expect(dialog.locator('select[aria-label="执行用例任务"]')).toHaveValue(suite.id);
    await expect(dialog.locator(".execution-config-summary")).toContainText(runner.name);
    const concurrencyField = dialog.getByRole("textbox", { name: "本次执行并发", exact: true });
    const confirm = dialog.getByRole("button", { name: "确认并开始执行", exact: true });
    await expect(concurrencyField).toHaveValue("");
    await expect(concurrencyField).toHaveAttribute("placeholder", "任务默认 2");
    const override = suite.id === listSuite!.id;
    if (override) {
      await concurrencyField.fill("1.5");
      await expect(confirm).toBeDisabled();
      await expect(concurrencyField).toHaveAttribute("aria-invalid", "true");
      await concurrencyField.fill("1");
      for (const width of [1024, 1536]) {
        await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await concurrencyField.scrollIntoViewIfNeeded();
        await expectHorizontalIntegrity(dialog);
        await expectUiIntegrity(page);
        await captureUi(page, `task-run-concurrency-${width}`);
      }
    }
    const requestBody = {
      suiteId: suite.id,
      delaySeconds: 0,
      ...(override ? { concurrency: 1 } : {}),
    };
    const preflightResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/run-batches/preflight",
    );
    const createdResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/run-batches",
    );
    await refreshRunnerHeartbeat(page, runner);
    await confirm.click();
    const preflight = await preflightResponse;
    expect(preflight.status()).toBe(200);
    expect(preflight.request().postDataJSON()).toEqual(requestBody);
    const created = await createdResponse;
    expect(created.status()).toBe(201);
    expect(created.request().postDataJSON()).toEqual(requestBody);
    const batch = (await created.json()) as { id: string; status: string };
    expect(batch.status).toBe("queued");
    await expect(page).toHaveURL((url) => url.pathname === `/run-batches/${batch.id}`);
    // A durable worker must dispatch after acknowledgement, without another submit
    // or a connected Runner heartbeat triggering scheduling.
    const expectedConcurrency = override ? 1 : 2;
    await expect
      .poll(async () => (await browserJson(page, `/api/v1/run-batches/${batch.id}`)).body, {
        timeout: 30_000,
      })
      .toMatchObject({
        suiteId: suite.id,
        suiteName: suite.name,
        totalRuns: 2,
        assignedRuns: expectedConcurrency,
        queuedRuns: 2 - expectedConcurrency,
        selectedRunnerIds: [runner.id],
        policy: { projectVersionId: project.versionId, concurrency: expectedConcurrency },
      });
    expect(
      (await browserJson(page, `/api/v1/case-suites/${suite.id}?view=summary`)).body,
    ).toMatchObject({ policy: { concurrency: 2 } });
    const executions = await browserJson<{ items: Array<{ id: string }> }>(
      page,
      `/api/v1/run-batches?suiteId=${encodeURIComponent(suite.id)}`,
    );
    expect(executions.body.items.map(({ id }) => id)).toEqual([batch.id]);
    if (suite.id === listSuite!.id) {
      for (const width of [1024, 1536]) {
        await page.setViewportSize({ width, height: 960 });
        await page.screenshot({
          path: testInfo.outputPath(`accepted-task-${width}.png`),
          fullPage: true,
        });
      }
    }
    expect(
      (
        await browserJson(page, `/api/v1/run-batches/${batch.id}/terminate`, {
          method: "POST",
          body: { reason: "Task execution shortcut acceptance cleanup" },
        })
      ).status,
    ).toBe(200);
  }

  await test.step("Jenkins accepts the optional override and preserves legacy requests", async () => {
    const account = await browserJson<{ id: string }>(page, "/api/v1/service-accounts", {
      method: "POST",
      body: {
        name: `${suffix} Jenkins`,
        projectPermissions: { [project.id]: ["run.create"] },
      },
    });
    expect(account.status).toBe(201);
    const token = await browserJson<{ token: string }>(
      page,
      `/api/v1/service-accounts/${account.body.id}/tokens`,
      {
        method: "POST",
        body: {
          name: "concurrency-override",
          scopes: ["run.create"],
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      },
    );
    expect(token.status).toBe(201);
    const startJenkins = (concurrency?: number) =>
      page.request.post("/api/v1/jenkins/runs", {
        headers: { authorization: `Bearer ${token.body.token}` },
        data: { suiteId: listSuite!.id, delaySeconds: 3600, concurrency },
      });
    expect((await startJenkins(0)).status()).toBe(400);
    for (const concurrency of [4, undefined]) {
      const response = await startJenkins(concurrency);
      expect(response.status()).toBe(201);
      const { batchId } = (await response.json()) as { batchId: string };
      const summary = await browserJson(page, `/api/v1/run-batches/${batchId}?view=summary`);
      expect(summary.body).toMatchObject({ policy: { concurrency: concurrency ?? 2 } });
      expect(
        (
          await browserJson(page, `/api/v1/run-batches/${batchId}/terminate`, {
            method: "POST",
            body: { reason: "Jenkins concurrency fixture cleanup" },
          })
        ).status,
      ).toBe(200);
    }
  });
});

test("case detail and preview retain the last executed round of interrupted tasks with pagination and empty states", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("completed-history");
  const project = await createProject(page, suffix);
  const runner = await registerRunner(page, suffix);
  const className = `example.History${Date.now()}Test`;
  const emptyClassName = className.replace(/Test$/u, "EmptyTest");
  await importJar(
    page,
    project,
    `${suffix}.jar`,
    className,
    ["verify"],
    [{ className: emptyClassName, methodNames: ["verify"] }],
  );
  const definitions = await browserJson<{
    items: Array<{ id: string; className: string; displayName: string }>;
  }>(
    page,
    `/api/v1/case-definitions?${new URLSearchParams({ projectId: project.id, query: className })}`,
  );
  const definition = definitions.body.items.find((item) => item.className === className)!;
  const emptyDefinition = await findVersionCase(
    page,
    project.id,
    project.versionId,
    project.stageId,
    emptyClassName,
  );
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  const postgresUrl = process.env.AUTOFORGE_E2E_POSTGRES_URL;
  const fixtureLocation = {
    ...(directory ? { directory } : {}),
    ...(postgresUrl ? { postgresUrl } : {}),
  };
  const fixture = await insertCaseExecutionHistoryFixture({
    ...fixtureLocation,
    projectId: project.id,
    projectVersionId: project.versionId,
    caseId: definition.id,
    runnerId: runner.id,
  });
  await insertCaseExecutionHistoryFixture({
    ...fixtureLocation,
    projectId: project.id,
    projectVersionId: project.versionId,
    caseId: emptyDefinition.id,
    runnerId: runner.id,
    completedCount: 0,
  });
  const api = await browserJson<{ items: Array<{ runId: string }>; nextCursor?: string }>(
    page,
    `/api/v1/case-definitions/${definition.id}/executions?limit=2`,
  );
  expect(api.status).toBe(200);
  expect(api.body.items.map((item) => item.runId)).toEqual(fixture.completedRunIds.slice(0, 2));
  expect(api.body.nextCursor).toBeTruthy();
  const history = page.locator(".case-execution-history");
  const assertHistory = async (count: number) => {
    await expect(history.locator("tbody tr")).toHaveCount(count);
    await expect(history).not.toContainText(/隐藏历史|等待资源|已分配|执行中|尚未生成执行尝试/u);
    await expect(history).toContainText("TestNG 通过");
    await expect(history).toContainText("TestNG 断言失败");
    await expect(history).toContainText("执行超时");
    await expect(history).toContainText("执行已取消");
    await expect(
      history.getByRole("button", { name: "查看第 3 轮日志", exact: true }),
    ).not.toHaveCount(0);
    const lastFailure = history.locator("tbody tr").filter({ hasText: "已完成历史 47" });
    await expect(lastFailure).toContainText("第 2 轮");
    await expect(lastFailure).toContainText("TestNG 断言失败");
    await expect(lastFailure).not.toContainText("TestNG 通过");
  };
  for (const theme of ["light", "dark"]) {
    await page
      .context()
      .addCookies([{ name: "autoforge-color-mode", value: theme, url: page.url() }]);
    await page.goto(`/cases/${definition.id}`);
    await assertHistory(50);
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await history
        .locator("thead")
        .evaluate((element) =>
          element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }),
        );
      await expectUiIntegrity(page);
      await captureUi(page, `completed-history-detail-${theme}-${width}`);
    }
    await history.getByRole("button", { name: "加载更早的执行历史" }).click();
    await assertHistory(51);
    await expect(history.getByText("已显示该用例的全部执行历史。")).toBeVisible();
    await page.goto(
      `/cases?${new URLSearchParams({ projectId: project.id, projectVersionId: project.versionId, testStageId: project.stageId, query: definition.displayName })}`,
    );
    await page
      .getByRole("button", { name: `快速预览 ${definition.displayName}`, exact: true })
      .click();
    await assertHistory(50);
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await history
        .locator("thead")
        .evaluate((element) =>
          element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }),
        );
      await expectUiIntegrity(page);
      await captureUi(page, `completed-history-preview-${theme}-${width}`);
    }
    await history.getByRole("button", { name: "加载更早的执行历史" }).click();
    await assertHistory(51);
    await history.getByRole("button", { name: "查看第 1 轮日志" }).first().click();
    await expect(page.locator(".execution-log")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".execution-log")).toHaveCount(0);
  }
  await page.goto(`/cases/${emptyDefinition.id}`);
  await expect(history).toContainText("当前用例尚无执行记录。");
  await expect(history.getByRole("button", { name: "加载更早的执行历史" })).toHaveCount(0);
  await page.setViewportSize({ width: 1024, height: 768 });
  await history
    .locator("thead")
    .evaluate((element) =>
      element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }),
    );
  await captureUi(page, "completed-history-empty-1024");
});

test("task deletion preserves history, public logs, analysis and in-flight execution with reviewable confirmations", async ({
  page,
  browser,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("delete-task");
  const project = await createProject(page, suffix);
  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  const className = `example.DeleteTask${Date.now()}Test`;
  await importJar(page, project, `${suffix}.jar`, className, ["verify"]);
  const definition = await findVersionCase(
    page,
    project.id,
    project.versionId,
    project.stageId,
    className,
  );
  const name = `删除任务 ${suffix} ${"保留历史".repeat(12)}`;
  const suite = await createVersionSuite(page, project.id, project.versionId, name, definition.id);
  const runner = await registerRunner(page, suffix);
  await configureTaskExecution(page, suite.id, runner.id, {
    concurrency: 1,
    retryLimit: 0,
    adapter: { enabled: false, suiteName: "", testName: "", environmentAddresses: [] },
  });
  const completed = await createTaskRun(page, suite.id);
  const batchBeforeDeletion = await browserJson(
    page,
    `/api/v1/run-batches/${completed.id}?view=summary`,
  );
  expect(batchBeforeDeletion.body).toMatchObject({
    requestedBy: { username: E2E_ADMIN_USERNAME, source: "local" },
  });
  const completedClaim = await claimDeletionAttempt(page, runner);
  const marker = `preserved-task-log-${suffix}`;
  await uploadDeletionLog(page, runner, completedClaim, marker);
  await completeDeletionAttempt(page, runner, completedClaim, "failed");
  const share = await browserJson<{ shareUrl: string }>(
    page,
    `/api/v1/run-attempts/${completedClaim.assignment.attemptId}/log-share`,
    { method: "POST", body: {} },
  );
  expect(share.status).toBe(200);
  const analysisScope = {
    projectId: project.id,
    projectVersionId: project.versionId,
    batchId: completed.id,
  };
  expect(
    (
      await browserJson(page, "/api/v1/failure-analysis/batches", {
        method: "POST",
        body: analysisScope,
      })
    ).status,
  ).toBe(201);
  const analysisEndpoint = `/api/v1/failure-analysis/candidates?${new URLSearchParams(analysisScope)}`;
  const analysisBefore = await browserJson<{ items: unknown[] }>(page, analysisEndpoint);
  expect(analysisBefore.status).toBe(200);
  expect(analysisBefore.body.items).toHaveLength(1);
  const active = await createTaskRun(page, suite.id);
  expect(
    (
      await browserJson(page, `/api/v1/case-suites/${suite.id}/schedule`, {
        method: "PUT",
        body: {
          cronExpression: "0 9 * * *",
          timeZone: "Asia/Shanghai",
          missedRunPolicy: "skip",
          enabled: true,
        },
      })
    ).status,
  ).toBe(200);

  const card = page.getByRole("article", { name: `任务 ${name}`, exact: true });
  const trigger = () => card.getByRole("button", { name: `删除任务 ${name}`, exact: true });
  const dialog = page.getByRole("dialog", { name: "删除任务", exact: true });
  for (const theme of ["light", "dark"]) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: theme, url: new URL(page.url()).origin },
      ]);
    await page.goto("/case-suites");
    await expect(page.locator("html")).toHaveAttribute("data-color-mode", theme);
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await card.scrollIntoViewIfNeeded();
      await expect(trigger()).toBeEnabled();
      await expectUiIntegrity(page);
      await captureUi(page, `task-delete-list-${theme}-${width}`);
      await trigger().click();
      await expect(dialog).toContainText(name);
      await expect(dialog).toContainText("历史执行记录、日志、产物和分析结果都会保留");
      await expectUiIntegrity(page);
      await captureUi(page, `task-delete-confirm-${theme}-${width}`);
      if (width === 1536) await page.keyboard.press("Escape");
      else await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(trigger()).toBeFocused();
    }
  }
  expect((await browserJson(page, `/api/v1/case-suites/${suite.id}`)).status).toBe(200);
  const taskPath = `/api/v1/case-suites/${suite.id}`;
  let releaseDeletionFailure!: () => void;
  const deletionFailureGate = new Promise<void>((resolve) => {
    releaseDeletionFailure = resolve;
  });
  await page.route(`**${taskPath}`, async (route) => {
    if (route.request().method() === "DELETE") {
      await deletionFailureGate;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "UNAVAILABLE", message: "暂时无法删除，请重试。" } }),
      });
    } else await route.continue();
  });
  await trigger().click();
  try {
    await dialog.getByRole("button", { name: "确认删除", exact: true }).click();
    await expect(dialog.getByRole("button", { name: /确认删除/u })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "取消", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
  } finally {
    releaseDeletionFailure();
  }
  await expect(dialog.getByRole("alert")).toContainText("暂时无法删除");
  await expect(dialog.getByRole("button", { name: "确认删除" })).toBeEnabled();
  await expectUiIntegrity(page);
  await captureUi(page, "task-delete-failed-1536");
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await page.unroute(`**${taskPath}`);

  await trigger().click();
  const beforeUpdate = await browserJson<{ revision: number }>(page, taskPath);
  expect(
    (
      await browserJson(page, taskPath, {
        method: "PATCH",
        body: {
          description: "Concurrent saved edit",
          expectedRevision: beforeUpdate.body.revision,
        },
      })
    ).status,
  ).toBe(200);
  await dialog.getByRole("button", { name: "确认删除", exact: true }).click();
  const conflict = page.getByRole("dialog", { name: "用例任务已被其他人修改", exact: true });
  await expect(conflict).toBeVisible();
  await page.mouse.move(0, 0);
  await expectUiIntegrity(page);
  await captureUi(page, "task-delete-conflict-1536");
  await conflict.getByRole("button", { name: "重新加载最新内容", exact: true }).click();
  await expect(card).toContainText("Concurrent saved edit");
  const activeClaim = await claimDeletionAttempt(page, runner);
  await trigger().click();
  const deletion = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" && new URL(response.url()).pathname === taskPath,
  );
  await dialog.getByRole("button", { name: "确认删除", exact: true }).click();
  expect((await deletion).status()).toBe(204);
  await expect(card).toHaveCount(0);
  await page.reload();
  await expect(card).toHaveCount(0);
  expect((await browserJson(page, taskPath)).status).toBe(404);
  expect((await browserJson(page, `${taskPath}/schedule`)).status).toBe(404);
  expect(
    (
      await browserJson(page, "/api/v1/run-batches", {
        method: "POST",
        body: { suiteId: suite.id },
      })
    ).status,
  ).toBe(404);
  expect((await browserJson(page, `/api/v1/case-definitions/${definition.id}`)).status).toBe(200);
  const analysisAfter = await browserJson(page, analysisEndpoint);
  expect(analysisAfter.status).toBe(200);
  expect(analysisAfter.body).toEqual(analysisBefore.body);

  // A previously claimed assignment continues to accept logs and completion after task deletion.
  await uploadDeletionLog(page, runner, activeClaim, "after-task-deletion");
  await completeDeletionAttempt(page, runner, activeClaim, "succeeded");
  const finished = await browserJson<{ status: string }>(
    page,
    `/api/v1/run-batches/${active.id}?view=summary`,
  );
  expect(finished.body.status).toBe("succeeded");
  const logs = await browserJson<{ items: Array<{ content: string }> }>(
    page,
    `/api/v1/run-attempts/${completedClaim.assignment.attemptId}/logs?stream=stdout`,
  );
  expect(logs.status).toBe(200);
  expect(logs.body.items.map((chunk) => chunk.content).join("")).toContain(marker);
  const exportedLogUrls: string[] = [];
  for (const template of ["results", "failure-analysis"]) {
    const exported = await page.request.get(
      `/api/v1/run-batches/${completed.id}/export?scope=final&template=${template}&outcomes=failed`,
    );
    expect(exported.status(), exported.ok() ? undefined : await exported.text()).toBe(200);
    const files = unzipSync(new Uint8Array(await exported.body()));
    const worksheet = new TextDecoder().decode(files["xl/worksheets/sheet1.xml"]);
    const strings = new TextDecoder().decode(
      files["xl/sharedStrings.xml"] ?? files["xl/worksheets/sheet1.xml"],
    );
    expect(strings).toContain(className);
    expect(worksheet).toContain('row r="2"');
    const relationships = new TextDecoder().decode(files["xl/worksheets/_rels/sheet1.xml.rels"]);
    const logUrl = relationships.match(
      /Target="([^"]+\/CaseLog\?ExecutionId=[A-Za-z0-9_-]+)"/u,
    )?.[1];
    expect(logUrl).toBeDefined();
    exportedLogUrls.push(logUrl!);
  }
  const anonymous = await browser.newPage();
  for (const logUrl of [new URL(share.body.shareUrl, page.url()).toString(), ...exportedLogUrls]) {
    await anonymous.goto(logUrl);
    await expect(anonymous.locator(".execution-log")).toContainText(marker);
  }
  await anonymous.close();
  await page.goto(`/run-batches/${completed.id}`);
  await expect(page.locator(".execution-batch-initiator")).toContainText(
    `拉起人：${E2E_ADMIN_USERNAME}`,
  );
  await expect(page.getByRole("button", { name: "再次执行", exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "批次操作", exact: true })).toContainText(
    "本批次的执行记录与配置快照已保留",
  );
  await expect(
    page.getByRole("button", { name: "以未通过用例创建任务", exact: true }),
  ).toBeVisible();
  for (const theme of ["light", "dark"]) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: theme, url: new URL(page.url()).origin },
      ]);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-color-mode", theme);
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page.getByRole("region", { name: "批次操作", exact: true }).scrollIntoViewIfNeeded();
      await expectUiIntegrity(page);
      await captureUi(page, `task-delete-preserved-execution-${theme}-${width}`);
    }
  }
  await page.getByRole("button", { name: "以未通过用例创建任务", exact: true }).click();
  const copyDialog = page.getByRole("dialog", { name: "以未通过用例创建任务", exact: true });
  const copiedResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith(`/run-batches/${completed.id}/failure-case-suite`),
  );
  await copyDialog.getByRole("button", { name: "创建任务", exact: true }).click();
  const copied = await copiedResponse;
  expect(copied.status()).toBe(201);
  const recreated = (await copied.json()) as {
    id: string;
    caseCount: number;
    policy: { concurrency: number };
  };
  expect(recreated).toMatchObject({ caseCount: 1, policy: { concurrency: 1 } });
  await expect(page).toHaveURL((url) => url.pathname === `/case-suites/${recreated.id}`);
  await page.goto(`/case-suites/${suite.id}`);
  await expect(page.getByRole("heading", { name: "页面不存在", exact: true })).toBeVisible();

  // Exercise deletion from the details of a newly created, never-executed task as well.
  const emptyName = `空任务 ${suffix}`;
  const empty = await browserJson<{ id: string }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: { projectId: project.id, projectVersionId: project.versionId, name: emptyName },
  });
  expect(empty.status).toBe(201);
  for (const theme of ["light", "dark"]) {
    await page
      .context()
      .addCookies([
        { name: "autoforge-color-mode", value: theme, url: new URL(page.url()).origin },
      ]);
    await page.goto(`/case-suites/${empty.body.id}`);
    await expect(page.locator("html")).toHaveAttribute("data-color-mode", theme);
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      const detailAction = page.getByRole("button", { name: `删除任务 ${emptyName}`, exact: true });
      await detailAction.scrollIntoViewIfNeeded();
      await expect(detailAction).toBeEnabled();
      await expectUiIntegrity(page);
      await captureUi(page, `task-delete-detail-${theme}-${width}`);
    }
  }
  await page.getByRole("button", { name: `删除任务 ${emptyName}`, exact: true }).click();
  await dialog.getByRole("button", { name: "确认删除", exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/case-suites");
  await expect(page.getByRole("article", { name: `任务 ${emptyName}`, exact: true })).toHaveCount(
    0,
  );
  expect((await browserJson(page, `/api/v1/case-suites/${empty.body.id}`)).status).toBe(404);
});

test("newly created tasks can be deleted immediately without reappearing after refresh", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("delete-new-task");
  const project = await createProject(page, suffix);
  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  await page.goto("/case-suites");
  await page.getByRole("button", { name: "创建任务", exact: true }).click();
  const creationDialog = page.getByRole("dialog", { name: "创建用例任务", exact: true });
  await creationDialog.getByLabel("任务名称", { exact: true }).fill(suffix);
  const creationResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/v1/case-suites",
  );
  await creationDialog.getByRole("button", { name: "创建任务", exact: true }).click();
  const created = await creationResponse;
  expect(created.status()).toBe(201);
  const suite = (await created.json()) as { id: string };
  const card = page.getByRole("article", { name: `任务 ${suffix}`, exact: true });
  await card.getByRole("button", { name: `删除任务 ${suffix}`, exact: true }).click();
  await page
    .getByRole("dialog", { name: "删除任务", exact: true })
    .getByRole("button", { name: "确认删除", exact: true })
    .click();
  await expect(card).toHaveCount(0);
  await page.reload();
  await expect(card).toHaveCount(0);
  expect((await browserJson(page, `/api/v1/case-suites/${suite.id}`)).status).toBe(404);
});

type DeletionClaim = ClaimAssignmentsResponse["assignments"][number];
type DeletionRunner = { id: string; credential: string };

async function clearHistoricalBatchEnvironment(page: Page, batchId: string): Promise<void> {
  const batch = await browserJson<{ policy: Record<string, unknown> }>(
    page,
    `/api/v1/run-batches/${batchId}`,
  );
  expect(batch.status).toBe(200);
  const postgresUrl = process.env.AUTOFORGE_E2E_POSTGRES_URL;
  const database = await openHistoryFixtureConnection(
    postgresUrl ? { postgresUrl } : { directory: process.env.AUTOFORGE_E2E_DATA_DIR },
  );
  try {
    await database.execute(
      "UPDATE run_batches SET policy_json=?, adapter_runtime_json=NULL WHERE id=?",
      [JSON.stringify({ ...batch.body.policy, environmentAddresses: [] }), batchId],
    );
  } finally {
    await database.close();
  }
}

async function claimDeletionAttempt(page: Page, runner: DeletionRunner): Promise<DeletionClaim> {
  let claim: DeletionClaim | undefined;
  await expect
    .poll(
      async () => {
        const response = await page.request.post(`/api/v1/runner-agents/${runner.id}/claims`, {
          headers: { authorization: `Bearer ${runner.credential}` },
          data: {
            schemaVersion: 1,
            requestId: uniqueName("delete-claim"),
            availableSlots: 1,
            waitSeconds: 0,
            labels: ["linux", "java", "testng"],
            capabilities: lifecycleRunnerCapabilities,
          },
        });
        expect(response.status()).toBe(200);
        claim = ((await response.json()) as { assignments: DeletionClaim[] }).assignments[0];
        return Boolean(claim);
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  return claim!;
}

async function uploadDeletionLog(
  page: Page,
  runner: DeletionRunner,
  claim: DeletionClaim,
  content: string,
): Promise<void> {
  const response = await page.request.post(
    `/api/v1/run-attempts/${claim.assignment.attemptId}/logs`,
    {
      headers: { authorization: `Bearer ${runner.credential}`, "x-autoforge-runner-id": runner.id },
      data: {
        schemaVersion: 1,
        requestId: uniqueName("delete-log"),
        leaseToken: claim.lease.token,
        chunks: [{ stream: "stdout", sequence: 0, content, recordedAt: new Date().toISOString() }],
      },
    },
  );
  expect(response.status()).toBe(200);
}

async function completeDeletionAttempt(
  page: Page,
  runner: DeletionRunner,
  claim: DeletionClaim,
  status: "succeeded" | "failed",
): Promise<void> {
  const response = await page.request.post(
    `/api/v1/run-attempts/${claim.assignment.attemptId}/complete`,
    {
      headers: { authorization: `Bearer ${runner.credential}`, "x-autoforge-runner-id": runner.id },
      data: {
        schemaVersion: 1,
        completionId: uniqueName("delete-complete"),
        leaseToken: claim.lease.token,
        result: {
          status,
          resultCode: status === "succeeded" ? "TESTNG_SUCCEEDED" : "TESTNG_ASSERTIONS_FAILED",
          summary: status,
          durationMs: 100,
          logWatermarks: { stdout: 0, stderr: -1, agent: -1 },
          artifacts: [],
        },
      },
    },
  );
  expect(response.status()).toBe(200);
}

test("personal task pins persist across browsers, sort naturally and recover after failed changes", async ({
  page,
  browser,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("task-pins");
  const project = await createProject(page, suffix);
  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  const tasks = new Map<
    string,
    { id: string; revision: number; version: number; updatedAt: string }
  >();
  for (const name of ["任务 10", "任务 2", "任务 1"]) {
    const created = await browserJson<{
      id: string;
      revision: number;
      version: number;
      updatedAt: string;
    }>(page, "/api/v1/case-suites", {
      method: "POST",
      body: { projectId: project.id, projectVersionId: project.versionId, name },
    });
    expect(created.status).toBe(201);
    tasks.set(name, created.body);
  }
  await page.goto("/case-suites");
  const titles = page.locator(".suite-list .suite-title-line > strong");
  const pin = (name: string) => page.getByRole("checkbox", { name: `置顶 ${name}`, exact: true });
  await expect(titles).toHaveText(["任务 1", "任务 2", "任务 10"]);
  await pin("任务 10").check();
  await expect(titles).toHaveText(["任务 10", "任务 1", "任务 2"]);
  await expect(pin("任务 2")).toBeEnabled();
  await pin("任务 2").check();
  await expect(titles).toHaveText(["任务 2", "任务 10", "任务 1"]);
  await expect(pin("任务 2")).toBeEnabled();
  await page.reload();
  await expect(titles).toHaveText(["任务 2", "任务 10", "任务 1"]);
  await expect(pin("任务 2")).toBeChecked();

  // A new browser context has no local preferences; persistence comes from the user's account.
  const otherContext = await browser.newContext();
  try {
    await otherContext.addCookies(await page.context().cookies());
    const otherPage = await otherContext.newPage();
    await otherPage.goto(new URL("/case-suites", page.url()).toString());
    await expect(otherPage.locator(".suite-list .suite-title-line > strong")).toHaveText([
      "任务 2",
      "任务 10",
      "任务 1",
    ]);
    await expect(
      otherPage.getByRole("checkbox", { name: "置顶 任务 10", exact: true }),
    ).toBeChecked();
  } finally {
    await otherContext.close();
  }

  const readerName = uniqueName("task-pin-reader");
  const readerPassword = "TaskReader!Password123";
  const reader = await browserJson<{ id: string }>(page, "/api/v1/users", {
    method: "POST",
    body: {
      username: readerName,
      displayName: readerName,
      password: readerPassword,
      forcePasswordChange: false,
    },
  });
  expect(reader.status).toBe(201);
  const role = await browserJson<{ id: string }>(page, "/api/v1/roles", {
    method: "POST",
    body: {
      key: uniqueName("task-pin-reader-role"),
      name: "任务只读与个人置顶",
      scope: "project",
      permissions: ["project.read", "case_suite.read"],
    },
  });
  expect(role.status).toBe(201);
  expect(
    (
      await browserJson(page, `/api/v1/users/${reader.body.id}/project-roles`, {
        method: "POST",
        body: { projectId: project.id, roleId: role.body.id },
      })
    ).status,
  ).toBe(204);
  const readerContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const readerPage = await readerContext.newPage();
    await login(readerPage, readerName, readerPassword);
    await selectProjectContext(readerPage, project.id, project.versionId, project.stageId);
    await readerPage.goto("/case-suites");
    const readerPin = readerPage.getByRole("checkbox", { name: "置顶 任务 10", exact: true });
    await expect(readerPin).not.toBeChecked();
    await expect(readerPage.getByRole("button", { name: "创建任务", exact: true })).toHaveCount(0);
    await readerPin.check();
    await expect(readerPin).toBeEnabled();
    await readerPage.reload();
    await expect(readerPage.locator(".suite-list .suite-title-line > strong")).toHaveText([
      "任务 10",
      "任务 1",
      "任务 2",
    ]);
    await expect(
      readerPage.getByRole("checkbox", { name: "置顶 任务 2", exact: true }),
    ).not.toBeChecked();
    await expect(readerPage.getByRole("button", { name: "立即执行", exact: true })).toHaveCount(0);
    await readerPage.getByRole("link", { name: /任务 10/u }).click();
    await expect(readerPage).toHaveURL((url) => /^\/case-suites\/[^/]+$/u.test(url.pathname));
    await expect(readerPage.getByRole("button", { name: "立即执行", exact: true })).toHaveCount(0);
  } finally {
    await readerContext.close();
  }
  await page.reload();
  await expect(titles).toHaveText(["任务 2", "任务 10", "任务 1"]);

  await page.getByRole("button", { name: "创建任务", exact: true }).click();
  const create = page.getByRole("dialog", { name: "创建用例任务", exact: true });
  await create.getByLabel("任务名称", { exact: true }).fill("任务 100");
  await create.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(create).toHaveCount(0);
  await expect(titles).toHaveText(["任务 2", "任务 10", "任务 100", "任务 1"]);
  for (const theme of ["light", "dark"]) {
    if (theme === "dark")
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      const card = page.getByRole("article", { name: "任务 任务 2", exact: true });
      await expectHorizontalIntegrity(card.locator(".suite-card-actions"));
      await captureUi(page, `task-pins-${theme}-${width}`);
    }
  }
  const original = tasks.get("任务 10")!;
  const summary = await browserJson<{ revision: number; version: number; updatedAt: string }>(
    page,
    `/api/v1/case-suites/${original.id}?view=summary`,
  );
  expect(summary.status).toBe(200);
  expect(summary.body).toMatchObject({
    revision: original.revision,
    version: original.version,
    updatedAt: original.updatedAt,
  });
  await page.route(
    `**/api/v1/case-suites/${original.id}/pin`,
    (route) =>
      route.fulfill({
        status: 503,
        json: {
          error: {
            code: "PLATFORM_BUSY",
            message: "置顶保存暂时不可用，请重试。",
            requestId: "pin-change",
          },
        },
      }),
    { times: 1 },
  );
  await pin("任务 10").uncheck();
  await expect(page.getByRole("region", { name: "用例任务列表" }).getByRole("alert")).toContainText(
    "置顶保存暂时不可用",
  );
  await expect(pin("任务 10")).toBeEnabled();
  await expect(pin("任务 10")).toBeChecked();
  await expect(titles).toHaveText(["任务 2", "任务 10", "任务 100", "任务 1"]);
  let releaseSave: () => void = () => {};
  const saveGate = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  await page.route(
    `**/api/v1/case-suites/${original.id}/pin`,
    async (route) => {
      await saveGate;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await pin("任务 10").uncheck();
    await expect(titles).toHaveText(["任务 2", "任务 100", "任务 1", "任务 10"]);
    await expect(pin("任务 10")).toBeDisabled();
  } finally {
    releaseSave();
  }
  await expect(pin("任务 2")).toBeEnabled();
  await pin("任务 2").focus();
  const unpinResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/v1/case-suites/${tasks.get("任务 2")!.id}/pin`,
  );
  await pin("任务 2").press("Space");
  expect((await unpinResponse).status()).toBe(200);
  await expect(pin("任务 2")).toBeEnabled();
  await expect(pin("任务 2")).not.toBeChecked();
  await expect(titles).toHaveText(["任务 100", "任务 1", "任务 2", "任务 10"]);
  await page.reload();
  await expect(titles).toHaveText(["任务 100", "任务 1", "任务 2", "任务 10"]);
});

test("task adapter names default to project, version and stage without replacing saved names", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("adapter-defaults");
  const project = await createProject(page, suffix);
  const stage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${project.id}/versions/${project.versionId}/stages`,
    { method: "POST", body: { name: "SIT", description: "Adapter default scope" } },
  );
  expect(stage.status).toBe(201);
  const versionWithoutStage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${project.id}/versions`,
    { method: "POST", body: { name: "2.0" } },
  );
  expect(versionWithoutStage.status).toBe(201);
  await selectProjectContext(page, project.id, project.versionId, stage.body.id);
  await page.goto("/case-suites");
  await page.getByRole("button", { name: "创建任务", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "创建用例任务", exact: true });
  await expect(dialog.getByLabel("使用 CoTest TestNG Adapter")).toHaveCount(0);
  await expect(dialog.getByLabel("TestNG Suite Name", { exact: true })).toHaveValue(project.name);
  await expect(dialog.getByLabel("TestNG Test Name", { exact: true })).toHaveValue(
    "Lifecycle version - SIT",
  );
  await dialog.getByLabel("任务名称", { exact: true }).fill(`Adapter defaults ${suffix}`);
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await dialog.getByLabel("TestNG Test Name", { exact: true }).scrollIntoViewIfNeeded();
    await expectUiIntegrity(page);
    await captureUi(page, `adapter-defaults-create-${width}`);
  }
  const createdResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/v1/case-suites",
  );
  await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
  const created = await createdResponse;
  expect(created.status()).toBe(201);
  const suite = (await created.json()) as {
    id: string;
    policy: { adapter: { suiteName: string; testName: string } };
  };
  expect(suite.policy.adapter).toMatchObject({
    enabled: true,
    suiteName: project.name,
    testName: "Lifecycle version - SIT",
  });
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(dialog.getByLabel("使用 CoTest TestNG Adapter")).toHaveCount(0);

  await dialog.getByLabel("任务名称", { exact: true }).fill(`Direct execution ${suffix}`);
  const directCreated = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/v1/case-suites",
  );
  await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
  const directResponse = await directCreated;
  expect(directResponse.status()).toBe(201);
  const directSuite = (await directResponse.json()) as {
    id: string;
    policy: { adapter: { enabled: boolean } };
  };
  expect(directSuite.policy.adapter.enabled).toBe(true);
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(dialog.getByLabel("使用 CoTest TestNG Adapter")).toHaveCount(0);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  const directCopy = await browserJson<{ id: string; policy: { adapter: { enabled: boolean } } }>(
    page,
    `/api/v1/case-suites/${directSuite.id}/copy`,
    { method: "POST", body: { name: `Direct copy ${suffix}`, includeCases: false } },
  );
  expect(directCopy.status).toBe(201);
  expect(directCopy.body.policy.adapter.enabled).toBe(true);
  await page.goto(`/case-suites/${directCopy.body.id}`);
  await expect(page.locator('input[name="adapterEnabled"]')).toHaveCount(0);
  const runner = await registerRunner(page, suffix);
  await configureTaskExecution(page, suite.id, runner.id);

  // A saved task keeps its own version and names even if the top bar points elsewhere.
  await selectProjectContext(page, project.id, versionWithoutStage.body.id);
  await page.goto(`/case-suites/${suite.id}`);
  await expect(page.getByLabel("Adapter Suite Name", { exact: true })).toHaveValue(project.name);
  await expect(page.getByLabel("Adapter Test Name", { exact: true })).toHaveValue(
    "Lifecycle version - SIT",
  );
  await page.getByLabel("Adapter Suite Name", { exact: true }).fill("Custom suite");
  await page.getByLabel("Adapter Test Name", { exact: true }).fill("Custom test");
  await page.locator('select[name="projectVersionId"]').selectOption(versionWithoutStage.body.id);
  await expect(page.getByLabel("Adapter Test Name", { exact: true })).toHaveValue("Custom test");
  await page.locator('select[name="projectVersionId"]').selectOption(project.versionId);
  await page.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(page.locator(".toast-viewport").getByRole("status")).toContainText("用例任务已更新");
  await page.reload();
  await expect(page.getByLabel("Adapter Suite Name", { exact: true })).toHaveValue("Custom suite");
  await expect(page.getByLabel("Adapter Test Name", { exact: true })).toHaveValue("Custom test");
  const copy = await browserJson<{ id: string }>(page, `/api/v1/case-suites/${suite.id}/copy`, {
    method: "POST",
    body: { name: `Adapter copy ${suffix}`, includeCases: false },
  });
  expect(copy.status).toBe(201);
  await page.goto(`/case-suites/${copy.body.id}`);
  await expect(page.getByLabel("Adapter Suite Name", { exact: true })).toHaveValue("Custom suite");
  await expect(page.getByLabel("Adapter Test Name", { exact: true })).toHaveValue("Custom test");

  // Older tasks created without adapter names get defaults in the editor, persisted on save.
  const legacy = await browserJson<{ id: string }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: {
      projectId: project.id,
      projectVersionId: project.versionId,
      name: `Legacy adapter ${suffix}`,
    },
  });
  expect(legacy.status).toBe(201);
  await configureTaskExecution(page, legacy.body.id, runner.id, {
    adapter: { enabled: true, suiteName: "", testName: "", environmentAddresses: ["10.0.0.21"] },
  });
  await selectProjectContext(page, project.id, project.versionId, stage.body.id);
  await page.goto(`/case-suites/${legacy.body.id}`);
  await expect(page.getByText("任务配置有未保存的修改", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Adapter Suite Name", { exact: true })).toHaveValue(project.name);
  await expect(page.getByLabel("Adapter Test Name", { exact: true })).toHaveValue(
    "Lifecycle version - SIT",
  );
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await page.getByLabel("Adapter Test Name", { exact: true }).scrollIntoViewIfNeeded();
    await expectUiIntegrity(page);
    await captureUi(page, `adapter-defaults-edit-${width}`);
  }
  await page.locator('select[name="projectVersionId"]').selectOption(versionWithoutStage.body.id);
  await expect(page.getByLabel("Adapter Test Name", { exact: true })).toHaveValue("2.0");
  await page.locator('select[name="projectVersionId"]').selectOption(project.versionId);
  await expect(page.getByLabel("Adapter Test Name", { exact: true })).toHaveValue(
    "Lifecycle version - SIT",
  );
  await page.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(page.locator(".toast-viewport").getByRole("status")).toContainText("用例任务已更新");
  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  await page.reload();
  await expect(page.getByLabel("Adapter Test Name", { exact: true })).toHaveValue(
    "Lifecycle version - SIT",
  );

  await page.goto("/case-suites");
  await page.getByRole("button", { name: "创建任务", exact: true }).click();

  await expect(dialog.getByLabel("TestNG Suite Name", { exact: true })).toHaveValue(project.name);
  await expect(dialog.getByLabel("TestNG Test Name", { exact: true })).toHaveValue(
    "Lifecycle version - Lifecycle stage",
  );
});

test("tasks and execution history follow the selected project version", async ({ page }) => {
  test.setTimeout(240_000);
  await ensureAdministrator(page);
  const suffix = uniqueName("version-scoped-suite");
  const project = await createProject(page, suffix);
  const secondVersion = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${encodeURIComponent(project.id)}/versions`,
    { method: "POST", body: { name: "Lifecycle version 2" } },
  );
  expect(secondVersion.status).toBe(201);
  const secondStage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${encodeURIComponent(project.id)}/versions/${encodeURIComponent(secondVersion.body.id)}/stages`,
    { method: "POST", body: { name: "Lifecycle stage 2", description: "Version scope" } },
  );
  expect(secondStage.status).toBe(201);

  const firstClassName = `com.example.VersionOne${Date.now()}Test`;
  const unassignedClassName = firstClassName.replace(/Test$/u, "UnassignedTest");
  await importJar(
    page,
    project,
    `${suffix}-one.jar`,
    firstClassName,
    ["versionOne"],
    [{ className: unassignedClassName, methodNames: ["notYetInTask"] }],
  );
  await selectProjectContext(page, project.id, secondVersion.body.id, secondStage.body.id);
  const secondProjectContext = {
    ...project,
    versionId: secondVersion.body.id,
    stageId: secondStage.body.id,
  };
  const secondClassName = `com.example.VersionTwo${Date.now()}Test`;
  await importJar(page, secondProjectContext, `${suffix}-two.jar`, secondClassName, ["versionTwo"]);

  const firstDefinition = await findVersionCase(
    page,
    project.id,
    project.versionId,
    project.stageId,
    firstClassName,
  );
  const secondDefinition = await findVersionCase(
    page,
    project.id,
    secondVersion.body.id,
    secondStage.body.id,
    secondClassName,
  );
  const firstSuiteName = `Version one suite ${suffix}`;
  const secondSuiteName = `Version two suite ${suffix}`;
  const firstSuite = await createVersionSuite(
    page,
    project.id,
    project.versionId,
    firstSuiteName,
    firstDefinition.id,
  );
  const secondSuite = await createVersionSuite(
    page,
    project.id,
    secondVersion.body.id,
    secondSuiteName,
    secondDefinition.id,
  );
  const crossVersionAdd = await browserJson<{ error?: { code?: string } }>(
    page,
    `/api/v1/case-suites/${encodeURIComponent(firstSuite.id)}/cases`,
    {
      method: "POST",
      body: { caseDefinitionIds: [secondDefinition.id], remark: "准备任务验证数据" },
    },
  );
  expect(crossVersionAdd.status).toBe(400);
  expect(crossVersionAdd.body.error?.code).toBe("CASE_DEFINITION_VERSION_MISMATCH");

  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  await page.goto("/cases");
  await page.locator('select[aria-label="目标用例任务"]').selectOption(firstSuite.id);
  await page.getByRole("button", { name: "筛选未加入" }).click();
  await expect(page.getByLabel(`选择 ${unassignedClassName.split(".").at(-1)!}`)).toBeVisible();
  await expect(page.getByLabel(`选择 ${firstClassName.split(".").at(-1)!}`)).toHaveCount(0);
  await page.getByLabel(`选择 ${unassignedClassName.split(".").at(-1)!}`).check();
  await addSelectedTestngCasesToTask(page, "准备任务验证数据");
  await expect(page.getByText("已将 1 个用例加入任务。")).toBeVisible();

  const runner = await registerRunner(page, suffix);
  await configureTaskExecution(page, firstSuite.id, runner.id);
  await configureTaskExecution(page, secondSuite.id, runner.id);
  const firstBatch = await createTaskRun(page, firstSuite.id);
  await createTaskRun(page, secondSuite.id);

  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  await page.goto("/case-suites");
  await expect(page.getByText(firstSuiteName, { exact: true })).toBeVisible();
  await expect(page.getByText(secondSuiteName, { exact: true })).toHaveCount(0);
  await expect(page.getByText(/当前版本「Lifecycle version」.*活动任务 1 个/u)).toBeVisible();
  const suiteCard = page.getByRole("article", { name: `任务 ${firstSuiteName}`, exact: true });
  await expect(suiteCard.getByLabel("近 7 天执行统计")).toContainText("7 天执行次数");
  await expect(suiteCard.locator(".suite-statistics dd").first()).toHaveText("1次");
  await expect(suiteCard.getByRole("region", { name: "最近执行记录" })).toHaveCount(0);
  const recentExecutionsRoute = `**/api/v1/case-suites/${firstSuite.id}/executions?*`;
  await page.route(
    recentExecutionsRoute,
    (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "UNAVAILABLE",
            message: "执行记录暂时不可用",
            requestId: "suite-history-fixture",
          },
        }),
      }),
    { times: 1 },
  );
  await suiteCard.getByRole("button", { name: "最近执行", exact: true }).click();
  await expect(suiteCard.getByRole("alert")).toContainText("执行记录暂时不可用");
  await suiteCard.getByRole("button", { name: "重试", exact: true }).click();
  const recentExecutions = suiteCard.getByRole("region", { name: "最近执行记录" });
  await expect(recentExecutions.locator(".suite-history-record")).toHaveCount(1);
  await expect(recentExecutions).toContainText("第 1 / 1 轮");
  await expect(recentExecutions.getByRole("link", { name: "全部记录" })).toHaveAttribute(
    "href",
    new RegExp(`suiteId=${firstSuite.id}`),
  );
  const crossVersionHistory = await page.request.get(
    `/api/v1/case-suites/${firstSuite.id}/executions?projectId=${project.id}&projectVersionId=${secondVersion.body.id}`,
  );
  expect(crossVersionHistory.status()).toBe(404);
  const historyToggle = suiteCard.getByRole("button", { name: "最近执行", exact: true });
  await historyToggle.focus();
  await historyToggle.press("Enter");
  await expect(historyToggle).toHaveAttribute("aria-expanded", "false");
  await expect(recentExecutions).toHaveCount(0);
  await historyToggle.press("Enter");
  await expect(recentExecutions.locator(".suite-history-record")).toHaveCount(1);
  const suiteExportDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: `导出 ${firstSuiteName} 用例` }).click();
  const downloadedWorkbook = await suiteExportDownload;
  expect(downloadedWorkbook.suggestedFilename()).toMatch(/_任务用例清单_\d{8}-\d{6}\.xlsx$/u);
  const workbookPath = await downloadedWorkbook.path();
  expect(workbookPath).not.toBeNull();
  const workbookFiles = unzipSync(new Uint8Array(await readFile(workbookPath!)));
  const worksheetXml = new TextDecoder().decode(workbookFiles["xl/worksheets/sheet1.xml"]);
  expect(worksheetXml).toContain("用例编号（类路径）");
  expect(worksheetXml).toContain("用例名称");
  expect(worksheetXml).toContain(firstClassName);
  expect(worksheetXml).toContain(unassignedClassName);
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    await expectUiIntegrity(page);
    await captureUi(page, `version-scoped-case-suites-${viewport.width}`);
  }
  await recentExecutions.locator(".suite-history-record").first().click();
  await expect(page).toHaveURL((url) => url.pathname === `/run-batches/${firstBatch.id}`);
  await page.goBack();
  await expect(suiteCard.getByRole("button", { name: "最近执行", exact: true })).toBeVisible();
  await page.goto(`/case-suites/${encodeURIComponent(firstSuite.id)}`);
  await expect(page.locator(".execution-detail-hero, .page-hero").first()).toContainText(
    "项目版本「Lifecycle version」",
  );

  await page.goto("/execution-records");
  await expect(page.getByLabel("执行记录范围")).toContainText("Lifecycle version");
  const firstVersionRecords = page.locator('.execution-records-table[aria-hidden="false"]');
  await expect(firstVersionRecords).toContainText(firstSuiteName);
  await expect(firstVersionRecords).not.toContainText(secondSuiteName);
  await page.getByRole("button", { name: "开始执行", exact: true }).click();
  const runDialog = page.getByRole("dialog", { name: "开始执行" });
  const suiteOptions = runDialog.locator('select[aria-label="执行用例任务"] option');
  await expect(suiteOptions.filter({ hasText: firstSuiteName })).toHaveCount(1);
  await expect(suiteOptions.filter({ hasText: secondSuiteName })).toHaveCount(0);
  await runDialog.locator('select[aria-label="执行用例任务"]').selectOption(firstSuite.id);
  await runDialog.getByRole("radio", { name: "倒计时执行", exact: true }).locator("..").click();
  await runDialog.getByLabel("倒计时分钟").fill("0");
  await runDialog.getByLabel("倒计时秒").fill("30");
  await expect(runDialog.getByText("30 秒", { exact: true })).toBeVisible();
  const delayedResponse = page.waitForResponse(
    (candidate) =>
      candidate.request().method() === "POST" &&
      new URL(candidate.url()).pathname === "/api/v1/run-batches",
  );
  await runDialog.getByRole("button", { name: "确认倒计时执行" }).click();
  const delayedCreated = await delayedResponse;
  expect(delayedCreated.status()).toBe(201);
  const delayedBatch = (await delayedCreated.json()) as {
    id: string;
    scheduledFor: string;
    createdAt: string;
    assignedRuns: number;
  };
  expect(Date.parse(delayedBatch.scheduledFor) - Date.parse(delayedBatch.createdAt)).toBe(30_000);
  expect(delayedBatch.assignedRuns).toBe(0);
  await expect(page).toHaveURL((url) => url.pathname === `/run-batches/${delayedBatch.id}`);
  await expect(page.locator(".batch-metrics-band")).toContainText("倒计时");
  await expect(page.locator(".batch-metrics-band")).toContainText("距离开始");
  await page.goto(`/run-batches/${encodeURIComponent(firstBatch.id)}`);
  await expect(page.locator(".execution-detail-hero")).toContainText(
    "项目版本「Lifecycle version」",
  );

  await selectProjectContext(page, project.id, secondVersion.body.id, secondStage.body.id);
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/execution-records");
    await expect(page.getByLabel("执行记录范围")).toContainText("Lifecycle version 2");
    const secondVersionRecords = page.locator('.execution-records-table[aria-hidden="false"]');
    await expect(secondVersionRecords).toContainText(secondSuiteName);
    await expect(secondVersionRecords).not.toContainText(firstSuiteName);
    await expectUiIntegrity(page);
    await captureUi(page, `version-scoped-execution-records-${viewport.width}`);
  }
});

test("Jenkins recovery credentials support current-task and cross-task reuse without exposing saved keys", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("recovery-key");
  const project = await createProject(page, suffix);
  const runner = await registerRunner(page, suffix);
  const sharedKey = "e2e-user:shared-recovery-token";
  const localKey = "e2e-user:local-recovery-token";
  const callbackHost = process.env.E2E_JENKINS_CALLBACK_HOST ?? "127.0.0.1";
  const inspectedCredentials: string[] = [];
  let buildRequests = 0;
  const jenkins = createServer((request, response) => {
    if (request.method !== "GET") {
      buildRequests++;
      response.writeHead(405).end();
      return;
    }
    const credential = Buffer.from(
      (request.headers.authorization ?? "").replace(/^Basic /u, ""),
      "base64",
    ).toString("utf8");
    if (![sharedKey, localKey].includes(credential)) {
      response.writeHead(401).end();
      return;
    }
    inspectedCredentials.push(credential);
    const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
    const name = url.pathname.split("/")[2]!;
    const jobUrl = `${url.origin}/job/${name}/`;
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        name,
        url: jobUrl,
        buildable: true,
        inQueue: false,
        lastBuild: {
          number: 8,
          url: `${jobUrl}8/`,
          building: false,
          result: "SUCCESS",
          timestamp: 0,
          duration: 100,
        },
      }),
    );
  });
  await new Promise<void>((resolve) =>
    jenkins.listen(0, callbackHost === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0", resolve),
  );
  const address = jenkins.address();
  if (!address || typeof address === "string")
    throw new Error("Jenkins test server did not bind a TCP port.");
  const base = `http://${callbackHost}:${address.port}`;
  try {
    const create = async (name: string) => {
      const created = await browserJson<{ id: string; revision: number }>(
        page,
        "/api/v1/case-suites",
        {
          method: "POST",
          body: { projectId: project.id, projectVersionId: project.versionId, name },
        },
      );
      expect(created.status).toBe(201);
      return created.body;
    };
    const sourceName = `可复用 Jenkins 密钥 ${suffix}`;
    const source = await create(sourceName);
    const sourceRule = {
      id: "source-key",
      afterRound: 1,
      jenkinsJobUrl: `${base}/job/source/`,
      waitMinutes: 0,
      apiKey: sharedKey,
    };
    const configured = await browserJson<{ revision: number }>(
      page,
      `/api/v1/case-suites/${source.id}`,
      {
        method: "PATCH",
        body: {
          expectedRevision: source.revision,
          policy: { runnerIds: [runner.id], retryLimit: 2, roundRecoveryRules: [sourceRule] },
        },
      },
    );
    expect(configured.status).toBe(200);
    expect(JSON.stringify(configured.body)).not.toContain(sharedKey);
    const target = await create(`密钥复用目标 ${suffix}`);
    await configureTaskExecution(page, target.id, runner.id, { retryLimit: 2 });
    await page.goto(`/case-suites/${target.id}`);
    await page.getByRole("button", { name: "添加恢复步骤" }).click();
    await page.getByLabel("恢复步骤 1 Jenkins 任务链接").fill(`${base}/job/first/`);
    await page.getByLabel("恢复步骤 1 API 密钥").fill(localKey);
    await page.getByRole("button", { name: "添加恢复步骤" }).click();
    await page.getByLabel("恢复步骤 2 Jenkins 任务链接").fill(`${base}/job/second/`);
    const picker = page.getByRole("dialog", { name: "复用 Jenkins 密钥", exact: true });
    await page.getByRole("button", { name: "复用恢复步骤 2 Jenkins 密钥" }).click();
    await picker.getByRole("button", { name: /本任务 · 步骤 1/u }).click();
    await expect(page.getByLabel("恢复步骤 2 API 密钥")).toHaveValue("");
    await expect(page.getByLabel("恢复步骤 2 API 密钥")).toHaveAttribute(
      "placeholder",
      /复用：本任务/u,
    );
    await page.getByRole("button", { name: "测试恢复步骤 2 Jenkins 配置" }).click();
    await expect(page.getByText("连接成功 · second", { exact: true })).toBeVisible();
    expect(inspectedCredentials.at(-1)).toBe(localKey);
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page
        .getByRole("button", { name: "复用恢复步骤 2 Jenkins 密钥" })
        .scrollIntoViewIfNeeded();
      await expectUiIntegrity(page);
      await captureUi(page, `recovery-credential-local-${width}`);
      await page.getByRole("button", { name: "复用恢复步骤 2 Jenkins 密钥" }).click();
      await expectUiIntegrity(page);
      await captureUi(page, `recovery-credential-picker-local-${width}`);
      await picker.getByRole("button", { name: "取消", exact: true }).click();
    }
    const firstSave = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        new URL(response.url()).pathname === `/api/v1/case-suites/${target.id}`,
    );
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    const saved = await firstSave;
    expect(saved.status()).toBe(200);
    expect(await saved.text()).not.toContain(localKey);
    await expect(page.getByLabel("恢复步骤 1 API 密钥")).toHaveValue("");
    await expect(page.getByLabel("恢复步骤 2 API 密钥")).toHaveAttribute(
      "placeholder",
      "已配置；留空保持不变",
    );
    await page.getByRole("button", { name: "复用恢复步骤 2 Jenkins 密钥" }).click();
    await picker.getByRole("button", { name: /本任务 · 步骤 1/u }).click();
    await page.getByRole("button", { name: "测试恢复步骤 2 Jenkins 配置" }).click();
    await expect(page.getByText("连接成功 · second", { exact: true })).toBeVisible();
    expect(inspectedCredentials.at(-1)).toBe(localKey);
    await page.getByRole("button", { name: "取消恢复步骤 2 密钥复用" }).click();
    await expect(page.getByLabel("恢复步骤 2 API 密钥")).toHaveAttribute(
      "placeholder",
      "已配置；留空保持不变",
    );

    for (const theme of ["light", "dark"]) {
      await page
        .context()
        .addCookies([{ name: "autoforge-color-mode", value: theme, url: page.url() }]);
      await page.reload();
      for (const width of [1024, 1536]) {
        await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await page.getByRole("button", { name: "复用恢复步骤 2 Jenkins 密钥" }).click();
        if (theme === "light" && width === 1024)
          await page.route(
            `**/api/v1/case-suites/${target.id}/round-recovery/credentials?**`,
            async (route) =>
              route.fulfill({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({ error: { message: "密钥来源查询暂不可用，请重试。" } }),
              }),
            { times: 1 },
          );
        await picker.getByText("其他任务", { exact: true }).click();
        if (theme === "light" && width === 1024) {
          await expect(picker.getByRole("alert")).toContainText("密钥来源查询暂不可用");
          await expect(picker.locator(".ant-segmented-thumb")).toHaveCount(0);
          await captureUi(page, "recovery-credential-picker-query-error-1024");
        }
        await picker.getByLabel("查找密钥来源任务").fill(sourceName);
        await picker.getByRole("button", { name: "查询", exact: true }).click();
        const choice = picker.getByRole("button", { name: new RegExp(sourceName) });
        await expect(choice).toBeVisible();
        await expect(picker).not.toContainText(sharedKey);
        await expectUiIntegrity(page);
        await captureUi(page, `recovery-credential-picker-other-${theme}-${width}`);
        if (theme === "dark" && width === 1536) await choice.click();
        else await picker.getByRole("button", { name: "取消", exact: true }).click();
      }
    }
    await page.getByRole("button", { name: "测试恢复步骤 2 Jenkins 配置" }).click();
    await expect(page.getByText("连接成功 · second", { exact: true })).toBeVisible();
    expect(inspectedCredentials.at(-1)).toBe(sharedKey);
    const secondSave = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        new URL(response.url()).pathname === `/api/v1/case-suites/${target.id}`,
    );
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    expect((await secondSave).status()).toBe(200);
    expect(
      (
        await browserJson(page, `/api/v1/case-suites/${source.id}`, {
          method: "PATCH",
          body: { expectedRevision: configured.body.revision, policy: { roundRecoveryRules: [] } },
        })
      ).status,
    ).toBe(200);
    await page.reload();
    await page.getByRole("button", { name: "测试恢复步骤 2 Jenkins 配置" }).click();
    await expect(page.getByText("连接成功 · second", { exact: true })).toBeVisible();
    expect(inspectedCredentials.at(-1)).toBe(sharedKey);
    expect(buildRequests).toBe(0);
  } finally {
    jenkins.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      jenkins.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("a terminal task with no failures copies its unexecuted members into a new task", async ({
  page,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("unexecuted-task-copy");
  const project = await createProject(page, suffix);
  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  const classes = ["First", "Second"].map((name) => `example.unexecutedcopy.${name}`);
  await importJar(
    page,
    project,
    `${suffix}.jar`,
    classes[0]!,
    ["test"],
    [{ className: classes[1]!, methodNames: ["test"] }],
  );
  const definitions = await Promise.all(
    classes.map((className) =>
      findVersionCase(page, project.id, project.versionId, project.stageId, className),
    ),
  );
  const suite = await createVersionSuite(
    page,
    project.id,
    project.versionId,
    `未执行范围 ${suffix}`,
    definitions[0]!.id,
  );
  expect(
    (
      await browserJson(page, `/api/v1/case-suites/${suite.id}/cases`, {
        method: "POST",
        body: { caseDefinitionIds: [definitions[1]!.id], remark: "准备任务验证数据" },
      })
    ).status,
  ).toBe(200);
  const runner = await registerRunner(page, suffix);
  await configureTaskExecution(page, suite.id, runner.id, {
    aiAnalysisAfterCompletion: true,
    concurrency: 2,
    retryLimit: 0,
    adapter: { enabled: false, suiteName: "", testName: "", environmentAddresses: [] },
  });
  const batch = await createTaskRun(page, suite.id);
  expect(
    (
      await browserJson(page, `/api/v1/run-batches/${batch.id}/terminate`, {
        method: "POST",
        body: { reason: "Stop before any Runner claims a case" },
      })
    ).status,
  ).toBe(200);
  const summaryUrl = `/api/v1/run-batches/${batch.id}?view=summary`;
  const overviewUrl = `/api/v1/run-batches/${batch.id}/overview`;
  await expect
    .poll(async () => (await browserJson<{ status: string }>(page, summaryUrl)).body.status, {
      timeout: 30_000,
    })
    .toBe("cancelled");
  const source = await browserJson(page, overviewUrl);
  expect(source.body).toMatchObject({
    totalRuns: 2,
    succeededRuns: 0,
    failedRuns: 0,
    timedOutRuns: 0,
  });
  const action = page.getByRole("button", { name: "以未通过用例创建任务", exact: true });
  for (const theme of ["light", "dark"]) {
    await page
      .context()
      .addCookies([{ name: "autoforge-color-mode", value: theme, url: page.url() }]);
    await page.goto(`/run-batches/${batch.id}`);
    await action.scrollIntoViewIfNeeded();
    await expect(page.getByRole("button", { name: "重新执行最后一轮", exact: true })).toHaveCount(
      0,
    );
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await action.scrollIntoViewIfNeeded();
      await expectUiIntegrity(page);
      await captureUi(page, `non-pass-task-actions-${theme}-${width}`);
      await action.click();
      const dialog = page.getByRole("dialog", { name: "以未通过用例创建任务", exact: true });
      await expect(dialog).toContainText("未通过的 2 个用例");
      await expect(dialog).toContainText("包含未执行、失败、超时、取消、执行异常等非 Pass 结果");
      await expectUiIntegrity(page);
      await captureUi(page, `non-pass-task-dialog-${theme}-${width}`);
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dialog).toBeHidden();
    }
  }
  await action.click();
  const dialog = page.getByRole("dialog", { name: "以未通过用例创建任务", exact: true });
  const createdResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/v1/run-batches/${batch.id}/failure-case-suite`,
  );
  await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
  const response = await createdResponse;
  expect(response.status()).toBe(201);
  const copy = (await response.json()) as { id: string; caseCount: number };
  expect(copy.caseCount).toBe(2);
  await expect(page).toHaveURL((url) => url.pathname === `/case-suites/${copy.id}`);
  const members = await browserJson<{ items: Array<{ caseDefinition: { id: string } }> }>(
    page,
    `/api/v1/case-suites/${copy.id}/members?limit=100`,
  );
  expect(members.body.items.map((item) => item.caseDefinition.id).sort()).toEqual(
    definitions.map((definition) => definition.id).sort(),
  );
  expect((await browserJson(page, overviewUrl)).body).toMatchObject({
    totalRuns: 2,
    succeededRuns: 0,
    failedRuns: 0,
    timedOutRuns: 0,
  });
});

test("terminal execution failures create a reusable task with the execution configuration", async ({
  page,
  browser,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("failure-task");
  const project = await createProject(page, suffix);
  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  const classes = ["Failed", "Timeout", "Passed"].map((name) => `example.failuretask.${name}`);
  await importJar(
    page,
    project,
    `failures-${suffix}.jar`,
    classes[0]!,
    ["test"],
    classes.slice(1).map((className) => ({ className, methodNames: ["test"] })),
  );
  const definitions = await Promise.all(
    classes.map((className) =>
      findVersionCase(page, project.id, project.versionId, project.stageId, className),
    ),
  );
  const name = `失败范围任务 ${suffix} ${"长名称检查".repeat(8)}`;
  const suite = await createVersionSuite(
    page,
    project.id,
    project.versionId,
    name,
    definitions[0]!.id,
  );
  expect(
    (
      await browserJson(page, `/api/v1/case-suites/${suite.id}/cases`, {
        method: "POST",
        body: {
          caseDefinitionIds: definitions.slice(1).map((entry) => entry.id),
          remark: "准备任务验证数据",
        },
      })
    ).status,
  ).toBe(200);
  const runner = await registerRunner(page, suffix);
  await configureTaskExecution(page, suite.id, runner.id, {
    aiAnalysisAfterCompletion: true,
    concurrency: 2,
    retryLimit: 0,
    adapter: { enabled: false, suiteName: "", testName: "", environmentAddresses: [] },
  });
  const batch = await createTaskRun(page, suite.id);
  const endpoint = `/api/v1/run-batches/${batch.id}/failure-case-suite`;
  expect(
    (await browserJson(page, endpoint, { method: "POST", body: { name: "Too early" } })).status,
  ).toBe(400);
  await page.goto(`/run-batches/${batch.id}`);
  await expect(page.getByRole("button", { name: "以未通过用例创建任务", exact: true })).toHaveCount(
    0,
  );
  let completed = 0;
  while (completed < 3) {
    await refreshRunnerHeartbeat(page, runner);
    const response = await page.request.post(`/api/v1/runner-agents/${runner.id}/claims`, {
      headers: { authorization: `Bearer ${runner.credential}` },
      data: {
        schemaVersion: 1,
        requestId: `failure-task-${suffix}-${completed}`,
        availableSlots: 2,
        waitSeconds: 0,
        labels: ["linux", "java", "testng"],
        capabilities: lifecycleRunnerCapabilities,
      },
    });
    expect(response.status()).toBe(200);
    const claims = (await response.json()) as {
      assignments: Array<{
        assignment: { attemptId: string; executionSpec: { className: string } };
        lease: { token: string };
      }>;
    };
    expect(claims.assignments.length).toBeGreaterThan(0);
    for (const claim of claims.assignments) {
      const className = claim.assignment.executionSpec.className;
      const status = className.endsWith("Passed")
        ? "succeeded"
        : className.endsWith("Timeout")
          ? "timed_out"
          : "failed";
      const result = await page.request.post(
        `/api/v1/run-attempts/${claim.assignment.attemptId}/complete`,
        {
          headers: {
            authorization: `Bearer ${runner.credential}`,
            "x-autoforge-runner-id": runner.id,
          },
          data: {
            schemaVersion: 1,
            completionId: `complete-${claim.assignment.attemptId}`,
            leaseToken: claim.lease.token,
            result: {
              status,
              resultCode:
                status === "timed_out"
                  ? "EXECUTION_TIMEOUT"
                  : status === "failed"
                    ? "PROCESS_INTERRUPTED"
                    : "TESTNG_RESULT",
              summary: status === "failed" ? "TestNG exited with code 143." : status,
              durationMs: 100,
              logWatermarks: { stdout: -1, stderr: -1, agent: -1 },
              artifacts: [],
            },
          },
        },
      );
      expect(result.status()).toBe(200);
      completed++;
    }
  }
  await configureTaskExecution(page, suite.id, runner.id, { concurrency: 13 });
  const suggestion = await browserJson<{ name: string }>(page, endpoint);
  expect(suggestion.status).toBe(200);
  expect(suggestion.body.name).toMatch(/ Rerun-\d{8}$/u);
  const defaultName = suggestion.body.name;
  expect(defaultName.startsWith(`${name} Rerun-`)).toBe(true);
  for (const theme of ["light", "dark"]) {
    await page
      .context()
      .addCookies([{ name: "autoforge-color-mode", value: theme, url: page.url() }]);
    await page.reload();
    const action = page.getByRole("button", { name: "以未通过用例创建任务", exact: true });
    await expect(action).toBeVisible();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await page.getByRole("region", { name: "批次操作" }).scrollIntoViewIfNeeded();
      await expectUiIntegrity(page);
      await captureUi(page, `failure-task-actions-${theme}-${width}`);
      await action.click();
      const dialog = page.getByRole("dialog", { name: "以未通过用例创建任务", exact: true });
      await expect(dialog).toContainText("未通过的 2 个用例");
      await expect(dialog.getByLabel("任务名称", { exact: true })).toHaveValue(defaultName);
      await expect(dialog.getByRole("button", { name: "创建任务", exact: true })).toBeVisible();
      await expect(
        dialog.getByRole("button", { name: "创建并立即执行", exact: true }),
      ).toBeVisible();
      await expectUiIntegrity(page);
      await captureUi(page, `failure-task-dialog-${theme}-${width}`);
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dialog).toBeHidden();
    }
  }
  await page.getByRole("button", { name: "切换到浅色模式", exact: true }).click();
  await page.getByRole("button", { name: "以未通过用例创建任务", exact: true }).click();
  const errorDialog = page.getByRole("dialog", { name: "以未通过用例创建任务", exact: true });
  await expect(errorDialog.getByLabel("任务名称", { exact: true })).toHaveValue(defaultName);
  await page.route(
    `**${endpoint}`,
    (route) =>
      route.fulfill({
        status: 422,
        json: {
          error: {
            code: "CASE_SUITE_EXECUTION_SNAPSHOT_INVALID",
            message: "执行配置快照校验失败，无法复制任务，请查看具体字段。",
            requestId: "failure-copy-diagnostic-request",
            details: {
              source: "batch_snapshot",
              issues: [
                { field: "concurrency", message: "不能小于 1。" },
                { field: "adapter.environmentAddresses.0", message: "配置字段类型不正确。" },
                { field: "unsupportedPolicy", message: "包含当前版本不支持的配置字段。" },
              ],
            },
          },
        },
      }),
    { times: 1 },
  );
  await errorDialog.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(errorDialog.getByRole("alert")).toContainText(
    "执行批次配置快照 · 并发上限：不能小于 1。",
  );
  await expect(errorDialog.getByRole("alert")).toContainText("环境 IP");
  await expect(errorDialog.getByRole("alert")).toContainText("unsupportedPolicy");
  await expect(errorDialog.getByRole("alert")).toContainText("failure-copy-diagnostic-request");
  for (const theme of ["light", "dark"] as const) {
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      await captureUi(page, `failure-task-error-${theme}-${width}`);
    }
    if (theme === "light") {
      await errorDialog.getByRole("button", { name: "取消", exact: true }).click();
      await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
      await page.getByRole("button", { name: "以未通过用例创建任务", exact: true }).click();
      await expect(errorDialog.getByLabel("任务名称", { exact: true })).toHaveValue(defaultName);
      await page.route(
        `**${endpoint}`,
        (route) =>
          route.fulfill({
            status: 400,
            json: {
              error: {
                code: "VALIDATION_FAILED",
                message: "请求数据校验失败。",
                requestId: "failure-copy-name-request",
                details: [{ code: "too_big", path: ["name"], maximum: 120, message: "Too big" }],
              },
            },
          }),
        { times: 1 },
      );
      await errorDialog.getByRole("button", { name: "创建任务", exact: true }).click();
      await expect(errorDialog.getByRole("alert")).toContainText("任务名称：不能超过 120");
    }
  }
  await errorDialog.getByRole("button", { name: "取消", exact: true }).click();
  // An open dialog may have an outdated suggestion after another window creates a task.
  await page.getByRole("button", { name: "以未通过用例创建任务", exact: true }).click();
  const defaultDialog = page.getByRole("dialog", { name: "以未通过用例创建任务", exact: true });
  await expect(defaultDialog.getByLabel("任务名称", { exact: true })).toHaveValue(defaultName);
  const concurrentCopy = await browserJson<{ name: string }>(page, endpoint, {
    method: "POST",
    body: {},
  });
  expect(concurrentCopy.status).toBe(201);
  expect(concurrentCopy.body.name).toBe(defaultName);
  const defaultCreationResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === endpoint,
  );
  await defaultDialog.getByRole("button", { name: "创建任务", exact: true }).click();
  const defaultCopy = (await (await defaultCreationResponse).json()) as {
    id: string;
    name: string;
    caseCount: number;
  };
  expect(defaultCopy).toMatchObject({ name: `${defaultName}01`, caseCount: 2 });
  await expect(page).toHaveURL((url) => url.pathname === `/case-suites/${defaultCopy.id}`);
  await page.goto(`/run-batches/${batch.id}`);
  let releaseSuggestion!: () => void;
  const delayedSuggestion = new Promise<void>((resolve) => {
    releaseSuggestion = resolve;
  });
  const nameRoute = `**${endpoint}`;
  await page.route(nameRoute, async (route) => {
    if (route.request().method() === "GET") await delayedSuggestion;
    await route.continue();
  });
  await page.getByRole("button", { name: "以未通过用例创建任务", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "以未通过用例创建任务", exact: true });
  await dialog.getByLabel("任务名称", { exact: true }).fill(" ");
  const suggestionResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" && new URL(response.url()).pathname === endpoint,
  );
  releaseSuggestion();
  await suggestionResponse;
  await expect(dialog.getByLabel("任务名称", { exact: true })).toHaveValue(" ");
  await page.unroute(nameRoute);
  await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("请填写任务名称");
  await dialog.getByLabel("任务名称", { exact: true }).fill(`失败新任务 ${suffix}`);
  const createdResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === endpoint,
  );
  await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
  const created = await createdResponse;
  expect(created.status()).toBe(201);
  const copied = (await created.json()) as {
    id: string;
    caseCount: number;
    policy: { concurrency: number };
  };
  expect(copied).toMatchObject({
    caseCount: 2,
    policy: { concurrency: 2, aiAnalysisAfterCompletion: true },
  });
  expect(copied.policy).not.toHaveProperty("aiAnalysisExecutionId");
  await expect(page).toHaveURL((url) => url.pathname === `/case-suites/${copied.id}`);
  const members = await browserJson<{ items: Array<{ caseDefinition: { id: string } }> }>(
    page,
    `/api/v1/case-suites/${copied.id}/members?limit=100`,
  );
  expect(members.body.items.map((item) => item.caseDefinition.id).sort()).toEqual(
    definitions
      .slice(0, 2)
      .map((item) => item.id)
      .sort(),
  );
  await expectUiIntegrity(page);
  await captureUi(page, "failure-task-created-1536");

  await page.goto(`/run-batches/${batch.id}`);
  await page.route(nameRoute, async (route) => {
    if (route.request().method() === "GET")
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { message: "名称服务暂不可用，请填写任务名称。" } }),
      });
    else await route.continue();
  });
  await page.getByRole("button", { name: "以未通过用例创建任务", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("名称服务暂不可用");
  await dialog.getByLabel("任务名称", { exact: true }).fill(`手动命名恢复 ${suffix}`);
  await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(page).toHaveURL((url) => /^\/case-suites\/[^/]+$/u.test(url.pathname));
  await page.unroute(nameRoute);

  const username = uniqueName("failure-task-manager");
  const password = "TaskManager!Password123";
  const restrictedUser = await browserJson<{ id: string }>(page, "/api/v1/users", {
    method: "POST",
    body: { username, displayName: username, password, forcePasswordChange: false },
  });
  expect(restrictedUser.status).toBe(201);
  const restrictedRole = await browserJson<{ id: string }>(page, "/api/v1/roles", {
    method: "POST",
    body: {
      key: uniqueName("failure-task-manager-role"),
      name: "失败任务管理（无执行权限）",
      scope: "project",
      permissions: ["project.read", "run.read", "case_suite.read", "case_suite.manage"],
    },
  });
  expect(restrictedRole.status).toBe(201);
  expect(
    (
      await browserJson(page, `/api/v1/users/${restrictedUser.body.id}/project-roles`, {
        method: "POST",
        body: { projectId: project.id, roleId: restrictedRole.body.id },
      })
    ).status,
  ).toBe(204);
  const restrictedContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const restrictedPage = await restrictedContext.newPage();
    await login(restrictedPage, username, password);
    await restrictedPage.goto(`/run-batches/${batch.id}`);
    await restrictedPage.getByRole("button", { name: "以未通过用例创建任务", exact: true }).click();
    const restrictedDialog = restrictedPage.getByRole("dialog", {
      name: "以未通过用例创建任务",
      exact: true,
    });
    await expect(
      restrictedDialog.getByRole("button", { name: "创建任务", exact: true }),
    ).toBeEnabled();
    await expect(
      restrictedDialog.getByRole("button", { name: "创建并立即执行", exact: true }),
    ).toBeDisabled();
    await expect(restrictedDialog).toContainText("没有此项目的执行权限");
    expect(
      (
        await browserJson(restrictedPage, "/api/v1/run-batches", {
          method: "POST",
          body: { suiteId: copied.id, delaySeconds: 0 },
        })
      ).status,
    ).toBe(403);
    await restrictedDialog.getByLabel("任务名称", { exact: true }).fill(`仅创建任务 ${suffix}`);
    await restrictedDialog.getByRole("button", { name: "创建任务", exact: true }).click();
    await expect(restrictedPage).toHaveURL((url) => /^\/case-suites\/[^/]+$/u.test(url.pathname));
  } finally {
    await restrictedContext.close();
  }

  await page.goto(`/run-batches/${batch.id}`);
  expect(
    (
      await browserJson(page, `/api/v1/runners/${runner.id}`, {
        method: "PATCH",
        body: { state: "disabled" },
      })
    ).status,
  ).toBe(200);
  await page.getByRole("button", { name: "以未通过用例创建任务", exact: true }).click();
  await expect(dialog.getByLabel("任务名称", { exact: true })).toHaveValue(`${defaultName}02`);
  const immediateCreationResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === endpoint,
  );
  let creations = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === endpoint) creations++;
  });
  await dialog.getByRole("button", { name: "创建并立即执行", exact: true }).click();
  const immediateCreation = await immediateCreationResponse;
  expect(immediateCreation.status()).toBe(201);
  const immediateSuite = (await immediateCreation.json()) as { id: string; name: string };
  expect(immediateSuite.name).toBe(`${defaultName}02`);
  await expect(dialog.getByRole("alert")).toContainText("任务已创建，但立即执行失败");
  await expect(dialog.getByLabel("任务名称", { exact: true })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "查看任务", exact: true })).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "重试执行", exact: true })).toBeEnabled();
  await expectUiIntegrity(page);
  await captureUi(page, "failure-task-execution-blocked-1536");
  expect(
    (
      await browserJson(page, `/api/v1/runners/${runner.id}`, {
        method: "PATCH",
        body: { state: "active" },
      })
    ).status,
  ).toBe(200);
  await refreshRunnerHeartbeat(page, runner);
  const immediateExecutionResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/v1/run-batches",
  );
  await dialog.getByRole("button", { name: "重试执行", exact: true }).click();
  const immediateExecution = await immediateExecutionResponse;
  expect(immediateExecution.status()).toBe(201);
  expect(immediateExecution.request().postDataJSON()).toEqual({
    suiteId: immediateSuite.id,
    delaySeconds: 0,
  });
  const immediateBatch = (await immediateExecution.json()) as {
    id: string;
    suiteId: string;
    totalRuns: number;
    policy: { concurrency: number };
  };
  expect(immediateBatch).toMatchObject({
    suiteId: immediateSuite.id,
    totalRuns: 2,
    policy: {
      concurrency: 2,
      aiAnalysisAfterCompletion: true,
      aiAnalysisExecutionId: immediateBatch.id,
    },
  });
  expect(creations).toBe(1);
  await expect(page).toHaveURL((url) => url.pathname === `/run-batches/${immediateBatch.id}`);
  await expectUiIntegrity(page);
  await captureUi(page, "failure-task-executed-1536");
});

test("TestNG selections exclude ordinary cases from only the chosen task without deleting assets or history", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await ensureAdministrator(page);
  const suffix = uniqueName("exclude-testng");
  const project = await createProject(page, suffix);
  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  const removeClass = `example.Exclude${Date.now()}Test`;
  const keepClass = removeClass.replace("Exclude", "Keep");
  const outsideClass = removeClass.replace("Exclude", "Outside");
  await importJar(
    page,
    project,
    `${suffix}.jar`,
    removeClass,
    ["verify"],
    [
      { className: keepClass, methodNames: ["keep"] },
      { className: outsideClass, methodNames: ["outside"] },
    ],
  );
  const definitions = await Promise.all(
    [removeClass, keepClass, outsideClass].map((className) =>
      findVersionCase(page, project.id, project.versionId, project.stageId, className),
    ),
  );
  const [removed, kept, outside] = definitions;
  const suiteName = `普通用例排除验证 · ${"长任务名称".repeat(12)}`;
  const suite = await createVersionSuite(
    page,
    project.id,
    project.versionId,
    suiteName,
    removed!.id,
  );
  expect(
    (
      await browserJson(page, `/api/v1/case-suites/${suite.id}/cases`, {
        method: "POST",
        body: { caseDefinitionIds: [kept!.id], remark: "准备任务验证数据" },
      })
    ).status,
  ).toBe(200);
  const otherSuite = await createVersionSuite(
    page,
    project.id,
    project.versionId,
    `其他任务 ${suffix}`,
    removed!.id,
  );
  const runner = await registerRunner(page, suffix);
  await configureTaskExecution(page, suite.id, runner.id);
  const batch = await createTaskRun(page, suite.id);
  expect(
    (
      await browserJson(page, `/api/v1/run-batches/${batch.id}/terminate`, {
        method: "POST",
        body: { reason: "Verify task exclusion preserves execution snapshots" },
      })
    ).status,
  ).toBe(200);
  await expect
    .poll(async () => {
      const result = await browserJson<{ status: string }>(
        page,
        `/api/v1/run-batches/${batch.id}?view=summary`,
      );
      expect(result.status).toBe(200);
      return result.body.status;
    })
    .toBe("cancelled");
  const readMembers = async (suiteId: string) => {
    const result = await browserJson<{ items: Array<{ caseDefinition: { id: string } }> }>(
      page,
      `/api/v1/case-suites/${suiteId}`,
    );
    expect(result.status).toBe(200);
    return result.body.items.map((item) => item.caseDefinition.id).sort();
  };
  const readHistory = () =>
    browserJson<{ items: Array<{ run: { id: string } }> }>(
      page,
      `/api/v1/run-batches/${batch.id}/cases?scope=summary&pageSize=50`,
    );
  const history = await readHistory();
  expect(history.status).toBe(200);
  expect(history.body.items).toHaveLength(2);

  await page.goto(`/cases?targetSuiteId=${suite.id}`);
  const exclude = page.getByRole("button", { name: "从任务中排除", exact: true });
  await expect(exclude).toBeVisible({ timeout: 5_000 });
  await expect(exclude).toBeDisabled();
  for (const className of [removeClass, outsideClass]) {
    await page.getByLabel(`选择 ${className.split(".").at(-1)!}`, { exact: true }).check();
  }
  await expect(exclude).toBeEnabled();
  for (const theme of ["light", "dark"] as const) {
    if ((await page.locator("html").getAttribute("data-color-mode")) !== theme) {
      await page
        .getByRole("button", { name: theme === "dark" ? "切换到深色模式" : "切换到浅色模式" })
        .click();
    }
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expect(page.locator(".case-selection-toolbar")).toHaveCSS(
        "justify-content",
        "flex-start",
      );
      await expectUiIntegrity(page);
      await captureUi(page, `testng-exclusion-toolbar-${theme}-${width}`);
      await exclude.click();
      const dialog = page.getByRole("dialog", { name: "从任务中排除用例", exact: true });
      await expect(dialog).toContainText(suiteName);
      await expect(dialog).toContainText("2 个");
      await expectUiIntegrity(page);
      await captureUi(page, `testng-exclusion-confirm-${theme}-${width}`);
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
    }
  }
  expect(await readMembers(suite.id)).toEqual([removed!.id, kept!.id].sort());

  // A stale task selector must not bypass an archive performed by another page.
  const current = await browserJson<{ revision: number }>(
    page,
    `/api/v1/case-suites/${suite.id}?view=summary`,
  );
  const archived = await browserJson<{ revision: number }>(
    page,
    `/api/v1/case-suites/${suite.id}`,
    {
      method: "PATCH",
      body: { archived: true, expectedRevision: current.body.revision },
    },
  );
  expect(archived.status).toBe(200);
  await exclude.click();
  await acceptSystemDialog(page, "从任务中排除用例", "确认排除", {
    label: "移除原因（必填）",
    value: "调整任务验证范围",
  });
  await expect(page.locator(".toast-viewport")).toContainText("归档");
  expect(await readMembers(suite.id)).toEqual([removed!.id, kept!.id].sort());
  expect(
    (
      await browserJson(page, `/api/v1/case-suites/${suite.id}`, {
        method: "PATCH",
        body: { archived: false, expectedRevision: archived.body.revision },
      })
    ).status,
  ).toBe(200);

  await exclude.click();
  await acceptSystemDialog(page, "从任务中排除用例", "确认排除", {
    label: "移除原因（必填）",
    value: "调整任务验证范围",
  });
  await expect(page.locator(".toast-viewport")).toContainText("已从任务排除所选用例");
  await expect(exclude).toBeDisabled();
  expect(await readMembers(suite.id)).toEqual([kept!.id]);
  expect(await readMembers(otherSuite.id)).toEqual([removed!.id]);
  expect((await readHistory()).body.items.map((item) => item.run.id)).toEqual(
    history.body.items.map((item) => item.run.id),
  );
  for (const definition of definitions) {
    expect((await browserJson(page, `/api/v1/case-definitions/${definition.id}`)).status).toBe(200);
  }
  const repeated = await browserJson(page, `/api/v1/case-suites/${suite.id}/cases`, {
    method: "DELETE",
    body: { caseDefinitionIds: [removed!.id, outside!.id], remark: "准备任务验证数据" },
  });
  expect(repeated.status).toBe(200);
  expect(await readMembers(suite.id)).toEqual([kept!.id]);

  // Exclusion must refresh the existing "not joined" filter and still allow re-adding.
  await page.getByRole("button", { name: "筛选未加入", exact: true }).click();
  const removedCheckbox = page.getByLabel(`选择 ${removeClass.split(".").at(-1)!}`, {
    exact: true,
  });
  await expect(removedCheckbox).toBeVisible();
  await expect(
    page.getByLabel(`选择 ${keepClass.split(".").at(-1)!}`, { exact: true }),
  ).toHaveCount(0);
  await removedCheckbox.check();
  await addSelectedTestngCasesToTask(page, "准备任务验证数据");
  await expect(page.locator(".toast-viewport")).toContainText("已将 1 个用例加入任务");
  expect(await readMembers(suite.id)).toEqual([removed!.id, kept!.id].sort());

  await page.getByRole("button", { name: "仅看未加入", exact: true }).click();
  await page.getByRole("button", { name: "导入用例", exact: true }).click();
  const importDialog = page.getByRole("dialog", { name: "导入用例", exact: true });
  await importDialog
    .getByLabel("粘贴用例路径", { exact: true })
    .fill(`用例路径\n${removeClass}\n${outsideClass}`);
  const projectionResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      /\/api\/v1\/read-models\/[^/]+\/directory$/.test(url.pathname) &&
      url.searchParams.get("query") === "" &&
      url.searchParams.get("outcome") === "all" &&
      !url.searchParams.has("missingSuiteId")
    );
  });
  await importDialog.getByRole("button", { name: "解析并预览", exact: true }).click();
  const projection = await projectionResponse;
  const ready = (payload: {
    status: { generation: string | null };
    manifest: unknown;
    synchronized?: boolean;
  }) => Boolean(payload.status.generation && payload.manifest && payload.synchronized !== false);
  if (!ready(await projection.json())) {
    // Import deliberately reads the unfiltered scope, which can still be rebuilding after exclusion.
    await expect
      .poll(async () => {
        const refreshed = await page.request.get(projection.url());
        expect(refreshed.status()).toBe(200);
        return ready(await refreshed.json());
      })
      .toBe(true);
    await importDialog.getByRole("button", { name: "解析并预览", exact: true }).click();
  }
  await expect(importDialog).toContainText("匹配 2 个 · 未匹配 0 个");
  await importDialog.getByRole("button", { name: "勾选匹配用例", exact: true }).click();
  await exclude.click();
  await acceptSystemDialog(page, "从任务中排除用例", "确认排除", {
    label: "移除原因（必填）",
    value: "调整任务验证范围",
  });
  await expect(exclude).toBeDisabled();
  expect(await readMembers(suite.id)).toEqual([kept!.id]);
  expect(await readMembers(otherSuite.id)).toEqual([removed!.id]);
});

async function captureUi(page: Page, name: string): Promise<void> {
  const screenshotDirectory = process.env.AUTOFORGE_UI_SCREENSHOT_DIR;
  if (!screenshotDirectory) return;
  const absoluteDirectory = resolve(screenshotDirectory);
  await mkdir(absoluteDirectory, { recursive: true });
  await page.screenshot({
    path: resolve(absoluteDirectory, `${name}.png`),
    fullPage: false,
    animations: "disabled",
  });
}

async function expectHorizontalIntegrity(locator: Locator): Promise<void> {
  const dimensions = await locator.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return {
      left: bounds.left,
      right: bounds.right,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      viewportWidth: window.innerWidth,
    };
  });
  expect(dimensions.left, "card escapes the left viewport boundary").toBeGreaterThanOrEqual(0);
  expect(dimensions.right, "card escapes the right viewport boundary").toBeLessThanOrEqual(
    dimensions.viewportWidth,
  );
  expect(dimensions.scrollWidth, "card has horizontal content overflow").toBeLessThanOrEqual(
    dimensions.clientWidth + 2,
  );
}

test("case metadata, immutable versions and suite policy survive lifecycle changes", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  await page.addInitScript(() => {
    // 容器 IP 的普通 HTTP 不暴露 randomUUID；覆盖该真实离线部署边界。
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      configurable: true,
      value: undefined,
    });
  });
  await ensureAdministrator(page);
  const suffix = uniqueName("lifecycle");
  const project = await createProject(page, suffix);
  const className = `com.example.Lifecycle${Date.now()}Test`;
  const companionClassName = className.replace(/Test$/u, "CompanionTest");
  const initialSourceName = `${suffix}-v1.jar`;
  const candidateSourceName = `${suffix}-v2.jar`;
  await importJar(
    page,
    project,
    initialSourceName,
    className,
    ["createsVersion"],
    [{ className: companionClassName, methodNames: ["staysInTree"] }],
  );
  await setAuthoritativeSource(page, project.id, initialSourceName);

  const definitions = await browserJson<{
    items: Array<{ id: string; className: string; revision: number }>;
  }>(
    page,
    `/api/v1/case-definitions?projectId=${encodeURIComponent(project.id)}&query=${encodeURIComponent(className)}`,
  );
  const definition = definitions.body.items.find((item) => item.className === className);
  expect(definition).toBeTruthy();

  const firstUpdate = await browserJson<{ revision: number }>(
    page,
    `/api/v1/case-definitions/${definition!.id}`,
    {
      method: "PATCH",
      body: {
        displayName: `Lifecycle display ${suffix}`,
        description: "first accepted metadata revision",
        tags: ["lifecycle", "accepted"],
        enabled: true,
        archived: false,
        expectedRevision: definition!.revision,
      },
    },
  );
  expect(firstUpdate.status).toBe(200);
  const staleUpdate = await browserJson<{ error?: { code?: string } }>(
    page,
    `/api/v1/case-definitions/${definition!.id}`,
    {
      method: "PATCH",
      body: {
        displayName: `Stale ${suffix}`,
        expectedRevision: definition!.revision,
      },
    },
  );
  expect(staleUpdate.status).toBe(409);
  expect(staleUpdate.body.error?.code).toMatch(/REVISION_CONFLICT/);

  await importJar(
    page,
    project,
    candidateSourceName,
    className,
    ["createsVersion", "browserAdded"],
    [{ className: companionClassName, methodNames: ["staysInTree"] }],
  );
  const sources = await browserJson<{
    items: Array<{ id: string; originalFileName: string }>;
  }>(page, `/api/v1/case-sources?projectId=${encodeURIComponent(project.id)}&limit=200`);
  const candidateSource = sources.body.items.find(
    (source) => source.originalFileName === candidateSourceName,
  );
  expect(candidateSource).toBeTruthy();
  await page.goto(`/case-sources/${encodeURIComponent(candidateSource!.id)}`);
  await page.getByRole("button", { name: "对比权威来源" }).click();
  await expect(page.getByText(/对比结果：新增 0、变更 1、消失 0、冲突 0/)).toBeVisible();
  await page.getByRole("button", { name: "确认同步为权威来源" }).click();
  await expect(page.getByText(/已同步为权威来源；匹配用例已生成不可变版本/)).toBeVisible();

  await page.goto(`/cases/${encodeURIComponent(definition!.id)}`);
  await expect(page.getByRole("heading", { name: `Lifecycle display ${suffix}` })).toBeVisible();
  await page.getByRole("button", { name: "匿名分享", exact: true }).click();
  const permanentShareLink = page.getByRole("link", { name: "在新窗口打开永久分享链接" });
  await expect(permanentShareLink).toBeVisible();
  const shareUrl = await permanentShareLink.getAttribute("href");
  expect(shareUrl).toContain("/share/case/");
  const anonymousContext = await browser.newContext();
  const sharedCasePage = await anonymousContext.newPage();
  const sharedCaseResponse = await sharedCasePage.goto(shareUrl!);
  expect(sharedCaseResponse?.status()).toBe(200);
  expect(new URL(sharedCasePage.url()).pathname).not.toBe("/login");
  await expect(
    sharedCasePage.getByRole("heading", { name: `Lifecycle display ${suffix}` }),
  ).toBeVisible();
  const sharedCaseDetails = sharedCasePage.getByRole("main");
  await expect(sharedCaseDetails.getByText(className, { exact: true })).toBeVisible();
  await expect(sharedCaseDetails.getByText("永久只读链接", { exact: true })).toBeVisible();
  await expect(sharedCasePage.locator(".app-shell, .app-sidebar, .topbar")).toHaveCount(0);
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
  ]) {
    await sharedCasePage.setViewportSize(viewport);
    await expectUiIntegrity(sharedCasePage);
    await captureUi(sharedCasePage, `shared-case-${viewport.width}`);
  }
  await anonymousContext.close();
  await page.getByLabel("标签（逗号分隔）").fill("lifecycle, browser-update");
  await page.getByLabel(/启用（禁用后/).uncheck();
  await page.getByRole("button", { name: "保存修改" }).click();
  await expect(page.getByText("用例已更新。", { exact: true })).toBeVisible();
  await expect(page.getByText("版本历史（2）")).toBeVisible();
  await page.getByLabel("基准版本").and(page.locator("select")).selectOption("1");
  await page.getByLabel("对比版本").and(page.locator("select")).selectOption("2");
  await expect(
    page.locator(".version-diff-list").getByText(/方法新增：.*browserAdded/),
  ).toBeVisible();
  await page.getByRole("button", { name: "从该版本创建" }).last().click();
  await acceptSystemDialog(page, /从 v\d+ 恢复用例/, "创建新版本");
  await expect(page.getByText("版本历史（3）")).toBeVisible();

  const suiteName = `Lifecycle suite ${suffix}`;
  const suite = await browserJson<{ id: string; revision: number }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: {
      projectId: project.id,
      projectVersionId: project.versionId,
      name: suiteName,
      description: "lifecycle E2E suite",
    },
  });
  expect(suite.status).toBe(201);
  const companionDefinitions = await browserJson<{
    items: Array<{ id: string; className: string }>;
  }>(
    page,
    `/api/v1/case-definitions?projectId=${encodeURIComponent(project.id)}&query=${encodeURIComponent(companionClassName)}`,
  );
  const companionDefinition = companionDefinitions.body.items.find(
    (item) => item.className === companionClassName,
  );
  expect(companionDefinition).toBeTruthy();
  const addCase = await browserJson(page, `/api/v1/case-suites/${suite.body.id}/cases`, {
    method: "POST",
    body: {
      caseDefinitionIds: [definition!.id, companionDefinition!.id],
      remark: "准备任务验证数据",
    },
  });
  expect(addCase.status).toBe(200);
  const runner = await registerRunner(page, suffix);

  await page.goto(`/case-suites/${encodeURIComponent(suite.body.id)}`);
  await page.route(
    `**/api/v1/case-suites/${encodeURIComponent(suite.body.id)}/round-recovery/inspect`,
    async (route) => {
      const body = route.request().postDataJSON() as {
        jenkinsJobUrl: string;
        apiKey?: string;
      };
      expect(route.request().method()).toBe("POST");
      expect(body).toMatchObject({
        jenkinsJobUrl: "https://jenkins.internal/job/environment-reset/",
        apiKey: "e2e-user:e2e-api-token",
      });
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          name: "environment-reset",
          fullName: "platform/environment-reset",
          url: "https://jenkins.internal/job/environment-reset/",
          buildable: true,
          inQueue: false,
          lastBuild: {
            number: 73,
            url: "https://jenkins.internal/job/environment-reset/73/",
            building: false,
            result: "SUCCESS",
            startedAt: "2026-08-24T02:00:00.000Z",
            durationMs: 12_000,
          },
        }),
      });
    },
  );
  await page.getByLabel("任务名称").fill(`${suiteName} updated`);
  await page.getByLabel("优先级（-100 到 100）").fill("42");
  await page.getByLabel("并发度（同时在途执行数）").fill("3");
  await expect(page.locator('select[name="retryMode"]')).toHaveValue("round");
  await expect(page.getByLabel("重试次数上限")).toHaveValue("0");
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    await page.getByRole("combobox", { name: "失败重跑方式" }).scrollIntoViewIfNeeded();
    await expectUiIntegrity(page);
    await captureUi(page, `case-suite-default-round-${viewport.width}`);
  }
  await page.getByLabel("重试次数上限").fill("2");
  await page.getByRole("button", { name: "添加规则" }).click();
  await expect(page.getByText(/命中后从本轮起持续生效/u)).toBeVisible();
  await expect(page.getByText(/每条规则只在指定轮次内判断/u)).toBeVisible();
  await page.getByLabel("规则 1 判断轮次").fill("2");
  await page.getByLabel("规则 1 上轮通过率上限").fill("20");
  await page.getByLabel("规则 1 剩余用例下限").fill("50");
  await page.getByLabel("规则 1 命中并发").fill("10");
  await page.getByRole("button", { name: "添加恢复步骤" }).click();
  await page.getByLabel("恢复步骤 1 暂停轮次").fill("1");
  await page
    .getByLabel("恢复步骤 1 Jenkins 任务链接")
    .fill("https://jenkins.internal/job/environment-reset/");
  await page.getByLabel("恢复步骤 1 API 密钥").fill("e2e-user:e2e-api-token");
  await page.getByLabel("恢复步骤 1 成功后等待分钟").fill("3");
  await page.getByRole("button", { name: "测试恢复步骤 1 Jenkins 配置" }).click();
  await expect(page.getByText("连接成功 · platform/environment-reset")).toBeVisible();
  await expect(page.getByText(/上一构建 #73 成功/u)).toBeVisible();
  await expect(page.getByText(/只读取任务与上一构建信息，不会触发构建/u)).toBeVisible();
  await page.getByRole("button", { name: "添加恢复步骤" }).click();
  await page.getByLabel("恢复步骤 2 暂停轮次").fill("1");
  await page
    .getByLabel("恢复步骤 2 Jenkins 任务链接")
    .fill("https://jenkins.internal/job/database-reset/");
  await page.getByLabel("恢复步骤 2 API 密钥").fill("e2e-user:second-api-token");
  await page.getByLabel("恢复步骤 2 成功后等待分钟").fill("7");
  await expect(page.getByText("同一轮可配置多个环境并行 Rebuild")).toBeVisible();
  await page.getByLabel("排队超时（分钟）").fill("7");
  await page
    .locator(".global-run-runner", { hasText: runner.name })
    .locator('input[type="checkbox"]')
    .check();
  await page.getByLabel("Runner 标签（逗号分隔）").fill("linux, lifecycle");
  await expect(page.getByText("参数模板")).toHaveCount(0);
  await expect(page.locator('[name="parameters"]')).toHaveCount(0);
  const adapterConfigurationField = page.locator('input[name="adapterSuiteName"]');
  const retryOrchestrationCards = page.locator(".retry-orchestration-card");
  for (const viewport of [
    { width: 1536, height: 1024 },
    { width: 1024, height: 768 },
  ]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expectUiIntegrity(page);
    await retryOrchestrationCards.first().scrollIntoViewIfNeeded();
    await expectHorizontalIntegrity(retryOrchestrationCards.first());
    await captureUi(page, `case-suite-dynamic-concurrency-${viewport.width}`);
    await retryOrchestrationCards.nth(1).scrollIntoViewIfNeeded();
    await expectHorizontalIntegrity(retryOrchestrationCards.nth(1));
    await captureUi(page, `case-suite-round-recovery-${viewport.width}`);
    await adapterConfigurationField.scrollIntoViewIfNeeded();
    await captureUi(page, `case-suite-execution-policy-${viewport.width}`);
  }
  await page.setViewportSize({ width: 1536, height: 1024 });
  await page.getByRole("button", { name: "保存修改" }).click();
  await expect(page.locator(".toast-viewport").getByRole("status")).toContainText("用例任务已更新");
  const retryPolicy = await browserJson<{
    policy: {
      retryConcurrencyRules: Array<{ concurrency: number; remainingRunsMinimum?: number }>;
      roundRecoveryRules: Array<{ apiKeyConfigured: boolean; apiKey?: string }>;
    };
  }>(page, `/api/v1/case-suites/${suite.body.id}`);
  expect(retryPolicy.body.policy.retryConcurrencyRules).toEqual([
    expect.objectContaining({ concurrency: 10, remainingRunsMinimum: 50 }),
  ]);
  expect(retryPolicy.body.policy.roundRecoveryRules).toEqual([
    expect.objectContaining({ apiKeyConfigured: true }),
    expect.objectContaining({ apiKeyConfigured: true }),
  ]);
  expect(retryPolicy.body.policy.roundRecoveryRules[0]).not.toHaveProperty("apiKey");
  expect(retryPolicy.body.policy.roundRecoveryRules[1]).not.toHaveProperty("apiKey");
  expect(JSON.stringify(retryPolicy.body)).not.toContain("e2e-api-token");
  expect(JSON.stringify(retryPolicy.body)).not.toContain("second-api-token");

  const suiteMutationUrl = `**/api/v1/case-suites/${encodeURIComponent(suite.body.id)}`;
  await page.route(suiteMutationUrl, async (route) => {
    if (route.request().method() !== "PATCH") {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "CASE_SUITE_REVISION_CONFLICT",
          message: "用例任务已被他人修改，请刷新后重试。",
          requestId: "case-suite-conflict-e2e",
        },
      }),
    });
  });
  const suiteDescription = page.getByLabel("任务说明");
  await suiteDescription.fill("尚未保存的本地修改");
  await page.getByRole("button", { name: "保存修改" }).click();
  const conflictDialog = page.getByRole("dialog", { name: "用例任务已被其他人修改" });
  await expect(conflictDialog).toBeVisible();
  await expect(conflictDialog).toContainText("为避免覆盖其他人的修改");
  await expect(conflictDialog.getByRole("button", { name: "重新加载最新内容" })).toBeVisible();
  await expectUiIntegrity(page);
  await captureUi(page, "case-suite-concurrent-modification-dialog");
  await conflictDialog.getByRole("button", { name: "暂不重新加载" }).click();
  await expect(suiteDescription).toHaveValue("尚未保存的本地修改");
  await page.getByRole("button", { name: "保存修改" }).click();
  await expect(conflictDialog).toBeVisible();
  const reloaded = page.waitForNavigation();
  await conflictDialog.getByRole("button", { name: "重新加载最新内容" }).click();
  await reloaded;
  await expect(page.getByLabel("任务说明")).toHaveValue("lifecycle E2E suite");
  await page.unroute(suiteMutationUrl);

  await page.getByLabel("Cron（分 时 日 月 周）").fill("17 8 * * 1-5");
  await page.getByLabel("IANA 时区").fill("Asia/Shanghai");
  await page.getByLabel("错过触发").and(page.locator("select")).selectOption("skip");
  await page.getByRole("button", { name: "保存计划" }).click();
  await expect(page.locator(".toast-viewport").getByRole("status")).toContainText("计划触发已保存");

  const copyName = `${suiteName} copy`;
  await page.goto("/case-suites");
  await page.getByRole("button", { name: "创建任务" }).click();
  const copyDialog = page.getByRole("dialog", { name: "创建用例任务" });
  await copyDialog.getByText("复制任务", { exact: true }).click();
  await expect(copyDialog.getByRole("radio", { name: "复制任务", exact: true })).toBeChecked();
  await copyDialog.locator('select[aria-label="来源任务"]').selectOption(suite.body.id);
  await copyDialog.getByLabel("新任务名称").fill(copyName);
  await expect(copyDialog.getByText(/新任务使用独立 ID 和成员记录/u)).toBeVisible();
  const configurationOnly = copyDialog.getByLabel("仅复制配置，不复制用例", { exact: true });
  await expect(configurationOnly).not.toBeChecked();
  await configurationOnly.check();
  await expect(copyDialog.getByLabel("任务复制范围")).toContainText("不包含普通或 DDT 用例");

  for (const viewport of [
    { width: 1536, height: 1024 },
    { width: 1024, height: 768 },
  ]) {
    await page.setViewportSize(viewport);
    await expect(copyDialog).toBeVisible();
    await expect(configurationOnly).toBeChecked();
    expect(
      await copyDialog
        .locator(".suite-copy-scope")
        .evaluate((element) => getComputedStyle(element).flexDirection),
    ).toBe("row");
    expect(
      (await copyDialog.locator(".suite-copy-scope").boundingBox())!.height,
    ).toBeLessThanOrEqual(40);
    await expectUiIntegrity(page);
    await captureUi(page, `case-suite-copy-dialog-${viewport.width}`);
  }
  await page.setViewportSize({ width: 1536, height: 1024 });
  await configurationOnly.uncheck();
  await copyDialog.getByRole("button", { name: "复制并编辑" }).click();
  await expect(page.getByRole("heading", { name: copyName })).toBeVisible();
  await expect(page.getByRole("heading", { name: "2 个用例", exact: true })).toBeVisible();
  const copiedSuiteId = new URL(page.url()).pathname.split("/").at(-1)!;
  await page.getByRole("button", { name: "复制任务", exact: true }).click();
  const configurationDialog = page.getByRole("dialog", { name: "复制用例任务", exact: true });
  await expect(
    configurationDialog.getByLabel("仅复制配置，不复制用例", { exact: true }),
  ).not.toBeChecked();
  await configurationDialog.getByLabel("仅复制配置，不复制用例", { exact: true }).check();
  const configurationName = `${suiteName} configuration`;
  await configurationDialog.getByLabel("复制为新任务").fill(configurationName);
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1536, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    await expectUiIntegrity(page);
    await captureUi(page, `case-suite-configuration-copy-${viewport.width}`);
  }
  const configurationRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" && request.url().endsWith(`/case-suites/${copiedSuiteId}/copy`),
  );
  await configurationDialog.getByRole("button", { name: "复制任务", exact: true }).click();
  expect((await configurationRequest).postDataJSON()).toMatchObject({ includeCases: false });
  await expect(page.getByRole("heading", { name: configurationName, exact: true })).toBeVisible();
  await expect(page.getByText("任务中还没有用例", { exact: true })).toBeVisible();
  const configurationCopyId = new URL(page.url()).pathname.split("/").at(-1)!;
  const configurationCopy = await browserJson<{
    caseCount: number;
    items: unknown[];
    ddtItems: unknown[];
    policy: { concurrency: number; roundRecoveryRules: Array<{ apiKeyConfigured: boolean }> };
  }>(page, `/api/v1/case-suites/${configurationCopyId}`);
  expect(configurationCopy.body).toMatchObject({
    caseCount: 0,
    items: [],
    ddtItems: [],
    policy: {
      concurrency: 3,
      roundRecoveryRules: [
        expect.objectContaining({ apiKeyConfigured: true }),
        expect.objectContaining({ apiKeyConfigured: true }),
      ],
    },
  });
  // Hold the directory in its legitimate unsynchronized state while editing
  // configuration, so this regression does not depend on worker timing.
  const copiedDirectoryRequests = "**/api/v1/read-models/*/directory?**";
  let deferCopiedDirectory = true;
  let deferredDirectoryReads = 0;
  await page.route(copiedDirectoryRequests, async (route) => {
    const response = await route.fetch();
    if (!deferCopiedDirectory || !response.ok()) {
      await route.fulfill({ response });
      return;
    }
    deferredDirectoryReads += 1;
    const projection = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: { ...projection, synchronized: false } });
  });
  await page.goto(`/case-suites/${copiedSuiteId}`);
  await expect.poll(() => deferredDirectoryReads).toBeGreaterThan(0);
  await expect(page.getByText("正在准备目录，任务配置可直接编辑。", { exact: true })).toBeVisible();

  await page.getByLabel("并发度（同时在途执行数）").fill("5");
  await page.getByLabel("任务说明").fill("independently edited task copy");
  await page.getByRole("button", { name: "保存修改" }).click();
  await expect(page.locator(".toast-viewport").getByRole("status")).toContainText("用例任务已更新");
  const [copiedDetails, unchangedSource] = await Promise.all([
    browserJson<{ description: string; policy: { concurrency: number } }>(
      page,
      `/api/v1/case-suites/${encodeURIComponent(copiedSuiteId)}`,
    ),
    browserJson<{ description: string; policy: { concurrency: number } }>(
      page,
      `/api/v1/case-suites/${encodeURIComponent(suite.body.id)}`,
    ),
  ]);
  expect(copiedDetails.body).toMatchObject({
    description: "independently edited task copy",
    policy: { concurrency: 5 },
  });
  expect(unchangedSource.body).toMatchObject({
    description: "lifecycle E2E suite",
    policy: { concurrency: 3 },
  });
  deferCopiedDirectory = false;
  await page.unroute(copiedDirectoryRequests);
  const caseTree = page.getByRole("tree", { name: "任务用例树" });
  // Saving configuration commits before the copied task's background directory
  // snapshot is ready. Use the same bounded wait as the other snapshot checks.
  await expect(caseTree).toBeVisible({ timeout: 30_000 });
  // Large tasks keep package contents out of the DOM until the user expands one package. This is a
  // performance contract: rendering every small package eagerly can create tens of thousands of
  // rows and make the directory disclosure block the browser main thread.
  await expect(caseTree.locator(".suite-tree-case")).toHaveCount(0);
  await caseTree.locator(".ui-disclosure-label").first().click();
  await expect(caseTree.locator(".suite-tree-case")).toHaveCount(2);
  // A new snapshot remounts directory groups. Their controlled disclosure state must match the
  // remembered expansion so the next click closes the group and releases its rendered rows.
  const expandedPackage = await caseTree.locator(".ui-disclosure").first().elementHandle();
  expect(expandedPackage).not.toBeNull();
  await page.getByRole("button", { name: "刷新数据", exact: true }).click();
  await expect
    .poll(() => expandedPackage!.evaluate((element) => element.isConnected), { timeout: 30_000 })
    .toBe(false);
  await expect(caseTree.locator(".ui-disclosure").first()).toHaveAttribute("data-open", "true");
  await expect(caseTree.locator(".suite-tree-case")).toHaveCount(2);
  await expandedPackage!.dispose();
  await caseTree.locator(".ui-disclosure-label").first().click();
  await expect(caseTree.locator(".suite-tree-case")).toHaveCount(0);
  await caseTree.getByLabel(/^选择包 /u).check();
  await expect(page.getByRole("button", { name: "批量移除（2）" })).toBeVisible();
  await caseTree.scrollIntoViewIfNeeded();
  await captureUi(page, "case-suite-folder-selected-1536");
  await page.setViewportSize({ width: 1024, height: 768 });
  await caseTree.scrollIntoViewIfNeeded();
  await captureUi(page, "case-suite-folder-selected-1024");
  await page.setViewportSize({ width: 1536, height: 1024 });
  // Keep the directory snapshot stale while the authoritative DELETE response advances the
  // task revision. Empty state feedback must not wait for background statistics to catch up.
  const directoryRequests = "**/api/v1/read-models/*/directory?*";
  let releaseDirectory: () => void = () => {};
  const directoryGate = new Promise<void>((resolve) => {
    releaseDirectory = resolve;
  });
  await page.route(directoryRequests, async (route) => {
    await directoryGate;
    await route.continue();
  });
  try {
    await page.getByRole("button", { name: "批量移除（2）" }).click();
    await acceptSystemDialog(page, "移除任务用例", "确认移除", {
      label: "移除原因（必填）",
      value: "调整任务验证范围",
    });
    await expect(page.getByText("任务中还没有用例")).toBeVisible();
  } finally {
    releaseDirectory();
    await page.unrouteAll({ behavior: "wait" });
  }

  // Removing members must advance the editor revision without a page reload.
  await page.getByLabel("任务说明").fill("saved after removing members");
  const savedAfterRemoval = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/api/v1/case-suites/${copiedSuiteId}`,
  );
  await page.getByRole("button", { name: "保存修改" }).click();
  expect((await savedAfterRemoval).status()).toBe(200);
  const savedCopy = await browserJson<{ description: string; caseCount: number }>(
    page,
    `/api/v1/case-suites/${copiedSuiteId}`,
  );
  expect(savedCopy.body).toMatchObject({
    description: "saved after removing members",
    caseCount: 0,
  });

  await page.goto(`/case-suites/${encodeURIComponent(suite.body.id)}`);
  await page.getByLabel(/启用（停用后/).uncheck();
  await page.getByLabel(/归档（保留历史记录/).check();
  await page.getByRole("button", { name: "保存修改" }).click();
  await expect(page.locator(".toast-viewport").getByRole("status")).toContainText("用例任务已更新");
  const disabledSuite = await browserJson<{
    enabled: boolean;
    status: string;
    policy: {
      priority: number;
      concurrency: number;
      retryLimit: number;
      retryConcurrencyRules: Array<{ concurrency: number }>;
      roundRecoveryRules: Array<{ apiKeyConfigured: boolean }>;
    };
  }>(page, `/api/v1/case-suites/${suite.body.id}`);
  expect(disabledSuite.body).toMatchObject({
    enabled: false,
    status: "archived",
    policy: {
      priority: 42,
      concurrency: 3,
      retryLimit: 2,
      retryConcurrencyRules: [expect.objectContaining({ concurrency: 10 })],
      roundRecoveryRules: [
        expect.objectContaining({ apiKeyConfigured: true }),
        expect.objectContaining({ apiKeyConfigured: true }),
      ],
    },
  });
  expect(disabledSuite.body.policy).not.toHaveProperty("parameters");

  const schedule = await browserJson<{
    items: Array<{ suiteId: string; missedRunPolicy: string }>;
  }>(page, "/api/v1/schedules");
  expect(schedule.body.items).toContainEqual(
    expect.objectContaining({ suiteId: suite.body.id, missedRunPolicy: "skip" }),
  );
});

test("source comparison, promotion, archive recovery and guarded deletion are observable", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await ensureAdministrator(page);
  const suffix = uniqueName("source-lifecycle");
  const project = await createProject(page, suffix);
  const className = `com.example.SourceLifecycle${Date.now()}Test`;
  const originalName = `${suffix}-v1.jar`;
  const candidateName = `${suffix}-v2.jar`;
  await importJar(page, project, originalName, className, ["original"]);
  await setAuthoritativeSource(page, project.id, originalName);
  await importJar(page, project, candidateName, className, ["original", "addedByCandidate"]);

  const sources = await browserJson<{
    items: Array<{
      id: string;
      originalFileName: string;
      authoritative: boolean;
      lifecycleStatus: string;
      revision: number;
    }>;
  }>(page, `/api/v1/case-sources?projectId=${encodeURIComponent(project.id)}&limit=200`);
  const original = sources.body.items.find((source) => source.originalFileName === originalName);
  const candidate = sources.body.items.find((source) => source.originalFileName === candidateName);
  expect(original).toBeTruthy();
  expect(candidate).toBeTruthy();
  expect(original!.authoritative).toBe(true);
  expect(candidate!.authoritative).toBe(false);

  await page.goto(`/case-sources/${encodeURIComponent(candidate!.id)}`);
  await page.getByRole("button", { name: "归档来源" }).click();
  await expect(page.getByText("来源已归档。")).toBeVisible();
  await page.getByRole("button", { name: "恢复为活跃" }).click();
  await expect(page.getByText("来源已恢复为活跃状态。")).toBeVisible();
  await page.getByRole("button", { name: "对比权威来源" }).click();
  await expect(page.getByText(/对比结果：新增 0、变更 1、消失 0、冲突 0/)).toBeVisible();
  await page.getByRole("button", { name: "确认同步为权威来源" }).click();
  await expect(page.getByText(/已同步为权威来源；匹配用例已生成不可变版本/)).toBeVisible();

  const promoted = await browserJson<{ source: { authoritative: boolean } }>(
    page,
    `/api/v1/case-sources/${candidate!.id}`,
  );
  expect(promoted.body.source.authoritative).toBe(true);
  const refreshedOriginal = await browserJson<{ source: { revision: number } }>(
    page,
    `/api/v1/case-sources/${original!.id}`,
  );
  const guardedDelete = await browserJson<{ error?: { code?: string } }>(
    page,
    `/api/v1/case-sources/${original!.id}`,
    { method: "DELETE", body: { expectedRevision: refreshedOriginal.body.source.revision } },
  );
  expect(guardedDelete.status).toBe(409);
  expect(guardedDelete.body.error?.code).toBe("CASE_SOURCE_IN_USE");
});

async function importJar(
  page: Page,
  project: { id: string; name: string; versionId: string; stageId: string },
  fileName: string,
  className: string,
  methodNames: string[],
  additionalClasses: Array<{ className: string; methodNames: string[] }> = [],
): Promise<void> {
  const classes = [{ className, methodNames }, ...additionalClasses];
  const jar = zipSync(
    Object.fromEntries(
      classes.map((fixture) => [
        `${fixture.className.replaceAll(".", "/")}.class`,
        buildClassFile({
          className: fixture.className,
          methods: fixture.methodNames.map((name) => ({
            name,
            annotations: [{ type: "Test" as const, values: { groups: ["lifecycle"] } }],
          })),
        }),
      ]),
    ),
  );
  await page.goto(
    `/cases/import?${new URLSearchParams({
      projectId: project.id,
      projectVersionId: project.versionId,
      testStageId: project.stageId,
    }).toString()}`,
  );
  await expect(page.locator(".global-project-switcher")).toContainText(project.name);
  await selectJarForInspection(page, {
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

async function findVersionCase(
  page: Page,
  projectId: string,
  projectVersionId: string,
  testStageId: string,
  className: string,
): Promise<{ id: string }> {
  const response = await browserJson<{ items: Array<{ id: string; className: string }> }>(
    page,
    `/api/v1/case-definitions?${new URLSearchParams({
      projectId,
      projectVersionId,
      testStageId,
      query: className,
      limit: "100",
    }).toString()}`,
  );
  expect(response.status).toBe(200);
  const definition = response.body.items.find((item) => item.className === className);
  expect(definition).toBeTruthy();
  return definition!;
}

async function createVersionSuite(
  page: Page,
  projectId: string,
  projectVersionId: string,
  name: string,
  caseDefinitionId: string,
): Promise<{ id: string }> {
  const suite = await browserJson<{ id: string }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: { projectId, projectVersionId, name },
  });
  expect(suite.status).toBe(201);
  const cases = await browserJson(
    page,
    `/api/v1/case-suites/${encodeURIComponent(suite.body.id)}/cases`,
    { method: "POST", body: { caseDefinitionIds: [caseDefinitionId], remark: "准备任务验证数据" } },
  );
  expect(cases.status).toBe(200);
  return suite.body;
}

async function registerRunner(
  page: Page,
  suffix: string,
): Promise<{ id: string; name: string; credential: string }> {
  const name = `Lifecycle runner ${suffix}`;
  const registration = await page.request.post("/api/v1/runner-agents/register", {
    headers: { authorization: `Bearer ${freshRunnerBootstrapToken()}` },
    data: {
      schemaVersion: 1,
      name,
      labels: ["linux", "java", "testng"],
      capabilities: lifecycleRunnerCapabilities,
      maxConcurrency: 2,
      os: "linux",
      architecture: "amd64",
      agentVersion: "0.9.0-e2e",
      protocolVersion: 1,
      terminalEnabled: false,
    },
  });
  expect(registration.status()).toBe(201);
  const identity = (await registration.json()) as { runnerId: string; credential: string };
  const runner = { id: identity.runnerId, name, credential: identity.credential };
  await refreshRunnerHeartbeat(page, runner);
  return runner;
}

async function refreshRunnerHeartbeat(
  page: Page,
  runner: { id: string; credential: string },
): Promise<void> {
  const heartbeat = await page.request.post(
    `/api/v1/runner-agents/${encodeURIComponent(runner.id)}/heartbeat`,
    {
      headers: { authorization: `Bearer ${runner.credential}` },
      data: {
        schemaVersion: 1,
        busySlots: 0,
        labels: ["linux", "java", "testng"],
        capabilities: lifecycleRunnerCapabilities,
        maxConcurrency: 2,
        agentVersion: "0.9.0-e2e",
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
}

async function createProject(
  page: Page,
  suffix: string,
): Promise<{ id: string; name: string; versionId: string; stageId: string }> {
  const name = `Lifecycle project ${suffix}`;
  const response = await browserJson<{ id: string; name: string }>(page, "/api/v1/projects", {
    method: "POST",
    body: { name, slug: `lifecycle-${suffix}` },
  });
  expect(response.status).toBe(201);
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${encodeURIComponent(response.body.id)}/versions`,
    { method: "POST", body: { name: "Lifecycle version" } },
  );
  expect(version.status).toBe(201);
  const stage = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${encodeURIComponent(response.body.id)}/versions/${encodeURIComponent(version.body.id)}/stages`,
    {
      method: "POST",
      body: { name: "Lifecycle stage", description: "Case suite lifecycle hierarchy" },
    },
  );
  expect(stage.status).toBe(201);
  await selectProjectContext(page, response.body.id);
  return {
    ...response.body,
    versionId: version.body.id,
    stageId: stage.body.id,
  };
}

async function setAuthoritativeSource(
  page: Page,
  projectId: string,
  originalFileName: string,
): Promise<void> {
  const sources = await browserJson<{
    items: Array<{ id: string; originalFileName: string }>;
  }>(page, `/api/v1/case-sources?projectId=${encodeURIComponent(projectId)}&limit=200`);
  const source = sources.body.items.find(
    (candidate) => candidate.originalFileName === originalFileName,
  );
  expect(source).toBeTruthy();
  const result = await browserJson(page, `/api/v1/case-sources/${source!.id}/authoritative`, {
    method: "PUT",
    body: { authoritative: true },
  });
  expect(result.status).toBe(200);
}

test("unlimited retry configuration preserves large counts, stop conditions and explicit recovery round lists", async ({
  page,
  browser,
}) => {
  await ensureAdministrator(page);
  const suffix = uniqueName("unlimited-retries");
  const project = await createProject(page, suffix);
  await selectProjectContext(page, project.id, project.versionId, project.stageId);
  const className = `example.UnlimitedRetry${Date.now()}Test`;
  await importJar(page, project, `${suffix}.jar`, className, ["verify"]);
  const definition = await findVersionCase(
    page,
    project.id,
    project.versionId,
    project.stageId,
    className,
  );
  const response = await browserJson<{ id: string }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: {
      projectId: project.id,
      projectVersionId: project.versionId,
      name: `无限重跑配置 ${suffix}`,
    },
  });
  expect(response.status).toBe(201);
  const suiteId = response.body.id;
  const added = await browserJson(page, `/api/v1/case-suites/${suiteId}/cases`, {
    method: "POST",
    body: { caseDefinitionIds: [definition.id], remark: "准备任务验证数据" },
  });
  expect(added.status).toBe(200);
  const runner = await registerRunner(page, suffix);
  await configureTaskExecution(page, suiteId, runner.id, {
    retryMode: "round",
    adapter: { enabled: false, suiteName: "", testName: "", environmentAddresses: [] },
  });
  await page.goto(`/case-suites/${suiteId}`);
  await page.getByLabel("重试次数上限").fill("25");
  await page.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(page.getByText("任务配置已保存", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("重试次数上限")).toHaveValue("25");
  await page.getByRole("checkbox", { name: "无限重跑", exact: true }).check();
  await expect(page.getByLabel("重试次数上限")).toBeDisabled();
  await page.getByRole("button", { name: "添加结束条件", exact: true }).click();
  await expect(page.getByRole("spinbutton", { name: "结束条件 1 轮次", exact: true })).toHaveValue(
    "10",
  );
  await page.getByRole("button", { name: "添加恢复步骤", exact: true }).click();
  const rounds = page.getByRole("textbox", { name: "恢复步骤 1 暂停轮次", exact: true });
  await rounds.fill("8*9");
  expect(
    await rounds.evaluate((element: HTMLInputElement) => element.validity.patternMismatch),
  ).toBe(true);
  await rounds.fill("7,10,13");
  expect(await rounds.evaluate((element: HTMLInputElement) => element.checkValidity())).toBe(true);
  const recoveryRow = page.locator("article").filter({ has: rounds });
  await recoveryRow
    .getByLabel("恢复步骤 1 Jenkins 任务链接")
    .fill("https://jenkins.internal/job/reset/");
  await recoveryRow.getByLabel("恢复步骤 1 API 密钥", { exact: true }).fill("fixture:token");
  const save = page.waitForResponse(
    (result) =>
      result.url().endsWith(`/api/v1/case-suites/${suiteId}`) &&
      result.request().method() === "PATCH",
  );
  await page.getByRole("button", { name: "保存修改", exact: true }).click();
  expect((await save).status()).toBe(200);
  await page.reload();
  await expect(page.getByRole("checkbox", { name: "无限重跑", exact: true })).toBeChecked();
  await expect(rounds).toHaveValue("7,10,13");
  const saved = await browserJson<{
    policy: {
      retryLimit: number;
      unlimitedRetries: boolean;
      retryStopRules: { afterRound: number; value: number }[];
      roundRecoveryRules: { afterRounds: number[] }[];
    };
  }>(page, `/api/v1/case-suites/${suiteId}`);
  expect(saved.body.policy).toMatchObject({
    retryLimit: 25,
    unlimitedRetries: true,
    retryStopRules: [{ afterRound: 10, value: 1000 }],
    roundRecoveryRules: [{ afterRounds: [7, 10, 13] }],
  });
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await page
      .getByText("轮次结束条件", { exact: true })
      .evaluate((element) =>
        element.closest(".ant-card")!.scrollIntoView({ block: "center", behavior: "instant" }),
      );
    await expectUiIntegrity(page);
    await captureUi(page, `unlimited-retries-${width}`);
    await recoveryRow.evaluate((element) =>
      element.scrollIntoView({ block: "center", behavior: "instant" }),
    );
    await expectUiIntegrity(page);
    await captureUi(page, `unlimited-recovery-${width}`);
  }
  await page.getByRole("button", { name: "切换到深色模式", exact: true }).click();
  await page
    .getByText("轮次结束条件", { exact: true })
    .evaluate((element) =>
      element.closest(".ant-card")!.scrollIntoView({ block: "center", behavior: "instant" }),
    );
  await expectUiIntegrity(page);
  await captureUi(page, "unlimited-retries-dark-1536");
  await page.getByRole("button", { name: "切换到浅色模式", exact: true }).click();
  await page.getByRole("button", { name: "开始执行", exact: true }).click();
  const executionDialog = page.getByRole("dialog", { name: "开始执行", exact: true });
  await executionDialog.locator('select[aria-label="执行用例任务"]').selectOption(suiteId);
  await expect(executionDialog.getByText(/无限重跑.*整轮重跑/)).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureUi(page, `unlimited-execute-dialog-${width}`);
  }
  await executionDialog.getByRole("button", { name: "取消", exact: true }).click();
  const executionRunner = await registerRunner(page, `${suffix}-execution`);
  await configureTaskExecution(page, suiteId, executionRunner.id);
  const current = await browserJson<{ revision: number }>(
    page,
    `/api/v1/case-suites/${suiteId}?view=summary`,
  );
  const update = await browserJson(page, `/api/v1/case-suites/${suiteId}`, {
    method: "PATCH",
    body: {
      expectedRevision: current.body.revision,
      policy: {
        retryStopRules: [
          { id: "browser-stop", afterRound: 1, metric: "remainingRuns", operator: "gt", value: 0 },
        ],
      },
    },
  });
  expect(update.status).toBe(200);
  await page.reload();
  const access = page.getByRole("region", { name: "任务公开执行链接", exact: true });
  await access.getByRole("button", { name: "生成本人的公开执行链接", exact: true }).click();
  const publicUrl = await access
    .getByRole("textbox", { name: "公开执行链接", exact: true })
    .inputValue();
  await page.goto(publicUrl);
  await expect(page.getByText("无限", { exact: true })).toBeVisible();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectUiIntegrity(page);
    await captureUi(page, `unlimited-public-task-${width}`);
  }
  const launched = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith(`/case-suites/${suiteId}/executions`),
  );
  await page.getByRole("button", { name: "执行任务", exact: true }).click();
  const started = await launched;
  expect(started.status(), await started.text()).toBe(201);
  const result = (await started.json()) as { batchId: string; progressPath: string };
  const claimed = await claimDeletionAttempt(page, executionRunner);
  await uploadDeletionLog(page, executionRunner, claimed, "conditional completion browser fixture");
  await completeDeletionAttempt(page, executionRunner, claimed, "failed");
  const summary = await browserJson<{
    status: string;
    policy: { retryCompletion: { round: number } };
  }>(page, `/api/v1/run-batches/${result.batchId}?view=summary`);
  expect(summary.body.status).toBe("succeeded");
  expect(summary.body.policy.retryCompletion.round).toBe(1);
  const anonymous = await browser.newContext();
  try {
    const visitor = await anonymous.newPage();
    for (const [label, viewer, url] of [
      ["private", page, `/run-batches/${result.batchId}`],
      ["public", visitor, new URL(result.progressPath, publicUrl).toString()],
    ] as const) {
      await viewer.goto(url);
      await expect(viewer.getByText(/按条件结束执行/)).toBeVisible({ timeout: 30000 });
      await expect(viewer.getByText(/第 1 轮 · 无限重跑/)).toBeVisible();
      await expect(viewer.getByText("0%", { exact: true }).first()).toBeVisible({ timeout: 30000 });
      for (const width of [1024, 1536]) {
        await viewer.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await expectUiIntegrity(viewer);
        await captureUi(viewer, `unlimited-${label}-result-${width}`);
      }
    }
  } finally {
    await anonymous.close();
  }
  const copied = await browserJson<{
    id: string;
    caseCount: number;
    policy: {
      unlimitedRetries?: boolean;
      retryStopRules?: { afterRound: number }[];
      roundRecoveryRules: { afterRounds?: number[] }[];
    };
  }>(page, `/api/v1/run-batches/${result.batchId}/failure-case-suite`, {
    method: "POST",
    body: { name: `未通过用例复制 ${suffix}` },
  });
  expect(copied.status).toBe(201);
  expect(copied.body.caseCount).toBe(1);
  expect(copied.body.policy.unlimitedRetries).toBe(true);
  expect(copied.body.policy.retryStopRules?.[0]?.afterRound).toBe(1);
  expect(copied.body.policy.roundRecoveryRules[0]?.afterRounds).toEqual([7, 10, 13]);
  expect(copied.body.policy).not.toHaveProperty("retryCompletion");
  const logLink = await browserJson<{ shareUrl: string }>(
    page,
    `/api/v1/run-attempts/${claimed.assignment.attemptId}/log-share`,
    { method: "POST", body: {} },
  );
  expect(logLink.status).toBe(200);
  await page.goto(logLink.body.shareUrl);
  const manualRequest = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname ===
        `/api/v1/run-attempts/${claimed.assignment.attemptId}/rerun`,
  );
  await page.getByRole("button", { name: "执行此用例", exact: true }).click();
  const manualResponse = await manualRequest;
  expect(manualResponse.status(), await manualResponse.text()).toBe(201);
  const manualBatch = (await manualResponse.json()) as { batchId: string };
  // Diagnostic reruns deliberately hide ordinary batch details; verify their supported log target instead.
  const hiddenManual = await browserJson(
    page,
    `/api/v1/run-batches/${manualBatch.batchId}?view=summary`,
  );
  expect(hiddenManual.status).toBe(404);
  const manualTargetPath = `/api/v1/case-log-reruns/${manualBatch.batchId}/log-target`;
  const manualClaim = await claimDeletionAttempt(page, executionRunner);
  await uploadDeletionLog(
    page,
    executionRunner,
    manualClaim,
    "manual rerun remains a single attempt",
  );
  await completeDeletionAttempt(page, executionRunner, manualClaim, "failed");
  const finishedManual = await browserJson(page, manualTargetPath);
  expect(finishedManual.status).toBe(200);
  expect(finishedManual.body).toMatchObject({
    batchId: manualBatch.batchId,
    batchStatus: "succeeded",
    attempt: { id: manualClaim.assignment.attemptId, status: "failed" },
  });
});
