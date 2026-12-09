import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { freshRunnerBootstrapToken } from "./support/runner-bootstrap";
import {
  browserJson,
  ensureAdministrator,
  login,
  selectProjectContext,
  uniqueName,
} from "./support/session";
import { expectUiIntegrity } from "./support/ui-guard";
import {
  createInitializationProject,
  seedInitializationSource,
} from "./support/version-initialization";

test("the lock owner can search for editors, grant task access and revoke it", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  await ensureAdministrator(page);
  const { projectId } = await createInitializationProject(page);
  const { suiteId, suiteName, projectVersionId, testStageId, classId } =
    await seedInitializationSource(page, projectId);
  const scope = { projectId, projectVersionId, testStageId };
  const suitePath = `/case-suites/${suiteId}?${new URLSearchParams(scope)}`;
  const endpoint = `/api/v1/case-suites/${suiteId}`;
  const editorPath = `${endpoint}/lock/editors`;
  const readSuite = (target: Page) =>
    browserJson<{ revision: number; caseCount: number; name: string; lockedBy: string }>(
      target,
      `${endpoint}?view=summary`,
    );
  const editor = await createAccount(page, "task-editor", "用例协作编辑人");
  const peer = await createAccount(page, "task-manager", "已有任务管理权限的协作者");
  const runnerName = uniqueName("lock-editor-runner");
  const runnerResponse = await page.request.post("/api/v1/runner-agents/register", {
    headers: { authorization: `Bearer ${freshRunnerBootstrapToken()}` },
    data: {
      schemaVersion: 1,
      name: runnerName,
      labels: ["linux"],
      capabilities: ["executor:testng-v1"],
      maxConcurrency: 1,
      os: "linux",
      architecture: "amd64",
      agentVersion: "0.9.0-e2e",
      protocolVersion: 1,
      terminalEnabled: false,
    },
  });
  expect(runnerResponse.status()).toBe(201);
  const unrelated = await browserJson<{ id: string }>(page, "/api/v1/case-suites", {
    method: "POST",
    body: { projectId, projectVersionId, name: "本项目中的另一个任务" },
  });
  expect(unrelated.status).toBe(201);
  expect(
    (
      await browserJson(page, `/api/v1/users/${peer.id}/project-roles`, {
        method: "POST",
        body: { projectId, roleId: "00000000-0000-7000-8100-000000000003" },
      })
    ).status,
  ).toBe(204);
  await selectProjectContext(page, projectId, projectVersionId, testStageId);
  await page.goto("/case-suites");
  const card = page.getByRole("article", { name: `任务 ${suiteName}`, exact: true });
  await card.getByRole("button", { name: `锁定任务 ${suiteName}`, exact: true }).click();
  await page
    .getByRole("dialog", { name: "锁定任务", exact: true })
    .getByRole("button", { name: "确认锁定任务" })
    .click();
  const open = () => page.getByRole("button", { name: /^可编辑人 /u }).click();
  await card.getByRole("button", { name: /^可编辑人 /u }).click();
  const dialog = page.getByRole("dialog", { name: "可编辑人", exact: true });
  const search = dialog.getByRole("combobox", { name: "搜索用户" });
  await expect(dialog.getByText("目前只有锁定人可以编辑任务。")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "保存名单" })).toBeDisabled();
  const screenshots = process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? testInfo.outputPath("screenshots");
  await mkdir(screenshots, { recursive: true });
  for (const [account, width] of [
    [editor, 1024],
    [peer, 1536],
  ] as const) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await search.fill(account.username);
    const option = page
      .locator(".ant-select-dropdown:visible")
      .getByText(`${account.displayName}（${account.username}）`, { exact: true });
    await expect(option).toBeVisible();
    await page.screenshot({
      path: resolve(screenshots, `task-editor-search-${width}.png`),
      animations: "disabled",
    });
    await option.click();
    await expect(dialog.getByRole("button", { name: `移除 ${account.username}` })).toBeVisible();
  }
  await dialog.getByRole("button", { name: "保存名单" }).click();
  await expect(dialog).toHaveCount(0);
  await page.goto(suitePath);
  await open();
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expect(dialog.getByRole("button", { name: `移除 ${editor.username}` })).toBeVisible();
    await expect(dialog.getByRole("button", { name: `移除 ${peer.username}` })).toBeVisible();
    await expectUiIntegrity(page);
    await page.screenshot({
      path: resolve(screenshots, `task-editor-roster-${width}.png`),
      animations: "disabled",
    });
  }
  await dialog.getByRole("button", { name: "取消", exact: true }).click();

  const editorContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const peerContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const edited = await editorContext.newPage();
    await edited.goto("/login");
    await login(edited, editor.username, editor.password);
    await edited.goto(suitePath);
    await expect(edited.getByRole("heading", { name: suiteName, exact: true })).toBeVisible();
    await expect(edited.getByRole("button", { name: "保存修改", exact: true })).toBeEnabled();
    await expect(
      edited.getByRole("button", { name: /^(可编辑人|解除锁定|归档任务|删除任务|立即执行)/u }),
    ).toHaveCount(0);
    await edited.getByRole("button", { name: /选择包 com\.example/u }).click();
    await expect(
      edited.getByText("InitializationPaymentTest", { exact: false }).first(),
    ).toBeVisible();
    const before = await readSuite(edited);
    expect(before.status).toBe(200);
    expect(before.body.caseCount).toBe(2);
    const taskName = "授权后更新的任务";
    const form = edited.locator("#suite-settings");
    await form.getByLabel("任务名称", { exact: true }).fill(taskName);
    await form.getByRole("checkbox", { name: runnerName, exact: false }).check();
    await form.getByRole("button", { name: "保存修改", exact: true }).click();
    await expect(edited.getByRole("heading", { name: taskName, exact: true })).toBeVisible();
    expect((await readSuite(edited)).body).toMatchObject({
      name: taskName,
      revision: before.body.revision + 1,
      lockedBy: before.body.lockedBy,
    });
    const membership = { caseDefinitionIds: [classId], remark: "授权编辑普通用例范围" };
    expect(
      (
        await browserJson<{ caseCount: number }>(edited, `${endpoint}/cases`, {
          method: "DELETE",
          body: membership,
        })
      ).body.caseCount,
    ).toBe(1);
    expect(
      (
        await browserJson<{ caseCount: number }>(edited, `${endpoint}/cases`, {
          method: "POST",
          body: membership,
        })
      ).body.caseCount,
    ).toBe(2);
    expect(
      (await browserJson(edited, `/api/v1/case-suites/${unrelated.body.id}?view=summary`)).status,
    ).toBe(403);

    const manager = await peerContext.newPage();
    await manager.goto("/login");
    await login(manager, peer.username, peer.password);
    await manager.goto(suitePath);
    await expect(manager.getByRole("link", { name: "添加 DDT 用例", exact: true })).toBeVisible();
    const authorized = await readSuite(manager);
    for (const [address, method, body] of [
      [editorPath, "GET", undefined],
      [`${editorPath}?query=${encodeURIComponent(editor.username)}`, "GET", undefined],
      [
        editorPath,
        "PUT",
        { expectedRevision: authorized.body.revision, userIds: Array.of<string>() },
      ],
      [`${endpoint}/lock`, "PUT", { expectedRevision: authorized.body.revision, locked: false }],
      [endpoint, "PATCH", { expectedRevision: authorized.body.revision, archived: true }],
      [endpoint, "DELETE", { expectedRevision: authorized.body.revision }],
    ] as const) {
      const denied = await browserJson<{ error: { code: string } }>(manager, address, {
        method,
        ...(body ? { body } : {}),
      });
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe("CASE_SUITE_LOCKED");
    }
    const ddt = await browserJson<{ id: string }>(
      page,
      `/api/v1/ddt/cases/PAY-1?${new URLSearchParams(scope)}`,
    );
    expect(ddt.status).toBe(200);
    expect(
      (
        await browserJson<{ caseCount: number }>(manager, `${endpoint}/ddt-cases`, {
          method: "DELETE",
          body: { ddtCaseIds: [ddt.body.id], remark: "授权编辑 DDT 用例范围" },
        })
      ).body.caseCount,
    ).toBe(1);
    expect(
      (
        await browserJson<{ caseCount: number }>(manager, `${endpoint}/ddt-cases`, {
          method: "POST",
          body: { testStageId, caseIds: ["PAY-1"], remark: "重新加入 DDT 用例" },
        })
      ).body.caseCount,
    ).toBe(2);

    await page.reload();
    await open();
    const removeEditor = dialog.getByRole("button", { name: `移除 ${editor.username}` });
    await removeEditor.click();
    const concurrentEdit = await browserJson(page, endpoint, {
      method: "PATCH",
      body: {
        description: "在名单编辑期间更新任务说明",
        expectedRevision: (await readSuite(page)).body.revision,
      },
    });
    expect(concurrentEdit.status).toBe(200);
    await dialog.getByRole("button", { name: "保存名单" }).click();
    const conflict = page.getByRole("dialog", { name: "用例任务已被其他人修改", exact: true });
    await expect(conflict).toBeVisible();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      await page.screenshot({
        path: resolve(screenshots, `task-editor-conflict-${width}.png`),
        animations: "disabled",
      });
    }
    await conflict.getByRole("button", { name: "重新加载最新内容" }).click();
    await expect(conflict).toHaveCount(0);
    await expect(removeEditor).toBeVisible();
    await expect(dialog.getByRole("button", { name: "保存名单" })).toBeDisabled();
    await removeEditor.click();
    await dialog.getByRole("button", { name: "保存名单" }).click();
    await expect(dialog).toHaveCount(0);
    expect((await readSuite(edited)).status).toBe(403);
    await edited.reload();
    await expect(edited.getByRole("heading", { name: "没有访问权限" })).toBeVisible();

    const current = await readSuite(page);
    const unlocking = await browserJson<{ revision: number }>(page, `${endpoint}/lock`, {
      method: "PUT",
      body: { expectedRevision: current.body.revision, locked: false },
    });
    expect(unlocking.status).toBe(200);
    expect(
      (
        await browserJson(page, `${endpoint}/lock`, {
          method: "PUT",
          body: { expectedRevision: unlocking.body.revision, locked: true },
        })
      ).status,
    ).toBe(200);
    await expect
      .poll(async () => (await browserJson<{ items: unknown[] }>(page, editorPath)).body.items)
      .toEqual([]);
  } finally {
    await editorContext.close();
    await peerContext.close();
  }
});

async function createAccount(page: Page, prefix: string, displayName: string) {
  const username = uniqueName(prefix);
  const password = "TaskEditor!Password123";
  const result = await browserJson<{ id: string }>(page, "/api/v1/users", {
    method: "POST",
    body: { username, displayName, password, forcePasswordChange: false },
  });
  expect(result.status).toBe(201);
  return { id: result.body.id, username, displayName, password };
}
