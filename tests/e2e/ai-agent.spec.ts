import { expect, test, type Page } from "@playwright/test";
import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { COTEST_ADAPTER_CAPABILITY, DDT_CASE_ID_CAPABILITY } from "@autoforge/domain";
import { freshRunnerBootstrapToken } from "./support/runner-bootstrap";
import { browserJson, ensureAdministrator, uniqueName } from "./support/session";
import { configureTaskExecution } from "./support/task-execution";
import { expectPageFitsViewport, expectUiIntegrity } from "./support/ui-guard";
import {
  createInitializationProject,
  seedInitializationSource,
} from "./support/version-initialization";

type Callback = { id: string; body: Record<string, string> };

test("async AI Agent acknowledges, scopes, executes and delivers external requests", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(180_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await ensureAdministrator(page);
  const project = await createInitializationProject(page);
  const versionName = "2.3.1";
  const otherVersionName = "2.3.2";
  const fixture = await seedInitializationSource(page, project.projectId, versionName);
  const otherVersion = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${project.projectId}/versions`,
    {
      method: "POST",
      body: { name: otherVersionName },
    },
  );
  expect(otherVersion.status).toBe(201);
  expect(
    (
      await browserJson(page, "/api/v1/case-suites", {
        method: "POST",
        body: {
          projectId: project.projectId,
          projectVersionId: otherVersion.body.id,
          name: fixture.suiteName,
        },
      })
    ).status,
  ).toBe(201);
  const viewer = await account(page, project.projectId, [
    "project.read",
    "case_suite.read",
    "run.read",
  ]);
  const operator = await account(page, project.projectId, [
    "project.read",
    "case_suite.read",
    "run.read",
    "run.create",
    "run.cancel",
  ]);
  await configureTaskExecution(page, fixture.suiteId, await registerRunner(page), {
    concurrency: 1,
  });

  const calls = new Map<string, { name: string; args: object }>();
  const modelMessages = new Map<string, Array<{ role: string; content: string }>>();
  const callbacks: Callback[] = [];
  const deliveries: Callback[] = [];
  let rejectCallbackFor: string | undefined;
  const receivedModel = deferred();
  const revokedRequest = "再次发起回归任务";
  const modelReceivedRevokedRequest = deferred();
  const releaseRevokedRequest = deferred();
  let pendingQuery = true;
  const server = createServer(async (incoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (incoming.url === "/callback") {
      const callback = { id: String(incoming.headers["idempotency-key"]), body };
      deliveries.push(callback);
      if (callback.id === rejectCallbackFor) {
        rejectCallbackFor = undefined;
        response.writeHead(503).end();
        return;
      }
      callbacks.push(callback);
      response.writeHead(204).end();
      return;
    }
    const messages = body.messages as Array<{ role: string; content: string }>;
    const text = messages.at(-1)!.content;
    modelMessages.set(text, messages);
    const tool = calls.get(text);
    if (pendingQuery && tool?.name === "list_tasks") {
      pendingQuery = false;
      await receivedModel.promise;
      response.writeHead(429, { "retry-after": "1" }).end();
      return;
    }
    if (text === revokedRequest) {
      modelReceivedRevokedRequest.resolve();
      await releaseRevokedRequest.promise;
    }
    response.writeHead(tool ? 200 : 400, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        tool
          ? {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "tool-call",
                        type: "function",
                        function: {
                          name: tool.name,
                          arguments: JSON.stringify(tool.args),
                        },
                      },
                    ],
                  },
                },
              ],
            }
          : { error: "Unexpected test model input" },
      ),
    );
  });
  await new Promise<void>((listen) => server.listen(0, "127.0.0.1", listen));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const model = await browserJson<{ revision: number }>(
      page,
      "/api/v1/ai-analysis/configuration",
    );
    expect(
      (
        await browserJson(page, "/api/v1/ai-analysis/configuration", {
          method: "PUT",
          body: {
            revision: model.body.revision,
            configuration: {
              enabled: false,
              baseUrl: `${origin}/v1`,
              modelId: "agent-fixture",
              timeoutSeconds: 30,
            },
          },
        })
      ).status,
    ).toBe(200);

    await page.goto("/settings/platform?section=agent");
    await expect(page.getByRole("heading", { name: "异步助手", exact: true })).toBeVisible();
    await page.getByRole("switch", { name: "启用异步助手" }).click();
    await page.getByRole("textbox", { name: "结果回调地址" }).fill(`${origin}/callback`);
    await page.getByRole("button", { name: "保存配置" }).click();
    const keyDialog = page.getByRole("dialog", { name: "异步助手接入密钥" });
    const key = (await keyDialog.getByLabel("接入密钥", { exact: true }).innerText()).trim();
    expect(key).toMatch(/^af_agent_[\w-]{43}$/u);
    await keyDialog.getByRole("button", { name: "完成" }).click();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      const directory = process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? testInfo.outputDir;
      await mkdir(directory, { recursive: true });
      await page.screenshot({
        path: resolve(directory, `async-ai-agent-${width}.png`),
        animations: "disabled",
      });
    }

    const endpoint = "/api/v1/ai-agent/requests";
    const headers = { authorization: `Bearer ${key}` };
    async function submit(
      username: string,
      content: string,
      options: { idempotencyKey?: string; newSession?: boolean } = {},
    ) {
      const { idempotencyKey, newSession } = options;
      const response = await request.post(endpoint, {
        headers: { ...headers, ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) },
        data: { username, content, ...(newSession === undefined ? {} : { newSession }) },
      });
      expect(response.status()).toBe(202);
      const receipt = (await response.json()) as {
        requestId: string;
        sessionId: string;
        username: string;
        content: string;
        message: string;
      };
      expect(receipt).toMatchObject({ username, content });
      expect(receipt.sessionId).toMatch(/^[\w-]+$/u);
      expect(receipt.message).toContain("正在处理中");
      return receipt.requestId;
    }
    async function receivedCallback(id: string) {
      await expect
        .poll(() => callbacks.some((callback) => callback.id === id), { timeout: 40_000 })
        .toBe(true);
      return callbacks.find((item) => item.id === id)!.body;
    }
    async function result(id: string) {
      const body = await receivedCallback(id);
      expect(Object.keys(body).sort()).toEqual(["content", "username"]);
      return { username: body.username!, content: body.content! };
    }
    const status = async (id: string) =>
      (await (await request.get(`${endpoint}/${id}`, { headers })).json()) as {
        sessionId: string;
        status: string;
        callbackAttempts: number;
      };

    expect(
      (
        await request.post(endpoint, {
          headers: { authorization: `Bearer af_agent_${"x".repeat(43)}` },
          data: { username: viewer.username, content: "查询" },
        })
      ).status(),
    ).toBe(401);
    expect(
      (
        await request.post(endpoint, {
          headers,
          data: { username: uniqueName("unknown-agent-user"), content: "查询" },
        })
      ).status(),
    ).toBe(403);
    expect((await request.get("/api/v1/ai-agent/history", { headers })).status()).toBe(401);
    const taskQuery = "  查该项目的用例任务  ";
    const selection = { project: project.name, version: versionName };
    calls.set(taskQuery, { name: "list_tasks", args: { ...selection, query: null } });
    const queryId = await submit(viewer.username, taskQuery, { idempotencyKey: "query-replay" });
    rejectCallbackFor = queryId;
    expect(await submit(viewer.username, taskQuery, { idempotencyKey: "query-replay" })).toBe(
      queryId,
    );
    const projectQuery = "查询我能查看的项目";
    calls.set(projectQuery, { name: "list_projects", args: { query: null } });
    const projectQueryId = await submit(viewer.username, projectQuery);
    expect((await status(projectQueryId)).sessionId).toBe((await status(queryId)).sessionId);
    expect(callbacks).toHaveLength(0);
    receivedModel.resolve();
    expect(await result(queryId)).toEqual({
      username: viewer.username,
      content: expect.stringContaining(fixture.suiteName),
    });
    await expect.poll(async () => (await status(queryId)).status).toBe("delivered");
    const queryDeliveries = deliveries.filter((callback) => callback.id === queryId);
    expect(queryDeliveries).toHaveLength(2);
    expect(queryDeliveries[0]).toEqual(queryDeliveries[1]);

    const visibleProjects = await result(projectQueryId);
    expect(visibleProjects.content).toContain(project.name);
    expect(visibleProjects.content).not.toContain("默认项目");
    expect(modelMessages.get(projectQuery)?.slice(1, -1)).toEqual([
      { role: "user", content: taskQuery },
      { role: "assistant", content: expect.stringContaining(fixture.suiteName) },
    ]);

    const start = `执行 ${versionName} 版本的${fixture.suiteName}，环境 IP 使用 127.0.0.2，并发 1`;
    calls.set(start, {
      name: "start_task",
      args: {
        project: null,
        version: versionName,
        task: fixture.suiteName,
        environmentAddresses: ["127.0.0.2"],
        concurrency: 1,
      },
    });
    const deniedId = await submit(viewer.username, start);
    expect((await result(deniedId)).content).toContain("没有执行此操作的权限");
    expect((await browserJson(page, `/api/v1/run-batches/${deniedId}/overview`)).status).toBe(404);
    const run = await submit(operator.username, start, { idempotencyKey: "start-replay" });
    await expect.poll(async () => (await status(run)).status, { timeout: 30_000 }).toBe("waiting");
    expect(await submit(operator.username, start, { idempotencyKey: "start-replay" })).toBe(run);
    expect(modelMessages.get(start)?.map(({ role }) => role)).toEqual(["system", "user"]);
    expect((await status(run)).sessionId).not.toBe((await status(queryId)).sessionId);
    expect(callbacks.some((callback) => callback.id === run)).toBe(false);
    const runningBatch = await browserJson<{ sequenceNumber: number; suiteId: string }>(
      page,
      `/api/v1/run-batches/${run}?view=summary`,
    );
    expect(runningBatch.body.suiteId).toBe(fixture.suiteId);
    const batchReference = `#${runningBatch.body.sequenceNumber}`;
    for (const [action, content, task, batch] of [
      ["pause", "暂停它", null, batchReference],
      ["resume", `继续 ${versionName} 的${fixture.suiteName}`, fixture.suiteName, null],
      ["stop", `停止批次 ${batchReference}`, null, batchReference],
    ] as const) {
      calls.set(content, {
        name: "control_execution",
        args: { ...selection, action, batch, task, reason: null },
      });
      const controlId = await submit(operator.username, content);
      expect((await result(controlId)).content).toContain(
        { pause: "已停止新增调度", resume: "已恢复调度", stop: "已终止" }[action],
      );
      if (action === "pause")
        expect(
          modelMessages.get(content)?.find(({ role }) => role === "assistant")?.content,
        ).toContain(batchReference);
    }
    expect((await result(run)).content).toContain("已终止");
    const batch = await browserJson<{
      requestedBy: { username: string };
      terminatedBy: { username: string };
      environmentAddresses: string[];
    }>(page, `/api/v1/run-batches/${run}?view=summary`);
    expect(batch.status).toBe(200);
    expect(batch.body).toMatchObject({
      requestedBy: { username: operator.username },
      terminatedBy: { username: operator.username },
      environmentAddresses: ["127.0.0.2"],
    });
    calls.set("查询本次执行", {
      name: "list_executions",
      args: { ...selection, task: fixture.suiteName, batch: batchReference },
    });
    expect((await result(await submit(viewer.username, "查询本次执行"))).content).toContain(
      "已终止",
    );

    const approximate = `执行 ${versionName} 的初始化混合任务`;
    calls.set(approximate, {
      name: "start_task",
      args: { ...calls.get(start)!.args, task: "初始化混合任务" },
    });
    const approximateId = await submit(operator.username, approximate);
    expect((await result(approximateId)).content).toContain("请提供要执行的完整任务名");
    expect((await browserJson(page, `/api/v1/run-batches/${approximateId}/overview`)).status).toBe(
      404,
    );

    const ambiguous = `执行${fixture.suiteName}，环境 IP 使用 127.0.0.2，并发 1`;
    calls.set(ambiguous, {
      name: "start_task",
      args: { ...calls.get(start)!.args, version: null },
    });
    const ambiguousId = await submit(operator.username, ambiguous);
    const options = (await result(ambiguousId)).content;
    expect(options).toContain(`${project.name} / ${versionName} / ${fixture.suiteName}`);
    expect(options).toContain(`${project.name} / ${otherVersionName} / ${fixture.suiteName}`);
    expect((await browserJson(page, `/api/v1/run-batches/${ambiguousId}/overview`)).status).toBe(
      404,
    );
    const chosenNumber = options
      .split("\n")
      .find((line) => line.includes(` / ${versionName} / `))
      ?.match(/^([1-5])\./u)?.[1];
    expect(chosenNumber).toBeDefined();
    const choose = `第${chosenNumber}个`;
    const chosenId = await submit(operator.username, choose);
    await expect
      .poll(async () => (await status(chosenId)).status, { timeout: 30_000 })
      .toBe("waiting");
    expect(modelMessages.has(choose)).toBe(false);
    const chosenBatch = await browserJson<{ suiteId: string; environmentAddresses: string[] }>(
      page,
      `/api/v1/run-batches/${chosenId}?view=summary`,
    );
    expect(chosenBatch.body).toMatchObject({
      suiteId: fixture.suiteId,
      environmentAddresses: ["127.0.0.2"],
    });
    expect(
      (
        await browserJson(page, `/api/v1/run-batches/${chosenId}/terminate`, {
          method: "POST",
          body: { reason: "结束会话选项测试" },
        })
      ).status,
    ).toBe(200);

    calls.set(revokedRequest, calls.get(start)!);
    const revokedId = await submit(operator.username, revokedRequest);
    await modelReceivedRevokedRequest.promise;
    expect(
      (
        await browserJson(
          page,
          `/api/v1/users/${operator.id}/project-roles/${project.projectId}/${operator.roleId}`,
          { method: "DELETE" },
        )
      ).status,
    ).toBe(204);
    releaseRevokedRequest.resolve();
    expect((await result(revokedId)).content).toContain("没有执行此操作的权限");
    expect((await browserJson(page, `/api/v1/run-batches/${revokedId}/overview`)).status).toBe(404);

    const newTopic = "新会话，查询当前项目";
    calls.set(newTopic, calls.get(projectQuery)!);
    const reset = { idempotencyKey: "new-topic", newSession: true };
    const resetId = await submit(viewer.username, newTopic, reset);
    const newSessionId = (await status(resetId)).sessionId;
    expect(newSessionId).not.toBe((await status(queryId)).sessionId);
    expect(await submit(viewer.username, newTopic, reset)).toBe(resetId);
    expect((await result(resetId)).content).toContain(project.name);
    expect(modelMessages.get(newTopic)?.map(({ role }) => role)).toEqual(["system", "user"]);
    const followUp = "再查一次";
    calls.set(followUp, calls.get(projectQuery)!);
    const followUpId = await submit(viewer.username, followUp);
    expect((await status(followUpId)).sessionId).toBe(newSessionId);
    expect((await result(followUpId)).content).toContain(project.name);
    expect(
      modelMessages
        .get(followUp)
        ?.filter(({ role }) => role === "user")
        .map(({ content }) => content),
    ).toEqual([newTopic, followUp]);

    await page.getByRole("button", { name: "调用记录", exact: true }).click();
    const history = page.getByRole("dialog", { name: "异步助手调用记录" });
    await history.getByRole("textbox", { name: "调用者用户名" }).fill(viewer.username);
    await history.getByRole("button", { name: "筛选" }).click();
    const row = history.getByRole("row", { name: /新会话，查询当前项目/u });
    await row.getByRole("button", { name: "查看详情" }).click();
    await expect(
      history.getByText(`会话 ${newSessionId} · 第 1 轮`, { exact: true }),
    ).toBeVisible();
    await expect(history.getByText("请求原文", { exact: true })).toBeVisible();
    await expect(history.getByText("助手回复", { exact: true })).toBeVisible();
    await expect(history.getByRole("row", { name: /暂停它/u })).toHaveCount(0);
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await expectUiIntegrity(page);
      await page.screenshot({
        path: resolve(
          process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? testInfo.outputDir,
          `async-ai-agent-history-${width}.png`,
        ),
        animations: "disabled",
      });
    }
    await history.getByRole("button", { name: "关闭", exact: true }).click();

    const settingsEndpoint = "/api/v1/ai-agent/configuration";
    const mappings = page.getByRole("group", { name: "回调请求体字段映射" });
    const saveSettings = page.getByRole("button", { name: "保存配置" });
    const saveMappings = async () => {
      const update = page.waitForResponse(
        (response) =>
          response.url().endsWith(settingsEndpoint) && response.request().method() === "PUT",
      );
      await saveSettings.click();
      expect((await update).ok()).toBe(true);
      await expect(page.getByText("助手配置已保存。", { exact: true })).toBeVisible();
    };
    await expect(mappings.getByRole("textbox", { name: "接收字段名 1" })).toHaveValue("username");
    await mappings.getByRole("textbox", { name: "接收字段名 1" }).fill(" content ");
    await saveSettings.click();
    await expect(mappings.getByText("接收字段名“content”已重复。")).toBeVisible();
    await mappings.getByRole("textbox", { name: "接收字段名 1" }).fill("receiver");
    await mappings.getByRole("button", { name: "添加映射" }).click();
    await mappings.getByRole("textbox", { name: "接收字段名 3" }).fill("messageType");
    await mappings.getByRole("combobox", { name: "取值来源 3" }).click();
    await page.getByRole("option", { name: "固定文本", exact: true }).click();
    const literal = '执行反馈 "AutoForge"';
    await mappings.getByRole("textbox", { name: "固定文本 3" }).fill(literal);
    await mappings.getByRole("button", { name: "添加映射" }).click();
    await expect(mappings.getByRole("textbox", { name: "接收字段名 4" })).toBeVisible();
    await mappings.getByRole("button", { name: "删除映射 4" }).click();
    await saveMappings();
    const configuration = await browserJson<{ revision: number }>(page, settingsEndpoint);
    const legacySettings = {
      revision: configuration.body.revision,
      enabled: true,
      webhookUrl: `${origin}/callback`,
    };
    const invalid = await browserJson(page, settingsEndpoint, {
      method: "PUT",
      body: {
        ...legacySettings,
        webhookMappings: [
          { field: "receiver", source: "username" },
          { field: " receiver ", source: "msg" },
        ],
      },
    });
    expect(invalid.status).toBe(400);
    expect(
      (await browserJson(page, settingsEndpoint, { method: "PUT", body: legacySettings })).status,
    ).toBe(200);
    await page.reload();
    await expect(mappings.getByRole("textbox", { name: "接收字段名 1" })).toHaveValue("receiver");
    await expect(mappings.getByRole("textbox", { name: "固定文本 3" })).toHaveValue(literal);

    const customQuery = "使用自定义回调格式查询项目";
    calls.set(customQuery, { name: "list_projects", args: { query: null } });
    expect(await receivedCallback(await submit(viewer.username, customQuery))).toEqual({
      receiver: viewer.username,
      content: expect.stringContaining(project.name),
      messageType: literal,
    });

    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await mappings.scrollIntoViewIfNeeded();
      await expectUiIntegrity(page);
      await page.screenshot({
        path: resolve(
          process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? testInfo.outputDir,
          `async-ai-agent-webhook-mappings-${width}.png`,
        ),
        animations: "disabled",
      });
    }
    await mappings.getByRole("button", { name: "恢复默认字段" }).click();
    await saveMappings();
    expect(await result(await submit(viewer.username, customQuery))).toEqual({
      username: viewer.username,
      content: expect.stringContaining(project.name),
    });

    await page.getByRole("link", { name: "使用说明" }).click();
    await expect(page).toHaveURL(/\/docs\/platform-settings#async-ai-agent$/u);
    const diagram = page.getByRole("img", { name: "异步助手从接收到回调" });
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await diagram.scrollIntoViewIfNeeded();
      await expect(diagram).toBeInViewport();
      await expectPageFitsViewport(page);
      const directory = process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? testInfo.outputDir;
      await page.screenshot({
        path: resolve(directory, `async-ai-agent-guide-${width}.png`),
        animations: "disabled",
      });
    }
  } finally {
    receivedModel.resolve();
    releaseRevokedRequest.resolve();
    await new Promise<void>((close) => {
      server.close(() => close());
      server.closeAllConnections();
    });
  }
});

test("async AI Agent webhook guide opens a readable mapping diagram", async ({
  page,
}, testInfo) => {
  await page.goto("/docs/platform-settings#async-ai-agent");
  await page.getByRole("link", { name: "自定义回调请求体字段", exact: true }).click();
  await expect(page).toHaveURL(/\/docs\/platform-settings#ai-agent-webhook-mapping$/u);
  const diagram = page.getByRole("img", { name: "结果回调字段映射" });
  const directory = process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? testInfo.outputDir;
  await mkdir(directory, { recursive: true });
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await diagram.scrollIntoViewIfNeeded();
    await expect(diagram).toBeInViewport();
    await expectPageFitsViewport(page);
    const overflowingLabels = await diagram.locator("g").evaluateAll((nodes) =>
      nodes.flatMap((node) => {
        const box = node.querySelector("rect")!.getBBox();
        return Array.from(node.querySelectorAll("text"))
          .filter((label) => {
            const textBounds = label.getBBox();
            return textBounds.x + textBounds.width > box.x + box.width;
          })
          .map((label) => label.textContent);
      }),
    );
    expect(overflowingLabels).toEqual([]);
    await page.screenshot({
      path: resolve(directory, `async-ai-agent-webhook-guide-${width}.png`),
      animations: "disabled",
    });
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

async function account(page: Page, projectId: string, permissions: string[]) {
  const username = uniqueName("agent-user");
  const role = await browserJson<{ id: string }>(page, "/api/v1/roles", {
    method: "POST",
    body: { key: username, name: username, scope: "project", permissions },
  });
  expect(role.status).toBe(201);
  const user = await browserJson<{ id: string }>(page, "/api/v1/users", {
    method: "POST",
    body: {
      username,
      displayName: username,
      password: "AgentFixture!Password123",
      forcePasswordChange: false,
    },
  });
  expect(user.status).toBe(201);
  expect(
    (
      await browserJson(page, `/api/v1/users/${user.body.id}/project-roles`, {
        method: "POST",
        body: { projectId, roleId: role.body.id },
      })
    ).status,
  ).toBe(204);
  return { username, id: user.body.id, roleId: role.body.id };
}

async function registerRunner(page: Page) {
  const capabilities = [
    "runtime:project-assets-v1",
    "executor:testng-v1",
    "isolation:cgroup-v2",
    "java:21.0.8",
    "testng:7.11.0",
    COTEST_ADAPTER_CAPABILITY,
    "adapter:ddt-insight-url-v1",
    DDT_CASE_ID_CAPABILITY,
  ];
  const info = {
    labels: ["linux", "java", "testng"],
    capabilities,
    agentVersion: "0.7.2",
    maxConcurrency: 1,
    terminalEnabled: false,
  };
  const response = await page.request.post("/api/v1/runner-agents/register", {
    headers: { authorization: `Bearer ${freshRunnerBootstrapToken()}` },
    data: {
      schemaVersion: 1,
      name: uniqueName("agent-fixture-runner"),
      os: "linux",
      architecture: "amd64",
      protocolVersion: 1,
      ...info,
    },
  });
  expect(response.status()).toBe(201);
  const runner = (await response.json()) as { runnerId: string; credential: string };
  expect(
    (
      await page.request.post(`/api/v1/runner-agents/${runner.runnerId}/heartbeat`, {
        headers: {
          authorization: `Bearer ${runner.credential}`,
          "x-autoforge-runner-id": runner.runnerId,
        },
        data: {
          schemaVersion: 1,
          busySlots: 0,
          ...info,
          resourceSnapshot: {
            cpuUtilizationPercent: 1,
            memoryUtilizationPercent: 1,
            loadAverage1m: 0.1,
            logicalCpuCount: 4,
            observedAt: new Date().toISOString(),
          },
        },
      })
    ).status(),
  ).toBe(200);
  return runner.runnerId;
}
