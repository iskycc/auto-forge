import { DomainError, isDomainError, type AuthenticatedIdentity } from "@autoforge/domain";
import {
  AI_AGENT_DEFAULT_WEBHOOK_MAPPINGS,
  aiAgentTools,
  readAiAgentToolCall,
} from "@autoforge/contracts";
import {
  isRuntimeDatabaseContention,
  runtimeDiagnosticContext,
} from "@autoforge/contracts/runtime-diagnostics";
import {
  AI_AGENT_MODEL_RETRY_MS,
  hasNewAiAgentReply,
  type AiAgentCallback,
  type AiAgentClaimLane,
  type AiAgentRepository,
  type AiAgentTransition,
  type AiAgentWork,
} from "./ai-agent-ports";
import { aiAgentTextTokens, type AiAgentConversations } from "./ai-agent-conversations";
import { aiAgentReply, type AiAgentOperations } from "./ai-agent-operations";
import { formatAiAgentReportTime } from "./ai-agent-report-time";
import { aiAgentInstructions, readActiveExecutionQuestion } from "./ai-agent-tools";
import {
  aiAgentAuthorizationRevoked,
  authorizedAiAgentReply,
  resolveAiAgentActor,
} from "./ai-agent-access";
import { AI_KEY_PURPOSE } from "./ai-analysis";
import {
  isAiModelRequestError,
  type AiAnalysisRepository,
  type AiModelGatewayPort,
} from "./ai-analysis-ports";
import type { Clock, IdentityAccessRepository, IdGenerator, SecretCipherPort } from "./ports";

const callbackRetriesMs = [10_000, 30_000, 120_000, 600_000, 1_800_000];
const currentToolTokens = aiAgentTextTokens(JSON.stringify(aiAgentTools));

export class AiAgentWorker {
  constructor(
    private readonly dependencies: {
      requests: AiAgentRepository;
      operations: AiAgentOperations;
      conversations: AiAgentConversations;
      identities: IdentityAccessRepository;
      models: Pick<
        AiAnalysisRepository,
        "configuration" | "reserveModel" | "releaseModel" | "coolDown"
      >;
      model: AiModelGatewayPort;
      cipher: SecretCipherPort;
      callback: AiAgentCallback;
      clock: Clock;
      ids: IdGenerator;
      timeZone(): string;
      canWork(): boolean;
      reportFailure(error: unknown, requestId: string): void;
    },
  ) {}

  async processNext(
    signal: AbortSignal,
    lane: AiAgentClaimLane,
    minimumAgeMs: number,
  ): Promise<{ retryAfterMs?: number; callbackReady: boolean } | null> {
    if (signal.aborted || !this.dependencies.canWork()) return null;
    const { requests, ids, clock } = this.dependencies;
    const now = clock.now();
    const work = await requests.claim({
      leaseToken: ids.next(),
      now: now.toISOString(),
      expiresAt: this.after(360_000),
      lane,
      ...(minimumAgeMs > 0
        ? { createdBefore: new Date(now.getTime() - minimumAgeMs).toISOString() }
        : {}),
    });
    if (!work) return null;
    let next: AiAgentTransition;
    try {
      next = await this.process(work, signal);
    } catch (error) {
      if (signal.aborted) next = { phase: work.phase };
      else if (
        isRuntimeDatabaseContention(
          runtimeDiagnosticContext(error, { operation: "ai-agent.process" }),
        )
      )
        next = {
          phase: work.phase,
          availableAt: this.after(3_000),
          errorSummary: "平台数据库繁忙，后台将重试。",
        };
      else if (isDomainError(error)) next = aiAgentReply(error.message);
      else {
        this.dependencies.reportFailure(error, work.id);
        next = aiAgentReply("助手处理请求时遇到平台错误。请凭请求标识核对执行记录后重试。");
      }
    }
    const committedAt = clock.now().toISOString();
    const committed = await requests.transition(work, next, committedAt);
    if (committed && hasNewAiAgentReply(work, next))
      await this.dependencies.conversations.warm(work);
    return {
      callbackReady:
        committed &&
        work.phase !== "callback" &&
        next.phase === "callback" &&
        (!work.httpReplyDeadlineAt || work.httpReplyDeadlineAt <= committedAt),
      ...(next.availableAt
        ? { retryAfterMs: Math.max(0, Date.parse(next.availableAt) - clock.now().getTime()) }
        : {}),
    };
  }

  private async process(work: AiAgentWork, signal: AbortSignal): Promise<AiAgentTransition> {
    signal.throwIfAborted();
    const actor = await resolveAiAgentActor(this.dependencies, work.actorId);
    if (work.phase === "callback") return this.deliver(work, actor, signal);
    if (!actor) return aiAgentReply(aiAgentAuthorizationRevoked);
    const { operations } = this.dependencies;
    switch (work.phase) {
      case "queued": {
        const choice = choiceNumber(work.content);
        if (choice === null) return this.requestPlan(work, actor, signal);
        const previous = await this.dependencies.conversations.previousReply(work);
        return operations.choose(actor, previous, choice);
      }
      case "action":
        return operations.apply(work, actor);
      case "waiting":
        return operations.acknowledgeRecordedExecution(work, actor);
      default:
        throw new Error(`助手请求 ${work.id} 的处理阶段无效。`);
    }
  }

  private async requestPlan(
    work: AiAgentWork,
    requester: AuthenticatedIdentity,
    signal: AbortSignal,
  ): Promise<AiAgentTransition> {
    const { models, model, ids, clock, cipher, operations, conversations, timeZone } =
      this.dependencies;
    const zone = timeZone();
    const activeExecutionQuery = readActiveExecutionQuestion(work.content);
    if (activeExecutionQuery) return operations.plan(requester, activeExecutionQuery, zone);

    const settings = await models.configuration();
    const configuration = settings.configuration;
    if (!configuration) return aiAgentReply("平台尚未配置助手使用的大模型，请联系管理员。");
    const instructions = `${aiAgentInstructions}\n本轮提交时间 ${formatAiAgentReportTime(new Date(work.createdAt), zone)}。`;
    const minimumTokens =
      currentToolTokens +
      aiAgentTextTokens(instructions) +
      aiAgentTextTokens(work.content) +
      configuration.outputTokens;
    const budget = Math.min(configuration.contextTokens, configuration.tokensPerMinute);
    if (minimumTokens > budget)
      return aiAgentReply(
        "这次请求超过模型的上下文或用量限制，请缩短内容或联系管理员调整模型配置。",
      );
    const history = await conversations.messages(work, requester, budget - minimumTokens);
    signal.throwIfAborted();
    if (!this.dependencies.canWork())
      return { phase: "queued", availableAt: this.after(AI_AGENT_MODEL_RETRY_MS) };
    const token = ids.next();
    if (
      !(await models.reserveModel({
        token,
        revision: settings.revision,
        now: clock.now().toISOString(),
        expiresAt: this.after(configuration.timeoutSeconds * 1000 + 15_000),
        tokens: minimumTokens + history.tokens,
        configuration,
        assistant: { requestId: work.id, leaseToken: work.leaseToken },
      }))
    )
      return { phase: "queued", availableAt: this.after(AI_AGENT_MODEL_RETRY_MS) };
    const timeout = AbortSignal.timeout(configuration.timeoutSeconds * 1000);
    let reply: Awaited<ReturnType<AiModelGatewayPort["complete"]>>;
    try {
      reply = await model.complete({
        configuration,
        apiKey: settings.encryptedKey ? cipher.decrypt(settings.encryptedKey, AI_KEY_PURPOSE) : "",
        messages: [
          { role: "system", content: instructions },
          ...history.messages,
          { role: "user", content: work.content },
        ],
        tools: aiAgentTools,
        signal: AbortSignal.any([signal, timeout]),
      });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      const modelError = isAiModelRequestError(error) ? error : null;
      if (
        (timeout.aborted || modelError?.retryable) &&
        work.modelFailures < configuration.maximumRetries
      ) {
        const retryAt = this.after(
          Math.max(modelError?.retryAfterMs ?? 0, 1_000 * 2 ** work.modelFailures),
        );
        if (modelError?.retryAfterMs) await models.coolDown(retryAt);
        return {
          phase: "queued",
          modelFailures: work.modelFailures + 1,
          availableAt: retryAt,
          errorSummary: "模型请求暂时失败，等待重试。",
        };
      }
      return aiAgentReply("大模型暂时无法处理该请求，请稍后重新提交或联系管理员。");
    } finally {
      await models.releaseModel(token);
    }
    const call = readAiAgentToolCall(reply);
    if (!call) return aiAgentReply("未能识别有效的助手操作，请明确目标和要执行的操作后重试。");
    const actor = await resolveAiAgentActor(this.dependencies, work.actorId);
    return actor ? operations.plan(actor, call, zone) : aiAgentReply(aiAgentAuthorizationRevoked);
  }

  private async deliver(
    work: AiAgentWork,
    actor: AuthenticatedIdentity | null,
    signal: AbortSignal,
  ): Promise<AiAgentTransition> {
    if (!work.result)
      throw new DomainError("AI_AGENT_RESULT_UNAVAILABLE", "助手请求结果暂不可用。");
    const result = authorizedAiAgentReply(work.result, actor);
    const reply = { username: work.username, message: result.content };
    const mappings = work.webhookMappings.length
      ? work.webhookMappings
      : AI_AGENT_DEFAULT_WEBHOOK_MAPPINGS;
    const payload = Object.fromEntries(
      mappings.map((mapping) => [
        mapping.field,
        mapping.source === "literal" ? mapping.value : reply[mapping.source],
      ]),
    );
    const callbackAttempts = work.callbackAttempts + 1;
    let status: number | undefined;
    try {
      status = await this.dependencies.callback.post({
        url: work.webhookUrl,
        requestId: work.id,
        payload,
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
    } catch {
      if (signal.aborted) throw signal.reason;
    }
    if (status !== undefined && status >= 200 && status < 300)
      return { phase: "delivered", callbackAttempts, result, errorSummary: null };
    const wait = callbackRetriesMs[work.callbackAttempts];
    const retryable = status === undefined || status === 408 || status === 429 || status >= 500;
    const errorSummary =
      status === undefined ? "Webhook 连接失败或超时。" : `Webhook 返回 HTTP ${status}。`;
    return wait !== undefined && retryable
      ? { phase: "callback", callbackAttempts, result, errorSummary, availableAt: this.after(wait) }
      : { phase: "delivery_failed", callbackAttempts, result, errorSummary };
  }

  private after(milliseconds: number) {
    return new Date(this.dependencies.clock.now().getTime() + milliseconds).toISOString();
  }
}

function choiceNumber(content: string): number | null {
  const choice =
    /^(?:选(?:择)?\s*)?第\s*([1-9][0-9]{0,2}|[一二两三四五六七八九十])\s*[个项][。!！]?$/u.exec(
      content.normalize("NFKC").trim(),
    )?.[1];
  if (!choice) return null;
  const numeric = Number(choice);
  return Number.isNaN(numeric)
    ? " 一二三四五六七八九十".indexOf(choice === "两" ? "二" : choice)
    : numeric;
}
