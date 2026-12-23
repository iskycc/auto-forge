import type { AiAgentResult } from "@autoforge/contracts";
import {
  hasPermission,
  hasPermissionInAnyScope,
  type AuthenticatedIdentity,
  type User,
} from "@autoforge/domain";
import type { AiAgentRepository, AiAgentStoredSettings } from "./ai-agent-ports";
import { resolveAiActor } from "./ai-analysis";
import type { Clock, IdentityAccessRepository } from "./ports";

export const aiAgentAuthorizationRevoked =
  "该请求的代理授权或项目权限已变更，请核对账号权限后重新提交。";

export function canRepresent(settings: AiAgentStoredSettings, user: User, now: Date) {
  return (
    settings.enabled &&
    user.status === "active" &&
    !user.forcePasswordChange &&
    (!user.lockedUntil || user.lockedUntil <= now.toISOString())
  );
}

export async function resolveAiAgentActor(
  dependencies: {
    requests: Pick<AiAgentRepository, "settings">;
    identities: IdentityAccessRepository;
    clock: Clock;
  },
  actorId: string,
): Promise<AuthenticatedIdentity | null> {
  const { requests, identities, clock } = dependencies;
  const [settings, actor] = await Promise.all([
    requests.settings(),
    resolveAiActor(identities, actorId),
  ]);
  return actor && canRepresent(settings, actor.user, clock.now()) ? actor : null;
}

export function canReadAiAgentResult(result: AiAgentResult, actor: AuthenticatedIdentity) {
  return (
    (!result.requiresRunnerRead || hasPermissionInAnyScope(actor, "runner.read")) &&
    (!result.requiresSettingsRead || hasPermission(actor, "settings.read")) &&
    result.access.every(({ projectId, permission }) => hasPermission(actor, permission, projectId))
  );
}

export function authorizedAiAgentReply(result: AiAgentResult, actor: AuthenticatedIdentity | null) {
  return actor && canReadAiAgentResult(result, actor)
    ? result
    : {
        content:
          result.requiresRunnerRead || result.requiresSettingsRead
            ? "该请求的代理授权或查看权限已变更，请核对账号权限后重新提交。"
            : aiAgentAuthorizationRevoked,
        access: [],
      };
}
