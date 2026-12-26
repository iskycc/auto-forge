import { AI_AGENT_REPLY_CONTENT_LIMIT, type AiAgentResult } from "@autoforge/contracts";
import type { AiAgentTransition } from "./ai-agent-ports";

type Access = AiAgentResult["access"];
export type AiAgentQuerySection = {
  text: string;
  access?: Access;
  requiresRunnerRead?: true;
  requiresSettingsRead?: true;
};

export function aiAgentQueryAccess(
  projectId: string,
  ...permissions: Access[number]["permission"][]
) {
  return permissions.map((permission) => ({ projectId, permission }));
}

export function aiAgentQueryReply(sections: readonly AiAgentQuerySection[]): AiAgentTransition {
  const access = new Map<string, Access[number]>();
  for (const section of sections)
    for (const grant of section.access ?? [])
      access.set(`${grant.permission}:${grant.projectId}`, grant);
  return {
    phase: "callback",
    result: {
      content: sections
        .map(({ text }) => text)
        .join("\n\n")
        .slice(0, AI_AGENT_REPLY_CONTENT_LIMIT),
      access: [...access.values()],
      ...(sections.some((section) => section.requiresRunnerRead)
        ? { requiresRunnerRead: true }
        : {}),
      ...(sections.some((section) => section.requiresSettingsRead)
        ? { requiresSettingsRead: true }
        : {}),
    },
    errorSummary: null,
  };
}

export function aiAgentShortText(text: string, limit = 160) {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

export function aiAgentBatchPassRate(passed: number, total: number) {
  return total > 0 ? Math.floor((passed * 100) / total) : 0;
}
