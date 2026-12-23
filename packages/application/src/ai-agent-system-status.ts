import type { AiAgentToolCall } from "@autoforge/contracts";
import {
  hasPermission,
  projectIdsForPermission,
  type AuthenticatedIdentity,
} from "@autoforge/domain";
import { AI_READ_PERMISSIONS, type AiAnalysisService } from "./ai-analysis";
import type { AiAgentRepository } from "./ai-agent-ports";
import {
  aiAgentQueryAccess,
  aiAgentShortText,
  type AiAgentQuerySection,
} from "./ai-agent-query-result";
import { formatAiAgentReportTime } from "./ai-agent-report-time";
import type { Clock, JobQueuePort } from "./ports";

export type AiAgentSystemReads = {
  requests: Pick<AiAgentRepository, "batches">;
  jobQueue: Pick<JobQueuePort, "depth">;
  aiAnalysis: Pick<AiAnalysisService, "authorizedRuntimeSnapshot" | "view">;
  clock: Clock;
  batchUrl(id: string): string;
  workspaceUrl(path: string): string;
};
type Query = Extract<AiAgentToolCall, { name: "read_system_status" }>["args"];
const statusLabels = {
  queued: "等待处理",
  preparing: "准备证据",
  analyzing: "分析中",
  summarizing: "汇总中",
  completed: "已完成",
  partial: "部分完成",
  failed: "失败",
  cancelled: "已取消",
};
const phaseLabels = {
  plan: "收集初分材料",
  classify: "堆栈初分",
  seal: "确认分组",
  refine: "组内复核",
  rank: "分类排序",
  publish: "发布结论",
  individual: "逐例分析",
};

export async function readAiAgentSystemStatus(
  dependencies: AiAgentSystemReads,
  actor: AuthenticatedIdentity,
  query: Query,
  timeZone: string,
): Promise<AiAgentQuerySection[]> {
  if (!hasPermission(actor, "settings.read"))
    return [{ text: "队列和初析运行概况需要“查看平台设置”权限。" }];
  const [queue, analysis] = await Promise.all([
    query.queue ? readQueue(dependencies, timeZone) : null,
    query.aiAnalysis ? readAnalysis(dependencies, actor, query.batch, timeZone) : null,
  ]);
  return [queue, analysis].filter((section): section is AiAgentQuerySection => section !== null);
}

async function readQueue(
  { jobQueue, clock, workspaceUrl }: AiAgentSystemReads,
  timeZone: string,
): Promise<AiAgentQuerySection> {
  const { available, leased, deadLetter } = await jobQueue.depth();
  return {
    text: `平台工作队列 · 待处理 ${available} · 在途 ${leased} · 死信 ${deadLetter}\n采样 ${formatAiAgentReportTime(clock.now(), timeZone)}\n${workspaceUrl("/system-info")}`,
    requiresSettingsRead: true,
  };
}

async function readAnalysis(
  { aiAnalysis, requests, batchUrl, workspaceUrl }: AiAgentSystemReads,
  actor: AuthenticatedIdentity,
  reference: string | null,
  timeZone: string,
): Promise<AiAgentQuerySection> {
  if (reference) {
    const [batch] = await requests.batches({
      projectIds: projectIdsForPermission(actor, "run.read"),
      project: null,
      version: null,
      task: null,
      reference,
      activeOnly: false,
      limit: 1,
    });
    if (
      !batch ||
      !AI_READ_PERMISSIONS.every((permission) => hasPermission(actor, permission, batch.projectId))
    )
      return { text: "没有找到可查看的批次初析，请核对批次编号与项目权限。" };
    const view = await aiAnalysis.view(actor, { batchId: batch.id, limit: 1 });
    if (!view)
      return {
        text: "该批次暂无初析记录。",
        requiresSettingsRead: true,
        access: aiAgentQueryAccess(batch.projectId, ...AI_READ_PERMISSIONS),
      };
    return {
      text: `#${batch.sequenceNumber} ${aiAgentShortText(batch.name)} · ${statusLabels[view.job.status]}\n已完成 ${view.job.completed}/${view.job.total} · 失败 ${view.job.failed} · 更新于 ${formatAiAgentReportTime(new Date(view.job.updatedAt), timeZone)}\n${batchUrl(batch.id)}`,
      requiresSettingsRead: true,
      access: aiAgentQueryAccess(batch.projectId, ...AI_READ_PERMISSIONS),
    };
  }
  const snapshot = await aiAnalysis.authorizedRuntimeSnapshot(actor);
  const shown = snapshot.jobs.slice(0, 5);
  return {
    text: [
      `AI 初步分析${snapshot.enabled ? "" : " · 未启用"} · 模型请求占用 ${snapshot.activeRequests}/${snapshot.concurrencyLimit}`,
      `采样 ${formatAiAgentReportTime(new Date(snapshot.sampledAt), timeZone)}`,
      ...(snapshot.coolingUntil
        ? [`模型退避至 ${formatAiAgentReportTime(new Date(snapshot.coolingUntil), timeZone)}`]
        : []),
      ...shown.map((job) =>
        [
          `${job.sequenceNumber === null ? "" : `#${job.sequenceNumber} `}${aiAgentShortText(job.taskName, 100)} · ${job.phase ? phaseLabels[job.phase] : statusLabels[job.status]}`,
          `已完成 ${job.completed}/${job.total} · 失败 ${job.failed}`,
          `请求 堆栈 ${job.requests.stack} / 分组 ${job.requests.group} / 单例 ${job.requests.individual}`,
        ].join(" · "),
      ),
      ...(shown.length === 0 ? ["当前暂无可见的初析任务。"] : []),
      ...(shown.length === 5 ? ["此处最多展示 5 个任务。"] : []),
      workspaceUrl("/system-info"),
    ].join("\n"),
    requiresSettingsRead: true,
    access: shown.flatMap(({ projectId }) => aiAgentQueryAccess(projectId, ...AI_READ_PERMISSIONS)),
  };
}
