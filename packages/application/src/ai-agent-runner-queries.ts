import {
  hasPermissionInAnyScope,
  projectIdsForPermission,
  runnerOfflineBefore,
  type AuthenticatedIdentity,
  type Runner,
  type RunnerState,
} from "@autoforge/domain";
import type { AiAgentRepository } from "./ai-agent-ports";
import {
  aiAgentQueryAccess,
  aiAgentShortText,
  type AiAgentQuerySection,
} from "./ai-agent-query-result";
import { formatAiAgentReportTime } from "./ai-agent-report-time";
import type { RunnerRepository } from "./ports";
import type { RunnerCaseProcessService } from "./runner-case-processes";

export type AiAgentRunnerReads = {
  requests: Pick<AiAgentRepository, "runnerTargets">;
  runners: Pick<RunnerRepository, "get">;
  runnerProcesses: Pick<RunnerCaseProcessService, "readScoped">;
  metricsMaximumAgeSeconds(): number;
  workspaceUrl(path: string): string;
};
const states: Record<RunnerState, string> = {
  online: "在线",
  offline: "离线",
  draining: "排空中",
  disabled: "已禁用",
};
const runnerChoiceLimit = 5;

export async function inspectAiAgentRunner(
  dependencies: AiAgentRunnerReads,
  actor: AuthenticatedIdentity,
  reference: string | null,
  kind: "resources" | "processes",
  now: Date,
  timeZone: string,
): Promise<AiAgentQuerySection> {
  if (!hasPermissionInAnyScope(actor, "runner.read"))
    return { text: "执行机资源与进程需要“查看执行节点”权限。" };
  if (!reference) return { text: "请提供要查看资源的执行节点名称。" };
  const candidates = await dependencies.requests.runnerTargets(reference, runnerChoiceLimit + 1);
  const exact = candidates.filter(
    ({ id, name }) =>
      id === reference || name.toLocaleLowerCase("en-US") === reference.toLocaleLowerCase("en-US"),
  );
  const choices = exact.length ? exact : candidates;
  if (!choices.length) return { text: "没有找到匹配的执行节点。", requiresRunnerRead: true };
  if (choices.length > 1)
    return {
      text: `有多个匹配执行节点，请指定完整名称。\n${choices
        .slice(0, runnerChoiceLimit)
        .map(({ name }) => aiAgentShortText(name))
        .join("\n")}`,
      requiresRunnerRead: true,
    };
  const node = await dependencies.runners.get(choices[0]!.id, runnerOfflineBefore(now));
  if (!node || node.purgedAt || node.deregisteredAt)
    return { text: "该执行节点当前不可查看。", requiresRunnerRead: true };
  const metrics = node.resourceSnapshot;
  const resources = metrics
    ? [
        `CPU ${percent(metrics.cpuUtilizationPercent)}% · 内存占用 ${percent(metrics.memoryUtilizationPercent)}% · 1 分钟负载 ${metrics.loadAverage1m}（${metrics.logicalCpuCount} 逻辑核）`,
        ...(metrics.memoryAvailableBytes !== undefined && metrics.memoryTotalBytes !== undefined
          ? [`内存可用 ${size(metrics.memoryAvailableBytes)} / ${size(metrics.memoryTotalBytes)}`]
          : []),
        ...(metrics.disk
          ? [`磁盘可用 ${size(metrics.disk.availableBytes)} / ${size(metrics.disk.totalBytes)}`]
          : ["磁盘余量暂无采样。"]),
        `资源采样 ${formatAiAgentReportTime(new Date(metrics.observedAt), timeZone)}${metricsExpired(metrics.observedAt, now, dependencies.metricsMaximumAgeSeconds()) ? "（已过期）" : ""}`,
      ]
    : ["暂无资源采样。"];
  const processes =
    kind === "processes" ? await inspectProcesses(dependencies, actor, node, timeZone) : null;
  return {
    text: [
      `${aiAgentShortText(node.name)} · ${node.credentialRevokedAt ? "凭据已撤销" : states[node.state]}`,
      `心跳占用 ${node.busySlots}/${node.maxConcurrency} 槽 · 最近心跳 ${formatAiAgentReportTime(new Date(node.lastSeenAt), timeZone)}`,
      ...resources,
      ...(processes ? [processes.text] : []),
      dependencies.workspaceUrl("/runners"),
    ].join("\n"),
    ...(processes?.access ? { access: processes.access } : {}),
    requiresRunnerRead: true,
  };
}

async function inspectProcesses(
  { runnerProcesses }: AiAgentRunnerReads,
  actor: AuthenticatedIdentity,
  node: Runner,
  timeZone: string,
): Promise<AiAgentQuerySection> {
  const runnerProjects = projectIdsForPermission(actor, "runner.read");
  const runProjects = projectIdsForPermission(actor, "run.read");
  const projectIds =
    runnerProjects && runProjects
      ? runProjects.filter((id) => runnerProjects.includes(id))
      : (runnerProjects ?? runProjects);
  if (projectIds?.length === 0) return { text: "查看用例进程需要对应项目的执行和节点查看权限。" };
  const snapshot = await runnerProcesses.readScoped(node, projectIds);
  if (snapshot.state !== "ready")
    return {
      text: snapshot.state === "offline" ? "节点当前无法上报用例进程。" : "等待节点上报用例进程。",
    };
  const visible = snapshot.processes.filter(
    (process): process is typeof process & { projectId: string } => process.projectId !== null,
  );
  const shown = visible.slice(0, 10);
  return {
    text: [
      `可见用例进程 · 显示 ${shown.length} 个${snapshot.observedAt ? ` · ${formatAiAgentReportTime(new Date(snapshot.observedAt), timeZone)}` : ""}`,
      ...shown.map(
        (process) =>
          `${aiAgentShortText(process.caseName, 100)} · 第 ${process.round} 轮 · ${
            process.state === "sampled"
              ? `平均 CPU ${percent(process.averageCpuPercent)}%，内存 ${size(process.averageResidentBytes)}（${process.sampleCount} 次采样）`
              : process.state === "waiting"
                ? "等待首次采样"
                : "资源采样不可用"
          }`,
      ),
      ...(shown.length === 10 ? ["每次最多展示 10 个，完整列表见执行节点页。"] : []),
    ].join("\n"),
    access: shown.flatMap(({ projectId }) =>
      aiAgentQueryAccess(projectId, "run.read", "runner.read"),
    ),
  };
}

function metricsExpired(observedAt: string, now: Date, freshnessSeconds: number) {
  const timestamp = Date.parse(observedAt);
  return !Number.isFinite(timestamp) || now.getTime() - timestamp > freshnessSeconds * 1000;
}

function percent(value: number) {
  return value.toFixed(1);
}

function size(bytes: number) {
  const mib = bytes / 1024 ** 2;
  return mib >= 1024 ? `${(mib / 1024).toFixed(2)} GiB` : `${mib.toFixed(1)} MiB`;
}
