import {
  AI_AGENT_TARGET_CHOICE_LIMIT,
  createWorkbenchRunBatchInputSchema,
  type AiAgentAction,
  type AiAgentCaseRequest,
  type AiAgentResult,
  type AiAgentToolCall,
} from "@autoforge/contracts";
import {
  AuthorizationDeniedError,
  DomainError,
  hasPermission,
  isTerminalBatchStatus,
  projectIdsForPermission,
  type AuthenticatedIdentity,
  type RunBatch,
  type RunBatchStatus,
} from "@autoforge/domain";
import type {
  AiAgentBatch,
  AiAgentDeferredReport,
  AiAgentRepository,
  AiAgentTarget,
  AiAgentTask,
  AiAgentTransition,
  AiAgentWork,
} from "./ai-agent-ports";
import {
  inspectAiAgentExecutionStatus,
  listAiAgentActiveBatches,
  listAiAgentTaskExecutions,
} from "./ai-agent-execution-status";
import type { AiAgentBatchReads } from "./ai-agent-batch-details";
import {
  planAiAgentComparison,
  readAiAgentComparison,
  type AiAgentComparisonReads,
} from "./ai-agent-batch-comparison";
import { readAiAgentCaseHistory, type AiAgentCaseReads } from "./ai-agent-case-history";
import { planAiAgentCase } from "./ai-agent-case-execution";
import { aiAgentBatchPassRate, aiAgentQueryReply } from "./ai-agent-query-result";
import type { AiAgentRunnerReads } from "./ai-agent-runner-queries";
import { readAiAgentSystemStatus, type AiAgentSystemReads } from "./ai-agent-system-status";
import {
  firstAiAgentReportTime,
  formatAiAgentReportTime,
  nextAiAgentReportTime,
} from "./ai-agent-report-time";
import type { RunBatchControlService } from "./run-batch-control";
import type { Clock, IdGenerator, IdentityAccessRepository, RunBatchRepository } from "./ports";
import type { RunBatchSchedulingService } from "./schedule-run-batches";
import { securityAuditDetails } from "./security-audit";

type AgentPermission = AiAgentResult["access"][number]["permission"];
type Selection = { project: string | null; version: string | null };
type ExecutionAction = Extract<AiAgentAction, { action: "start" | "pause" | "resume" | "stop" }>;
type StartCaseAction = Extract<AiAgentAction, { action: "start_case" }>;
type ExecutionPlanCall = Exclude<
  AiAgentToolCall,
  { name: "resolve_case" | "choose_execution_target" }
>;
type ScheduleReportAction = Extract<AiAgentAction, { action: "schedule_report" }>;
type ReportAction = AiAgentDeferredReport["action"];
const listLimit = 15;

const statusLabels: Record<RunBatchStatus, string> = {
  queued: "已排队",
  dispatching: "调度中",
  scheduled: "等待开始",
  running: "执行中",
  succeeded: "已完成",
  failed: "执行异常",
  cancelled: "已终止",
};

export class AiAgentOperations {
  constructor(
    private readonly dependencies: AiAgentBatchReads &
      AiAgentComparisonReads &
      AiAgentCaseReads &
      AiAgentRunnerReads &
      AiAgentSystemReads & {
        requests: Pick<
          AiAgentRepository,
          | "projects"
          | "tasks"
          | "batches"
          | "taskExecutions"
          | "executionProgress"
          | "executionTimingHistory"
          | "runnerCapacity"
        >;
        batches: Pick<RunBatchRepository, "getMetadata" | "getSummary">;
        scheduling: Pick<RunBatchSchedulingService, "create" | "createVersionCaseExecution">;
        control: Pick<RunBatchControlService, "changeBatchScheduling" | "terminateBatch">;
        identities: Pick<IdentityAccessRepository, "appendAudit">;
        clock: Clock;
        ids: IdGenerator;
        batchUrl(id: string): string;
        taskUrl(id: string): string;
        timeZone(): string;
      },
  ) {}

  async plan(
    actor: AuthenticatedIdentity,
    call: ExecutionPlanCall,
    timeZone: string,
  ): Promise<AiAgentTransition> {
    switch (call.name) {
      case "list_projects":
        return this.listProjects(actor, call.args.query);
      case "list_tasks":
        return this.listTasks(actor, call.args);
      case "list_executions":
        return this.listExecutions(actor, call.args);
      case "list_active_executions":
        return aiAgentQueryReply([
          await listAiAgentActiveBatches(
            this.dependencies,
            { ...call.args, projectIds: projectIdsForPermission(actor, "run.read") },
            this.dependencies.clock.now(),
          ),
        ]);
      case "inspect_execution_status":
        return inspectAiAgentExecutionStatus(this.dependencies, actor, call.args, timeZone);
      case "list_running_executions":
      case "list_recent_task_executions":
        return aiAgentQueryReply([
          await listAiAgentTaskExecutions(this.dependencies, actor, call, timeZone),
        ]);
      case "read_case_history":
        return aiAgentQueryReply([
          await readAiAgentCaseHistory(this.dependencies, actor, call.args, timeZone),
        ]);
      case "compare_executions":
        return planAiAgentComparison(this.dependencies, actor, call.args);
      case "read_system_status": {
        const sections = await readAiAgentSystemStatus(
          this.dependencies,
          actor,
          call.args,
          timeZone,
        );
        return aiAgentQueryReply(
          sections.length ? sections : [{ text: "请选择要查看的平台队列或 AI 初析进度。" }],
        );
      }
      case "start_task":
        return this.planStart(actor, call.args);
      case "control_execution":
        return this.planControl(actor, call.args);
      case "schedule_progress_report":
        return this.planReport(actor, call.args, timeZone);
      case "request_clarification":
        return aiAgentReply(
          {
            missing_target:
              "请提供页面上的任务名和版本号，或给出执行批次编号（如 #123）。同名版本跨项目时，请一并注明项目名。",
            missing_report_time: "请指定汇报的时间或间隔，例如明早七点半或每隔三十分钟。",
            multiple_actions: "请将这些操作分别发送，每条请求执行一项操作。",
            unsupported:
              "助手支持查项目、用例、任务并发、批次、用例执行历史、节点资源、异常对比与运行概况，也可发起单用例或任务执行、暂停、继续、停止和定时汇报执行。",
          }[call.args.reason],
        );
    }
  }

  planCase(
    actor: AuthenticatedIdentity,
    input: AiAgentCaseRequest,
    content: string,
    previous?: AiAgentCaseRequest,
  ) {
    return planAiAgentCase(this.dependencies, actor, input, content, previous);
  }

  choose(
    actor: AuthenticatedIdentity,
    previous: AiAgentResult | null,
    choice: number,
  ): AiAgentTransition {
    if (!previous?.choices)
      return aiAgentReply(
        "当前会话没有待选择的执行目标。请发送版本号和任务名，或给出执行批次编号。",
      );
    const action = previous.choices[choice - 1];
    if (!action) return { phase: "callback", result: previous };
    requireProject(actor, actionPermission(action), action.projectId);
    return { phase: "action", action };
  }

  async apply(work: AiAgentWork, actor: AuthenticatedIdentity): Promise<AiAgentTransition> {
    const action = requiredAction(work);
    const permission = actionPermission(action);
    requireProject(actor, permission, action.projectId);
    if (action.action === "schedule_report") return this.scheduleReport(action);
    if (action.action === "report_progress") return this.reportProgress(work, action);
    if (action.action === "compare_batches")
      return readAiAgentComparison(this.dependencies, actor, action, this.dependencies.timeZone());
    if (action.action === "start" || action.action === "start_case")
      return this.start(work, actor, action);
    const batch = await this.dependencies.batches.getMetadata(action.targetId, [action.projectId]);
    if (!batch) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
    if (action.action === "stop") {
      const affected = await this.dependencies.control.terminateBatch(
        actor.user.id,
        batch.id,
        action.reason ?? "通过异步助手停止执行",
        { id: actor.user.id, username: actor.user.username, source: actor.user.source },
        work.id,
      );
      await this.auditControl(work, actor, action, affected);
      return this.acknowledgeExecution(
        batch,
        action,
        isTerminalBatchStatus(batch.status) && !batch.terminationRequestedAt
          ? "批次已结束。"
          : "已提交终止指令。",
      );
    }
    const changed = await this.dependencies.control.changeBatchScheduling(
      actor.user.id,
      batch.id,
      action.action,
      work.id,
    );
    await this.auditControl(work, actor, action, Number(changed));
    const command = action.action === "pause" ? "暂停" : "继续";
    const message = changed
      ? action.action === "pause"
        ? "已停止新增调度，在途用例会继续执行。"
        : "已恢复调度。"
      : `批次当前无需${command}调度。`;
    return this.acknowledgeExecution(batch, action, message);
  }

  async acknowledgeRecordedExecution(
    work: AiAgentWork,
    actor: AuthenticatedIdentity,
  ): Promise<AiAgentTransition> {
    const action = requiredAction(work);
    if (action.action !== "start" && action.action !== "stop")
      throw new Error(`助手请求 ${work.id} 缺少已提交的发起或终止动作。`);
    requireProject(actor, actionPermission(action), action.projectId);
    const batch = work.batchId
      ? await this.dependencies.batches.getMetadata(work.batchId, [action.projectId])
      : null;
    if (!batch) throw new DomainError("RUN_BATCH_NOT_FOUND", "执行批次已不存在。");
    return this.acknowledgeExecution(
      batch,
      action,
      action.action === "start" ? "已发起执行。" : "已提交终止指令。",
    );
  }

  private async listProjects(actor: AuthenticatedIdentity, query: string | null) {
    const projects = await this.dependencies.requests.projects({
      projectIds: authorizedProjects(actor, "project.read"),
      query,
      limit: listLimit + 1,
    });
    return listResult(
      projects,
      (project) => project.name,
      (project) => project.id,
      "project.read",
      "可查看的项目",
    );
  }

  private async listTasks(
    actor: AuthenticatedIdentity,
    input: Selection & { query: string | null },
  ) {
    const tasks = await this.dependencies.requests.tasks({
      ...input,
      projectIds: authorizedProjects(actor, "case_suite.read"),
      exact: false,
      limit: listLimit + 1,
    });
    return listResult(
      tasks,
      targetLabel,
      (task) => task.projectId,
      "case_suite.read",
      "可查看的用例任务",
    );
  }

  private async listExecutions(
    actor: AuthenticatedIdentity,
    input: Selection & { task: string | null; batch: string | null },
  ) {
    const candidates = await this.selectExecutions(actor, input, "run.read", false);
    const batch = candidates[0];
    if (batch && candidates.length === 1 && (input.batch || input.task))
      return this.describeBatch(batch.id, batch.projectId);
    return listResult(
      candidates,
      batchLabel,
      (batch) => batch.projectId,
      "run.read",
      "可查看的执行批次",
    );
  }

  private async planStart(
    actor: AuthenticatedIdentity,
    input: Selection & {
      task: string;
      environmentAddresses: string[] | null;
      concurrency: number | null;
    },
  ) {
    const scope = {
      project: input.project,
      version: input.version,
      query: input.task,
      projectIds: authorizedProjects(actor, "run.create"),
      limit: AI_AGENT_TARGET_CHOICE_LIMIT + 1,
    };
    const matches = await this.dependencies.requests.tasks({ ...scope, exact: true });
    const task = matches[0];
    if (!task) {
      const suggestions = await this.dependencies.requests.tasks({ ...scope, exact: false });
      return missingTaskReply(suggestions);
    }
    const validated = createWorkbenchRunBatchInputSchema.safeParse({
      suiteId: task.id,
      ...(input.environmentAddresses ? { environmentAddresses: input.environmentAddresses } : {}),
      ...(input.concurrency === null ? {} : { concurrency: input.concurrency }),
    });
    if (!validated.success)
      return aiAgentReply("本次执行的环境 IP 或并发配置有误，请核对后重新发送。");
    return executionTarget(
      matches,
      (target): AiAgentAction => ({
        action: "start" as const,
        projectId: target.projectId,
        targetId: target.id,
        ...(validated.data.environmentAddresses
          ? { environmentAddresses: validated.data.environmentAddresses }
          : {}),
        ...(validated.data.concurrency === undefined
          ? {}
          : { concurrency: validated.data.concurrency }),
      }),
      (target) => `${taskLabel(target)}\n   任务详情 ${this.dependencies.taskUrl(target.id)}`,
      "找到多个同名用例任务。",
    );
  }

  private async planControl(
    actor: AuthenticatedIdentity,
    input: Selection & {
      task: string | null;
      batch: string | null;
      action: "pause" | "resume" | "stop";
      reason: string | null;
    },
  ) {
    if (!input.task && !input.batch) return aiAgentReply("请指定要控制的任务名称或执行批次编号。");
    const matches = await this.selectExecutions(actor, input, "run.cancel", true);
    if (matches.length === 0)
      return aiAgentReply(
        "没有找到可操作的在途批次。请核对任务名、版本号或执行页上的批次编号，也可先查询执行记录。",
      );
    return executionTarget(
      matches,
      (batch): AiAgentAction => ({
        action: input.action,
        projectId: batch.projectId,
        targetId: batch.id,
        ...(input.reason ? { reason: input.reason } : {}),
      }),
      (batch) => `${batchLabel(batch)} · 发起时间 ${batch.createdAt}`,
      "找到多个符合条件的在途批次。",
    );
  }

  private async planReport(
    actor: AuthenticatedIdentity,
    input: Extract<AiAgentToolCall, { name: "schedule_progress_report" }>["args"],
    timeZone: string,
  ) {
    if (!input.batch && !input.task) return aiAgentReply("请提供要汇报的执行批次编号或任务名。");
    const firstAt = firstAiAgentReportTime(input, this.dependencies.clock.now(), timeZone);
    const matches = await this.selectExecutions(actor, input, "run.read", false);
    if (!matches.length) return aiAgentReply("没有找到可查看的批次，请核对批次编号或项目和版本。");
    return executionTarget(
      matches,
      (batch): ScheduleReportAction => ({
        action: "schedule_report",
        projectId: batch.projectId,
        targetId: batch.id,
        firstAt,
        intervalMinutes: input.intervalMinutes,
        timeZone,
      }),
      batchLabel,
      "找到多个符合条件的执行批次。",
    );
  }

  private async scheduleReport(action: ScheduleReportAction): Promise<AiAgentTransition> {
    const batch = await this.loadBatchProgress(action.targetId, action.projectId);
    if (Date.parse(action.firstAt) <= this.dependencies.clock.now().getTime())
      throw new DomainError("AI_AGENT_REPORT_TIME_PASSED", "汇报时间已过，请指定一个未来时间。");
    const time = formatAiAgentReportTime(new Date(action.firstAt), action.timeZone);
    const schedule =
      action.intervalMinutes === null
        ? `已安排在 ${time} 汇报一次。`
        : `将每隔 ${action.intervalMinutes} 分钟汇报，首次在 ${time}。批次结束后发送最后一次结果。`;
    const report: ReportAction = {
      action: "report_progress",
      projectId: action.projectId,
      targetId: batch.id,
      intervalMinutes: action.intervalMinutes,
      timeZone: action.timeZone,
    };
    return {
      ...aiAgentReply(
        `${batch.suiteName} #${batch.sequenceNumber}。${schedule}`,
        [action.projectId],
        "run.read",
      ),
      batchId: batch.id,
      scheduledReport: this.deferReport(report, action.firstAt, batch.sequenceNumber),
    };
  }

  private async reportProgress(
    work: AiAgentWork,
    action: ReportAction,
  ): Promise<AiAgentTransition> {
    if (!work.reportScheduleId || !work.reportScheduledFor)
      throw new Error(`助手汇报 ${work.id} 缺少计划来源或计划时间。`);
    const batch = await this.loadBatchProgress(action.targetId, action.projectId);
    const now = this.dependencies.clock.now();
    const reply = this.batchProgressReply(
      batch,
      action.projectId,
      `定时汇报 ${formatAiAgentReportTime(now, action.timeZone)}\n`,
    );
    if (action.intervalMinutes === null || isTerminalBatchStatus(batch.status)) return reply;
    return {
      ...reply,
      scheduledReport: this.deferReport(
        action,
        nextAiAgentReportTime(work.reportScheduledFor, action.intervalMinutes, now),
        batch.sequenceNumber,
      ),
    };
  }

  private deferReport(
    action: ReportAction,
    scheduledFor: string,
    sequenceNumber: number,
  ): AiAgentDeferredReport {
    return {
      id: this.dependencies.ids.next(),
      content: `定时汇报批次 #${sequenceNumber} 的执行进展`,
      scheduledFor,
      action,
    };
  }

  private async selectExecutions(
    actor: AuthenticatedIdentity,
    input: Selection & { task: string | null; batch: string | null },
    permission: AgentPermission,
    activeOnly: boolean,
  ) {
    return this.dependencies.requests.batches({
      project: input.project,
      version: input.version,
      projectIds: authorizedProjects(actor, permission),
      task: input.task,
      reference: input.batch,
      activeOnly,
      limit: input.batch || activeOnly ? AI_AGENT_TARGET_CHOICE_LIMIT + 1 : listLimit + 1,
    });
  }

  private async describeBatch(id: string, projectId: string) {
    return this.batchProgressReply(await this.loadBatchProgress(id, projectId), projectId);
  }

  private async loadBatchProgress(id: string, projectId: string) {
    const batch = await this.dependencies.batches.getSummary(id, [projectId]);
    if (!batch) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
    return batch;
  }

  private batchProgressReply(batch: RunBatch, projectId: string, heading = "") {
    const status =
      batch.terminationRequestedAt && !isTerminalBatchStatus(batch.status)
        ? "终止中"
        : batch.pauseRequestedAt && !isTerminalBatchStatus(batch.status)
          ? batch.assignedRuns + batch.runningRuns > 0
            ? "暂停中"
            : "已暂停"
          : statusLabels[batch.status];
    const finished =
      batch.succeededRuns + batch.failedRuns + batch.timedOutRuns + batch.cancelledRuns;
    const passRate = aiAgentBatchPassRate(batch.succeededRuns, batch.totalRuns);
    return aiAgentReply(
      `${heading}${batch.suiteName} #${batch.sequenceNumber} ${status}。\n` +
        `第 ${batch.currentRound} 轮，已结算 ${finished}/${batch.totalRuns}，通过率 ${passRate}%。\n` +
        `通过 ${batch.succeededRuns}，失败 ${batch.failedRuns}，超时 ${batch.timedOutRuns}，取消 ${batch.cancelledRuns}。\n` +
        `${this.dependencies.batchUrl(batch.id)}`,
      [projectId],
      "run.read",
    );
  }

  private async start(
    work: AiAgentWork,
    actor: AuthenticatedIdentity,
    action: ExecutionAction | StartCaseAction,
  ) {
    const { batches, scheduling } = this.dependencies;
    const suiteId = action.action === "start_case" ? "single:" + action.targetId : action.targetId;
    const existing = await batches.getMetadata(work.id, [action.projectId]);
    if (existing?.suiteId === suiteId)
      return this.acknowledgeExecution(existing, action, "已发起执行。");
    const requestedBy = { username: actor.user.username, source: actor.user.source };
    const audit = {
      actorId: actor.user.id,
      actorName: actor.user.displayName + " · " + actor.user.username,
      requestId: work.id,
      batchId: work.id,
    };
    let created: RunBatch;
    try {
      if (action.action === "start_case") {
        const target = action.ddt
          ? { caseId: action.ddt.caseId }
          : { caseDefinitionId: action.targetId };
        created = await scheduling.createVersionCaseExecution(
          action.projectId,
          action.projectVersionId,
          { ...target, environmentIp: action.environmentIp },
          requestedBy,
          {
            testStageId: action.testStageId,
            audit,
            ...(action.ddt
              ? { expectedDdtCase: { id: action.targetId, kind: action.ddt.kind } }
              : {}),
          },
        );
      } else {
        created = await scheduling.create(
          {
            suiteId: action.targetId,
            ...(action.environmentAddresses
              ? { environmentAddresses: action.environmentAddresses }
              : {}),
            ...(action.concurrency === undefined ? {} : { concurrency: action.concurrency }),
          },
          requestedBy,
          undefined,
          audit,
        );
      }
    } catch (cause) {
      const replay = await batches.getMetadata(work.id, [action.projectId]);
      if (replay?.suiteId === suiteId)
        return this.acknowledgeExecution(replay, action, "已发起执行。");
      throw cause;
    }
    return this.acknowledgeExecution(created, action, "已发起执行。");
  }

  private acknowledgeExecution(
    batch: Pick<RunBatch, "id" | "suiteName" | "sequenceNumber">,
    action: ExecutionAction | StartCaseAction,
    message: string,
  ): AiAgentTransition {
    return {
      ...aiAgentReply(
        `${batch.suiteName} #${batch.sequenceNumber}。${message}\n${this.dependencies.batchUrl(batch.id)}`,
        [action.projectId],
        actionPermission(action),
      ),
      batchId: batch.id,
    };
  }

  private auditControl(
    work: AiAgentWork,
    actor: AuthenticatedIdentity,
    action: ExecutionAction,
    affected: number,
  ) {
    const operation = `run_batch.${action.action === "stop" ? "terminate" : action.action}`;
    return this.dependencies.identities.appendAudit(
      {
        id: work.id,
        actorType: "user",
        actorId: actor.user.id,
        action: operation,
        resourceType: "run_batch",
        resourceId: action.targetId,
        projectId: action.projectId,
        result: "succeeded",
        requestId: work.id,
        details: securityAuditDetails(
          operation,
          { source: "ai-agent", affected },
          `${actor.user.displayName} · ${actor.user.username}`,
        ),
        recordedAt: this.dependencies.clock.now().toISOString(),
      },
      { onDuplicate: "ignore" },
    );
  }
}

function requiredAction(work: AiAgentWork) {
  if (!work.action) throw new Error(`助手请求 ${work.id} 缺少已验证的执行动作。`);
  return work.action;
}

function actionPermission(action: AiAgentAction): AgentPermission {
  if (
    action.action === "schedule_report" ||
    action.action === "report_progress" ||
    action.action === "compare_batches"
  )
    return "run.read";
  return action.action === "start" || action.action === "start_case" ? "run.create" : "run.cancel";
}

function authorizedProjects(actor: AuthenticatedIdentity, permission: AgentPermission) {
  const ids = projectIdsForPermission(actor, permission);
  if (ids?.length === 0) throw new AuthorizationDeniedError(actor, permission);
  return ids;
}

function requireProject(
  actor: AuthenticatedIdentity,
  permission: AgentPermission,
  projectId: string,
) {
  if (!hasPermission(actor, permission, projectId))
    throw new AuthorizationDeniedError(actor, permission, projectId);
}

function targetLabel(target: AiAgentTarget) {
  return [target.projectName, target.versionName, target.name].filter(Boolean).join(" / ");
}

function taskLabel(task: AiAgentTask) {
  return `${targetLabel(task)}${task.enabled ? "" : "（已停用）"} · 更新 ${task.updatedAt}`;
}

function batchLabel(batch: AiAgentBatch) {
  return `${targetLabel(batch)} · #${batch.sequenceNumber} · ${statusLabels[batch.status]}`;
}

function missingTaskReply(tasks: AiAgentTask[]) {
  const message = "没有找到同名的用例任务，请核对项目、版本号和任务名。";
  if (!tasks.length) return aiAgentReply(message);
  const shown = tasks.slice(0, AI_AGENT_TARGET_CHOICE_LIMIT);
  return aiAgentReply(
    `${message}\n名称相近的任务\n${shown.map(taskLabel).join("\n")}\n请提供要执行的完整任务名。`,
    shown.map((task) => task.projectId),
    "run.create",
  );
}

function executionTarget<T extends AiAgentTarget>(
  matches: T[],
  toAction: (target: T) => AiAgentAction,
  format: (target: T) => string,
  heading: string,
): AiAgentTransition {
  const first = matches[0]!;
  if (matches.length === 1) return { phase: "action", action: toAction(first) };
  const shown = matches.slice(0, AI_AGENT_TARGET_CHOICE_LIMIT);
  const choices = shown.map(toAction);
  const content = [
    heading,
    ...shown.map((target, index) => `${index + 1}. ${format(target)}`),
    ...(matches.length > shown.length
      ? ["还有其他匹配项。可补充项目名、版本号或批次编号缩小范围。"]
      : []),
    "请回复“第1个”这样的序号选择一项。",
  ].join("\n");
  return {
    phase: "callback",
    result: {
      content: content.slice(0, 8_000),
      access: [...new Set(choices.map((action) => action.projectId))].map((projectId) => ({
        projectId,
        permission: actionPermission(choices[0]!),
      })),
      choices,
    },
    errorSummary: null,
  };
}

function listResult<T>(
  items: T[],
  format: (item: T) => string,
  projectId: (item: T) => string,
  permission: AgentPermission,
  label: string,
) {
  const shown = items.slice(0, listLimit);
  return shown.length
    ? aiAgentReply(
        `${label}\n${shown.map(format).join("\n")}${items.length > listLimit ? "\n请缩小范围以定位更多结果。" : ""}`,
        shown.map(projectId),
        permission,
      )
    : aiAgentReply(`当前范围内没有${label}。`);
}

export function aiAgentReply(
  content: string,
  projectIds: readonly string[] = [],
  permission: AgentPermission = "project.read",
): AiAgentTransition {
  return {
    phase: "callback",
    result: {
      content: content.slice(0, 8000),
      access: [...new Set(projectIds)].map((projectId) => ({ projectId, permission })),
    },
    errorSummary: null,
  };
}
