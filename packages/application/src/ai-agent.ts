import {
  aiAgentHistoryCursorSchema,
  aiAgentHistoryQuerySchema,
  aiAgentIdSchema,
  aiAgentRequestKeySchema,
  aiAgentSettingsInputSchema,
  aiAgentSubmissionSchema,
  type AiAgentHistoryPage,
  type AiAgentSettings,
} from "@autoforge/contracts";
import { DomainError, type User } from "@autoforge/domain";
import type { AiAgentKeys, AiAgentRepository, AiAgentStoredSettings } from "./ai-agent-ports";
import type { AiAnalysisRepository } from "./ai-analysis-ports";
import { normalizeIdentityUsername } from "./manage-identity-access";
import type { Clock, IdentityAccessRepository, IdGenerator } from "./ports";

export class AiAgentService {
  constructor(
    private readonly dependencies: {
      requests: AiAgentRepository;
      identities: Pick<IdentityAccessRepository, "findUserByUsername">;
      models: Pick<AiAnalysisRepository, "configuration">;
      keys: AiAgentKeys;
      clock: Clock;
      ids: IdGenerator;
    },
  ) {}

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
        content: record.content,
        reply: record.result?.content ?? null,
        phase: record.phase,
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

  async accept(secret: string, input: unknown, requestKey?: string) {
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
      requestKey: requestKey === undefined ? null : aiAgentRequestKeySchema.parse(requestKey),
      settingsRevision: settings.revision,
      receivedAt: clock.now().toISOString(),
    });
    if (!received)
      throw new DomainError("AI_AGENT_SETTINGS_CONFLICT", "接入配置已更新，请重新发送请求。");
    if (
      received.content !== content ||
      received.username !== username ||
      received.newSession !== newSession
    )
      throw new DomainError("IDEMPOTENCY_CONFLICT", "同一请求标识已用于其他内容。");
    return {
      requestId: received.id,
      sessionId: received.sessionId,
      username,
      content,
      message: `${username} 的请求已收到，正在处理中。`,
    };
  }

  async status(secret: string, id: string) {
    await this.authenticate(secret);
    const request = await this.dependencies.requests.get(aiAgentIdSchema.parse(id));
    if (!request) throw new DomainError("AI_AGENT_REQUEST_NOT_FOUND", "指定的助手请求不存在。");
    return {
      requestId: request.id,
      sessionId: request.sessionId,
      status: request.phase,
      callbackAttempts: request.callbackAttempts,
      error: request.errorSummary,
      receivedAt: request.createdAt,
      updatedAt: request.updatedAt,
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

export function canRepresent(settings: AiAgentStoredSettings, user: User, now: Date) {
  return (
    settings.enabled &&
    user.status === "active" &&
    !user.forcePasswordChange &&
    (!user.lockedUntil || user.lockedUntil <= now.toISOString())
  );
}

function settingsConflict() {
  return new DomainError("AI_AGENT_SETTINGS_REVISION_CONFLICT", "助手配置已更新，请刷新后重试。");
}
