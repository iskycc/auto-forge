import { z } from "zod";
import {
  AI_AGENT_TARGET_CHOICE_LIMIT,
  aiAgentCaseRequestSchema,
  aiAgentReportIntervalSchema,
} from "./ai-agent";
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
    description: "查用例任务配置，可按项目、版本和任务名片段 query 筛选。",
    schema: z.strictObject({ ...scope, query: reference.nullable() }),
  },
  list_executions: {
    description: "按项目、版本、任务或批次编号（如 #123）查执行结果。",
    schema: z.strictObject({ ...scope, task: reference.nullable(), batch: reference.nullable() }),
  },
  list_active_executions: {
    description: "查在途任务，含执行中和已到时间的待调度批次。可按项目、版本、任务名筛选。",
    schema: activeExecutionScope,
  },
  list_running_executions: {
    description: "查正在运行的任务、批次 ID、通过率和进度。省略范围时查所有可查看的版本。",
    schema: activeExecutionScope,
  },
  list_recent_task_executions: {
    description:
      "查最近执行的 N 个任务批次及通过率。limit 默认 10。翻页时 beforeBatch 填上一页末尾的批次编号或 ID。",
    schema: activeExecutionScope.extend({
      limit: z.int().positive().nullable(),
      completedOnly: z.boolean(),
      beforeBatch: reference.nullable(),
    }),
  },
  inspect_execution_status: {
    description: `组合查询在途、节点槽位、批次进度与预计耗时，batch 可含最多 ${AI_AGENT_BATCH_INSPECTION_LIMIT} 个编号。inspection 可查任务配置、批次信息、并发、轮次异常与节点资源。`,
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
      "用完整类路径 className 或原始 CaseID 查实际执行历史。两字段二选一，limit 默认 10。",
    schema: z.strictObject({
      ...scope,
      stage: reference.nullable(),
      className: executionSpecSchema.shape.className.nullable(),
      caseId: ddtCaseLookupSchema.shape.caseId.nullable(),
      caseKind: z.enum(["standard", "journey"]).nullable(),
      limit: z.number().int().min(1).max(20).nullable(),
    }),
  },
  resolve_case: {
    description:
      "查询或执行单用例。caseReference 为完整类路径或原始 CaseID。caseType 原样填用户明确给出的类型，如普通用例、DDT 或用户旅程。范围和 IP 引用用户原文。",
    schema: aiAgentCaseRequestSchema.extend({ continuePrevious: z.boolean() }),
  },
  compare_executions: {
    description:
      "对比批次结果与用时。candidateBatch 为本次，baselineBatch 为基准，省略基准则与同任务上次终态批次对比。",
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
    description: "执行用例任务。可用任务名、版本、项目定位；可另填用户指定的环境 IP 和并发。",
    schema: z.strictObject({
      ...scope,
      task: reference,
      environmentAddresses: z.array(reference).min(1).max(100).nullable(),
      concurrency: z.number().int().positive().nullable(),
    }),
  },
  control_execution: {
    description: "暂停、继续或终止执行。填批次编号或任务名，可附项目、版本和原因。",
    schema: z.strictObject({
      ...scope,
      action: z.enum(["pause", "resume", "stop"]),
      task: reference.nullable(),
      batch: reference.nullable(),
      reason: z.string().trim().min(1).max(500).nullable(),
    }),
  },
  choose_execution_target: {
    description: "仅在上一轮回复列出了编号候选、用户本轮明确选择其中一项时使用。choice 从 1 开始。",
    schema: z.strictObject({ choice: z.int().min(1).max(AI_AGENT_TARGET_CHOICE_LIMIT) }),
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
