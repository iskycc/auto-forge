import { z } from "zod";
import { aiAgentReportIntervalSchema } from "./ai-agent";
import { ddtCaseLookupSchema } from "./ddt";
import { executionSpecSchema } from "./execution";

const reference = z.string().trim().min(1).max(256);
const scope = { project: reference.nullable(), version: reference.nullable() };
const activeExecutionScope = z.strictObject({ ...scope, task: reference.nullable() });
export const AI_AGENT_BATCH_INSPECTION_LIMIT = 5;
const batchReferenceListSchema = z.array(reference).min(1).max(AI_AGENT_BATCH_INSPECTION_LIMIT);

const tools = {
  list_projects: {
    description: "查询本人可查看的项目。query 为项目名片段或 ID，未指定时为 null。",
    schema: z.strictObject({ query: reference.nullable() }),
  },
  list_tasks: {
    description:
      "查询本人可查看的用例任务配置清单。project 填项目名，version 填平台显示的版本号，query 可填任务名片段。未指定项为 null。",
    schema: z.strictObject({ ...scope, query: reference.nullable() }),
  },
  list_executions: {
    description:
      "按项目名、版本号、任务名查询执行结果，也可直接用页面显示的批次编号，例如 #123。task 填任务名，batch 填批次编号，未指定项为 null。",
    schema: z.strictObject({ ...scope, task: reference.nullable(), batch: reference.nullable() }),
  },
  list_active_executions: {
    description:
      "查询在途任务，包括运行中和已到计划时间的待调度批次。按明确指定的项目、版本、任务名筛选，未指定项填 null。只查正在运行的任务用 list_running_executions。",
    schema: activeExecutionScope,
  },
  list_running_executions: {
    description:
      "查询当前正在运行的任务，返回批次 ID、通过率及进度。未指定项目、版本、任务名时填 null，跨所有可查看的项目和版本。",
    schema: activeExecutionScope,
  },
  list_recent_task_executions: {
    description:
      "查询所有可查看版本最近执行的 N 个任务批次及通过率。limit 照填用户指定的数量，未指定填 null（默认 10）。明确要求只查已结束时 completedOnly 为 true。继续查看更早记录时 beforeBatch 填上一页最后的批次编号或 ID。未指定的范围、beforeBatch 填 null。",
    schema: activeExecutionScope.extend({
      limit: z.int().positive().nullable(),
      completedOnly: z.boolean(),
      beforeBatch: reference.nullable(),
    }),
  },
  inspect_execution_status: {
    description: `组合查询在途任务、指定任务或批次、执行机。batch 填单个批次编号，或最多 ${AI_AGENT_BATCH_INSPECTION_LIMIT} 个编号的数组（例如 ["#782","#783"]），优先于 task。detail 查进度／时长或剩余时间。activeBatches 筛选在途列表。inspection 可查任务配置、批次 IP／拉起人／开始时间、生效并发、轮次异常及指定节点资源。`,
    schema: z.strictObject({
      ...scope,
      task: reference.nullable(),
      batch: z.union([reference, batchReferenceListSchema]).nullable(),
      activeBatches: activeExecutionScope.nullable(),
      runnerSlots: z.boolean(),
      runner: reference.nullable(),
      detail: z.enum(["progress", "estimate"]).nullable(),
      inspection: z
        .strictObject({
          configuration: z.boolean(),
          batchInfo: z.boolean(),
          concurrency: z.boolean(),
          exceptions: z
            .strictObject({
              round: z.int32().positive().nullable(),
              timeoutsOnly: z.boolean(),
            })
            .nullable(),
          node: z.enum(["resources", "processes"]).nullable(),
        })
        .nullable(),
    }),
  },
  read_case_history: {
    description:
      "用完整 TestNG 类路径 className 或原始 DDT CaseID caseId 查询最近实际执行结果，两者二选一。可用项目、版本、测试阶段 stage 和 DDT 类型缩小范围，limit 默认 10。",
    schema: z.strictObject({
      ...scope,
      stage: reference.nullable(),
      className: executionSpecSchema.shape.className.nullable(),
      caseId: ddtCaseLookupSchema.shape.caseId.nullable(),
      caseKind: z.enum(["standard", "journey"]).nullable(),
      limit: z.number().int().min(1).max(20).nullable(),
    }),
  },
  compare_executions: {
    description:
      "比较两个执行批次的最终结果、通过转失败和耗时变化。candidateBatch 是本次编号，baselineBatch 是基准编号。问与上次对比时 baselineBatch 为 null，按同任务选上一个已结束批次。也可用任务名和版本定位本次。",
    schema: z.strictObject({
      ...scope,
      task: reference.nullable(),
      candidateBatch: reference.nullable(),
      baselineBatch: reference.nullable(),
    }),
  },
  read_system_status: {
    description:
      "查询平台队列积压和 AI 初析进度。按需将 queue 或 aiAnalysis 设为 true，可用 batch 指定初析批次。",
    schema: z.strictObject({
      queue: z.boolean(),
      aiAnalysis: z.boolean(),
      batch: reference.nullable(),
    }),
  },
  start_task: {
    description:
      "按用户明确要求拉起用例任务。task 填平台显示的任务名，version 填用户提到的版本号，project 填用户提到的项目名。用户给出了任务名即可调用本工具，平台会定位实际任务。环境 IP 和并发仅在用户明确指定时填入，否则为 null。",
    schema: z.strictObject({
      ...scope,
      task: reference,
      environmentAddresses: z.array(reference).min(1).max(100).nullable(),
      concurrency: z.number().int().positive().nullable(),
    }),
  },
  control_execution: {
    description:
      "暂停调度、继续调度或停止已有执行，action 为 pause、resume 或 stop。batch 填页面显示的批次编号，例如 #123。用户按任务指定时，填任务名和已知的版本号、项目名。未指定项为 null。",
    schema: z.strictObject({
      ...scope,
      action: z.enum(["pause", "resume", "stop"]),
      task: reference.nullable(),
      batch: reference.nullable(),
      reason: z.string().trim().min(1).max(500).nullable(),
    }),
  },
  schedule_progress_report: {
    description:
      "按用户明确要求，在指定时间或按间隔通过 Webhook 汇报执行进展、通过率和结果。batch 填页面批次编号，如 #123。只提供一个时间方式：runAtLocal 是平台时区的本地日期时间（YYYY-MM-DDTHH:mm），或 intervalMinutes 是间隔分钟数。未提供项填 null。",
    schema: z.strictObject({
      ...scope,
      task: reference.nullable(),
      batch: reference.nullable(),
      runAtLocal: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u)
        .nullable(),
      intervalMinutes: aiAgentReportIntervalSchema.nullable(),
    }),
  },
  request_clarification: {
    description: "请求不支持、缺少必要目标或要求多个操作时使用。",
    schema: z.strictObject({
      reason: z.enum(["missing_target", "missing_report_time", "multiple_actions", "unsupported"]),
    }),
  },
} as const;

type ToolName = keyof typeof tools;
export type AiAgentToolCall = {
  [Name in ToolName]: { name: Name; args: z.infer<(typeof tools)[Name]["schema"]> };
}[ToolName];

export const aiAgentTools = (Object.keys(tools) as ToolName[]).map((name) => {
  const { description, schema } = tools[name];
  const parameters = z.toJSONSchema(schema, { target: "draft-7" });
  delete parameters.$schema;
  return { type: "function", function: { name, description, parameters, strict: true } } as const;
});

type ModelToolCall = { function: { name: string; arguments: string } };

export function readAiAgentToolCall(reply: {
  tool_calls?: ModelToolCall[];
}): AiAgentToolCall | null {
  const calls = reply.tool_calls ?? [];
  if (!calls.length || calls.length > AI_AGENT_BATCH_INSPECTION_LIMIT) return null;
  if (calls.length === 1) return parseToolCall(calls[0]!);

  // Some compatible providers return one call per batch despite the single-call instruction.
  const [first, ...remaining] = calls.map(parseToolCall);
  if (first?.name !== "inspect_execution_status" || !first.args.batch) return null;
  const { batch, ...query } = first.args;
  const queryKey = JSON.stringify(query);
  const references = new Set(Array.isArray(batch) ? batch : [batch]);
  for (const call of remaining) {
    if (call?.name !== first.name || !call.args.batch) return null;
    const { batch, ...query } = call.args;
    if (JSON.stringify(query) !== queryKey) return null;
    for (const reference of Array.isArray(batch) ? batch : [batch]) references.add(reference);
  }
  const combined = batchReferenceListSchema.safeParse([...references]);
  return combined.success ? { name: first.name, args: { ...query, batch: combined.data } } : null;
}

function parseToolCall({
  function: { name, arguments: args },
}: ModelToolCall): AiAgentToolCall | null {
  if (!Object.hasOwn(tools, name)) return null;
  const tool = name as ToolName;
  let value: unknown;
  try {
    value = JSON.parse(args);
  } catch {
    return null;
  }
  const parsed = tools[tool].schema.safeParse(
    tool === "inspect_execution_status" ? splitJoinedBatchNumbers(value) : value,
  );
  return parsed.success ? ({ name: tool, args: parsed.data } as AiAgentToolCall) : null;
}

function splitJoinedBatchNumbers(args: unknown): unknown {
  if (!args || typeof args !== "object" || !("batch" in args) || typeof args.batch !== "string")
    return args;
  const references = args.batch
    .normalize("NFKC")
    .trim()
    .split(/\s*(?:和|与|以及|及|、|,)\s*/u);
  return references.length > 1 && references.every((value) => /^#?[0-9]+$/u.test(value))
    ? { ...args, batch: references }
    : args;
}
