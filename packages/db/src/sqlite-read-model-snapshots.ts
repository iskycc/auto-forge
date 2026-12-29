import type {
  ReadModelClaimOptions,
  ReadModelLease,
  ReadModelSnapshotRepository,
} from "@autoforge/application";
import {
  PAGE_BLOCKING_READ_MODEL_KINDS,
  READ_MODEL_CLEANUP_PARTS_PER_SNAPSHOT,
} from "@autoforge/application";
import type { QualityInsightProgress, ReadModelQuery } from "@autoforge/contracts";
import { retrySqliteLockContention, type SqliteDatabaseHandle } from "./database";
import { readModelSnapshotFromRow, type ReadModelSnapshotRow } from "./read-model-snapshot-row";

export class SqliteReadModelSnapshotRepository implements ReadModelSnapshotRepository {
  constructor(private readonly handle: SqliteDatabaseHandle) {}

  async request(id: string, query: ReadModelQuery, now: string) {
    const activeSince = new Date(Date.parse(now) - 60_000).toISOString();
    const recent = this.handle.client
      .prepare("SELECT * FROM read_model_snapshots WHERE id=? AND accessed_at>=?")
      .get(id, activeSince) as ReadModelSnapshotRow | undefined;
    if (recent) return readModelSnapshotFromRow(recent);
    // A cold page must register its background projection even when atomic imports hold
    // the writer longer than a normal mutation retry. Waiting stays asynchronous and bounded.
    await retrySqliteLockContention(
      () =>
        this.handle.client
          .prepare(
            `INSERT INTO read_model_snapshots
      (id,project_id,query_json,accessed_at,refresh_after) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET accessed_at=excluded.accessed_at
      WHERE read_model_snapshots.accessed_at<?`,
          )
          .run(id, query.projectId, JSON.stringify(query), now, now, activeSince),
      { maximumAttempts: 9 },
    );
    const snapshot = await this.get(id);
    if (!snapshot) throw new Error(`Read model ${id} disappeared after registration.`);
    return snapshot;
  }

  async get(id: string) {
    const row = this.handle.client
      .prepare("SELECT * FROM read_model_snapshots WHERE id=?")
      .get(id) as ReadModelSnapshotRow | undefined;
    return row ? readModelSnapshotFromRow(row) : null;
  }

  async requestExpiredRefresh(id: string, now: string) {
    const eligible = `id=? AND generated_at IS NOT NULL AND requested_revision=generated_revision
      AND refresh_after<=? AND failed<5 AND (lease_expires_at IS NULL OR lease_expires_at<=?)`;
    const parameters = [id, now, now];
    // A page waiting on an existing builder must not contend for SQLite's writer.
    if (
      !this.handle.client
        .prepare(`SELECT 1 FROM read_model_snapshots WHERE ${eligible}`)
        .get(...parameters)
    )
      return null;
    const row = await retrySqliteLockContention(
      () =>
        this.handle.client
          .prepare(
            `UPDATE read_model_snapshots SET requested_revision=requested_revision+1
             WHERE ${eligible} RETURNING *`,
          )
          .get(...parameters) as ReadModelSnapshotRow | undefined,
    );
    return row ? readModelSnapshotFromRow(row) : null;
  }

  async claim(now: string, expiresAt: string, token: string, options?: ReadModelClaimOptions) {
    const candidateSql = `SELECT candidate.id FROM read_model_snapshots candidate
      WHERE candidate.refresh_after<=? AND (candidate.lease_expires_at IS NULL OR candidate.lease_expires_at<=?)
      AND candidate.failed<5 AND candidate.accessed_at>=? AND (?=0 OR candidate.generated_at IS NULL OR
        (candidate.requested_revision>candidate.generated_revision AND json_extract(candidate.query_json,'$.kind') IN (${PAGE_BLOCKING_READ_MODEL_KINDS.map(() => "?").join(",")})))
      AND (? IS NULL OR (json_extract(candidate.query_json,'$.kind')='quality_insight')=?)
      AND NOT EXISTS (
        SELECT 1 FROM read_model_snapshots busy
        WHERE busy.id<>candidate.id AND busy.lease_token IS NOT NULL AND busy.lease_expires_at>?
          AND json_extract(busy.query_json,'$.batchId')=json_extract(candidate.query_json,'$.batchId')
      )
      ORDER BY CASE WHEN candidate.generated_at IS NULL THEN 0 ELSE 1 END,candidate.refresh_after,
        CASE json_extract(candidate.query_json,'$.section') WHEN 'overview' THEN 0 WHEN 'failures' THEN 1 ELSE 2 END,candidate.id LIMIT 1`;
    const qualityLane = options?.lane === undefined ? null : Number(options.lane === "quality");
    const parameters = [
      now,
      now,
      new Date(Date.parse(now) - 300_000).toISOString(),
      Number(options?.onlyPageBlocking ?? false),
      ...PAGE_BLOCKING_READ_MODEL_KINDS,
      qualityLane,
      qualityLane,
      now,
    ];
    const row = await retrySqliteLockContention(() => {
      // Idle polling must not compete with heartbeats for SQLite's single writer.
      // The UPDATE repeats the predicate atomically: the probe grants no execution rights.
      if (!this.handle.client.prepare(candidateSql).get(...parameters)) return undefined;
      return this.handle.client
        .prepare(
          `UPDATE read_model_snapshots
        SET lease_token=?,lease_expires_at=?,progress_json=NULL WHERE id=(${candidateSql}) RETURNING *`,
        )
        .get(token, expiresAt, ...parameters) as ReadModelSnapshotRow | undefined;
    });
    return row ? { ...readModelSnapshotFromRow(row), token } : null;
  }

  async renew(lease: ReadModelLease, now: string, expiresAt: string) {
    return (
      (
        await retrySqliteLockContention(() =>
          this.handle.client
            .prepare(
              `UPDATE read_model_snapshots SET lease_expires_at=?
      WHERE id=? AND lease_token=? AND requested_revision=? AND lease_expires_at>?`,
            )
            .run(expiresAt, lease.id, lease.token, lease.requestedRevision, now),
        )
      ).changes > 0
    );
  }

  async reportProgress(
    lease: ReadModelLease,
    now: string,
    expiresAt: string,
    progress: QualityInsightProgress,
  ) {
    return (
      (
        await retrySqliteLockContention(() =>
          this.handle.client
            .prepare(
              `UPDATE read_model_snapshots SET lease_expires_at=?,progress_json=?
       WHERE id=? AND lease_token=? AND requested_revision=? AND lease_expires_at>?`,
            )
            .run(
              expiresAt,
              JSON.stringify(progress),
              lease.id,
              lease.token,
              lease.requestedRevision,
              now,
            ),
        )
      ).changes > 0
    );
  }

  async requestQualityRefresh(id: string, now: string) {
    await retrySqliteLockContention(() =>
      this.handle.client
        .prepare(
          `UPDATE read_model_snapshots SET requested_revision=generated_revision+1,refresh_after=?,failed=0,progress_json=NULL,accessed_at=?
       WHERE id=? AND json_extract(query_json,'$.kind')='quality_insight'
         AND (requested_revision=generated_revision OR failed>0)
         AND (lease_expires_at IS NULL OR lease_expires_at<=?)`,
        )
        .run(now, now, id, now),
    );
  }

  async complete(
    lease: ReadModelLease,
    payload: unknown,
    generatedAt: string,
    refreshAfter: string,
  ) {
    return retrySqliteLockContention(() =>
      this.handle.client.transaction(() => {
        const saved =
          this.handle.client
            .prepare(
              `UPDATE read_model_snapshots SET payload_json=?,generation=?,generated_at=?,
        refresh_after=?,generated_revision=?,lease_token=NULL,lease_expires_at=NULL,failed=0,progress_json=NULL
        WHERE id=? AND lease_token=? AND requested_revision=? AND lease_expires_at>?`,
            )
            .run(
              JSON.stringify(payload),
              lease.token,
              generatedAt,
              refreshAfter,
              lease.requestedRevision,
              lease.id,
              lease.token,
              lease.requestedRevision,
              generatedAt,
            ).changes > 0;
        if (!saved)
          this.handle.client
            .prepare(
              "UPDATE read_model_snapshots SET lease_token=NULL,lease_expires_at=NULL,progress_json=NULL WHERE id=? AND lease_token=?",
            )
            .run(lease.id, lease.token);
        return saved;
      })(),
    );
  }

  async fail(lease: ReadModelLease, retryAt: string, options?: { deferred: true }) {
    await retrySqliteLockContention(() =>
      this.handle.client
        .prepare(
          `UPDATE read_model_snapshots
      SET failed=CASE WHEN requested_revision=? THEN failed+? ELSE 0 END,refresh_after=CASE WHEN requested_revision=? THEN ? ELSE refresh_after END,lease_token=NULL,lease_expires_at=NULL,progress_json=NULL
      WHERE id=? AND lease_token=?`,
        )
        .run(
          lease.requestedRevision,
          options?.deferred ? 0 : 1,
          lease.requestedRevision,
          retryAt,
          lease.id,
          lease.token,
        ),
    );
  }

  async invalidate(projectId: string, now: string) {
    await retrySqliteLockContention(() =>
      this.handle.client
        .prepare(
          `UPDATE read_model_snapshots SET requested_revision=requested_revision+1,failed=0,refresh_after=? WHERE project_id=? AND json_extract(query_json,'$.kind')<>'quality_insight'`,
        )
        .run(now, projectId),
    );
  }

  async putPart(lease: ReadModelLease, ordinal: number, payload: unknown) {
    await retrySqliteLockContention(() =>
      this.handle.client
        .prepare(
          `INSERT INTO read_model_snapshot_parts (snapshot_id,generation,ordinal,payload_json)
      VALUES (?,?,?,?) ON CONFLICT(snapshot_id,generation,ordinal) DO UPDATE SET payload_json=excluded.payload_json`,
        )
        .run(lease.id, lease.token, ordinal, JSON.stringify(payload)),
    );
  }

  async getPart(id: string, generation: string, ordinal: number) {
    const row = this.handle.client
      .prepare(
        `SELECT part.payload_json FROM read_model_snapshot_parts part
      JOIN read_model_snapshots snapshot ON snapshot.id=part.snapshot_id AND snapshot.generation=part.generation
      WHERE part.snapshot_id=? AND part.generation=? AND part.ordinal=?`,
      )
      .get(id, generation, ordinal) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as unknown) : null;
  }

  async cleanup(before: string, limit: number) {
    if (limit <= 0) return;
    const candidates = [
      {
        table: "read_model_snapshots",
        key: "id",
        select:
          "SELECT id FROM read_model_snapshots WHERE lease_token IS NULL ORDER BY accessed_at DESC,id DESC LIMIT ? OFFSET 2048",
        parameters: [limit],
      },
      {
        table: "read_model_snapshots",
        key: "id",
        select:
          "SELECT id FROM read_model_snapshots WHERE accessed_at<? AND (lease_token IS NULL OR lease_expires_at<?) LIMIT ?",
        parameters: [before, before, limit],
      },
      {
        table: "read_model_snapshot_parts",
        key: "rowid",
        select: `SELECT part.rowid FROM read_model_snapshot_parts part JOIN read_model_snapshots snapshot ON snapshot.id=part.snapshot_id
          WHERE part.generation<>COALESCE(snapshot.generation,'') AND part.generation<>COALESCE(snapshot.lease_token,'') LIMIT ?`,
        parameters: [limit * READ_MODEL_CLEANUP_PARTS_PER_SNAPSHOT],
      },
    ];
    for (const candidate of candidates) {
      if (
        !this.handle.client
          .prepare(`SELECT 1 FROM (${candidate.select}) LIMIT 1`)
          .get(...candidate.parameters)
      )
        continue;
      // Repeat the selection inside DELETE so a concurrent refresh cannot lose its active generation.
      await retrySqliteLockContention(() =>
        this.handle.client
          .prepare(`DELETE FROM ${candidate.table} WHERE ${candidate.key} IN (${candidate.select})`)
          .run(...candidate.parameters),
      );
    }
  }
}
