import {
  runtimeDiagnosticContext,
  isRuntimeDatabaseContention,
} from "@autoforge/contracts/runtime-diagnostics";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { detectRuntimeResources } from "@autoforge/platform-config/runtime-resources";
import { BackgroundWorkerPool } from "../../web/server/worker-pool";
import { ReadModelWorkerHost } from "../../web/server/read-model-worker-host";
import { AiAnalysisWorkerHost } from "../../web/server/ai-analysis-worker-host";
import {
  aiAgentResourceUrl,
  aiAgentWorkspaceUrl,
  createAiAgentRuntime,
} from "../../web/server/ai-agent-runtime";
import { aiAgentRequestLanes, backgroundResourcePlan } from "../../web/src/lib/worker-sizing";
import { runtimePriority } from "../../web/src/lib/runtime-priority";
import { createWorkerConversationCache } from "../../web/src/lib/worker-conversation-cache";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";

import {
  AiAnalysisService,
  ConcurrencyDiagnosticsService,
  JobWorker,
  LogDatabaseCapacityFailover,
  PlatformOperationsService,
  readExecutionInitiatorName,
  RuntimeNotificationService,
  ReadModelSnapshotService,
  RunBatchControlService,
  RunBatchSchedulingService,
  RunnerCaseProcessService,
  StorageMonitoringService,
  WebhookNotificationService,
  type WorkerLogger,
} from "@autoforge/application";
import {
  createAttemptLogStore,
  readOnlyLegacyAttemptLogs,
  createPostgresDatabase,
  createPostgresClock,
  NodeAttemptLogStore,
  PostgresLogDatabaseRepository,
  PostgresStorageMonitoringRepository,
  readPostgresStorageCapacity,
  logStoragePlatformId,
  PostgresLogWriteAdmission,
  PostgresRoutedAttemptLogStore,
  ArchivedAttemptLogStore,
  PostgresLogArchiveRepository,
  createNodeLogTransport,
  PostgresCaseCatalogRepository,
  PostgresDdtRepository,
  PostgresCaseSuiteRepository,
  PostgresProjectStructureRepository,
  PostgresReadModelSnapshotRepository,
  PostgresRunBatchRepository,
  PostgresRunnerGroupRepository,
  PostgresRunnerRepository,
  PostgresPlatformOperationsRepository,
  PostgresWebhookRepository,
  PostgresIdentityAccessRepository,
  PostgresExecutionControlRepository,
  PostgresAiAgentRepository,
  PostgresAiAnalysisRepository,
} from "@autoforge/db/postgres";
import { uuidV7 } from "@autoforge/ids";
import { MinioObjectStore } from "@autoforge/object-store/minio";
import { JetStreamJobQueue } from "@autoforge/queue/jetstream";
import { JetStreamLogIngestion } from "@autoforge/queue/log-ingestion";
import { PostgresOutboxRelay } from "@autoforge/queue/outbox";
import { connect } from "nats";

import { loadWorkerConfig } from "./config";
import { closeServer, startHealthServer } from "./health-server";
import { logger } from "./logger";
import { AesGcmSecretCipher } from "../../web/src/lib/secret-cipher-core";
import { runWithTransientRecovery } from "./transient-recovery";

const config = loadWorkerConfig();
const resources = detectRuntimeResources();
const resourcePlan = backgroundResourcePlan(resources, config.concurrency, config.databasePoolMax);
runtimePriority().configure(Math.max(1, Math.floor(resources.cpuCapacity) - 1));
const shutdown = new AbortController();
let fatalError: unknown;

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => shutdown.abort(new Error(`Received ${signal}.`)));
}

const database = createPostgresDatabase({
  connectionString: config.databaseUrl,
  migrationsFolder: config.migrationsFolder,
  poolMax: config.databasePoolMax,
});
database.pool.on("error", (error) => {
  // PostgreSQL reports a lost idle socket through Pool's error event. The pool
  // evicts that client and can create a replacement after the dependency recovers.
  logger.error("PostgreSQL idle connection lost", { error: error.message });
});
await database.ready;
const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
eventLoopDelay.enable();
let cpuSample = process.cpuUsage();
let sampledAt = performance.now();
const pressureMonitor = setInterval(() => {
  const now = performance.now();
  const cpu = process.cpuUsage(cpuSample);
  runtimePriority().observeEventLoopDelay(eventLoopDelay.max / 1_000_000);
  runtimePriority().observeResources(
    (cpu.user + cpu.system) / ((now - sampledAt) * 1_000 * resources.cpuCapacity),
    process.availableMemory() / resources.memoryCapacityBytes,
  );
  cpuSample = process.cpuUsage();
  sampledAt = now;
  eventLoopDelay.reset();
}, 250);
pressureMonitor.unref();
const canRefresh = () =>
  !shutdown.signal.aborted &&
  database.pool.waitingCount === 0 &&
  runtimePriority().backgroundAllowed();
const nats = await connect({
  servers: config.natsServers,
  ...(config.natsToken ? { token: config.natsToken } : {}),
  timeout: 5_000,
  reconnect: true,
  maxReconnectAttempts: 60,
  reconnectTimeWait: 250,
});
const queue = await JetStreamJobQueue.create(nats.jetstream(), await nats.jetstreamManager());
const clock = await createPostgresClock(database, (error) => {
  logger.error("Platform clock synchronization failed", {
    error: error instanceof Error ? error.message : "Unknown clock error",
  });
});
const ids = { next: () => uuidV7() };
const runnerRepository = new PostgresRunnerRepository(database);
const objectStore = new MinioObjectStore(config.minio);
const storageMonitoring = new StorageMonitoringService(
  new PostgresStorageMonitoringRepository(database),
  { read: readPostgresStorageCapacity },
  clock,
);
const logRegistry = new PostgresLogDatabaseRepository(
  database,
  new AesGcmSecretCipher(config.masterKey),
  logStoragePlatformId(config.masterKey),
  join(config.migrationsFolder, "../log-postgresql"),
  (id, now) => storageMonitoring.capacity({ kind: "logs", databaseId: id }, now),
  8,
);
const logCapacityFailover = new LogDatabaseCapacityFailover(logRegistry, clock, logger);
const batchRepository = new PostgresRunBatchRepository(
  database,
  config.caseExecutionTimeoutSeconds,
);
const suiteRepository = new PostgresCaseSuiteRepository(database);
const catalog = new PostgresCaseCatalogRepository(database);
const identities = new PostgresIdentityAccessRepository(database);
const batches = new RunBatchSchedulingService(
  batchRepository,
  suiteRepository,
  runnerRepository,
  clock,
  ids,
  {
    maximumCpuUtilizationPercent: config.scheduling.maximumCpuUtilizationPercent,
    maximumMemoryUtilizationPercent: config.scheduling.maximumMemoryUtilizationPercent,
    memoryAdmissionMode: config.scheduling.memoryAdmissionMode,
    maximumLoadPerCpu: config.scheduling.maximumLoadPerCpu,
  },
  config.scheduling.metricsMaximumAgeSeconds,
  { catalog, objectStore, projects: identities, ddt: new PostgresDdtRepository(database) },
  config.scheduling.projectMaximumConcurrency,
  config.scheduling.priorityAgingIntervalMinutes,
  new PostgresProjectStructureRepository(database),
  new PostgresRunnerGroupRepository(database),
  config.caseExecutionTimeoutSeconds * 1_000,
  config.readSchedulingConfiguration,
  new PostgresLogWriteAdmission(database, () => logCapacityFailover.prepareBatchWriteTarget()),
);
const localAttemptLogs = readOnlyLegacyAttemptLogs(
  createAttemptLogStore(join(config.dataDirectory, "attempt-logs")),
);
const nodeLogs =
  config.distributed && config.nodeId
    ? new NodeAttemptLogStore(
        database,
        config.nodeId,
        localAttemptLogs,
        createNodeLogTransport(config.masterKey, config.nodeId, clock),
        join(config.dataDirectory, "attempt-logs"),
        clock,
      )
    : undefined;
if (nodeLogs) await nodeLogs.initialize(join(config.dataDirectory, "attempt-logs"));
if (config.logServer)
  await logRegistry.initializeDaily(config.logServer, ids.next(), clock.now().toISOString());
const attemptLogs = new PostgresRoutedAttemptLogStore(logRegistry, nodeLogs ?? localAttemptLogs);
const platformOperationsRepository = new PostgresPlatformOperationsRepository(
  database,
  attemptLogs,
);
const conversationCache = createWorkerConversationCache(config.redisUrl);
const aiAnalysisRepository = new PostgresAiAnalysisRepository(database);
const aiAgentCipher = new AesGcmSecretCipher(config.masterKey);
const concurrencyDiagnostics = new ConcurrencyDiagnosticsService(batchRepository, clock, () => {
  const scheduler = config.readSchedulingConfiguration();
  return {
    thresholds: scheduler,
    metricsMaximumAgeSeconds: scheduler.metricsMaximumAgeSeconds,
    projectMaximumConcurrency: scheduler.projectMaximumConcurrency,
  };
});
const aiAgent = createAiAgentRuntime(
  {
    requests: new PostgresAiAgentRepository(database),
    cache: conversationCache.cache,
    models: aiAnalysisRepository,
    identities,
    batches: batchRepository,
    scheduling: batches,
    control: new RunBatchControlService(
      new PostgresExecutionControlRepository(database, attemptLogs),
      batches,
      clock,
      ids,
    ),
    catalog,
    suites: suiteRepository,
    runners: runnerRepository,
    runnerProcesses: new RunnerCaseProcessService(conversationCache.cache, runnerRepository),
    concurrencyDiagnostics,
    initiatorName: (actor, batch) =>
      readExecutionInitiatorName(platformOperationsRepository, actor, batch),
    snapshots: new ReadModelSnapshotService(
      new PostgresReadModelSnapshotRepository(database),
      clock,
    ),
    jobQueue: queue,
    aiAnalysis: new AiAnalysisService(
      aiAnalysisRepository,
      batchRepository,
      aiAgentCipher,
      clock,
      ids,
      conversationCache.cache,
      (error) =>
        logger.info("AI progress cache unavailable", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        }),
    ),
    metricsMaximumAgeSeconds: () => config.readSchedulingConfiguration().metricsMaximumAgeSeconds,
    clock,
    ids,
    cipher: aiAgentCipher,
    timeZone: config.readTimeZone,
    canWork: canRefresh,
    batchUrl: (id) => aiAgentResourceUrl("run-batches", id, config.readPublicBaseUrl()),
    taskUrl: (id) => aiAgentResourceUrl("case-suites", id, config.readPublicBaseUrl()),
    workspaceUrl: (path) => aiAgentWorkspaceUrl(path, config.readPublicBaseUrl()),
  },
  logger,
  {
    requestConcurrency: aiAgentRequestLanes(
      resources.cpuCapacity,
      Math.max(1, Math.min(8, config.databasePoolMax - 1)),
    ),
  },
);
const guardedLogWriter = new ArchivedAttemptLogStore(
  attemptLogs,
  new PostgresLogArchiveRepository(database),
  objectStore,
);
const logIngestion = await JetStreamLogIngestion.create({
  connection: nats,
  objects: objectStore,
  persist: (input) => guardedLogWriter.appendChunks(input),
  concurrency: 8,
  reportError: (error) =>
    logger.error("Full log ingestion operation failed", {
      error: error instanceof Error ? error.message : "Unknown log persistence failure",
    }),
});
const platformOperations = new PlatformOperationsService(
  platformOperationsRepository,
  clock,
  ids,
  {
    issue: () => `af_api_${randomBytes(32).toString("base64url")}`,
    hash: (value) => createHash("sha256").update(value).digest("hex"),
  },
  objectStore,
);
await platformOperations.initialize();
const webhooks = new WebhookNotificationService(
  new PostgresWebhookRepository(database),
  {
    send: async (request) => {
      const response = await fetch(request.url, {
        method: request.method,
        ...(request.body !== undefined
          ? { headers: { "content-type": "application/json; charset=utf-8" }, body: request.body }
          : {}),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      return { statusCode: response.status };
    },
  },
  clock,
  ids,
);
const backgroundPool = new BackgroundWorkerPool(
  {
    mode: "full",
    imports: { maxJarBytes: config.maxJarBytes, targetJavaVersion: config.testNgTargetJavaVersion },
    migrationsFolder: config.migrationsFolder,
    attemptLogsDirectory: join(config.dataDirectory, "attempt-logs"),
    dataDirectory: config.dataDirectory,
    caseExecutionTimeoutSeconds: config.caseExecutionTimeoutSeconds,
    scheduler: config.scheduling,
    full: {
      masterKey: config.masterKey,
      ...(config.distributed && config.nodeId ? { nodeId: config.nodeId } : {}),
      databaseUrl: config.databaseUrl,
      databasePoolMax: config.databasePoolMax,
      minio: config.minio,
    },
  },
  {
    lanes: resourcePlan.maintenanceLanes,
    heapMb: resourcePlan.workerHeapMb,
    shutdownGraceMs: config.shutdownGraceMs,
  },
);
const aiWorker = new AiAnalysisWorkerHost(
  {
    mode: "full",
    databaseUrl: config.databaseUrl,
    dataDirectory: config.dataDirectory,
    migrationsFolder: config.migrationsFolder,
    masterKey: config.masterKey,
    redisUrl: config.redisUrl,
    minio: config.minio,
  },
  (error) =>
    logger.error("AI background worker unavailable", {
      error: error instanceof Error ? error.message : "Unknown failure",
    }),
  canRefresh,
);
const readModelWorkers = Array.from(
  { length: resourcePlan.snapshotLanes },
  (_, index) =>
    new ReadModelWorkerHost(
      {
        mode: "full",
        databaseUrl: config.databaseUrl,
        migrationsFolder: config.migrationsFolder,
        poolMax: 1,
        heapMb: resourcePlan.workerHeapMb,
        refreshFacts: index === 0,
      },
      (error) => {
        const context = runtimeDiagnosticContext(error, {
          operation: "snapshot.worker",
          database: "postgresql",
        });
        if (isRuntimeDatabaseContention(context))
          runtimePriority().observeDatabaseContention(context);
        else runtimePriority().report("background_refresh", context);
        logger.error("Background snapshot thread failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      },
    ),
);
const runtimeNotifications = new RuntimeNotificationService(
  identities,
  platformOperationsRepository,
  runtimePriority(),
  clock,
  config.workerId,
);
const workerOptions = {
  concurrency: config.concurrency,
  leaseDurationMs: 30_000,
  minimumPollMs: 100,
  maximumPollMs: 2_000,
};
const dispatchWorker = new JobWorker(
  queue,
  {
    "dispatch-run": async (job) => {
      const batchId = job.payload.batchId;
      if (typeof batchId !== "string") throw new Error("Dispatch job batchId is invalid.");
      const finish = runtimePriority().beginForeground();
      try {
        await batches.schedule(batchId);
      } finally {
        finish();
      }
    },
  },
  clock,
  { ...workerOptions, workerId: config.workerId, workClass: "execution" },
  logger satisfies WorkerLogger,
);
const handleBackgroundJob = async (
  job: Parameters<BackgroundWorkerPool["executeBackgroundJob"]>[0],
  signal: AbortSignal,
) => {
  await backgroundPool.executeBackgroundJob(job, signal);
};
const backgroundWorker = new JobWorker(
  queue,
  {
    "object-cleanup": handleBackgroundJob,
    "jar-import": handleBackgroundJob,
    "ddt-import": handleBackgroundJob,
    "ddt-debug-import": handleBackgroundJob,
    "analytics-export": handleBackgroundJob,
    "project-version-copy": handleBackgroundJob,
    "ai-analysis-wakeup": async () => {
      aiWorker.wake();
    },
    "ai-agent-wakeup": async () => {
      aiAgent.loop.wake();
    },
  },
  clock,
  {
    ...workerOptions,
    concurrency: resourcePlan.maintenanceLanes,
    workerId: `${config.workerId}-background`,
    workClass: "background",
    canClaim: canRefresh,
  },
  logger satisfies WorkerLogger,
);
const outboxRelay = new PostgresOutboxRelay(
  database,
  queue,
  {
    workerId: `${config.workerId}-outbox`,
    leaseDurationMs: 30_000,
    pollIntervalMs: 250,
    batchSize: 100,
  },
  logger,
  clock,
);
const health = {
  ready: false,
  metricsEnabled: config.metricsEnabled,
  checkDependencies: async () => {
    clock.now();
    await Promise.all([database.pool.query("SELECT 1"), queue.ready(), objectStore.ready()]);
  },
  readMetrics: async () => {
    const depth = await queue.depth();
    return [
      "# TYPE autoforge_worker_ready gauge",
      `autoforge_worker_ready ${health.ready ? 1 : 0}`,
      "# TYPE autoforge_queue_jobs gauge",
      `autoforge_queue_jobs{state=\"available\"} ${depth.available}`,
      `autoforge_queue_jobs{state=\"leased\"} ${depth.leased}`,
      `autoforge_queue_jobs{state=\"dead_letter\"} ${depth.deadLetter}`,
      "",
    ].join("\n");
  },
};
const healthServer = await startHealthServer(config.healthPort, health);
const loops = Promise.all([
  aiAgent.loop.run(shutdown.signal),
  runPeriodic(shutdown.signal, 5000, "logs.archive", async () => {
    if (canRefresh()) await backgroundPool.runPlatformMaintenance("log-archives");
  }),
  runPeriodic(shutdown.signal, 60_000, "logs.cleanupOrphans", async () => {
    if (canRefresh()) await backgroundPool.runPlatformMaintenance("orphan-logs");
  }),
  runPeriodic(shutdown.signal, 3_000, "logs.cleanupExpired", async () => {
    if (canRefresh()) await backgroundPool.runPlatformMaintenance("expired-logs");
  }),
  runPeriodic(shutdown.signal, 30_000, "storage.cleanupTemporaryObjects", async () => {
    if (canRefresh()) await backgroundPool.runPlatformMaintenance("temporary-objects");
  }),
  runWithTransientRecovery(shutdown.signal, () => dispatchWorker.run(shutdown.signal), logger, {
    operationName: "dispatch consumer",
  }),
  runWithTransientRecovery(shutdown.signal, () => backgroundWorker.run(shutdown.signal), logger, {
    operationName: "background consumer",
  }),
  runPeriodic(shutdown.signal, 5_000, "notifications.deliver", () =>
    runtimeNotifications.deliverNextPage(),
  ),
  runWithTransientRecovery(shutdown.signal, () => outboxRelay.run(shutdown.signal), logger, {
    operationName: "outbox relay",
  }),
  runPeriodic(shutdown.signal, 30_000, "schedules.trigger", async () => {
    await platformOperations.triggerDueSchedules(async (schedule) => {
      const batch = await batches.create({
        suiteId: schedule.suiteId,
      });
      return batch.id;
    });
  }),
  runPeriodic(shutdown.signal, 30_000, "notifications.generate", async () => {
    if (canRefresh()) await backgroundPool.runPlatformMaintenance("notifications");
  }),
  runPeriodic(shutdown.signal, 30_000, "webhooks.dispatch", async () => {
    if (canRefresh()) await webhooks.dispatchDue(`${config.workerId}-webhooks`);
  }),
  runPeriodic(shutdown.signal, 3_600_000, "retention.cleanup", async () => {
    if (canRefresh()) await backgroundPool.runPlatformMaintenance("retention");
  }),
]).catch((error: unknown) => {
  fatalError = error;
  shutdown.abort(error);
});
health.ready = true;
logger.info("AutoForge worker ready", {
  ...resources,
  ...resourcePlan,
  workerId: config.workerId,
  concurrency: config.concurrency,
  healthPort: config.healthPort,
  metricsEnabled: config.metricsEnabled,
});

await waitForAbort(shutdown.signal);
health.ready = false;
await closeServer(healthServer);
await withGracePeriod(loops, config.shutdownGraceMs, logger);
conversationCache.close();
clearInterval(pressureMonitor);
eventLoopDelay.disable();
await clock.close();
await logIngestion.close();
await Promise.allSettled([
  queue.close(),
  nats.drain(),
  database.close(),
  backgroundPool.close(),
  aiWorker.close(),
  ...readModelWorkers.map((worker) => worker.close()),
]);
await attemptLogs.close();
if (fatalError) throw fatalError;
logger.info("AutoForge worker stopped", { workerId: config.workerId });

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true }),
  );
}

async function runPeriodic(
  signal: AbortSignal,
  intervalMs: number,
  operationName: string,
  operation: () => Promise<void>,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await operation();
    } catch (error) {
      const context = runtimeDiagnosticContext(error, { operation: operationName });
      runtimePriority().report(
        isRuntimeDatabaseContention(context) ? "database_busy" : "background_refresh",
        context,
      );
      logger.error("periodic platform operation failed", {
        ...context,
        error: error instanceof Error ? error.message : "unknown error",
      });
    }
    await abortableDelay(signal, intervalMs);
  }
}

function abortableDelay(signal: AbortSignal, delayMs: number): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timeout = setTimeout(finish, delayMs);
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function withGracePeriod(
  operation: Promise<unknown>,
  graceMs: number,
  output: WorkerLogger,
): Promise<void> {
  let timeout: NodeJS.Timeout | undefined;
  await Promise.race([
    operation,
    new Promise<void>((resolve) => {
      timeout = setTimeout(() => {
        output.error("worker drain deadline exceeded", { graceMs });
        resolve();
      }, graceMs);
    }),
  ]);
  if (timeout) clearTimeout(timeout);
}
