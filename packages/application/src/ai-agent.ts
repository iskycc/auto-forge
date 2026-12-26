import {
  aiAgentHistoryCursorSchema,
  aiAgentHistoryQuerySchema,
  aiAgentIdSchema,
  aiAgentRequestKeySchema,
  aiAgentSettingsInputSchema,
  aiAgentSubmissionSchema,
  type AiAgentHistoryPage,
  type AiAgentResultView,
  type AiAgentSettings,
} from "@autoforge/contracts";
import { DomainError, type AuthenticatedIdentity } from "@autoforge/domain";
import { authorizedAiAgentReply, canRepresent, resolveAiAgentActor } from "./ai-agent-access";
import { AiAgentHttpReplies, readBeforeAbort } from "./ai-agent-http-replies";
import type {
  AiAgentHttpReply,
  AiAgentKeys,
  AiAgentRepository,
  AiAgentRequest,
  AiAgentStoredSettings,
} from "./ai-agent-ports";
import type { AiAnalysisRepository } from "./ai-analysis-ports";
import { normalizeIdentityUsername } from "./manage-identity-access";
import type { Clock, IdentityAccessRepository, IdGenerator } from "./ports";

export class AiAgentService {
  private readonly httpReplies: AiAgentHttpReplies;

  constructor(
    private readonly dependencies: {
      requests: AiAgentRepository;
      identities: IdentityAccessRepository;
      models: Pick<AiAnalysisRepository, "configuration">;
      keys: AiAgentKeys;
      clock: Clock;
      ids: IdGenerator;
      reportHttpReplyFailure(error: unknown, requestId?: string): void;
      wakeWorker(): void;
    },
  ) {
    this.httpReplies = new AiAgentHttpReplies(dependencies.requests, (error) =>
      dependencies.reportHttpReplyFailure(error),
    );
  }

  async settings(): Promise<AiAgentSettings> {
    return this.settingsView(await this.dependencies.requests.settings());
  }

  async configure(input: unknown) {
    const next = aiAgentSettingsInputSchema.parse(input);
    const { requests, keys, models } = this.dependencies;
    const current = await requests.settings();
    if (next.revision !== current.revision) throw settingsConflict();
    if (next.enabled && !(await models.configuration()).configuration)
      throw new DomainError("AI_AGENT_MODEL_REQUIRED", "请先在模型配置中保存模型地址和模型 ID。");
    const apiKey = next.rotateKey || (next.enabled && !current.keyHash) ? keys.issue() : undefined;
    const saved: AiAgentStoredSettings = {
      revision: current.revision + 1,
      enabled: next.enabled,
      webhookUrl: next.webhookUrl,
      webhookMappings: next.webhookMappings ?? current.webhookMappings,
      keyHash: apiKey ? keys.hash(apiKey) : current.keyHash,
    };
    if (!(await requests.saveSettings(saved))) throw settingsConflict();
    return { settings: await this.settingsView(saved), ...(apiKey ? { apiKey } : {}) };
  }

  async history(input: unknown): Promise<AiAgentHistoryPage> {
    const { username, cursor, limit } = aiAgentHistoryQuerySchema.parse(input);
    const records = await this.dependencies.requests.listHistory({
      ...(username ? { username: normalizeIdentityUsername(username) } : {}),
      ...(cursor ? { cursor: readHistoryCursor(cursor) } : {}),
      limit: limit + 1,
    });
    const page = records.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((record) => ({
        id: record.id,
        username: record.username,
        sessionId: record.sessionId,
        turnNumber: record.turnNumber,
        ...(record.reportScheduleId && record.reportScheduledFor
          ? {
              reportScheduleId: record.reportScheduleId,
              reportScheduledFor: record.reportScheduledFor,
            }
          : {}),
        content: record.content,
        reply: record.result?.content ?? null,
        phase: record.phase,
        ...delivery(record),
        callbackAttempts: record.callbackAttempts,
        error: record.errorSummary,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      })),
      ...(last && records.length > limit
        ? { nextCursor: JSON.stringify({ createdAt: last.createdAt, id: last.id }) }
        : {}),
    };
  }

  async submit(
    secret: string,
    input: unknown,
    options: {
      requestKey: string | null;
      replyDeadline: Date;
      signal: AbortSignal;
      resultUrl(id: string): string;
    },
  ) {
    const settings = await this.authenticate(secret);
    const submission = aiAgentSubmissionSchema.parse(input);
    const { username, content, newSession } = submission;
    const { identities, requests, ids, clock } = this.dependencies;
    const credential = await identities.findUserByUsername(normalizeIdentityUsername(username));
    if (!credential || !canRepresent(settings, credential.user, clock.now()))
      throw new DomainError("AUTH_FORBIDDEN", "该平台账号不存在或当前不可用。");
    const received = await requests.enqueue({
      ...submission,
      id: ids.next(),
      actorId: credential.user.id,
      requestKey:
        options.requestKey === null ? null : aiAgentRequestKeySchema.parse(options.requestKey),
      settingsRevision: settings.revision,
      receivedAt: clock.now().toISOString(),
      httpReplyDeadlineAt: options.replyDeadline.toISOString(),
    });
    if (!received)
      throw new DomainError("AI_AGENT_SETTINGS_CONFLICT", "接入配置已更新，请重新发送请求。");
    if (
      received.content !== content ||
      received.username !== username ||
      received.newSession !== newSession
    )
      throw new DomainError("IDEMPOTENCY_CONFLICT", "同一请求标识已用于其他内容。");
    if (received.phase === "queued") this.dependencies.wakeWorker();
    const receipt = { requestId: received.id, sessionId: received.sessionId, username, content };
    try {
      const message = await this.directReply(received, options.signal);
      if (message !== null) return { status: 200, body: { ...receipt, message } };
    } catch (error) {
      this.dependencies.reportHttpReplyFailure(error, received.id);
      if (!options.signal.aborted) {
        await new Promise<void>((finish) =>
          options.signal.addEventListener("abort", () => finish(), { once: true }),
        );
      }
    }
    const resultUrl = options.resultUrl(received.id);
    return {
      status: 202,
      body: {
        ...receipt,
        resultUrl,
        message: [
          acceptedMessage(received),
          "点击下方链接，登录后即可查看处理进度和最终结果。",
          resultUrl,
        ].join("\n"),
      },
    };
  }

  private async directReply(request: AiAgentRequest, signal: AbortSignal): Promise<string | null> {
    if (signal.aborted) return null;
    const { clock, requests } = this.dependencies;
    if (request.httpReplyDeliveredAt && request.result)
      return this.authorizedMessage({ ...request, result: request.result }, signal);
    const deadline = request.httpReplyDeadlineAt;
    if (!deadline || request.phase === "delivered" || request.phase === "delivery_failed")
      return null;
    const remaining = Date.parse(deadline) - clock.now().getTime();
    if (remaining <= 0) return null;
    const replySignal = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
    while (!replySignal.aborted) {
      const reply = await this.httpReplies.wait(request.id, replySignal);
      if (!reply) break;
      const message = await this.authorizedMessage(reply, replySignal);
      if (message === null) break;
      if (reply.httpReplyDeliveredAt) return message;

      // Keep the outcome of a delivery write if the HTTP wait expires during it.
      if (await requests.completeHttpReply(request.id, clock.now().toISOString())) return message;
    }

    // A replay may have joined the first connection shortly before its deadline.
    const concurrent = await readBeforeAbort(() => requests.readyHttpReplies([request.id]), signal);
    const delivered = concurrent?.find((reply) => reply.httpReplyDeliveredAt);
    return delivered ? this.authorizedMessage(delivered, signal) : null;
  }

  private async authorizedMessage(
    reply: AiAgentHttpReply,
    signal: AbortSignal,
  ): Promise<string | null> {
    const actor = await readBeforeAbort(
      () => resolveAiAgentActor(this.dependencies, reply.actorId),
      signal,
    );
    return signal.aborted ? null : authorizedAiAgentReply(reply.result, actor).content;
  }

  async status(secret: string, id: string) {
    await this.authenticate(secret);
    const request = await this.dependencies.requests.get(aiAgentIdSchema.parse(id));
    if (!request) throw new DomainError("AI_AGENT_REQUEST_NOT_FOUND", "指定的助手请求不存在。");
    return {
      requestId: request.id,
      sessionId: request.sessionId,
      status: request.phase,
      ...delivery(request),
      callbackAttempts: request.callbackAttempts,
      error: request.errorSummary,
      receivedAt: request.createdAt,
      updatedAt: request.updatedAt,
      ...(request.reportScheduleId && request.reportScheduledFor
        ? {
            reportScheduleId: request.reportScheduleId,
            reportScheduledFor: request.reportScheduledFor,
          }
        : {}),
    };
  }

  async resultView(actor: AuthenticatedIdentity, id: string): Promise<AiAgentResultView | null> {
    const requestId = aiAgentIdSchema.parse(id);
    const request = await this.dependencies.requests.resultForActor(requestId, actor.user.id);
    if (!request) return null;
    if (!request.result) return { requestId, state: "processing" };
    return {
      requestId,
      state: "completed",
      message: authorizedAiAgentReply(request.result, actor).content,
    };
  }

  private async authenticate(secret: string) {
    const { requests, keys } = this.dependencies;
    const settings = await requests.settings();
    if (!settings.keyHash || !keys.equal(keys.hash(secret), settings.keyHash))
      throw new DomainError("AUTHENTICATION_FAILED", "异步助手密钥无效。");
    if (!settings.enabled || !settings.webhookUrl)
      throw new DomainError("AUTH_FORBIDDEN", "异步助手当前未启用。");
    return settings;
  }

  private async settingsView(settings: AiAgentStoredSettings): Promise<AiAgentSettings> {
    const model = await this.dependencies.models.configuration();
    return {
      revision: settings.revision,
      enabled: settings.enabled,
      webhookUrl: settings.webhookUrl,
      webhookMappings: settings.webhookMappings,
      keyConfigured: Boolean(settings.keyHash),
      modelConfigured: Boolean(model.configuration),
    };
  }
}

function readHistoryCursor(value: string) {
  try {
    return aiAgentHistoryCursorSchema.parse(JSON.parse(value));
  } catch (cause) {
    throw new DomainError("VALIDATION_FAILED", "调用记录翻页失效，请刷新列表。", { cause });
  }
}

function delivery(request: AiAgentRequest) {
  if (request.phase !== "delivered") return {};
  return { deliveredVia: request.httpReplyDeliveredAt ? ("http" as const) : ("webhook" as const) };
}

function acceptedMessage(request: AiAgentRequest) {
  const { phase, username } = request;
  if (phase === "delivered" && !request.httpReplyDeliveredAt)
    return `${username} 的请求已处理完成，结果已通过 Webhook 发送。`;
  if (phase === "delivery_failed") return `${username} 的请求已处理完成。Webhook 投递失败。`;
  return `${username} 的请求已收到，正在处理。处理完成后，系统也会尝试通过 Webhook 发送结果。`;
}

function settingsConflict() {
  return new DomainError("AI_AGENT_SETTINGS_REVISION_CONFLICT", "助手配置已更新，请刷新后重试。");
}
