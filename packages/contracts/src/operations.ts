import { z } from "zod";
import { platformTimeZoneSchema } from "./platform";

const identifierSchema = z.string().trim().min(1).max(128);
const permissionSchema = z.string().trim().min(1).max(128);

export const serviceAccountSchema = z.object({
  id: identifierSchema,
  name: z.string().min(1).max(120),
  description: z.string().max(500),
  status: z.enum(["active", "disabled"]),
  systemPermissions: z.array(permissionSchema).max(128),
  projectPermissions: z.record(identifierSchema, z.array(permissionSchema).max(128)),
  createdBy: identifierSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  revision: z.number().int().positive(),
});

const serviceAccountNameSchema = z.string().trim().min(1).max(120);
const serviceAccountDescriptionSchema = z.string().trim().max(500);
const serviceAccountSystemPermissionsSchema = z.array(permissionSchema).max(128);
const serviceAccountProjectPermissionsSchema = z
  .record(identifierSchema, z.array(permissionSchema).max(128))
  .refine((value) => Object.keys(value).length <= 100, "项目权限最多覆盖 100 个项目。");

export const createServiceAccountInputSchema = z.object({
  name: serviceAccountNameSchema,
  description: serviceAccountDescriptionSchema.default(""),
  systemPermissions: serviceAccountSystemPermissionsSchema.default([]),
  projectPermissions: serviceAccountProjectPermissionsSchema.default({}),
});

// Do not derive this schema with partial(): Zod preserves defaults through
// partial fields, which would turn a status-only update into an instruction to
// clear every permission assignment.
export const updateServiceAccountInputSchema = z.object({
  name: serviceAccountNameSchema.optional(),
  description: serviceAccountDescriptionSchema.optional(),
  systemPermissions: serviceAccountSystemPermissionsSchema.optional(),
  projectPermissions: serviceAccountProjectPermissionsSchema.optional(),
  status: z.enum(["active", "disabled"]).optional(),
  expectedRevision: z.number().int().positive(),
});

export const deleteServiceAccountInputSchema = z.object({
  expectedRevision: z.number().int().positive(),
});

export const apiTokenSchema = z.object({
  id: identifierSchema,
  serviceAccountId: identifierSchema,
  name: z.string().min(1).max(120),
  prefix: z.string().min(4).max(32),
  scopes: z.array(permissionSchema).max(128),
  expiresAt: z.string().datetime(),
  lastUsedAt: z.string().datetime().optional(),
  revokedAt: z.string().datetime().optional(),
  createdAt: z.string().datetime(),
});

export const issueApiTokenInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  scopes: z.array(permissionSchema).min(1).max(128),
  expiresAt: z.string().datetime(),
});

export const issuedApiTokenSchema = apiTokenSchema.extend({
  token: z.string().min(32).max(512),
});

export const caseSuiteScheduleSchema = z.object({
  id: identifierSchema,
  suiteId: identifierSchema,
  projectId: identifierSchema,
  cronExpression: z.string().min(9).max(120),
  timeZone: z.string().min(1).max(100),
  missedRunPolicy: z.enum(["skip", "run-once"]),
  enabled: z.boolean(),
  nextTriggerAt: z.string().datetime(),
  lastTriggerAt: z.string().datetime().optional(),
  lastTriggerStatus: z.enum(["created", "skipped", "failed"]).optional(),
  lastBatchId: identifierSchema.optional(),
  revision: z.number().int().positive(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const upsertCaseSuiteScheduleInputSchema = z.object({
  cronExpression: z.string().trim().min(9).max(120),
  timeZone: z.string().trim().min(1).max(100),
  missedRunPolicy: z.enum(["skip", "run-once"]),
  enabled: z.boolean().default(true),
  expectedRevision: z.number().int().positive().optional(),
});

export const notificationSchema = z.object({
  id: identifierSchema,
  userId: identifierSchema,
  projectId: identifierSchema.optional(),
  kind: z.string().min(1).max(80),
  severity: z.enum(["info", "warning", "critical"]),
  title: z.string().min(1).max(160),
  message: z.string().min(1).max(2_000),
  resourceType: z.string().max(80).optional(),
  resourceId: identifierSchema.optional(),
  readAt: z.string().datetime().optional(),
  createdAt: z.string().datetime(),
});

export const notificationListQuerySchema = z.object({
  unreadOnly: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const unreadNotificationCountSchema = z.object({
  count: z.number().int().nonnegative(),
});

export const retentionCategorySchema = z.enum([
  "execution",
  "log",
  "artifact",
  "source",
  "analytics",
  "audit",
  "session",
  "queue",
]);

export const retentionPolicySchema = z.object({
  category: retentionCategorySchema,
  retentionDays: z.number().int().positive(),
  minimumDays: z.number().int().positive(),
  maximumDays: z.number().int().positive(),
  updatedBy: identifierSchema.optional(),
  updatedAt: z.string().datetime(),
  revision: z.number().int().positive(),
});

export const updateRetentionPolicyInputSchema = z.object({
  retentionDays: z.number().int().positive(),
  expectedRevision: z.number().int().positive(),
});

export const retentionPreviewSchema = z.object({
  category: retentionCategorySchema,
  cutoffAt: z.string().datetime(),
  policyRevision: z.number().int().positive().optional(),
  generatedAt: z.string().datetime().optional(),
  eligibleRecords: z.number().int().nonnegative(),
  eligibleBytes: z.number().int().nonnegative(),
});

export const executeRetentionInputSchema = z.object({
  confirmation: retentionCategorySchema,
  expectedRevision: z.number().int().positive().optional(),
  previewCutoffAt: z.string().datetime().optional(),
  limit: z.number().int().min(1).max(1_000).default(1_000),
});

export const retentionExecutionResultSchema = z.object({
  category: retentionCategorySchema,
  deletedRecords: z.number().int().nonnegative(),
  queuedObjectDeletes: z.number().int().nonnegative(),
  completedObjectDeletes: z.number().int().nonnegative(),
});

export const analyticsFilterSchema = z.object({
  projectId: identifierSchema.optional(),
  projectVersionId: identifierSchema.optional(),
  testStageId: identifierSchema.optional(),
  suiteId: identifierSchema.optional(),
  caseDefinitionId: identifierSchema.optional(),
  runnerId: identifierSchema.optional(),
  outcome: z.enum(["succeeded", "failed", "cancelled", "timed_out"]).optional(),
  failureSignature: z.string().max(256).optional(),
  tag: z.string().trim().min(1).max(128).optional(),
  completedAfter: z.string().datetime().optional(),
  completedBefore: z.string().datetime().optional(),
  timeZone: platformTimeZoneSchema.optional(),
});

const analyticsBatchSnapshotSchema = z.object({
  batchId: identifierSchema,
  sequenceNumber: z.number().int().positive(),
  projectId: identifierSchema,
  suiteId: identifierSchema,
  suiteVersion: z.number().int().positive(),
  selectedRunnerIds: z.array(identifierSchema),
  caseCount: z.number().int().nonnegative(),
});

export const analyticsBatchComparisonSchema = z.object({
  left: analyticsBatchSnapshotSchema,
  right: analyticsBatchSnapshotSchema,
  commonCaseCount: z.number().int().nonnegative(),
  onlyLeftCaseCount: z.number().int().nonnegative(),
  onlyRightCaseCount: z.number().int().nonnegative(),
  comparableScope: z.boolean(),
  cases: z.array(
    z.object({
      caseDefinitionId: identifierSchema,
      displayName: z.string(),
      className: z.string(),
      leftVersion: z.number().int().positive().optional(),
      rightVersion: z.number().int().positive().optional(),
      leftOutcome: z.string().optional(),
      rightOutcome: z.string().optional(),
      leftAttemptId: identifierSchema.optional(),
      rightAttemptId: identifierSchema.optional(),
      leftAttemptNumber: z.number().int().positive().optional(),
      rightAttemptNumber: z.number().int().positive().optional(),
      leftDurationMs: z.number().int().nonnegative().optional(),
      rightDurationMs: z.number().int().nonnegative().optional(),
      durationDeltaMs: z.number().int().optional(),
    }),
  ),
});

const analyticsDimensionSchema = z.object({
  id: identifierSchema,
  count: z.number().int().nonnegative(),
});

export const analyticsSummarySchema = z.object({
  sampleCount: z.number().int().nonnegative(),
  sampling: z
    .object({
      strategy: z.literal("latest"),
      limit: z.number().int().positive(),
    })
    .optional(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  successRate: z.number().min(0).max(1),
  failureRate: z.number().min(0).max(1),
  skippedRate: z.number().min(0).max(1),
  durationP50Ms: z.number().int().nonnegative().optional(),
  durationP95Ms: z.number().int().nonnegative().optional(),
  generatedAt: z.string().datetime(),
  dimensions: z.object({
    projects: z.array(analyticsDimensionSchema),
    suites: z.array(analyticsDimensionSchema),
    runners: z.array(analyticsDimensionSchema),
    outcomes: z.array(analyticsDimensionSchema),
  }),
  trend: z.array(
    z.object({
      bucket: z.string().datetime(),
      total: z.number().int().nonnegative(),
      passed: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      skipped: z.number().int().nonnegative(),
    }),
  ),
  failures: z.array(
    z.object({
      signature: z.string(),
      description: z.string().min(1).max(4_096),
      resultCode: z.string().optional(),
      count: z.number().int().positive(),
      lastSeenAt: z.string().datetime(),
    }),
  ),
  flakyCases: z.array(
    z.object({
      caseDefinitionId: identifierSchema,
      displayName: z.string().min(1).max(240),
      samples: z.number().int().positive(),
      passed: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      confidence: z.number().min(0).max(1),
    }),
  ),
});

export const dashboardSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  projectId: identifierSchema,
  projectVersionId: identifierSchema,
  timeZone: platformTimeZoneSchema,
  catalog: z.object({
    sourceCount: z.number().int().nonnegative(),
    caseCount: z.number().int().nonnegative(),
    methodCount: z.number().int().nonnegative(),
    enabledMethodCount: z.number().int().nonnegative(),
  }),
  currentAnalytics: analyticsSummarySchema,
  previousAnalytics: analyticsSummarySchema,
  refreshedAt: z.string().datetime(),
});

export const analyticsExportFormatSchema = z.enum(["csv", "json"]);

export const analyticsExportJobSchema = z.object({
  id: identifierSchema,
  requestedBy: identifierSchema,
  filter: analyticsFilterSchema,
  format: analyticsExportFormatSchema,
  status: z.enum(["queued", "running", "succeeded", "failed", "cancel_requested", "cancelled"]),
  progressPercent: z.number().int().min(0).max(100),
  rowCount: z.number().int().nonnegative().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  fileName: z.string().min(1).max(240).optional(),
  errorCode: z.string().min(1).max(128).optional(),
  errorSummary: z.string().min(1).max(1_000).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  startedAt: z.string().datetime().optional(),
  finishedAt: z.string().datetime().optional(),
});

export const createAnalyticsExportInputSchema = z.object({
  filter: analyticsFilterSchema.default({}),
  format: analyticsExportFormatSchema.default("csv"),
});

export const globalSearchQuerySchema = z.object({
  query: z.string().trim().min(2).max(120),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const globalSearchResultSchema = z.object({
  items: z.array(
    z.object({
      kind: z.enum(["case", "suite", "batch", "run", "runner"]),
      id: identifierSchema,
      projectId: identifierSchema.optional(),
      title: z.string().min(1).max(240),
      subtitle: z.string().max(500),
      href: z.string().startsWith("/"),
    }),
  ),
});

const diagnosticDependencySchema = z.object({
  ready: z.boolean(),
  detail: z.string(),
  provider: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});

export const systemDiagnosticSchema = z.object({
  build: z
    .object({
      kind: z.enum(["release", "development"]),
      revision: z.string().optional(),
      createdAt: z.string().datetime().optional(),
    })
    .optional(),
  information: z
    .object({
      traffic: z.object({
        requests: z.number().int().nonnegative(),
        clientErrors: z.number().int().nonnegative(),
        serverErrors: z.number().int().nonnegative(),
        meanDurationMs: z.number().nonnegative(),
        sample: z
          .object({
            sampledAt: z.string().datetime(),
            cpuUtilizationPercent: z.number().min(0).max(100),
            eventLoopDelayMs: z.number().nonnegative(),
          })
          .optional(),
      }),
      execution: z.object({
        workerConcurrency: z.number().int().positive(),
        caseTimeoutSeconds: z.number().int().positive(),
        projectMaximumConcurrency: z.number().int().positive(),
        memoryAdmissionMode: z.enum(["reserved", "threshold", "disabled"]),
        maximumCpuPercent: z.number(),
        maximumMemoryPercent: z.number(),
      }),
    })
    .optional(),
  runtime: z
    .object({
      nodeId: z.string(),
      hostname: z.string(),
      distributed: z.boolean(),
      nodeVersion: z.string(),
      platform: z.string(),
      architecture: z.string(),
      uptimeSeconds: z.number().int().nonnegative(),
      processId: z.number().int().positive().optional(),
      v8Version: z.string().max(100).optional(),
      heapTotalBytes: z.number().int().nonnegative().optional(),
      externalMemoryBytes: z.number().int().nonnegative().optional(),
      arrayBuffersBytes: z.number().int().nonnegative().optional(),
      cpuCapacity: z.number().positive(),
      memoryCapacityBytes: z.number().int().positive(),
      availableMemoryBytes: z.number().int().nonnegative(),
      processRssBytes: z.number().int().nonnegative(),
      heapUsedBytes: z.number().int().nonnegative(),
      heapLimitBytes: z.number().int().positive(),
      backgroundAllowed: z.boolean(),
    })
    .optional(),
  queueDepth: z
    .object({
      available: z.number().int().nonnegative(),
      leased: z.number().int().nonnegative(),
      deadLetter: z.number().int().nonnegative(),
    })
    .optional(),
  clock: z
    .object({
      source: z.enum(["local", "postgres"]),
      state: z.enum(["synchronized", "holdover", "unavailable"]),
      lastSynchronizedAt: z.string().datetime().nullable(),
      sampleAgeMs: z.number().int().nonnegative().nullable(),
      hostOffsetMs: z.number().int(),
    })
    .optional(),
  generatedAt: z.string().datetime(),
  mode: z.enum(["lite", "full"]),
  version: z.string().min(1),
  configurationRevision: z.number().int().positive(),
  database: diagnosticDependencySchema,
  objectStore: diagnosticDependencySchema,
  queue: diagnosticDependencySchema,
  deadLetters: z.array(
    z.object({
      messageId: z.string().min(1).max(128),
      runId: z.string().min(1).max(128),
      kind: z.string().min(1).max(64),
      deliveryAttempts: z.number().int().nonnegative(),
      errorCode: z.string().min(1).max(128),
      errorSummary: z.string().max(2_048),
      failedAt: z.string().datetime(),
    }),
  ),
  cache: diagnosticDependencySchema,
  dataDisk: z
    .object({
      capacityBytes: z.number().int().positive(),
      availableBytes: z.number().int().nonnegative(),
      usedPercent: z.number().min(0).max(100),
      status: z.enum(["ok", "warning", "critical"]),
    })
    .optional(),
  recentErrors: z.array(
    z.object({ timestamp: z.string().datetime(), code: z.string(), summary: z.string() }),
  ),
});

export const storageInventoryCategorySchema = z.enum([
  "database",
  "execution-log",
  "jdk",
  "dependency",
  "case-source",
  "ddt-import",
  "artifact",
  "analytics-export",
  "configuration",
  "temporary",
  "other",
]);

export const storageInventoryLocationSchema = z.enum([
  "data-directory",
  "object-store",
  "external-reference",
]);

export const runtimeAssetUsageQuerySchema = z.object({
  runtimeAssetId: z.string().min(1).max(128),
  cursor: z.string().min(1).max(300).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const runtimeAssetUsageSchema = z.object({
  referenceId: z.string().min(1).max(300),
  projectId: z.string().min(1).max(128),
  projectName: z.string().min(1),
  projectArchived: z.boolean(),
  projectVersionId: z.string().min(1).max(128).optional(),
  projectVersionName: z.string().min(1).optional(),
  versionStatus: z.enum(["active", "archived"]).optional(),
  batch: z
    .object({
      id: identifierSchema,
      name: z.string().min(1),
      sequenceNumber: z.number().int().nonnegative(),
      status: z.enum(["queued", "dispatching", "scheduled", "running"]),
      pauseRequestedAt: z.string().optional(),
      terminationRequestedAt: z.string().optional(),
    })
    .optional(),
});

export const runtimeAssetUsagePageSchema = z.object({
  items: z.array(runtimeAssetUsageSchema).max(100),
  nextCursor: z.string().min(1).max(300).optional(),
});

export type RuntimeAssetUsageQuery = z.infer<typeof runtimeAssetUsageQuerySchema>;
export type RuntimeAssetUsage = z.infer<typeof runtimeAssetUsageSchema>;
export type RuntimeAssetUsagePage = z.infer<typeof runtimeAssetUsagePageSchema>;

export const storageInventoryItemSchema = z.object({
  id: z.string().min(1).max(8_192),
  category: storageInventoryCategorySchema,
  location: storageInventoryLocationSchema,
  name: z.string().min(1).max(512),
  logicalPath: z.string().min(1).max(8_192),
  storagePath: z.string().min(1).max(8_192),
  sizeBytes: z.number().int().nonnegative(),
  allocatedBytes: z.number().int().nonnegative(),
  createdAt: z.string().datetime().optional(),
  modifiedAt: z.string().datetime().optional(),
  runBatchId: z.string().min(1).max(128).optional(),
  runBatchSequenceNumber: z.number().int().positive().optional(),
  projectId: z.string().min(1).max(128).optional(),
  runtimeAssetId: z.string().min(1).max(128).optional(),
  detail: z.string().max(500).optional(),
});

const storageObjectPrefixSchema = z
  .string()
  .max(1024)
  .refine(
    (prefix) =>
      prefix === "" ||
      (prefix.endsWith("/") &&
        !prefix.includes("..") &&
        !prefix.includes("\\") &&
        !prefix.startsWith("/") &&
        !prefix.includes("//")),
    "对象目录前缀无效。",
  );

export const storageObjectDirectoryQuerySchema = z.object({
  prefix: storageObjectPrefixSchema.default(""),
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(100),
  category: storageInventoryCategorySchema.optional(),
  query: z.string().trim().max(240).optional(),
});

export const storageObjectDirectoryPageSchema = z.object({
  prefixes: z.array(storageObjectPrefixSchema.min(1)).max(100),
  items: z.array(storageInventoryItemSchema).max(100),
  nextCursor: z.string().min(1).max(4096).optional(),
});

export type StorageObjectDirectoryQuery = z.infer<typeof storageObjectDirectoryQuerySchema>;
export type StorageObjectDirectoryPage = z.infer<typeof storageObjectDirectoryPageSchema>;

export const deleteStorageRuntimeAssetInputSchema = z.object({
  runtimeAssetId: z.string().min(1).max(128),
});

export const deleteStorageRuntimeAssetsInputSchema = z.object({
  runtimeAssetIds: z
    .array(z.string().min(1).max(128))
    .min(1)
    .max(100)
    .refine((values) => new Set(values).size === values.length, {
      message: "运行时资源编号不能重复。",
    }),
});

const runtimeAssetCleanupContinuationSchema = z.object({
  afterId: z.string().min(1).max(128),
  createdBefore: z.iso.datetime(),
});

export const cleanupUnusedRuntimeAssetsInputSchema = z.object({
  cleanupUnused: z.literal(true),
  continuation: runtimeAssetCleanupContinuationSchema.optional(),
});

export type CleanupUnusedRuntimeAssetsInput = z.infer<typeof cleanupUnusedRuntimeAssetsInputSchema>;

export const deleteStorageRuntimeAssetResultSchema = z.object({
  runtimeAssetId: z.string().min(1).max(128),
  projectId: z.string().min(1).max(128),
  category: z.enum(["jdk", "dependency"]),
  sourceType: z.enum(["upload", "url"]),
  fileName: z.string().min(1).max(512),
  deletedBytes: z.number().int().nonnegative(),
});

export const deleteStorageRuntimeAssetsResultSchema = z.object({
  deleted: z.array(deleteStorageRuntimeAssetResultSchema),
  failures: z.array(
    z.object({
      runtimeAssetId: z.string().min(1).max(128),
      code: z.string().min(1).max(128),
      message: z.string().min(1).max(2_000),
    }),
  ),
  deletedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  deletedBytes: z.number().int().nonnegative(),
});

export const cleanupUnusedRuntimeAssetsResultSchema = deleteStorageRuntimeAssetsResultSchema.extend(
  {
    inspectedCount: z.number().int().nonnegative(),
    retainedCount: z.number().int().nonnegative(),
    continuation: runtimeAssetCleanupContinuationSchema.optional(),
  },
);

export const storageInventorySummarySchema = z.object({
  objectFileCount: z.number().int().nonnegative().optional(),
  objectLogicalBytes: z.number().int().nonnegative().optional(),
  generatedAt: z.string().datetime(),
  dataDirectory: z.string().min(1).max(8_192),
  objectStore: z.enum(["local", "minio"]),
  objectStoreRoot: z.string().min(1).max(8_192),
  fileCount: z.number().int().nonnegative(),
  logicalBytes: z.number().int().nonnegative(),
  allocatedBytes: z.number().int().nonnegative(),
  externalReferenceCount: z.number().int().nonnegative(),
  externalReferenceBytes: z.number().int().nonnegative(),
  categories: z.array(
    z.object({
      category: storageInventoryCategorySchema,
      fileCount: z.number().int().nonnegative(),
      logicalBytes: z.number().int().nonnegative(),
      allocatedBytes: z.number().int().nonnegative(),
    }),
  ),
});

export const storageInventoryPageSchema = z.object({
  nodeId: z.string().uuid().optional(),
  generation: z.string().uuid().optional(),
  snapshotState: z.enum(["pending", "ready", "stale", "failed"]).optional(),
  items: z.array(storageInventoryItemSchema),
  nextCursor: z.string().min(1).max(16_384).optional(),
  summary: storageInventorySummarySchema,
});

export type ServiceAccount = z.infer<typeof serviceAccountSchema>;
export type CreateServiceAccountInput = z.infer<typeof createServiceAccountInputSchema>;
export type UpdateServiceAccountInput = z.infer<typeof updateServiceAccountInputSchema>;
export type ApiToken = z.infer<typeof apiTokenSchema>;
export type IssuedApiToken = z.infer<typeof issuedApiTokenSchema>;
export type IssueApiTokenInput = z.infer<typeof issueApiTokenInputSchema>;
export type CaseSuiteSchedule = z.infer<typeof caseSuiteScheduleSchema>;
export type UpsertCaseSuiteScheduleInput = z.infer<typeof upsertCaseSuiteScheduleInputSchema>;
export type Notification = z.infer<typeof notificationSchema>;
export type RetentionCategory = z.infer<typeof retentionCategorySchema>;
export type RetentionPolicy = z.infer<typeof retentionPolicySchema>;
export type RetentionPreview = z.infer<typeof retentionPreviewSchema>;
export type RetentionExecutionResult = z.infer<typeof retentionExecutionResultSchema>;
export type AnalyticsFilter = z.infer<typeof analyticsFilterSchema>;
export type AnalyticsSummary = z.infer<typeof analyticsSummarySchema>;
export type DashboardSnapshot = z.infer<typeof dashboardSnapshotSchema>;
export type AnalyticsBatchComparison = z.infer<typeof analyticsBatchComparisonSchema>;
export type AnalyticsExportFormat = z.infer<typeof analyticsExportFormatSchema>;
export type AnalyticsExportJob = z.infer<typeof analyticsExportJobSchema>;
export type CreateAnalyticsExportInput = z.infer<typeof createAnalyticsExportInputSchema>;
export type GlobalSearchResult = z.infer<typeof globalSearchResultSchema>;
export type SystemDiagnostic = z.infer<typeof systemDiagnosticSchema>;
export type StorageInventoryCategory = z.infer<typeof storageInventoryCategorySchema>;
export type StorageInventoryLocation = z.infer<typeof storageInventoryLocationSchema>;
export type StorageInventoryItem = z.infer<typeof storageInventoryItemSchema>;
export type StorageInventorySummary = z.infer<typeof storageInventorySummarySchema>;
export type StorageInventoryPage = z.infer<typeof storageInventoryPageSchema>;
export type DeleteStorageRuntimeAssetResult = z.infer<typeof deleteStorageRuntimeAssetResultSchema>;
export type DeleteStorageRuntimeAssetsResult = z.infer<
  typeof deleteStorageRuntimeAssetsResultSchema
>;
