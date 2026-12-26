import type { AiAgentRepository } from "@autoforge/application";
import type { RunBatchStatus, RunnerState } from "@autoforge/domain";
import type { AiSql } from "./ai-analysis-repository";
import { activeRunnerReservationConditions } from "./concurrency-diagnostics-query";
import { taskExecutionFinalOutcome } from "./final-failure-selection";
import { HISTORY_SNAPSHOT_VERSION } from "./run-batch-history-snapshot";

type Dialect = "sqlite" | "postgres";
type PolicyField = "projectVersionId" | "concurrency" | "unlimitedRetries";

export function aiAgentPolicyText(dialect: Dialect, batch: "b" | "h" | "s", field: PolicyField) {
  return dialect === "sqlite"
    ? `CAST(json_extract(${batch}.policy_json,'$.${field}') AS TEXT)`
    : `(${batch}.policy_json::jsonb ->> '${field}')`;
}

export function aiAgentBatchEventTime(batch: "b" | "h", edge: "start" | "end") {
  const start = edge === "start";
  return `(SELECT e.recorded_at FROM run_batch_status_events e
    WHERE e.batch_id=${batch}.id AND e.to_status=${start ? "'running'" : `${batch}.status`}
      AND e.from_status<>e.to_status AND e.reason<>'history.baseline'
    ORDER BY e.recorded_at ${start ? "ASC" : "DESC"}, e.id ${start ? "ASC" : "DESC"} LIMIT 1)`;
}

export const aiAgentTerminalBatch = "b.status IN ('succeeded','failed','cancelled')";

const runCount = (status: "queued" | "assigned" | "running" | "succeeded") =>
  `(SELECT COUNT(*) FROM execution_runs r WHERE r.batch_id=b.id AND r.status='${status}')`;

// Only the selected page reaches these counts. Reuse valid terminal snapshots and avoid reading
// attempts for live progress, where the run's current status is authoritative.
export const aiAgentTaskExecutionCounters = `
  h.counters_json,
  CASE WHEN h.batch_id IS NOT NULL THEN NULL
       WHEN ${aiAgentTerminalBatch} THEN
         (SELECT COUNT(*) FROM execution_runs r WHERE r.batch_id=b.id AND ${taskExecutionFinalOutcome}='succeeded')
       ELSE ${runCount("succeeded")} END AS passed,
  CASE WHEN ${aiAgentTerminalBatch} THEN 0 ELSE ${runCount("assigned")} END AS assigned,
  CASE WHEN ${aiAgentTerminalBatch} THEN 0 ELSE ${runCount("running")} END AS running`;

export const aiAgentTaskExecutionSnapshotJoin = `LEFT JOIN run_batch_history_snapshots h
  ON h.batch_id=b.id AND h.batch_version=b.version
  AND h.snapshot_version=${HISTORY_SNAPSHOT_VERSION} AND ${aiAgentTerminalBatch}`;

export async function readAiAgentExecutionProgress(
  query: AiSql,
  dialect: Dialect,
  batchId: string,
  projectId: string,
) {
  const [row] = await query({
    text: `SELECT b.status,b.pause_requested_at,b.cancel_requested_at,b.queue_resumed_at,b.current_round,b.total_runs,
        ${aiAgentPolicyText(dialect, "b", "unlimitedRetries")} IN ('1','true') AS unlimited_retries,
        ${aiAgentBatchEventTime("b", "start")} AS started_at,
        CASE WHEN ${aiAgentTerminalBatch} THEN ${aiAgentBatchEventTime("b", "end")} END AS ended_at,
        ${runCount("queued")} AS queued,
        ${runCount("assigned")} AS assigned,
        ${runCount("running")} AS running,
        ${runCount("succeeded")} AS passed
      FROM run_batches b WHERE b.id=? AND b.project_id=?`,
    values: [batchId, projectId],
  });
  if (!row) return null;
  return {
    status: row.status as RunBatchStatus,
    pauseRequestedAt: row.pause_requested_at as string | null,
    terminationRequestedAt: row.cancel_requested_at as string | null,
    startedAt: row.started_at as string | null,
    endedAt: row.ended_at as string | null,
    resumedAt: row.queue_resumed_at as string | null,
    currentRound: Number(row.current_round),
    total: Number(row.total_runs),
    queued: Number(row.queued),
    assigned: Number(row.assigned),
    running: Number(row.running),
    passed: Number(row.passed),
    unlimitedRetries: Boolean(row.unlimited_retries),
  };
}

export async function readAiAgentExecutionTimingHistory(
  query: AiSql,
  dialect: Dialect,
  batchId: string,
  projectId: string,
) {
  // Limit index-backed candidates before comparing policy JSON and looking up run events.
  const rows = await query({
    text: `WITH target AS (
      SELECT b.id,b.suite_id,b.suite_version,b.project_id,b.batch_kind,b.total_runs,b.execution_timeout_ms,
        b.retry_limit,b.retry_mode,${aiAgentPolicyText(dialect, "b", "concurrency")} AS concurrency,
        ${aiAgentPolicyText(dialect, "b", "projectVersionId")} AS project_version_id
      FROM run_batches b WHERE b.id=? AND b.project_id=?
    ), recent AS (
      SELECT h.id,h.suite_version,h.batch_kind,h.total_runs,h.execution_timeout_ms,h.retry_limit,
        h.retry_mode,h.policy_json,h.status,h.created_at,h.queue_resumed_at
      FROM target t JOIN run_batches h ON h.suite_id=t.suite_id AND h.project_id=t.project_id
      WHERE h.status='succeeded' AND h.cancel_requested_at IS NULL AND h.id<>t.id
      ORDER BY h.created_at DESC,h.id DESC LIMIT 24
    ), timings AS (
      SELECT h.id,h.created_at,h.queue_resumed_at,${aiAgentBatchEventTime("h", "start")} AS started_at,
        ${aiAgentBatchEventTime("h", "end")} AS ended_at
      FROM recent h CROSS JOIN target t
      WHERE h.suite_version=t.suite_version AND h.batch_kind=t.batch_kind AND h.total_runs=t.total_runs
        AND h.retry_limit=t.retry_limit AND h.retry_mode=t.retry_mode AND h.execution_timeout_ms=t.execution_timeout_ms
        AND ${aiAgentPolicyText(dialect, "h", "concurrency")}=t.concurrency
        AND COALESCE(${aiAgentPolicyText(dialect, "h", "projectVersionId")},'')=COALESCE(t.project_version_id,'')
        AND COALESCE(${aiAgentPolicyText(dialect, "h", "unlimitedRetries")},'false') NOT IN ('1','true')
    ) SELECT started_at,ended_at FROM timings WHERE ended_at>started_at
      AND (queue_resumed_at IS NULL OR queue_resumed_at<=started_at)
      ORDER BY created_at DESC,id DESC LIMIT 8`,
    values: [batchId, projectId],
  });
  return rows.map(({ started_at, ended_at }) => ({
    startedAt: String(started_at),
    endedAt: String(ended_at),
  }));
}

export async function readAiAgentRunnerCapacity(
  query: AiSql,
  dialect: Dialect,
  input: Parameters<AiAgentRepository["runnerCapacity"]>[0],
) {
  const nameFilter = input.runner ? "AND (id=? OR name=? OR LOWER(name) LIKE ? ESCAPE '!')" : "";
  const runner = input.runner?.toLocaleLowerCase("en-US").replace(/[!%_]/gu, "!$&");
  const greatest = dialect === "sqlite" ? "MAX" : "GREATEST";
  const rows = await query({
    text: `WITH nodes AS (
      SELECT id,name,max_concurrency,busy_slots,CASE
          WHEN disabled OR credential_revoked_at IS NOT NULL THEN 'disabled'
          WHEN draining THEN 'draining'
          WHEN last_seen_at<? THEN 'offline'
          ELSE 'online'
        END AS state
      FROM runners WHERE purged_at IS NULL AND deregistered_at IS NULL ${nameFilter}
    ), capacity AS (
      SELECT n.id,n.name,n.state,
        CASE WHEN n.state='online' THEN n.max_concurrency ELSE 0 END AS total_slots,
        CASE WHEN n.state='online' THEN ${greatest}(0,n.max_concurrency-${greatest}(n.busy_slots,(
          SELECT COUNT(*) FROM run_attempts a JOIN execution_runs r ON r.id=a.execution_run_id
          JOIN run_batches b ON b.id=r.batch_id
          WHERE a.runner_id=n.id AND ${activeRunnerReservationConditions}
        ))) ELSE 0 END AS free_slots
      FROM nodes n
    ) SELECT name,state,total_slots,free_slots,
        COUNT(*) OVER() AS matched_nodes,
        SUM(CASE WHEN state='online' THEN 1 ELSE 0 END) OVER() AS online_nodes,
        SUM(total_slots) OVER() AS cluster_total_slots,SUM(free_slots) OVER() AS cluster_free_slots
      FROM capacity ORDER BY (state='online') DESC,free_slots DESC,name,id LIMIT ?`,
    values: [
      input.offlineBefore,
      ...(runner && input.runner ? [input.runner, input.runner, `%${runner}%`] : []),
      input.limit,
    ],
  });
  const first = rows[0];
  return {
    matchedNodes: Number(first?.matched_nodes ?? 0),
    onlineNodes: Number(first?.online_nodes ?? 0),
    totalSlots: Number(first?.cluster_total_slots ?? 0),
    freeSlots: Number(first?.cluster_free_slots ?? 0),
    runners: rows.map((row) => ({
      name: String(row.name),
      state: row.state as RunnerState,
      totalSlots: Number(row.total_slots),
      freeSlots: Number(row.free_slots),
    })),
  };
}
