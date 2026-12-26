import { parentPort, workerData } from "node:worker_threads";
import { join } from "node:path";
import { uuidV7 } from "@autoforge/ids";
import { MemoryCache } from "@autoforge/cache/memory";
import { aiThreadConfigurationSchema } from "./ai-analysis-configuration";
import {
  AiAnalysisWorker,
  AiAnalysisService,
  AiSkillLibrary,
  AiSkillRuntime,
  resolveAutomaticAiAuthority,
  type AiAnalysisRepository,
  type AiConfigurationRecord,
  type CachePort,
} from "@autoforge/application";
import { AesGcmSecretCipher } from "../src/lib/secret-cipher-core";
import { AiEvidenceStore } from "./ai-evidence";
import { OpenAiCompatibleGateway } from "./ai-model-gateway";
import { isDomainError } from "@autoforge/domain";
import { awaitRedisReply, redisRuntimeCommandOptions } from "../src/lib/resilient-connections";
import { waitForSqliteStartup } from "./sqlite-startup";

const configuration = aiThreadConfigurationSchema.parse(workerData);
const priority = new Int32Array(configuration.prioritySignal);
const shutdown = new AbortController();
const report = (error: unknown) =>
  parentPort?.postMessage({
    error: error instanceof Error ? error.message : "AI background operation failed.",
  });
let wake: (() => void) | undefined;
let nudged = false;
function notify() {
  nudged = true;
  wake?.();
}
parentPort?.on("message", (message) => {
  if (message === "stop") shutdown.abort();
  notify();
});
const resources = await initialize();
const cipher = new AesGcmSecretCipher(configuration.masterKey);
const clock = { now: () => new Date() };
const ids = { next: uuidV7 };
const canWork = () => Atomics.load(priority, 0) === 0 && !shutdown.signal.aborted;
const service = new AiAnalysisService(resources.repository, resources.batches, cipher, clock, ids);
const skillLibrary = new AiSkillLibrary(resources.repository.skills, resources.objects, clock, ids);
const skillCache = resources.cache ?? new MemoryCache(256);
let modelBackoffUntil = 0;
const worker = new AiAnalysisWorker(
  resources.repository,
  new AiEvidenceStore(
    resources.repository,
    resources.logs,
    resources.objects,
    configuration.masterKey,
    canWork,
    resources.isBusy,
    resources.evidencePlatformId,
  ),
  new OpenAiCompatibleGateway(),
  resources.identities,
  cipher,
  clock,
  ids,
  canWork,
  report,
  resources.cache,
  resources.isBusy,
  () => {
    modelBackoffUntil = Date.now() + 1000;
  },
  new AiSkillRuntime(skillLibrary, skillCache, report),
);
let automaticAfter: string | null = null;
let nextAutomaticAt = 0;
let nextPreparationAt = 0;
let nextInferenceAt = 0;
let nextConfigurationAt = 0;
let nextSkillCleanupAt = 0;
let cleaningSkills = false;
let preparing = false;
let scanningAutomatic = false;
let inferenceInFlight = 0;
let modelConfiguration: AiConfigurationRecord | undefined;
const running = new Set<Promise<void>>();

function background(action: () => Promise<void>) {
  const task = Promise.resolve()
    .then(action)
    .catch((error: unknown) => {
      if (!shutdown.signal.aborted && !resources.isBusy(error)) report(error);
    })
    .finally(() => {
      running.delete(task);
      notify();
    });
  running.add(task);
}

function launchPreparation(record: AiConfigurationRecord, now: number) {
  preparing = true;
  nextPreparationAt = now + 100;
  background(async () => {
    try {
      if (await worker.tick(shutdown.signal, { stage: "prepare", record })) nextInferenceAt = 0;
      else nextPreparationAt = Date.now() + 2000;
    } finally {
      preparing = false;
    }
  });
}

function launchInference(record: AiConfigurationRecord, now: number) {
  inferenceInFlight++;
  nextInferenceAt = now + 100;
  background(async () => {
    try {
      if (!(await worker.tick(shutdown.signal, { stage: "infer", record })))
        nextInferenceAt = Date.now() + 2000;
    } finally {
      inferenceInFlight--;
    }
  });
}

try {
  while (!shutdown.signal.aborted) {
    try {
      if (canWork()) {
        const now = Date.now();
        if (!cleaningSkills && now >= nextSkillCleanupAt) {
          nextSkillCleanupAt = now + 60_000;
          cleaningSkills = true;
          background(async () => {
            try {
              await skillLibrary.cleanup(shutdown.signal);
            } finally {
              cleaningSkills = false;
            }
          });
        }
        if (now >= nextConfigurationAt) {
          nextConfigurationAt = now + 1000;
          modelConfiguration = await resources.repository.configuration();
        }
        if (canWork() && modelConfiguration?.configuration?.enabled) {
          if (!preparing && now >= nextPreparationAt) launchPreparation(modelConfiguration, now);
          if (
            inferenceInFlight < modelConfiguration.configuration.concurrency &&
            now >= nextInferenceAt &&
            now >= modelBackoffUntil
          )
            launchInference(modelConfiguration, now);
          if (!scanningAutomatic && now >= nextAutomaticAt) {
            nextAutomaticAt = now + 15000;
            scanningAutomatic = true;
            background(async () => {
              try {
                await scanAutomatic();
              } finally {
                scanningAutomatic = false;
              }
            });
          }
        }
      }
    } catch (error) {
      if (!shutdown.signal.aborted && !resources.isBusy(error)) report(error);
    }
    if (!shutdown.signal.aborted && !nudged)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(
          finish,
          canWork() && modelConfiguration?.configuration?.enabled ? 100 : 2000,
        );
        function finish() {
          clearTimeout(timer);
          wake = undefined;
          resolve();
        }
        wake = finish;
      });
    nudged = false;
  }
} finally {
  await Promise.all(running);
  if (!resources.cache) await skillCache.close();
  await resources.close();
  parentPort?.close();
}

async function scanAutomatic() {
  const candidates = await resources.repository.automaticCandidates(automaticAfter, 20);
  for (const candidate of candidates) {
    if (!canWork()) return;
    automaticAfter = candidate.batchId;
    const authority = await resolveAutomaticAiAuthority(
      resources.identities,
      resources.batches,
      candidate.batchId,
      {
        legacyInitiatorUsername: candidate.requestedByUsername,
        serviceAccounts: resources.serviceAccounts,
      },
    );
    if (!authority.actor) {
      await recordSkipped(candidate, authority.unavailableReason);
      continue;
    }
    try {
      await service.createAutomatic(authority.actor, candidate.batchId);
    } catch (error) {
      if (isDomainError(error) && error.code === "AUTH_FORBIDDEN")
        await recordSkipped(
          candidate,
          `自动初析未发起：${authority.actorLabel}缺少当前 AI 或证据权限。`,
        );
      else report(error);
    }
  }
  if (candidates.length < 20) automaticAfter = null;
}

async function recordSkipped(candidate: { batchId: string; projectId: string }, reason: string) {
  const now = clock.now().toISOString();
  await resources.repository.create(
    {
      id: ids.next(),
      batchId: candidate.batchId,
      projectId: candidate.projectId,
      attemptId: null,
      requestedBy: "automatic-skipped",
      status: "failed",
      createdAt: now,
      updatedAt: now,
      total: 0,
      prepared: 0,
      completed: 0,
      failed: 0,
      reason,
      revision: 1,
    },
    "automatic",
  );
}

async function initialize() {
  if (configuration.mode === "lite") {
    const db = await import("@autoforge/db/sqlite");
    const { LocalObjectStore } = await import("@autoforge/object-store/local");
    const { databasePath, migrationsFolder } = configuration;
    const handle = await waitForSqliteStartup({
      signal: shutdown.signal,
      operation: "ai.sqlite.initialize",
      initialize: () =>
        db.createSqliteDatabase({
          databasePath,
          migrationsFolder,
          startupBusyTimeoutMs: 25,
          busyTimeoutMs: 15,
        }),
      reportWaiting: (databaseContention) => parentPort?.postMessage({ databaseContention }),
    });
    if (!handle) process.exit(0); // Shutdown before opening the worker's SQLite connection.
    const objects = new LocalObjectStore(configuration.dataDirectory);
    const archives = new db.SqliteLogArchiveRepository(handle);
    const local = db.createAttemptLogStore(join(configuration.dataDirectory, "attempt-logs"));
    const logs = new db.ArchivedAttemptLogStore(local, archives, objects);
    return {
      repository: new db.SqliteAiAnalysisRepository(handle) as AiAnalysisRepository,
      batches: new db.SqliteRunBatchRepository(handle),
      identities: new db.SqliteIdentityAccessRepository(handle),
      serviceAccounts: new db.SqlitePlatformOperationsRepository(handle),
      logs: new db.SqliteExecutionControlRepository(handle, local, logs),
      objects,
      cache: undefined as CachePort | undefined,
      isBusy: db.isDatabaseLockContentionError,
      close: async () => {
        await logs.close();
        handle.close();
      },
    };
  }
  const db = await import("@autoforge/db/postgres");
  const { MinioObjectStore } = await import("@autoforge/object-store/minio");
  const { RedisCache } = await import("@autoforge/cache/redis");
  const { createClient } = await import("redis");
  const handle = db.createPostgresDatabase({
    connectionString: configuration.databaseUrl,
    migrationsFolder: configuration.migrationsFolder,
    poolMax: 1,
    statementTimeoutMs: 2000,
    lockTimeoutMs: 50,
  });
  await handle.ready;
  const { port, ...minio } = configuration.minio;
  const objects = new MinioObjectStore({ ...minio, ...(port !== undefined ? { port } : {}) });
  const evidencePlatformId = db.logStoragePlatformId(configuration.masterKey);
  const registry = new db.PostgresLogDatabaseRepository(
    handle,
    new AesGcmSecretCipher(configuration.masterKey),
    evidencePlatformId,
    join(configuration.migrationsFolder, "../log-postgresql"),
  );
  const routed = new db.PostgresRoutedAttemptLogStore(
    registry,
    db.readOnlyLegacyAttemptLogs(
      db.createAttemptLogStore(join(configuration.dataDirectory, "attempt-logs")),
    ),
  );
  const logs = new db.ArchivedAttemptLogStore(
    routed,
    new db.PostgresLogArchiveRepository(handle),
    objects,
  );
  const redis = createClient({
    url: configuration.redisUrl,
    socket: { connectTimeout: 1000, reconnectStrategy: false },
    ...redisRuntimeCommandOptions,
  });
  redis.on("error", (error) => report(error));
  let cache: CachePort | undefined;
  try {
    await redis.connect();
    cache = new RedisCache({
      get: (key) => awaitRedisReply(redis.get(key)),
      set: (key, value, options) => awaitRedisReply(redis.set(key, value, options)),
      del: (key) => awaitRedisReply(redis.del(key)),
    });
  } catch (error) {
    report(error);
  }
  return {
    repository: new db.PostgresAiAnalysisRepository(handle) as AiAnalysisRepository,
    batches: new db.PostgresRunBatchRepository(handle),
    identities: new db.PostgresIdentityAccessRepository(handle),
    serviceAccounts: new db.PostgresPlatformOperationsRepository(handle),
    logs: new db.PostgresExecutionControlRepository(handle, logs),
    objects,
    evidencePlatformId,
    cache,
    isBusy: db.isDatabaseLockContentionError,
    close: async () => {
      if (redis.isOpen) redis.destroy();
      await logs.close();
      await handle.close();
    },
  };
}
