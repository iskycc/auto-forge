import { randomUUID } from "node:crypto";
import type { Clock, LogExpiryCleanupRepository } from "@autoforge/application";
import {
  beijingLogDay,
  logExpiryCleanupCursorSchema,
  logExpiryCleanupSchema,
  type LogExpiryCleanup,
  type LogExpiryCleanupCursor as Cursor,
} from "@autoforge/contracts";
import { DomainError, isDomainError } from "@autoforge/domain";
import { isPostgresLockContentionError } from "./lock-contention";
import type { PostgresLogDatabaseRepository } from "./postgres-log-databases";

const ATTEMPT_WINDOW = 64;
const CHUNK_WINDOW = 256;
const LEASE_MS = 120_000;
// Also covers JetStream's deferred ingestion and any final acknowledgement retry.
const SETTLEMENT_MS = 15 * 60_000;
type Cleanup = LogExpiryCleanup & { cursor: Cursor };
type CleanupScope = Pick<Cleanup, "databaseId" | "cutoffAt">;
type Candidate = { attempt_id: string; retained_attempt_id: string };
type ChunkKey = { attempt_id: string; stream: string; sequence: string };
type NextStep = { cursor: Cursor; checkedBatch?: true; done?: true };

/** Business metadata owns policy and progress. Only the selected payload database loses rows. */
export class PostgresLogExpiryCleanup implements LogExpiryCleanupRepository {
  constructor(
    private readonly registry: PostgresLogDatabaseRepository,
    private readonly clock: Clock,
  ) {}

  private get pool() {
    return this.registry.database.pool;
  }

  async current(databaseId: string): Promise<LogExpiryCleanup | null> {
    await this.registry.database.ready;
    const { rows } = await this.pool.query(
      "SELECT * FROM log_expiry_cleanups WHERE database_id=$1",
      [databaseId],
    );
    return rows[0] ? view(rows[0]) : null;
  }

  async request(input: Parameters<LogExpiryCleanupRepository["request"]>[0]) {
    await this.registry.database.ready;
    const { rows } = await this.pool.query(
      `INSERT INTO log_expiry_cleanups(database_id,id,cutoff_at,status,updated_at)
       SELECT id,$2,$3,'queued',$4 FROM log_databases
       WHERE id=$1 AND storage_mode IN ('legacy','daily') AND provisioning_state='ready'
       ON CONFLICT(database_id) DO UPDATE SET id=excluded.id,cutoff_at=excluded.cutoff_at,
         status='queued',cursor_json='{}',checked_batches=0,updated_at=excluded.updated_at,error_message=NULL
       WHERE log_expiry_cleanups.status IN ('completed','failed')
       RETURNING *`,
      [input.databaseId, input.id, input.cutoffAt, input.now],
    );
    if (rows[0]) return view(rows[0]);
    const pending = await this.current(input.databaseId);
    if (pending) return pending;
    throw new DomainError("LOG_DATABASE_NOT_FOUND", "未找到可清理的独立日志库。");
  }

  async run(signal: AbortSignal, canWork: () => boolean): Promise<boolean> {
    await this.registry.database.ready;
    if (signal.aborted || !canWork()) return false;
    const selection = await this.pool.query(
      "SELECT * FROM log_expiry_cleanups WHERE status IN ('queued','running') ORDER BY updated_at,id LIMIT 1",
    );
    if (!selection.rows[0]) return false;
    const owner = `log-expiry:${randomUUID()}`;
    const now = this.clock.now();
    // The same lease serializes monthly archiving and expiry cleanup across Web and Worker.
    const lease = await this.pool.query(
      `UPDATE log_archive_worker_lock SET owner=$1,lease_expires_at=$3
       WHERE id=1 AND (lease_expires_at IS NULL OR lease_expires_at<=$2)`,
      [owner, now.toISOString(), new Date(now.getTime() + LEASE_MS).toISOString()],
    );
    if (!lease.rowCount) return false;
    let cleanup: Cleanup | undefined;
    try {
      const current = await this.pool.query(
        "UPDATE log_expiry_cleanups SET status='running' WHERE id=$1 AND status IN ('queued','running') RETURNING *",
        [selection.rows[0].id],
      );
      if (!current.rows[0]) return false;
      cleanup = {
        ...view(current.rows[0]),
        cursor: logExpiryCleanupCursorSchema.parse(JSON.parse(current.rows[0].cursor_json)),
      };
      const deadline = performance.now() + 2_000;
      for (
        let step = 0;
        step < 12 && performance.now() < deadline && !signal.aborted && canWork();
        step++
      ) {
        const next = await this.advance(cleanup, owner, signal);
        const updated = await this.pool.query(
          `UPDATE log_expiry_cleanups SET status=$2,cursor_json=$3,checked_batches=checked_batches+$4,updated_at=$5
           WHERE id=$1 AND EXISTS(SELECT 1 FROM log_archive_worker_lock WHERE id=1 AND owner=$6 AND lease_expires_at>$5)`,
          [
            cleanup.id,
            next.done ? "completed" : "running",
            JSON.stringify(next.cursor),
            next.checkedBatch ? 1 : 0,
            this.clock.now().toISOString(),
            owner,
          ],
        );
        if (!updated.rowCount || next.done) break;
        cleanup.cursor = next.cursor;
      }
      return true;
    } catch (cause) {
      if (
        signal.aborted ||
        isPostgresLockContentionError(cause) ||
        (isDomainError(cause) && cause.code === "PLATFORM_LOG_BUSY")
      )
        return false;
      await this.pool.query(
        `UPDATE log_expiry_cleanups SET status='failed',error_message=$2,updated_at=$3
         WHERE id=$1 AND EXISTS(SELECT 1 FROM log_archive_worker_lock WHERE id=1 AND owner=$4)`,
        [
          cleanup?.id ?? selection.rows[0].id,
          isDomainError(cause) ? cause.message : "日志清理失败，请检查日志库连接及平台日志后重试。",
          this.clock.now().toISOString(),
          owner,
        ],
      );
      throw cause;
    } finally {
      await this.pool.query(
        "UPDATE log_archive_worker_lock SET owner=NULL,lease_expires_at=NULL WHERE id=1 AND owner=$1",
        [owner],
      );
    }
  }

  private async advance(cleanup: Cleanup, owner: string, signal: AbortSignal): Promise<NextStep> {
    const { cursor, cutoffAt } = cleanup;
    const { rows: databases } = await this.pool.query<{
      id: string;
      storage_mode: "legacy" | "day";
    }>(
      `SELECT id,storage_mode FROM log_databases
       WHERE id>$2 AND provisioning_state='ready' AND
         ((id=$1 AND storage_mode='legacy') OR
         (parent_database_id=$1 AND storage_mode='day' AND storage_day<=$3))
       ORDER BY id LIMIT 1`,
      [cleanup.databaseId, cursor.databaseAfter, beijingLogDay(cutoffAt)],
    );
    const database = databases[0];
    if (!database) return { cursor, done: true };
    const databaseCursor =
      cursor.databaseId === database.id
        ? cursor
        : logExpiryCleanupCursorSchema.parse({
            databaseId: database.id,
            databaseAfter: cursor.databaseAfter,
          });
    const batchId = await this.registry.withDatabase(database.id, async (pool) => {
      const { rows } = await pool.query<{ batch_id: string }>(
        "SELECT batch_id FROM log_batches WHERE batch_id>$1 ORDER BY batch_id LIMIT 1",
        [databaseCursor.batchAfter],
      );
      return rows[0]?.batch_id;
    });
    if (!batchId)
      return { cursor: logExpiryCleanupCursorSchema.parse({ databaseAfter: database.id }) };
    const batchCursor = {
      ...databaseCursor,
      batchId,
      attemptAfter: databaseCursor.batchId === batchId ? databaseCursor.attemptAfter : "",
    };
    const completed = { ...batchCursor, batchAfter: batchId, batchId: "", attemptAfter: "" };
    if (!(await this.eligibleBatch(batchId, cleanup)))
      return { cursor: completed, checkedBatch: true };

    const page = await this.registry.withDatabase(database.id, async (pool) => {
      const { rows } = await pool.query<{ attempt_id: string }>(
        `SELECT DISTINCT attempt_id FROM log_streams
         WHERE batch_id=$1 AND attempt_id>$2 ORDER BY attempt_id LIMIT $3`,
        [batchId, batchCursor.attemptAfter, ATTEMPT_WINDOW],
      );
      return rows.map((row) => row.attempt_id);
    });
    if (!page.length) {
      // Finish by reconciling the absolute payload size, including recovery from a prior crash.
      await this.synchronizeBytes(database, batchId);
      return { cursor: completed, checkedBatch: true };
    }
    const candidates = await this.removableAttempts(batchId, page, cutoffAt);
    const withReadableFinalLogs = await this.withRetainedLogs(
      database,
      cleanup.databaseId,
      batchId,
      candidates,
    );
    signal.throwIfAborted();
    if (withReadableFinalLogs.length) {
      const changed = await this.deleteWindow(
        database.id,
        batchId,
        withReadableFinalLogs,
        cleanup,
        owner,
        signal,
      );
      if (changed > 0) await this.synchronizeBytes(database, batchId);
      if (changed === CHUNK_WINDOW) return { cursor: batchCursor };
    }
    return { cursor: { ...batchCursor, attemptAfter: page.at(-1)! } };
  }

  private async eligibleBatch(batchId: string, scope: CleanupScope): Promise<boolean> {
    const now = this.clock.now();
    const { rowCount } = await this.pool.query(
      `SELECT 1 FROM run_batches b
       WHERE b.id=$1 AND b.created_at<$2 AND b.status IN ('succeeded','failed','cancelled')
         AND b.updated_at<$3
         AND EXISTS(SELECT 1 FROM run_batch_log_storage s WHERE s.batch_id=b.id AND s.database_id=$5)
         AND NOT EXISTS(SELECT 1 FROM log_archive_batches a WHERE a.batch_id=b.id)
         AND NOT EXISTS(SELECT 1 FROM assignments a JOIN assignment_leases l ON l.assignment_id=a.id
           WHERE a.batch_id=b.id AND l.status='active' AND l.expires_at>$4)
         AND NOT EXISTS(SELECT 1 FROM ai_analysis_jobs j WHERE j.batch_id=b.id
           AND j.status IN ('queued','preparing','analyzing','summarizing'))
         AND NOT EXISTS(SELECT 1 FROM project_version_copies c WHERE c.source_project_id=b.project_id
           AND c.status IN ('queued','running','cancelling'))`,
      [
        batchId,
        scope.cutoffAt,
        new Date(now.getTime() - SETTLEMENT_MS).toISOString(),
        now.toISOString(),
        scope.databaseId,
      ],
    );
    return Boolean(rowCount);
  }

  private async removableAttempts(batchId: string, attemptIds: string[], cutoffAt: string) {
    const { rows } = await this.pool.query<Candidate>(
      `SELECT a.id AS attempt_id, final.id AS retained_attempt_id
       FROM run_attempts a JOIN execution_runs r ON r.id=a.execution_run_id AND r.batch_id=$3
       CROSS JOIN LATERAL (
         SELECT f.id,f.execution_round FROM run_attempts f
         WHERE f.execution_run_id=a.execution_run_id
           AND f.status IN ('succeeded','failed','timed_out')
           AND COALESCE(f.outcome,f.status) IN ('succeeded','failed','timed_out')
           AND f.started_at IS NOT NULL AND f.finished_at IS NOT NULL
         ORDER BY f.execution_round DESC,f.attempt_number DESC,f.id DESC LIMIT 1
       ) final
       WHERE a.id=ANY($1::text[]) AND a.finished_at::timestamptz<$2::timestamptz
         AND a.status IN ('succeeded','failed','timed_out','cancelled')
         AND a.execution_round<>final.execution_round`,
      [attemptIds, cutoffAt, batchId],
    );
    return rows;
  }

  private async withRetainedLogs(
    database: { id: string; storage_mode: "legacy" | "day" },
    serverId: string,
    batchId: string,
    candidates: Candidate[],
  ) {
    if (!candidates.length) return candidates;
    const retainedIds = [...new Set(candidates.map((candidate) => candidate.retained_attempt_id))];
    const locations = new Map<string, string[]>();
    const incomplete = new Set<string>();
    if (database.storage_mode === "legacy") locations.set(database.id, retainedIds);
    else {
      const { rows } = await this.pool.query<{
        attempt_id: string;
        database_id: string;
        available: boolean | null;
      }>(
        `SELECT l.attempt_id,l.database_id,
          l.batch_id=$1 AND d.parent_database_id=$3 AND d.storage_mode='day' AND d.provisioning_state='ready' AS available
         FROM attempt_log_database_locations l LEFT JOIN log_databases d ON d.id=l.database_id
         WHERE l.attempt_id=ANY($2::text[]) ORDER BY l.database_id`,
        [batchId, retainedIds, serverId],
      );
      for (const row of rows) {
        if (!row.available) {
          incomplete.add(row.attempt_id);
          continue;
        }
        const ids = locations.get(row.database_id) ?? [];
        ids.push(row.attempt_id);
        locations.set(row.database_id, ids);
      }
    }
    const readable = new Set<string>();
    for (const [id, attempts] of locations) {
      const unchecked = attempts.filter((attemptId) => !incomplete.has(attemptId));
      if (!unchecked.length) continue;
      const rows = await this.registry.withDatabase(
        id,
        async (pool) =>
          (
            await pool.query<{ id: string; business_log: boolean }>(
              `SELECT requested.id, EXISTS(
                 SELECT 1 FROM log_chunks c WHERE c.batch_id=$1 AND c.attempt_id=requested.id
                   AND c.stream IN ('stdout','stderr') AND c.size_bytes>0
               ) AS business_log FROM unnest($2::text[]) requested(id)
               WHERE EXISTS(SELECT 1 FROM log_chunks c WHERE c.batch_id=$1 AND c.attempt_id=requested.id)`,
              [batchId, unchecked],
            )
          ).rows,
      );
      const present = new Set(rows.map(({ id }) => id));
      for (const attemptId of unchecked) if (!present.has(attemptId)) incomplete.add(attemptId);
      for (const row of rows) if (row.business_log) readable.add(row.id);
    }
    // Public logs read all registered shards and only expose stdout and stderr.
    return candidates.filter(
      ({ retained_attempt_id }) =>
        readable.has(retained_attempt_id) && !incomplete.has(retained_attempt_id),
    );
  }

  private async deleteWindow(
    databaseId: string,
    batchId: string,
    candidates: Candidate[],
    scope: CleanupScope,
    owner: string,
    signal: AbortSignal,
  ): Promise<number> {
    const expired =
      "recorded_at::timestamptz<$3::timestamptz AND received_at::timestamptz<$3::timestamptz";
    const keys = await this.registry.withDatabase(
      databaseId,
      async (pool) =>
        (
          await pool.query<ChunkKey>(
            `SELECT attempt_id,stream,sequence FROM log_chunks
         WHERE batch_id=$1 AND attempt_id=ANY($2::text[]) AND ${expired}
         ORDER BY attempt_id,stream,sequence LIMIT $4`,
            [batchId, candidates.map(({ attempt_id }) => attempt_id), scope.cutoffAt, CHUNK_WINDOW],
          )
        ).rows,
    );
    if (!keys.length || !(await this.eligibleBatch(batchId, scope))) return 0;
    signal.throwIfAborted();
    const affected = new Set(keys.map(({ attempt_id }) => attempt_id));
    const markers = candidates.filter(({ attempt_id }) => affected.has(attempt_id));
    // Record the retained attempt before the other database commits its delete, so a crash
    // cannot leave old log links with neither content nor an explanation.
    const recorded = await this.pool.query(
      `INSERT INTO attempt_log_expirations(attempt_id,retained_attempt_id)
       SELECT marker.id,marker.retained FROM unnest($1::text[],$2::text[]) marker(id,retained)
       WHERE EXISTS(SELECT 1 FROM log_archive_worker_lock WHERE id=1 AND owner=$3 AND lease_expires_at>$4)
       ON CONFLICT(attempt_id) DO UPDATE SET retained_attempt_id=excluded.retained_attempt_id`,
      [
        markers.map(({ attempt_id }) => attempt_id),
        markers.map(({ retained_attempt_id }) => retained_attempt_id),
        owner,
        this.clock.now().toISOString(),
      ],
    );
    if (!recorded.rowCount) throw new DomainError("PLATFORM_LOG_BUSY", "日志维护租约已变化。");
    signal.throwIfAborted();
    await this.registry.withDatabase(databaseId, (pool) => {
      signal.throwIfAborted();
      return pool.query(
        `WITH removed AS (
           DELETE FROM log_chunks c USING unnest($2::text[],$4::text[],$5::bigint[]) target(id,stream,sequence)
           WHERE c.batch_id=$1 AND c.attempt_id=target.id AND c.stream=target.stream
             AND c.sequence=target.sequence AND ${expired} RETURNING c.size_bytes
         )
         UPDATE log_batches SET stored_bytes=GREATEST(0,stored_bytes-(SELECT COALESCE(sum(size_bytes),0) FROM removed))
         WHERE batch_id=$1`,
        [
          batchId,
          keys.map(({ attempt_id }) => attempt_id),
          scope.cutoffAt,
          keys.map(({ stream }) => stream),
          keys.map(({ sequence }) => sequence),
        ],
      );
    });
    return keys.length;
  }

  private async synchronizeBytes(
    database: { id: string; storage_mode: "legacy" | "day" },
    batchId: string,
  ) {
    const bytes = await this.registry.withDatabase(database.id, async (pool) => {
      const { rows } = await pool.query<{ stored_bytes: string }>(
        "SELECT stored_bytes FROM log_batches WHERE batch_id=$1",
        [batchId],
      );
      return rows[0]?.stored_bytes ?? "0";
    });
    if (database.storage_mode === "legacy") {
      await this.pool.query(
        "UPDATE run_batch_log_storage SET stored_bytes=$3 WHERE batch_id=$1 AND database_id=$2",
        [batchId, database.id, bytes],
      );
      return;
    }
    await this.pool.query(
      `WITH saved AS (
         INSERT INTO run_batch_log_database_sizes(batch_id,database_id,stored_bytes)
         SELECT $1,$2,$3 WHERE EXISTS(SELECT 1 FROM run_batch_log_storage WHERE batch_id=$1)
         ON CONFLICT(batch_id,database_id) DO UPDATE SET stored_bytes=excluded.stored_bytes
         RETURNING stored_bytes
       )
       UPDATE run_batch_log_storage SET stored_bytes=COALESCE((SELECT sum(stored_bytes) FROM run_batch_log_database_sizes
         WHERE batch_id=$1 AND database_id<>$2),0)+$3::bigint
       WHERE batch_id=$1 AND EXISTS(SELECT 1 FROM saved)`,
      [batchId, database.id, bytes],
    );
  }
}

function view(row: Record<string, unknown>): LogExpiryCleanup {
  return logExpiryCleanupSchema.parse({
    id: row.id,
    databaseId: row.database_id,
    cutoffAt: row.cutoff_at,
    status: row.status,
    checkedBatches: row.checked_batches,
    updatedAt: row.updated_at,
    error: row.error_message,
  });
}
