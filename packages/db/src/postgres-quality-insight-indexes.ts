import { setTimeout as delay } from "node:timers/promises";
import { ReadModelRefreshDeferred } from "@autoforge/application";
import type { QualityInsightProgress, QualityInsightSection } from "@autoforge/contracts";
import type { Pool, PoolClient } from "pg";
import { isPostgresLockContentionError } from "./lock-contention";

const INDEX_BUILD_LOCK =
  "hashtextextended('autoforge:quality-insight-indexes:' || 'analytics_facts'::regclass::oid::text,0)";
const INDEX_WAIT_LIMIT_MS = 10 * 60_000;
const INDEX_RETRY_MS = 2_000;

type IndexDefinition = { name: string; columns: string; predicate?: string };
const timeIndex: IndexDefinition = {
  name: "analytics_facts_insight_time_idx",
  columns: "project_id, completed_at, attempt_id",
};
const durationIndex: IndexDefinition = {
  name: "analytics_facts_insight_duration_idx",
  columns: "project_id, duration_ms, attempt_id",
  predicate: "duration_ms >= 0",
};
const indexesBySection: Record<QualityInsightSection, readonly IndexDefinition[]> = {
  overview: [timeIndex, durationIndex],
  failures: [
    {
      name: "analytics_facts_insight_failure_idx",
      columns: "project_id, failure_signature, attempt_id",
      predicate: "failure_signature IS NOT NULL",
    },
  ],
  flaky: [
    {
      name: "analytics_facts_insight_case_idx",
      columns: "project_id, case_definition_id, attempt_id",
      predicate: "outcome IN ('succeeded','failed')",
    },
  ],
};

type IndexState = { name: string; schema: string; valid: boolean };
type ReportProgress = (progress: QualityInsightProgress) => Promise<void>;

/** Only a requested background quality section may start an online index build. */
export async function preparePostgresQualityInsightIndexes(
  pool: Pool,
  section: QualityInsightSection,
  reportProgress: ReportProgress,
): Promise<void> {
  const required = indexesBySection[section];
  const deadline = performance.now() + INDEX_WAIT_LIMIT_MS;
  for (;;) {
    const states = await readIndexStates(pool, required);
    const ready = required.filter((index) => states.get(index.name)?.valid).length;
    if (ready === required.length) return;
    const progress: QualityInsightProgress = {
      phase: "indexes",
      scanned: ready,
      matched: ready,
      total: required.length,
    };
    await reportProgress(progress);
    if (performance.now() >= deadline)
      throw new ReadModelRefreshDeferred("Quality insight indexes are still being prepared.");
    try {
      if (await tryBuildIndex(pool, required, progress, reportProgress)) continue;
    } catch (error) {
      // Long-lived writers and other maintenance tasks can delay a concurrent
      // index build. Keep the quality request pending without raising a platform lock incident.
      if (!isPostgresLockContentionError(error)) throw error;
    }
    await delay(INDEX_RETRY_MS);
  }
}

async function readIndexStates(
  connection: Pool | PoolClient,
  required: readonly IndexDefinition[],
) {
  const result = await connection.query<IndexState>(
    `SELECT index_class.relname AS name, namespace.nspname AS schema,
            (index_state.indisvalid AND index_state.indisready AND index_state.indislive) AS valid
       FROM pg_index index_state
       JOIN pg_class index_class ON index_class.oid=index_state.indexrelid
       JOIN pg_namespace namespace ON namespace.oid=index_class.relnamespace
       WHERE index_state.indrelid='analytics_facts'::regclass
         AND index_class.relname=ANY($1::text[])`,
    [required.map((index) => index.name)],
  );
  return new Map(result.rows.map((state) => [state.name, state]));
}

async function tryBuildIndex(
  pool: Pool,
  required: readonly IndexDefinition[],
  progress: QualityInsightProgress,
  reportProgress: ReportProgress,
): Promise<boolean> {
  const client = await pool.connect();
  let ownsBuild = false;
  try {
    ownsBuild =
      (
        await client.query<{ acquired: boolean }>(
          `SELECT pg_try_advisory_lock(${INDEX_BUILD_LOCK}) AS acquired`,
        )
      ).rows[0]?.acquired === true;
    if (!ownsBuild) return false;
    const states = await readIndexStates(client, required);
    const next = required.find((index) => !states.get(index.name)?.valid);
    if (!next) return true;
    // Also respect an index build initiated directly by a database administrator.
    const active = await client.query(
      "SELECT 1 FROM pg_stat_progress_create_index WHERE relid='analytics_facts'::regclass LIMIT 1",
    );
    if (active.rowCount) return false;
    // These settings belong to this disposable connection, not the Web pool's
    // normal SQL budget. PostgreSQL permits only one concurrent build per table.
    await client.query(
      "SET statement_timeout=0; SET lock_timeout='5s'; SET max_parallel_maintenance_workers=0; SET maintenance_work_mem='64MB'; SET application_name='autoforge-quality-index'",
    );
    // Linux PostgreSQL 14+ can notice a disconnected Worker during a long scan.
    await client.query(
      "SELECT set_config('client_connection_check_interval','1s',false) WHERE current_setting('client_connection_check_interval',true) IS NOT NULL",
    );
    const previous = states.get(next.name);
    if (previous) {
      const qualified = `${quoteIdentifier(previous.schema)}.${quoteIdentifier(previous.name)}`;
      await indexStatement(
        client,
        `DROP INDEX CONCURRENTLY IF EXISTS ${qualified}`,
        progress,
        reportProgress,
      );
    }
    const predicate = next.predicate ? ` WHERE ${next.predicate}` : "";
    await indexStatement(
      client,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${next.name} ON analytics_facts(${next.columns})${predicate}`,
      progress,
      reportProgress,
    );
    return (await readIndexStates(client, [next])).get(next.name)?.valid === true;
  } finally {
    // Disconnecting also cancels an active build on shutdown or lease loss,
    // releases its session advisory lock, and resets its maintenance settings.
    client.release(ownsBuild);
  }
}

async function indexStatement(
  client: PoolClient,
  sql: string,
  progress: QualityInsightProgress,
  reportProgress: ReportProgress,
): Promise<void> {
  const completion = client.query(sql).then(
    () => ({ finished: true as const }),
    (error: unknown) => ({ finished: true as const, error }),
  );
  for (;;) {
    const result = await Promise.race([
      completion,
      delay(1_000).then(() => ({ finished: false as const })),
    ]);
    if (result.finished) {
      if ("error" in result) throw result.error;
      return;
    }
    await reportProgress(progress);
  }
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
