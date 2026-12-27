import type { MemoryAdmissionMode } from "@autoforge/contracts/memory-admission";
import type { RuntimeDiagnosticContext } from "@autoforge/contracts/runtime-diagnostics";
/**
 * Web 进程内执行工作线程的配置与消息协议。Lite 与 Full 共用同一线程池，
 * Lite 把 Runner 控制事务与补位调度从 Web 事件循环卸载到工作线程；Full 仅
 * 卸载补位调度，Runner 写事务仍复用主进程仓储。模式差异只体现在本配置的
 * 数据库/对象存储字段。
 */
export type WorkThreadConfiguration = {
  mode: "lite" | "full";
  role?: "diagnostics";
  prioritySignal?: SharedArrayBuffer;
  imports?: { maxJarBytes: number; targetJavaVersion: number };
  migrationsFolder: string;
  attemptLogsDirectory: string;
  dataDirectory: string;
  caseExecutionTimeoutSeconds: number;
  scheduler: {
    memoryAdmissionMode?: MemoryAdmissionMode;
    maximumCpuUtilizationPercent: number;
    maximumMemoryUtilizationPercent: number;
    maximumLoadPerCpu: number;
    metricsMaximumAgeSeconds: number;
    projectMaximumConcurrency: number;
    priorityAgingIntervalMinutes: number;
  };
  sqlite?: { databasePath: string };
  full?: {
    nodeId?: string;
    masterKey?: string;
    databaseUrl: string;
    /** Full 调度工作线程的总连接预算；线程池按实际车道数均分。 */
    databasePoolMax: number;
    minio: {
      endPoint: string;
      port?: number;
      useSSL: boolean;
      accessKey: string;
      secretKey: string;
      bucket: string;
      region: string;
    };
  };
};

export type DiagnosticReadConfiguration =
  | { mode: "lite"; migrationsFolder: string; databasePath: string }
  | { mode: "full"; migrationsFolder: string; databaseUrl: string };

export type PlatformMaintenanceOperation =
  | "notifications"
  | "retention"
  | "log-archives"
  | "orphan-logs"
  | "expired-logs"
  | "temporary-objects";

export type WorkTask =
  | { kind: "cancel-run"; input: unknown }
  | { kind: "read-ddt-cases"; input: unknown }
  | { kind: "purge-ddt-recycle-page"; input: unknown }
  | { kind: "clear-ddt-scope"; input: unknown }
  | { kind: "read-execution-view"; input: unknown }
  | { kind: "read-scheduling-events"; input: unknown }
  | { kind: "read-runner-resource-samples"; input: unknown }
  | { kind: "warmup" }
  | { kind: "trigger-schedules" }
  | { kind: "create-batch"; input: unknown }
  | { kind: "create-single-ddt-case"; input: unknown }
  | { kind: "create-version-case-execution"; input: unknown }
  | { kind: "rerun-case-from-attempt"; input: unknown }
  | { kind: "case-log-rerun-configuration"; input: unknown }
  | { kind: "search-ddt-values"; input: unknown }
  | { kind: "replace-ddt-values"; input: unknown }
  | { kind: "initialize-version"; input: unknown }
  | { kind: "inherit-ddt-cases"; input: unknown }
  | { kind: "inherit-testng-cases"; input: unknown }
  | {
      kind: "parse-file";
      operation:
        | "inspect-jar"
        | "read-jar-source"
        | "parse-ddt"
        | "parse-sr-tags"
        | "parse-ddt-associations"
        | "parse-case-suite-markers";
      input: unknown;
    }
  | { kind: "background-job"; job: unknown }
  | {
      kind: "platform-maintenance";
      operation: PlatformMaintenanceOperation;
    }
  | { kind: "reconcile-attempts"; input: unknown }
  | { kind: "schedule-batch"; batchId: string }
  | {
      kind: "schedule-runner";
      runnerId: string;
      batchLimit: number;
      liveAvailableSlots?: number;
    }
  | { kind: "claim-assignments"; runnerId: string; input: unknown }
  | { kind: "renew-lease"; leaseId: string; input: unknown }
  | { kind: "complete-attempt"; attemptId: string; input: unknown }
  | { kind: "begin-attempt-upload"; attemptId: string; input: unknown }
  | { kind: "recover-expired"; input: unknown }
  | { kind: "resolve-attempt-contexts"; attemptIds: string[] }
  | { kind: "change-batch-scheduling"; batchId: string; input: unknown }
  | { kind: "terminate-batch"; batchId: string; input: unknown }
  | { kind: "append-attempt-log-chunks"; attemptId: string; input: unknown };

export type WorkRequest = { id: number; task: WorkTask };
export type CancelWorkRequest = { id: number; cancel: true };

export type WorkResponse =
  | { id: number; ok: true; value: unknown }
  | {
      id: number;
      ok: false;
      error: {
        runtimeContext?: RuntimeDiagnosticContext;
        name: string;
        message: string;
        code?: string;
        details?: unknown;
        stack?: string;
      };
    };
