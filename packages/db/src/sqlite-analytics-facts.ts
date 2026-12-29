import type { AnalyticsFactRefreshResult } from "@autoforge/application";

import { retrySqliteWriteTransaction, type SqliteDatabaseHandle } from "./database";
import {
  ANALYTICS_FACT_SCHEMA_VERSION,
  failureSignature,
  resultCounts,
} from "./platform-operations-shared";

const BACKFILL_SCAN_LIMIT = 2_000;

type Completion = {
  attempt_id: string;
  project_id: string;
  batch_id: string;
  run_id: string;
  suite_id: string;
  case_definition_id: string;
  case_version: number;
  runner_id: string;
  environment_version_id: string | null;
  outcome: string;
  result_code: string | null;
  result_summary: string | null;
  duration_ms: number | null;
  testng_result_json: string | null;
  finished_at: string;
};

type BackfillProgress = {
  after_attempt_id: string | null;
  through_attempt_id: string | null;
  finished: number;
};

type PendingFact = { attempt_id: string; revision: number };

const COMPLETION_COLUMNS = `a.id AS attempt_id,b.project_id,b.id AS batch_id,r.id AS run_id,
  b.suite_id,r.case_definition_id,r.case_version,a.runner_id,b.environment_version_id,
  a.outcome,a.result_code,a.result_summary,a.duration_ms,a.testng_result_json,a.finished_at`;

export async function rebuildSqliteAnalyticsFacts(
  handle: SqliteDatabaseHandle,
  limit: number,
): Promise<number> {
  if (readProgress(handle)?.finished) {
    const result = await tryRebuildSqliteAnalyticsFacts(handle, limit);
    if (result.status === "updated") return result.count;
  }
  const rows = handle.client
    .prepare(
      `SELECT a.id AS attempt_id, b.project_id, b.id AS batch_id, r.id AS run_id,
                b.suite_id, r.case_definition_id, r.case_version, a.runner_id,
                b.environment_version_id, a.outcome, a.result_code, a.result_summary,
                a.duration_ms, a.testng_result_json, a.finished_at
         FROM run_attempts a
         JOIN execution_runs r ON r.id = a.execution_run_id
         JOIN run_batches b ON b.id = r.batch_id
         LEFT JOIN analytics_facts f ON f.attempt_id = a.id
         WHERE (f.attempt_id IS NULL OR f.schema_version < ?)
           AND b.batch_kind <> 'case_log_rerun'
           AND a.finished_at IS NOT NULL AND a.outcome IS NOT NULL
         ORDER BY a.finished_at, a.id LIMIT ?`,
    )
    .all(ANALYTICS_FACT_SCHEMA_VERSION, limit) as Completion[];
  if (rows.length === 0) return 0;
  const facts = prepareFacts(rows);
  return retrySqliteWriteTransaction(handle, () => publishFacts(handle, facts));
}

/** Pending completions and a durable keyset cursor replace recurring scans of all attempts. */
export async function tryRebuildSqliteAnalyticsFacts(
  handle: SqliteDatabaseHandle,
  limit: number,
): Promise<AnalyticsFactRefreshResult> {
  if (limit <= 0) return { status: "updated", count: 0 };
  const progress = readProgress(handle);
  if (
    progress?.finished &&
    !handle.client.prepare("SELECT 1 FROM analytics_fact_pending LIMIT 1").get()
  )
    return { status: "updated", count: 0 };

  const cursor =
    progress ??
    (await retrySqliteWriteTransaction(
      handle,
      () => readProgress(handle) ?? initializeProgress(handle),
    ));
  const queued = handle.client
    .prepare(
      "SELECT attempt_id,revision FROM analytics_fact_pending ORDER BY completed_at,attempt_id LIMIT ?",
    )
    .all(limit) as PendingFact[];
  const queueFull = queued.length === limit;
  const pending = queueFull && !cursor.finished && limit > 1 ? queued.slice(0, -1) : queued;
  const pendingIds = new Set(pending.map((entry) => entry.attempt_id));
  const historical =
    cursor.finished || pending.length === limit
      ? undefined
      : backfillPage(handle, cursor, limit - pending.length, pendingIds);
  const ids = [...pendingIds, ...(historical?.ids ?? [])];
  // Reports can be large. Read and parse them before taking the SQLite write lock.
  const facts = prepareFacts(readSelectedCompletions(handle, ids));
  return retrySqliteWriteTransaction(handle, () => {
    const count = publishFacts(handle, facts);
    const acknowledge = handle.client.prepare(
      `DELETE FROM analytics_fact_pending WHERE attempt_id=? AND revision=?
        AND (EXISTS(SELECT 1 FROM analytics_facts f WHERE f.attempt_id=analytics_fact_pending.attempt_id AND f.schema_version>=?)
          OR NOT EXISTS(SELECT 1 FROM run_attempts a
            JOIN execution_runs r ON r.id=a.execution_run_id JOIN run_batches b ON b.id=r.batch_id
            WHERE a.id=analytics_fact_pending.attempt_id AND a.finished_at IS NOT NULL
              AND a.outcome IS NOT NULL AND b.batch_kind<>'case_log_rerun'))`,
    );
    for (const entry of pending)
      acknowledge.run(entry.attempt_id, entry.revision, ANALYTICS_FACT_SCHEMA_VERSION);
    if (historical) {
      // Competing readers may have already advanced the cursor while we read the page.
      handle.client
        .prepare(
          `UPDATE analytics_fact_backfill SET after_attempt_id=?,finished=?
          WHERE schema_version=? AND after_attempt_id IS ? AND finished=0`,
        )
        .run(
          historical.after,
          Number(historical.finished),
          ANALYTICS_FACT_SCHEMA_VERSION,
          cursor.after_attempt_id,
        );
    }
    const moreWork =
      queueFull ||
      !readProgress(handle)?.finished ||
      Boolean(handle.client.prepare("SELECT 1 FROM analytics_fact_pending LIMIT 1").get());
    return {
      status: "updated" as const,
      count,
      ...(moreWork ? { moreWork: true as const } : {}),
    };
  });
}

function readProgress(handle: SqliteDatabaseHandle): BackfillProgress | undefined {
  return handle.client
    .prepare(
      "SELECT after_attempt_id,through_attempt_id,finished FROM analytics_fact_backfill WHERE schema_version=?",
    )
    .get(ANALYTICS_FACT_SCHEMA_VERSION) as BackfillProgress | undefined;
}

function initializeProgress(handle: SqliteDatabaseHandle): BackfillProgress {
  return handle.client
    .prepare(
      `INSERT INTO analytics_fact_backfill(schema_version,through_attempt_id,finished)
    SELECT ?,last_id,last_id IS NULL FROM (SELECT (SELECT id FROM run_attempts ORDER BY id DESC LIMIT 1) AS last_id)
    RETURNING after_attempt_id,through_attempt_id,finished`,
    )
    .get(ANALYTICS_FACT_SCHEMA_VERSION) as BackfillProgress;
}

function backfillPage(
  handle: SqliteDatabaseHandle,
  progress: BackfillProgress,
  limit: number,
  pendingIds: ReadonlySet<string>,
) {
  const rows = handle.client
    .prepare(
      `WITH history_window AS MATERIALIZED (
      SELECT id,outcome,finished_at FROM run_attempts
      WHERE id > ? AND id <= ? ORDER BY id LIMIT ?
    )
    SELECT w.id,CASE WHEN w.finished_at IS NOT NULL AND w.outcome IS NOT NULL
      AND COALESCE((SELECT f.schema_version FROM analytics_facts f WHERE f.attempt_id=w.id),0) < ?
      THEN 1 ELSE 0 END AS pending
    FROM history_window w ORDER BY w.id`,
    )
    .all(
      progress.after_attempt_id ?? "",
      progress.through_attempt_id ?? "",
      BACKFILL_SCAN_LIMIT,
      ANALYTICS_FACT_SCHEMA_VERSION,
    ) as Array<{ id: string; pending: number }>;
  const ids = rows
    .filter((row) => row.pending !== 0 && !pendingIds.has(row.id))
    .slice(0, limit)
    .map((row) => row.id);
  const after = ids.length === limit ? ids.at(-1) : rows.at(-1)?.id;
  const finished =
    !after ||
    after === progress.through_attempt_id ||
    (rows.length < BACKFILL_SCAN_LIMIT && ids.length < limit);
  return { ids, after: after ?? progress.after_attempt_id, finished };
}

function readSelectedCompletions(
  handle: SqliteDatabaseHandle,
  ids: readonly string[],
): Completion[] {
  if (!ids.length) return [];
  return handle.client
    .prepare(
      `SELECT ${COMPLETION_COLUMNS}
    FROM run_attempts a JOIN execution_runs r ON r.id=a.execution_run_id
    JOIN run_batches b ON b.id=r.batch_id
    WHERE a.id IN (SELECT value FROM json_each(?))
      AND a.finished_at IS NOT NULL AND a.outcome IS NOT NULL AND b.batch_kind<>'case_log_rerun'
      AND COALESCE((SELECT f.schema_version FROM analytics_facts f WHERE f.attempt_id=a.id),0)<?
    ORDER BY a.id`,
    )
    .all(JSON.stringify(ids), ANALYTICS_FACT_SCHEMA_VERSION) as Completion[];
}

function prepareFacts(rows: readonly Completion[]) {
  return rows.map((row) => {
    const counts = resultCounts(row.testng_result_json);
    return [
      row.attempt_id,
      row.project_id,
      row.batch_id,
      row.run_id,
      row.suite_id,
      row.case_definition_id,
      row.case_version,
      row.runner_id,
      row.environment_version_id,
      row.outcome,
      row.result_code,
      failureSignature(row.outcome, row.result_code, row.result_summary),
      row.duration_ms,
      counts.passed,
      counts.failed,
      counts.skipped,
      row.finished_at,
      ANALYTICS_FACT_SCHEMA_VERSION,
      row.attempt_id,
    ];
  });
}

function publishFacts(
  handle: SqliteDatabaseHandle,
  facts: ReturnType<typeof prepareFacts>,
): number {
  if (!facts.length) return 0;
  const writeFact = handle.client.prepare(
    `INSERT INTO analytics_facts
       (attempt_id, project_id, batch_id, run_id, suite_id, case_definition_id, case_version,
        runner_id, environment_version_id, outcome, result_code, failure_signature, duration_ms,
        passed, failed, skipped, completed_at, schema_version)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM run_attempts WHERE id=? AND finished_at IS NOT NULL AND outcome IS NOT NULL)
       ON CONFLICT(attempt_id) DO UPDATE SET
         project_id=excluded.project_id,
         batch_id=excluded.batch_id,
         run_id=excluded.run_id,
         suite_id=excluded.suite_id,
         case_definition_id=excluded.case_definition_id,
         case_version=excluded.case_version,
         runner_id=excluded.runner_id,
         environment_version_id=excluded.environment_version_id,
         outcome=excluded.outcome,
         result_code=excluded.result_code,
         failure_signature=excluded.failure_signature,
         duration_ms=excluded.duration_ms,
         passed=excluded.passed,
         failed=excluded.failed,
         skipped=excluded.skipped,
         completed_at=excluded.completed_at,
         schema_version=excluded.schema_version
       WHERE analytics_facts.schema_version < excluded.schema_version`,
  );
  let inserted = 0;
  for (const fact of facts) inserted += writeFact.run(...fact).changes;
  return inserted;
}
