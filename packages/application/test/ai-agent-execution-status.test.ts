import { describe, expect, it, vi } from "vitest";
import {
  AI_AGENT_BATCH_INSPECTION_LIMIT,
  AI_AGENT_REPLY_CONTENT_LIMIT,
  aiAgentTools,
  readAiAgentToolCall,
  type AiAgentToolCall,
} from "@autoforge/contracts";
import type { AuthenticatedIdentity } from "@autoforge/domain";
import { authorizedAiAgentReply } from "../src/ai-agent-access";
import { aiAgentTextTokens } from "../src/ai-agent-conversations";
import {
  inspectAiAgentExecutionStatus as inspectExecution,
  listAiAgentTaskExecutions,
} from "../src/ai-agent-execution-status";
import type {
  AiAgentBatch,
  AiAgentExecutionProgress,
  AiAgentRepository,
} from "../src/ai-agent-ports";
import { aiAgentInstructions, readAiAgentExecutionListQuestion } from "../src/ai-agent-tools";

const now = "2026-12-22T01:20:00.000Z";
const startedAt = "2026-12-22T01:00:00.000Z";
const actor: AuthenticatedIdentity = {
  sessionId: "session",
  user: {
    id: "user",
    username: "operator",
    displayName: "Operator",
    status: "active",
    source: "local",
    forcePasswordChange: false,
    failedLoginAttempts: 0,
    version: 1,
    createdAt: now,
    updatedAt: now,
  },
  projectPermissions: { project: ["run.read", "runner.read"] },
  systemPermissions: [],
};
const batch: AiAgentBatch = {
  id: "batch",
  suiteId: "suite",
  sequenceNumber: 123,
  name: "支付回归",
  projectId: "project",
  projectName: "支付",
  versionName: "2.3.1",
  status: "running",
  createdAt: "2026-12-22T00:00:00.000Z",
  startedAt,
  pauseRequestedAt: null,
  terminationRequestedAt: null,
};
const progress: AiAgentExecutionProgress = {
  status: "running",
  pauseRequestedAt: null,
  terminationRequestedAt: null,
  startedAt,
  endedAt: null,
  resumedAt: null,
  currentRound: 2,
  total: 100,
  queued: 50,
  assigned: 2,
  running: 8,
  passed: 39,
  unlimitedRetries: false,
};
const query: Extract<AiAgentToolCall, { name: "inspect_execution_status" }>["args"] = {
  project: "支付",
  version: "2.3.1",
  task: "支付回归",
  batch: null,
  activeBatches: null,
  runnerSlots: false,
  runner: null,
  detail: "estimate",
  inspection: null,
};
const allVersions = { project: null, version: null, task: null };

function statusToolCall(batch: string | string[]) {
  return {
    function: {
      name: "inspect_execution_status",
      arguments: JSON.stringify({ ...query, detail: "progress", batch }),
    },
  };
}

function fixture() {
  const requests = {
    batches: vi.fn<AiAgentRepository["batches"]>().mockResolvedValue([batch]),
    taskExecutions: vi.fn<AiAgentRepository["taskExecutions"]>().mockResolvedValue([]),
    tasks: vi.fn<AiAgentRepository["tasks"]>().mockResolvedValue([]),
    runnerTargets: vi.fn<AiAgentRepository["runnerTargets"]>().mockResolvedValue([]),
    executionProgress: vi.fn<AiAgentRepository["executionProgress"]>().mockResolvedValue(progress),
    executionTimingHistory: vi.fn<AiAgentRepository["executionTimingHistory"]>().mockResolvedValue([
      { startedAt: "2026-12-21T01:00:00.000Z", endedAt: "2026-12-21T01:20:00.000Z" },
      { startedAt: "2026-12-21T03:00:00.000Z", endedAt: "2026-12-21T03:40:00.000Z" },
    ]),
    runnerCapacity: vi.fn<AiAgentRepository["runnerCapacity"]>().mockResolvedValue({
      matchedNodes: 3,
      onlineNodes: 2,
      totalSlots: 20,
      freeSlots: 7,
      runners: [{ name: "runner-1", state: "online", totalSlots: 10, freeSlots: 3 }],
    }),
  };
  return {
    requests,
    batches: { getMetadata: vi.fn(), readExceptionRecords: vi.fn() },
    suites: { getSummary: vi.fn() },
    concurrencyDiagnostics: { read: vi.fn() },
    initiatorName: vi.fn(),
    runners: { get: vi.fn() },
    runnerProcesses: { readScoped: vi.fn() },
    metricsMaximumAgeSeconds: () => 45,
    clock: { now: () => new Date(now) },
    batchUrl: (id: string) => `https://autoforge.test/executions/${id}`,
    taskUrl: (id: string) => `https://autoforge.test/tasks/${id}`,
    workspaceUrl: (path: string) => `https://autoforge.test${path}`,
  };
}

async function inspectAiAgentExecutionStatus(
  dependencies: ReturnType<typeof fixture>,
  requester: AuthenticatedIdentity,
  selection: typeof query,
) {
  return (await inspectExecution(dependencies, requester, selection, "UTC")).result!;
}

describe("AI assistant execution status queries", () => {
  it("leaves room for an ordinary query at the smallest configured context size", () => {
    const fixedTokens =
      aiAgentTextTokens(JSON.stringify(aiAgentTools)) +
      aiAgentTextTokens(aiAgentInstructions) +
      512;
    expect(fixedTokens).toBeLessThan(8192 - 256);
  });
  it.each(["list_active_executions", "list_running_executions"] as const)(
    "provides optional target filters to %s",
    (name) => {
      expect(
        readAiAgentToolCall({
          tool_calls: [{ function: { name, arguments: JSON.stringify(allVersions) } }],
        }),
      ).toEqual({ name, args: allVersions });
    },
  );
  it("accepts the requested number of recent task executions", () => {
    const name = "list_recent_task_executions";
    const args = { ...allVersions, limit: 63, completedOnly: false, beforeBatch: null };
    expect(
      readAiAgentToolCall({
        tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }],
      }),
    ).toEqual({ name, args });
  });
  it.each([
    "当前系统中还有哪些任务正在执行？",
    "请帮我查询当前正在执行中的任务",
    "查现在有哪些正在运行的任务",
    "查询当前系统正在运行的任务，返回批次ID和通过率等信息",
  ])("routes %s directly to the running execution list", (content) => {
    expect(readAiAgentExecutionListQuestion(content)).toEqual({
      name: "list_running_executions",
      args: allVersions,
    });
  });
  it("keeps the broader in-flight list for explicit in-flight requests", () => {
    expect(readAiAgentExecutionListQuestion("列出在途任务")).toEqual({
      name: "list_active_executions",
      args: allVersions,
    });
  });
  it.each([
    ["查系统所有版本最后执行的１０个任务，返回批次ID和通过率", 10, false],
    ["最近三个已完成的任务", 3, true],
    ["查最近执行的任务", null, false],
    ["查看最近7次用例任务执行", 7, false],
  ] as const)(
    "routes %s using the requested history limit and state",
    (content, limit, completedOnly) => {
      expect(readAiAgentExecutionListQuestion(content)).toEqual({
        name: "list_recent_task_executions",
        args: { ...allVersions, limit, completedOnly, beforeBatch: null },
      });
    },
  );

  it.each([
    "支付项目目前有哪些任务在跑？",
    "查批次 #782 和 #783 的执行进展",
    "查有哪些任务正在执行，再把正在跑的都停了",
    "查现在有哪些任务在跑，顺便查剩余槽位",
    "查最近10个任务，然后停止执行中的",
  ])("leaves the scope or additional instructions intact in %s", (content) => {
    expect(readAiAgentExecutionListQuestion(content)).toBeNull();
  });

  it("shows each permitted batch ID, scope and floored pass rate in one query", async () => {
    const dependencies = fixture();
    dependencies.requests.taskExecutions.mockResolvedValue([
      { ...batch, currentRound: 2, total: 643, passed: 628, assigned: 3, running: 6 },
    ]);
    const reply = await listAiAgentTaskExecutions(
      dependencies,
      actor,
      {
        name: "list_running_executions",
        args: allVersions,
      },
      "UTC",
    );
    expect(dependencies.requests.taskExecutions).toHaveBeenCalledExactlyOnceWith({
      ...allVersions,
      projectIds: ["project"],
      state: "running",
      limit: 51,
    });
    expect(reply.access).toEqual([{ projectId: "project", permission: "run.read" }]);
    expect(reply.text).toContain("支付 / 2.3.1 / 支付回归 · #123 · 执行中");
    expect(reply.text).toContain(
      "批次 ID batch · 第 2 轮 · 通过率 97%（628/643），运行中 6，待领取 3",
    );
    expect(reply.text).toContain("https://autoforge.test/executions/batch");
  });

  it("applies the requested page size and continues before only a visible batch", async () => {
    const dependencies = fixture();
    const call = {
      name: "list_recent_task_executions" as const,
      args: { ...allVersions, limit: 7, completedOnly: true, beforeBatch: "#123" },
    };
    await listAiAgentTaskExecutions(dependencies, actor, call, "UTC");
    expect(dependencies.requests.batches).toHaveBeenCalledExactlyOnceWith({
      ...allVersions,
      projectIds: ["project"],
      reference: "#123",
      activeOnly: false,
      tasksOnly: true,
      limit: 1,
    });
    expect(dependencies.requests.taskExecutions).toHaveBeenCalledExactlyOnceWith({
      ...allVersions,
      projectIds: ["project"],
      state: "completed",
      limit: 8,
      before: { id: batch.id, createdAt: batch.createdAt },
    });
    dependencies.requests.taskExecutions.mockClear();
    dependencies.requests.batches.mockResolvedValue([]);
    expect((await listAiAgentTaskExecutions(dependencies, actor, call, "UTC")).text).toContain(
      "没有找到可查看的续查批次",
    );
    await listAiAgentTaskExecutions(
      dependencies,
      { ...actor, projectPermissions: {} },
      call,
      "UTC",
    );
    expect(dependencies.requests.taskExecutions).not.toHaveBeenCalled();
  });

  it("keeps whole history entries inside the existing reply size", async () => {
    const dependencies = fixture();
    dependencies.batchUrl = (id) => `https://autoforge.test/${"prefix/".repeat(24)}${id}`;
    dependencies.requests.taskExecutions.mockResolvedValue(
      Array.from({ length: 51 }, (_, index) => ({
        ...batch,
        id: `batch-${index}`,
        sequenceNumber: index + 1,
        name: "长任务名".repeat(80),
        total: 3,
        passed: 2,
        currentRound: 1,
        assigned: 0,
        running: 0,
      })),
    );
    const { text } = await listAiAgentTaskExecutions(
      dependencies,
      actor,
      {
        name: "list_recent_task_executions",
        args: { ...allVersions, limit: 80, completedOnly: false, beforeBatch: null },
      },
      "UTC",
    );
    expect(text.length).toBeLessThanOrEqual(AI_AGENT_REPLY_CONTENT_LIMIT);
    expect(text).toContain("继续向前查询");
    expect(text.match(/批次 ID/gu)?.length).toBe(text.match(/https:/gu)?.length);
  });

  it("accepts a TestNG class path at the execution contract's maximum length", () => {
    const args = {
      project: null,
      version: null,
      stage: null,
      className: `com.example.${"A".repeat(1012)}`,
      caseId: null,
      caseKind: null,
      limit: null,
    };
    const name = "read_case_history";
    expect(
      readAiAgentToolCall({
        tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }],
      }),
    ).toEqual({ name, args });
  });

  it.each([
    ["an array", [statusToolCall(["782", "#783"])]],
    ["two separate calls", [statusToolCall("782"), statusToolCall("#783")]],
    ["a joined numeric reference", [statusToolCall("782和#783")]],
  ] as const)("reads two requested batches from %s", (_format, calls) => {
    expect(readAiAgentToolCall({ tool_calls: [...calls] })).toEqual({
      name: "inspect_execution_status",
      args: { ...query, detail: "progress", batch: ["782", "#783"] },
    });
  });

  it("rejects a multi-batch reply that also attempts to change execution", () => {
    const control = {
      function: {
        name: "control_execution",
        arguments: JSON.stringify({
          project: null,
          version: null,
          task: null,
          batch: "#783",
          action: "stop",
          reason: null,
        }),
      },
    };
    expect(readAiAgentToolCall({ tool_calls: [statusToolCall("782"), control] })).toBeNull();
  });

  it("bounds the number of batches in both array and separate model calls", () => {
    const references = Array.from({ length: AI_AGENT_BATCH_INSPECTION_LIMIT + 1 }, (_, i) =>
      String(782 + i),
    );
    expect(readAiAgentToolCall({ tool_calls: [statusToolCall(references)] })).toBeNull();
    expect(readAiAgentToolCall({ tool_calls: references.map(statusToolCall) })).toBeNull();
  });

  it("returns individual progress in the requested order and identifies an unavailable batch", async () => {
    const dependencies = fixture();
    const live = { ...batch, sequenceNumber: 782 };
    const previous = {
      ...batch,
      id: "previous-batch",
      projectId: "another-project",
      sequenceNumber: 783,
    };
    const viewer = {
      ...actor,
      projectPermissions: { ...actor.projectPermissions, "another-project": ["run.read" as const] },
    };
    dependencies.requests.batches
      .mockResolvedValueOnce([live])
      .mockResolvedValueOnce([previous])
      .mockResolvedValueOnce([]);
    dependencies.requests.executionProgress.mockResolvedValueOnce(progress).mockResolvedValueOnce({
      ...progress,
      status: "succeeded",
      endedAt: now,
      queued: 0,
      assigned: 0,
      running: 0,
      passed: 100,
    });

    const result = await inspectAiAgentExecutionStatus(dependencies, viewer, {
      ...query,
      detail: "progress",
      batch: ["782", "#783", "#784", "782"],
    });

    expect(dependencies.requests.batches.mock.calls.map(([request]) => request.reference)).toEqual([
      "782",
      "#783",
      "#784",
    ]);
    for (const [request] of dependencies.requests.batches.mock.calls) {
      expect(request.projectIds).toEqual(expect.arrayContaining(["project", "another-project"]));
      expect(request.activeOnly).toBe(false);
    }
    expect(result.content).toContain("#782");
    expect(result.content).toContain("第 2 轮，已结算 40/100，通过 39（39%）");
    expect(result.content).toContain("#783");
    expect(result.content).toContain("第 2 轮，已结算 100/100，通过 100（100%）");
    expect(result.content).toContain("批次 #784 没有可查看的执行记录");
    expect(result.content.indexOf("#782")).toBeLessThan(result.content.indexOf("#783"));
    expect(result.access).toEqual([
      { projectId: "project", permission: "run.read" },
      { projectId: "another-project", permission: "run.read" },
    ]);
    expect(authorizedAiAgentReply(result, actor).content).toContain("权限已变更");
  });

  it("combines independently scoped in-flight batches, named runner capacity and actual elapsed time", async () => {
    const dependencies = fixture();
    const result = await inspectAiAgentExecutionStatus(dependencies, actor, {
      ...query,
      activeBatches: { project: null, version: null, task: null },
      runnerSlots: true,
      runner: "runner-1",
    });
    expect(dependencies.requests.batches).toHaveBeenCalledWith(
      expect.objectContaining({ activeOnly: true, projectIds: ["project"], task: query.task }),
    );
    expect(dependencies.requests.batches).toHaveBeenCalledWith(
      expect.objectContaining({ project: null, task: null, tasksOnly: true }),
    );
    expect(dependencies.requests.runnerCapacity).toHaveBeenCalledWith(
      expect.objectContaining({ runner: "runner-1", offlineBefore: "2026-12-22T01:19:15.000Z" }),
    );
    expect(result).toMatchObject({
      access: [{ projectId: "project", permission: "run.read" }],
      requiresRunnerRead: true,
    });
    expect(result.content).toContain("已执行时长 20 分钟");
    expect(result.content).toContain("第 2 轮，已结算 40/100，通过 39（39%）");
    expect(result.content).toContain("预计还需约 30 分钟");
    expect(result.content).toContain("参考 2 个同配置的已完成批次");
    expect(result.content).toContain("在途任务（本人可查看）");
    expect(result.content).toContain("可用 7/20 槽，已占用 13 槽");
    expect(result.content).toContain("runner-1 · 剩余 3/10 槽");
    expect(result.content).toContain(dependencies.batchUrl(batch.id));
  });

  it("keeps a batch reply available without runner access and rechecks combined results before delivery", async () => {
    const dependencies = fixture();
    const viewer: AuthenticatedIdentity = {
      ...actor,
      projectPermissions: { project: ["run.read"] },
    };
    const result = await inspectAiAgentExecutionStatus(dependencies, viewer, {
      ...query,
      detail: "progress",
      runnerSlots: true,
    });
    expect(result.content).toContain("已执行时长");
    expect(result.content).toContain("需要“查看执行节点”权限");
    expect(dependencies.requests.runnerCapacity).not.toHaveBeenCalled();
    expect(dependencies.requests.executionTimingHistory).not.toHaveBeenCalled();
    const combined = {
      content: "回归批次 · 节点余量 7 槽",
      access: [{ projectId: "project", permission: "run.read" as const }],
      requiresRunnerRead: true as const,
    };
    expect(authorizedAiAgentReply(combined, actor)).toEqual(combined);
    expect(authorizedAiAgentReply(combined, viewer).content).toContain("权限已变更");
  });

  it("asks for a batch number when multiple active batches match a task", async () => {
    const dependencies = fixture();
    dependencies.requests.batches.mockResolvedValueOnce([
      batch,
      { ...batch, id: "another-batch", sequenceNumber: 124, pauseRequestedAt: now },
    ]);
    const { content } = await inspectAiAgentExecutionStatus(dependencies, actor, query);
    expect(content).toContain("多个可查看的匹配批次");
    expect(content).toContain("#123");
    expect(content).toContain("#124 · 已请求暂停");
    expect(dependencies.requests.executionProgress).not.toHaveBeenCalled();
    await inspectAiAgentExecutionStatus(dependencies, actor, { ...query, batch: "#123" });
    expect(dependencies.requests.batches).toHaveBeenLastCalledWith(
      expect.objectContaining({ task: null, reference: "#123", activeOnly: false }),
    );
  });

  it.each([
    [{ pauseRequestedAt: now }, "恢复调度后可重新查询"],
    [{ terminationRequestedAt: now }, "批次正在终止"],
    [{ unlimitedRetries: true }, "启用了无限重跑"],
    [{ startedAt: null, status: "queued" }, "首次运行时间尚不可用"],
    [{ status: "cancelled", endedAt: "2026-12-22T01:10:00.000Z" }, "执行总历时 10 分钟"],
  ] satisfies Array<[Partial<AiAgentExecutionProgress>, string]>)(
    "explains whether elapsed or remaining time is available for %j",
    async (overrides, message) => {
      const dependencies = fixture();
      dependencies.requests.executionProgress.mockResolvedValue({ ...progress, ...overrides });
      expect((await inspectAiAgentExecutionStatus(dependencies, actor, query)).content).toContain(
        message,
      );
      expect(dependencies.requests.executionTimingHistory).not.toHaveBeenCalled();
    },
  );

  it("reports insufficient data when only one historical sample has valid timing", async () => {
    const dependencies = fixture();
    dependencies.requests.executionTimingHistory.mockResolvedValue([
      { startedAt: "2026-12-21T01:00:00.000Z", endedAt: "2026-12-21T01:20:00.000Z" },
      { startedAt: "2026-12-21T01:00:00.000Z", endedAt: "2026-12-21T00:30:00.000Z" },
      { startedAt: "2026-12-22T01:19:00.000Z", endedAt: "2026-12-22T01:30:00.000Z" },
    ]);
    const { content } = await inspectAiAgentExecutionStatus(dependencies, actor, query);
    expect(content).toContain("有效历史样本只有 1 个，暂无法估算");
  });

  it("does not project elapsed pause time into the predicted speed of a resumed batch", async () => {
    const dependencies = fixture();
    dependencies.requests.executionProgress.mockResolvedValue({ ...progress, resumedAt: now });
    const { content } = await inspectAiAgentExecutionStatus(dependencies, actor, query);
    expect(content).toContain("已执行时长 20 分钟");
    expect(content).toContain("预计还需约 18 分钟");
  });
});
