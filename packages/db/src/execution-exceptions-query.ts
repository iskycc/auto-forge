import { sql, type SQL } from "drizzle-orm";
import { ADAPTER_FAILURE_RESULT_CODES, ADAPTER_SUCCESS_RESULT_CODES } from "@autoforge/domain";
import type { RunBatchRepository } from "@autoforge/application";
import type { ExecutionException } from "@autoforge/contracts";

const normalResultCodes = sql.join(
  [...ADAPTER_FAILURE_RESULT_CODES, ...ADAPTER_SUCCESS_RESULT_CODES].map((code) => sql`${code}`),
  sql`, `,
);
const abnormalRunCondition = sql`run.status='failed' AND COALESCE(run.terminal_reason_code,'') NOT IN (${normalResultCodes})`;
const lastMatchingAttemptCondition = sql`attempt.execution_run_id=run.id
  AND COALESCE(attempt.result_code,'')=COALESCE(run.terminal_reason_code,'')
  AND COALESCE(attempt.outcome,attempt.status)=COALESCE(run.terminal_outcome,run.status)
  AND NOT EXISTS (SELECT 1 FROM run_attempts newer
    WHERE newer.execution_run_id=run.id AND newer.attempt_number>attempt.attempt_number)`;

export type ExceptionRecordRow = Omit<ExecutionException, "affectsBatchStatus"> & {
  affectsBatchStatus: number;
};
export type ExceptionCompletionRow = {
  status: "queued" | "assigned" | "running" | "succeeded" | "failed" | "cancelled";
  abnormal: number;
  count: number | string;
};
export type ExceptionRunnerCountRow = {
  name: string | null;
  count: number | string;
  total: number | string;
};

/** SQL is shared by both dialects; only bounded diagnostic fields leave the database. */
export function executionExceptionQueries(
  input: Parameters<RunBatchRepository["readExceptionRecords"]>[0],
  occurrenceTime: (timestamp: SQL) => SQL = (timestamp) => timestamp,
) {
  const completions = sql`SELECT status,abnormal,COUNT(*) AS count FROM (
    SELECT run.status,CASE WHEN ${abnormalRunCondition} THEN 1 ELSE 0 END AS abnormal
    FROM execution_runs run WHERE run.batch_id=${input.batchId}
  ) completion_groups GROUP BY status,abnormal`;
  const filters = [];
  if (input.scope === "terminal") filters.push(sql`"affectsBatchStatus"=1`);
  if (input.round !== undefined) filters.push(sql`e.round=${input.round}`);
  if (input.timeoutsOnly) filters.push(sql`e.outcome='timed_out'`);
  const matchingWhere = filters.length ? sql`WHERE ${sql.join(filters, sql` AND `)}` : sql``;
  if (input.after) {
    const cursorTime = occurrenceTime(sql`${input.after.occurredAt}`);
    filters.push(sql`("occurredAt" > ${cursorTime}
      OR ("occurredAt" = ${cursorTime} AND id > ${input.after.id}))`);
  }
  const where = filters.length ? sql`WHERE ${sql.join(filters, sql` AND `)}` : sql``;
  const exceptions = sql`WITH batch_runs AS (
    SELECT id,display_name,class_name,status,execution_round,terminal_outcome,terminal_reason_code,updated_at,assigned_runner_id
    FROM execution_runs WHERE batch_id=${input.batchId}
  ), exceptions AS (
    SELECT 'attempt:' || attempt.id AS id, 'attempt' AS kind,
      attempt.execution_round AS round,attempt.attempt_number AS "attemptNumber",run.id AS "runId",
      run.display_name AS "caseName",run.class_name AS "className",
      CASE WHEN NULLIF(TRIM(attempt.result_code),'') IS NULL THEN 'UNKNOWN_RESULT'
        ELSE attempt.result_code END AS "resultCode",
      SUBSTR(COALESCE(NULLIF(TRIM(attempt.result_summary),''),NULLIF(TRIM(attempt.result_code),''),'执行机未提供错误描述。'),1,8192) AS summary,
      ${occurrenceTime(sql`COALESCE(attempt.finished_at,attempt.created_at)`)} AS "occurredAt",
      CASE WHEN ${abnormalRunCondition} AND ${lastMatchingAttemptCondition} THEN 1 ELSE 0 END AS "affectsBatchStatus",
      attempt.runner_id AS "runnerId",COALESCE(attempt.outcome,attempt.status) AS outcome
    FROM run_attempts attempt JOIN batch_runs run ON run.id=attempt.execution_run_id
    WHERE COALESCE(attempt.outcome,attempt.status)='timed_out'
      OR (COALESCE(attempt.outcome,attempt.status)='failed' AND COALESCE(attempt.result_code,'') NOT IN (${normalResultCodes}))
    UNION ALL
    SELECT 'run:' || run.id,'run',run.execution_round,NULL,run.id,run.display_name,run.class_name,
      CASE WHEN NULLIF(TRIM(run.terminal_reason_code),'') IS NULL THEN 'UNKNOWN_RESULT'
        ELSE run.terminal_reason_code END,'执行在生成本次尝试前或控制面恢复阶段结束。',${occurrenceTime(sql`run.updated_at`)},1,
        run.assigned_runner_id,run.terminal_outcome
    FROM batch_runs run WHERE ${abnormalRunCondition}
      AND NOT EXISTS (SELECT 1 FROM run_attempts attempt WHERE ${lastMatchingAttemptCondition})
    UNION ALL
    SELECT 'recovery:' || rule_id,'recovery',after_round,NULL,NULL,NULL,NULL,
      'JENKINS_ROUND_RECOVERY_FAILED',SUBSTR(COALESCE(NULLIF(TRIM(error_message),''),'轮次环境恢复失败。'),1,8192),
      ${occurrenceTime(sql`COALESCE(finished_at,updated_at)`)},1,NULL,NULL
    FROM run_batch_round_recoveries WHERE batch_id=${input.batchId} AND status='failed'
  )`;
  const records = sql`${exceptions}
    SELECT id,kind,round,"attemptNumber","runId","caseName","className","resultCode",summary,"occurredAt","affectsBatchStatus"
    FROM exceptions e ${where} ORDER BY "occurredAt",id LIMIT ${input.limit}`;
  const runnerCounts = input.groupByRunner
    ? sql`${exceptions} SELECT runner.name,COUNT(*) AS count,SUM(COUNT(*)) OVER () AS total
      FROM exceptions e LEFT JOIN runners runner ON runner.id=e."runnerId" ${matchingWhere}
      GROUP BY e."runnerId",runner.name ORDER BY count DESC,runner.name LIMIT 5`
    : undefined;
  return { records, completions, runnerCounts };
}

export function mapExecutionExceptionRecords(
  items: ExceptionRecordRow[],
  completions: ExceptionCompletionRow[],
  runnerCounts?: ExceptionRunnerCountRow[],
) {
  return {
    items: items.map((row) => ({
      ...row,
      summary: row.summary.slice(0, 8192),
      affectsBatchStatus: Number(row.affectsBatchStatus) === 1,
    })),
    completions: completions.map((row) => ({
      ...row,
      count: Number(row.count),
      abnormal: Number(row.abnormal) === 1,
    })),
    ...(runnerCounts
      ? {
          runnerBreakdown: {
            total: Number(runnerCounts[0]?.total ?? 0),
            groups: runnerCounts.map(({ name, count }) => ({ name, count: Number(count) })),
          },
        }
      : {}),
  };
}
