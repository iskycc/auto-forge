import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { aiAgentWebhookUrlSchema } from "@autoforge/contracts";
import {
  AiAgentConversations,
  AiAgentOperations,
  AiAgentService,
  AiAgentWorker,
  type CachePort,
  type WorkerLogger,
} from "@autoforge/application";
import { runtimeDiagnosticContext } from "@autoforge/contracts/runtime-diagnostics";
import { OpenAiCompatibleGateway } from "./ai-model-gateway";

type OperationDependencies = ConstructorParameters<typeof AiAgentOperations>[0];
type WorkerDependencies = ConstructorParameters<typeof AiAgentWorker>[0];

export function createAiAgentRuntime(
  dependencies: Omit<
    WorkerDependencies,
    "operations" | "conversations" | "model" | "callback" | "reportFailure"
  > &
    OperationDependencies & { cache: Pick<CachePort, "get" | "set"> },
  logger: WorkerLogger,
) {
  const service = new AiAgentService({
    ...dependencies,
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
  return { service, loop: new AiAgentBackgroundLoop(worker, logger) };
}

export function aiAgentResourceUrl(
  resource: "run-batches" | "case-suites",
  id: string,
  publicBaseUrl: string | undefined,
) {
  const path = `/${resource}/${encodeURIComponent(id)}`;
  return publicBaseUrl ? new URL(path, publicBaseUrl).toString() : path;
}

class AiAgentBackgroundLoop {
  private pending = false;
  private resume: (() => void) | undefined;

  constructor(
    private readonly worker: AiAgentWorker,
    private readonly logger: WorkerLogger,
  ) {}

  wake() {
    this.pending = true;
    this.resume?.();
  }

  async run(signal: AbortSignal) {
    while (!signal.aborted) {
      this.pending = false;
      try {
        if (await this.worker.processNext(signal)) continue;
      } catch (error) {
        this.logger.error(
          "AI Agent background operation deferred",
          runtimeDiagnosticContext(error, { operation: "ai-agent.process" }),
        );
      }
      await this.wait(signal);
    }
  }

  private wait(signal: AbortSignal) {
    if (this.pending || signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.resume = undefined;
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, 5_000);
      this.resume = finish;
      signal.addEventListener("abort", finish, { once: true });
    });
  }
}
