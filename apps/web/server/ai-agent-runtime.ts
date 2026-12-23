import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { aiAgentWebhookUrlSchema } from "@autoforge/contracts";
import {
  AI_AGENT_MODEL_RETRY_MS,
  AiAgentConversations,
  AiAgentOperations,
  AiAgentService,
  AiAgentWorker,
  type AiAgentClaimLane,
  type CachePort,
  type WorkerLogger,
} from "@autoforge/application";
import { runtimeDiagnosticContext } from "@autoforge/contracts/runtime-diagnostics";
import { OpenAiCompatibleGateway } from "./ai-model-gateway";

type OperationDependencies = ConstructorParameters<typeof AiAgentOperations>[0];
type WorkerDependencies = ConstructorParameters<typeof AiAgentWorker>[0];
type AiAgentWorkerOptions = { requestConcurrency: number; workerHeadStartMs?: number };

export function createAiAgentRuntime(
  dependencies: Omit<
    WorkerDependencies,
    "operations" | "conversations" | "model" | "callback" | "reportFailure"
  > &
    OperationDependencies & { cache: Pick<CachePort, "get" | "set"> },
  logger: WorkerLogger,
  options: AiAgentWorkerOptions,
) {
  const service = new AiAgentService({
    ...dependencies,
    wakeWorker: () => loop.wakeForSubmission(),
    reportHttpReplyFailure: (error, requestId) =>
      logger.info("AI Agent HTTP reply deferred", {
        ...runtimeDiagnosticContext(error, { operation: "ai-agent.http-reply" }),
        ...(requestId ? { agentRequestId: requestId } : {}),
      }),
    keys: {
      issue: () => `af_agent_${randomBytes(32).toString("base64url")}`,
      hash: (key) => createHash("sha256").update(key).digest("hex"),
      equal: (left, right) =>
        left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right)),
    },
  });
  const worker = new AiAgentWorker({
    ...dependencies,
    operations: new AiAgentOperations(dependencies),
    conversations: new AiAgentConversations({
      ...dependencies,
      reportCacheFailure: (error) =>
        logger.info("AI Agent conversation cache unavailable", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        }),
    }),
    reportFailure: (error, requestId) =>
      logger.error("AI Agent request failed", {
        ...runtimeDiagnosticContext(error, { operation: "ai-agent.process" }),
        agentRequestId: requestId,
        errorName: error instanceof Error ? error.name : "UnknownError",
      }),
    model: new OpenAiCompatibleGateway(),
    callback: {
      async post(input) {
        const target = new URL(aiAgentWebhookUrlSchema.parse(input.url));
        const response = await fetch(target, {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json; charset=utf-8",
            "idempotency-key": input.requestId,
          },
          body: JSON.stringify(input.payload),
          signal: input.signal,
        });
        await response.body?.cancel();
        return response.status;
      },
    },
  });
  const loop = new AiAgentBackgroundLoop(worker, logger, options);
  return { service, loop };
}

export function aiAgentResourceUrl(
  resource: "run-batches" | "case-suites",
  id: string,
  publicBaseUrl: string | undefined,
) {
  return aiAgentWorkspaceUrl(`/${resource}/${encodeURIComponent(id)}`, publicBaseUrl);
}

export function aiAgentWorkspaceUrl(path: string, publicBaseUrl: string | undefined) {
  return publicBaseUrl ? new URL(path, publicBaseUrl).toString() : path;
}

class AiAgentBackgroundLoop {
  private readonly sleepers = new Set<() => void>();
  private wakeVersion = 0;
  private submissionWake: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly worker: AiAgentWorker,
    private readonly logger: WorkerLogger,
    private readonly options: AiAgentWorkerOptions,
  ) {}

  wake() {
    this.wakeVersion++;
    for (const finish of this.sleepers) finish();
  }

  wakeForSubmission() {
    const delay = this.options.workerHeadStartMs ?? 0;
    if (delay === 0) {
      this.wake();
      return;
    }
    this.submissionWake ??= setTimeout(() => {
      this.submissionWake = undefined;
      this.wake();
    }, delay);
  }

  async run(signal: AbortSignal) {
    const wake = () => this.wake();
    signal.addEventListener("abort", wake, { once: true });
    try {
      await Promise.all([
        ...Array.from({ length: this.options.requestConcurrency }, () =>
          this.runLane(signal, "request"),
        ),
        this.runLane(signal, "callback"),
      ]);
    } finally {
      clearTimeout(this.submissionWake);
      signal.removeEventListener("abort", wake);
    }
  }

  private async runLane(signal: AbortSignal, lane: AiAgentClaimLane) {
    const minimumAgeMs = this.options.workerHeadStartMs ?? 0;
    let retryAt = Infinity;
    while (!signal.aborted) {
      const wakeVersion = this.wakeVersion;
      try {
        const result = await this.worker.processNext(signal, lane, minimumAgeMs);
        if (result) {
          if (result.callbackReady) this.wake();
          if (result.retryAfterMs !== undefined) {
            retryAt = Math.min(retryAt, performance.now() + result.retryAfterMs);
            // Queued requests often share the reason for a deferral. Avoid scanning them all
            // while the model has no free quota or the database is under pressure.
            if (lane === "request")
              await delay(Math.min(AI_AGENT_MODEL_RETRY_MS, result.retryAfterMs), undefined, {
                signal,
              });
          }
          continue;
        }
      } catch (error) {
        if (signal.aborted) return;
        this.logger.error(
          "AI Agent background operation deferred",
          runtimeDiagnosticContext(error, { operation: "ai-agent.process" }),
        );
      }
      await this.wait(
        signal,
        wakeVersion,
        Math.max(50, Math.min(5_000, retryAt - performance.now())),
      );
      if (retryAt <= performance.now()) retryAt = Infinity;
    }
  }

  private wait(signal: AbortSignal, wakeVersion: number, delayMs: number) {
    if (wakeVersion !== this.wakeVersion || signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.sleepers.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, delayMs);
      this.sleepers.add(finish);
    });
  }
}
