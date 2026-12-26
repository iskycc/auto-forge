import { expect, test, type Locator, type Page } from "@playwright/test";
import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { zipSync } from "fflate";
import {
  AI_AGENT_HTTP_REPLY_TIMEOUT_MS,
  aiAgentTools,
  claimAssignmentsResponseSchema,
  type AiAgentHistoryPage,
  type AiAgentToolCall,
  type ClaimAssignmentsResponse,
  type RunnerCaseProcess,
} from "@autoforge/contracts";
import {
  COTEST_ADAPTER_CAPABILITY,
  DDT_CASE_ID_CAPABILITY,
  DEFAULT_PROJECT_ID,
} from "@autoforge/domain";
import { buildExportWorkbook } from "../../packages/ddt-import/src";
import { buildClassFile } from "../../packages/testng-discovery/test/class-fixture";
import { insertStackContextFixture } from "./support/ai-stack-context-fixture";
import { freshRunnerBootstrapToken } from "./support/runner-bootstrap";
import { openHistoryFixtureConnection } from "./support/history-fixture-connection";
import {
  browserJson,
  ensureAdministrator,
  E2E_ADMIN_USERNAME,
  uniqueName,
} from "./support/session";
import { configureTaskExecution } from "./support/task-execution";
import { expectPageFitsViewport, expectUiIntegrity } from "./support/ui-guard";
import {
  createInitializationProject,
  seedInitializationSource,
} from "./support/version-initialization";

type Callback = { id: string; body: Record<string, string> };
const agentAccountPassword = "AgentFixture!Password123";

test("async AI Agent returns fast replies over HTTP and delivers late and scheduled replies by webhook", async ({
  page,
  request,
  browser,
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
    "runner.read",
    "case.read",
  ]);
  const calls = new Map<string, { name: string; args: object }>();
  const modelMessages = new Map<string, Array<{ role: string; content: string }>>();
  const modelToolSettings = new Map<
    string,
    { tools: unknown; tool_choice: unknown; parallel_tool_calls: unknown }
  >();
  const callbacks: Callback[] = [];
  const deliveries: Callback[] = [];
  let rejectCallbackFor: string | undefined;
  let delayedResultId: string | undefined;
  const receivedModel = deferred();
  const continueCallbackRetry = deferred();
  const modelReceivedDelayedQuery = deferred();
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
        response.writeHead(429).end();
        return;
      }
      if (callback.id === delayedResultId) await continueCallbackRetry.promise;
      callbacks.push(callback);
      response.writeHead(204).end();
      return;
    }
    const messages = body.messages as Array<{ role: string; content: string }>;
    const text = messages.at(-1)!.content;
    modelMessages.set(text, messages);
    modelToolSettings.set(text, {
      tools: body.tools,
      tool_choice: body.tool_choice,
      parallel_tool_calls: body.parallel_tool_calls,
    });
    const tool = calls.get(text);
    if (pendingQuery && tool?.name === "list_tasks") {
      pendingQuery = false;
      modelReceivedDelayedQuery.resolve();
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
          ? modelToolReply(
              tool.name,
              tool.args,
              tool.name === "list_tasks" ? "模型在调用工具时生成的过程文本" : null,
            )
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
              requestsPerMinute: 120,
              tokensPerMinute: 1_000_000,
              timeoutSeconds: 60,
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
    const directResults = new Map<string, { username: string; content: string }>();
    const resultLinks = new Map<string, string>();
    async function submit(
      username: string,
      content: string,
      options: {
        idempotencyKey?: string;
        newSession?: boolean;
        status?: 200 | 202 | "either";
      } = {},
    ) {
      const { idempotencyKey, newSession } = options;
      const response = await request.post(endpoint, {
        headers: { ...headers, ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) },
        data: { username, content, ...(newSession === undefined ? {} : { newSession }) },
      });
      expect(options.status === "either" ? [200, 202] : [options.status ?? 200]).toContain(
        response.status(),
      );
      const receipt = (await response.json()) as {
        requestId: string;
        sessionId: string;
        username: string;
        content: string;
        message: string;
        resultUrl?: string;
      };
      expect(receipt).toMatchObject({ username, content });
      expect(receipt.sessionId).toMatch(/^[\w-]+$/u);
      if (response.status() === 200) {
        expect(receipt.resultUrl).toBeUndefined();
        directResults.set(receipt.requestId, { username, content: receipt.message });
      } else {
        expect(receipt.message).toContain("Webhook");
        const resultUrl = new URL(receipt.resultUrl!);
        expect(resultUrl.pathname).toBe("/AssistantResult");
        expect(resultUrl.searchParams.get("RequestId")).toBe(receipt.requestId);
        expect(receipt.message).toContain(
          "点击下方链接，登录后即可查看处理进度和最终结果。\n" + resultUrl.href,
        );
        resultLinks.set(receipt.requestId, resultUrl.href);
      }
      return receipt.requestId;
    }
    async function receivedCallback(id: string) {
      await expect
        .poll(() => callbacks.some((callback) => callback.id === id), { timeout: 40_000 })
        .toBe(true);
      return callbacks.find((item) => item.id === id)!.body;
    }
    async function result(id: string) {
      const direct = directResults.get(id);
      if (direct) return direct;
      const body = await receivedCallback(id);
      expect(Object.keys(body).sort()).toEqual(["content", "username"]);
      return { username: body.username!, content: body.content! };
    }
    async function ask(username: string, content: string, call: AiAgentToolCall) {
      calls.set(content, call);
      const options = call.name === "compare_executions" ? { status: "either" as const } : {};
      return (await result(await submit(username, content, options))).content;
    }
    const status = async (id: string) =>
      (await (await request.get(`${endpoint}/${id}`, { headers })).json()) as {
        sessionId: string;
        status: string;
        deliveredVia?: "http" | "webhook";
        callbackAttempts: number;
      };
    async function reportHistory(scheduleId: string) {
      const history = await browserJson<AiAgentHistoryPage>(
        page,
        `/api/v1/ai-agent/history?username=${encodeURIComponent(viewer.username)}&limit=30`,
      );
      expect(history.status).toBe(200);
      return history.body.items.filter((item) => item.reportScheduleId === scheduleId);
    }
    async function nextReport(scheduleId: string) {
      let pending: AiAgentHistoryPage["items"][number] | undefined;
      await expect
        .poll(async () => {
          pending = (await reportHistory(scheduleId)).find((item) => item.phase === "action");
          return pending?.id;
        })
        .toBeTruthy();
      return pending!;
    }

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
    const delayedQuery = { idempotencyKey: "query-replay", status: 202 } as const;
    const startedAt = performance.now();
    const pendingQueryReply = submit(viewer.username, taskQuery, delayedQuery);
    await modelReceivedDelayedQuery.promise;
    expect(callbacks).toHaveLength(0);
    const queryId = await pendingQueryReply;
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(
      AI_AGENT_HTTP_REPLY_TIMEOUT_MS - 250,
    );
    expect(performance.now() - startedAt).toBeLessThan(AI_AGENT_HTTP_REPLY_TIMEOUT_MS + 4_000);
    rejectCallbackFor = queryId;
    delayedResultId = queryId;
    expect(await submit(viewer.username, taskQuery, delayedQuery)).toBe(queryId);
    const resultUrl = resultLinks.get(queryId)!;
    const resultApi = "/api/v1/ai-agent/results/" + queryId;
    expect((await request.get(resultApi)).status()).toBe(401);
    expect((await request.get(resultApi, { headers })).status()).toBe(401);
    expect((await page.request.get(resultApi)).status()).toBe(404);
    const resultContext = await browser.newContext({ reducedMotion: "reduce" });
    try {
      const resultPage = await resultContext.newPage();
      await resultPage.goto(resultUrl);
      await resultPage.getByRole("button", { name: "登录查看结果" }).click();
      const loginDialog = resultPage.getByRole("dialog");
      await loginDialog.getByLabel("用户名", { exact: true }).fill(viewer.username);
      await loginDialog.getByLabel("密码", { exact: true }).fill(agentAccountPassword);
      await loginDialog.getByRole("button", { name: "登录", exact: true }).click();
      await expect(resultPage.getByText("正在处理", { exact: true })).toBeVisible();
      await expect(resultPage).toHaveURL(resultUrl);
      await captureAssistantResult(resultPage, testInfo.outputDir, "processing");

      receivedModel.resolve();
      await expect(resultPage.getByText("处理完成", { exact: true })).toBeVisible({
        timeout: 20_000,
      });
      await expect(resultPage.getByText(fixture.suiteName, { exact: false }).first()).toBeVisible();
      await expect.poll(async () => (await status(queryId)).callbackAttempts).toBe(1);
      expect(callbacks.some(({ id }) => id === queryId)).toBe(false);
      const response = await resultPage.request.get(resultApi);
      expect(response.headers()["cache-control"]).toBe("private, no-store");
      expect(await response.json()).toEqual({
        requestId: queryId,
        state: "completed",
        message: expect.stringContaining(fixture.suiteName),
      });
      await resultPage.reload();
      await expect(resultPage.getByText("处理完成", { exact: true })).toBeVisible();
      await captureAssistantResult(resultPage, testInfo.outputDir, "completed");
      await expect(resultPage.getByRole("link", { name: "使用说明" })).toHaveAttribute(
        "href",
        "/docs/platform-settings#ai-agent-result-link",
      );
    } finally {
      continueCallbackRetry.resolve();
      await resultContext.close();
    }
    const projectQuery = "查询我能查看的项目";
    calls.set(projectQuery, { name: "list_projects", args: { query: null } });
    const [projectQueryId, concurrentReplay] = await Promise.all([
      submit(viewer.username, projectQuery, { idempotencyKey: "direct-query-replay" }),
      submit(viewer.username, projectQuery, { idempotencyKey: "direct-query-replay" }),
    ]);
    expect(concurrentReplay).toBe(projectQueryId);
    expect((await status(projectQueryId)).sessionId).toBe((await status(queryId)).sessionId);
    expect(await result(queryId)).toEqual({
      username: viewer.username,
      content: expect.stringContaining(fixture.suiteName),
    });
    await expect.poll(async () => (await status(queryId)).status).toBe("delivered");
    const queryDeliveries = deliveries.filter((callback) => callback.id === queryId);
    expect(queryDeliveries).toHaveLength(2);
    expect(queryDeliveries[0]).toEqual(queryDeliveries[1]);
    expect(await status(queryId)).toMatchObject({ deliveredVia: "webhook", callbackAttempts: 2 });
    expect(await status(projectQueryId)).toMatchObject({
      deliveredVia: "http",
      callbackAttempts: 0,
    });

    const visibleProjects = await result(projectQueryId);
    expect(visibleProjects.content).toContain(project.name);
    expect(visibleProjects.content).not.toContain("默认项目");
    expect(modelMessages.get(projectQuery)).toEqual([
      { role: "system", content: expect.any(String) },
      { role: "user", content: taskQuery },
      { role: "assistant", content: (await result(queryId)).content },
      { role: "user", content: projectQuery },
    ]);
    expect(modelToolSettings.get(projectQuery)).toEqual({
      tools: aiAgentTools,
      tool_choice: "required",
      parallel_tool_calls: false,
    });

    // The timeout and webhook retry above can outlast the fixture Runner's one-shot heartbeat.
    const runner = await registerRunner(page);
    await configureTaskExecution(page, fixture.suiteId, runner.runnerId, { concurrency: 1 });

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
    expect((await result(run)).content).toContain("已发起执行");
    expect(await submit(operator.username, start, { idempotencyKey: "start-replay" })).toBe(run);
    expect(modelMessages.get(start)?.map(({ role }) => role)).toEqual(["system", "user"]);
    expect((await status(run)).sessionId).not.toBe((await status(queryId)).sessionId);
    const runningBatch = await browserJson<{
      sequenceNumber: number;
      suiteId: string;
      status: string;
    }>(page, `/api/v1/run-batches/${run}?view=summary`);
    expect(runningBatch.body.suiteId).toBe(fixture.suiteId);
    expect(["queued", "dispatching", "scheduled", "running"]).toContain(runningBatch.body.status);
    const batchReference = `#${runningBatch.body.sequenceNumber}`;
    const recurring = `每隔半个小时给我发一下批次 ${batchReference} 的执行进展、通过率`;
    const reportTarget = { ...selection, task: null, batch: batchReference };
    calls.set(recurring, {
      name: "schedule_progress_report",
      args: { ...reportTarget, runAtLocal: null, intervalMinutes: 30 },
    });
    const series = await submit(viewer.username, recurring, { idempotencyKey: "recurring-report" });
    expect((await result(series)).content).toContain("每隔 30 分钟汇报");
    expect(await submit(viewer.username, recurring, { idempotencyKey: "recurring-report" })).toBe(
      series,
    );
    const firstReport = await nextReport(series);
    expect(callbacks.some(({ id }) => id === firstReport.id)).toBe(false);
    await releaseScheduledReport(firstReport.id);
    const progress = (await result(firstReport.id)).content;
    expect(progress).toContain(batchReference);
    expect(progress).toContain("通过率 0%");
    expect(progress).toContain("已结算 0/");
    const finalReport = await nextReport(series);
    expect(
      Date.parse(finalReport.reportScheduledFor!) - Date.parse(firstReport.reportScheduledFor!),
    ).toBe(30 * 60_000);

    let claim: Awaited<ReturnType<typeof claimAiAgentAssignment>> | undefined;
    let timingBatches: string[] = [];
    for (const [action, content, task, batch] of [
      ["pause", "暂停它", null, batchReference],
      ["resume", `继续 ${versionName} 的${fixture.suiteName}`, fixture.suiteName, null],
      ["stop", `停止批次 ${batchReference}`, null, batchReference],
    ] as const) {
      calls.set(content, {
        name: "control_execution",
        args: { ...selection, action, batch, task, reason: null },
      });
      if (action === "stop") {
        claim = await claimAiAgentAssignment(page, runner, run);
        const activeQuery = "当前系统中还有哪些任务正在执行？";
        calls.set(activeQuery, {
          name: "list_running_executions",
          args: { project: null, version: null, task: null },
        });
        const running = (await result(await submit(viewer.username, activeQuery))).content;
        expect(running).toContain("正在运行的任务（本人可查看）");
        expect(running).toContain(fixture.suiteName);
        expect(running).toContain(`${batchReference} · 执行中`);
        expect(running).toContain(`批次 ID ${run}`);
        expect(running).toContain("通过率 0%");
        expect(running).toContain(`/run-batches/${run}`);
        expect(modelMessages.has(activeQuery)).toBe(true);
        expect(
          await ask(viewer.username, "列出在途任务", {
            name: "list_active_executions",
            args: { project: null, version: null, task: null },
          }),
        ).toContain("在途任务");
        expect(modelMessages.has("列出在途任务")).toBe(true);
        const scopedActiveQuery = `查 ${versionName} 版本的${fixture.suiteName}是否在执行中`;
        const scopedRunning = await ask(viewer.username, scopedActiveQuery, {
          name: "list_running_executions",
          args: { ...selection, task: fixture.suiteName },
        });
        expect(scopedRunning).toBe(running);
        expect(modelMessages.has(scopedActiveQuery)).toBe(true);
        timingBatches = await seedAssistantExecutionTimings(
          run,
          runner.runnerId,
          otherVersion.body.id,
        );
        const recentQuery = "查所有版本最后执行的2个任务，返回批次 ID 和通过率";
        const recent = await ask(viewer.username, recentQuery, {
          name: "list_recent_task_executions",
          args: {
            project: null,
            version: null,
            task: null,
            completedOnly: false,
            limit: 2,
            beforeBatch: null,
          },
        });
        expect(modelMessages.has(recentQuery)).toBe(true);
        expect(recent).toContain("最近执行的任务批次（本人可查看）");
        expect(recent.match(/批次 ID /gu)).toHaveLength(2);
        expect(recent).toContain(`批次 ID ${run}`);
        expect(recent).toContain(`/ ${otherVersionName} / ${fixture.suiteName}`);
        expect(recent).toContain(`批次 ID ${timingBatches[2]}`);
        expect(recent).toContain("通过率 100%");
        expect(recent.indexOf(`批次 ID ${run}`)).toBeLessThan(
          recent.indexOf(`批次 ID ${timingBatches[2]}`),
        );
        const latestCompleted = await ask(
          viewer.username,
          `查 ${otherVersionName} 版本最近 1 个已结束的任务`,
          {
            name: "list_recent_task_executions",
            args: {
              project: null,
              version: otherVersionName,
              task: null,
              limit: 1,
              completedOnly: true,
              beforeBatch: null,
            },
          },
        );
        expect(latestCompleted).toContain(`批次 ID ${timingBatches[2]}`);
        expect(latestCompleted.match(/批次 ID /gu)).toHaveLength(1);
        const inspect =
          "现在还有什么任务在跑，执行机还剩多少槽位，刚才这个任务跑了多久，还要多久？";
        calls.set(inspect, {
          name: "inspect_execution_status",
          args: {
            ...selection,
            batch: batchReference,
            task: null,
            activeBatches: { ...selection, task: null },
            runnerSlots: true,
            runner: runner.name,
            detail: "estimate",
            inspection: null,
          },
        });
        const inspection = (await result(await submit(operator.username, inspect))).content;
        expect(inspection).toContain("在途任务（本人可查看）");
        expect(inspection).toContain(batchReference);
        expect(inspection).toContain("已执行时长");
        expect(inspection).toContain("预计还需约 15 分钟");
        expect(inspection).toContain("参考 2 个同配置的已完成批次");
        expect(inspection).toContain(`${runner.name} · 剩余 0/1 槽`);
        const restricted = (await result(await submit(viewer.username, inspect))).content;
        expect(restricted).toContain(batchReference);
        expect(restricted).toContain("需要“查看执行节点”权限");
        expect(restricted).not.toContain(runner.name);
        const previous = await browserJson<{ sequenceNumber: number }>(
          page,
          `/api/v1/run-batches/${timingBatches[0]}?view=summary`,
        );
        expect(previous.status).toBe(200);
        const previousReference = `#${previous.body.sequenceNumber}`;
        const combined = await ask(
          viewer.username,
          `查批次 ${batchReference} 和 ${previousReference} 的当前执行进展`,
          {
            name: "inspect_execution_status",
            args: {
              ...selection,
              task: null,
              batch: [batchReference, previousReference],
              activeBatches: null,
              runnerSlots: false,
              runner: null,
              detail: "progress",
              inspection: null,
            },
          },
        );
        const [currentProgress, previousProgress] = combined.split("\n\n");
        expect(currentProgress).toContain(batchReference);
        expect(currentProgress).toContain("已执行时长");
        expect(previousProgress).toContain(previousReference);
        expect(previousProgress).toContain("执行总历时 10 分钟");
        await checkLiveAssistantQueries({
          page,
          fixture,
          selection,
          runner,
          claim,
          batchReference,
          operator,
          ask,
        });
      }
      const controlId = await submit(operator.username, content);
      expect((await result(controlId)).content).toContain(
        { pause: "已停止新增调度", resume: "已恢复调度", stop: "已提交终止指令" }[action],
      );
      if (action === "pause")
        expect(
          modelMessages.get(content)?.find(({ role }) => role === "assistant")?.content,
        ).toContain(batchReference);
    }
    const batch = await browserJson<{
      requestedBy: { username: string };
      terminatedBy: { username: string };
      environmentAddresses: string[];
      status: string;
      terminationRequestedAt: string;
    }>(page, `/api/v1/run-batches/${run}?view=summary`);
    expect(batch.status).toBe(200);
    expect(batch.body).toMatchObject({
      requestedBy: { username: operator.username },
      terminatedBy: { username: operator.username },
      environmentAddresses: ["127.0.0.2"],
    });
    expect(batch.body.terminationRequestedAt).toBeTruthy();
    expect(["queued", "dispatching", "scheduled", "running"]).toContain(batch.body.status);
    await completeAiAgentAssignment(page, runner, claim!);
    await expect
      .poll(
        async () =>
          (await browserJson<{ status: string }>(page, `/api/v1/run-batches/${run}?view=summary`))
            .body.status,
      )
      .toBe("cancelled");
    await releaseScheduledReport(finalReport.id);
    expect((await result(finalReport.id)).content).toContain("已终止");
    expect(await reportHistory(series)).toHaveLength(2);
    await checkHistoricalAssistantQueries({
      page,
      fixture,
      selection,
      runner,
      timingBatches,
      operator,
      viewer,
      ask,
    });

    const ordinaryClass = "com.example.InitializationPaymentTest";
    const journeyClass = "com.example.assistant.PaymentJourneyTest";
    const journeyId = "SR703_支付回执";
    await seedAssistantJourney(page, fixture, journeyId, journeyClass);
    const environmentIp = "192.168.5.1";
    const askCase = async (
      username: string,
      content: string,
      overrides: Partial<Extract<AiAgentToolCall, { name: "resolve_case" }>["args"]>,
      requestKey?: string,
    ) => {
      calls.set(content, {
        name: "resolve_case",
        args: {
          intent: "execute",
          version: versionName,
          project: null,
          stage: null,
          caseReference: null,
          caseType: null,
          environmentIp: null,
          continuePrevious: false,
          ...overrides,
        },
      });
      const id = await submit(username, content, requestKey ? { idempotencyKey: requestKey } : {});
      return { id, message: (await result(id)).content };
    };
    for (const [reference, type] of [
      [ordinaryClass, "普通用例"],
      ["PAY-1", "DDT"],
      [journeyId, "用户旅程"],
    ] as const) {
      const reply = await askCase(
        operator.username,
        `查询 ${versionName} 版本的用例 ${reference}`,
        {
          intent: "find",
          caseReference: reference,
        },
      );
      expect(reply.message).toContain(` / SIT / ${reference} / ${type}`);
      expect(reply.message).toContain("/cases/");
    }
    const withoutVersion = await askCase(
      operator.username,
      `执行用例 ${ordinaryClass}，环境 IP ${environmentIp}`,
      // Simulate a model reusing a version from a previous, completed query.
      { caseReference: ordinaryClass, environmentIp, continuePrevious: true },
    );
    expect(withoutVersion.message).toContain("版本号");
    await heartbeatAssistantRunner(page, runner);
    const ordinary = await askCase(
      operator.username,
      versionName,
      {
        version: versionName,
        caseReference: null,
        continuePrevious: true,
      },
      "single-case-ordinary",
    );
    expect(
      await submit(operator.username, versionName, { idempotencyKey: "single-case-ordinary" }),
    ).toBe(ordinary.id);
    const runnerBatch = `/api/v1/projects/${fixture.projectId}/versions/${fixture.projectVersionId}/case-executions/`;
    expect((await page.request.get(runnerBatch + withoutVersion.id)).status()).toBe(404);
    await completeAssistantSingleCase(
      page,
      runner,
      ordinary,
      ordinaryClass,
      undefined,
      environmentIp,
    );

    const noIp = await askCase(operator.username, `在 ${versionName} 执行用例 PAY-1`, {
      caseReference: "PAY-1",
    });
    expect(noIp.message).toContain("执行环境 IP");
    expect((await page.request.get(runnerBatch + noIp.id)).status()).toBe(404);
    const noMatch = await askCase(operator.username, `在 ${versionName} 查不存在的用例 UNKNOWN-1`, {
      intent: "find",
      caseReference: "UNKNOWN-1",
    });
    expect(noMatch.message).toContain("没有找到该用例");
    const deniedCase = await askCase(
      viewer.username,
      `在 ${versionName} 执行用例 PAY-1，IP ${environmentIp}`,
      { caseReference: "PAY-1", environmentIp },
    );
    expect(deniedCase.message).toContain("没有执行此操作的权限");
    expect((await page.request.get(runnerBatch + deniedCase.id)).status()).toBe(404);

    const duplicateStage = await browserJson<{ id: string }>(
      page,
      `/api/v1/projects/${fixture.projectId}/versions/${fixture.projectVersionId}/stages`,
      { method: "POST", body: { name: "UAT" } },
    );
    expect(duplicateStage.status).toBe(201);
    await importAssistantCase(
      page,
      { ...fixture, testStageId: duplicateStage.body.id },
      {
        name: "duplicate.csv",
        mimeType: "text/csv",
        buffer: Buffer.from("CaseID,srNum\nPAY-1,PAY\n"),
      },
      "standard",
    );
    const duplicate = await askCase(
      operator.username,
      `在 ${versionName} 执行用例 PAY-1，IP ${environmentIp}`,
      { caseReference: "PAY-1", environmentIp },
    );
    expect(duplicate.message).toContain("找到多个用例");
    expect(duplicate.message).toContain("SIT");
    expect(duplicate.message).toContain("UAT");
    expect((await page.request.get(runnerBatch + duplicate.id)).status()).toBe(404);
    const ddt = await askCase(operator.username, "测试阶段 SIT", {
      version: null,
      stage: "SIT",
      continuePrevious: true,
    });
    await completeAssistantSingleCase(page, runner, ddt, ordinaryClass, "PAY-1", environmentIp);
    const journey = await askCase(
      operator.username,
      `在${versionName}版本执行用户旅程 ${journeyId}，环境 IP 为 ${environmentIp}`,
      { caseReference: journeyId, environmentIp, caseType: "用户旅程" },
    );
    await completeAssistantSingleCase(
      page,
      runner,
      journey,
      journeyClass,
      journeyId,
      environmentIp,
    );

    const once = `明天早上七点半给我汇报批次 ${batchReference} 的最终进展`;
    const tomorrow = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Shanghai",
      dateStyle: "short",
    }).format(new Date(Date.now() + 24 * 60 * 60_000));
    calls.set(once, {
      name: "schedule_progress_report",
      args: { ...reportTarget, runAtLocal: `${tomorrow}T07:30`, intervalMinutes: null },
    });
    const oncePlan = await submit(viewer.username, once);
    expect((await result(oncePlan)).content).toContain(`${tomorrow} 07:30`);
    expect(modelMessages.get(once)?.[0]?.content).toContain("Asia/Shanghai");
    const onceReport = await nextReport(oncePlan);
    expect(onceReport.reportScheduledFor).toBe(
      new Date(`${tomorrow}T07:30:00+08:00`).toISOString(),
    );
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
    calls.set(choose, { name: "choose_execution_target", args: { choice: Number(chosenNumber) } });
    const chosenId = await submit(operator.username, choose);
    expect((await result(chosenId)).content).toContain("已发起执行");
    expect(modelMessages.has(choose)).toBe(true);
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
    const revokedReply = submit(operator.username, revokedRequest);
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
    const revokedId = await revokedReply;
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

    const history = page.getByRole("region", { name: "调用记录" });
    const connection = page.getByRole("region", { name: "接入配置" });
    await history.getByRole("textbox", { name: "调用者用户名" }).fill(viewer.username);
    await history.getByRole("button", { name: "筛选" }).click();
    const pending = history.getByRole("row", { name: /定时汇报批次.*待定时汇报/u });
    await pending.getByRole("button", { name: "查看详情" }).click();
    await expect(history.getByText("计划汇报时间")).toBeVisible();
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      const configBox = (await connection.boundingBox())!;
      const historyBox = (await history.boundingBox())!;
      if (width === 1536) {
        expect(historyBox.x).toBeGreaterThan(configBox.x + configBox.width);
        expect(historyBox.y).toBeCloseTo(configBox.y, 1);
        await page.getByRole("heading", { name: "异步助手", exact: true }).scrollIntoViewIfNeeded();
      } else {
        expect(historyBox.y).toBeGreaterThan(configBox.y + configBox.height);
        await history.getByText("调用记录", { exact: true }).scrollIntoViewIfNeeded();
      }
      await expectUiIntegrity(page);
      await page.screenshot({
        path: resolve(
          process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? testInfo.outputDir,
          `async-ai-agent-history-${width}.png`,
        ),
        animations: "disabled",
      });
    }
    const row = history.getByRole("row", { name: /新会话，查询当前项目/u });
    await expect(row.getByText("已直接返回", { exact: true })).toBeVisible();
    await row.getByRole("button", { name: "查看详情" }).click();
    const sessionDetails = history
      .getByRole("cell")
      .filter({ hasText: `会话 ${newSessionId} · 第 1 轮` });
    await expect(sessionDetails.getByText("请求原文", { exact: true })).toBeVisible();
    await expect(sessionDetails.getByText("助手回复", { exact: true })).toBeVisible();
    await expect(history.getByRole("row", { name: /暂停它/u })).toHaveCount(0);
    await row.getByRole("button", { name: "收起详情" }).click();
    await releaseScheduledReport(onceReport.id);
    const onceReply = (await result(onceReport.id)).content;
    expect(onceReply).toContain("已终止");
    expect(onceReply).toContain("通过率 0%");
    expect(await reportHistory(oncePlan)).toHaveLength(1);

    const settingsEndpoint = "/api/v1/ai-agent/configuration";
    const mappings = page.getByRole("group", { name: "回调请求体字段映射" });
    await expect(mappings.getByText("助手回复（message）", { exact: true })).toBeVisible();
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

    const customReport = "使用自定义回调格式汇报批次";
    calls.set(customReport, calls.get(once)!);
    const customSchedule = await submit(viewer.username, customReport);
    const customOccurrence = await nextReport(customSchedule);
    await releaseScheduledReport(customOccurrence.id);
    expect(await receivedCallback(customOccurrence.id)).toEqual({
      receiver: viewer.username,
      content: expect.stringContaining(batchReference),
      messageType: literal,
    });

    const customQuery = "使用自定义回调格式查询项目";
    calls.set(customQuery, { name: "list_projects", args: { query: null } });
    expect(await result(await submit(viewer.username, customQuery))).toEqual({
      username: viewer.username,
      content: expect.stringContaining(project.name),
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

    const revokeReport = "给我定时汇报这个批次的状态";
    calls.set(revokeReport, calls.get(recurring)!);
    const revokedSchedule = await submit(viewer.username, revokeReport);
    expect((await result(revokedSchedule)).content).toContain("每隔 30 分钟汇报");
    const revokedReport = await nextReport(revokedSchedule);
    expect(
      (
        await browserJson(
          page,
          `/api/v1/users/${viewer.id}/project-roles/${project.projectId}/${viewer.roleId}`,
          {
            method: "DELETE",
          },
        )
      ).status,
    ).toBe(204);
    await releaseScheduledReport(revokedReport.id);
    const blockedReport = (await result(revokedReport.id)).content;
    expect(blockedReport).toContain("没有执行此操作的权限");
    expect(blockedReport).not.toContain(fixture.suiteName);
    expect(await reportHistory(revokedSchedule)).toHaveLength(1);
    expect(
      await submit(viewer.username, projectQuery, { idempotencyKey: "direct-query-replay" }),
    ).toBe(projectQueryId);
    const protectedReply = (await result(projectQueryId)).content;
    expect(protectedReply).toContain("项目权限已变更");
    expect(protectedReply).not.toContain(project.name);
    expect(deliveries.filter(({ id }) => directResults.has(id))).toEqual([]);

    await page.getByRole("link", { name: "使用说明" }).click();
    await expect(page).toHaveURL(/\/docs\/platform-settings#async-ai-agent$/u);
    const diagram = page.getByRole("img", { name: "异步助手从接收到回调" });
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await diagram.scrollIntoViewIfNeeded();
      await expect(diagram).toBeInViewport();
      await expectPageFitsViewport(page);
      await expectDiagramLabelsFit(diagram);
      const directory = process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? testInfo.outputDir;
      await page.screenshot({
        path: resolve(directory, `async-ai-agent-guide-${width}.png`),
        animations: "disabled",
      });
    }
  } finally {
    receivedModel.resolve();
    continueCallbackRetry.resolve();
    releaseRevokedRequest.resolve();
    await new Promise<void>((close) => {
      server.close(() => close());
      server.closeAllConnections();
    });
  }
});

test("assistant users share the next model slots during initial analysis and each user's requests stay ordered", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  await ensureAdministrator(page);
  const alice = await account(page, DEFAULT_PROJECT_ID, ["project.read"]);
  const bob = await account(page, DEFAULT_PROJECT_ID, ["project.read"]);
  const version = await browserJson<{ id: string }>(
    page,
    `/api/v1/projects/${DEFAULT_PROJECT_ID}/versions`,
    { method: "POST", body: { name: uniqueName("助手并发验证") } },
  );
  expect(version.status).toBe(201);
  const batchId = await insertStackContextFixture(
    version.body.id,
    Array.from({ length: 3 }, (_, index) => ({
      classPath: `example.Analysis${index}Test`,
      stack: "java.lang.AssertionError: 服务未完成写入",
      cause: "事务写入超时",
      inputs: {},
    })),
  );

  const [first, next, independent] = ["查询项目一", "新会话查询项目", "查询项目二"] as const;
  const waitForFirst = deferred();
  const waitForIndependent = deferred();
  const analysisGates = [deferred(), deferred()];
  const arrivals: string[] = [];
  let analysisCalls = 0;
  const model = createServer(async (incoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    if (incoming.url === "/callback") {
      response.writeHead(204).end();
      return;
    }
    const { messages, tools } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages: { role: string; content: string }[];
      tools: { function: { name: string } }[];
    };
    const prompt = messages.at(-1)!.content;
    response.setHeader("content-type", "application/json");
    if (prompt === first || prompt === next || prompt === independent) {
      arrivals.push(prompt);
      if (prompt === first) await waitForFirst.promise;
      if (prompt === independent) await waitForIndependent.promise;
      response.end(JSON.stringify(modelToolReply("list_projects", { query: null })));
      return;
    }
    const logEvidence = messages.filter(({ role }) => role === "tool").at(-1);
    if (!logEvidence) {
      response.writeHead(400).end('{"error":"Expected analysis evidence"}');
      return;
    }
    const { evidenceId } = JSON.parse(logEvidence.content) as { evidenceId: string };
    const index = analysisCalls++;
    arrivals.push(`analysis-${index}`);
    await analysisGates[index]?.promise;
    response.end(
      JSON.stringify(
        modelToolReply(tools[0]!.function.name, {
          recommendation: "business_issue_likely",
          reason: "事务写入超时",
          evidence: "运行日志记录事务写入超时。",
          evidenceReferences: [evidenceId],
        }),
      ),
    );
  });
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
  try {
    const modelEndpoint = "/api/v1/ai-analysis/configuration";
    const modelSettings = await browserJson<{ revision: number }>(page, modelEndpoint);
    expect(
      (
        await browserJson(page, modelEndpoint, {
          method: "PUT",
          body: {
            revision: modelSettings.body.revision,
            configuration: {
              enabled: true,
              baseUrl: `${origin}/v1`,
              modelId: "priority-fixture",
              concurrency: 2,
            },
          },
        })
      ).status,
    ).toBe(200);
    const assistantEndpoint = "/api/v1/ai-agent/configuration";
    const assistantSettings = await browserJson<{ revision: number }>(page, assistantEndpoint);
    const key = await browserJson<{ apiKey: string }>(page, assistantEndpoint, {
      method: "PUT",
      body: {
        revision: assistantSettings.body.revision,
        enabled: true,
        webhookUrl: `${origin}/callback`,
        rotateKey: true,
      },
    });
    expect(key.status).toBe(200);

    const jobs: string[] = [];
    for (const index of [0, 1, 2]) {
      const job = await browserJson<{ id: string }>(page, "/api/v1/ai-analysis", {
        method: "POST",
        body: {
          batchId,
          attemptId: `${batchId}-case-0${index}-attempt`,
          requestKey: uniqueName("priority-analysis"),
        },
      });
      expect(job.status).toBe(202);
      jobs.push(job.body.id);
    }
    await expect.poll(() => arrivals, { timeout: 30_000 }).toEqual(["analysis-0", "analysis-1"]);

    const submit = (username: string, content: string, newSession = false) =>
      request.post("/api/v1/ai-agent/requests", {
        headers: { authorization: `Bearer ${key.body.apiKey}` },
        data: { username, content, newSession },
      });
    const awaitAccepted = async (username: string, content: string) => {
      await expect
        .poll(async () => {
          const history = await browserJson<AiAgentHistoryPage>(
            page,
            `/api/v1/ai-agent/history?username=${encodeURIComponent(username)}`,
          );
          return history.body.items.some((item) => item.content === content);
        })
        .toBe(true);
    };
    const aliceFirst = submit(alice.username, first);
    await awaitAccepted(alice.username, first);
    const aliceNext = submit(alice.username, next, true);
    const bobFirst = submit(bob.username, independent);
    await awaitAccepted(alice.username, next);
    await awaitAccepted(bob.username, independent);
    analysisGates[0]!.resolve();
    await expect.poll(() => arrivals.slice(2)).toHaveLength(1);
    expect([first, independent]).toContain(arrivals[2]);
    analysisGates[1]!.resolve();
    await expect.poll(() => arrivals.slice(2, 4).sort()).toEqual([first, independent].sort());
    expect(arrivals).not.toContain(next);
    expect((await request.get("/api/v1/health/ready")).status()).toBe(200);

    waitForFirst.resolve();
    expect((await aliceFirst).status()).toBe(200);
    expect((await aliceNext).status()).toBe(200);
    expect(arrivals).toContain(next);
    waitForIndependent.resolve();
    expect((await bobFirst).status()).toBe(200);
    for (const jobId of jobs) {
      await expect
        .poll(
          async () => {
            const result = await browserJson<{ job: { status: string } }>(
              page,
              `/api/v1/ai-analysis?batchId=${batchId}&jobId=${jobId}`,
            );
            return result.body?.job.status;
          },
          { timeout: 30_000 },
        )
        .toBe("completed");
    }
  } finally {
    waitForFirst.resolve();
    waitForIndependent.resolve();
    for (const gate of analysisGates) gate.resolve();
    await new Promise<void>((close, reject) => {
      model.close((error) => (error ? reject(error) : close()));
      model.closeAllConnections();
    });
  }
});

function modelToolReply(name: string, args: object, content: string | null = null) {
  return {
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content,
          tool_calls: [
            {
              id: "tool-call",
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
      },
    ],
  };
}

test("async AI Agent guides open readable mapping, reporting and execution query diagrams", async ({
  page,
}, testInfo) => {
  const directory = process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? testInfo.outputDir;
  await mkdir(directory, { recursive: true });
  for (const [link, anchor, name, filename] of [
    ["打开助手实时结果链接", "ai-agent-result-link", "超时回执与实时结果", "result-link"],
    ["一句话查询或执行单用例", "ai-agent-single-case", "助手如何定位并执行一个用例", "single-case"],
    ["自定义回调请求体字段", "ai-agent-webhook-mapping", "结果回调字段映射", "webhook"],
    ["安排定时执行汇报", "ai-agent-scheduled-reports", "异步助手定时汇报流程", "scheduled-reports"],
    [
      "查询在途任务、槽位与预计耗时",
      "ai-agent-execution-status",
      "异步助手的实时执行查询",
      "execution-status",
    ],
    ["查询任务并发和节点资源", "ai-agent-diagnostics", "通过异步助手排查调度", "diagnostics"],
    [
      "查询用例历史、批次对比与系统信息",
      "ai-agent-history-and-operations",
      "异步助手读取历史与运行概况",
      "history-and-operations",
    ],
  ] as const) {
    await page.goto("/docs/platform-settings#async-ai-agent");
    await page.locator("#async-ai-agent").getByRole("link", { name: link, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/docs/platform-settings#${anchor}$`, "u"));
    if (anchor === "ai-agent-execution-status") {
      const table = page.locator(`#${anchor}`).getByRole("table");
      await expect(table).toContainText("批次 #782 和 #783");
      await expect(table).toContainText("当前系统中还有哪些任务正在执行");
      await expect(table).toContainText("所有版本最后执行的 10 个任务");
    }
    const diagram = page.getByRole("img", { name });
    for (const width of [1024, 1536]) {
      await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
      await diagram.scrollIntoViewIfNeeded();
      if (
        [
          "ai-agent-execution-status",
          "ai-agent-diagnostics",
          "ai-agent-history-and-operations",
        ].includes(anchor)
      ) {
        const section = page.locator(`#${anchor}`);
        await section.evaluate((element) => element.scrollIntoView({ block: "start" }));
        await expect(section.getByRole("table")).toBeInViewport();
      }
      await expect(diagram).toBeInViewport();
      await expectPageFitsViewport(page);
      await expectDiagramLabelsFit(diagram);
      await page.screenshot({
        path: resolve(directory, `async-ai-agent-${filename}-guide-${width}.png`),
        animations: "disabled",
      });
    }
  }
});

async function expectDiagramLabelsFit(diagram: Locator) {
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
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

async function captureAssistantResult(
  page: Page,
  output: string,
  state: "processing" | "completed",
) {
  const directory = process.env.AUTOFORGE_UI_SCREENSHOT_DIR ?? output;
  await mkdir(directory, { recursive: true });
  for (const width of [1024, 1536]) {
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
    await expectPageFitsViewport(page);
    await expectUiIntegrity(page);
    await page.screenshot({
      path: resolve(directory, `assistant-result-${state}-${width}.png`),
      animations: "disabled",
    });
  }
}

type AssistantCaseScope = {
  projectId: string;
  projectVersionId: string;
  testStageId: string;
};

async function importAssistantCase(
  page: Page,
  { projectId, projectVersionId, testStageId }: AssistantCaseScope,
  file: { name: string; mimeType: string; buffer: Buffer },
  kind: "standard" | "journey",
) {
  const scope = new URLSearchParams({ projectId, projectVersionId, testStageId, caseKind: kind });
  const headers = { origin: new URL(page.url()).origin };
  const preview = await page.request.post(`/api/v1/ddt/imports/preview?${scope}`, {
    headers,
    multipart: { files: file },
  });
  expect(preview.status(), await preview.text()).toBe(201);
  const { id } = (await preview.json()) as { id: string };
  const confirmed = await page.request.post(`/api/v1/ddt/imports/${id}/confirm?${scope}`, {
    headers,
    data: { conflictStrategy: "skip" },
  });
  expect(confirmed.status(), await confirmed.text()).toBe(200);
  await expect
    .poll(
      async () =>
        (await browserJson<{ status: string }>(page, `/api/v1/ddt/imports/${id}?${scope}`)).body
          .status,
      { timeout: 30_000 },
    )
    .toBe("succeeded");
}

async function seedAssistantJourney(
  page: Page,
  { projectId, projectVersionId, testStageId }: AssistantCaseScope,
  caseId: string,
  className: string,
) {
  const scope = { projectId, projectVersionId, testStageId };
  const scopeQuery = new URLSearchParams(scope);
  const jar = zipSync({
    [className.replaceAll(".", "/") + ".class"]: buildClassFile({
      className,
      methods: [{ name: "paymentJourney", annotations: [{ type: "Test", values: {} }] }],
    }),
  });
  const jarImport = await page.request.post(`/api/v1/case-sources/jar/import?${scopeQuery}`, {
    headers: { origin: new URL(page.url()).origin, "Idempotency-Key": uniqueName("journey-jar") },
    multipart: {
      file: {
        name: "assistant-journey.jar",
        mimeType: "application/java-archive",
        buffer: Buffer.from(jar),
      },
    },
  });
  expect([200, 202]).toContain(jarImport.status());
  let classId: string | undefined;
  await expect
    .poll(
      async () => {
        const definitions = await browserJson<{ items: Array<{ id: string; className: string }> }>(
          page,
          `/api/v1/case-definitions?${scopeQuery}`,
        );
        classId = definitions.body.items.find(
          (definition) => definition.className === className,
        )?.id;
        return classId;
      },
      { timeout: 30_000 },
    )
    .toBeDefined();
  await importAssistantCase(
    page,
    scope,
    {
      name: caseId + ".xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: buildExportWorkbook([{ STEP1_操作: "提交付款", STEP2_操作: "核对回执" }]),
    },
    "journey",
  );

  const journeyQuery = new URLSearchParams({ ...scope, caseKind: "journey" });
  const rangeUrl = `/api/v1/ddt/execution-range?${journeyQuery}`;
  const currentRange = await browserJson<{ revision: number }>(page, rangeUrl);
  expect(currentRange.status).toBe(200);
  const range = await browserJson(page, rangeUrl, {
    method: "POST",
    body: {
      caseDefinitionId: classId!,
      className,
      included: true,
      expectedRevision: currentRange.body.revision,
    },
  });
  expect(range.status).toBe(200);
  const category = await browserJson<{ id: string }>(
    page,
    `/api/v1/ddt/requirement-categories?${journeyQuery}`,
    {
      method: "POST",
      body: { name: "支付回执旅程", className, expectedRevision: 0 },
    },
  );
  expect(category.status).toBe(200);
  const association = await browserJson(page, `/api/v1/ddt/sr-categories?${journeyQuery}`, {
    method: "POST",
    body: { srNum: "SR703", categoryId: category.body.id, expectedRevision: 0 },
  });
  expect(association.status).toBe(200);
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
      password: agentAccountPassword,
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
  const name = uniqueName("agent-fixture-runner");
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
      name,
      os: "linux",
      architecture: "amd64",
      protocolVersion: 1,
      ...info,
    },
  });
  expect(response.status()).toBe(201);
  const runner = (await response.json()) as { runnerId: string; credential: string };
  const registered = { ...runner, name, labels: info.labels, capabilities, info };
  await heartbeatAssistantRunner(page, registered);
  return registered;
}

async function heartbeatAssistantRunner(
  page: Page,
  runner: {
    runnerId: string;
    credential: string;
    info: {
      agentVersion: string;
      labels: string[];
      capabilities: string[];
      maxConcurrency: number;
      terminalEnabled: boolean;
    };
  },
  caseProcesses?: RunnerCaseProcess[],
) {
  expect(
    (
      await page.request.post(`/api/v1/runner-agents/${runner.runnerId}/heartbeat`, {
        headers: {
          authorization: `Bearer ${runner.credential}`,
          "x-autoforge-runner-id": runner.runnerId,
        },
        data: {
          schemaVersion: 1,
          busySlots: caseProcesses?.length ?? 0,
          ...runner.info,
          resourceSnapshot: {
            cpuUtilizationPercent: 1,
            memoryUtilizationPercent: 25,
            memoryTotalBytes: 32 * 1024 ** 3,
            memoryAvailableBytes: 24 * 1024 ** 3,
            disk: {
              path: "/fixture-runner",
              totalBytes: 128 * 1024 ** 3,
              availableBytes: 96 * 1024 ** 3,
            },
            loadAverage1m: 0.1,
            logicalCpuCount: 4,
            observedAt: new Date().toISOString(),
          },
          ...(caseProcesses ? { caseProcesses } : {}),
        },
      })
    ).status(),
  ).toBe(200);
}

type AiAgentTestRunner = Awaited<ReturnType<typeof registerRunner>>;
type AiAgentTestClaim = ClaimAssignmentsResponse["assignments"][number];

function aiAgentRunnerHeaders(runner: AiAgentTestRunner) {
  return { authorization: `Bearer ${runner.credential}`, "x-autoforge-runner-id": runner.runnerId };
}

async function claimAiAgentAssignment(page: Page, runner: AiAgentTestRunner, batchId: string) {
  let claim: AiAgentTestClaim | undefined;
  await expect
    .poll(
      async () => {
        const response = await page.request.post(
          `/api/v1/runner-agents/${runner.runnerId}/claims`,
          {
            headers: aiAgentRunnerHeaders(runner),
            data: {
              schemaVersion: 1,
              requestId: uniqueName("ai-agent-claim"),
              availableSlots: 1,
              labels: runner.labels,
              capabilities: runner.capabilities,
              waitSeconds: 0,
            },
          },
        );
        expect(response.status()).toBe(200);
        claim = claimAssignmentsResponseSchema.parse(await response.json()).assignments[0];
        return claim?.assignment.executionSpec.batchId;
      },
      { timeout: 20_000 },
    )
    .toBe(batchId);
  return claim!;
}

async function completeAiAgentAssignment(
  page: Page,
  runner: AiAgentTestRunner,
  claim: AiAgentTestClaim,
) {
  const response = await page.request.post(
    `/api/v1/run-attempts/${claim.assignment.attemptId}/complete`,
    {
      headers: aiAgentRunnerHeaders(runner),
      data: {
        schemaVersion: 1,
        completionId: uniqueName("ai-agent-complete"),
        leaseToken: claim.lease.token,
        result: {
          status: "cancelled",
          resultCode: "CANCELLED_BY_CONTROL_PLANE",
          summary: "终止指令回调已送达",
          durationMs: 100,
        },
      },
    },
  );
  expect(response.status(), await response.text()).toBe(200);
}

async function completeAssistantSingleCase(
  page: Page,
  runner: AiAgentTestRunner,
  reply: { id: string; message: string },
  className: string,
  caseId: string | undefined,
  environmentIp: string,
) {
  expect(reply.message).toContain("已发起执行");
  expect(reply.message).toContain("/run-batches/" + reply.id);
  const claim = await claimAiAgentAssignment(page, runner, reply.id);
  expect(claim.assignment.executionSpec.className).toBe(className);
  expect(claim.assignment.executionSpec.adapter?.caseId).toBe(caseId);
  expect(claim.assignment.executionSpec.adapter?.environmentAddress).toBe(environmentIp);
  const response = await page.request.post(
    `/api/v1/run-attempts/${claim.assignment.attemptId}/complete`,
    {
      headers: aiAgentRunnerHeaders(runner),
      data: {
        schemaVersion: 1,
        completionId: uniqueName("ai-agent-single-case"),
        leaseToken: claim.lease.token,
        result: {
          status: "succeeded",
          resultCode: "TESTNG_SUCCEEDED",
          summary: "单用例执行成功",
          durationMs: 100,
        },
      },
    },
  );
  expect(response.status(), await response.text()).toBe(200);
  await expect
    .poll(
      async () =>
        (
          await browserJson<{ status: string }>(
            page,
            `/api/v1/run-batches/${reply.id}?view=summary`,
          )
        ).body.status,
    )
    .toBe("succeeded");
}

async function releaseScheduledReport(reportId: string) {
  const postgresUrl = process.env.AUTOFORGE_E2E_POSTGRES_URL;
  const connection = await openHistoryFixtureConnection({
    directory: postgresUrl ? undefined : process.env.AUTOFORGE_E2E_DATA_DIR,
    postgresUrl,
  });
  const due = new Date().toISOString();
  try {
    // Advance the persisted eligibility time while keeping the requested occurrence timestamp.
    await connection.execute(
      "UPDATE ai_agent_requests SET available_at=? WHERE id=? AND report_schedule_id IS NOT NULL",
      [due, reportId],
    );
    const wakeups = postgresUrl ? "transactional_outbox" : "queue_jobs";
    await connection.execute(`UPDATE ${wakeups} SET available_at=? WHERE message_id=?`, [
      due,
      reportId,
    ]);
  } finally {
    await connection.close();
  }
}

async function seedAssistantExecutionTimings(
  batchId: string,
  runnerId: string,
  otherVersionId: string,
) {
  const postgresUrl = process.env.AUTOFORGE_E2E_POSTGRES_URL;
  const connection = await openHistoryFixtureConnection({
    directory: postgresUrl ? undefined : process.env.AUTOFORGE_E2E_DATA_DIR,
    postgresUrl,
  });
  try {
    const ids: string[] = [];
    for (const { minutes, ageMinutes, versionId } of [
      { minutes: 10, ageMinutes: 90 },
      { minutes: 20, ageMinutes: 45 },
      { minutes: 5, ageMinutes: 20, versionId: otherVersionId },
    ]) {
      const startedAt = new Date(Date.now() - ageMinutes * 60_000).toISOString();
      const id = uniqueName("ai-agent-timing-batch");
      ids.push(id);
      const endedAt = new Date(Date.parse(startedAt) + minutes * 60_000).toISOString();
      await connection.execute(
        `INSERT INTO run_batches(id,suite_id,suite_name,suite_version,batch_kind,status,retry_limit,retry_mode,
          execution_timeout_ms,environment_json,total_runs,project_id,policy_json,sequence_number,created_at,updated_at)
          SELECT ?,suite_id,suite_name,suite_version,batch_kind,'succeeded',retry_limit,retry_mode,
            execution_timeout_ms,'[]',total_runs,project_id,policy_json,${connection.nextBatchSequence},?,?
          FROM run_batches WHERE id=?`,
        [id, startedAt, endedAt, batchId],
      );
      if (versionId)
        await connection.execute(
          postgresUrl
            ? "UPDATE run_batches SET policy_json=jsonb_set(policy_json::jsonb,'{projectVersionId}',to_jsonb(CAST(? AS text)))::text WHERE id=?"
            : "UPDATE run_batches SET policy_json=json_set(policy_json,'$.projectVersionId',?) WHERE id=?",
          [versionId, id],
        );
      await connection.execute(
        `INSERT INTO run_batch_status_events(id,batch_id,from_status,to_status,batch_version,reason,recorded_at)
          VALUES (?,?,'scheduled','running',2,'assignment.claimed',?),
                 (?,?,'running','succeeded',3,'attempt.completed',?)`,
        [`${id}-start`, id, startedAt, `${id}-end`, id, endedAt],
      );
      await connection.execute(
        `INSERT INTO execution_runs(id,batch_id,case_definition_id,case_version,display_name,class_name,case_type,
           status,terminal_outcome,terminal_reason_code,execution_round,attempt_count,created_at,updated_at)
         SELECT ? || id,?,? || case_definition_id,case_version,display_name,class_name,case_type,
           CASE WHEN ?=20 AND case_type='testng' THEN 'failed' ELSE 'succeeded' END,
           CASE WHEN ?=20 AND case_type='testng' THEN 'failed' ELSE 'succeeded' END,
           CASE WHEN ?=20 AND case_type='testng' THEN 'TESTNG_ASSERTIONS_FAILED' ELSE 'TESTNG_PASSED' END,
           CASE WHEN ?=20 AND case_type='testng' THEN 2 ELSE 1 END,
           CASE WHEN ?=20 AND case_type='testng' THEN 2 ELSE 1 END,?,?
         FROM execution_runs WHERE batch_id=?`,
        [
          id,
          id,
          versionId ? `${versionId}:` : "",
          minutes,
          minutes,
          minutes,
          minutes,
          minutes,
          startedAt,
          endedAt,
          batchId,
        ],
      );
      await connection.execute(
        `INSERT INTO run_attempts(id,execution_run_id,runner_id,attempt_number,execution_round,status,
           outcome,result_code,scheduling_score,created_at,started_at,finished_at,duration_ms)
         SELECT 'final-' || id,id,?,attempt_count,execution_round,status,terminal_outcome,terminal_reason_code,
           0,?,?,?,? FROM execution_runs WHERE batch_id=?`,
        [runnerId, startedAt, startedAt, endedAt, minutes * 60_000, id],
      );
      if (minutes === 20) {
        const timeoutMs = 600_000;
        await connection.execute(
          `INSERT INTO run_attempts(id,execution_run_id,runner_id,attempt_number,execution_round,status,
             outcome,result_code,result_summary,scheduling_score,created_at,started_at,finished_at,duration_ms)
           SELECT 'timeout-' || id,id,?,1,1,'timed_out','timed_out','EXECUTION_TIMEOUT',
             '测试进程等待数据库响应超时',0,?,?,?,?
           FROM execution_runs WHERE batch_id=? AND case_type='testng'`,
          [
            runnerId,
            startedAt,
            startedAt,
            new Date(Date.parse(startedAt) + timeoutMs).toISOString(),
            timeoutMs,
            id,
          ],
        );
      }
    }
    return ids;
  } finally {
    await connection.close();
  }
}

type AssistantQueryFixture = {
  page: Page;
  fixture: Awaited<ReturnType<typeof seedInitializationSource>>;
  selection: { project: string; version: string };
  runner: AiAgentTestRunner;
  operator: { username: string };
  ask(username: string, content: string, call: AiAgentToolCall): Promise<string>;
};

async function checkLiveAssistantQueries(
  input: AssistantQueryFixture & {
    claim: AiAgentTestClaim;
    batchReference: string;
  },
) {
  const { page, fixture, selection, runner, claim, batchReference, operator, ask } = input;
  await heartbeatAssistantRunner(page, runner, [
    {
      attemptId: claim.assignment.attemptId,
      state: "sampled",
      processId: 123,
      sampleCount: 3,
      averageCpuPercent: 12.5,
      averageResidentBytes: 640 * 1024 ** 2,
      sampledAt: new Date().toISOString(),
    },
  ]);
  await expect
    .poll(async () => {
      const result = await browserJson<{ processes: unknown[] }>(
        page,
        `/api/v1/runners/${runner.runnerId}/case-processes`,
      );
      return result.body.processes?.length;
    })
    .toBe(1);

  const statusQuery = {
    ...selection,
    task: fixture.suiteName,
    batch: null,
    activeBatches: null,
    runnerSlots: false,
    runner: runner.name,
    detail: null,
    inspection: {
      configuration: true,
      batchInfo: true,
      concurrency: true,
      exceptions: null,
      node: "processes" as const,
    },
  };
  const operational = await ask(
    operator.username,
    "查任务默认与实际并发、当前批次、节点和用例进程",
    {
      name: "inspect_execution_status",
      args: statusQuery,
    },
  );
  for (const evidence of [
    batchReference,
    "默认并发 1",
    "本次基础并发 1",
    "当前生效上限 1",
    "实际环境 IP 127.0.0.2",
    `拉起人 ${operator.username}`,
    "第 1 轮 · 当前生效上限 1",
    "内存可用 24.00 GiB",
    "磁盘可用 96.00 GiB",
    "平均 CPU 12.5%，内存 640.0 MiB",
  ])
    expect(operational).toContain(evidence);
}

async function checkHistoricalAssistantQueries(
  input: AssistantQueryFixture & {
    timingBatches: string[];
    viewer: { username: string };
  },
) {
  const { page, fixture, selection, runner, timingBatches, operator, viewer, ask } = input;
  const latest = await browserJson<{ sequenceNumber: number }>(
    page,
    `/api/v1/run-batches/${timingBatches[1]}?view=summary`,
  );
  expect(latest.status).toBe(200);
  const latestReference = `#${latest.body.sequenceNumber}`;
  const exceptions = await ask(operator.username, "查看历史批次第 1 轮超时集中在哪台节点", {
    name: "inspect_execution_status",
    args: {
      ...selection,
      task: null,
      batch: latestReference,
      activeBatches: null,
      detail: null,
      runnerSlots: false,
      runner: null,
      inspection: {
        configuration: false,
        batchInfo: false,
        concurrency: false,
        exceptions: { round: 1, timeoutsOnly: true },
        node: null,
      },
    },
  });
  expect(exceptions).toContain("第 1 轮 · 超时记录");
  expect(exceptions).toContain(`${runner.name} 1`);
  expect(exceptions).toContain("EXECUTION_TIMEOUT");
  expect(exceptions).not.toContain("TESTNG_ASSERTIONS_FAILED");

  const classHistory = {
    ...selection,
    stage: "SIT",
    className: "com.example.InitializationPaymentTest",
    caseId: null,
    caseKind: null,
    limit: 3,
  };
  const history = await ask(operator.username, "查支付用例最近三次执行结果", {
    name: "read_case_history",
    args: classHistory,
  });
  expect(history).toContain("通过 1 · 失败 1 · 超时 0");
  expect(history).toContain(`${latestReference} ${fixture.suiteName} · 第 2 轮`);
  const ddtHistory = await ask(operator.username, "查 DDT PAY-1 的执行历史", {
    name: "read_case_history",
    args: { ...classHistory, className: null, caseId: "PAY-1", caseKind: "standard" },
  });
  expect(ddtHistory).toContain("PAY-1 / DDT");
  expect(ddtHistory).toContain("通过 2 · 失败 0");
  const prohibited = await ask(viewer.username, "查支付用例执行结果", {
    name: "read_case_history",
    args: classHistory,
  });
  expect(prohibited).toContain("需要“查看用例”权限");

  const comparison = await ask(operator.username, "对比历史批次和上一次，看看哪些用例转为失败", {
    name: "compare_executions",
    args: {
      ...selection,
      task: fixture.suiteName,
      candidateBatch: latestReference,
      baselineBatch: null,
    },
  });
  expect(comparison).toContain("共同用例 2");
  expect(comparison).toContain("由通过变为失败 1 个、超时 0 个");
  expect(comparison).toContain("com.example.InitializationPaymentTest");
  const system = {
    name: "read_system_status",
    args: { queue: true, aiAnalysis: true, batch: null },
  } as const;
  const overview = await ask(E2E_ADMIN_USERNAME, "查平台队列和 AI 初析进度", system);
  expect(overview).toContain("平台工作队列 · 待处理");
  expect(overview).toContain("模型请求占用");
  expect(await ask(operator.username, "查队列和初析进度", system)).toContain(
    "需要“查看平台设置”权限",
  );
}
