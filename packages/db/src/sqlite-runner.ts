import {
  listRejectedContactsQuery,
  recordRejectedContactQuery,
} from "./runner-rejected-contact-query";
import {
  runnerRejectedContactsPageSchema,
  type RunnerCaseProcessContext,
  type RunnerRejectedContact,
} from "@autoforge/contracts";
import { runnerCaseProcessQuery } from "./runner-case-process-query";
import { runnerPurgeValues } from "./runner-purge";
import type { RunnerResourceSample } from "@autoforge/domain";
import {
  retrySqliteWriteTransaction,
  retrySqliteLockContention,
  type SqliteDatabaseHandle,
} from "./database";
import type { RegisterRunnerRecord, RunnerRepository } from "@autoforge/application";
import type { Runner } from "@autoforge/domain";
import { and, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";

import { batchesOf, RELATIONAL_ID_QUERY_BATCH_SIZE } from "./database-batches";
import { mapStoredRunner } from "./runner-mapper";
import { assignmentLeases, runnerBootstrapUses, runners } from "./schema";

export class SqliteRunnerRepository implements RunnerRepository {
  constructor(private readonly handle: SqliteDatabaseHandle) {}

  async recordRejectedContact(
    input: Parameters<RunnerRepository["recordRejectedContact"]>[0],
  ): Promise<void> {
    await retrySqliteLockContention(() => this.handle.db.run(recordRejectedContactQuery(input)));
  }

  async listRejectedContacts(query: Parameters<RunnerRepository["listRejectedContacts"]>[0]) {
    const rows = this.handle.db.all<RunnerRejectedContact>(listRejectedContactsQuery(query));
    return runnerRejectedContactsPageSchema.parse({
      items: rows.slice(0, query.limit),
      ...(rows.length > query.limit ? { nextCursor: rows[query.limit - 1]!.runnerId } : {}),
    });
  }

  async register(record: RegisterRunnerRecord): Promise<Runner | null> {
    return await retrySqliteWriteTransaction(this.handle, () => {
      const use = this.handle.db
        .insert(runnerBootstrapUses)
        .values({ tokenHash: record.bootstrapTokenHash, usedAt: record.recordedAt })
        .onConflictDoNothing()
        .run();
      if (use.changes === 0) return null;
      if (record.recoverExistingIdentity) {
        const recovered = this.handle.db
          .update(runners)
          .set({
            credentialHash: record.credentialHash,
            credentialVersion: sql`${runners.credentialVersion} + 1`,
            credentialRevokedAt: null,
            credentialRotationRequestedAt: null,
            previousCredentialHash: null,
            previousCredentialValidUntil: null,
            name: record.name,
            os: record.os,
            architecture: record.architecture,
            agentVersion: record.agentVersion,
            protocolVersion: record.protocolVersion,
            labelsJson: JSON.stringify(record.labels),
            capabilitiesJson: JSON.stringify(record.capabilities),
            maxConcurrency: record.maxConcurrency,
            busySlots: 0,
            lastSeenAt: record.recordedAt,
            terminalEnabled: record.terminalEnabled,
            updatedAt: record.recordedAt,
          })
          .where(
            and(
              eq(runners.id, record.id),
              isNull(runners.credentialRevokedAt),
              isNull(runners.deregisteredAt),
              isNull(runners.purgedAt),
            ),
          )
          .returning()
          .get();
        return recovered ? mapStoredRunner(recovered) : null;
      }
      const row = this.handle.db
        .insert(runners)
        .values({
          id: record.id,
          credentialHash: record.credentialHash,
          credentialVersion: 1,
          name: record.name,
          disabled: false,
          draining: false,
          os: record.os,
          architecture: record.architecture,
          agentVersion: record.agentVersion,
          protocolVersion: record.protocolVersion,
          labelsJson: JSON.stringify(record.labels),
          capabilitiesJson: JSON.stringify(record.capabilities),
          maxConcurrency: record.maxConcurrency,
          busySlots: 0,
          lastSeenAt: record.recordedAt,
          terminalEnabled: record.terminalEnabled,
          createdAt: record.recordedAt,
          updatedAt: record.recordedAt,
        })
        .returning()
        .get();
      return mapStoredRunner(row);
    });
  }

  async findByCredentialHash(credentialHash: string, now: string): Promise<Runner | null> {
    const row = this.handle.db
      .select()
      .from(runners)
      .where(
        or(
          eq(runners.credentialHash, credentialHash),
          and(
            eq(runners.previousCredentialHash, credentialHash),
            gt(runners.previousCredentialValidUntil, now),
          ),
        ),
      )
      .get();
    return row ? mapStoredRunner(row) : null;
  }

  async resourceSamples(
    runnerId: string,
    since: string,
    until: string,
  ): Promise<RunnerResourceSample[]> {
    return this.handle.client
      .prepare(
        `SELECT observed_at AS "observedAt", cpu_utilization_percent AS "cpuUtilizationPercent",
        memory_utilization_percent AS "memoryUtilizationPercent", load_average_1m AS "loadAverage1m",
        logical_cpu_count AS "logicalCpuCount", busy_slots AS "busySlots", max_concurrency AS "maxConcurrency"
        FROM runner_resource_samples
        WHERE runner_id = ? AND observed_at >= ? AND observed_at <= ?
        ORDER BY observed_at LIMIT 360`,
      )
      .all(runnerId, since, until) as RunnerResourceSample[];
  }

  async caseProcessContexts(runnerId: string, attemptIds: readonly string[]) {
    if (!attemptIds.length) return [];
    return this.handle.db.all<RunnerCaseProcessContext>(
      runnerCaseProcessQuery(runnerId, attemptIds),
    );
  }

  async heartbeat(input: {
    runnerId: string;
    labels: string[];
    capabilities: string[];
    maxConcurrency: number;
    busySlots: number;
    agentVersion: string;
    terminalEnabled: boolean;
    resourceSnapshot?: Runner["resourceSnapshot"];
    recordedAt: string;
  }): Promise<Runner> {
    const row = await retrySqliteLockContention(() =>
      this.handle.db
        .update(runners)
        .set({
          labelsJson: JSON.stringify(input.labels),
          capabilitiesJson: JSON.stringify(input.capabilities),
          maxConcurrency: input.maxConcurrency,
          busySlots: input.busySlots,
          agentVersion: input.agentVersion,
          terminalEnabled: input.terminalEnabled,
          ...(input.resourceSnapshot
            ? {
                cpuUtilizationPercent: input.resourceSnapshot.cpuUtilizationPercent,
                diskPath: input.resourceSnapshot.disk?.path ?? null,
                diskTotalBytes: input.resourceSnapshot.disk?.totalBytes ?? null,
                diskAvailableBytes: input.resourceSnapshot.disk?.availableBytes ?? null,
                memoryUtilizationPercent: input.resourceSnapshot.memoryUtilizationPercent,
                memoryTotalBytes: input.resourceSnapshot.memoryTotalBytes ?? null,
                memoryAvailableBytes: input.resourceSnapshot.memoryAvailableBytes ?? null,
                memoryExecutionCreditBytes:
                  input.resourceSnapshot.memoryExecutionCreditBytes ?? null,
                loadAverage1m: input.resourceSnapshot.loadAverage1m,
                logicalCpuCount: input.resourceSnapshot.logicalCpuCount,
                metricsObservedAt: input.resourceSnapshot.observedAt,
              }
            : {}),
          lastSeenAt: input.recordedAt,
          updatedAt: input.recordedAt,
        })
        .where(eq(runners.id, input.runnerId))
        .returning()
        .get(),
    );
    if (!row) throw new Error(`Runner ${input.runnerId} does not exist.`);
    return mapStoredRunner(row);
  }

  async list(offlineBefore: string, limit: number): Promise<Runner[]> {
    return this.handle.db
      .select()
      .from(runners)
      .where(isNull(runners.purgedAt))
      .orderBy(desc(runners.lastSeenAt))
      .limit(limit)
      .all()
      .map((row) => mapStoredRunner(row, offlineBefore));
  }

  async listPage(offlineBefore: string, query: { afterId?: string; limit: number }) {
    const limit = Math.max(1, Math.min(200, query.limit));
    const rows = this.handle.db
      .select()
      .from(runners)
      .where(
        and(isNull(runners.purgedAt), query.afterId ? gt(runners.id, query.afterId) : undefined),
      )
      .orderBy(runners.id)
      .limit(limit + 1)
      .all();
    return {
      items: rows.slice(0, limit).map((row) => mapStoredRunner(row, offlineBefore)),
      ...(rows.length > limit ? { nextCursor: rows[limit - 1]!.id } : {}),
    };
  }

  async get(runnerId: string, offlineBefore: string): Promise<Runner | null> {
    const row = this.handle.db.select().from(runners).where(eq(runners.id, runnerId)).get();
    return row ? mapStoredRunner(row, offlineBefore) : null;
  }

  async listByIds(runnerIds: readonly string[], offlineBefore: string): Promise<Runner[]> {
    if (runnerIds.length === 0) return [];
    const rows = [];
    for (const ids of batchesOf(runnerIds, RELATIONAL_ID_QUERY_BATCH_SIZE)) {
      rows.push(
        ...this.handle.db
          .select()
          .from(runners)
          .where(inArray(runners.id, [...ids]))
          .all(),
      );
    }
    return rows.map((row) => mapStoredRunner(row, offlineBefore));
  }

  async setLifecycleState(input: {
    runnerId: string;
    state: "active" | "draining" | "disabled";
    updatedAt: string;
  }): Promise<Runner> {
    const row = await retrySqliteLockContention(() =>
      this.handle.db
        .update(runners)
        .set({
          disabled: input.state === "disabled",
          draining: input.state === "draining",
          updatedAt: input.updatedAt,
        })
        .where(eq(runners.id, input.runnerId))
        .returning()
        .get(),
    );
    if (!row) throw new Error(`Runner ${input.runnerId} does not exist.`);
    return mapStoredRunner(row);
  }

  async rotateCredential(input: {
    runnerId: string;
    credentialHash: string;
    previousCredentialValidUntil: string;
    rotatedAt: string;
  }): Promise<Runner> {
    const row = await retrySqliteLockContention(() =>
      this.handle.db
        .update(runners)
        .set({
          previousCredentialHash: sql`${runners.credentialHash}`,
          previousCredentialValidUntil: input.previousCredentialValidUntil,
          credentialHash: input.credentialHash,
          credentialVersion: sql`${runners.credentialVersion} + 1`,
          credentialRotationRequestedAt: null,
          updatedAt: input.rotatedAt,
        })
        .where(eq(runners.id, input.runnerId))
        .returning()
        .get(),
    );
    if (!row) throw new Error(`Runner ${input.runnerId} does not exist.`);
    return mapStoredRunner(row);
  }

  async requestCredentialRotation(input: {
    runnerId: string;
    requestedAt: string;
  }): Promise<Runner> {
    const row = await retrySqliteLockContention(() =>
      this.handle.db
        .update(runners)
        .set({ credentialRotationRequestedAt: input.requestedAt, updatedAt: input.requestedAt })
        .where(eq(runners.id, input.runnerId))
        .returning()
        .get(),
    );
    if (!row) throw new Error(`Runner ${input.runnerId} does not exist.`);
    return mapStoredRunner(row);
  }

  async revokeCredential(input: { runnerId: string; revokedAt: string }): Promise<Runner> {
    const row = await retrySqliteLockContention(() =>
      this.handle.db
        .update(runners)
        .set({
          credentialRevokedAt: input.revokedAt,
          credentialRotationRequestedAt: null,
          previousCredentialHash: null,
          previousCredentialValidUntil: null,
          updatedAt: input.revokedAt,
        })
        .where(eq(runners.id, input.runnerId))
        .returning()
        .get(),
    );
    if (!row) throw new Error(`Runner ${input.runnerId} does not exist.`);
    return mapStoredRunner(row);
  }

  async deregister(input: { runnerId: string; deregisteredAt: string }): Promise<Runner> {
    return await retrySqliteWriteTransaction(this.handle, () => {
      const row = this.handle.db
        .update(runners)
        .set({
          deregisteredAt: input.deregisteredAt,
          credentialRotationRequestedAt: null,
          disabled: true,
          updatedAt: input.deregisteredAt,
        })
        .where(eq(runners.id, input.runnerId))
        .returning()
        .get();
      if (!row) throw new Error(`Runner ${input.runnerId} does not exist.`);
      // 活跃租约立即到期，由 recoverExpired 统一回收并重新排队。
      this.handle.db
        .update(assignmentLeases)
        .set({ expiresAt: input.deregisteredAt })
        .where(
          and(
            eq(assignmentLeases.runnerId, input.runnerId),
            eq(assignmentLeases.status, "active"),
            gt(assignmentLeases.expiresAt, input.deregisteredAt),
          ),
        )
        .run();
      return mapStoredRunner(row);
    });
  }

  async purge(input: { runnerId: string; purgedAt: string }): Promise<Runner> {
    const row = await retrySqliteLockContention(() =>
      this.handle.db
        .update(runners)
        .set(runnerPurgeValues(input))
        .where(eq(runners.id, input.runnerId))
        .returning()
        .get(),
    );
    if (!row) throw new Error(`Runner ${input.runnerId} does not exist.`);
    return mapStoredRunner(row);
  }
}
