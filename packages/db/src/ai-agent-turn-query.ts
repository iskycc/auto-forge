// A new conversation changes the context. Per-user ordering still applies to its requests.
// Earlier data has no per-user number and drains in its original time and ID order.
// A legacy waiting record has already submitted its execution command.
export const aiAgentTurnReady = `(candidate.report_schedule_id IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM ai_agent_requests previous WHERE previous.actor_id=candidate.actor_id
  AND previous.report_schedule_id IS NULL AND previous.phase IN ('queued','action')
  AND (previous.actor_request_number<candidate.actor_request_number OR
    (previous.actor_request_number IS NULL AND (candidate.actor_request_number IS NOT NULL OR
      (previous.created_at,previous.id)<(candidate.created_at,candidate.id))))
))`;
