import { aiAgentConversationTurnSchema, type AiAgentConversationTurn } from "@autoforge/contracts";
import type { AuthenticatedIdentity } from "@autoforge/domain";
import { canReadAiAgentResult } from "./ai-agent-access";
import type { AiAgentRepository, AiAgentSessionReference, AiAgentWork } from "./ai-agent-ports";
import type { CachePort, Clock, SecretCipherPort } from "./ports";

type ConversationMessage = { role: "user" | "assistant"; content: string };

const cacheNamespace = "ai-agent-conversation";
const cacheVersion = 1;
const cacheTtlMs = 15 * 60_000;
const historyTurns = 16;
const turnsSchema = aiAgentConversationTurnSchema.array().max(historyTurns);
const encoder = new TextEncoder();

export class AiAgentConversations {
  private nextCacheErrorReportAt = 0;

  constructor(
    private readonly dependencies: {
      requests: Pick<AiAgentRepository, "conversationRevision" | "conversationTurns">;
      cache: Pick<CachePort, "get" | "set">;
      cipher: SecretCipherPort;
      clock: Clock;
      reportCacheFailure(error: unknown): void;
    },
  ) {}

  async messages(work: AiAgentWork, actor: AuthenticatedIdentity, budget: number) {
    const messages: ConversationMessage[] = [];
    let tokens = 0;
    if (!work.sessionId || work.turnNumber === null || work.turnNumber <= 1 || budget <= 0)
      return { messages, tokens };
    const { turnNumber, actorId, sessionId } = work;
    for (const turn of await this.recent({ actorId, sessionId })) {
      if (turn.turnNumber >= turnNumber) continue;
      const reply = canReadAiAgentResult(turn.result, actor)
        ? turn.result.content
        : "此历史结果的访问权限已变更。";
      const turnTokens = aiAgentTextTokens(turn.content) + aiAgentTextTokens(reply);
      if (tokens + turnTokens > budget) break;
      tokens += turnTokens;
      // Keep the persisted action choices out of the model context.
      messages.unshift(
        { role: "user", content: turn.content },
        { role: "assistant", content: reply },
      );
    }
    return { messages, tokens };
  }

  async warm(work: AiAgentWork) {
    if (!work.sessionId || !this.dependencies.cipher.available) return;
    try {
      await this.recent({ actorId: work.actorId, sessionId: work.sessionId });
    } catch (error) {
      // The authoritative transition has committed. The next request can read it from the database.
      this.reportCacheFailure(error);
    }
  }

  async previousReply({ sessionId, actorId, turnNumber }: AiAgentWork) {
    if (!sessionId || turnNumber === null || turnNumber <= 1) return null;
    const turns = await this.recent({ sessionId, actorId });
    return turns.find((turn) => turn.turnNumber === turnNumber - 1)?.result ?? null;
  }

  private async recent(session: AiAgentSessionReference): Promise<AiAgentConversationTurn[]> {
    const { requests, cache, cipher } = this.dependencies;
    if (!cipher.available) return requests.conversationTurns(session, historyTurns);
    const revision = await requests.conversationRevision(session);
    if (revision === null || revision === 0) return [];

    // Authenticate the session and database revision with the encrypted cache payload.
    const purpose = `${cacheNamespace}:${session.actorId}:${session.sessionId}:${revision}`;
    try {
      const cached = await cache.get(
        cacheNamespace,
        session.actorId,
        cacheVersion,
        session.sessionId,
      );
      if (cached?.startsWith(`${revision}:`))
        return turnsSchema.parse(
          JSON.parse(cipher.decrypt(cached.slice(cached.indexOf(":") + 1), purpose)),
        );
    } catch (error) {
      this.reportCacheFailure(error);
    }

    const turns = await requests.conversationTurns(session, historyTurns);
    try {
      await cache.set({
        namespace: cacheNamespace,
        tenantId: session.actorId,
        schemaVersion: cacheVersion,
        key: session.sessionId,
        value: `${revision}:${cipher.encrypt(JSON.stringify(turns), purpose)}`,
        ttlMs: cacheTtlMs,
      });
    } catch (error) {
      this.reportCacheFailure(error);
    }
    return turns;
  }

  private reportCacheFailure(error: unknown) {
    const now = this.dependencies.clock.now().getTime();
    if (now < this.nextCacheErrorReportAt) return;
    this.nextCacheErrorReportAt = now + 60_000;
    this.dependencies.reportCacheFailure(error);
  }
}

export function aiAgentTextTokens(value: string) {
  return Math.ceil(encoder.encode(value).byteLength / 2) + 8;
}
