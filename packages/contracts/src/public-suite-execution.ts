import { z } from "zod";
import { caseSuiteAdapterConfigurationSchema, executionEnvironmentIpsSchema } from "./management";
import { createRunBatchInputSchema } from "./scheduling";

export const publicSuiteEnvironmentAddressesSchema = executionEnvironmentIpsSchema;

export const publicSuiteAliasSuffixSchema = z
  .string()
  .trim()
  .transform((suffix) => suffix.normalize("NFC").toLocaleLowerCase("en-US"))
  .pipe(
    z
      .string()
      .min(1)
      .max(64)
      .regex(
        /^[\p{L}\p{N}](?:[\p{L}\p{N}_-]*[\p{L}\p{N}])?$/u,
        "后缀使用文字、数字、短横线或下划线，首尾为文字或数字。",
      ),
  );

const aliasRevisionSchema = z.number().int().positive();
export const publicSuiteAliasBindingSchema = z
  .object({ suffix: publicSuiteAliasSuffixSchema, revision: aliasRevisionSchema })
  .strict();

export const publishPublicSuiteLinkSchema = z
  .object({
    suffix: publicSuiteAliasSuffixSchema.optional(),
    expectedRevision: aliasRevisionSchema.optional(),
  })
  .strict()
  .refine((input) => input.expectedRevision === undefined || input.suffix !== undefined);

export const revokePublicSuiteLinkSchema = z
  .object({ alias: publicSuiteAliasBindingSchema.optional() })
  .strict();

export const publicSuiteAliasMoveSchema = z.object({
  revision: aliasRevisionSchema,
  taskName: z.string(),
  versionName: z.string(),
});

export const publicSuiteCustomLinkSchema = publicSuiteAliasBindingSchema.extend({ url: z.url() });

export const executionActorSchema = z
  .object({
    id: z.string().min(1).max(128),
    username: z.string().min(1).max(256),
    source: z.enum(["local", "ldap"]),
  })
  .strict();

export const publicSuiteEnvironmentChangeSchema = z
  .object({
    addresses: publicSuiteEnvironmentAddressesSchema.nullable(),
    modifiedBy: executionActorSchema,
    modifiedAt: z.iso.datetime(),
  })
  .strict();

export const publicSuiteEnvironmentStateSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    revision: z.number().int().nonnegative(),
    change: publicSuiteEnvironmentChangeSchema.nullable(),
  })
  .strict();

export const changePublicSuiteEnvironmentSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    addresses: publicSuiteEnvironmentAddressesSchema.nullable(),
  })
  .strict();

export const publicSuiteExecutionContextSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    publisher: executionActorSchema,
    initiator: executionActorSchema,
    requestKey: z.uuid(),
    alias: publicSuiteAliasBindingSchema.optional(),
    environmentAddresses: publicSuiteEnvironmentAddressesSchema.optional(),
    environmentRevision: z.number().int().nonnegative().optional(),
    environmentChange: publicSuiteEnvironmentChangeSchema.nullable().optional(),
  })
  .strict();

export const storedExecutionActorSchema = executionActorSchema.extend({
  schemaVersion: z.literal(1).default(1),
});

export const publicSuiteExecutionResultSchema = z
  .object({
    batchId: z.string().min(1),
    progressPath: z.string().startsWith("/Execution?BatchId=").max(512),
  })
  .strict();

export const startPublicSuiteExecutionSchema = z
  .object({
    requestKey: z.uuid(),
    delaySeconds: createRunBatchInputSchema.shape.delaySeconds,
    environmentAddresses: publicSuiteEnvironmentAddressesSchema.optional(),
    environmentRevision: z.number().int().nonnegative().optional(),
    concurrency: createRunBatchInputSchema.shape.concurrency,
  })
  .strict();

export const PUBLIC_SUITE_NO_ENVIRONMENT_CONFIRMATION = "未配置环境 IP";

export const publicSuiteTerminationConfirmationSchema = z
  .object({
    initiatorUsername: z.string().trim().min(1).max(256),
    environmentAddresses: caseSuiteAdapterConfigurationSchema.shape.environmentAddresses,
    noEnvironmentConfirmation: z.string().trim().max(64).optional(),
  })
  .strict();

export const terminatePublicSuiteExecutionSchema = z
  .object({
    confirmation: publicSuiteTerminationConfirmationSchema.optional(),
  })
  .strict();

export const publicSuiteLinkQuerySchema = z
  .object({
    PublisherId: z.string().min(1).max(128),
    Suffix: publicSuiteAliasSuffixSchema.optional(),
    LinkRevision: z.coerce.number().int().positive().optional(),
  })
  .strict()
  .refine(({ Suffix, LinkRevision }) => (Suffix === undefined) === (LinkRevision === undefined))
  .transform(({ PublisherId, Suffix, LinkRevision }) => ({
    PublisherId,
    ...(Suffix && LinkRevision ? { alias: { suffix: Suffix, revision: LinkRevision } } : {}),
  }));

export const publicSuiteBatchSchema = z.object({
  id: z.string().min(1),
  sequenceNumber: z.number().int().nonnegative(),
  status: z.enum([
    "queued",
    "dispatching",
    "scheduled",
    "running",
    "succeeded",
    "failed",
    "cancelled",
  ]),
  totalRuns: z.number().int().nonnegative(),
  currentRound: z.number().int().positive(),
  requestedBy: z.string().nullable(),
  initiator: executionActorSchema.nullable().default(null),
  publisher: z.string().nullable(),
  terminatedBy: z.string().nullable(),
  pauseRequestedAt: z.string().nullable().optional(),
  terminationRequestedAt: z.string().nullable(),
  scheduledFor: z.string(),
  createdAt: z.string(),
  publicExecution: z.boolean(),
  progressPath: z.string().nullable(),
  environmentAddresses: caseSuiteAdapterConfigurationSchema.shape.environmentAddresses,
});

export const publicSuiteViewSchema = z.object({
  suiteId: z.string(),
  alias: publicSuiteAliasBindingSchema.optional(),
  name: z.string(),
  description: z.string(),
  projectName: z.string(),
  versionName: z.string(),
  caseCount: z.number().int().nonnegative(),
  concurrency: z.number().int().positive(),
  retryLimit: z.number().int().nonnegative(),
  unlimitedRetries: z.boolean().optional(),
  adapterEnabled: z
    .boolean()
    .default(true)
    .transform((): boolean => true),
  environmentAddresses: caseSuiteAdapterConfigurationSchema.shape.environmentAddresses,
  environment: publicSuiteEnvironmentStateSchema.default({
    schemaVersion: 1,
    revision: 0,
    change: null,
  }),
  publisher: executionActorSchema,
  executable: z.boolean(),
  unavailableReason: z.string().nullable(),
  active: z.array(publicSuiteBatchSchema).max(10),
  recent: z.array(publicSuiteBatchSchema).max(5),
  generatedAt: z.iso.datetime(),
});

export function publicSuiteExecutionPath(suiteId: string, publisherId: string): string {
  return `/RunTask?${new URLSearchParams({ SuiteId: suiteId, PublisherId: publisherId })}`;
}

export function publicSuiteAliasPath(projectId: string, suffix: string): string {
  return `/RunTask/${encodeURIComponent(projectId)}/${encodeURIComponent(suffix)}`;
}

export function publicSuiteLinkParameters(publisherId: string, alias?: PublicSuiteAliasBinding) {
  return new URLSearchParams({
    PublisherId: publisherId,
    ...(alias ? { Suffix: alias.suffix, LinkRevision: String(alias.revision) } : {}),
  });
}

export type PublicSuiteAliasBinding = z.infer<typeof publicSuiteAliasBindingSchema>;
export type PublicSuiteCustomLink = z.infer<typeof publicSuiteCustomLinkSchema>;
export type ExecutionActor = z.infer<typeof executionActorSchema>;
export type PublicSuiteExecutionContext = z.input<typeof publicSuiteExecutionContextSchema>;
export type StartPublicSuiteExecution = z.input<typeof startPublicSuiteExecutionSchema>;
export type PublicSuiteBatch = z.infer<typeof publicSuiteBatchSchema>;
export type PublicSuiteView = z.infer<typeof publicSuiteViewSchema>;

export type PublicSuiteEnvironmentState = z.infer<typeof publicSuiteEnvironmentStateSchema>;
export type ChangePublicSuiteEnvironment = z.infer<typeof changePublicSuiteEnvironmentSchema>;

export type PublicSuiteTerminationConfirmation = z.infer<
  typeof publicSuiteTerminationConfirmationSchema
>;
