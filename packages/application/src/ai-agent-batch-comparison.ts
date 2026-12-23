import {
  AI_AGENT_TARGET_CHOICE_LIMIT,
  batchComparisonManifestSchema,
  type AiAgentAction,
  type AiAgentToolCall,
} from "@autoforge/contracts";
import {
  hasPermission,
  isTerminalBatchStatus,
  projectIdsForPermission,
  type AuthenticatedIdentity,
} from "@autoforge/domain";
import type { AiAgentRepository, AiAgentTransition } from "./ai-agent-ports";
import { aiAgentQueryAccess, aiAgentQueryReply, aiAgentShortText } from "./ai-agent-query-result";
import { formatAiAgentReportTime } from "./ai-agent-report-time";
import type { Clock, RunBatchRepository } from "./ports";
import type { ReadModelSnapshotService } from "./read-model-snapshots";

export type AiAgentComparisonReads = {
  requests: Pick<AiAgentRepository, "batches" | "tasks">;
  batches: Pick<RunBatchRepository, "getMetadata">;
  snapshots: Pick<ReadModelSnapshotService, "read">;
  clock: Clock;
  batchUrl(id: string): string;
  workspaceUrl(path: string): string;
};
type Query = Extract<AiAgentToolCall, { name: "compare_executions" }>["args"];
type ComparisonAction = Extract<AiAgentAction, { action: "compare_batches" }>;
const maximumPreparationMs = 90_000;
const snapshotPollMs = 2_000;

export async function planAiAgentComparison(
  { requests, clock }: AiAgentComparisonReads,
  actor: AuthenticatedIdentity,
  query: Query,
): Promise<AiAgentTransition> {
  const projectIds = projectIdsForPermission(actor, "run.read");
  if (projectIds?.length === 0)
    return aiAgentQueryReply([{ text: "执行批次对比需要“查看执行”权限。" }]);
  if (!query.candidateBatch && !query.task)
    return aiAgentQueryReply([
      {
        text: "请提供要对比的批次编号，或任务名与版本号。省略基准批次时会查同任务上一次已结束的批次。",
      },
    ]);

  const scope = { projectIds, project: query.project, version: query.version, task: query.task };
  const now = clock.now();
  const candidates = await comparisonCandidates(requests, scope, query.candidateBatch, now);
  if (candidates.length > 1) {
    const shown = candidates.slice(0, AI_AGENT_TARGET_CHOICE_LIMIT);
    return aiAgentQueryReply([
      {
        text: [
          "有多个匹配批次，请指定要作为本次的批次编号。",
          ...shown.map(
            (item) =>
              `#${item.sequenceNumber} · ${aiAgentShortText([item.projectName, item.versionName, item.name].filter(Boolean).join(" / "))}`,
          ),
        ].join("\n"),
        access: shown.flatMap((item) => aiAgentQueryAccess(item.projectId, "run.read")),
      },
    ]);
  }
  const candidate = candidates[0];
  if (!candidate) return aiAgentQueryReply([{ text: "没有找到可查看的本次批次。" }]);
  const [baseline] = await requests.batches({
    projectIds: query.baselineBatch ? projectIds : [candidate.projectId],
    project: null,
    version: null,
    task: null,
    reference: query.baselineBatch,
    activeOnly: false,
    limit: 1,
    ...(query.baselineBatch
      ? {}
      : { suiteId: candidate.suiteId, before: candidate, terminalOnly: true }),
  });
  if (!baseline)
    return aiAgentQueryReply([
      {
        text: query.baselineBatch
          ? "没有找到可查看的基准批次。"
          : "同一任务没有可查看的上一条已结束批次，可提供明确的基准批次编号。",
      },
    ]);
  if (baseline.id === candidate.id)
    return aiAgentQueryReply([{ text: "请提供两个不同的批次编号进行对比。" }]);
  return {
    phase: "action",
    action: {
      action: "compare_batches",
      projectId: candidate.projectId,
      targetId: candidate.id,
      baselineProjectId: baseline.projectId,
      baselineId: baseline.id,
      requestedAt: now.toISOString(),
    },
  };
}

async function comparisonCandidates(
  requests: AiAgentComparisonReads["requests"],
  scope: Pick<
    Parameters<AiAgentRepository["batches"]>[0],
    "projectIds" | "project" | "version" | "task"
  >,
  reference: string | null,
  now: Date,
) {
  const input = { ...scope, reference, limit: AI_AGENT_TARGET_CHOICE_LIMIT + 1 };
  if (reference) return requests.batches({ ...input, task: null, activeOnly: false, limit: 1 });
  const active = await requests.batches({
    ...input,
    activeOnly: true,
    inFlightAt: now.toISOString(),
  });
  if (active.length) return active;
  const suites = await requests.tasks({ ...scope, query: scope.task, exact: true, limit: 2 });
  const suite = suites.length === 1 ? suites[0] : undefined;
  const history = await requests.batches({
    ...input,
    activeOnly: false,
    terminalOnly: true,
    ...(suite ? { suiteId: suite.id, limit: 1 } : {}),
  });
  // Archived tasks may no longer be discoverable in the active configuration list.
  return history.length && history.every((batch) => batch.suiteId === history[0]!.suiteId)
    ? history.slice(0, 1)
    : history;
}

export async function readAiAgentComparison(
  { batches, snapshots, clock, batchUrl, workspaceUrl }: AiAgentComparisonReads,
  actor: AuthenticatedIdentity,
  action: ComparisonAction,
  timeZone: string,
): Promise<AiAgentTransition> {
  if (
    !hasPermission(actor, "run.read", action.projectId) ||
    !hasPermission(actor, "run.read", action.baselineProjectId)
  )
    return aiAgentQueryReply([{ text: "批次对比需要同时拥有两个批次的查看权限。" }]);
  const [left, right] = await Promise.all([
    batches.getMetadata(action.baselineId, [action.baselineProjectId]),
    batches.getMetadata(action.targetId, [action.projectId]),
  ]);
  if (!left || !right) return aiAgentQueryReply([{ text: "对比批次当前不可查看。" }]);
  const sameVersion =
    left.projectId === right.projectId &&
    left.policy?.projectVersionId &&
    left.policy.projectVersionId === right.policy?.projectVersionId
      ? left.policy.projectVersionId
      : undefined;
  const snapshot = await snapshots.read({
    kind: "batch_comparison",
    snapshotVersion: 3,
    projectId: left.projectId,
    ...(left.projectId === right.projectId ? {} : { rightProjectId: right.projectId }),
    ...(sameVersion ? { projectVersionId: sameVersion } : {}),
    leftBatchId: left.id,
    rightBatchId: right.id,
  });
  const access = [left.projectId, right.projectId].flatMap((projectId) =>
    aiAgentQueryAccess(projectId, "run.read"),
  );
  if (!snapshot.generation || !snapshot.synchronized) {
    if (snapshot.state === "failed")
      return aiAgentQueryReply([
        { text: "批次对比暂时生成失败。两个批次的详情仍可查看。", access },
      ]);
    if (clock.now().getTime() - Date.parse(action.requestedAt) < maximumPreparationMs)
      return {
        phase: "action",
        availableAt: new Date(clock.now().getTime() + snapshotPollMs).toISOString(),
      };
    return aiAgentQueryReply([{ text: "后台仍在生成批次对比，可稍后再次查询。", access }]);
  }
  const result = batchComparisonManifestSchema.parse(snapshot.payload);
  const regressions = result.regressions;
  const detailLink = sameVersion
    ? workspaceUrl(
        `/insights?${new URLSearchParams({
          projectId: left.projectId,
          projectVersionId: sameVersion,
          leftBatchId: left.id,
          rightBatchId: right.id,
        })}`,
      )
    : null;
  return aiAgentQueryReply([
    {
      text: [
        `基准 #${left.sequenceNumber} → 本次 #${right.sequenceNumber}`,
        `共同用例 ${result.commonCaseCount} · 仅基准 ${result.onlyLeftCaseCount} · 仅本次 ${result.onlyRightCaseCount}`,
        `结果变化 ${result.changes.outcome} · 用例版本变化 ${result.changes.version} · 耗时变长 ${result.changes.slower} · 变短 ${result.changes.faster}`,
        ...(!isTerminalBatchStatus(left.status) || !isTerminalBatchStatus(right.status)
          ? ["有批次仍在执行，以下为当前已记录结果。"]
          : []),
        ...(regressions
          ? [
              `由通过变为失败 ${regressions.failed} 个、超时 ${regressions.timedOut} 个。`,
              ...regressions.examples.map(
                ({ name, outcome }) =>
                  `${aiAgentShortText(name)} · ${outcome === "failed" ? "失败" : "超时"}`,
              ),
              ...(regressions.failed + regressions.timedOut > regressions.examples.length
                ? ["更多变化见批次对比明细。"]
                : []),
            ]
          : []),
        ...(snapshot.generatedAt
          ? [`快照 ${formatAiAgentReportTime(new Date(snapshot.generatedAt), timeZone)}`]
          : []),
        ...(detailLink ? [detailLink] : [batchUrl(left.id), batchUrl(right.id)]),
      ].join("\n"),
      access,
    },
  ]);
}
