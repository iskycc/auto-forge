import { randomUUID } from "node:crypto";
import {
  aiEvidenceStoragePrefix,
  LEGACY_AI_EVIDENCE_PREFIX,
  type Clock,
  type TemporaryObjectCleanupStore,
} from "@autoforge/application";
import {
  aiEvidenceManifestSchema,
  LOG_INGESTION_STAGING_PREFIX,
  LOG_INGESTION_STAGING_RETENTION_MS,
  temporaryObjectCleanupCursorSchema,
  type TemporaryObjectCursor,
} from "@autoforge/contracts";
import type { PostgresDatabaseHandle } from "./postgres-database";

const AI_GRACE_MS = 60 * 60_000;
const MULTIPART_GRACE_MS = 24 * 60 * 60_000;
const LEASE_MS = 120_000;
const MAX_EVIDENCE_MANIFEST_BYTES = 8 * 1024 * 1024;
const stagingKey = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.json$/iu;
const evidenceKey =
  /^([a-z0-9_-]{1,128})\/([a-z0-9_-]{1,128})\/([a-z0-9_-]{1,128})\/(manifest\.json|(?:parts|stacks)\/[a-z0-9_-]+\.txt)$/iu;
const evidencePartPath = /^(?:parts|stacks)\/[a-z0-9_-]+\.txt$/iu;
class TemporaryCleanupDeferred extends Error {}
type Scope = {
  kind: string;
  prefix: string;
  owner: "logs" | "ai" | "legacy-ai";
  multipart: boolean;
};
type EvidenceOwner = { project: string; job: string; run: string };
type EvidenceRoot = EvidenceOwner & { prefix: string };
type StoredOwner = {
  job_id: string;
  run_id: string;
  project_id: string | null;
  status: string | null;
  updated_at: string | null;
  evidence_key: string | null;
  attempt_id: string | null;
};

/** Small, durable scans of platform-owned temporary prefixes, independent of log upload workers. */
export class PostgresTemporaryObjectCleanup {
  private readonly scopes: Scope[];
  constructor(
    private readonly database: PostgresDatabaseHandle,
    private readonly objects: TemporaryObjectCleanupStore,
    private readonly clock: Clock,
    platformId: string,
  ) {
    const ownAiPrefix = aiEvidenceStoragePrefix(platformId);
    this.scopes = [
      {
        kind: "log-versions",
        prefix: LOG_INGESTION_STAGING_PREFIX,
        owner: "logs",
        multipart: false,
      },
      { kind: "ai-versions", prefix: ownAiPrefix, owner: "ai", multipart: false },
      {
        kind: "legacy-ai-versions",
        prefix: LEGACY_AI_EVIDENCE_PREFIX,
        owner: "legacy-ai",
        multipart: false,
      },
      {
        kind: "log-multipart",
        prefix: LOG_INGESTION_STAGING_PREFIX,
        owner: "logs",
        multipart: true,
      },
      { kind: "ai-multipart", prefix: ownAiPrefix, owner: "ai", multipart: true },
      {
        kind: "legacy-ai-multipart",
        prefix: LEGACY_AI_EVIDENCE_PREFIX,
        owner: "legacy-ai",
        multipart: true,
      },
    ];
  }

  async run(signal: AbortSignal, canWork: () => boolean): Promise<boolean> {
    await this.database.ready;
    const errors: unknown[] = [];
    let worked = false;
    for (const scope of this.scopes) {
      if (signal.aborted || !canWork()) break;
      try {
        worked = (await this.scan(scope, signal, canWork)) || worked;
      } catch (cause) {
        if (!signal.aborted) errors.push(cause);
      }
    }
    if (errors.length) throw new AggregateError(errors, "MinIO 暂存对象清理暂缓，将在后台重试。");
    return worked;
  }

  private async scan(scope: Scope, signal: AbortSignal, canWork: () => boolean) {
    const owner = randomUUID();
    const now = this.clock.now();
    const pool = this.database.pool;
    const lease = await pool.query<{ cursor_json: string }>(
      `INSERT INTO temporary_object_cleanup_state(kind,lease_owner,lease_until) VALUES($1,$2,$4)
       ON CONFLICT(kind) DO UPDATE SET lease_owner=$2,lease_until=$4
       WHERE temporary_object_cleanup_state.next_at<=$3
         AND (temporary_object_cleanup_state.lease_until IS NULL OR temporary_object_cleanup_state.lease_until<=$3)
       RETURNING cursor_json`,
      [scope.kind, owner, now.toISOString(), new Date(now.getTime() + LEASE_MS).toISOString()],
    );
    if (!lease.rows[0]) return false;
    const start = temporaryObjectCleanupCursorSchema.parse({});
    let following = start;
    let delayMs = 60_000;
    const confirmLease = async () => {
      signal.throwIfAborted();
      if (!canWork()) throw new TemporaryCleanupDeferred();
      const lease = await pool.query(
        `SELECT 1 FROM temporary_object_cleanup_state WHERE kind=$1 AND lease_owner=$2 AND lease_until>$3`,
        [scope.kind, owner, this.clock.now().toISOString()],
      );
      signal.throwIfAborted();
      if (!lease.rowCount || !canWork()) throw new TemporaryCleanupDeferred();
    };
    try {
      const cursor = temporaryObjectCleanupCursorSchema.parse(
        JSON.parse(lease.rows[0].cursor_json),
      );
      following = cursor;
      const next = scope.multipart
        ? await this.sweepUploads(scope, cursor, now.getTime(), signal, confirmLease)
        : await this.sweepVersions(scope, cursor, now.getTime(), signal, confirmLease);
      if (
        next &&
        next.key === cursor.key &&
        next.token === cursor.token &&
        next.continuationKey === cursor.continuationKey
      )
        throw new Error("MinIO 临时对象清理游标未前进。");
      following = next ?? start;
      if (next) delayMs = 10_000;
      return true;
    } catch (cause) {
      if (cause instanceof TemporaryCleanupDeferred) {
        delayMs = 0;
        return false;
      }
      delayMs = signal.aborted ? 0 : 5 * 60_000;
      throw cause;
    } finally {
      await pool.query(
        `UPDATE temporary_object_cleanup_state SET cursor_json=$3,lease_owner=NULL,lease_until=NULL,next_at=$4
         WHERE kind=$1 AND lease_owner=$2`,
        [
          scope.kind,
          owner,
          JSON.stringify(following),
          new Date(this.clock.now().getTime() + delayMs).toISOString(),
        ],
      );
    }
  }

  private async sweepVersions(
    scope: Scope,
    cursor: TemporaryObjectCursor,
    now: number,
    signal: AbortSignal,
    confirmLease: () => Promise<void>,
  ) {
    const page = await this.objects.listTemporaryObjectVersions(scope.prefix, cursor);
    const existingBodies = new Set(
      page.items.filter((item) => !item.deleteMarker).map((item) => item.objectKey),
    );
    const before =
      now - (scope.owner === "logs" ? LOG_INGESTION_STAGING_RETENTION_MS : AI_GRACE_MS);
    const candidates = page.items.filter(
      (item) =>
        Boolean(item.versionId) &&
        item.timestamp.getTime() < before &&
        // Deleting a marker must not uncover data on this or an adjacent page.
        (!item.deleteMarker ||
          (!existingBodies.has(item.objectKey) &&
            item.objectKey !== cursor.key &&
            item.objectKey !== page.next?.key)),
    );
    const allowed = await this.unreferenced(
      scope,
      candidates.map((item) => item.objectKey),
      now,
      signal,
    );
    const expiredVersions = candidates.filter((item) => allowed.has(item.objectKey));
    if (expiredVersions.length) {
      await confirmLease();
      await this.objects.deleteTemporaryObjectVersions(expiredVersions);
    }
    return page.next;
  }

  private async sweepUploads(
    scope: Scope,
    cursor: TemporaryObjectCursor,
    now: number,
    signal: AbortSignal,
    confirmLease: () => Promise<void>,
  ) {
    const page = await this.objects.listTemporaryUploads(scope.prefix, cursor);
    const old = page.items.filter(
      (item) => item.uploadId && item.timestamp.getTime() < now - MULTIPART_GRACE_MS,
    );
    const allowed = await this.unreferenced(
      scope,
      old.map((item) => item.objectKey),
      now,
      signal,
    );
    for (const upload of old) {
      if (!allowed.has(upload.objectKey)) continue;
      await confirmLease();
      await this.objects.abortTemporaryUpload(upload);
    }
    return page.next;
  }

  private async unreferenced(scope: Scope, objectKeys: string[], now: number, signal: AbortSignal) {
    if (scope.owner === "logs")
      return new Set(
        objectKeys.filter(
          (key) => key.startsWith(scope.prefix) && stagingKey.test(key.slice(scope.prefix.length)),
        ),
      );
    const roots = new Map<string, { owner: EvidenceRoot; keys: Set<string> }>();
    for (const key of objectKeys) {
      if (!key.startsWith(scope.prefix)) continue;
      const match = evidenceKey.exec(key.slice(scope.prefix.length));
      if (!match) continue;
      const project = match[1]!,
        job = match[2]!,
        run = match[3]!;
      const prefix = `${scope.prefix}${project}/${job}/${run}/`;
      const root = roots.get(prefix) ?? {
        owner: { project, job, run, prefix },
        keys: new Set<string>(),
      };
      root.keys.add(key);
      roots.set(prefix, root);
    }
    const allowed = new Set<string>();
    if (!roots.size) return allowed;
    const owners = await this.database.pool.query<StoredOwner>(
      `SELECT candidate.job AS job_id,candidate.run AS run_id,j.project_id,j.status,j.updated_at,i.evidence_key,i.attempt_id
       FROM jsonb_to_recordset($1::jsonb) candidate(job text,run text)
       LEFT JOIN ai_analysis_jobs j ON j.id=candidate.job
       LEFT JOIN ai_analysis_items i ON i.job_id=j.id AND i.execution_run_id=candidate.run`,
      [JSON.stringify([...roots.values()].map(({ owner: { job, run } }) => ({ job, run })))],
    );
    const stored = new Map(owners.rows.map((row) => [`${row.job_id}/${row.run_id}`, row]));
    for (const { owner, keys } of roots.values()) {
      signal.throwIfAborted();
      const job = stored.get(`${owner.job}/${owner.run}`);
      if (!job) continue;
      if (job.project_id === null) {
        // Old keys have no platform namespace. An unknown job may belong to another deployment.
        if (scope.owner === "ai") for (const key of keys) allowed.add(key);
        continue;
      }
      if (
        job.project_id !== owner.project ||
        !["completed", "partial", "failed", "cancelled"].includes(job.status ?? "") ||
        !(Date.parse(job.updated_at ?? "") < now - AI_GRACE_MS)
      )
        continue;
      const retained = await this.retainedEvidence(owner, job.evidence_key, job.attempt_id);
      if (retained) for (const key of keys) if (!retained.has(key)) allowed.add(key);
    }
    return allowed;
  }

  private async retainedEvidence(
    owner: EvidenceRoot,
    reference: string | null,
    attemptId: string | null,
  ): Promise<Set<string> | undefined> {
    if (!reference) return new Set();
    if (!attemptId || reference !== `${owner.prefix}manifest.json`) return;
    try {
      const bytes = await this.objects.read(reference, MAX_EVIDENCE_MANIFEST_BYTES);
      if (!bytes) return;
      const manifest = aiEvidenceManifestSchema.safeParse(
        JSON.parse(Buffer.from(bytes).toString("utf8")),
      );
      if (
        !manifest.success ||
        manifest.data.executionRunId !== owner.run ||
        manifest.data.attemptId !== attemptId
      )
        return;
      const parts = [...manifest.data.parts, ...(manifest.data.stackParts ?? [])];
      if (
        parts.some(
          ({ objectKey }) =>
            !objectKey.startsWith(owner.prefix) ||
            !evidencePartPath.test(objectKey.slice(owner.prefix.length)),
        )
      )
        return;
      return new Set([reference, ...parts.map(({ objectKey }) => objectKey)]);
    } catch (cause) {
      // The published result may still need this evidence. Preserve its prefix if the index is invalid.
      if (
        cause instanceof SyntaxError ||
        (cause &&
          typeof cause === "object" &&
          "code" in cause &&
          ["NoSuchKey", "NotFound"].includes(String(cause.code)))
      )
        return;
      throw cause;
    }
  }
}
