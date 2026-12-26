import type {
  AiAgentAction,
  AiAgentConversationTurn,
  AiAgentHistoryCursor,
  AiAgentRequestPhase,
  AiAgentResult,
  AiAgentSubmission,
  AiAgentWebhookMapping,
} from "@autoforge/contracts";
import type { RunBatchStatus, RunnerState } from "@autoforge/domain";

export type AiAgentStoredSettings = {
  revision: number;
  enabled: boolean;
  webhookUrl: string | null;
  webhookMappings: AiAgentWebhookMapping[];
  keyHash: string | null;
};

export type AiAgentRequest = AiAgentSubmission & {
  id: string;
  actorId: string;
  sessionId: string | null;
  turnNumber: number | null;
  requestKey: string | null;
  webhookUrl: string;
  webhookMappings: AiAgentWebhookMapping[];
  httpReplyDeadlineAt: string | null;
  httpReplyDeliveredAt: string | null;
  reportScheduleId: string | null;
  reportScheduledFor: string | null;
  phase: AiAgentRequestPhase;
  action: AiAgentAction | null;
  result: AiAgentResult | null;
  batchId: string | null;
  modelFailures: number;
  callbackAttempts: number;
  errorSummary: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AiAgentHttpReply = Pick<AiAgentRequest, "id" | "actorId" | "httpReplyDeliveredAt"> & {
  result: AiAgentResult;
};

export type AiAgentWork = AiAgentRequest & { leaseToken: string };
export type AiAgentClaimLane = "request" | "callback";
export const AI_AGENT_MODEL_RETRY_MS = 1_000;
export const AI_AGENT_MODEL_PREPARATION_PRIORITY_MS = 5_000;
export type AiAgentDeferredReport = {
  id: string;
  content: string;
  scheduledFor: string;
  action: Extract<AiAgentAction, { action: "report_progress" }>;
};
export type AiAgentTransition = Pick<AiAgentRequest, "phase"> &
  Partial<
    Pick<
      AiAgentRequest,
      "action" | "result" | "batchId" | "modelFailures" | "callbackAttempts" | "errorSummary"
    >
  > & { availableAt?: string; scheduledReport?: AiAgentDeferredReport };

export type AiAgentTarget = {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
  versionName: string | null;
};

export type AiAgentTask = AiAgentTarget & {
  enabled: boolean;
  updatedAt: string;
};

export type AiAgentBatch = AiAgentTarget & {
  suiteId: string;
  sequenceNumber: number;
  status: RunBatchStatus;
  createdAt: string;
  startedAt: string | null;
  pauseRequestedAt: string | null;
  terminationRequestedAt: string | null;
};

export type AiAgentTaskExecution = AiAgentBatch & {
  currentRound: number;
  total: number;
  passed: number;
  assigned: number;
  running: number;
};

export type AiAgentCase = AiAgentTarget & {
  projectVersionId: string;
  testStageId: string;
  stageName: string | null;
  identifier: string;
  kind: "testng" | "standard" | "journey";
};

export type AiAgentExecutionProgress = {
  status: RunBatchStatus;
  pauseRequestedAt: string | null;
  terminationRequestedAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  resumedAt: string | null;
  currentRound: number;
  total: number;
  queued: number;
  assigned: number;
  running: number;
  passed: number;
  unlimitedRetries: boolean;
};

export type AiAgentExecutionTiming = { startedAt: string; endedAt: string };

export type AiAgentRunnerCapacity = {
  matchedNodes: number;
  onlineNodes: number;
  totalSlots: number;
  freeSlots: number;
  runners: Array<{
    name: string;
    state: RunnerState;
    totalSlots: number;
    freeSlots: number;
  }>;
};

type AiAgentScope = {
  projectIds: readonly string[] | undefined;
  project: string | null;
  version: string | null;
  limit: number;
};

export type AiAgentSessionReference = { sessionId: string; actorId: string };

export interface AiAgentRepository {
  settings(): Promise<AiAgentStoredSettings>;
  saveSettings(input: AiAgentStoredSettings): Promise<boolean>;
  enqueue(
    input: AiAgentSubmission & {
      id: string;
      actorId: string;
      requestKey: string | null;
      settingsRevision: number;
      receivedAt: string;
      httpReplyDeadlineAt?: string;
    },
  ): Promise<AiAgentRequest | null>;
  get(id: string): Promise<AiAgentRequest | null>;
  resultForActor(id: string, actorId: string): Promise<Pick<AiAgentRequest, "result"> | null>;
  readyHttpReplies(ids: readonly string[]): Promise<AiAgentHttpReply[]>;
  completeHttpReply(id: string, now: string): Promise<boolean>;
  listHistory(input: {
    username?: string;
    cursor?: AiAgentHistoryCursor;
    limit: number;
  }): Promise<AiAgentRequest[]>;
  conversationRevision(session: AiAgentSessionReference): Promise<number | null>;
  conversationTurns(
    session: AiAgentSessionReference,
    limit: number,
  ): Promise<AiAgentConversationTurn[]>;
  claim(input: {
    leaseToken: string;
    now: string;
    expiresAt: string;
    lane?: AiAgentClaimLane;
    createdBefore?: string;
  }): Promise<AiAgentWork | null>;
  transition(work: AiAgentWork, transition: AiAgentTransition, now: string): Promise<boolean>;
  projects(input: {
    projectIds: readonly string[] | undefined;
    query: string | null;
    limit: number;
  }): Promise<Array<{ id: string; name: string }>>;
  tasks(input: AiAgentScope & { query: string | null; exact: boolean }): Promise<AiAgentTask[]>;
  batches(
    input: AiAgentScope & {
      reference: string | null;
      task: string | null;
      activeOnly: boolean;
      inFlightAt?: string;
      tasksOnly?: boolean;
      terminalOnly?: boolean;
      suiteId?: string;
      before?: Pick<AiAgentBatch, "createdAt" | "id">;
    },
  ): Promise<AiAgentBatch[]>;
  taskExecutions(
    input: AiAgentScope & {
      task: string | null;
      state: "running" | "recent" | "completed";
      before?: Pick<AiAgentBatch, "createdAt" | "id">;
    },
  ): Promise<AiAgentTaskExecution[]>;
  cases(
    input: AiAgentScope & {
      stage: string | null;
      activeScopeOnly?: boolean;
      target: { className: string } | { caseId: string; caseKind: "standard" | "journey" | null };
    },
  ): Promise<AiAgentCase[]>;
  runnerTargets(reference: string, limit: number): Promise<Array<{ id: string; name: string }>>;
  executionProgress(batchId: string, projectId: string): Promise<AiAgentExecutionProgress | null>;
  executionTimingHistory(batchId: string, projectId: string): Promise<AiAgentExecutionTiming[]>;
  runnerCapacity(input: {
    runner: string | null;
    offlineBefore: string;
    limit: number;
  }): Promise<AiAgentRunnerCapacity>;
}

export function hasNewAiAgentReply(work: AiAgentWork, next: AiAgentTransition): boolean {
  return Boolean(next.result && JSON.stringify(work.result) !== JSON.stringify(next.result));
}

export interface AiAgentKeys {
  issue(): string;
  hash(secret: string): string;
  equal(left: string, right: string): boolean;
}

export interface AiAgentCallback {
  post(input: {
    url: string;
    requestId: string;
    payload: Record<string, string>;
    signal: AbortSignal;
  }): Promise<number>;
}
