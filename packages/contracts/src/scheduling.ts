import { z } from "zod";

import { ddtCaseKindSchema } from "./ddt";
import {
  caseSuiteAdapterConfigurationSchema,
  caseSuiteConcurrencySchema,
  executionEnvironmentIpsSchema,
} from "./management";

const executionInputFields = {
  delaySeconds: z.number().int().min(0).max(604_800).default(0),
  projectId: z.string().min(1).max(128).optional(),
  runnerIds: z.array(z.string().min(1).max(128)).max(64).default([]),
  runnerGroupId: z.string().min(1).max(128).optional(),
  // 单用例临时执行仍可覆盖重试与排队策略；用例任务执行只读取任务快照。
  retryLimit: z.number().int().min(0).optional(),
  retryMode: z.enum(["immediate", "round"]).optional(),
  priority: z.number().int().min(-100).max(100).optional(),
  queueTimeoutMs: z.number().int().min(1_000).max(604_800_000).optional(),
  claimTimeoutMs: z.number().int().min(1_000).max(3_600_000).default(300_000),
  uploadTimeoutMs: z.number().int().min(1_000).max(3_600_000).default(600_000),
} as const;

function validateExecutionInput(
  value: {
    runnerIds: string[];
    runnerGroupId?: string | undefined;
  },
  context: z.RefinementCtx,
): void {
  validateOptionalRunnerSelection(value, context);
  if (value.runnerIds.length === 0 && !value.runnerGroupId) {
    context.addIssue({
      code: "custom",
      path: ["runnerIds"],
      message: "必须且只能选择执行机或执行机组中的一种。",
    });
  }
}

function validateOptionalRunnerSelection(
  value: { runnerIds: string[]; runnerGroupId?: string | undefined },
  context: z.RefinementCtx,
): void {
  if (value.runnerIds.length > 0 && value.runnerGroupId) {
    context.addIssue({
      code: "custom",
      path: ["runnerIds"],
      message: "执行机与执行机组不能同时指定。",
    });
  }
  if (new Set(value.runnerIds).size !== value.runnerIds.length) {
    context.addIssue({
      code: "custom",
      path: ["runnerIds"],
      message: "runnerIds 不能包含重复项。",
    });
  }
}

export const createRunBatchInputSchema = z
  .object({
    suiteId: z.string().min(1).max(128),
    // Overrides belong to this execution snapshot; task configuration remains authoritative.
    delaySeconds: z.number().int().min(0).max(604_800).default(0),
    environmentAddresses: executionEnvironmentIpsSchema.optional(),
    concurrency: caseSuiteConcurrencySchema.optional(),
  })
  .strict();

export type CreateRunBatchInput = z.input<typeof createRunBatchInputSchema>;

export const createWorkbenchRunBatchInputSchema = createRunBatchInputSchema
  .extend({ environmentSourceBatchId: z.string().min(1).max(128).optional() })
  .refine(
    ({ environmentSourceBatchId, environmentAddresses }) =>
      !(environmentSourceBatchId && environmentAddresses),
    {
      path: ["environmentSourceBatchId"],
      message: "只能复用历史批次环境或指定本次执行 IP，不能同时提交。",
    },
  );

export type CreateWorkbenchRunBatchInput = z.input<typeof createWorkbenchRunBatchInputSchema>;

/** Trusted authentication context, supplied by the HTTP boundary rather than the request body. */
export const runBatchCreationAuditSchema = z
  .object({
    actorId: z.string().min(1).max(128),
    actorName: z.string().min(1).max(512),
    requestId: z.string().min(1).max(128),
    publishResult: z.boolean().optional(),
    batchId: z.uuid().optional(),
  })
  .strict();

export type RunBatchCreationAudit = z.infer<typeof runBatchCreationAuditSchema>;

// Internal scheduling scope carried across the Web/Worker boundary.
export const versionCaseExecutionScopeSchema = z.strictObject({
  testStageId: z.string().min(1).max(128),
  expectedDdtCase: z
    .strictObject({ id: z.string().min(1).max(128), kind: ddtCaseKindSchema })
    .optional(),
  audit: runBatchCreationAuditSchema.optional(),
});
export type VersionCaseExecutionScope = z.infer<typeof versionCaseExecutionScopeSchema>;

export const rerunFinalFailuresInputSchema = z
  .object({
    concurrency: caseSuiteConcurrencySchema,
    enableRetryConcurrencyRules: z.boolean().default(true),
    enableRoundRecovery: z.boolean().default(true),
  })
  .strict();

export type RerunFinalFailuresInput = z.input<typeof rerunFinalFailuresInputSchema>;

export const rerunCaseFromAttemptInputSchema = z
  .object({
    environmentIp: z
      .string()
      .trim()
      .max(45)
      .pipe(z.union([z.ipv4(), z.ipv6()]))
      .optional(),
  })
  .strict();

export type RerunCaseFromAttemptInput = z.input<typeof rerunCaseFromAttemptInputSchema>;

export const caseLogRerunConfigurationSchema = z
  .object({
    adapterEnabled: z.boolean(),
    // Existing task snapshots may contain hostnames; only edited values require an IP.
    environmentIp: z.string().max(2_048).nullable(),
  })
  .strict();

export type CaseLogRerunConfiguration = z.infer<typeof caseLogRerunConfigurationSchema>;

export const createSingleCaseRunInputSchema = z
  .object({
    ...executionInputFields,
    artifactPatterns: z
      .array(z.string().min(1).max(256))
      .max(32)
      .default([])
      .transform((): string[] => []),
    adapter: caseSuiteAdapterConfigurationSchema.default({
      enabled: true,
      suiteName: "",
      testName: "",
      environmentAddresses: [],
    }),
  })
  .strict()
  .superRefine((value, context) => {
    validateExecutionInput(value, context);
    if (!value.adapter.suiteName) {
      context.addIssue({
        code: "custom",
        path: ["adapter", "suiteName"],
        message: "必须填写 Suite Name。",
      });
    }
    if (!value.adapter.testName) {
      context.addIssue({
        code: "custom",
        path: ["adapter", "testName"],
        message: "必须填写 Test Name。",
      });
    }
    if (value.adapter.environmentAddresses.length === 0) {
      context.addIssue({
        code: "custom",
        path: ["adapter", "environmentAddresses"],
        message: "必须填写至少一个执行环境 IP 或地址。",
      });
    }
  });

export type CreateSingleCaseRunInput = z.input<typeof createSingleCaseRunInputSchema>;

export const versionCaseEnvironmentIpSchema = z
  .string()
  .trim()
  .pipe(z.union([z.ipv4(), z.ipv6()]));

const versionCaseExecutionFields = {
  environmentIp: versionCaseEnvironmentIpSchema,
  execution: z
    .object({
      ...executionInputFields,
      artifactPatterns: z
        .array(z.string().min(1).max(256))
        .max(32)
        .default([])
        .transform((): string[] => []),
      adapter: z
        .object({
          enabled: caseSuiteAdapterConfigurationSchema.shape.enabled.optional(),
          suiteName: z.string().trim().max(512).optional(),
          testName: z.string().trim().max(512).optional(),
        })
        .strict()
        .optional(),
    })
    .strict()
    .superRefine(validateOptionalRunnerSelection)
    .prefault({}),
};

export const createVersionCaseExecutionSchema = z.union([
  z
    .object({
      ...versionCaseExecutionFields,
      className: z.string().trim().min(1).max(1_024),
    })
    .strict(),
  z
    .object({
      ...versionCaseExecutionFields,
      caseDefinitionId: z.string().min(1).max(128),
    })
    .strict(),
  z
    .object({
      ...versionCaseExecutionFields,
      caseId: z.string().trim().min(1).max(512),
    })
    .strict(),
]);

export type CreateVersionCaseExecutionInput = z.input<typeof createVersionCaseExecutionSchema>;

export type RetryMode = "immediate" | "round";

export const runBatchPreflightBlockerSchema = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{2,127}$/),
  category: z.enum(["parameter", "environment", "runner", "toolchain", "input", "resource"]),
  message: z.string().min(1).max(1_024),
  path: z
    .array(z.union([z.string(), z.number()]))
    .max(16)
    .optional(),
  runnerId: z.string().min(1).max(128).optional(),
  caseDefinitionId: z.string().min(1).max(128).optional(),
  sourceId: z.string().min(1).max(128).optional(),
});

export const runBatchPreflightResultSchema = z.object({
  ready: z.boolean(),
  blockers: z.array(runBatchPreflightBlockerSchema).max(1_024),
});

export type RunBatchPreflightBlocker = z.infer<typeof runBatchPreflightBlockerSchema>;
export type RunBatchPreflightResult = z.infer<typeof runBatchPreflightResultSchema>;
