import { RunnerAuthLogSampler } from "./runner-auth-log-sampler.ts";
import { redactRequestPath } from "./redact-request-path.js";
import { observeHttpRequest } from "./http-request-observer.ts";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { detectRuntimeResources } from "@autoforge/platform-config/runtime-resources";
import { webResourcePlan } from "../src/lib/worker-sizing.ts";
import { runtimePriority } from "../src/lib/runtime-priority.ts";
import { LogReadAdmission } from "./log-read-admission.ts";
import { LogIoPool } from "./log-io-pool.ts";
import { registerLogIo, unregisterLogIo } from "../src/lib/log-io-runtime.ts";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import next from "next";

import { platformClockNow } from "../src/lib/platform-clock-runtime.ts";
import { loadAppConfig } from "../src/lib/config.ts";
import { registerWorkDispatcher, unregisterWorkDispatcher } from "../src/lib/work-runtime.ts";
import { recordHttpRequest, recordRuntimeSample } from "../src/lib/runtime-metrics.ts";
import { TerminalGateway, type TerminalAuditEvent } from "./terminal-gateway.ts";
import { rejectH2cUpgrade } from "./http-upgrade.ts";
import { LogStreamGateway } from "./log-stream-gateway.ts";
import { LogStreamRelay } from "./log-stream-relay.ts";
import { WorkerPool } from "./worker-pool.ts";
import { ReadModelWorkerHost } from "./read-model-worker-host.ts";
import { AiAnalysisWorkerHost } from "./ai-analysis-worker-host.ts";
import {
  registerAiWorkerWake,
  registerPlatformServicesReady,
  registerPlatformStartupSupervisor,
  unregisterAiWorkerWake,
} from "../src/lib/work-runtime.ts";
import { waitForSqliteStartup } from "./sqlite-startup.ts";
import {
  FastPathUnavailable,
  handleRunnerFastPath,
  matchRunnerFastPath,
} from "./runner-fast-path.ts";

const runnerAuthLogSampler = new RunnerAuthLogSampler();
const development = process.env.NODE_ENV !== "production";
const platformConfiguration = loadAppConfig();
const resources = detectRuntimeResources();
const resourcePlan = webResourcePlan(
  resources,
  platformConfiguration.mode,
  platformConfiguration.mode === "full" ? platformConfiguration.databasePoolMax : undefined,
);
runtimePriority().configure(resourcePlan.foregroundCapacity);
log("info", "Runtime resource plan", { ...resourcePlan });
const hostname = platformConfiguration.web.hostname;
const port = platformConfiguration.web.port;
const webDirectory = findWebDirectory(process.cwd());
// Lite 把同步 SQLite Runner 控制事务卸载到工作线程；Full 的 Runner 写路径保留
// 在主线程，只把补位调度交给少量工作线程，避免重复扫描阻塞 HTTP 事件循环。
const workPool = new WorkerPool(
  {
    mode: platformConfiguration.mode,
    imports: {
      maxJarBytes: platformConfiguration.maxJarBytes,
      targetJavaVersion: platformConfiguration.testNgTargetJavaVersion,
    },
    migrationsFolder: platformConfiguration.migrationsFolder,
    attemptLogsDirectory: join(platformConfiguration.dataDirectory, "attempt-logs"),
    dataDirectory: platformConfiguration.dataDirectory,
    caseExecutionTimeoutSeconds: platformConfiguration.caseExecutionTimeoutSeconds,
    scheduler: { ...platformConfiguration.scheduler },
    ...(platformConfiguration.mode === "lite"
      ? { sqlite: { databasePath: platformConfiguration.databasePath } }
      : {
          full: {
            masterKey: platformConfiguration.masterKey,
            ...(platformConfiguration.distributed
              ? {
                  nodeId: platformConfiguration.nodeId!,
                }
              : {}),
            databaseUrl: platformConfiguration.databaseUrl,
            // WorkerPool 会把这一总预算均分给 Full 调度车道，不为每条车道重复
            // 创建同样大的连接池。
            databasePoolMax: platformConfiguration.databasePoolMax,
            minio: { ...platformConfiguration.minio },
          },
        }),
  },
  platformConfiguration.worker.concurrency,
  platformConfiguration.worker.shutdownGraceMs,
  resourcePlan,
);
registerWorkDispatcher(workPool);
const logIo = new LogIoPool(
  join(platformConfiguration.dataDirectory, "attempt-logs"),
  (error) => {
    runtimePriority().report("log_io");
    log("error", "Log I/O unavailable", { error: error.message });
  },
  undefined,
  {
    readLanes: resourcePlan.logReadLanes,
    writeLanes: resourcePlan.logWriteLanes,
    heapMb: resourcePlan.workerHeapMb,
  },
);
registerLogIo(logIo);
const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
eventLoopDelay.enable();
let previousCpu = process.cpuUsage();
let previousSampleAt = performance.now();
const priorityMonitor = setInterval(() => {
  const now = performance.now();
  const cpu = process.cpuUsage();
  const cpuUtilization =
    (cpu.user - previousCpu.user + cpu.system - previousCpu.system) /
    ((now - previousSampleAt) * 1000 * resources.cpuCapacity);
  runtimePriority().observeResources(
    cpuUtilization,
    process.availableMemory() / resources.memoryCapacityBytes,
  );
  previousCpu = cpu;
  previousSampleAt = now;
  recordRuntimeSample(cpuUtilization, eventLoopDelay.max / 1_000_000);
  runtimePriority().observeEventLoopDelay(eventLoopDelay.max / 1_000_000);
  eventLoopDelay.reset();
}, 250);
priorityMonitor.unref();
const readModelWorkers: ReadModelWorkerHost[] = [];
let aiWorker: AiAnalysisWorkerHost | undefined;
const startupAbort = new AbortController();
let sqliteStarting = platformConfiguration.mode === "lite";
let sqliteStartup: Promise<void> | undefined;
if (platformConfiguration.mode === "lite") {
  const configuration = platformConfiguration;
  registerPlatformStartupSupervisor(
    (initialize) => {
      sqliteStartup = waitForSqliteStartup({
        signal: startupAbort.signal,
        operation: "platform.sqlite.initialize",
        initialize,
        reportWaiting: (context) =>
          log("warn", "Lite startup is waiting for SQLite", {
            requestId: "platform-startup",
            ...context,
          }),
      }).then(
        () => undefined,
        (error: unknown) => {
          sqliteStarting = false;
          log("error", "Lite platform startup failed", {
            requestId: "platform-startup",
            error: errorMessage(error),
          });
        },
      );
    },
    () => {
      sqliteStarting = false;
      if (startupAbort.signal.aborted) return;
      try {
        startReadModelWorkers();
        aiWorker = new AiAnalysisWorkerHost(
          {
            mode: "lite",
            databasePath: configuration.databasePath,
            dataDirectory: configuration.dataDirectory,
            migrationsFolder: configuration.migrationsFolder,
            masterKey: configuration.masterKey,
          },
          (error) => log("error", "AI worker unavailable", { error: errorMessage(error) }),
        );
        registerAiWorkerWake(() => aiWorker?.wake());
        void workPool.warmup();
      } catch (error) {
        log("error", "Lite background worker startup failed", {
          requestId: "platform-startup",
          error: errorMessage(error),
        });
      }
    },
  );
} else {
  registerPlatformServicesReady(() => {
    if (startupAbort.signal.aborted) return;
    try {
      // Connect and migrate the primary platform before optional background
      // work competes for database connections or starts a quality index build.
      startReadModelWorkers();
      void workPool.warmup();
    } catch (error) {
      log("error", "Full background worker startup failed", {
        requestId: "platform-startup",
        error: errorMessage(error),
      });
    }
  });
}

function startReadModelWorkers(): void {
  for (let index = 0; index < resourcePlan.snapshotLanes; index++) {
    const configuration = {
      migrationsFolder: platformConfiguration.migrationsFolder,
      heapMb: resourcePlan.workerHeapMb,
      refreshFacts: index === 0,
      buildInitial: index === 0,
      ...(platformConfiguration.mode === "lite"
        ? { mode: "lite" as const, databasePath: platformConfiguration.databasePath }
        : { mode: "full" as const, databaseUrl: platformConfiguration.databaseUrl, poolMax: 1 }),
    };
    readModelWorkers.push(
      new ReadModelWorkerHost(configuration, (error) => {
        runtimePriority().report("background_refresh");
        log("error", "Read model worker unavailable", { error: errorMessage(error) });
      }),
    );
  }
}

if (!development) configureProductionRuntime(webDirectory);

const createNext = next as unknown as typeof import("next/dist/server/next.js").default;
const app = createNext({ dev: development, dir: webDirectory, hostname, port });
await app.prepare();

const requestHandler = app.getRequestHandler();
const nextUpgradeHandler = app.getUpgradeHandler();
const terminalGateway = new TerminalGateway(
  platformConfiguration.terminalAccessToken,
  log,
  recordTerminalAudit,
  platformClockNow,
);
const logStreamGateway = new LogStreamGateway(
  platformConfiguration.terminalAccessToken,
  log,
  platformClockNow,
);
const logStreamRelay = await LogStreamRelay.create({
  mode: platformConfiguration.mode,
  ...(platformConfiguration.mode === "full" ? { redisUrl: platformConfiguration.redisUrl } : {}),
  gateway: logStreamGateway,
  logger: log,
});
const runtime = globalThis as typeof globalThis & {
  __autoforgePublishAttemptLogs?: Parameters<LogStreamGateway["publish"]> extends [
    infer AttemptId,
    infer Chunks,
  ]
    ? (attemptId: AttemptId, chunks: Chunks) => void
    : never;
};
runtime.__autoforgePublishAttemptLogs = (attemptId, chunks) =>
  logStreamRelay.publish(attemptId, chunks);
const logReadAdmission = new LogReadAdmission(resourcePlan.logReadLanes * 8);
const server = createServer((request, response) => {
  const currentRequestId = requestId(request.headers["x-request-id"]);
  request.headers["x-request-id"] = currentRequestId;
  response.setHeader("X-Request-Id", currentRequestId);
  observeHttpRequest(
    request,
    response,
    currentRequestId,
    recordHttpRequest,
    log,
    runnerAuthLogSampler,
  );
  if (sqliteStarting && isPlatformPage(request.url)) {
    response.writeHead(503, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "Retry-After": "2",
      "X-Content-Type-Options": "nosniff",
    });
    response.end("平台数据库正在启动，请稍后刷新页面。");
    return;
  }
  const admission = logReadAdmission.acquire(request.method, request.url);
  if (!admission.admitted) {
    runtimePriority().report("log_io");
    const apiRequest = request.url?.startsWith("/api/");
    response.writeHead(503, {
      "Content-Type": apiRequest ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
      "Retry-After": "2",
      "Cache-Control": "no-store",
    });
    response.end(
      apiRequest
        ? JSON.stringify({
            error: {
              code: "PLATFORM_LOG_BUSY",
              message: "日志服务繁忙，请稍后重试。",
              requestId: currentRequestId,
            },
          })
        : "日志服务繁忙，请稍后重试。",
    );
    return;
  }
  response.once("finish", admission.release);
  response.once("close", admission.release);
  if (platformConfiguration.mode === "full" && platformConfiguration.nodeId) {
    response.setHeader("X-Autoforge-Node", platformConfiguration.nodeId);
  }
  const fastPathRoute = matchRunnerFastPath(request.method, request.url);
  if (fastPathRoute) {
    // 执行机协议高频写路径绕过 Next.js 路由，直接复用同一份应用服务；
    // 服务尚未就绪时回退 Next.js 路由，行为与纯路由模式一致。
    handleRunnerFastPath(fastPathRoute, request, response, currentRequestId).catch(
      (error: unknown) => {
        if (error instanceof FastPathUnavailable) {
          forwardToNext();
          return;
        }
        logFastPathFailure(error);
        if (!response.headersSent) response.writeHead(500, { "Content-Type": "text/plain" });
        response.end("Internal Server Error");
      },
    );
    return;
  }
  forwardToNext();

  function forwardToNext(): void {
    requestHandler(request, response).catch((error: unknown) => {
      logFastPathFailure(error);
      if (!response.headersSent) response.writeHead(500, { "Content-Type": "text/plain" });
      response.end("Internal Server Error");
    });
  }

  function logFastPathFailure(error: unknown): void {
    log("error", "HTTP request failed", {
      requestId: currentRequestId,
      path: request.url,
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

server.on("upgrade", (request, socket, head) => {
  if (rejectH2cUpgrade(request, socket)) {
    log("warn", "Rejected unsupported plaintext HTTP/2 upgrade", { path: request.url });
    return;
  }
  if (logStreamGateway.handles(request)) {
    logStreamGateway.upgrade(request, socket, head);
    return;
  }
  if (terminalGateway.handles(request)) {
    terminalGateway.upgrade(request, socket, head);
    return;
  }
  nextUpgradeHandler(request, socket, head).catch((error: unknown) => {
    log("error", "Next.js WebSocket upgrade failed", {
      path: request.url,
      error: error instanceof Error ? error.message : "Unknown error",
    });
    socket.destroy();
  });
});

server.listen(port, hostname, () => {
  log("info", "AutoForge control plane listening", { hostname, port });
});

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void shutdown(signal));
}

async function shutdown(signal: "SIGINT" | "SIGTERM"): Promise<void> {
  unregisterAiWorkerWake();
  if (shuttingDown) return;
  shuttingDown = true;
  startupAbort.abort();
  log("info", "AutoForge control plane draining", { signal });
  await terminalGateway.close();
  await logStreamRelay.close();
  await logStreamGateway.close();
  delete runtime.__autoforgePublishAttemptLogs;
  unregisterWorkDispatcher(workPool);
  clearInterval(priorityMonitor);
  eventLoopDelay.disable();
  server.closeIdleConnections();
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      server.closeAllConnections();
      resolve();
    }, 30_000);
    timeout.unref();
    server.close(() => {
      clearTimeout(timeout);
      resolve();
    });
  });
  const serviceRuntime = globalThis as typeof globalThis & {
    __autoforgeClosePlatformServices?: () => Promise<void>;
  };
  await sqliteStartup;
  const results = await Promise.allSettled([
    app.close(),
    aiWorker?.close(),
    workPool.close(),
    ...readModelWorkers.map((worker) => worker.close()),
    logIo.close(),
    serviceRuntime.__autoforgeClosePlatformServices?.() ?? Promise.resolve(),
  ]);
  unregisterLogIo(logIo);
  const failures = results.filter((result) => result.status === "rejected");
  for (const failure of failures) {
    log("error", "AutoForge shutdown step failed", {
      error: failure.status === "rejected" ? errorMessage(failure.reason) : "Unknown error",
    });
  }
  process.exit(failures.length === 0 ? 0 : 1);
}

function isPlatformPage(requestTarget: string | undefined): boolean {
  const path = requestTarget?.split("?", 1)[0] ?? "/";
  return !/^\/(?:api|_next)(?:\/|$)/u.test(path) && !/\.[^/]+$/u.test(path);
}

function findWebDirectory(startDirectory: string): string {
  for (const candidate of [resolve(startDirectory), resolve(startDirectory, "apps", "web")]) {
    if (existsSync(join(candidate, "next.config.ts")) || existsSync(join(candidate, ".next"))) {
      return candidate;
    }
  }
  throw new Error("Unable to locate the AutoForge Next.js application directory.");
}

function configureProductionRuntime(directory: string): void {
  const requiredFilesPath = join(directory, ".next", "required-server-files.json");
  const requiredFiles = JSON.parse(readFileSync(requiredFilesPath, "utf8")) as {
    config?: unknown;
  };
  if (!requiredFiles.config) throw new Error("Next.js production configuration is missing.");
  process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(requiredFiles.config);
}

function log(level: "info" | "warn" | "error", message: string, fields: object = {}): void {
  const safeFields =
    "path" in fields && typeof fields.path === "string"
      ? { ...fields, path: redactRequestPath(fields.path) }
      : fields;
  const entry = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    message,
    ...safeFields,
  });
  if (level === "error") process.stderr.write(`${entry}\n`);
  else process.stdout.write(`${entry}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

function requestId(value: string | string[] | undefined): string {
  const candidate = Array.isArray(value) ? value[0] : value;
  return candidate && /^[A-Za-z0-9._:-]{8,128}$/.test(candidate) ? candidate : randomUUID();
}

async function recordTerminalAudit(event: TerminalAuditEvent): Promise<void> {
  const runtime = globalThis as typeof globalThis & {
    __autoforgeRecordTerminalAudit?: (auditEvent: TerminalAuditEvent) => Promise<void>;
  };
  if (!runtime.__autoforgeRecordTerminalAudit) {
    throw new Error("Terminal audit port is not initialized.");
  }
  await runtime.__autoforgeRecordTerminalAudit(event);
}
