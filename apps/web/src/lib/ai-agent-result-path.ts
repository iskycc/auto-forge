export const aiAgentResultPage = "/AssistantResult";

export function aiAgentResultPath(requestId: string) {
  return aiAgentResultPage + "?" + new URLSearchParams({ RequestId: requestId });
}

export function aiAgentResultApiPath(requestId: string) {
  return "/api/v1/ai-agent/results/" + encodeURIComponent(requestId);
}
