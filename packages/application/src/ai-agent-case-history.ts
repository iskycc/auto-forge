import { AI_AGENT_TARGET_CHOICE_LIMIT, type AiAgentToolCall } from "@autoforge/contracts";
import {
  hasPermission,
  hasPermissionInAnyScope,
  projectIdsForPermission,
  type AuthenticatedIdentity,
} from "@autoforge/domain";
import type { AiAgentCase, AiAgentRepository } from "./ai-agent-ports";
import {
  aiAgentQueryAccess,
  aiAgentShortText,
  type AiAgentQuerySection,
} from "./ai-agent-query-result";
import { formatAiAgentReportTime } from "./ai-agent-report-time";
import type { CaseCatalogRepository } from "./ports";

export type AiAgentCaseReads = {
  requests: Pick<AiAgentRepository, "cases">;
  catalog: Pick<CaseCatalogRepository, "listCaseExecutionHistory">;
  batchUrl(id: string): string;
  workspaceUrl(path: string): string;
};
type Query = Extract<AiAgentToolCall, { name: "read_case_history" }>["args"];
const outcomes = {
  succeeded: "通过",
  failed: "失败",
  timed_out: "超时",
  cancelled: "取消",
  queued: "排队",
  assigned: "待领取",
  running: "执行中",
};

export async function readAiAgentCaseHistory(
  { requests, catalog, workspaceUrl, batchUrl }: AiAgentCaseReads,
  actor: AuthenticatedIdentity,
  query: Query,
  timeZone: string,
): Promise<AiAgentQuerySection> {
  const projectIds = projectIdsForPermission(actor, "case.read");
  if (projectIds?.length === 0) return { text: "用例执行历史需要“查看用例”权限。" };
  if (Boolean(query.className) === Boolean(query.caseId))
    return { text: "请提供一个普通用例的完整类路径，或一个 DDT／用户旅程 CaseID。" };
  const matches = await requests.cases({
    projectIds,
    project: query.project,
    version: query.version,
    stage: query.stage,
    target: query.className
      ? { className: query.className }
      : { caseId: query.caseId!, caseKind: query.caseKind },
    limit: AI_AGENT_TARGET_CHOICE_LIMIT + 1,
  });
  const target = matches[0];
  if (!target)
    return { text: "没有找到可查看的用例，请核对类路径或 CaseID，并可补充项目、版本或测试阶段。" };
  if (matches.length > 1) {
    const shown = matches.slice(0, AI_AGENT_TARGET_CHOICE_LIMIT);
    return {
      text: [
        "找到多个用例，请补充项目、版本或测试阶段。",
        ...shown.map(aiAgentCaseLabel),
        ...(matches.length > shown.length ? ["还有其他匹配项。"] : []),
      ].join("\n"),
      access: shown.flatMap(({ projectId }) => aiAgentQueryAccess(projectId, "case.read")),
    };
  }
  const includeRunnerNames = hasPermissionInAnyScope(actor, "runner.read");
  const readBatch = hasPermission(actor, "run.read", target.projectId);
  const { items, nextCursor } = await catalog.listCaseExecutionHistory(target.id, {
    limit: query.limit ?? 10,
    includeRunnerNames,
  });
  const counts = { succeeded: 0, failed: 0, timed_out: 0, other: 0 };
  const lines = items.flatMap((item) => {
    const latest = item.attempts.at(-1);
    if (!latest) return [];
    const { status } = latest;
    if (status === "succeeded" || status === "failed" || status === "timed_out")
      counts[status] += 1;
    else counts.other += 1;
    const when = formatAiAgentReportTime(new Date(latest.finishedAt ?? latest.createdAt), timeZone);
    return [
      [
        `#${item.batchSequenceNumber} ${aiAgentShortText(item.batchName, 90)} · 第 ${latest.executionRound} 轮`,
        `${outcomes[status]}${latest.durationMs === undefined ? "" : ` · ${(latest.durationMs / 1000).toFixed(1)} 秒`}`,
        when,
        ...(includeRunnerNames && latest.runnerName
          ? [aiAgentShortText(latest.runnerName, 80)]
          : []),
        ...(readBatch ? [batchUrl(item.batchId)] : []),
      ].join(" · "),
    ];
  });
  return {
    text: [
      aiAgentCaseLabel(target),
      lines.length
        ? `最近 ${lines.length} 个批次 · 通过 ${counts.succeeded} · 失败 ${counts.failed} · 超时 ${counts.timed_out}${counts.other ? ` · 其他 ${counts.other}` : ""}`
        : "暂无实际完成的执行记录。",
      ...lines,
      ...(nextCursor ? ["更多执行历史见用例详情。"] : []),
      workspaceUrl(aiAgentCasePath(target)),
    ].join("\n"),
    access: aiAgentQueryAccess(
      target.projectId,
      "case.read",
      ...(readBatch && lines.length ? ["run.read" as const] : []),
    ),
    ...(includeRunnerNames && items.some((item) => item.attempts.at(-1)?.runnerName)
      ? { requiresRunnerRead: true }
      : {}),
  };
}

export function aiAgentCaseLabel(target: AiAgentCase) {
  const type =
    target.kind === "testng" ? "普通用例" : target.kind === "journey" ? "用户旅程" : "DDT";
  return [
    target.projectName,
    target.versionName,
    target.stageName,
    aiAgentShortText(target.identifier),
    type,
  ]
    .filter(Boolean)
    .join(" / ");
}

export function aiAgentCasePath(target: AiAgentCase) {
  if (target.kind === "testng") return `/cases/${encodeURIComponent(target.id)}`;
  const params = new URLSearchParams({
    projectId: target.projectId,
    projectVersionId: target.projectVersionId,
    testStageId: target.testStageId,
    caseId: target.identifier,
    caseKind: target.kind,
  });
  return `/cases/ddt?${params}`;
}
