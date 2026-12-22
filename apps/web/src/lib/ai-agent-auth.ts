import { DomainError } from "@autoforge/domain";

export function aiAgentKey(request: Request): string {
  const authorization = request.headers.get("authorization") ?? "";
  const match = /^Bearer (af_agent_[A-Za-z0-9_-]{43})$/u.exec(authorization);
  if (!match?.[1]) throw new DomainError("AUTHENTICATION_FAILED", "请提供有效的异步助手接入密钥。");
  return match[1];
}
