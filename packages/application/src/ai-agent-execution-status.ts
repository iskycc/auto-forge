import { AI_AGENT_TARGET_CHOICE_LIMIT, type AiAgentToolCall } from "@autoforge/contracts";
import {
  hasPermissionInAnyScope,
  isTerminalBatchStatus,
  projectIdsForPermission,
  runnerOfflineBefore,
  type AuthenticatedIdentity,
  type RunBatchStatus,
  type RunnerState,
} from "@autoforge/domain";
import type {
  AiAgentBatch,
  AiAgentExecutionProgress,
  AiAgentExecutionTiming,
  AiAgentRepository,
} from "./ai-agent-ports";
import type { Clock } from "./ports";
import {
  readAiAgentBatchConcurrency,
  readAiAgentBatchExceptions,
  readAiAgentBatchIdentity,
  readAiAgentTaskConfiguration,
  type AiAgentBatchReads,
} from "./ai-agent-batch-details";
import {
  aiAgentQueryAccess,
  aiAgentQueryReply,
  aiAgentShortText,
  type AiAgentQuerySection,
} from "./ai-agent-query-result";
import { inspectAiAgentRunner, type AiAgentRunnerReads } from "./ai-agent-runner-queries";

type Query = Extract<AiAgentToolCall, { name: "inspect_execution_status" }>["args"];
type Dependencies = AiAgentBatchReads &
  AiAgentRunnerReads & {
    requests: Pick<
      AiAgentRepository,
      "batches" | "executionProgress" | "executionTimingHistory" | "runnerCapacity"
    >;
    clock: Clock;
  };
type BatchScope = Pick<
  Parameters<AiAgentRepository["batches"]>[0],
  "projectIds" | "project" | "version" | "task"
>;
type BatchState = Pick<
  AiAgentExecutionProgress,
  "status" | "terminationRequestedAt" | "pauseRequestedAt"
>;

const displayLimit = 10;
const batchLabels: Record<RunBatchStatus, string> = {
  queued: "排队中",
  dispatching: "调度中",
  scheduled: "等待开始或领取",
  running: "执行中",
  succeeded: "已完成",
  failed: "执行异常",
  cancelled: "已终止",
};
const runnerLabels: Record<RunnerState, string> = {
  online: "在线",
  offline: "离线",
  draining: "排空中",
  disabled: "不可接单",
};

export async function inspectAiAgentExecutionStatus(
  dependencies: Dependencies,
  actor: AuthenticatedIdentity,
  query: Query,
  timeZone: string,
) {
  const { requests, clock } = dependencies;
  const now = clock.now();
  const projectIds = projectIdsForPermission(actor, "run.read");
  const canReadRunners = hasPermissionInAnyScope(actor, "runner.read");
  const scope = {
    projectIds,
    project: query.project,
    version: query.version,
    task: query.task,
  };
  const inspection = query.inspection;
  const needsBatch =
    query.detail ||
    inspection?.batchInfo ||
    inspection?.concurrency ||
    inspection?.exceptions ||
    (inspection?.configuration && query.batch);
  const [batch, task, activeBatches, runnerSlots, runnerDetails] = await Promise.all([
    needsBatch ? inspectBatches(dependencies, actor, scope, query, now, timeZone) : [],
    inspection?.configuration && !query.batch
      ? readAiAgentTaskConfiguration(dependencies, actor, query)
      : null,
    query.activeBatches
      ? listAiAgentActiveBatches(dependencies, { ...query.activeBatches, projectIds }, now)
      : null,
    query.runnerSlots ? readRunnerSlots(requests, canReadRunners, query.runner, now) : null,
    inspection?.node
      ? inspectAiAgentRunner(dependencies, actor, query.runner, inspection.node, now, timeZone)
      : null,
  ]);
  const sections = [...batch, task, activeBatches, runnerSlots, runnerDetails].filter(
    (section): section is AiAgentQuerySection => section !== null,
  );
  return aiAgentQueryReply(
    sections.length
      ? sections
      : [{ text: "请说明要查询任务配置、批次进度、调度异常还是执行节点。" }],
  );
}

export async function listAiAgentActiveBatches(
  { requests, batchUrl }: Pick<Dependencies, "requests" | "batchUrl">,
  scope: BatchScope,
  now: Date,
): Promise<AiAgentQuerySection> {
  if (scope.projectIds?.length === 0) return { text: "在途任务需要“查看执行”权限。" };
  const matches = await requests.batches({
    ...scope,
    reference: null,
    activeOnly: true,
    inFlightAt: now.toISOString(),
    limit: displayLimit + 1,
    tasksOnly: true,
  });
  if (!matches.length) return { text: "当前范围内没有可查看的在途任务。" };
  const shown = matches.slice(0, displayLimit);
  return {
    text: [
      "在途任务（本人可查看）",
      ...shown.map((batch) => `${batchLabel(batch)}\n${batchUrl(batch.id)}`),
      ...(matches.length > displayLimit
        ? ["还有其他在途批次，可按项目、版本或任务名缩小范围。"]
        : []),
    ].join("\n"),
    access: shown.flatMap((batch) => aiAgentQueryAccess(batch.projectId, "run.read")),
  };
}

async function inspectBatches(
  dependencies: Dependencies,
  actor: AuthenticatedIdentity,
  scope: BatchScope,
  query: Query,
  now: Date,
  timeZone: string,
): Promise<AiAgentQuerySection[]> {
  if (scope.projectIds?.length === 0) return [{ text: "批次进度需要“查看执行”权限。" }];
  const references = Array.isArray(query.batch) ? [...new Set(query.batch)] : [query.batch];
  const sections: AiAgentQuerySection[] = [];
  for (const batch of references) {
    sections.push(
      ...(await inspectBatch(dependencies, actor, scope, { ...query, batch }, now, timeZone)),
    );
  }
  return sections;
}

async function inspectBatch(
  dependencies: Dependencies,
  actor: AuthenticatedIdentity,
  scope: BatchScope,
  query: Query & { batch: string | null },
  now: Date,
  timeZone: string,
): Promise<AiAgentQuerySection[]> {
  const { requests, batchUrl } = dependencies;
  const { batch: reference, detail, inspection } = query;
  if (!scope.task && !reference)
    return [{ text: "请提供要查看的任务名和版本号，或批次编号（例如 #123）。" }];

  const selection = {
    ...scope,
    reference,
    task: reference ? null : scope.task,
    limit: AI_AGENT_TARGET_CHOICE_LIMIT + 1,
  };
  const active = reference
    ? []
    : await requests.batches({ ...selection, activeOnly: true, inFlightAt: now.toISOString() });
  const wantsCurrent = Boolean(inspection?.batchInfo && !reference && !active.length);
  const matchingTasks = wantsCurrent
    ? await requests.tasks({ ...scope, query: scope.task, exact: true, limit: 2 })
    : [];
  const currentTask = matchingTasks.length === 1 ? matchingTasks[0] : undefined;
  const matches = active.length
    ? active
    : await requests.batches({
        ...selection,
        activeOnly: false,
        ...(wantsCurrent ? { terminalOnly: true } : {}),
        ...(currentTask ? { suiteId: currentTask.id, limit: 1 } : {}),
      });
  const batch = matches[0];
  if (!batch)
    return [
      {
        text: reference
          ? `批次 ${reference} 没有可查看的执行记录，请核对编号或项目、版本范围。`
          : wantsCurrent
            ? "当前没有可查看的在途批次，也没有找到已结束的批次。"
            : "没有找到可查看的批次，请核对项目、版本、任务名或批次编号。",
      },
    ];
  if (matches.length > 1) {
    const shown = matches.slice(0, AI_AGENT_TARGET_CHOICE_LIMIT);
    const summaries = inspection?.batchInfo
      ? await Promise.all(
          shown.map((item) => readAiAgentBatchIdentity(dependencies, actor, item, timeZone)),
        )
      : [];
    return [
      {
        text: [
          `${wantsCurrent ? "当前暂无在途批次。\n" : ""}有多个可查看的匹配批次。请补充项目、版本或明确批次编号。`,
          ...shown.map((item, index) => summaries[index]?.text ?? batchLabel(item)),
          ...(matches.length > shown.length ? ["还有其他匹配批次。"] : []),
        ].join("\n"),
        access: shown.flatMap((item) => aiAgentQueryAccess(item.projectId, "run.read")),
      },
    ];
  }
  const sections = await Promise.all([
    detail ? describeProgress(requests, batchUrl, batch, detail, now) : null,
    inspection?.batchInfo ? readAiAgentBatchIdentity(dependencies, actor, batch, timeZone) : null,
    inspection?.concurrency
      ? readAiAgentBatchConcurrency(dependencies, actor, batch, timeZone)
      : null,
    inspection?.exceptions
      ? readAiAgentBatchExceptions(dependencies, actor, batch, inspection.exceptions)
      : null,
    inspection?.configuration && reference
      ? readAiAgentTaskConfiguration(dependencies, actor, query, batch)
      : null,
  ]);
  return [
    ...(wantsCurrent ? [{ text: "当前暂无在途批次，以下为最近匹配的已结束批次。" }] : []),
    ...sections.filter((section): section is AiAgentQuerySection => section !== null),
  ];
}

async function describeProgress(
  requests: Dependencies["requests"],
  batchUrl: Dependencies["batchUrl"],
  batch: AiAgentBatch,
  detail: NonNullable<Query["detail"]>,
  now: Date,
): Promise<AiAgentQuerySection> {
  const progress = await requests.executionProgress(batch.id, batch.projectId);
  if (!progress) return { text: "该批次当前不可查看，请核对批次编号后重试。" };
  const remaining = progress.queued + progress.assigned + progress.running;
  const settled = Math.max(0, progress.total - remaining);
  const passRate = progress.total ? Math.floor((progress.passed * 100) / progress.total) : 0;
  const elapsed = executionElapsed(progress, now);
  const isTerminal = isTerminalBatchStatus(progress.status);
  const status = batchStatusLabel(progress, progress.assigned + progress.running);
  const durationLabel = isTerminal ? "执行总历时" : "已执行时长";
  const timing =
    elapsed !== null
      ? `${durationLabel} ${formatDuration(elapsed)}（从首次运行起，包含等待）`
      : !isTerminal && !progress.startedAt && progress.status !== "running"
        ? "尚未记录首次运行。"
        : "缺少完整的运行时间记录，暂无法计算历时。";
  const estimate =
    detail === "estimate"
      ? await estimateBatch(requests, batch, progress, elapsed, settled, remaining, now)
      : null;
  return {
    text: [
      `${batchName(batch)} · ${status}`,
      `第 ${progress.currentRound} 轮，已结算 ${settled}/${progress.total}，通过 ${progress.passed}（${passRate}%），运行中 ${progress.running}，待领取 ${progress.assigned}，待调度 ${progress.queued}。`,
      timing,
      ...(estimate ? [estimate] : []),
      batchUrl(batch.id),
    ].join("\n"),
    access: aiAgentQueryAccess(batch.projectId, "run.read"),
  };
}

function executionElapsed(progress: AiAgentExecutionProgress, now: Date) {
  if (!progress.startedAt) return null;
  const end = isTerminalBatchStatus(progress.status)
    ? Date.parse(progress.endedAt ?? "")
    : now.getTime();
  const elapsed = end - Date.parse(progress.startedAt);
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
}

async function estimateBatch(
  requests: Dependencies["requests"],
  batch: AiAgentBatch,
  progress: AiAgentExecutionProgress,
  elapsed: number | null,
  settled: number,
  remaining: number,
  now: Date,
) {
  if (isTerminalBatchStatus(progress.status)) return "批次已结束，剩余时间为 0。";
  if (progress.terminationRequestedAt) return "批次正在终止，暂不估算完工时间。";
  if (progress.pauseRequestedAt) return "批次已请求暂停，恢复调度后可重新查询剩余时间。";
  if (!remaining) return "用例已结算，等待批次收尾。";
  if (progress.unlimitedRetries) return "该批次启用了无限重跑，暂无法估算完工时间。";
  if (elapsed === null) return "首次运行时间尚不可用，暂无法估算剩余时间。";
  const timings = await requests.executionTimingHistory(batch.id, batch.projectId);
  const durations = comparableDurations(timings, now);
  if (durations.length < 2)
    return `同任务、同配置的有效历史样本只有 ${durations.length} 个，暂无法估算剩余时间。`;

  const middle = Math.floor(durations.length / 2);
  const median = (durations[middle]! + durations[Math.floor((durations.length - 1) / 2)]!) / 2;
  const historicalRate = median / progress.total;
  const resumedAfterStart =
    progress.resumedAt !== null &&
    progress.startedAt !== null &&
    progress.resumedAt > progress.startedAt;
  // Short bursts and elapsed time that includes a manual pause distort observed throughput.
  const useCurrentPace =
    !resumedAfterStart && settled >= Math.max(5, Math.ceil(progress.total / 10));
  const rate = useCurrentPace ? Math.max(historicalRate, elapsed / settled) : historicalRate;
  return `预计还需约 ${formatDuration(rate * remaining, true)}。参考 ${durations.length} 个同配置的已完成批次，历史总历时中位数 ${formatDuration(median)}${useCurrentPace ? "，并按当前结算速度校正" : ""}。`;
}

function comparableDurations(timings: AiAgentExecutionTiming[], now: Date) {
  return timings
    .map(({ startedAt, endedAt }) => {
      const end = Date.parse(endedAt);
      return end <= now.getTime() ? end - Date.parse(startedAt) : NaN;
    })
    .filter((duration) => Number.isFinite(duration) && duration > 0)
    .sort((left, right) => left - right);
}

function formatDuration(ms: number, approximate = false) {
  const minutes = approximate ? Math.ceil(ms / 60_000) : Math.floor(ms / 60_000);
  if (!minutes) return `${Math.floor(ms / 1000)} 秒`;
  const hours = Math.floor(minutes / 60);
  return [hours ? `${hours} 小时` : "", minutes % 60 ? `${minutes % 60} 分钟` : ""]
    .filter(Boolean)
    .join(" ");
}

function batchName(batch: AiAgentBatch) {
  return `${aiAgentShortText([batch.projectName, batch.versionName, batch.name].filter(Boolean).join(" / "), 160)} · #${batch.sequenceNumber}`;
}

function batchLabel(batch: AiAgentBatch) {
  return `${batchName(batch)} · ${batchStatusLabel(batch)}`;
}

function batchStatusLabel(batch: BatchState, inFlight?: number) {
  if (isTerminalBatchStatus(batch.status)) return batchLabels[batch.status];
  if (batch.terminationRequestedAt) return "终止中";
  if (batch.pauseRequestedAt)
    return inFlight === undefined ? "已请求暂停" : inFlight > 0 ? "暂停中" : "已暂停";
  return batchLabels[batch.status];
}

async function readRunnerSlots(
  requests: Dependencies["requests"],
  canRead: boolean,
  runner: string | null,
  now: Date,
): Promise<AiAgentQuerySection> {
  if (!canRead) return { text: "执行机槽位需要“查看执行节点”权限。" };
  const capacity = await requests.runnerCapacity({
    runner,
    offlineBefore: runnerOfflineBefore(now),
    limit: displayLimit,
  });
  if (!capacity.matchedNodes) {
    return {
      text: runner ? "没有找到匹配的执行节点，请核对节点名称。" : "当前没有已注册的执行节点。",
      requiresRunnerRead: true,
    };
  }
  return {
    text: [
      `执行机并发槽位 · 在线可参与调度 ${capacity.onlineNodes}/${capacity.matchedNodes} 台`,
      `可用 ${capacity.freeSlots}/${capacity.totalSlots} 槽，已占用 ${capacity.totalSlots - capacity.freeSlots} 槽。`,
      ...capacity.runners.map(({ name, state, freeSlots, totalSlots }) =>
        state === "online"
          ? `${name} · 剩余 ${freeSlots}/${totalSlots} 槽`
          : `${name} · ${runnerLabels[state]}`,
      ),
      ...(capacity.matchedNodes > capacity.runners.length
        ? ["可按执行节点名称查看其他节点。"]
        : []),
      "已计入平台预留和心跳占用。实际派发还受节点兼容性、资源阈值、任务并发和项目限额约束。",
    ].join("\n"),
    requiresRunnerRead: true,
  };
}
