import { describe, expect, it, vi } from "vitest";
import type { AiAgentConversationTurn } from "@autoforge/contracts";
import type { AuthenticatedIdentity } from "@autoforge/domain";
import { AiAgentConversations } from "../src/ai-agent-conversations";
import type { AiAgentWork } from "../src/ai-agent-ports";

const now = "2026-12-21T00:00:00.000Z";
const turn: AiAgentConversationTurn = {
  turnNumber: 1,
  content: "查询我能查看的任务",
  result: {
    content: "回归任务编号 suite-23",
    access: [{ projectId: "project", permission: "case_suite.read" }],
  },
};
const work: AiAgentWork = {
  actorId: "operator",
  sessionId: "session-1",
  turnNumber: 2,
  id: "request",
  requestKey: null,
  newSession: false,
  username: "operator",
  content: "执行它",
  webhookUrl: "http://callback.internal/results",
  webhookMappings: [],
  httpReplyDeadlineAt: null,
  httpReplyDeliveredAt: null,
  reportScheduleId: null,
  reportScheduledFor: null,
  phase: "queued",
  action: null,
  result: null,
  batchId: null,
  modelFailures: 0,
  callbackAttempts: 0,
  errorSummary: null,
  leaseToken: "lease",
  createdAt: now,
  updatedAt: now,
};
const actor: AuthenticatedIdentity = {
  sessionId: "session",
  user: {
    id: "operator",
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
  projectPermissions: { project: ["case_suite.read"] },
  systemPermissions: [],
};

describe("AI Agent conversation context", () => {
  it("reuses a cached database revision and excludes results no longer authorized", async () => {
    const fixture = contextFixture();
    const conversations = new AiAgentConversations(fixture.dependencies);
    await conversations.warm(work);
    expect(fixture.dependencies.requests.conversationTurns).toHaveBeenCalledTimes(1);
    expect([...fixture.entries.values()][0]).not.toContain(turn.content);
    expect((await conversations.messages(work, actor, 1_000)).messages).toEqual([
      { role: "user", content: turn.content },
      { role: "assistant", content: turn.result.content },
    ]);
    const revoked = { ...actor, projectPermissions: {} };
    expect((await conversations.messages(work, revoked, 1_000)).messages[1]?.content).toBe(
      "此历史结果的访问权限已变更。",
    );
    expect(fixture.dependencies.requests.conversationTurns).toHaveBeenCalledTimes(1);
    expect((await conversations.messages(work, actor, 1)).messages).toEqual([]);
  });

  it("loads fresh durable turns after a cache outage or revision change", async () => {
    const fixture = contextFixture();
    const firstWorker = new AiAgentConversations(fixture.dependencies);
    await firstWorker.warm(work);
    fixture.dependencies.requests.conversationRevision.mockResolvedValue(2);
    fixture.dependencies.requests.conversationTurns.mockResolvedValue([
      { ...turn, result: { ...turn.result, content: "批次已结束" } },
    ]);
    fixture.dependencies.cache.get.mockRejectedValue(new Error("Redis offline"));
    fixture.dependencies.cache.set.mockRejectedValue(new Error("Redis offline"));
    const restartedWorker = new AiAgentConversations(fixture.dependencies);
    expect((await restartedWorker.messages(work, actor, 1_000)).messages[1]?.content).toBe(
      "批次已结束",
    );
    expect(fixture.dependencies.reportCacheFailure).toHaveBeenCalledTimes(1);
    expect(
      (
        await restartedWorker.messages(
          { ...work, sessionId: "new-session", turnNumber: 1 },
          actor,
          1_000,
        )
      ).messages,
    ).toEqual([]);
  });
});

function contextFixture() {
  const entries = new Map<string, string>();
  return {
    entries,
    dependencies: {
      requests: {
        conversationRevision: vi.fn(async () => 1),
        conversationTurns: vi.fn(async () => [turn]),
      },
      cache: {
        get: vi.fn(
          async (_namespace: string, actorId: string, _version: number, key: string) =>
            entries.get(`${actorId}:${key}`) ?? null,
        ),
        set: vi.fn(
          async ({ tenantId, key, value }: { tenantId: string; key: string; value: string }) => {
            entries.set(`${tenantId}:${key}`, value);
          },
        ),
      },
      cipher: {
        available: true,
        encrypt: (value: string) => Buffer.from(value).toString("base64"),
        decrypt: (value: string) => Buffer.from(value, "base64").toString("utf8"),
      },
      clock: { now: () => new Date(now) },
      reportCacheFailure: vi.fn(),
    },
  };
}
