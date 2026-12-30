/**
 * 自托管服务与 Next Route Handler 共享的进程内边界。此文件刻意不导入工作区包，
 * 使 NodeNext 编译的 server 入口不会直接执行尚未打包的 TypeScript workspace 源码。
 */
import type { PlatformMaintenanceOperation } from "../../server/work-protocol.ts";

export interface WorkDispatcher {
  readonly backgroundConcurrency?: number;
  listSchedulingEvents?(input: unknown): Promise<unknown>;
  readRunnerResourceSamples?(input: unknown): Promise<unknown>;
  readDdtCases?(input: unknown): Promise<unknown>;
  purgeDdtRecyclePage?(input: unknown, signal: AbortSignal): Promise<unknown>;
  clearDdtScope?(input: unknown, signal: AbortSignal): Promise<unknown>;
  readExecutionView?(input: unknown): Promise<unknown>;
  cancelExecutionRun?(input: unknown): Promise<unknown>;
  createBatch?(input: unknown): Promise<unknown>;
  createSingleDdtCase?(input: unknown): Promise<unknown>;
  createVersionCaseExecution?(input: unknown): Promise<unknown>;
  rerunCaseFromAttempt?(input: unknown): Promise<unknown>;
  getCaseLogRerunConfiguration?(input: unknown): Promise<unknown>;
  searchDdtValues?(input: unknown, signal: AbortSignal): Promise<unknown>;
  replaceDdtValues?(input: unknown, signal: AbortSignal): Promise<unknown>;
  initializeVersion?(input: unknown, signal: AbortSignal): Promise<unknown>;
  inheritTestNgCases?(input: unknown, signal: AbortSignal): Promise<unknown>;
  inheritDdtCases?(input: unknown, signal: AbortSignal): Promise<unknown>;
  triggerDueSchedules?(): Promise<number>;
  parseFile?(
    operation:
      | "inspect-jar"
      | "read-jar-source"
      | "parse-ddt"
      | "parse-sr-tags"
      | "parse-ddt-associations"
      | "parse-case-suite-markers",
    input: unknown,
  ): Promise<unknown>;
  executeBackgroundJob(job: unknown, signal: AbortSignal): Promise<void>;
  runPlatformMaintenance(operation: PlatformMaintenanceOperation): Promise<boolean>;
  scheduleBatch(batchId: string): Promise<unknown>;
  scheduleForRunner(
    runnerId: string,
    batchLimit: number,
    liveAvailableSlots?: number,
  ): Promise<number>;
  appendAttemptLogChunks(input: unknown): Promise<unknown>;
  claimAssignments(input: unknown): Promise<unknown>;
  reconcileAttempts(input: unknown): Promise<unknown>;
  renewLease(input: unknown): Promise<unknown>;
  completeAttempt(input: unknown): Promise<unknown>;
  beginAttemptUpload(input: unknown): Promise<unknown>;
  recoverExpired(input: unknown): Promise<unknown>;
  resolveAttemptSchedulingContexts(attemptIds: readonly string[]): Promise<unknown>;
  changeBatchScheduling(input: unknown): Promise<boolean>;
  terminateBatch(input: unknown): Promise<number>;
  close(): Promise<void>;
}

type PlatformServicesInitializer = () => Promise<unknown>;

const runtime = globalThis as typeof globalThis & {
  __autoforgeWorkDispatcher?: WorkDispatcher;
  __autoforgeWakeAiWorker?: () => void;
  __autoforgeSupervisePlatformStartup?: (initialize: PlatformServicesInitializer) => void;
  __autoforgeOnPlatformServicesReady?: () => void;
};

export function registerPlatformStartupSupervisor(
  start: (initialize: PlatformServicesInitializer) => void,
  onReady: () => void,
) {
  runtime.__autoforgeSupervisePlatformStartup = start;
  registerPlatformServicesReady(onReady);
}

export function registerPlatformServicesReady(onReady: () => void) {
  runtime.__autoforgeOnPlatformServicesReady = onReady;
}

export function supervisePlatformStartup(initialize: PlatformServicesInitializer): boolean {
  const start = runtime.__autoforgeSupervisePlatformStartup;
  if (!start) return false;
  delete runtime.__autoforgeSupervisePlatformStartup;
  start(initialize);
  return true;
}

export function notifyPlatformServicesReady(): void {
  const onReady = runtime.__autoforgeOnPlatformServicesReady;
  delete runtime.__autoforgeOnPlatformServicesReady;
  onReady?.();
}

export function registerAiWorkerWake(wake: () => void) {
  runtime.__autoforgeWakeAiWorker = wake;
}
export function unregisterAiWorkerWake() {
  delete runtime.__autoforgeWakeAiWorker;
}
export function wakeAiWorker() {
  runtime.__autoforgeWakeAiWorker?.();
}

export function registerWorkDispatcher(dispatcher: WorkDispatcher): void {
  runtime.__autoforgeWorkDispatcher = dispatcher;
}

export function unregisterWorkDispatcher(dispatcher: WorkDispatcher): void {
  if (runtime.__autoforgeWorkDispatcher === dispatcher) {
    delete runtime.__autoforgeWorkDispatcher;
  }
}

export function workDispatcher(): WorkDispatcher | undefined {
  return runtime.__autoforgeWorkDispatcher;
}
