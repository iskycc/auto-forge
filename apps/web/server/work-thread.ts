import { LogArchiveWorker } from "@autoforge/db/log-archive-worker";
import {
  ArchivedAttemptLogStore,
  SqliteLogArchiveRepository,
  type AsyncAttemptLogStore,
} from "@autoforge/db/sqlite";
import { PostgresLogArchiveRepository } from "@autoforge/db/postgres";
import { publicSuiteExecutionContextSchema, executionActorSchema } from "@autoforge/contracts";
import { AesGcmSecretCipher } from "../src/lib/secret-cipher-core";
import { runtimeDiagnosticContext } from "@autoforge/contracts/runtime-diagnostics";
import { createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  CaseSourceService,
  CaseSuiteService,
  VersionInitializationService,
  ProjectVersionCopyService,
  authorizeVersionCopyActor,
  CaseDefinitionService,
  PlatformOperationsService,
  DdtImportService,
  DdtCaseService,
  DdtScopeClearService,
  ImportTestNgJarService,
  ReadModelSnapshotService,
  searchDdtValues,
  applyDdtValueReplacement,
  previewDdtValueReplacement,
  inheritDdtCases,
} from "@autoforge/application";
import {
  jobEnvelopeSchema,
  createWorkbenchRunBatchInputSchema,
  runBatchCreationAuditSchema,
  createSingleCaseRunInputSchema,
  createVersionCaseExecutionSchema,
  versionCaseExecutionScopeSchema,
  rerunCaseFromAttemptInputSchema,
  ddtScopeSchema,
  DDT_VALUE_REPLACEMENT_DEFERRED,
  ddtValueReplacementWorkSchema,
  ddtRecyclePurgeInputSchema,
  ddtScopeClearInputSchema,
  ddtValueSearchInputSchema,
  inheritDdtCasesInputSchema,
  inheritTestNgCasesInputSchema,
  versionInitializationInputSchema,
} from "@autoforge/contracts";
import { z } from "zod";
import {
  MAXIMUM_DDT_IMPORT_QUANTITY_LIMIT,
  PlatformConfigurationStore,
} from "@autoforge/platform-config";
import {
  javaSourceReferenceSchema,
  ddtCaseKindSchema,
  ddtJourneyCaseIdSourceSchema,
  ddtImportColumnResolutionSchema,
} from "@autoforge/contracts";
import { parentPort, workerData } from "node:worker_threads";

import type {
  ManagedPlatformClock,
  IdentityAccessRepository,
  CaseCatalogRepository,
  CaseSuiteRepository,
  ExecutionControlRepository,
  JarObjectStorePort,
  ProjectStructureRepository,
  RunBatchRepository,
  RunnerGroupRepository,
  RunnerRepository,
} from "@autoforge/application";
import { buildAttemptCompletionEvents, RunBatchSchedulingService } from "@autoforge/application";
import {
  createLocalClock,
  SqliteDdtRepository,
  SqliteDdtDebugRepository,
  SqliteReadModelSnapshotRepository,
  SqlitePlatformOperationsRepository,
  createAttemptLogStore,
  readOnlyLegacyAttemptLogs,
  isolatedThreadLogCompression,
  SqliteCaseCatalogRepository,
  SqliteIdentityAccessRepository,
  SqliteCaseSuiteRepository,
  SqliteExecutionControlRepository,
  SqliteProjectStructureRepository,
  SqliteProjectVersionCopyRepository,
  VersionCopyArchive,
  SqliteRunBatchRepository,
  SqliteRunnerGroupRepository,
  SqliteRunnerRepository,
  createSqliteDatabase,
  type AttemptLogStore,
  type SqliteDatabaseHandle,
} from "@autoforge/db/sqlite";
import {
  createPostgresDatabase,
  PostgresDdtRepository,
  PostgresDdtDebugRepository,
  PostgresReadModelSnapshotRepository,
  PostgresPlatformOperationsRepository,
  createPostgresClock,
  NodeAttemptLogStore,
  PostgresLogDatabaseRepository,
  PostgresLogExpiryCleanup,
  PostgresTemporaryObjectCleanup,
  logStoragePlatformId,
  PostgresLogWriteAdmission,
  PostgresRoutedAttemptLogStore,
  createNodeLogTransport,
  PostgresCaseCatalogRepository,
  PostgresIdentityAccessRepository,
  PostgresCaseSuiteRepository,
  PostgresExecutionControlRepository,
  PostgresProjectStructureRepository,
  PostgresProjectVersionCopyRepository,
  PostgresRunBatchRepository,
  PostgresRunnerGroupRepository,
  PostgresRunnerRepository,
  type PostgresDatabaseHandle,
} from "@autoforge/db/postgres";
import { DomainError, isDomainError } from "@autoforge/domain";
import { uuidV7 } from "@autoforge/ids";
import { LocalObjectStore } from "@autoforge/object-store/local";
import { MinioObjectStore } from "@autoforge/object-store/minio";

import type {
  WorkRequest,
  WorkResponse,
  WorkTask,
  WorkThreadConfiguration,
  CancelWorkRequest,
} from "./work-protocol.ts";

const port = parentPort;
if (!port) throw new Error("Work thread requires a parent port.");
const runInitiatorSchema = z
  .object({
    username: z.string().min(1).max(256),
    source: z.enum(["local", "ldap"]),
  })
  .strict();
const configuration = workerData as WorkThreadConfiguration;
const platformConfigurationStore = new PlatformConfigurationStore(configuration.dataDirectory);

// 两个模式共享线程骨架，基础设施句柄按模式延迟构建：Full 线程不会打开
// SQLite 主库，Lite 线程不会创建 PostgreSQL 连接池。
let liteDatabase: SqliteDatabaseHandle | undefined;
let postgresDatabase: PostgresDatabaseHandle | undefined;
let scheduler: RunBatchSchedulingService | undefined;
let attemptLogs: AttemptLogStore | undefined;
let nodeLogs: NodeAttemptLogStore | undefined;
let routedLogs: PostgresRoutedAttemptLogStore | undefined;
let logDatabaseRegistry: PostgresLogDatabaseRepository | undefined;
let executionControl:
  SqliteExecutionControlRepository | PostgresExecutionControlRepository | undefined;
let work = Promise.resolve();
let clock: ManagedPlatformClock;
let clockInitialization: Promise<void> | undefined;
const cancellations = new Map<number, AbortController>();

port.on("message", (request: WorkRequest | CancelWorkRequest) => {
  if ("cancel" in request) {
    cancellations.get(request.id)?.abort(new Error("Background work was cancelled."));
    return;
  }
  cancellations.set(request.id, new AbortController());
  // Full 模式的数据库客户端支持并发事务，线程内并行处理以保留 PostgreSQL
  // 的服务端并行度；Lite 的同步 SQLite 写入保持串行队列语义。
  if (configuration.mode === "full" && !configuration.prioritySignal) {
    void processRequest(request);
    return;
  }
  work = work.then(() => processRequest(request));
});

async function processRequest(request: WorkRequest): Promise<void> {
  try {
    const value = await execute(request.task, cancellations.get(request.id)!.signal);
    port!.postMessage({ id: request.id, ok: true, value } satisfies WorkResponse);
  } catch (error) {
    port!.postMessage({
      id: request.id,
      ok: false,
      error: {
        ...serializedError(error),
        runtimeContext: runtimeDiagnosticContext(error, {
          operation:
            request.task.kind === "background-job"
              ? `background-job.${jobEnvelopeSchema.safeParse(request.task.job).data?.kind ?? "unknown"}`
              : "operation" in request.task
                ? `${request.task.kind}.${request.task.operation}`
                : request.task.kind,
          database: configuration.mode === "lite" ? "sqlite" : "postgresql",
          requestId: `work-${request.id}`,
          ...("batchId" in request.task ? { batchId: request.task.batchId } : {}),
        }),
      },
    } satisfies WorkResponse);
  } finally {
    cancellations.delete(request.id);
  }
}

async function execute(task: WorkTask, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  if (task.kind === "parse-file") return parseFile(task);
  if (task.kind === "search-ddt-values") {
    if (!backgroundAllowed())
      throw new DomainError("PLATFORM_BUSY", "平台正在处理高优先级工作，请稍后重试检索。");
    const startedAt = performance.now();
    return searchDdtValues(
      ddtValueWorkRepository(),
      ddtValueSearchInputSchema.parse(task.input),
      () => yieldDdtValueWindow(startedAt, signal),
      signal,
    );
  }
  const replacement =
    task.kind === "replace-ddt-values"
      ? ddtValueReplacementWorkSchema.parse(task.input)
      : undefined;
  if (replacement && memoryPressurePausesInteractiveWork())
    throw new DomainError(
      DDT_VALUE_REPLACEMENT_DEFERRED,
      "平台内存压力较高，请稍后继续字段值替换。",
    );
  if (replacement?.input.operation === "preview") {
    const startedAt = performance.now();
    return previewDdtValueReplacement(
      ddtValueWorkRepository(),
      replacement.scope,
      replacement.input,
      () => yieldDdtValueWindow(startedAt, signal),
      signal,
    );
  }
  clockInitialization ??= initializeClock().catch((error: unknown) => {
    clockInitialization = undefined;
    throw error;
  });
  await clockInitialization;
  clock.now();
  if (replacement?.input.operation === "apply") {
    return applyDdtValueReplacement(
      ddtValueWorkRepository(),
      replacement.scope,
      replacement.input,
      {
        clock,
        ids: { next: () => uuidV7() },
        actorId: replacement.actorId,
        signal,
      },
    );
  }
  switch (task.kind) {
    case "clear-ddt-scope": {
      if (!backgroundAllowed())
        throw new DomainError(
          "PLATFORM_BUSY",
          "平台正在处理高优先级工作，请稍后继续清空 DDT 用例。",
        );
      const request = z
        .discriminatedUnion("operation", [
          z.object({ operation: z.literal("preview"), scope: ddtScopeSchema }).strict(),
          z
            .object({
              operation: z.literal("clear"),
              scope: ddtScopeSchema,
              input: ddtScopeClearInputSchema,
              actor: z
                .object({
                  userId: z.string().min(1).max(128).optional(),
                  principalId: z.string().min(1).max(128),
                })
                .strict(),
              requestId: z.string().min(1).max(128),
            })
            .strict(),
        ])
        .parse(task.input);
      const repository =
        configuration.mode === "lite"
          ? new SqliteDdtRepository(sqliteHandle())
          : new PostgresDdtRepository(postgresHandle());
      const service = new DdtScopeClearService(
        repository,
        configuration.mode === "lite"
          ? new SqliteCaseSuiteRepository(sqliteHandle())
          : new PostgresCaseSuiteRepository(postgresHandle()),
        clock,
        { next: () => uuidV7() },
      );
      return request.operation === "preview"
        ? service.preview(request.scope)
        : service.clearPage(
            request.scope,
            request.input,
            {
              principalId: request.actor.principalId,
              ...(request.actor.userId ? { userId: request.actor.userId } : {}),
            },
            request.requestId,
          );
    }
    case "purge-ddt-recycle-page": {
      if (!backgroundAllowed())
        throw new DomainError("PLATFORM_BUSY", "平台正在处理高优先级工作，请稍后重试清空回收站。");
      const { scope, input } = z
        .object({ scope: ddtScopeSchema, input: ddtRecyclePurgeInputSchema })
        .strict()
        .parse(task.input);
      const repository =
        configuration.mode === "lite"
          ? new SqliteDdtRepository(sqliteHandle())
          : new PostgresDdtRepository(postgresHandle());
      return new DdtCaseService(repository, clock, { next: () => uuidV7() }).purgeDeletedPage(
        scope,
        input,
      );
    }
    case "initialize-version": {
      if (!backgroundAllowed())
        throw new DomainError("PLATFORM_BUSY", "平台正在处理高优先级工作，请稍后继续初始化。");
      const { projectId, targetVersionId, input, actorId } = z
        .object({
          projectId: z.string().min(1).max(128),
          targetVersionId: z.string().min(1).max(128),
          input: versionInitializationInputSchema,
          actorId: z.string().min(1).max(128).optional(),
        })
        .parse(task.input);
      const { catalog, suites, projectStructures: structures } = schedulingCollaborators();
      const ddt =
        configuration.mode === "lite"
          ? new SqliteDdtRepository(sqliteHandle())
          : new PostgresDdtRepository(postgresHandle());
      const ids = { next: () => uuidV7() };
      const caseSuites = new CaseSuiteService(
        suites,
        catalog,
        structures,
        clock,
        ids,
        new AesGcmSecretCipher(platformConfigurationStore.read().secrets.masterKey),
        ddt,
      );
      return new VersionInitializationService({
        structures,
        catalog,
        suites,
        ddt,
        caseSuites,
        clock,
        ids,
      }).apply(projectId, targetVersionId, input, actorId);
    }
    case "inherit-testng-cases": {
      if (!backgroundAllowed())
        throw new DomainError("PLATFORM_BUSY", "平台正在处理高优先级工作，请稍后继续继承。");
      const input = inheritTestNgCasesInputSchema
        .extend({ actorId: z.string().min(1).max(128).optional() })
        .parse(task.input);
      const catalog =
        configuration.mode === "lite"
          ? new SqliteCaseCatalogRepository(sqliteHandle())
          : new PostgresCaseCatalogRepository(postgresHandle());
      return new CaseDefinitionService(catalog, clock, { next: () => uuidV7() }).inheritPage(input);
    }
    case "inherit-ddt-cases": {
      if (!backgroundAllowed())
        throw new DomainError("PLATFORM_BUSY", "平台正在处理高优先级工作，请稍后继续继承。");
      const { scope, input, sourceName, actorId } = z
        .object({
          scope: ddtScopeSchema,
          input: inheritDdtCasesInputSchema,
          sourceName: z.string().min(1).max(1_024),
          actorId: z.string().min(1).max(128).optional(),
        })
        .parse(task.input);
      const repository =
        configuration.mode === "lite"
          ? new SqliteDdtRepository(sqliteHandle())
          : new PostgresDdtRepository(postgresHandle());
      return inheritDdtCases(
        repository,
        clock,
        { next: () => uuidV7() },
        scope,
        input,
        sourceName,
        actorId,
      );
    }
    case "create-batch": {
      const { input, requestedBy, publicExecution, creationAudit } = z
        .object({
          publicExecution: publicSuiteExecutionContextSchema.optional(),
          input: createWorkbenchRunBatchInputSchema,
          requestedBy: runInitiatorSchema.optional(),
          creationAudit: runBatchCreationAuditSchema.optional(),
        })
        .strict()
        .parse(task.input);
      return schedulingService().create(input, requestedBy, publicExecution, creationAudit);
    }
    case "create-single-ddt-case": {
      const { scope, caseId, input, requestedBy } = z
        .object({
          scope: ddtScopeSchema,
          caseId: z.string().trim().min(1).max(512),
          input: createSingleCaseRunInputSchema,
          requestedBy: runInitiatorSchema.optional(),
        })
        .parse(task.input);
      return schedulingService().createSingleDdtCase(scope, caseId, input, requestedBy);
    }
    case "create-version-case-execution": {
      const { projectId, projectVersionId, input, requestedBy, stageScope } = z
        .object({
          projectId: z.string().min(1).max(128),
          projectVersionId: z.string().min(1).max(128),
          input: createVersionCaseExecutionSchema,
          requestedBy: runInitiatorSchema,
          stageScope: versionCaseExecutionScopeSchema.optional(),
        })
        .strict()
        .parse(task.input);
      return schedulingService().createVersionCaseExecution(
        projectId,
        projectVersionId,
        input,
        requestedBy,
        stageScope,
      );
    }
    case "case-log-rerun-configuration": {
      const { attemptId } = z
        .object({ attemptId: z.string().min(1).max(160) })
        .strict()
        .parse(task.input);
      return schedulingService().getCaseLogRerunConfiguration(attemptId);
    }
    case "rerun-case-from-attempt": {
      const { attemptId, requestedBy, input } = z
        .object({
          attemptId: z.string().min(1).max(160),
          requestedBy: runInitiatorSchema,
          input: rerunCaseFromAttemptInputSchema.default({}),
        })
        .strict()
        .parse(task.input);
      return schedulingService().rerunCaseFromAttempt(attemptId, requestedBy, input);
    }
    case "trigger-schedules":
      return platformOperations().triggerDueSchedules(
        async (schedule) => (await schedulingService().create({ suiteId: schedule.suiteId })).id,
      );
    case "background-job": {
      while (!backgroundAllowed()) await delay(100, undefined, { signal });
      signal.throwIfAborted();
      return executeBackgroundJob(task.job, signal);
    }
    case "warmup": {
      // 启动预热：提前完成数据库句柄构建、迁移校验、连接池预热与调度协作者
      // 装配，避免首个真实任务（通常是 Runner 心跳触发的补位调度）承担冷启动。
      if (configuration.mode === "full") await postgresHandle().ready;
      else sqliteHandle();
      schedulingService();
      executionRepository();
      return null;
    }
    case "schedule-batch":
      return schedulingService().schedule(task.batchId);
    case "schedule-runner":
      return schedulingService().scheduleForRunner(
        task.runnerId,
        task.batchLimit,
        task.liveAvailableSlots,
      );
    case "claim-assignments":
      return executionRepository().claim(
        task.input as Parameters<ExecutionControlRepository["claim"]>[0],
      );
    case "platform-maintenance": {
      if (!backgroundAllowed()) return false;
      if (task.operation === "expired-logs") {
        if (configuration.mode !== "full") return false;
        return new PostgresLogExpiryCleanup(fullLogRegistry(), clock).run(
          signal,
          backgroundAllowed,
        );
      }
      if (task.operation === "temporary-objects") {
        if (configuration.mode !== "full") return false;
        const objects = schedulingCollaborators().objectStore;
        const key = fullSettings().masterKey;
        if (!(objects instanceof MinioObjectStore) || !key) return false;
        return new PostgresTemporaryObjectCleanup(
          postgresHandle(),
          objects,
          clock,
          logStoragePlatformId(key),
        ).run(signal, backgroundAllowed);
      }
      if (task.operation === "orphan-logs") {
        const logs = configuration.mode === "full" ? fullLogStore() : logStore();
        if (logs instanceof PostgresRoutedAttemptLogStore) await logs.cleanupOrphans();
        await nodeLogs?.cleanupOrphans();
        return true;
      }
      if (task.operation === "log-archives") {
        const objects = schedulingCollaborators().objectStore;
        return new LogArchiveWorker({
          ids: { next: () => uuidV7() },
          repository: archiveRepository(),
          logs: configuration.mode === "full" ? fullLogStore() : logStore(),
          objects,
          dataDirectory: configuration.dataDirectory,
          viewerResourcesDirectory: resolve(
            configuration.migrationsFolder,
            "../../../..",
            "resources/log-archive-viewer",
          ),
          clock,
          backgroundAllowed,
        }).run(signal);
      }
      const operations = platformOperations();
      if (task.operation === "notifications") await operations.generateNotifications(100);
      else await operations.runRetentionCycle(100);
      return true;
    }
    case "reconcile-attempts":
      return executionRepository().reconcile(
        task.input as Parameters<ExecutionControlRepository["reconcile"]>[0],
      );
    case "renew-lease":
      return executionRepository().renewLease(
        task.input as Parameters<ExecutionControlRepository["renewLease"]>[0],
      );
    case "complete-attempt": {
      // 完成事务内联调度事件：闭包无法跨线程序列化，用共享纯函数在工作线程
      // 内重建，事件内容与主线程路径完全一致。
      const completionInput = task.input as Parameters<
        ExecutionControlRepository["completeAttempt"]
      >[0];
      return executionRepository().completeAttempt(completionInput, (context, retryScheduled) =>
        buildAttemptCompletionEvents(
          { nextId: () => uuidV7(), now: () => clock.now().toISOString() },
          completionInput.attemptId,
          context,
          completionInput.result,
          retryScheduled,
        ),
      );
    }
    case "begin-attempt-upload":
      return executionRepository().beginAttemptUpload(
        task.input as Parameters<ExecutionControlRepository["beginAttemptUpload"]>[0],
      );
    case "recover-expired":
      return executionRepository().recoverExpired(
        task.input as Parameters<ExecutionControlRepository["recoverExpired"]>[0],
      );
    case "resolve-attempt-contexts":
      return executionRepository().resolveAttemptSchedulingContexts(task.attemptIds);
    case "change-batch-scheduling":
      return executionRepository().changeBatchScheduling(
        z
          .object({
            batchId: z.string().min(1).max(160),
            action: z.enum(["pause", "resume"]),
            actorId: z.string().min(1).max(160),
            eventId: z.string().min(1).max(160),
            requestedAt: z.iso.datetime(),
            commandId: z.string().min(1).max(160).optional(),
          })
          .strict()
          .parse(task.input),
      );
    case "terminate-batch":
      return executionRepository().terminateBatch(
        z
          .object({
            batchId: z.string().min(1).max(160),
            actorId: z.string().min(1).max(160),
            actor: executionActorSchema.optional(),
            reason: z.string().max(2048),
            eventId: z.string().min(1).max(160),
            requestedAt: z.iso.datetime(),
            commandId: z.string().min(1).max(160).optional(),
          })
          .strict()
          .parse(task.input),
      );
    case "cancel-run":
      return executionRepository().cancelRun(
        z
          .object({
            runId: z.string().min(1).max(160),
            actorId: z.string().min(1).max(160),
            reason: z.string().max(2048),
            eventId: z.string().min(1).max(160),
            requestedAt: z.iso.datetime(),
          })
          .strict()
          .parse(task.input),
      );
    case "append-attempt-log-chunks":
      return executionRepository().appendLogChunks(
        task.input as Parameters<ExecutionControlRepository["appendLogChunks"]>[0],
      );
  }
}

async function parseFile(task: Extract<WorkTask, { kind: "parse-file" }>): Promise<unknown> {
  if (task.operation === "parse-case-suite-markers") {
    const { parseCaseSuiteMarkerWorkbook } = await import("@autoforge/ddt-import");
    const input = z
      .object({ fileName: z.string().max(512), content: z.instanceof(Uint8Array) })
      .parse(task.input);
    return parseCaseSuiteMarkerWorkbook(input.content, input.fileName);
  }
  if (task.operation === "parse-ddt-associations") {
    const { parseDdtAssociationSpreadsheet } = await import("@autoforge/ddt-import");
    const input = z
      .object({ fileName: z.string().max(512), content: z.instanceof(Uint8Array) })
      .parse(task.input);
    return parseDdtAssociationSpreadsheet(input.content, input.fileName);
  }
  if (task.operation === "parse-sr-tags") {
    const { parseSrTagSpreadsheet } = await import("@autoforge/ddt-import");
    const input = z
      .object({ fileName: z.string().max(512), content: z.instanceof(Uint8Array) })
      .parse(task.input);
    return parseSrTagSpreadsheet(input.content, input.fileName);
  }
  if (task.operation === "parse-ddt") {
    const { parseDdtUpload } = await import("@autoforge/ddt-import");
    const input = z
      .object({
        fileName: z.string(),
        mediaType: z.string(),
        content: z.instanceof(Uint8Array),
        compactRows: z.boolean().optional(),
        caseKind: ddtCaseKindSchema.optional(),
        journeyCaseIdSource: ddtJourneyCaseIdSourceSchema.optional(),
        columnResolutions: ddtImportColumnResolutionSchema
          .omit({ uploadIndex: true })
          .array()
          .optional(),
        parseLimits: z
          .object({
            maximumZipSpreadsheets: z.number().int().min(1).max(MAXIMUM_DDT_IMPORT_QUANTITY_LIMIT),
          })
          .optional(),
      })
      .parse(task.input);
    return parseDdtUpload(
      {
        fileName: input.fileName,
        mediaType: input.mediaType,
        content: input.content,
        ...(input.caseKind ? { caseKind: input.caseKind } : {}),
        ...(input.journeyCaseIdSource ? { journeyCaseIdSource: input.journeyCaseIdSource } : {}),
        ...(input.columnResolutions ? { columnResolutions: input.columnResolutions } : {}),
      },
      input.parseLimits,
      { compactRows: input.compactRows ?? false },
    );
  }
  const { TestNgJarDiscovery } = await import("@autoforge/testng-discovery");
  const discovery = new TestNgJarDiscovery(configuration.imports);
  const input = z
    .object({
      fileName: z.string().optional(),
      content: z.instanceof(Uint8Array),
      reference: javaSourceReferenceSchema.optional(),
    })
    .parse(task.input);
  return task.operation === "inspect-jar"
    ? discovery.inspect(input.fileName ?? "upload.jar", input.content)
    : discovery.readSource(input.content, input.reference);
}

function ddtValueWorkRepository() {
  return configuration.mode === "lite"
    ? new SqliteDdtRepository(sqliteHandle())
    : new PostgresDdtRepository(postgresHandle());
}

async function yieldDdtValueWindow(
  startedAt: number,
  signal: AbortSignal,
): Promise<"continue" | "pause"> {
  await delay(0, undefined, { signal });
  return !backgroundAllowed() || performance.now() - startedAt >= 1_000 ? "pause" : "continue";
}

function backgroundAllowed(): boolean {
  return (
    !configuration.prioritySignal ||
    Atomics.load(new Int32Array(configuration.prioritySignal), 0) === 0
  );
}

function memoryPressurePausesInteractiveWork(): boolean {
  // RuntimePriority applies the second flag to work an open page is waiting for.
  return (
    configuration.prioritySignal !== undefined &&
    Atomics.load(new Int32Array(configuration.prioritySignal), 1) !== 0
  );
}

function platformOperations(): PlatformOperationsService {
  const repository =
    configuration.mode === "lite"
      ? new SqlitePlatformOperationsRepository(sqliteHandle(), archiveLogStore())
      : new PostgresPlatformOperationsRepository(postgresHandle(), archiveLogStore());
  return new PlatformOperationsService(
    repository,
    clock,
    { next: () => uuidV7() },
    {
      issue: () => randomBytes(32).toString("base64url"),
      hash: (value) => createHash("sha256").update(value).digest("hex"),
    },
    schedulingCollaborators().objectStore,
  );
}

async function executeBackgroundJob(input: unknown, signal: AbortSignal): Promise<void> {
  const job = jobEnvelopeSchema.parse(input);
  const { catalog, objectStore } = schedulingCollaborators();
  const ids = { next: () => uuidV7() };
  const snapshots = new ReadModelSnapshotService(
    configuration.mode === "lite"
      ? new SqliteReadModelSnapshotRepository(sqliteHandle())
      : new PostgresReadModelSnapshotRepository(postgresHandle()),
    clock,
  );
  switch (job.kind) {
    case "project-version-copy": {
      const copyId = z.string().min(1).max(128).parse(job.payload.copyId);
      const repository =
        configuration.mode === "lite"
          ? new SqliteProjectVersionCopyRepository(sqliteHandle())
          : new PostgresProjectVersionCopyRepository(postgresHandle());
      const { projects } = schedulingCollaborators();
      try {
        await new ProjectVersionCopyService({
          repository,
          archive: new VersionCopyArchive(repository, objectStore, configuration.dataDirectory),
          objects: objectStore,
          logs: archiveLogStore(),
          cipher: new AesGcmSecretCipher(platformConfigurationStore.read().secrets.masterKey),
          clock,
          ids,
          authorize: (actorId, source, target) =>
            authorizeVersionCopyActor(projects, actorId, source, target),
          invalidate: (projectId) => snapshots.invalidate(projectId),
        }).execute(copyId, signal);
      } finally {
        await repository.close();
      }
      return;
    }
    case "object-cleanup":
      return new CaseSourceService(catalog, objectStore, clock, ids).objectCleanupHandler()(
        job,
        signal,
      );
    case "analytics-export":
      return platformOperations().analyticsExportJobHandler()(job, signal);
    case "jar-import": {
      const { TestNgJarDiscovery } = await import("@autoforge/testng-discovery");
      if (!configuration.imports)
        throw new Error("Background JAR import configuration is missing.");
      return new ImportTestNgJarService({
        catalog,
        objectStore,
        clock,
        ids,
        readModelInvalidation: snapshots,
        discovery: new TestNgJarDiscovery(configuration.imports),
      }).jobHandler()(job, signal);
    }
    case "ddt-import":
    case "ddt-debug-import": {
      const { parseDdtUpload } = await import("@autoforge/ddt-import");
      const repository =
        configuration.mode === "lite"
          ? new SqliteDdtRepository(sqliteHandle())
          : new PostgresDdtRepository(postgresHandle());
      return new DdtImportService(
        repository,
        objectStore,
        { parseUpload: (upload, limits) => parseDdtUpload(upload, limits, { compactRows: true }) },
        clock,
        ids,
        snapshots,
        currentDdtImportLimits,
        configuration.mode === "lite"
          ? new SqliteDdtDebugRepository(sqliteHandle())
          : new PostgresDdtDebugRepository(postgresHandle()),
      ).jobHandler()(job, signal);
    }
    default:
      throw new Error(`Job ${job.kind} is not a background maintenance operation.`);
  }
}

type SchedulingCollaborators = {
  projects: IdentityAccessRepository;
  catalog: CaseCatalogRepository;
  suites: CaseSuiteRepository;
  runners: RunnerRepository;
  batches: RunBatchRepository;
  projectStructures: ProjectStructureRepository;
  runnerGroups: RunnerGroupRepository;
  objectStore: JarObjectStorePort;
};

function schedulingService(): RunBatchSchedulingService {
  if (!scheduler) {
    const collaborators = schedulingCollaborators();
    scheduler = new RunBatchSchedulingService(
      collaborators.batches,
      collaborators.suites,
      collaborators.runners,
      clock,
      { next: () => uuidV7() },
      {
        maximumCpuUtilizationPercent: configuration.scheduler.maximumCpuUtilizationPercent,
        maximumMemoryUtilizationPercent: configuration.scheduler.maximumMemoryUtilizationPercent,
        memoryAdmissionMode: configuration.scheduler.memoryAdmissionMode ?? "reserved",
        maximumLoadPerCpu: configuration.scheduler.maximumLoadPerCpu,
      },
      configuration.scheduler.metricsMaximumAgeSeconds,
      {
        catalog: collaborators.catalog,
        projects: collaborators.projects,
        objectStore: collaborators.objectStore,
        ddt:
          configuration.mode === "lite"
            ? new SqliteDdtRepository(sqliteHandle())
            : new PostgresDdtRepository(postgresHandle()),
      },
      configuration.scheduler.projectMaximumConcurrency,
      configuration.scheduler.priorityAgingIntervalMinutes,
      collaborators.projectStructures,
      collaborators.runnerGroups,
      configuration.caseExecutionTimeoutSeconds * 1_000,
      () => platformConfigurationStore.readExecutionScheduling(),
      configuration.mode === "full" ? new PostgresLogWriteAdmission(postgresHandle()) : undefined,
    );
  }
  return scheduler;
}

function currentDdtImportLimits() {
  const limits = platformConfigurationStore.read().limits;
  return {
    maximumUploadFiles: limits.ddtImportFileLimit,
    maximumZipSpreadsheets: limits.ddtImportZipSpreadsheetLimit,
  };
}

function schedulingCollaborators(): SchedulingCollaborators {
  if (configuration.mode === "full") {
    const database = postgresHandle();
    return {
      catalog: new PostgresCaseCatalogRepository(database),
      projects: new PostgresIdentityAccessRepository(database),
      suites: new PostgresCaseSuiteRepository(database),
      runners: new PostgresRunnerRepository(database),
      batches: new PostgresRunBatchRepository(database, configuration.caseExecutionTimeoutSeconds),
      projectStructures: new PostgresProjectStructureRepository(database),
      runnerGroups: new PostgresRunnerGroupRepository(database),
      objectStore: new MinioObjectStore(fullSettings().minio),
    };
  }
  const database = sqliteHandle();
  return {
    catalog: new SqliteCaseCatalogRepository(database),
    projects: new SqliteIdentityAccessRepository(database),
    suites: new SqliteCaseSuiteRepository(database),
    runners: new SqliteRunnerRepository(database),
    batches: new SqliteRunBatchRepository(database, configuration.caseExecutionTimeoutSeconds),
    projectStructures: new SqliteProjectStructureRepository(database),
    runnerGroups: new SqliteRunnerGroupRepository(database),
    objectStore: new LocalObjectStore(configuration.dataDirectory),
  };
}

function executionRepository():
  SqliteExecutionControlRepository | PostgresExecutionControlRepository {
  if (!executionControl) {
    executionControl =
      configuration.mode === "full"
        ? new PostgresExecutionControlRepository(postgresHandle(), archiveLogStore())
        : new SqliteExecutionControlRepository(sqliteHandle(), logStore(), archiveLogStore());
  }
  return executionControl;
}

function sqliteHandle(): SqliteDatabaseHandle {
  const sqlite = configuration.sqlite;
  if (!sqlite) throw new Error("Work thread is missing SQLite configuration.");
  liteDatabase ??= createSqliteDatabase({
    databasePath: sqlite.databasePath,
    migrationsFolder: configuration.migrationsFolder,
    busyTimeoutMs: 25,
  });
  return liteDatabase;
}

function postgresHandle(): PostgresDatabaseHandle {
  const settings = fullSettings();
  postgresDatabase ??= createPostgresDatabase({
    connectionString: settings.databaseUrl,
    migrationsFolder: configuration.migrationsFolder,
    poolMax: settings.databasePoolMax,
  });
  return postgresDatabase;
}

function fullSettings(): NonNullable<WorkThreadConfiguration["full"]> {
  if (!configuration.full) throw new Error("Work thread is missing Full configuration.");
  return configuration.full;
}

function fullLogStore(): AttemptLogStore | PostgresRoutedAttemptLogStore {
  const settings = fullSettings();
  if (!settings.masterKey) return logStore();
  if (settings.nodeId)
    nodeLogs ??= new NodeAttemptLogStore(
      postgresHandle(),
      settings.nodeId,
      logStore(),
      createNodeLogTransport(settings.masterKey, settings.nodeId, clock),
      configuration.attemptLogsDirectory,
      clock,
    );
  routedLogs ??= new PostgresRoutedAttemptLogStore(fullLogRegistry(), nodeLogs ?? logStore());
  return routedLogs;
}

function fullLogRegistry(): PostgresLogDatabaseRepository {
  const key = fullSettings().masterKey;
  if (!key) throw new Error("Work thread is missing the Full log storage identity.");
  return (logDatabaseRegistry ??= new PostgresLogDatabaseRepository(
    postgresHandle(),
    new AesGcmSecretCipher(key),
    logStoragePlatformId(key),
    join(configuration.migrationsFolder, "../log-postgresql"),
  ));
}

function logStore(): AttemptLogStore {
  if (!attemptLogs) {
    const local = createAttemptLogStore(
      configuration.attemptLogsDirectory,
      isolatedThreadLogCompression,
    );
    attemptLogs = configuration.mode === "full" ? readOnlyLegacyAttemptLogs(local) : local;
  }
  return attemptLogs;
}

function serializedError(error: unknown): Extract<WorkResponse, { ok: false }>["error"] {
  if (isDomainError(error)) {
    return {
      name: error.name,
      message: error.message,
      code: error.code,
      details: error.details,
      ...(error.stack ? { stack: error.stack } : {}),
    };
  }
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(runtimeDiagnosticContext(error, { operation: "worker" }).errorCode
        ? { code: runtimeDiagnosticContext(error, { operation: "worker" }).errorCode }
        : {}),
      ...("code" in error &&
      error.code === "DDT_DUPLICATE_COLUMNS" &&
      "fileName" in error &&
      "conflicts" in error
        ? { details: { fileName: error.fileName, conflicts: error.conflicts } }
        : {}),
      ...(error.stack ? { stack: error.stack } : {}),
    };
  }
  return { name: "Error", message: "Work thread failed with a non-Error value." };
}

process.once("exit", () => {
  attemptLogs?.close();
  void routedLogs?.close();
  if (!routedLogs) void logDatabaseRegistry?.close();
  liteDatabase?.close();
  // 进程退出事件循环已近终止，连接池尽力关闭即可；未完成的套接字随进程回收。
  void postgresDatabase?.close();
});

async function initializeClock(): Promise<void> {
  clock =
    configuration.mode === "lite"
      ? createLocalClock()
      : await createPostgresClock(postgresHandle(), (error) => {
          process.stderr.write(
            `${JSON.stringify({ timestamp: new Date().toISOString(), level: "error", message: "Work thread clock synchronization failed", error: error instanceof Error ? error.message : "Unknown clock error" })}\n`,
          );
        });
}

let archivedLogPort: AsyncAttemptLogStore | undefined;
function archiveRepository() {
  return configuration.mode === "lite"
    ? new SqliteLogArchiveRepository(sqliteHandle())
    : new PostgresLogArchiveRepository(postgresHandle());
}
function archiveLogStore(): AsyncAttemptLogStore {
  archivedLogPort ??= new ArchivedAttemptLogStore(
    configuration.mode === "full" ? fullLogStore() : logStore(),
    archiveRepository(),
    schedulingCollaborators().objectStore,
  );
  return archivedLogPort;
}
