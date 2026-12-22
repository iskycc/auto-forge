import { z } from "zod";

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

export const aiAgentSettingsInputSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    enabled: z.boolean(),
    webhookUrl: aiAgentWebhookUrlSchema.nullable(),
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

const aiAgentExecutionAction = z.enum(["start", "pause", "resume", "stop"]);
export const AI_AGENT_TARGET_CHOICE_LIMIT = 5;
export const aiAgentActionSchema = z
  .object({
    action: aiAgentExecutionAction,
    projectId: aiAgentIdSchema,
    targetId: aiAgentIdSchema,
    environmentAddresses: z.array(z.string().max(253)).max(100).optional(),
    concurrency: z.number().int().positive().optional(),
    reason: z.string().max(500).optional(),
  })
  .strict();

export const aiAgentResultSchema = z
  .object({
    content: z.string().min(1).max(8_000),
    access: z
      .array(
        z.object({
          projectId: aiAgentIdSchema,
          permission: z.enum([
            "project.read",
            "case_suite.read",
            "run.read",
            "run.create",
            "run.cancel",
          ]),
        }),
      )
      .max(50),
    choices: z.array(aiAgentActionSchema).min(2).max(AI_AGENT_TARGET_CHOICE_LIMIT).optional(),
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
      content: z.string(),
      reply: z.string().nullable(),
      phase: aiAgentRequestPhaseSchema,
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
