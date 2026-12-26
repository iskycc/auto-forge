import { z } from "zod";
import { platformTimeZoneSchema } from "./platform";
import { ddtCaseKindSchema } from "./ddt";
import { versionCaseEnvironmentIpSchema } from "./scheduling";

export const AI_AGENT_HTTP_REPLY_TIMEOUT_MS = 25_000;

export const aiAgentRequestSchema = z
  .object({
    username: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => value.trim().length > 0),
    content: z
      .string()
      .min(1)
      .max(4_000)
      .refine((value) => value.trim().length > 0),
  })
  .strict();

export const aiAgentSubmissionSchema = aiAgentRequestSchema.extend({
  newSession: z.boolean().default(false),
});

export const aiAgentRequestKeySchema = z.string().trim().min(1).max(128);
export const aiAgentIdSchema = z.string().min(1).max(128);

export const aiAgentResultViewSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("processing"), requestId: aiAgentIdSchema }),
  z.strictObject({
    state: z.literal("completed"),
    requestId: aiAgentIdSchema,
    message: z.string(),
  }),
]);
export type AiAgentResultView = z.infer<typeof aiAgentResultViewSchema>;

export const aiAgentWebhookUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .pipe(z.url())
  .refine((value) => {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash
    );
  }, "回调地址须为无用户凭据、无片段的 HTTP(S) 地址。");

export const AI_AGENT_WEBHOOK_MAPPING_LIMIT = 16;
export const AI_AGENT_WEBHOOK_FIELD_LENGTH = 128;
export const AI_AGENT_WEBHOOK_LITERAL_LENGTH = 512;

const mappedWebhookField = z
  .object({
    field: z
      .string()
      .trim()
      .min(1, "请填写接收字段名。")
      .max(AI_AGENT_WEBHOOK_FIELD_LENGTH)
      .regex(/^\P{Cc}+$/u, "接收字段名不能包含控制字符。"),
    source: z.enum(["username", "message", "msg"]),
  })
  .strict();

const aiAgentWebhookMappingSchema = z
  .discriminatedUnion("source", [
    mappedWebhookField,
    mappedWebhookField.extend({
      source: z.literal("literal"),
      value: z.string().max(AI_AGENT_WEBHOOK_LITERAL_LENGTH),
    }),
  ])
  .transform((mapping) =>
    mapping.source === "literal"
      ? mapping
      : {
          field: mapping.field,
          source: mapping.source === "msg" ? ("message" as const) : mapping.source,
        },
  );

export type AiAgentWebhookMapping = z.infer<typeof aiAgentWebhookMappingSchema>;

export const AI_AGENT_DEFAULT_WEBHOOK_MAPPINGS = [
  { field: "username", source: "username" },
  { field: "content", source: "message" },
] as const satisfies readonly AiAgentWebhookMapping[];

export const aiAgentWebhookMappingsSchema = z
  .array(aiAgentWebhookMappingSchema)
  .max(AI_AGENT_WEBHOOK_MAPPING_LIMIT, `最多添加 ${AI_AGENT_WEBHOOK_MAPPING_LIMIT} 个回调字段。`)
  .superRefine((mappings, context) => {
    const fields = new Set<string>();
    for (const [index, { field }] of mappings.entries()) {
      if (fields.has(field))
        context.addIssue({
          code: "custom",
          path: [index, "field"],
          message: `接收字段名“${field}”已重复。`,
        });
      fields.add(field);
    }
  });

export const aiAgentStoredWebhookMappingsSchema = z.object({
  schemaVersion: z.literal(1),
  mappings: aiAgentWebhookMappingsSchema,
});

export const aiAgentSettingsInputSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    enabled: z.boolean(),
    webhookUrl: aiAgentWebhookUrlSchema.nullable(),
    webhookMappings: aiAgentWebhookMappingsSchema.optional(),
    rotateKey: z.boolean().default(false),
  })
  .strict()
  .refine((value) => !value.enabled || value.webhookUrl, {
    message: "启用异步助手前，请填写回调地址。",
    path: ["webhookUrl"],
  });

export const aiAgentSettingsSchema = z.object({
  revision: z.number().int().nonnegative(),
  enabled: z.boolean(),
  webhookUrl: aiAgentWebhookUrlSchema.nullable(),
  webhookMappings: aiAgentWebhookMappingsSchema.default([]),
  keyConfigured: z.boolean(),
  modelConfigured: z.boolean(),
});

export const aiAgentRequestPhaseSchema = z.enum([
  "queued",
  "action",
  "waiting",
  "callback",
  "delivered",
  "delivery_failed",
]);

export const AI_AGENT_TARGET_CHOICE_LIMIT = 5;
export const aiAgentReportIntervalSchema = z
  .number()
  .int()
  .min(1)
  .max(365 * 24 * 60);
const actionTarget = { projectId: aiAgentIdSchema, targetId: aiAgentIdSchema };
const caseScopeName = z.string().trim().min(1).max(256).nullable();
export const aiAgentCaseRequestSchema = z.strictObject({
  intent: z.enum(["find", "execute"]),
  project: caseScopeName,
  version: caseScopeName,
  stage: caseScopeName,
  caseReference: z.string().trim().min(1).max(1_024).nullable(),
  caseType: z.string().trim().min(1).max(32).nullable(),
  environmentIp: z.string().trim().min(1).max(128).nullable(),
});
export type AiAgentCaseRequest = z.infer<typeof aiAgentCaseRequestSchema>;

const reportTiming = {
  intervalMinutes: aiAgentReportIntervalSchema.nullable(),
  timeZone: platformTimeZoneSchema,
};
export const aiAgentActionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    ...actionTarget,
    action: z.enum(["start", "pause", "resume", "stop"]),
    environmentAddresses: z.array(z.string().max(253)).max(100).optional(),
    concurrency: z.number().int().positive().optional(),
    reason: z.string().max(500).optional(),
  }),
  z.strictObject({
    ...actionTarget,
    action: z.literal("start_case"),
    projectVersionId: aiAgentIdSchema,
    testStageId: aiAgentIdSchema,
    environmentIp: versionCaseEnvironmentIpSchema,
    ddt: z.strictObject({ caseId: z.string().min(1).max(512), kind: ddtCaseKindSchema }).optional(),
  }),
  z.strictObject({
    ...actionTarget,
    ...reportTiming,
    action: z.literal("schedule_report"),
    firstAt: z.iso.datetime(),
  }),
  z.strictObject({ ...actionTarget, ...reportTiming, action: z.literal("report_progress") }),
  z.strictObject({
    ...actionTarget,
    action: z.literal("compare_batches"),
    baselineId: aiAgentIdSchema,
    baselineProjectId: aiAgentIdSchema,
    requestedAt: z.iso.datetime(),
  }),
]);

export const AI_AGENT_REPLY_CONTENT_LIMIT = 8_000;
export const AI_AGENT_REPLY_ACCESS_LIMIT = 50;

export const aiAgentResultSchema = z
  .object({
    content: z.string().min(1).max(AI_AGENT_REPLY_CONTENT_LIMIT),
    access: z
      .array(
        z.object({
          projectId: aiAgentIdSchema,
          permission: z.enum([
            "project.read",
            "case_suite.read",
            "case.read",
            "run.read",
            "run.create",
            "run.cancel",
            "log.read",
            "runner.read",
            "analysis.ai.read",
          ]),
        }),
      )
      .max(AI_AGENT_REPLY_ACCESS_LIMIT),
    requiresRunnerRead: z.literal(true).optional(),
    requiresSettingsRead: z.literal(true).optional(),
    choices: z.array(aiAgentActionSchema).min(2).max(AI_AGENT_TARGET_CHOICE_LIMIT).optional(),
    caseClarification: aiAgentCaseRequestSchema.optional(),
  })
  .strict();

export const aiAgentConversationTurnSchema = z.object({
  turnNumber: z.number().int().positive(),
  content: aiAgentRequestSchema.shape.content,
  result: aiAgentResultSchema,
});

export const aiAgentHistoryCursorSchema = z.object({
  createdAt: z.iso.datetime(),
  id: aiAgentIdSchema,
});

export const aiAgentHistoryQuerySchema = z.object({
  username: z.string().trim().max(256).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(30).default(15),
});

export const aiAgentHistoryPageSchema = z.object({
  items: z.array(
    z.object({
      id: aiAgentIdSchema,
      username: z.string(),
      sessionId: aiAgentIdSchema.nullable(),
      turnNumber: z.number().int().positive().nullable(),
      reportScheduleId: aiAgentIdSchema.optional(),
      reportScheduledFor: z.iso.datetime().optional(),
      content: z.string(),
      reply: z.string().nullable(),
      phase: aiAgentRequestPhaseSchema,
      deliveredVia: z.enum(["http", "webhook"]).optional(),
      callbackAttempts: z.number().int().nonnegative(),
      error: z.string().nullable(),
      createdAt: z.iso.datetime(),
      updatedAt: z.iso.datetime(),
    }),
  ),
  nextCursor: z.string().optional(),
});

export type AiAgentRequestInput = z.infer<typeof aiAgentRequestSchema>;
export type AiAgentSubmission = z.infer<typeof aiAgentSubmissionSchema>;
export type AiAgentSettings = z.infer<typeof aiAgentSettingsSchema>;
export type AiAgentRequestPhase = z.infer<typeof aiAgentRequestPhaseSchema>;
export type AiAgentAction = z.infer<typeof aiAgentActionSchema>;
export type AiAgentResult = z.infer<typeof aiAgentResultSchema>;
export type AiAgentConversationTurn = z.infer<typeof aiAgentConversationTurnSchema>;
export type AiAgentHistoryCursor = z.infer<typeof aiAgentHistoryCursorSchema>;
export type AiAgentHistoryPage = z.infer<typeof aiAgentHistoryPageSchema>;
