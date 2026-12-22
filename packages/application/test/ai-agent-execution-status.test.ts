import { describe, expect, it, vi } from "vitest";
import type { AiAgentToolCall } from "@autoforge/contracts";
import type { AuthenticatedIdentity } from "@autoforge/domain";
import { authorizedAiAgentReply } from "../src/ai-agent-access";
import { inspectAiAgentExecutionStatus } from "../src/ai-agent-execution-status";
import type {
  AiAgentBatch,
  AiAgentExecutionProgress,
  AiAgentRepository,
} from "../src/ai-agent-ports";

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
  sequenceNumber: 123,
  name: "支付回归",
  projectId: "project",
  projectName: "支付",
  versionName: "2.3.1",
  status: "running",
  createdAt: "2026-12-22T00:00:00.000Z",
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
};

function fixture() {
  const requests = {
    batches: vi.fn<AiAgentRepository["batches"]>().mockResolvedValue([batch]),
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
    clock: { now: () => new Date(now) },
    batchUrl: (id: string) => `https://autoforge.test/executions/${id}`,
  };
}

describe("AI assistant execution status queries", () => {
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
    expect(result).toMatchObject({ projectIds: ["project", "project"], requiresRunnerRead: true });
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
