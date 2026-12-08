import { setTimeout as delay } from "node:timers/promises";
import {
  isRuntimeDatabaseContention,
  runtimeDiagnosticContext,
  type RuntimeDiagnosticContext,
} from "@autoforge/contracts/runtime-diagnostics";

/** Wait for a usable SQLite connection without repeatedly recreating listeners or workers. */
export async function waitForSqliteStartup<Result>(options: {
  signal: AbortSignal;
  operation: string;
  initialize: () => Result | Promise<Result>;
  reportWaiting: (context: RuntimeDiagnosticContext) => void;
}): Promise<Result | undefined> {
  const { signal, operation, initialize, reportWaiting } = options;
  let retryDelayMs = 250;
  let reported = false;
  while (!signal.aborted) {
    try {
      return await initialize();
    } catch (error) {
      const context = runtimeDiagnosticContext(error, { operation, database: "sqlite" });
      if (!isRuntimeDatabaseContention(context)) throw error;
      if (!reported) {
        reportWaiting(context);
        reported = true;
      }
      try {
        await delay(retryDelayMs, undefined, { signal });
      } catch (delayError) {
        if (!signal.aborted) throw delayError;
      }
      retryDelayMs = Math.min(retryDelayMs * 2, 5_000);
    }
  }
  return undefined;
}
