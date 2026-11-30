import { sql } from "drizzle-orm";

export function runnerCaseProcessQuery(runnerId: string, attemptIds: readonly string[]) {
  return sql`
    SELECT attempt.id AS "attemptId", batch.id AS "batchId", batch.project_id AS "projectId",
      batch.suite_name AS "batchName", run.display_name AS "caseName", run.class_name AS "className",
      run.case_type AS "caseType", attempt.execution_round AS "round"
    FROM run_attempts attempt
    JOIN execution_runs run ON run.id = attempt.execution_run_id
    JOIN run_batches batch ON batch.id = run.batch_id
    WHERE attempt.id IN (${sql.join(
      attemptIds.map((id) => sql`${id}`),
      sql`, `,
    )})
      AND attempt.runner_id = ${runnerId} AND attempt.status = 'running'
      AND attempt.upload_started_at IS NULL
    ORDER BY attempt.started_at, attempt.id
  `;
}
