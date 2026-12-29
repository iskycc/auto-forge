import { runtimeDiagnosticContext } from "@autoforge/contracts/runtime-diagnostics";
import { parentPort, workerData } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AnalyticsFactRefresh } from "./analytics-fact-refresh.ts";
import { waitForSqliteStartup } from "./sqlite-startup.ts";
import {
  CaseSuiteActivityService,
  DashboardSnapshotService,
  ReadModelSnapshotWorker,
  createReadModelBuilder,
} from "@autoforge/application";

const configuration = z
  .discriminatedUnion("mode", [
    z.object({
      mode: z.literal("lite"),
      databasePath: z.string().min(1),
      migrationsFolder: z.string().min(1),
      refreshFacts: z.boolean().default(true),
      buildInitial: z.boolean().default(false),
    }),
    z.object({
      mode: z.literal("full"),
      databaseUrl: z.string().min(1),
      migrationsFolder: z.string().min(1),
      refreshFacts: z.boolean().default(true),
      buildInitial: z.boolean().default(false),
      poolMax: z.number().int().positive().default(2),
    }),
  ])
  .parse(workerData);

const priority = new Int32Array(z.instanceof(SharedArrayBuffer).parse(workerData.prioritySignal));
const canRefresh = () => Atomics.load(priority, 0) === 0 && !shutdown.signal.aborted;
const shutdown = new AbortController();
parentPort?.on("message", () => shutdown.abort());
const resources = await initialize();
const builder = createReadModelBuilder({
  batches: resources.batches,
  suites: resources.suites,
  statistics: resources.statistics,
  catalog: resources.catalog,
  ddt: resources.ddt,
  operations: resources.operations,
  analysis: resources.analysis,
  clock: resources.clock,
  dashboard: new DashboardSnapshotService(
    resources.dashboard,
    resources.catalog,
    resources.operations,
    resources.clock,
  ),
  suiteActivity: new CaseSuiteActivityService(
    resources.activity,
    resources.suites,
    resources.batches,
    resources.clock,
  ),
});
const worker = new ReadModelSnapshotWorker(
  resources.snapshots,
  builder,
  resources.clock,
  { next: randomUUID },
  reportRefreshError,
  canRefresh,
  () => configuration.buildInitial && Atomics.load(priority, 1) === 0 && !shutdown.signal.aborted,
  resources.isResourceContention,
);
let nextCleanupAt = performance.now() + 60_000;
let qualityRefresh: Promise<void> | undefined;
const factRefresh = new AnalyticsFactRefresh(
  () => resources.operations.tryRebuildAnalyticsFacts(100),
  (error) => reportRefreshError(error, undefined, "analytics.rebuildFacts"),
);
try {
  while (!shutdown.signal.aborted) {
    let refreshed = false;
    let operation = "snapshot.refresh";
    try {
      if (configuration.refreshFacts && canRefresh()) await factRefresh.refreshIfDue();
      // Only the process's maintenance lane starts a quality scan. It yields
      // between windows, so even a single snapshot thread can serve normal pages.
      if (configuration.refreshFacts && !qualityRefresh) {
        qualityRefresh = worker.refreshOne("quality").then(
          () => {
            qualityRefresh = undefined;
          },
          (error) => {
            qualityRefresh = undefined;
            reportRefreshError(error, undefined, "snapshot.quality");
          },
        );
      }
      refreshed = await worker.refreshOne("standard");
      if (configuration.refreshFacts && performance.now() >= nextCleanupAt) {
        nextCleanupAt = performance.now() + 60_000;
        operation = "snapshot.cleanup";
        await worker.cleanup();
      }
    } catch (error) {
      reportRefreshError(error, undefined, operation);
    }
    await delay(refreshed ? 50 : configuration.buildInitial ? 250 : 1_000, undefined, {
      signal: shutdown.signal,
    }).catch((error: unknown) => {
      if (!shutdown.signal.aborted) throw error;
    });
  }
} finally {
  await qualityRefresh;
  await resources.clock.close();
  await resources.close();
  parentPort?.close();
}

async function initialize() {
  if (configuration.mode === "lite") {
    const adapters = await import("@autoforge/db/sqlite");
    const { databasePath, migrationsFolder } = configuration;
    const database = await waitForSqliteStartup({
      signal: shutdown.signal,
      operation: "snapshot.sqlite.initialize",
      initialize: () =>
        adapters.createSqliteDatabase({
          databasePath,
          migrationsFolder,
          startupBusyTimeoutMs: 25,
          busyTimeoutMs: 25,
        }),
      reportWaiting: (context) => parentPort?.postMessage({ kind: "database_contention", context }),
    });
    if (!database) process.exit(0); // Shutdown before opening the worker's SQLite connection.
    return {
      statistics: new adapters.SqlitePlatformStatisticsRepository(database),
      snapshots: new adapters.SqliteReadModelSnapshotRepository(database),
      isResourceContention: adapters.isDatabaseLockContentionError,
      ddt: new adapters.SqliteDdtRepository(database),
      catalog: new adapters.SqliteCaseCatalogRepository(database),
      operations: new adapters.SqlitePlatformOperationsRepository(database),
      analysis: new adapters.SqliteFailureAnalysisRepository(database),
      dashboard: new adapters.SqliteDashboardSnapshotRepository(database),
      activity: new adapters.SqliteCaseSuiteActivityRepository(database),
      suites: new adapters.SqliteCaseSuiteRepository(database),
      batches: new adapters.SqliteRunBatchRepository(database),
      clock: adapters.createLocalClock(),
      close: async () => database.close(),
    };
  }
  const adapters = await import("@autoforge/db/postgres");
  const database = adapters.createPostgresDatabase({
    connectionString: configuration.databaseUrl,
    migrationsFolder: configuration.migrationsFolder,
    // A quality scan holds a repeatable-read connection while reporting its
    // progress and normal snapshots use the ordinary connection.
    poolMax: configuration.refreshFacts
      ? Math.max(2, configuration.poolMax)
      : configuration.poolMax,
    statementTimeoutMs: 2_000,
    lockTimeoutMs: 50,
  });
  try {
    await database.ready;
    return {
      statistics: new adapters.PostgresPlatformStatisticsRepository(database),
      snapshots: new adapters.PostgresReadModelSnapshotRepository(database),
      isResourceContention: adapters.isDatabaseLockContentionError,
      ddt: new adapters.PostgresDdtRepository(database),
      catalog: new adapters.PostgresCaseCatalogRepository(database),
      operations: new adapters.PostgresPlatformOperationsRepository(database),
      analysis: new adapters.PostgresFailureAnalysisRepository(database),
      dashboard: new adapters.PostgresDashboardSnapshotRepository(database),
      activity: new adapters.PostgresCaseSuiteActivityRepository(database),
      suites: new adapters.PostgresCaseSuiteRepository(database),
      batches: new adapters.PostgresRunBatchRepository(database),
      clock: await adapters.createPostgresClock(database, (error) =>
        reportRefreshError(error, undefined, "clock.synchronize"),
      ),
      close: () => database.close(),
    };
  } catch (error) {
    await database.close();
    throw error;
  }
}

function reportRefreshError(
  error: unknown,
  query?: { kind: string; projectId: string },
  operation = "snapshot.refresh",
) {
  const context = runtimeDiagnosticContext(error, {
    operation: query ? `snapshot.build.${query.kind}` : operation,
    database: configuration.mode === "lite" ? "sqlite" : "postgresql",
    ...(query ? { projectId: query.projectId } : {}),
  });
  const contention = resources.isResourceContention(error);
  parentPort?.postMessage({
    kind: contention ? "database_contention" : "background_refresh",
    context,
  });
  process.stderr.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      level: contention ? "warn" : "error",
      message: contention
        ? "Background database operation deferred"
        : "Background read model refresh failed",
      requestId: "read-model-worker",
      ...context,
      ...(!contention
        ? {
            error: (error instanceof Error ? error.message : String(error)).replace(
              /([a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/gi,
              "$1***@",
            ),
          }
        : {}),
    })}\n`,
  );
}
