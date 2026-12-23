import { AI_AGENT_TARGET_CHOICE_LIMIT, type AiAgentToolCall } from "@autoforge/contracts";
import {
  hasPermission,
  isTerminalBatchStatus,
  projectIdsForPermission,
  type AuthenticatedIdentity,
} from "@autoforge/domain";
import type { AiAgentBatch, AiAgentRepository } from "./ai-agent-ports";
import {
  aiAgentQueryAccess,
  aiAgentShortText,
  type AiAgentQuerySection,
} from "./ai-agent-query-result";
import { formatAiAgentReportTime } from "./ai-agent-report-time";
import type { CaseSuiteRepository, RunBatchMetadata, RunBatchRepository } from "./ports";
import type { ConcurrencyDiagnosticsService } from "./read-concurrency-diagnostics";
import { readExecutionExceptions } from "./read-execution-exceptions";

type Query = Extract<AiAgentToolCall, { name: "inspect_execution_status" }>["args"];
type Exceptions = NonNullable<NonNullable<Query["inspection"]>["exceptions"]>;
export type AiAgentBatchReads = {
  requests: Pick<AiAgentRepository, "batches" | "tasks">;
  suites: Pick<CaseSuiteRepository, "getSummary">;
  batches: Pick<RunBatchRepository, "getMetadata" | "readExceptionRecords">;
  concurrencyDiagnostics: Pick<ConcurrencyDiagnosticsService, "read">;
  initiatorName(actor: AuthenticatedIdentity, batch: RunBatchMetadata): Promise<string | undefined>;
  batchUrl(id: string): string;
  taskUrl(id: string): string;
};

export async function readAiAgentTaskConfiguration(
  { requests, suites, taskUrl }: AiAgentBatchReads,
  actor: AuthenticatedIdentity,
  query: Pick<Query, "project" | "version" | "task">,
  batch?: AiAgentBatch,
): Promise<AiAgentQuerySection> {
  const projectIds = projectIdsForPermission(actor, "case_suite.read");
  if (projectIds?.length === 0) return { text: "任务默认配置需要“查看用例任务”权限。" };
  if (!query.task && !batch) return { text: "请提供要查看默认配置的任务名，可同时指定版本号。" };
  const candidates = batch
    ? [
        {
          id: batch.suiteId,
          projectId: batch.projectId,
          name: batch.name,
          projectName: batch.projectName,
          versionName: batch.versionName,
        },
      ]
    : await requests.tasks({
        projectIds,
        project: query.project,
        version: query.version,
        query: query.task,
        exact: true,
        limit: AI_AGENT_TARGET_CHOICE_LIMIT + 1,
      });
  const target = candidates[0];
  if (!target || !hasPermission(actor, "case_suite.read", target.projectId))
    return { text: "没有找到可查看的任务配置，请核对任务名和版本号。" };
  if (candidates.length > 1) {
    const shown = candidates.slice(0, AI_AGENT_TARGET_CHOICE_LIMIT);
    return {
      text: [
        "有多个同名任务，请补充项目名或版本号。",
        ...shown.map((item) =>
          [item.projectName, item.versionName, aiAgentShortText(item.name)]
            .filter(Boolean)
            .join(" / "),
        ),
      ].join("\n"),
      access: shown.flatMap((item) => aiAgentQueryAccess(item.projectId, "case_suite.read")),
    };
  }
  const task = await suites.getSummary(target.id, [target.projectId]);
  if (!task) return { text: "该批次的源任务已移除，仍可查看批次执行配置。" };
  const policy = task.policy;
  return {
    text: [
      `任务 ${aiAgentShortText(task.name)} · ${task.status === "archived" ? "已归档" : task.enabled ? "已启用" : "已停用"} · ${task.caseCount} 个用例`,
      `默认并发 ${policy.concurrency} · ${policy.unlimitedRetries ? "无限重跑" : `最多重跑 ${policy.retryLimit} 次`} · 配置动态并发规则 ${policy.retryConcurrencyRules.length} 条`,
      `默认环境 IP ${addresses(policy.adapter.environmentAddresses)}`,
      taskUrl(task.id),
    ].join("\n"),
    access: aiAgentQueryAccess(task.projectId, "case_suite.read"),
  };
}

export async function readAiAgentBatchIdentity(
  { batches, batchUrl, initiatorName }: AiAgentBatchReads,
  actor: AuthenticatedIdentity,
  selection: AiAgentBatch,
  timeZone: string,
): Promise<AiAgentQuerySection | null> {
  const batch = await batches.getMetadata(selection.id, [selection.projectId]);
  if (!batch) return null;
  const initiator = await initiatorName(actor, batch);
  return {
    text: [
      `#${batch.sequenceNumber} ${aiAgentShortText(
        [selection.projectName, selection.versionName, batch.suiteName].filter(Boolean).join(" / "),
      )} · ${metadataStatus(batch)}`,
      `实际环境 IP ${addresses(batch.environmentAddresses)} · 拉起人 ${aiAgentShortText(initiator ?? batch.publicExecution?.initiator.username ?? "未记录")}`,
      `开始 ${selection.startedAt ? formatAiAgentReportTime(new Date(selection.startedAt), timeZone) : "尚无运行记录"}`,
      batchUrl(batch.id),
    ].join("\n"),
    access: aiAgentQueryAccess(batch.projectId, "run.read"),
  };
}

export async function readAiAgentBatchConcurrency(
  { batches, concurrencyDiagnostics, batchUrl }: AiAgentBatchReads,
  actor: AuthenticatedIdentity,
  batch: AiAgentBatch,
  timeZone: string,
): Promise<AiAgentQuerySection> {
  const metadata = await batches.getMetadata(batch.id, [batch.projectId]);
  if (!metadata) return { text: "该批次当前不可查看。" };
  const initial = `#${metadata.sequenceNumber} 本次基础并发 ${metadata.policy?.concurrency ?? "未记录"}`;
  if (!hasPermission(actor, "runner.read", batch.projectId))
    return {
      text: `${initial}。查看实际调度上限、节点和限制原因需要该项目的“查看执行节点”权限。`,
      access: aiAgentQueryAccess(batch.projectId, "run.read"),
    };
  const diagnostics = await concurrencyDiagnostics.read(batch.id, [batch.projectId]);
  return {
    text: [
      `${initial} · ${isTerminalBatchStatus(metadata.status) ? "批次已结束" : `第 ${metadata.currentRound} 轮 · 当前生效上限 ${diagnostics.targetConcurrency ?? "未记录"}`}`,
      `运行中 ${diagnostics.runningRuns} · 待领取 ${diagnostics.assignedRuns} · 可调度 ${diagnostics.readyRuns} · 等待释放 ${diagnostics.heldRuns}`,
      `项目在途 ${diagnostics.projectActiveRuns}/${diagnostics.projectMaximumConcurrency} · 已选节点可增槽位 ${diagnostics.availableNodeSlots}`,
      ...diagnostics.reasons
        .slice(0, 6)
        .map(({ message }) => aiAgentShortText(message.replace(/，详见下表。$/u, "。"))),
      ...(diagnostics.omittedNodes ? [`诊断采样未包含 ${diagnostics.omittedNodes} 台节点。`] : []),
      `诊断采样 ${formatAiAgentReportTime(new Date(diagnostics.sampledAt), timeZone)}`,
      batchUrl(batch.id),
    ].join("\n"),
    access: aiAgentQueryAccess(batch.projectId, "run.read", "runner.read"),
  };
}

export async function readAiAgentBatchExceptions(
  { batches, batchUrl }: AiAgentBatchReads,
  actor: AuthenticatedIdentity,
  batch: AiAgentBatch,
  filters: Exceptions,
): Promise<AiAgentQuerySection> {
  const canReadNodes = hasPermission(actor, "runner.read", batch.projectId);
  const page = await readExecutionExceptions(batches, {
    batchId: batch.id,
    projectIds: [batch.projectId],
    limit: 10,
    ...(filters.round === null ? {} : { round: filters.round }),
    timeoutsOnly: filters.timeoutsOnly,
    groupByRunner: canReadNodes,
  });
  const breakdown = page.runnerBreakdown;
  return {
    text: [
      `#${batch.sequenceNumber}${filters.round === null ? "" : ` 第 ${filters.round} 轮`} · ${filters.timeoutsOnly ? "超时记录" : "异常记录"}`,
      ...(page.consistent
        ? []
        : [
            `记录状态 ${batchStatus(page.status)}，按现有执行结果判定为${batchStatus(page.expectedStatus)}。`,
          ]),
      ...(!filters.timeoutsOnly && filters.round === null
        ? [`批次异常结算用例 ${page.abnormalRuns} 个`]
        : []),
      ...(breakdown?.total
        ? [
            `匹配 ${breakdown.total} 条 · 节点分布 ${breakdown.groups.map(({ name, count }) => `${aiAgentShortText(name ?? "未记录节点", 60)} ${count}`).join("、")}`,
          ]
        : []),
      ...(page.items.length
        ? page.items.map(
            (item) =>
              `第 ${item.round} 轮 · ${aiAgentShortText(item.caseName ?? "环境恢复", 100)} · ${item.resultCode} · ${aiAgentShortText(item.summary, 170)}`,
          )
        : ["当前范围暂无记录。"]),
      ...(page.nextCursor ? ["更多记录见批次详情的异常原因。"] : []),
      batchUrl(batch.id),
    ].join("\n"),
    access: aiAgentQueryAccess(
      batch.projectId,
      "run.read",
      ...(breakdown?.total ? ["runner.read" as const] : []),
    ),
  };
}

function addresses(values: RunBatchMetadata["environmentAddresses"]) {
  if (!values?.length) return "未记录";
  return values.slice(0, 5).join("、") + (values.length > 5 ? ` 等 ${values.length} 个` : "");
}

const batchStatuses = {
  queued: "排队中",
  scheduled: "等待开始",
  dispatching: "调度中",
  running: "执行中",
  succeeded: "已完成",
  failed: "执行异常",
  cancelled: "已终止",
};
function batchStatus(status: keyof typeof batchStatuses) {
  return batchStatuses[status];
}

function metadataStatus(batch: RunBatchMetadata) {
  if (isTerminalBatchStatus(batch.status)) return batchStatus(batch.status);
  if (batch.terminationRequestedAt) return "终止中";
  if (batch.pauseRequestedAt) return "已请求暂停";
  return batchStatus(batch.status);
}
