import { discoverableExecutionWorkSql, recoverableRoundTailSql } from "./round-dispatch-probe";
import { protectSqliteVersionForWrite } from "./project-structure-deletion";
import {
  attemptRerunEnvironmentQuery,
  executionCaseEnvironmentIpsQuery,
  mapAttemptRerunEnvironment,
  type AttemptRerunEnvironmentRow,
  type ExecutionCaseEnvironmentIpRow,
} from "./attempt-rerun-environment";
import { advanceSqliteSchedulingRound } from "./sqlite-round-dispatch";
import {
  batchConcurrencyLimitSql,
  overlappingRoundConcurrencySql,
} from "./round-concurrency-query";
import {
  createExecutionDispatchOrderKey,
  executionDispatchOrderExpression,
} from "./execution-dispatch-order";
import {
  batchEnvironmentAddresses,
  batchSnapshotEnvironmentAddresses,
  serializeBatchPolicy,
} from "./run-batch-environment-addresses";
import { publicExecutionHistoryJson, publicRequestKey } from "./public-suite-execution";
import { publicSuiteLinkUnavailable } from "@autoforge/application";
import {
  assertPublicSuiteEnvironmentAvailable,
  publicSuiteEnvironmentPageQuery,
  publicSuiteGrantQuery,
  type PublicSuiteEnvironmentRow,
} from "./public-suite-environment-guard";
import { auditEventRow } from "./audit-event-row";
import { HISTORY_SNAPSHOT_VERSION, historySnapshotWrite } from "./run-batch-history-snapshot";
import { runBatchCountersSchema } from "@autoforge/contracts";
import { runBatchActors } from "./run-batch-actors";
import { executionRecordKindCondition } from "./execution-record-kind";
import {
  concurrencyCountsQuery,
  runnerReservationsQuery,
  concurrencySnapshot,
  type ConcurrencyCountRow,
  type RunnerReservationRow,
} from "./concurrency-diagnostics-query";
import { schedulableBatchCapacitySql, schedulableBatchOrderSql } from "./schedulable-batch-query";
import { finalFailureRunCondition } from "./final-failure-selection";
import {
  sourceCaseLogAssignmentQuery,
  previousCaseLogRunnerQuery,
} from "./case-log-rerun-history-query";
import {
  runBatchCountsQuery,
  mapRunBatchCounts,
  type RunBatchCountRow,
  type RunBatchCounts,
  type FinalOutcomeCounts,
} from "./run-batch-counts";
import { EXECUTION_CASE_IDENTITY_SORT_SQL } from "./execution-case-sort-query";
import {
  runBatchExportPageQuery,
  mapRunBatchExportPage,
  runBatchHasDdtQuery,
} from "./run-batch-export-page";
import {
  executionExceptionQueries,
  mapExecutionExceptionRecords,
  type ExceptionRecordRow,
  type ExceptionCompletionRow,
  type ExceptionRunnerCountRow,
} from "./execution-exceptions-query";
import { summarizeRunBatchCounters } from "@autoforge/domain";
import type {
  CreateRunBatchRecord,
  AttemptLogSnapshot,
  CaseLogRerunLogTarget,
  SingleCaseExecutionEntry,
  ReserveAssignmentsOutcome,
  ReserveSchedulingAssignmentsInput,
  RunBatchListQuery,
  RunBatchMetadataQuery,
  RunBatchCasePageQuery,
  RunBatchDetailOverview,
  RunBatchDisplayIdentityLookupPort,
  RunBatchRepository,
  SchedulingSnapshot,
} from "@autoforge/application";
import { testNgResultDetailsSchema, type ExecutionSpec } from "@autoforge/contracts";
import {
  assessRunnerCompatibility,
  DEFAULT_CASE_EXECUTION_TIMEOUT_SECONDS,
  DEFAULT_PROJECT_ID,
  DomainError,
  assertCaseSuiteRevision,
  evaluateRunnerForScheduling,
  MINIMUM_JAVA_MAJOR_VERSION,
  normalizeStoredRetryConcurrencyRules,
  REQUIRED_EXECUTION_LABELS,
  RETRYABLE_RUNNER_FAILURE_RESULT_CODES,
  SUPPORTED_TESTNG_VERSION,
  transitionRunBatch,
  type ExecutionEnvironmentVariable,
  type ExecutionEnvironmentSecretBinding,
  type DdtScope,
  type ExecutionRun,
  type RunAttempt,
  type RunBatch,
  type RunBatchDetails,
  type RunBatchExecutionPolicy,
  type RunBatchRoundRecovery,
  type RunBatchRoundConcurrency,
  type RunBatchRoundSummary,
  type RunBatchRoundAggregate,
  summarizeRunBatchRoundAggregates,
  type RetryConcurrencyState,
  type RunBatchStatusEvent,
  type RunBatchStatus,
  type SchedulingEvent,
  type SchedulingEventType,
} from "@autoforge/domain";
import {
  and,
  count,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";

import {
  retrySqliteLockContention,
  retrySqliteWriteTransaction,
  runSqliteWriteTransaction,
  type SqliteDatabaseHandle,
} from "./database";
import {
  batchesOf,
  RELATIONAL_ID_QUERY_BATCH_SIZE,
  RELATIONAL_WRITE_BATCH_SIZE,
} from "./database-batches";
import {
  adapterEnvironmentAddress,
  adapterEnvironmentAddressFromExecutionSpec,
  assertRuntimeUploadsAvailable,
  executionResourceLimitsForInputs,
  parseProjectAdapterRuntime,
  projectAdapterRequiredCapabilities,
  runtimeUploadIds,
  supportsProjectAdapterRuntime,
  type ProjectAdapterRuntime,
  type RuntimeAssetSnapshot,
} from "./project-adapter-runtime";
import { mapStoredRunner } from "./runner-mapper";
import {
  assertRetryConcurrencyTransition,
  retryConcurrencyActivationDecision,
  retryConcurrencyStateFromRow,
} from "./retry-concurrency-state";
import {
  runnerFailureIdsByExecutionRun,
  runnerHistoryIdsByExecutionRun,
} from "./runner-failure-history";
import { decodeRunBatchCursor, encodeRunBatchCursor } from "./run-batch-list";
import {
  assignments,
  auditEvents,
  caseSources,
  caseDefinitions,
  caseVersions,
  executionRuns,
  runAttempts,
  runBatchRunners,
  runBatchRetryConcurrencyStates,
  runBatchRoundConcurrencies,
  runBatches,
  projectRuntimeAssets,
  caseSuites,
  runBatchStatusEvents,
  runners,
} from "./schema";

const activeAttemptStatuses = ["assigned", "running"] as const;
const activeBatchStatuses = ["queued", "dispatching", "scheduled", "running"] as const;
const SCHEDULING_RUN_WINDOW_SIZE = 4_096;
const batchColumns = getTableColumns(runBatches);
const batchMetadataColumns = Object.fromEntries(
  Object.entries(batchColumns).filter(([name]) => name !== "adapterRuntimeJson"),
) as Omit<typeof batchColumns, "adapterRuntimeJson">;
const batchEnvironmentAddressesJson = sql<string | null>`coalesce(
  json_extract(${runBatches.policyJson}, '$.environmentAddresses'),
  json_extract(${runBatches.adapterRuntimeJson}, '$.environmentAddresses')
)`;

type RoundRecoveryDetailRow = {
  rule_id: string;
  after_round: number;
  next_round: number;
  jenkins_job_url: string;
  wait_minutes: number;
  status: RunBatchRoundRecovery["status"];
  source_build_number: number | null;
  rebuild_number: number | null;
  rebuild_url: string | null;
  activated_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  build_result: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
};

type SqliteRoundAggregateRow = Omit<RunBatchRoundAggregate, "hasQueuedRuns"> & {
  hasQueuedRuns: number;
};

type SqliteRunnerFaultRow = {
  runnerId: string;
  resultCode: string;
  summary: string;
  count: number;
  attemptNumbers: string;
  caseNames: string | null;
  lastOccurredAt: string;
};

const SQLITE_BATCH_ROUND_CTES = `WITH batch_runs AS MATERIALIZED (
  SELECT id,execution_round,display_name,class_name,case_type,created_at,assigned_runner_id
  FROM execution_runs WHERE batch_id=?
), ranked_round_attempts AS (
  SELECT attempt.id,attempt.execution_run_id,attempt.execution_round,attempt.attempt_number,
    attempt.status,attempt.outcome,attempt.started_at,attempt.created_at,attempt.finished_at,
    ROW_NUMBER() OVER (
    PARTITION BY attempt.execution_run_id,attempt.execution_round
    ORDER BY attempt.attempt_number DESC
  ) AS round_rank
  FROM run_attempts attempt JOIN batch_runs run ON run.id=attempt.execution_run_id
), round_attempts AS MATERIALIZED (
  SELECT * FROM ranked_round_attempts WHERE round_rank=1
), round_numbers(round) AS (
  SELECT 1
  UNION SELECT current_round FROM run_batches WHERE id=?
  UNION SELECT execution_round FROM round_attempts
  UNION SELECT execution_round FROM batch_runs
), eligible_runs(execution_run_id,round) AS MATERIALIZED (
  SELECT id,1 FROM batch_runs
  UNION SELECT execution_run_id,execution_round FROM round_attempts
  UNION SELECT id,execution_round FROM batch_runs
)`;

export class SqliteRunBatchRepository
  implements RunBatchRepository, RunBatchDisplayIdentityLookupPort
{
  async hasDdtRuns(batchId: string) {
    return this.handle.db.all(runBatchHasDdtQuery(batchId)).length > 0;
  }

  async readExportPage(input: Parameters<RunBatchRepository["readExportPage"]>[0]) {
    const query = runBatchExportPageQuery(input, (field) => sql`ddt.data_json -> ${field}`);
    return mapRunBatchExportPage(this.handle.db.all(query), input.limit);
  }
  async readExceptionRecords(input: Parameters<RunBatchRepository["readExceptionRecords"]>[0]) {
    const queries = executionExceptionQueries(input);
    return mapExecutionExceptionRecords(
      this.handle.db.all<ExceptionRecordRow>(queries.records),
      input.includeCompletions === false
        ? []
        : this.handle.db.all<ExceptionCompletionRow>(queries.completions),
      queries.runnerCounts
        ? this.handle.db.all<ExceptionRunnerCountRow>(queries.runnerCounts)
        : undefined,
    );
  }

  constructor(
    private readonly handle: SqliteDatabaseHandle,
    private readonly caseExecutionTimeoutSeconds = DEFAULT_CASE_EXECUTION_TIMEOUT_SECONDS,
  ) {}

  async create(record: CreateRunBatchRecord): Promise<RunBatch> {
    const queueTimeoutMs = record.queueTimeoutMs ?? 86_400_000;
    const claimTimeoutMs = record.claimTimeoutMs ?? 300_000;
    const executionTimeoutMs = record.executionTimeoutMs ?? 3_600_000;
    const uploadTimeoutMs = record.uploadTimeoutMs ?? 600_000;
    const scheduledFor = record.scheduledFor ?? record.createdAt;
    const adapterRuntime = record.adapterRuntimeSnapshot
      ? runtimeSnapshotForRuns(record.adapterRuntimeSnapshot, record.runs)
      : projectAdapterRuntime(
          this.handle,
          record.projectId ?? DEFAULT_PROJECT_ID,
          record.adapter,
          record.runs,
          record.policy?.projectVersionId,
        );
    if (adapterRuntime && record.ddtDebug) adapterRuntime.ddtDebug = record.ddtDebug;
    return retrySqliteLockContention(() =>
      runSqliteWriteTransaction(this.handle, () => {
        protectSqliteVersionForWrite(
          this.handle,
          record.policy?.projectVersionId,
          record.policy?.testStageIds,
        );
        if (record.expectedSuiteRevision !== undefined) {
          const suite = this.handle.db
            .select({ revision: caseSuites.revision })
            .from(caseSuites)
            .where(eq(caseSuites.id, record.suiteId))
            .get();
          assertCaseSuiteRevision(suite?.revision, record.expectedSuiteRevision);
        }
        if (record.publicExecution) {
          const context = record.publicExecution;
          const key = publicRequestKey(record.suiteId, context.publisher.id, context.requestKey);
          const replay = this.handle.client
            .prepare("SELECT id FROM run_batches WHERE public_request_key=?")
            .get(key) as { id: string } | undefined;
          if (replay)
            throw new DomainError("PUBLIC_EXECUTION_REPLAY", "重复的执行请求。", {
              details: replay.id,
            });
          const link = this.handle.db.get<{ environment_revision: number }>(
            publicSuiteGrantQuery("sqlite", record.suiteId, context.publisher.id, context.alias),
          );
          if (!link) throw publicSuiteLinkUnavailable(context.alias);
          if (
            context.environmentRevision !== undefined &&
            context.environmentRevision !== link.environment_revision
          )
            throw new DomainError(
              "PUBLIC_SUITE_ENVIRONMENT_REVISION_CONFLICT",
              "环境 IP 已被其他人修改，请刷新后确认最新 IP 再执行。",
            );
          let afterId = "";
          for (;;) {
            const rows = this.handle.db.all<PublicSuiteEnvironmentRow>(
              publicSuiteEnvironmentPageQuery("sqlite", record.suiteId, afterId),
            );
            for (const row of rows)
              assertPublicSuiteEnvironmentAvailable(
                adapterRuntime?.environmentAddresses ?? [],
                row,
              );
            if (rows.length < 100) break;
            afterId = rows.at(-1)!.id;
          }
        }
        const uploadIds = runtimeUploadIds(adapterRuntime);
        if (uploadIds.length > 0) {
          const uploads = this.handle.db
            .select({ id: projectRuntimeAssets.id })
            .from(projectRuntimeAssets)
            .where(inArray(projectRuntimeAssets.id, uploadIds))
            .all();
          assertRuntimeUploadsAvailable(uploadIds.length, uploads.length);
        }
        // SQLite 单写者下，同一事务内取 MAX+1 即为全局唯一递增编号。
        const nextSequence = (
          this.handle.client
            .prepare("SELECT COALESCE(MAX(sequence_number), 0) + 1 AS next FROM run_batches")
            .get() as { next: number }
        ).next;
        const createdRow = this.handle.db
          .insert(runBatches)
          .values({
            id: record.id,
            sequenceNumber: nextSequence,
            projectId: record.projectId,
            environmentId: record.environmentId,
            environmentVersionId: record.environmentVersionId,
            suiteId: record.suiteId,
            suiteName: record.suiteName,
            suiteVersion: record.suiteVersion,
            batchKind: record.kind ?? "standard",
            parentBatchId: record.parentBatchId,
            sourceExecutionRunId: record.sourceExecutionRunId,
            publicExecutionJson: publicExecutionHistoryJson(record.publicExecution),
            publicRequestKey: record.publicExecution
              ? publicRequestKey(
                  record.suiteId,
                  record.publicExecution.publisher.id,
                  record.publicExecution.requestKey,
                )
              : null,
            requestedByUsername: record.requestedBy?.username,
            requestedBySource: record.requestedBy?.source,
            status: "queued",
            retryLimit: record.retryLimit,
            retryMode: record.retryMode ?? "immediate",
            priority: record.priority ?? 0,
            queueTimeoutMs,
            claimTimeoutMs,
            executionTimeoutMs,
            uploadTimeoutMs,
            environmentJson: JSON.stringify(record.environmentVariables),
            secretBindingsJson: JSON.stringify(record.secretBindings ?? []),
            policyJson: serializeBatchPolicy(
              record.policy,
              adapterRuntime?.environmentAddresses ?? [],
            ),
            adapterRuntimeJson: adapterRuntime ? JSON.stringify(adapterRuntime) : null,
            totalRuns: record.runs.length,
            scheduledFor,
            createdAt: record.createdAt,
            updatedAt: record.createdAt,
          })
          .returning()
          .get();
        if (!createdRow) throw new Error(`Run batch ${record.id} was not returned after creation.`);
        if (record.publicExecution)
          this.handle.client
            .prepare(
              "INSERT INTO public_batch_access(batch_id,created_by,created_at) VALUES (?,?,?) ON CONFLICT DO NOTHING",
            )
            .run(record.id, record.publicExecution.initiator.id, record.createdAt);
        this.handle.db
          .insert(runBatchRoundConcurrencies)
          .values({
            batchId: record.id,
            executionRound: 1,
            concurrency: record.policy?.concurrency ?? 4,
            source: "base",
            recordedAt: record.createdAt,
          })
          .run();
        this.handle.db
          .insert(runBatchStatusEvents)
          .values({
            id: record.eventId ?? record.id,
            batchId: record.id,
            fromStatus: null,
            toStatus: "queued",
            batchVersion: 1,
            reason: "batch.created",
            recordedAt: record.createdAt,
          })
          .run();
        if (record.runnerIds.length > 0) {
          this.handle.db
            .insert(runBatchRunners)
            .values(record.runnerIds.map((runnerId) => ({ batchId: record.id, runnerId })))
            .run();
        }
        for (const recovery of record.roundRecoveries ?? []) {
          this.handle.client
            .prepare(
              `INSERT INTO run_batch_round_recoveries
             (batch_id, rule_id, credential_rule_id, after_round, next_round, jenkins_job_url,
              api_key_ciphertext, wait_minutes, status, available_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?)`,
            )
            .run(
              record.id,
              recovery.ruleId,
              recovery.credentialRuleId ?? null,
              recovery.afterRound,
              recovery.afterRound + 1,
              recovery.jenkinsJobUrl,
              recovery.apiKeyCiphertext,
              recovery.waitMinutes,
              record.createdAt,
              record.createdAt,
              record.createdAt,
            );
        }
        for (const runs of batchesOf(record.runs, RELATIONAL_WRITE_BATCH_SIZE)) {
          this.handle.db
            .insert(executionRuns)
            .values(
              runs.map((run) => ({
                dispatchOrderKey: createExecutionDispatchOrderKey(),
                id: run.id,
                caseDefinitionId: run.caseDefinitionId,
                executionCaseDefinitionId: run.executionCaseDefinitionId ?? run.caseDefinitionId,
                caseVersion: run.caseVersion,
                displayName: run.displayName,
                className: run.className,
                caseType: run.caseType ?? "testng",
                classDataJson: null,
                classDataSizeBytes: null,
                classDataSha256: null,
                ddtSrNum: run.ddtSrNum ?? null,
                ddtCaseKind: run.ddtCaseKind ?? null,
                parametersJson: JSON.stringify(run.parameters ?? {}),
                batchId: record.id,
                status: "queued" as const,
                assignedRunnerId: null,
                attemptCount: 0,
                schedulingScore: null,
                queueDeadlineAt: addMilliseconds(scheduledFor, queueTimeoutMs),
                executionTimeoutMs,
                uploadTimeoutMs,
                createdAt: record.createdAt,
                assignedAt: null,
                updatedAt: record.createdAt,
              })),
            )
            .run();
        }
        if (record.publishedBy) {
          this.handle.db.run(sql`INSERT INTO public_batch_access(batch_id,created_by,created_at)
            VALUES (${record.id},${record.publishedBy},${record.createdAt})`);
        }
        if (record.dispatchJob) {
          this.handle.client
            .prepare(
              `INSERT INTO queue_jobs
             (message_id, run_id, attempt, schema_version, kind, payload_json, priority,
              deduplication_key, status, available_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?)`,
            )
            .run(
              record.dispatchJob.messageId,
              record.dispatchJob.runId,
              record.dispatchJob.attempt,
              record.dispatchJob.schemaVersion,
              record.dispatchJob.kind,
              JSON.stringify(record.dispatchJob.payload),
              record.dispatchJob.priority,
              record.dispatchJob.deduplicationKey,
              scheduledFor,
              record.dispatchJob.createdAt,
              record.dispatchJob.createdAt,
            );
        }
        if (record.creationAudit) {
          this.handle.db.insert(auditEvents).values(auditEventRow(record.creationAudit)).run();
          this.handle.client
            .prepare(
              "UPDATE read_model_snapshots SET requested_revision=requested_revision+1,failed=0,refresh_after=? WHERE project_id=?",
            )
            .run(record.createdAt, record.projectId ?? DEFAULT_PROJECT_ID);
        }
        // Build the acknowledgement before commit. No later read or scheduling write may
        // turn an accepted, durably queued execution into an apparent creation failure.
        return this.mapBatchRow(
          createdRow,
          [...record.runnerIds].sort(),
          new Map([["queued", record.runs.length]]),
          undefined,
        );
      }),
    );
  }

  async listDisplayIdentities(batchIds: readonly string[]) {
    const uniqueBatchIds = [...new Set(batchIds)];
    if (uniqueBatchIds.length === 0) return [];
    return batchesOf(uniqueBatchIds, RELATIONAL_ID_QUERY_BATCH_SIZE).flatMap((ids) =>
      this.handle.db
        .select({ id: runBatches.id, sequenceNumber: runBatches.sequenceNumber })
        .from(runBatches)
        .where(inArray(runBatches.id, ids))
        .all()
        .filter((batch) => batch.sequenceNumber > 0),
    );
  }

  async readHistorySnapshots(batches: Parameters<RunBatchRepository["readHistorySnapshots"]>[0]) {
    if (!batches.length) return [];
    return batchesOf(batches, 200).flatMap((page) =>
      this.handle.db
        .all<{ id: string; counters: string }>(
          sql`
      SELECT snapshot.batch_id AS id,snapshot.counters_json AS counters
      FROM run_batch_history_snapshots snapshot JOIN run_batches batch ON batch.id=snapshot.batch_id
      WHERE snapshot.snapshot_version=${HISTORY_SNAPSHOT_VERSION} AND snapshot.batch_version=batch.version
        AND batch.status IN ('succeeded','failed','cancelled')
        AND (${sql.join(
          page.map(
            (batch) =>
              sql`(batch.id=${batch.id} AND batch.project_id=${batch.projectId} AND batch.version=${batch.version})`,
          ),
          sql` OR `,
        )})
    `,
        )
        .map((row) => ({ id: row.id, ...runBatchCountersSchema.parse(JSON.parse(row.counters)) })),
    );
  }

  async saveHistorySnapshot(batch: RunBatch) {
    const query = historySnapshotWrite(batch);
    if (query) await retrySqliteLockContention(() => this.handle.db.run(query));
  }

  async list(
    limit: number,
    projectIds?: readonly string[],
    projectVersionId?: string,
  ): Promise<RunBatch[]> {
    if (projectIds?.length === 0) return [];
    const rows = this.handle.db
      .select()
      .from(runBatches)
      .where(
        and(
          sql`${runBatches.batchKind} <> 'case_log_rerun'`,
          ...(projectIds ? [inArray(runBatches.projectId, [...projectIds])] : []),
          ...(projectVersionId
            ? [
                sql`json_extract(${runBatches.policyJson}, '$.projectVersionId') = ${projectVersionId}`,
              ]
            : []),
        ),
      )
      .orderBy(desc(runBatches.createdAt))
      .limit(limit)
      .all();
    return this.mapBatches(rows);
  }

  private batchPageCondition(input: RunBatchListQuery) {
    if (input.projectIds?.length === 0) return sql`FALSE`;
    const cursor = decodeRunBatchCursor(input.cursor);
    const conditions = [
      sql`${runBatches.batchKind} <> 'case_log_rerun'`,
      executionRecordKindCondition(input.executionKind, runBatches.suiteId, runBatches.batchKind),
      ...(input.projectIds ? [inArray(runBatches.projectId, [...input.projectIds])] : []),
      ...(input.projectId ? [eq(runBatches.projectId, input.projectId)] : []),
      ...(input.projectVersionId
        ? [
            sql`json_extract(${runBatches.policyJson}, '$.projectVersionId') = ${input.projectVersionId}`,
          ]
        : []),
      ...(input.suiteId ? [eq(runBatches.suiteId, input.suiteId)] : []),
      ...(input.status ? [eq(runBatches.status, input.status)] : []),
      ...(input.createdAfter ? [gte(runBatches.scheduledFor, input.createdAfter)] : []),
      ...(input.createdBefore ? [lte(runBatches.scheduledFor, input.createdBefore)] : []),
      ...(cursor
        ? [
            or(
              lt(runBatches.createdAt, cursor.createdAt),
              and(eq(runBatches.createdAt, cursor.createdAt), lt(runBatches.id, cursor.id)),
            )!,
          ]
        : []),
      ...(input.caseDefinitionId
        ? [
            sql`EXISTS (SELECT 1 FROM execution_runs run WHERE run.batch_id = ${runBatches.id} AND run.case_definition_id = ${input.caseDefinitionId})`,
          ]
        : []),
      ...(input.runnerId
        ? [
            sql`EXISTS (SELECT 1 FROM execution_runs run WHERE run.batch_id = ${runBatches.id} AND run.assigned_runner_id = ${input.runnerId})`,
          ]
        : []),
    ];
    return and(...conditions);
  }

  private async readBatchPageRows(input: RunBatchListQuery) {
    const rows = this.handle.db
      .select()
      .from(runBatches)
      .where(this.batchPageCondition(input))
      .orderBy(desc(runBatches.createdAt), desc(runBatches.id))
      .limit(input.limit + 1)
      .all();
    return rows;
  }

  async listPage(input: RunBatchListQuery) {
    const rows = await this.readBatchPageRows(input);
    const hasMore = rows.length > input.limit;
    const pageRows = rows.slice(0, input.limit);
    const items = await this.mapBatches(pageRows);
    const last = pageRows.at(-1);
    return {
      items,
      ...(hasMore && last
        ? { nextCursor: encodeRunBatchCursor({ createdAt: last.createdAt, id: last.id }) }
        : {}),
    };
  }

  async listMetadataPage(input: RunBatchMetadataQuery) {
    const rows = await this.handle.db
      .select({
        ...batchMetadataColumns,
        ...(input.includeEnvironmentAddresses
          ? { environmentAddressesJson: batchEnvironmentAddressesJson }
          : {}),
      })
      .from(runBatches)
      .where(this.batchPageCondition(input))
      .orderBy(desc(runBatches.createdAt), desc(runBatches.id))
      .limit(input.limit + 1)
      .all();
    const pageRows = rows.slice(0, input.limit);
    const runnerRows = pageRows.length
      ? this.handle.db
          .select()
          .from(runBatchRunners)
          .where(
            inArray(
              runBatchRunners.batchId,
              pageRows.map((row) => row.id),
            ),
          )
          .orderBy(runBatchRunners.runnerId)
          .all()
      : [];
    const runnerIds = new Map<string, string[]>();
    for (const runner of runnerRows) {
      const selected = runnerIds.get(runner.batchId) ?? [];
      selected.push(runner.runnerId);
      runnerIds.set(runner.batchId, selected);
    }
    const items = pageRows.map((row) =>
      this.mapBatchMetadataRow(
        row,
        runnerIds.get(row.id) ?? [],
        input.includeEnvironmentAddresses
          ? batchEnvironmentAddresses(row.environmentAddressesJson)
          : undefined,
      ),
    );
    const last = pageRows.at(-1);
    return {
      items,
      ...(rows.length > input.limit && last
        ? { nextCursor: encodeRunBatchCursor({ createdAt: last.createdAt, id: last.id }) }
        : {}),
    };
  }

  async get(batchId: string, projectIds?: readonly string[]): Promise<RunBatchDetails | null> {
    if (projectIds?.length === 0) return null;
    const batchRow = this.handle.db
      .select()
      .from(runBatches)
      .where(
        projectIds
          ? and(eq(runBatches.id, batchId), inArray(runBatches.projectId, [...projectIds]))
          : eq(runBatches.id, batchId),
      )
      .get();
    if (!batchRow) return null;
    const runRows = this.handle.db
      .select()
      .from(executionRuns)
      .where(eq(executionRuns.batchId, batchId))
      .orderBy(executionRuns.createdAt, executionRuns.id)
      .all();
    // attempts 用 batch_id 关联子查询定位：大批次（5 万+ run）下 inArray 会超出
    // SQLite 绑定变量上限，子查询把参数数量固定为 1。
    const attemptRows =
      runRows.length === 0
        ? []
        : this.handle.db
            .select()
            .from(runAttempts)
            .where(
              sql`EXISTS (SELECT 1 FROM execution_runs run WHERE run.id = ${runAttempts.executionRunId} AND run.batch_id = ${batchId})`,
            )
            .orderBy(runAttempts.createdAt, runAttempts.id)
            .all();
    const statusHistory = this.handle.db
      .select()
      .from(runBatchStatusEvents)
      .where(eq(runBatchStatusEvents.batchId, batchId))
      .orderBy(runBatchStatusEvents.recordedAt, runBatchStatusEvents.id)
      .all()
      .map(toRunBatchStatusEvent);
    const roundRecoveries = this.handle.client
      .prepare(
        `SELECT rule_id, after_round, next_round, jenkins_job_url, wait_minutes, status,
                source_build_number, rebuild_number, rebuild_url, activated_at, started_at,
                finished_at, build_result, error_message, created_at, updated_at
         FROM run_batch_round_recoveries
         WHERE batch_id = ?
         ORDER BY after_round, rule_id`,
      )
      .all(batchId) as RoundRecoveryDetailRow[];
    const roundConcurrencies = this.handle.db
      .select()
      .from(runBatchRoundConcurrencies)
      .where(eq(runBatchRoundConcurrencies.batchId, batchId))
      .orderBy(runBatchRoundConcurrencies.executionRound)
      .all();
    return {
      ...(await this.mapBatch(batchRow)),
      runs: runRows.map(toExecutionRun),
      attempts: attemptRows.map(toRunAttempt),
      roundRecoveries: roundRecoveries.map(toRoundRecoveryDetail),
      roundConcurrencies: roundConcurrencies.map(toRoundConcurrency),
      statusHistory,
    };
  }

  async resolveAttemptRerunSource(attemptId: string) {
    const row = this.handle.client
      .prepare(
        `SELECT run.batch_id AS batchId, attempt.execution_run_id AS executionRunId,
                attempt.status AS attemptStatus
         FROM run_attempts attempt
         JOIN execution_runs run ON run.id = attempt.execution_run_id
         WHERE attempt.id = ?`,
      )
      .get(attemptId) as
      | {
          batchId: string;
          executionRunId: string;
          attemptStatus: RunAttempt["status"];
        }
      | undefined;
    return row ?? null;
  }

  async readAttemptRerunEnvironment(attemptId: string) {
    const row = this.handle.db.all<AttemptRerunEnvironmentRow>(
      attemptRerunEnvironmentQuery("sqlite", attemptId),
    )[0];
    return row ? mapAttemptRerunEnvironment(row) : null;
  }

  async readSingleCaseExecutionEntries(
    batchIds: readonly string[],
  ): Promise<SingleCaseExecutionEntry[]> {
    if (batchIds.length === 0) return [];
    if (batchIds.length > 200)
      throw new DomainError("VALIDATION_FAILED", "单用例读取每次最多 200 条。");

    const rows = this.handle.db
      .select({
        batchId: runBatches.id,
        runId: executionRuns.id,
        caseDefinitionId: executionRuns.caseDefinitionId,
        displayName: executionRuns.displayName,
        className: executionRuns.className,
        caseType: executionRuns.caseType,
        status: executionRuns.status,
        attemptId: runAttempts.id,
        attemptStatus: runAttempts.status,
        outcome: runAttempts.outcome,
        resultCode: runAttempts.resultCode,
        startedAt: runAttempts.startedAt,
        finishedAt: runAttempts.finishedAt,
      })
      .from(runBatches)
      .innerJoin(executionRuns, eq(executionRuns.batchId, runBatches.id))
      .leftJoin(
        runAttempts,
        sql`${runAttempts.id} = (SELECT candidate.id FROM run_attempts candidate WHERE candidate.execution_run_id = ${executionRuns.id} ORDER BY candidate.created_at DESC, candidate.id DESC LIMIT 1)`,
      )
      .where(
        and(
          inArray(runBatches.id, [...batchIds]),
          executionRecordKindCondition("single", runBatches.suiteId, runBatches.batchKind),
        ),
      )
      .all();
    return rows.map((row) => ({
      batchId: row.batchId,
      runId: row.runId,
      caseDefinitionId: row.caseDefinitionId,
      displayName: row.displayName,
      className: row.className,
      caseType: row.caseType,
      status: row.status,
      attempt:
        row.attemptId && row.attemptStatus
          ? {
              id: row.attemptId,
              status: row.attemptStatus,
              ...(row.outcome ? { outcome: row.outcome } : {}),
              ...(row.resultCode ? { resultCode: row.resultCode } : {}),
              ...(row.startedAt ? { startedAt: row.startedAt } : {}),
              ...(row.finishedAt ? { finishedAt: row.finishedAt } : {}),
            }
          : null,
    }));
  }

  async getCaseLogRerunLogTarget(batchId: string): Promise<CaseLogRerunLogTarget | null> {
    const row = this.handle.db
      .select({
        projectId: runBatches.projectId,
        batchStatus: runBatches.status,
        attemptId: runAttempts.id,
        attemptStatus: runAttempts.status,
      })
      .from(runBatches)
      .leftJoin(executionRuns, eq(executionRuns.batchId, runBatches.id))
      .leftJoin(runAttempts, eq(runAttempts.executionRunId, executionRuns.id))
      .where(and(eq(runBatches.id, batchId), eq(runBatches.batchKind, "case_log_rerun")))
      .orderBy(desc(runAttempts.createdAt), desc(runAttempts.id))
      .limit(1)
      .get();
    if (!row) return null;
    return {
      projectId: row.projectId,
      batchStatus: row.batchStatus,
      attempt:
        row.attemptId && row.attemptStatus
          ? { id: row.attemptId, status: row.attemptStatus }
          : null,
    };
  }

  async getRerunSnapshot(
    batchId: string,
    selection: { executionRunId?: string; finalFailuresOnly?: boolean },
  ) {
    const batch = await this.getMetadata(batchId);
    if (!batch) return null;
    const runtimeRow = this.handle.db
      .select({ adapterRuntimeJson: runBatches.adapterRuntimeJson })
      .from(runBatches)
      .where(eq(runBatches.id, batchId))
      .get();
    const runtime = parseProjectAdapterRuntime(runtimeRow?.adapterRuntimeJson ?? null);
    const sourceAdapterEnvironmentAddress =
      runtime && selection.executionRunId
        ? sourceCaseLogAdapterEnvironmentAddress(
            this.handle,
            batchId,
            selection.executionRunId,
            runtime,
          )
        : undefined;
    const runSelection = and(
      eq(executionRuns.batchId, batchId),
      ...(selection.executionRunId ? [eq(executionRuns.id, selection.executionRunId)] : []),
      ...(selection.finalFailuresOnly ? [finalFailureRunCondition(executionRuns)] : []),
    );
    const runRows = this.handle.db
      .select()
      .from(executionRuns)
      .where(runSelection)
      .orderBy(executionRuns.createdAt, executionRuns.id)
      .all();
    const recoveries = this.handle.client
      .prepare(
        `SELECT rule_id AS ruleId, credential_rule_id AS credentialRuleId, after_round AS afterRound,
                jenkins_job_url AS jenkinsJobUrl, api_key_ciphertext AS apiKeyCiphertext,
                wait_minutes AS waitMinutes
         FROM run_batch_round_recoveries
         WHERE batch_id = ? ORDER BY after_round, rule_id`,
      )
      .all(batchId) as Array<{
      ruleId: string;
      credentialRuleId?: string;
      afterRound: number;
      jenkinsJobUrl: string;
      apiKeyCiphertext: string;
      waitMinutes: number;
    }>;
    return {
      batch,
      ...(runtime
        ? {
            adapterRuntime: {
              ...(runtime.ddtDebug ? { ddtDebug: runtime.ddtDebug } : {}),
              suiteName: runtime.suiteName,
              testName: runtime.testName,
              environmentAddresses: [...runtime.environmentAddresses],
              ...(runtime.jdk ? { jdk: { ...runtime.jdk } } : {}),
              ...(runtime.jarBundle ? { jarBundle: { ...runtime.jarBundle } } : {}),
            },
          }
        : {}),
      ...(sourceAdapterEnvironmentAddress ? { sourceAdapterEnvironmentAddress } : {}),
      roundRecoveries: recoveries,
      runs: runRows.map((run) => ({
        id: run.id,
        caseDefinitionId: run.caseDefinitionId,
        executionCaseDefinitionId: run.executionCaseDefinitionId ?? run.caseDefinitionId,
        caseVersion: run.caseVersion,
        displayName: run.displayName,
        className: run.className,
        caseType: run.caseType,
        ...(run.ddtSrNum ? { ddtSrNum: run.ddtSrNum } : {}),
        ...(run.ddtCaseKind ? { ddtCaseKind: run.ddtCaseKind } : {}),
        parameters: stringRecord(run.parametersJson),
      })),
    };
  }

  async getAttemptLogSnapshot(
    batchId: string,
    executionRunId: string,
  ): Promise<AttemptLogSnapshot | null> {
    const row = this.handle.client
      .prepare(
        `SELECT batch.id AS batchId, batch.sequence_number AS batchSequenceNumber,
                run.id AS executionRunId, run.display_name AS displayName,
                run.case_definition_id AS caseDefinitionId,
                ddt.case_id AS ddtCaseId, ddt.project_id AS ddtProjectId,
                ddt.project_version_id AS ddtProjectVersionId, ddt.test_stage_id AS ddtTestStageId,
                run.class_name AS className, run.case_type AS caseType,
                json_extract(batch.adapter_runtime_json, '$.jarBundle.createdAt') AS dependencyUpdatedAt
         FROM execution_runs run JOIN run_batches batch ON batch.id = run.batch_id
         LEFT JOIN ddt_cases ddt ON run.case_type = 'ddt' AND ddt.id = run.case_definition_id
         WHERE run.id = ? AND batch.id = ?`,
      )
      .get(executionRunId, batchId) as AttemptLogSnapshot | undefined;
    return row ?? null;
  }

  async listCaseLogRerunBatches(
    parentBatchId: string,
    sourceExecutionRunId: string,
    limit: number,
  ): ReturnType<RunBatchRepository["listCaseLogRerunBatches"]> {
    const rows = this.handle.db
      .select({
        id: runBatches.id,
        requestedByUsername: runBatches.requestedByUsername,
        requestedBySource: runBatches.requestedBySource,
      })
      .from(runBatches)
      .where(
        and(
          eq(runBatches.batchKind, "case_log_rerun"),
          eq(runBatches.parentBatchId, parentBatchId),
          eq(runBatches.sourceExecutionRunId, sourceExecutionRunId),
        ),
      )
      .orderBy(runBatches.createdAt, runBatches.id)
      .limit(Math.min(Math.max(1, limit), 500))
      .all();
    if (rows.length === 0) return [];
    const history = this.handle.db
      .select({ ...this.attemptLogHistoryColumns(), batchId: executionRuns.batchId })
      .from(runAttempts)
      .innerJoin(executionRuns, eq(runAttempts.executionRunId, executionRuns.id))
      .where(
        inArray(
          executionRuns.batchId,
          rows.map((row) => row.id),
        ),
      )
      .orderBy(runAttempts.createdAt, runAttempts.id)
      .all();
    const attemptsByBatch = new Map<string, RunAttempt[]>();
    for (const row of history) {
      const attempts = attemptsByBatch.get(row.batchId) ?? [];
      attempts.push(toRunAttempt({ ...row, testNgResultJson: null }));
      attemptsByBatch.set(row.batchId, attempts);
    }
    return rows.map((row) => ({
      id: row.id,
      attempts: attemptsByBatch.get(row.id) ?? [],
      ...(row.requestedByUsername && row.requestedBySource
        ? { requestedBy: { username: row.requestedByUsername, source: row.requestedBySource } }
        : {}),
    }));
  }

  private attemptLogHistoryColumns() {
    const columns = getTableColumns(runAttempts);
    return Object.fromEntries(
      Object.entries(columns).filter(([column]) => column !== "testNgResultJson"),
    ) as Omit<typeof columns, "testNgResultJson">;
  }

  async listAttemptsForExecutionRun(executionRunId: string): Promise<RunAttempt[]> {
    // Public log history only needs attempt facts; detailed TestNG reports stay in their own views.
    const rows = this.handle.db
      .select(this.attemptLogHistoryColumns())
      .from(runAttempts)
      .where(eq(runAttempts.executionRunId, executionRunId))
      .orderBy(runAttempts.createdAt, runAttempts.id)
      .all();
    return rows.map((row) => toRunAttempt({ ...row, testNgResultJson: null }));
  }

  async getMetadata(batchId: string, projectIds?: readonly string[]) {
    if (projectIds?.length === 0) return null;
    const rows = this.handle.db
      .select({
        ...batchMetadataColumns,
        environmentAddressesJson: batchEnvironmentAddressesJson,
      })
      .from(runBatches)
      .where(
        and(
          eq(runBatches.id, batchId),
          ...(projectIds ? [inArray(runBatches.projectId, [...projectIds])] : []),
        ),
      )
      .limit(1)
      .all();
    const row = rows[0];
    if (!row) return null;
    const runners = this.handle.db
      .select({ id: runBatchRunners.runnerId })
      .from(runBatchRunners)
      .where(eq(runBatchRunners.batchId, batchId))
      .orderBy(runBatchRunners.runnerId)
      .all();
    return this.mapBatchMetadataRow(
      row,
      runners.map((runner) => runner.id),
      batchEnvironmentAddresses(row.environmentAddressesJson),
    );
  }

  async getSummary(batchId: string, projectIds?: readonly string[]): Promise<RunBatch | null> {
    if (projectIds?.length === 0) return null;
    const row = this.handle.db
      .select()
      .from(runBatches)
      .where(
        projectIds
          ? and(eq(runBatches.id, batchId), inArray(runBatches.projectId, [...projectIds]))
          : eq(runBatches.id, batchId),
      )
      .get();
    return row ? this.mapBatch(row) : null;
  }

  async getDetailOverview(
    batchId: string,
    projectIds?: readonly string[],
  ): Promise<RunBatchDetailOverview | null> {
    const batch = await this.getSummary(batchId, projectIds);
    if (!batch) return null;
    const roundRows = this.handle.client
      .prepare(
        `${SQLITE_BATCH_ROUND_CTES}
         SELECT rounds.round,
                EXISTS (SELECT 1 FROM execution_runs run WHERE run.batch_id=?
                  AND run.execution_round=rounds.round AND run.status='queued') AS hasQueuedRuns,
                COUNT(eligible.execution_run_id) AS totalRuns,
                COUNT(attempt.id) AS executed,
                SUM(CASE WHEN COALESCE(attempt.outcome, attempt.status)='succeeded' THEN 1 ELSE 0 END) AS passed,
                SUM(CASE WHEN COALESCE(attempt.outcome, attempt.status)='failed' THEN 1 ELSE 0 END) AS failed,
                SUM(CASE WHEN COALESCE(attempt.outcome, attempt.status)='timed_out' THEN 1 ELSE 0 END) AS timedOut,
                SUM(CASE WHEN COALESCE(attempt.outcome, attempt.status)='cancelled' THEN 1 ELSE 0 END) AS cancelled,
                SUM(CASE WHEN attempt.status IN ('assigned','running') THEN 1 ELSE 0 END) AS active,
                MIN(COALESCE(attempt.started_at,attempt.created_at)) AS startedAt,
                MAX(attempt.finished_at) AS finishedAt
         FROM round_numbers rounds
         LEFT JOIN eligible_runs eligible ON eligible.round=rounds.round
         LEFT JOIN round_attempts attempt
           ON attempt.execution_run_id=eligible.execution_run_id
          AND attempt.execution_round=rounds.round
         GROUP BY rounds.round ORDER BY rounds.round`,
      )
      .all(batchId, batchId, batchId) as SqliteRoundAggregateRow[];
    const firstPassRows = this.handle.client
      .prepare(
        `SELECT MIN(attempt.execution_round) AS firstRound, COUNT(*) AS count
         FROM (
           SELECT execution_run_id, MIN(execution_round) AS execution_round
           FROM run_attempts
           WHERE COALESCE(outcome,status)='succeeded'
             AND EXISTS (SELECT 1 FROM execution_runs run
                         WHERE run.id=run_attempts.execution_run_id AND run.batch_id=?)
           GROUP BY execution_run_id
         ) attempt GROUP BY attempt.execution_round ORDER BY attempt.execution_round`,
      )
      .all(batchId) as Array<{ firstRound: number; count: number }>;
    const roundSummaries = summarizeRunBatchRoundAggregates(
      batch,
      roundRows.map((row) => ({ ...row, hasQueuedRuns: Boolean(row.hasQueuedRuns) })),
      new Map(firstPassRows.map((row) => [row.firstRound, row.count])),
    );
    const roundRecoveries = this.handle.client
      .prepare(
        `SELECT rule_id, after_round, next_round, jenkins_job_url, wait_minutes, status,
                source_build_number, rebuild_number, rebuild_url, activated_at, started_at,
                finished_at, build_result, error_message, created_at, updated_at
         FROM run_batch_round_recoveries WHERE batch_id=? ORDER BY after_round,rule_id`,
      )
      .all(batchId) as RoundRecoveryDetailRow[];
    const roundConcurrencies = this.handle.db
      .select()
      .from(runBatchRoundConcurrencies)
      .where(eq(runBatchRoundConcurrencies.batchId, batchId))
      .orderBy(runBatchRoundConcurrencies.executionRound)
      .all()
      .map(toRoundConcurrency);
    const runnerRoundSummaries = this.handle.client
      .prepare(
        `SELECT attempt.execution_round AS round,attempt.runner_id AS runnerId,
                COUNT(*) AS executed,
                SUM(CASE WHEN COALESCE(attempt.outcome,attempt.status)='succeeded' THEN 1 ELSE 0 END) AS passed,
                SUM(CASE WHEN COALESCE(attempt.outcome,attempt.status)='failed' THEN 1 ELSE 0 END) AS failed,
                SUM(CASE WHEN COALESCE(attempt.outcome,attempt.status)='timed_out' THEN 1 ELSE 0 END) AS timedOut,
                MAX(COALESCE(attempt.finished_at,attempt.started_at,attempt.created_at)) AS lastActivity
         FROM run_attempts attempt JOIN execution_runs run ON run.id=attempt.execution_run_id
         WHERE run.batch_id=? GROUP BY attempt.execution_round,attempt.runner_id
         ORDER BY attempt.execution_round,attempt.runner_id`,
      )
      .all(batchId) as Array<{
      round: number;
      runnerId: string;
      executed: number;
      passed: number;
      failed: number;
      timedOut: number;
      lastActivity: string;
    }>;
    const runnerFaultIncidents = this.runnerFaultIncidents(batchId);
    const participatingRunnerIds = (
      this.handle.client
        .prepare(
          `SELECT DISTINCT attempt.runner_id AS runnerId
           FROM run_attempts attempt JOIN execution_runs run ON run.id=attempt.execution_run_id
           WHERE run.batch_id=? ORDER BY attempt.runner_id`,
        )
        .all(batchId) as Array<{ runnerId: string }>
    ).map(({ runnerId }) => runnerId);
    const finalSummary = summarizeRunBatchCounters(batch);
    return {
      batch,
      roundSummaries,
      allRoundsSummary: allRoundsSummary(roundSummaries),
      finalSummary,
      roundRecoveries: roundRecoveries.map(toRoundRecoveryDetail),
      roundConcurrencies,
      runnerRoundSummaries,
      runnerFaultIncidents,
      participatingRunnerIds,
      finishedAt: latestBatchActivity(batch.updatedAt, roundRows, roundRecoveries),
    };
  }

  async listCasePage(input: RunBatchCasePageQuery) {
    const batch = await this.getMetadata(input.batchId, input.projectIds);
    if (!batch) return null;
    const { sqlText, parameters } = sqliteCasePageQuery(input);
    const keys = this.handle.client.prepare(sqlText).all(...parameters) as Array<{
      runId: string;
      attemptId: string | null;
      round: number;
      total: number;
    }>;
    if (keys.length === 0) return { items: [], total: 0 };
    return {
      items: await this.readCasePageEntries(
        input.batchId,
        keys.map((key) => ({
          runId: key.runId,
          round: key.round,
          ...(key.attemptId ? { attemptId: key.attemptId } : {}),
        })),
        input,
      ),
      total: keys[0]?.total ?? 0,
    };
  }

  async readCasePageEntries(
    batchId: string,
    keys: readonly import("@autoforge/application").ExecutionCasePageKey[],
    { includeEnvironmentIp }: Pick<RunBatchCasePageQuery, "includeEnvironmentIp"> = {},
  ) {
    if (!keys.length) return [];
    if (keys.length > 500) throw new Error("Execution case page exceeds 500 rows.");
    const runIds = [...new Set(keys.map((row) => row.runId))];
    const attemptIds = keys.flatMap((row) => (row.attemptId ? [row.attemptId] : []));
    const runRows = this.handle.db
      .select({
        ...getTableColumns(executionRuns),
        ddtCaseKind: sql<NonNullable<
          ExecutionRun["ddtCaseKind"]
        > | null>`COALESCE(${executionRuns.ddtCaseKind},
            CASE WHEN ${executionRuns.caseType} = 'ddt' THEN
              (SELECT case_kind FROM ddt_cases WHERE id = ${executionRuns.caseDefinitionId})
            END)`,
      })
      .from(executionRuns)
      .where(and(eq(executionRuns.batchId, batchId), inArray(executionRuns.id, runIds)))
      .all();
    const attemptRows =
      attemptIds.length === 0
        ? []
        : this.handle.db
            .select()
            .from(runAttempts)
            .where(inArray(runAttempts.id, attemptIds))
            .all();
    const runsById = new Map(runRows.map((row) => [row.id, toExecutionRun(row)]));
    const attemptsById = new Map(attemptRows.map((row) => [row.id, toRunAttempt(row)]));
    const addresses =
      includeEnvironmentIp && attemptIds.length
        ? this.handle.db.all<ExecutionCaseEnvironmentIpRow>(
            executionCaseEnvironmentIpsQuery("sqlite", batchId, attemptIds),
          )
        : [];
    const addressesByAttempt = new Map(
      addresses.map(({ attemptId, environmentIp }) => [attemptId, environmentIp]),
    );
    return keys.flatMap((key) => {
      const run = runsById.get(key.runId);
      if (!run) return [];
      const attempt = key.attemptId ? attemptsById.get(key.attemptId) : undefined;
      const environmentIp =
        attempt?.executionRunId === run.id ? addressesByAttempt.get(attempt.id) : undefined;
      return [
        {
          run,
          ...(attempt?.executionRunId === run.id ? { attempt } : {}),
          round: key.round,
          ...(environmentIp ? { environmentIp } : {}),
        },
      ];
    });
  }

  private runnerFaultIncidents(batchId: string) {
    if (RETRYABLE_RUNNER_FAILURE_RESULT_CODES.length === 0) return [];
    const placeholders = RETRYABLE_RUNNER_FAILURE_RESULT_CODES.map(() => "?").join(",");
    const rows = this.handle.client
      .prepare(
        `WITH faults AS (
           SELECT attempt.runner_id AS runnerId,attempt.result_code AS resultCode,
                  COALESCE(NULLIF(TRIM(attempt.result_summary),''),'执行机未提供错误描述。') AS summary,
                  attempt.attempt_number AS attemptNumber,run.display_name AS caseName,
                  COALESCE(attempt.finished_at,attempt.started_at,attempt.created_at) AS occurredAt
           FROM run_attempts attempt JOIN execution_runs run ON run.id=attempt.execution_run_id
           WHERE run.batch_id=? AND attempt.result_code IN (${placeholders})
         ), grouped AS (
           SELECT runnerId,resultCode,summary,COUNT(*) AS count,
                  GROUP_CONCAT(DISTINCT attemptNumber) AS attemptNumbers,
                  MAX(occurredAt) AS lastOccurredAt
           FROM faults GROUP BY runnerId,resultCode,summary
           ORDER BY count DESC,lastOccurredAt DESC LIMIT 100
         ), name_candidates AS (
           SELECT runnerId,resultCode,summary,caseName,MAX(occurredAt) AS lastOccurredAt
           FROM faults GROUP BY runnerId,resultCode,summary,caseName
         ), ranked_names AS (
           SELECT *,ROW_NUMBER() OVER (
             PARTITION BY runnerId,resultCode,summary ORDER BY lastOccurredAt DESC,caseName
           ) AS nameRank FROM name_candidates
         ), names AS (
           SELECT runnerId,resultCode,summary,GROUP_CONCAT(caseName,CHAR(10)) AS caseNames
           FROM ranked_names WHERE nameRank<=20 GROUP BY runnerId,resultCode,summary
         )
         SELECT grouped.*,names.caseNames FROM grouped LEFT JOIN names
           ON names.runnerId=grouped.runnerId AND names.resultCode=grouped.resultCode
          AND names.summary=grouped.summary
         ORDER BY grouped.count DESC,grouped.lastOccurredAt DESC`,
      )
      .all(batchId, ...RETRYABLE_RUNNER_FAILURE_RESULT_CODES) as SqliteRunnerFaultRow[];
    return rows.map((row) => ({
      key: `${row.runnerId}\u0000${row.resultCode}\u0000${row.summary}`,
      runnerId: row.runnerId,
      resultCode: row.resultCode,
      summary: row.summary,
      count: row.count,
      caseNames: row.caseNames?.split("\n") ?? [],
      attemptNumbers: row.attemptNumbers.split(",").map(Number).filter(Number.isFinite),
      lastOccurredAt: row.lastOccurredAt,
    }));
  }

  async listReusableBatchIdsForRunner(
    runnerId: string,
    batchIds: readonly string[],
  ): Promise<string[]> {
    if (batchIds.length === 0) return [];
    return this.handle.db
      .select({ id: runBatches.id })
      .from(runBatches)
      .innerJoin(runBatchRunners, eq(runBatchRunners.batchId, runBatches.id))
      .where(
        and(
          eq(runBatchRunners.runnerId, runnerId),
          inArray(runBatches.id, [...batchIds]),
          inArray(runBatches.status, ["queued", "dispatching", "scheduled", "running"]),
          isNull(runBatches.cancelRequestedAt),
        ),
      )
      .all()
      .map((row) => row.id);
  }

  async listSchedulableBatchIds(
    limit: number,
    now = new Date().toISOString(),
    agingIntervalMinutes = 5,
  ): Promise<string[]> {
    return (
      this.handle.client
        .prepare(
          `SELECT id FROM run_batches
           WHERE status IN ('queued','dispatching','scheduled','running') AND cancel_requested_at IS NULL AND pause_requested_at IS NULL
             AND scheduled_for <= ?
             AND ${schedulableBatchCapacitySql("sqlite", "run_batches")}
             AND ${discoverableExecutionWorkSql("sqlite", "run_batches")}
           ORDER BY ${schedulableBatchOrderSql("sqlite", "run_batches")} LIMIT ?`,
        )
        .all(now, now, agingIntervalMinutes, limit) as Array<{ id: string }>
    ).map((row) => row.id);
  }

  async listSchedulableBatchIdsForRunner(
    runnerId: string,
    limit: number,
    now = new Date().toISOString(),
    agingIntervalMinutes = 5,
  ): Promise<string[]> {
    return (
      this.handle.client
        .prepare(
          `SELECT b.id FROM run_batches b JOIN run_batch_runners br ON br.batch_id=b.id
           WHERE br.runner_id=? AND b.status IN ('queued','dispatching','scheduled','running')
             AND b.cancel_requested_at IS NULL AND b.pause_requested_at IS NULL AND b.scheduled_for <= ?
             AND ${schedulableBatchCapacitySql("sqlite", "b")}
             AND ${discoverableExecutionWorkSql("sqlite", "b")}
           ORDER BY ${schedulableBatchOrderSql("sqlite", "b")} LIMIT ?`,
        )
        .all(runnerId, now, now, agingIntervalMinutes, limit) as Array<{ id: string }>
    ).map((row) => row.id);
  }

  async readConcurrencySnapshot(
    batchId: string,
    offlineBefore: string,
    projectIds?: readonly string[],
  ): Promise<import("@autoforge/application").ConcurrencySnapshot | null> {
    const metadata = await this.getMetadata(batchId, projectIds);
    if (!metadata) return null;
    const counts = this.handle.db.get(concurrencyCountsQuery("sqlite", batchId)) as
      ConcurrencyCountRow | undefined;
    if (!counts) return null;
    const selectedIds = metadata.selectedRunnerIds.slice(0, 64);
    const runnerColumns = getTableColumns(runners);
    const safeColumns = Object.fromEntries(
      Object.entries(runnerColumns).filter(
        ([name]) => name !== "credentialHash" && name !== "previousCredentialHash",
      ),
    ) as Omit<typeof runnerColumns, "credentialHash" | "previousCredentialHash">;
    const nodes = selectedIds.length
      ? this.handle.db
          .select(safeColumns)
          .from(runners)
          .where(inArray(runners.id, selectedIds))
          .orderBy(runners.id)
          .all()
          .map((row) => mapStoredRunner(row, offlineBefore))
      : [];
    const reservations = selectedIds.length
      ? (this.handle.db.all(
          runnerReservationsQuery(batchId, selectedIds),
        ) as RunnerReservationRow[])
      : [];
    return concurrencySnapshot(
      metadata,
      counts,
      nodes,
      reservations,
      projectActiveRuns(this.handle, metadata.projectId),
    );
  }

  async getSchedulingSnapshot(
    batchId: string,
    offlineBefore: string,
    maximumQueuedRuns = SCHEDULING_RUN_WINDOW_SIZE,
  ): Promise<SchedulingSnapshot | null> {
    const batch = await this.getSummary(batchId);
    if (!batch) return null;
    const queuedRows =
      batch.terminationRequestedAt || batch.pauseRequestedAt
        ? []
        : this.handle.db
            .select()
            .from(executionRuns)
            .where(
              and(
                eq(executionRuns.batchId, batchId),
                eq(executionRuns.status, "queued"),
                eq(executionRuns.heldRound, 0),
              ),
            )
            .orderBy(executionDispatchOrderExpression(executionRuns), executionRuns.id)
            .limit(Math.min(SCHEDULING_RUN_WINDOW_SIZE, Math.max(1, maximumQueuedRuns)))
            .all();
    const queuedRunIds = queuedRows.map((run) => run.id);
    const attemptRows = batchesOf(queuedRunIds, RELATIONAL_ID_QUERY_BATCH_SIZE).flatMap((ids) =>
      this.handle.db
        .select()
        .from(runAttempts)
        .where(inArray(runAttempts.executionRunId, ids))
        .all(),
    );
    const selectedRunnerIds = batch.selectedRunnerIds;
    const runnerRows =
      selectedRunnerIds.length === 0
        ? []
        : this.handle.db.select().from(runners).where(inArray(runners.id, selectedRunnerIds)).all();
    const reservations = activeReservations(this.handle, selectedRunnerIds);
    const runtimeRow = this.handle.db
      .select({
        adapterRuntimeJson: runBatches.adapterRuntimeJson,
        overlappingConcurrency: sql<
          number | null
        >`${sql.raw(overlappingRoundConcurrencySql("sqlite", "run_batches"))}`,
      })
      .from(runBatches)
      .where(eq(runBatches.id, batchId))
      .get();
    const adapterRuntime = parseProjectAdapterRuntime(runtimeRow?.adapterRuntimeJson ?? null);
    if (adapterRuntime && queuedRows.some((run) => run.caseType === "ddt")) {
      adapterRuntime.requiresDdtCaseId = true;
    }
    const retryConcurrencyStateRow = this.handle.db
      .select()
      .from(runBatchRetryConcurrencyStates)
      .where(eq(runBatchRetryConcurrencyStates.batchId, batchId))
      .get();
    const candidates = runnerRows
      .map((row) => ({
        runner: mapStoredRunner(row, offlineBefore),
        reservedSlots: reservations.get(row.id) ?? 0,
      }))
      .filter((candidate) =>
        supportsProjectAdapterRuntime(candidate.runner.capabilities, adapterRuntime),
      );
    const attempts = attemptRows.map(toRunAttempt);
    const previousFamilyRunnerId =
      batch.kind === "case_log_rerun" && batch.parentBatchId && batch.sourceExecutionRunId
        ? previousCaseLogRunnerId(this.handle, batch.parentBatchId, batch.sourceExecutionRunId)
        : undefined;
    const runnerHistoryByRun = previousFamilyRunnerId
      ? Object.fromEntries(queuedRunIds.map((runId) => [runId, [previousFamilyRunnerId]]))
      : runnerHistoryIdsByExecutionRun(attempts);
    return {
      batch,
      queuedRuns: queuedRows.map(toExecutionRun),
      candidates,
      runnerFailureIdsByRun: runnerFailureIdsByExecutionRun(attempts),
      runnerHistoryByRun,
      projectActiveRuns: projectActiveRuns(this.handle, batch.projectId),
      ...(runtimeRow?.overlappingConcurrency == null
        ? {}
        : { overlappingRoundConcurrency: runtimeRow.overlappingConcurrency }),
      ...(retryConcurrencyStateRow
        ? { retryConcurrencyState: retryConcurrencyStateFromRow(retryConcurrencyStateRow) }
        : {}),
      retryContext: retryContext(this.handle, batch),
    };
  }

  async activateRetryConcurrency(
    input: Parameters<RunBatchRepository["activateRetryConcurrency"]>[0],
  ): Promise<RetryConcurrencyState | null> {
    return retrySqliteWriteTransaction(this.handle, () => {
      const batch = this.handle.db
        .select({ currentRound: runBatches.currentRound, policyJson: runBatches.policyJson })
        .from(runBatches)
        .where(eq(runBatches.id, input.batchId))
        .get();
      if (!batch) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
      const storedRow = this.handle.db
        .select()
        .from(runBatchRetryConcurrencyStates)
        .where(eq(runBatchRetryConcurrencyStates.batchId, input.batchId))
        .get();
      const storedState = storedRow ? retryConcurrencyStateFromRow(storedRow) : undefined;
      const activation = retryConcurrencyActivationDecision(storedState, batch.currentRound, input);
      if (activation.outcome === "stale") return null;
      if (activation.outcome === "unchanged") return activation.state;
      assertRetryConcurrencyTransition(
        batchPolicy(batch.policyJson),
        input.executionRound,
        input.state,
      );
      this.handle.db
        .insert(runBatchRetryConcurrencyStates)
        .values({ batchId: input.batchId, ...input.state, updatedAt: input.updatedAt })
        .onConflictDoUpdate({
          target: runBatchRetryConcurrencyStates.batchId,
          set: { ...input.state, updatedAt: input.updatedAt },
        })
        .run();
      return input.state;
    });
  }

  async recordRoundConcurrency(
    input: Parameters<RunBatchRepository["recordRoundConcurrency"]>[0],
  ): Promise<"created" | "existing"> {
    const readExisting = () =>
      this.handle.db
        .select({
          batchId: runBatchRoundConcurrencies.batchId,
          concurrency: runBatchRoundConcurrencies.concurrency,
          source: runBatchRoundConcurrencies.source,
          ruleId: runBatchRoundConcurrencies.ruleId,
        })
        .from(runBatchRoundConcurrencies)
        .where(
          and(
            eq(runBatchRoundConcurrencies.batchId, input.batchId),
            eq(runBatchRoundConcurrencies.executionRound, input.round),
          ),
        )
        .get();
    const current = readExisting();
    // Every refill observes this value. An unchanged round must not compete with
    // completions and other batches for SQLite's writer, especially at full capacity.
    if (current && (!input.transitionEvent || sameRoundConcurrencyTransition(current, input)))
      return "existing";
    return retrySqliteWriteTransaction(this.handle, () => {
      // Recheck after acquiring the writer: another scheduler may have inserted
      // or transitioned the round between the read-only probe and this transaction.
      const existing = readExisting();
      if (existing) {
        if (input.transitionEvent && !sameRoundConcurrencyTransition(existing, input)) {
          this.handle.db
            .update(runBatchRoundConcurrencies)
            .set({
              concurrency: input.concurrency,
              source: "rule_transition",
              ruleId: input.ruleId,
              previousConcurrency: input.previousConcurrency,
              recordedAt: input.recordedAt,
            })
            .where(
              and(
                eq(runBatchRoundConcurrencies.batchId, input.batchId),
                eq(runBatchRoundConcurrencies.executionRound, input.round),
              ),
            )
            .run();
          this.handle.client
            .prepare(
              `INSERT INTO scheduling_events
                (id, batch_id, event_type, message, payload_json, recorded_at)
               VALUES (?, ?, 'retry_concurrency_changed', ?, ?, ?)
               ON CONFLICT(id) DO NOTHING`,
            )
            .run(
              input.transitionEvent.id,
              input.batchId,
              input.transitionEvent.message,
              JSON.stringify(input.transitionEvent.payload),
              input.recordedAt,
            );
        }
        return "existing";
      }
      this.handle.db
        .insert(runBatchRoundConcurrencies)
        .values({
          batchId: input.batchId,
          executionRound: input.round,
          concurrency: input.concurrency,
          source: input.source,
          ruleId: input.ruleId,
          previousConcurrency: input.previousConcurrency,
          recordedAt: input.recordedAt,
        })
        .run();
      if (input.transitionEvent) {
        this.handle.client
          .prepare(
            `INSERT INTO scheduling_events
              (id, batch_id, event_type, message, payload_json, recorded_at)
             VALUES (?, ?, 'retry_concurrency_changed', ?, ?, ?)`,
          )
          .run(
            input.transitionEvent.id,
            input.batchId,
            input.transitionEvent.message,
            JSON.stringify(input.transitionEvent.payload),
            input.recordedAt,
          );
      }
      return "created";
    });
  }

  async prepareSchedulingRound(batchId: string, now: string): Promise<void> {
    const pending = this.handle.client
      .prepare(
        `SELECT 1 FROM run_batches b WHERE id=?
      AND retry_mode='round' AND status IN ('queued','dispatching','scheduled','running') AND pause_requested_at IS NULL AND cancel_requested_at IS NULL
      AND ${recoverableRoundTailSql("sqlite", "b")}`,
      )
      .get(batchId);
    if (!pending) return;
    await retrySqliteWriteTransaction(this.handle, () =>
      advanceSqliteSchedulingRound(this.handle, batchId, now),
    );
  }

  async hasSchedulableRuns(batchId: string): Promise<boolean> {
    const row = this.handle.client
      .prepare(
        `SELECT EXISTS(
           SELECT 1 FROM execution_runs
           WHERE batch_id = ? AND status = 'queued' AND held_round = 0
           AND EXISTS (SELECT 1 FROM run_batches b WHERE b.id=execution_runs.batch_id AND b.pause_requested_at IS NULL AND b.cancel_requested_at IS NULL)
         ) AS value`,
      )
      .get(batchId) as { value: number } | undefined;
    return Boolean(row?.value);
  }

  async reserveAssignments(
    input: ReserveSchedulingAssignmentsInput,
  ): Promise<ReserveAssignmentsOutcome> {
    return retrySqliteWriteTransaction(this.handle, () => {
      const batchScope = this.handle.db
        .select({
          projectId: runBatches.projectId,
          currentRound: runBatches.currentRound,
          policyJson: runBatches.policyJson,
          adapterRuntimeJson: runBatches.adapterRuntimeJson,
          terminationRequestedAt: runBatches.cancelRequestedAt,
          pauseRequestedAt: runBatches.pauseRequestedAt,
          environmentJson: runBatches.environmentJson,
          secretBindingsJson: runBatches.secretBindingsJson,
          priority: runBatches.priority,
          claimTimeoutMs: runBatches.claimTimeoutMs,
          executionTimeoutMs: runBatches.executionTimeoutMs,
          uploadTimeoutMs: runBatches.uploadTimeoutMs,
        })
        .from(runBatches)
        .where(eq(runBatches.id, input.batchId))
        .get();
      if (!batchScope) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
      if (batchScope.terminationRequestedAt || batchScope.pauseRequestedAt)
        return { reserved: 0, acceptedAttemptIds: [] };
      if (
        input.expectedCurrentRound !== undefined &&
        input.expectedCurrentRound !== batchScope.currentRound
      )
        return { reserved: 0, acceptedAttemptIds: [] };
      let remainingProjectSlots = Math.max(
        0,
        (input.projectMaximumConcurrency ?? Number.MAX_SAFE_INTEGER) -
          projectActiveRuns(this.handle, batchScope.projectId),
      );
      const adapterRuntime = parseProjectAdapterRuntime(batchScope.adapterRuntimeJson);
      const policy = batchPolicy(batchScope.policyJson);
      const batchConcurrency = this.handle.db
        .select({
          concurrency: sql<number>`${sql.raw(batchConcurrencyLimitSql("sqlite", "run_batches"))}`,
        })
        .from(runBatches)
        .where(eq(runBatches.id, input.batchId))
        .get()!.concurrency;
      let remainingBatchSlots = Math.max(
        0,
        batchConcurrency - batchActiveRuns(this.handle, input.batchId),
      );
      const selectedRunnerIds = new Set(
        this.handle.db
          .select({ runnerId: runBatchRunners.runnerId })
          .from(runBatchRunners)
          .where(eq(runBatchRunners.batchId, input.batchId))
          .all()
          .map((row) => row.runnerId),
      );
      const decisionRunnerIds = [
        ...new Set(
          input.decisions
            .map((decision) => decision.runnerId)
            .filter((runnerId) => selectedRunnerIds.has(runnerId)),
        ),
      ];
      const runnerRows =
        decisionRunnerIds.length === 0
          ? []
          : this.handle.db
              .select()
              .from(runners)
              .where(inArray(runners.id, decisionRunnerIds))
              .all();
      const runnerById = new Map(runnerRows.map((runner) => [runner.id, runner]));
      const reservations = activeReservations(this.handle, decisionRunnerIds);
      const liveAvailableSlotsByRunner = new Map(
        (input.runnerLiveCapacities ?? []).map((capacity) => [
          capacity.runnerId,
          capacity.availableSlots,
        ]),
      );
      const decisionRunIds = input.decisions.map((decision) => decision.executionRunId);
      const executionInputRows = batchesOf(decisionRunIds, RELATIONAL_ID_QUERY_BATCH_SIZE).flatMap(
        (ids) =>
          this.handle.db
            .select({
              id: executionRuns.id,
              caseDefinitionId: executionRuns.caseDefinitionId,
              caseVersion: executionRuns.caseVersion,
              className: executionRuns.className,
              parametersJson: executionRuns.parametersJson,
              caseType: executionRuns.caseType,
              displayName: executionRuns.displayName,
              projectId: caseDefinitions.projectId,
              projectVersionId: caseDefinitions.projectVersionId,
              testStageId: caseDefinitions.testStageId,
              sourceId: caseSources.id,
              sourceSha256: caseSources.sha256,
              sourceSizeBytes: caseSources.sizeBytes,
            })
            .from(executionRuns)
            .innerJoin(
              caseVersions,
              and(
                sql`${caseVersions.caseDefinitionId} = COALESCE(${executionRuns.executionCaseDefinitionId}, ${executionRuns.caseDefinitionId})`,
                eq(caseVersions.version, executionRuns.caseVersion),
              ),
            )
            .innerJoin(caseSources, eq(caseSources.id, caseVersions.sourceId))
            .innerJoin(caseDefinitions, eq(caseDefinitions.id, caseVersions.caseDefinitionId))
            .where(and(eq(executionRuns.batchId, input.batchId), inArray(executionRuns.id, ids)))
            .all(),
      );
      const executionInputByRunId = new Map(executionInputRows.map((row) => [row.id, row]));
      // 决策过滤完全在内存中按序进行（槽位扣减与运行机资格），随后一条条件
      // UPDATE 批量推进全部被接受的 run，再分批插入 attempt 与 assignment。被并发
      // 调度轮抢先的 run 不产生 attempt；其槽位本轮视为已消耗（下一调度轮自愈），
      // 保证语句有界且不回滚。
      const acceptedDecisions: Array<
        ReserveSchedulingAssignmentsInput["decisions"][number] & { score: number }
      > = [];
      for (const decision of input.decisions) {
        if (remainingProjectSlots === 0 || remainingBatchSlots === 0) break;
        const runnerRow = runnerById.get(decision.runnerId);
        if (!runnerRow) continue;
        const runner = mapStoredRunner(runnerRow, input.offlineBefore);
        if (!assessRunnerCompatibility(runner).compatible) continue;
        if (!supportsProjectAdapterRuntime(runner.capabilities, adapterRuntime)) continue;
        const liveAvailableSlots = liveAvailableSlotsByRunner.get(decision.runnerId);
        const evaluation = evaluateRunnerForScheduling(
          {
            runner,
            reservedSlots: reservations.get(decision.runnerId) ?? 0,
            ...(liveAvailableSlots === undefined ? {} : { liveAvailableSlots }),
          },
          input.thresholds,
          input.metricsFreshAfter,
        );
        if (!evaluation.eligible || evaluation.score === undefined) continue;
        if (!executionInputByRunId.has(decision.executionRunId)) continue;
        acceptedDecisions.push({ ...decision, score: evaluation.score });
        reservations.set(decision.runnerId, (reservations.get(decision.runnerId) ?? 0) + 1);
        remainingProjectSlots -= 1;
        remainingBatchSlots -= 1;
      }
      let accepted = 0;
      const acceptedAttemptIds: string[] = [];
      for (const decisionChunk of batchesOf(acceptedDecisions, RELATIONAL_WRITE_BATCH_SIZE)) {
        const updatedRows = this.handle.client
          .prepare(
            `UPDATE execution_runs
             SET status = 'assigned',
                 cancel_requested_at = NULL,
                 assigned_runner_id = decision.column2,
                 attempt_count = attempt_count + 1,
                 scheduling_score = decision.column3,
                 dispatch_order_key = decision.column4,
                 assigned_at = ?,
                 updated_at = ?
             FROM (VALUES ${decisionChunk.map(() => "(?, ?, ?, ?)").join(", ")}) AS decision
             WHERE execution_runs.id = decision.column1
               AND execution_runs.batch_id = ?
               AND execution_runs.status = 'queued'
               AND execution_runs.held_round = 0
               AND (execution_runs.queue_deadline_at IS NULL
                    OR execution_runs.queue_deadline_at > ?
                    OR EXISTS (SELECT 1 FROM run_batches b WHERE b.id=execution_runs.batch_id
                      AND julianday(b.queue_resumed_at)+b.queue_timeout_ms/86400000.0 > julianday(?)))
             RETURNING id, attempt_count, execution_round`,
          )
          .all(
            input.scheduledAt,
            input.scheduledAt,
            ...decisionChunk.flatMap((decision) => [
              decision.executionRunId,
              decision.runnerId,
              decision.score,
              createExecutionDispatchOrderKey(),
            ]),
            input.batchId,
            input.scheduledAt,
            input.scheduledAt,
          ) as Array<{ id: string; attempt_count: number; execution_round: number }>;
        const scheduledRunById = new Map(updatedRows.map((row) => [row.id, row]));
        const reservedDecisions = decisionChunk.filter((decision) =>
          scheduledRunById.has(decision.executionRunId),
        );
        if (reservedDecisions.length === 0) continue;
        const environment = environmentVariables(batchScope.environmentJson);
        const secretBindingsList = secretBindings(batchScope.secretBindingsJson);
        const claimDeadlineAt = addMilliseconds(input.scheduledAt, batchScope.claimTimeoutMs);
        this.handle.db
          .insert(runAttempts)
          .values(
            reservedDecisions.map((decision) => ({
              id: decision.attemptId,
              executionRunId: decision.executionRunId,
              runnerId: decision.runnerId,
              attemptNumber: scheduledRunById.get(decision.executionRunId)!.attempt_count,
              executionRound: scheduledRunById.get(decision.executionRunId)!.execution_round,
              status: "assigned" as const,
              schedulingScore: decision.score,
              createdAt: input.scheduledAt,
            })),
          )
          .run();
        this.handle.db
          .insert(assignments)
          .values(
            reservedDecisions.map((decision) => {
              const executionInput = executionInputByRunId.get(decision.executionRunId)!;
              return {
                id: decision.assignmentId,
                attemptId: decision.attemptId,
                executionRunId: decision.executionRunId,
                batchId: input.batchId,
                runnerId: decision.runnerId,
                status: "pending" as const,
                priority: batchScope.priority,
                executionSpecJson: JSON.stringify(
                  executionSpec({
                    attemptId: decision.attemptId,
                    executionRunId: decision.executionRunId,
                    attemptNumber: scheduledRunById.get(decision.executionRunId)!.attempt_count,
                    batchId: input.batchId,
                    className: executionInput.className,
                    parameters: stringRecord(executionInput.parametersJson),
                    source: {
                      id: executionInput.sourceId,
                      sha256: executionInput.sourceSha256,
                      sizeBytes: executionInput.sourceSizeBytes,
                    },
                    ...(executionInput.caseType === "ddt" &&
                    executionInput.projectVersionId &&
                    executionInput.testStageId
                      ? {
                          ddtScope: {
                            projectId: executionInput.projectId,
                            projectVersionId: executionInput.projectVersionId,
                            testStageId: executionInput.testStageId,
                          },
                        }
                      : {}),
                    ...(executionInput.caseType === "ddt"
                      ? { caseId: executionInput.displayName }
                      : {}),
                    ...(adapterRuntime ? { adapterRuntime } : {}),
                    environment,
                    secretBindings: secretBindingsList,
                    executionTimeoutMs: batchScope.executionTimeoutMs,
                    ...(input.logSilenceTimeoutMs
                      ? { logSilenceTimeoutMs: input.logSilenceTimeoutMs }
                      : {}),
                    uploadTimeoutMs: batchScope.uploadTimeoutMs,
                    caseTimeoutSeconds: this.caseExecutionTimeoutSeconds,
                    ...(policy ? { policy } : {}),
                  }),
                ),
                availableAt: input.scheduledAt,
                claimDeadlineAt,
                createdAt: input.scheduledAt,
                updatedAt: input.scheduledAt,
              };
            }),
          )
          .run();
        accepted += reservedDecisions.length;
        acceptedAttemptIds.push(...reservedDecisions.map((decision) => decision.attemptId));
      }
      updateBatchSchedulingStatus(
        this.handle,
        input.batchId,
        input.scheduledAt,
        input.eventId ?? input.decisions[0]?.assignmentId ?? input.batchId,
      );
      return { reserved: accepted, acceptedAttemptIds };
    });
  }

  async appendSchedulingEvents(
    events: Parameters<RunBatchRepository["appendSchedulingEvents"]>[0],
  ): Promise<void> {
    if (events.length === 0) return;
    // 批量插入放入同一事务，保证一轮调度产生的事件要么整体可见，要么整体回滚。
    await retrySqliteWriteTransaction(this.handle, () => {
      for (const event of events) {
        this.handle.client
          .prepare(
            `INSERT INTO scheduling_events
             (id, batch_id, runner_id, execution_run_id, attempt_id, event_type,
              message, payload_json, recorded_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            event.id,
            event.batchId,
            event.runnerId ?? null,
            event.executionRunId ?? null,
            event.attemptId ?? null,
            event.eventType,
            event.message,
            event.payload ? JSON.stringify(event.payload) : null,
            event.recordedAt,
          );
      }
    });
  }

  async listSchedulingEvents(
    input: Parameters<RunBatchRepository["listSchedulingEvents"]>[0],
  ): ReturnType<RunBatchRepository["listSchedulingEvents"]> {
    const limit = Math.min(Math.max(1, Math.trunc(input.limit)), 500);
    if (input.afterId !== undefined && (input.beforeId !== undefined || input.latest === true)) {
      throw new TypeError("Scheduling event cursors cannot mix forward and backward reads.");
    }
    const backwards = input.beforeId !== undefined || input.latest === true;
    const parameters: Array<string | number> = [input.batchId];
    let filters = "";
    if (input.runnerId !== undefined) {
      parameters.push(input.runnerId);
      filters += " AND runner_id = ?";
    }
    if (input.query?.trim()) {
      parameters.push(`%${escapeSqliteLike(input.query.trim().toLowerCase())}%`);
      filters += " AND LOWER(message) LIKE ? ESCAPE '\\'";
    }
    if (input.afterId !== undefined) {
      // 游标用 (recorded_at, id) 元组比较定位，id 为唯一键保证边界不重复、不遗漏。
      parameters.push(input.afterId);
      filters += ` AND (recorded_at, id) > (
        SELECT recorded_at, id FROM scheduling_events WHERE id = ?)`;
    }
    if (input.beforeId !== undefined) {
      parameters.push(input.beforeId);
      filters += ` AND (recorded_at, id) < (
        SELECT recorded_at, id FROM scheduling_events WHERE id = ?)`;
    }
    parameters.push(limit);
    const rows = this.handle.client
      .prepare(
        `SELECT id, batch_id, runner_id, execution_run_id, attempt_id, event_type,
                message, payload_json, recorded_at
         FROM scheduling_events
         WHERE batch_id = ?${filters}
         ORDER BY recorded_at ${backwards ? "DESC" : "ASC"}, id ${backwards ? "DESC" : "ASC"}
         LIMIT ?`,
      )
      .all(...parameters) as Array<{
      id: string;
      batch_id: string;
      runner_id: string | null;
      execution_run_id: string | null;
      attempt_id: string | null;
      event_type: SchedulingEventType;
      message: string;
      payload_json: string | null;
      recorded_at: string;
    }>;
    const items = rows.map(schedulingEventFromRow);
    if (backwards) items.reverse();
    const cursor = backwards ? items.at(0) : items.at(-1);
    return {
      items,
      ...(items.length === limit && cursor
        ? backwards
          ? { nextBeforeId: cursor.id }
          : { nextAfterId: cursor.id }
        : {}),
    };
  }

  private async mapBatch(row: typeof runBatches.$inferSelect): Promise<RunBatch> {
    const [batch] = await this.mapBatches([row]);
    if (!batch) throw new Error(`Cannot map run batch ${row.id}.`);
    return batch;
  }

  /** 列表页一次读取整页关联计数，避免每个批次追加三次查询。 */
  private async mapBatches(rows: Array<typeof runBatches.$inferSelect>): Promise<RunBatch[]> {
    if (rows.length === 0) return [];
    const batchIds = rows.map((row) => row.id);
    const selectedRunnerRows = batchesOf(batchIds, RELATIONAL_ID_QUERY_BATCH_SIZE).flatMap((ids) =>
      this.handle.db
        .select({ batchId: runBatchRunners.batchId, runnerId: runBatchRunners.runnerId })
        .from(runBatchRunners)
        .where(inArray(runBatchRunners.batchId, ids))
        .orderBy(runBatchRunners.batchId, runBatchRunners.runnerId)
        .all(),
    );
    const { statusRows, outcomeRows } = this.batchRunCounts(batchIds);
    const runnerIdsByBatch = new Map<string, string[]>();
    for (const runner of selectedRunnerRows) {
      const ids = runnerIdsByBatch.get(runner.batchId) ?? [];
      ids.push(runner.runnerId);
      runnerIdsByBatch.set(runner.batchId, ids);
    }
    const statusByBatch = new Map<string, Map<string, number>>();
    for (const entry of statusRows) {
      const counts = statusByBatch.get(entry.batchId) ?? new Map<string, number>();
      counts.set(entry.status, entry.value);
      statusByBatch.set(entry.batchId, counts);
    }
    const outcomesByBatch = new Map(outcomeRows.map((entry) => [entry.batchId, entry]));
    return rows.map((row) =>
      this.mapBatchRow(
        row,
        runnerIdsByBatch.get(row.id) ?? [],
        statusByBatch.get(row.id) ?? new Map(),
        outcomesByBatch.get(row.id),
      ),
    );
  }

  private mapBatchRow(
    row: typeof runBatches.$inferSelect,
    selectedRunnerIds: string[],
    byStatus: Map<string, number>,
    outcomeCounts: FinalOutcomeCounts | undefined,
  ): RunBatch {
    return {
      ...this.mapBatchMetadataRow(row, selectedRunnerIds),
      environmentAddresses: batchSnapshotEnvironmentAddresses(
        row.policyJson,
        row.adapterRuntimeJson,
      ),
      queuedRuns: byStatus.get("queued") ?? 0,
      assignedRuns: (byStatus.get("assigned") ?? 0) + (byStatus.get("running") ?? 0),
      runningRuns: byStatus.get("running") ?? 0,
      succeededRuns: Number(outcomeCounts?.succeeded ?? byStatus.get("succeeded") ?? 0),
      failedRuns: Number(outcomeCounts?.failed ?? 0),
      testFailureRuns: outcomeCounts?.testFailures ?? 0,
      timedOutRuns: Number(outcomeCounts?.timedOut ?? 0),
      cancelledRuns: Number(outcomeCounts?.cancelled ?? byStatus.get("cancelled") ?? 0),
    };
  }

  private mapBatchMetadataRow(
    row: Omit<typeof runBatches.$inferSelect, "adapterRuntimeJson">,
    selectedRunnerIds: string[],
    environmentAddresses?: string[],
  ): import("@autoforge/application").RunBatchMetadata {
    const policy = batchPolicy(row.policyJson);
    return {
      ...(environmentAddresses ? { environmentAddresses } : {}),
      id: row.id,
      sequenceNumber: row.sequenceNumber,
      projectId: row.projectId,
      ...(row.environmentId ? { environmentId: row.environmentId } : {}),
      ...(row.environmentVersionId ? { environmentVersionId: row.environmentVersionId } : {}),
      suiteId: row.suiteId,
      suiteName: row.suiteName,
      suiteVersion: row.suiteVersion,
      kind: row.batchKind,
      ...runBatchActors(row),
      ...(row.parentBatchId ? { parentBatchId: row.parentBatchId } : {}),
      ...(row.sourceExecutionRunId ? { sourceExecutionRunId: row.sourceExecutionRunId } : {}),
      ...(row.requestedByUsername && row.requestedBySource
        ? {
            requestedBy: {
              username: row.requestedByUsername,
              source: row.requestedBySource,
            },
          }
        : {}),
      status: row.status,
      priority: row.priority,
      retryLimit: row.retryLimit,
      retryMode: row.retryMode,
      currentRound: row.currentRound,
      queueTimeoutMs: row.queueTimeoutMs,
      claimTimeoutMs: row.claimTimeoutMs,
      executionTimeoutMs: row.executionTimeoutMs,
      uploadTimeoutMs: row.uploadTimeoutMs,
      environmentVariables: environmentVariables(row.environmentJson),
      secretBindings: secretBindings(row.secretBindingsJson),
      selectedRunnerIds,
      ...(policy ? { policy } : {}),
      totalRuns: row.totalRuns,
      ...(row.cancelRequestedAt ? { terminationRequestedAt: row.cancelRequestedAt } : {}),
      ...(row.pauseRequestedAt ? { pauseRequestedAt: row.pauseRequestedAt } : {}),
      version: row.version,
      scheduledFor: row.scheduledFor,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private batchRunCounts(batchIds: readonly string[]): RunBatchCounts {
    const rows = batchesOf(batchIds, RELATIONAL_ID_QUERY_BATCH_SIZE).flatMap((ids) =>
      this.handle.db.all<RunBatchCountRow>(runBatchCountsQuery(ids)),
    );
    return mapRunBatchCounts(rows);
  }
}

function allRoundsSummary(summaries: readonly RunBatchRoundSummary[]) {
  const values = summaries.reduce(
    (total, row) => ({
      totalRuns: total.totalRuns + row.totalRuns,
      passed: total.passed + row.passed,
      failed: total.failed + row.failed,
      timedOut: total.timedOut + row.timedOut,
      cancelled: total.cancelled + row.cancelled,
      notExecuted: total.notExecuted + row.notExecuted,
    }),
    { totalRuns: 0, passed: 0, failed: 0, timedOut: 0, cancelled: 0, notExecuted: 0 },
  );
  return {
    ...values,
    passRate: values.totalRuns === 0 ? 0 : Math.round((values.passed / values.totalRuns) * 100),
  };
}

function latestBatchActivity(
  updatedAt: string,
  rounds: readonly SqliteRoundAggregateRow[],
  recoveries: readonly RoundRecoveryDetailRow[],
): string {
  let latest = updatedAt;
  for (const candidate of [
    ...rounds.map((row) => row.finishedAt),
    ...recoveries.map((recovery) => recovery.updated_at),
  ]) {
    if (candidate && Date.parse(candidate) > Date.parse(latest)) latest = candidate;
  }
  return latest;
}

function sqliteCasePageQuery(input: RunBatchCasePageQuery): {
  sqlText: string;
  parameters: Array<string | number>;
} {
  const parameters: Array<string | number> = [input.batchId, input.batchId];
  let scopeCte: string;
  if (input.scope === "attempts") {
    scopeCte = `, scope_rows AS (
      SELECT attempt.execution_run_id,attempt.execution_round AS round,attempt.id AS attempt_id
      FROM run_attempts attempt JOIN batch_runs run ON run.id=attempt.execution_run_id
    )`;
  } else if (input.scope === "summary") {
    scopeCte = `, ranked_attempts AS (
      SELECT attempt.id,attempt.execution_run_id,attempt.attempt_number,attempt.execution_round,
             ROW_NUMBER() OVER (
               PARTITION BY attempt.execution_run_id
               ORDER BY CASE WHEN COALESCE(attempt.outcome,attempt.status)='succeeded' THEN 0 ELSE 1 END,
                        attempt.attempt_number DESC
             ) AS rank
      FROM run_attempts attempt JOIN batch_runs run ON run.id=attempt.execution_run_id
    ), scope_rows AS (
      SELECT run.id AS execution_run_id,COALESCE(attempt.execution_round,1) AS round,
             attempt.id AS attempt_id
      FROM batch_runs run LEFT JOIN ranked_attempts attempt
        ON attempt.execution_run_id=run.id AND attempt.rank=1
    )`;
  } else {
    scopeCte = `, scope_rows AS (
      SELECT eligible.execution_run_id,eligible.round,attempt.id AS attempt_id
      FROM eligible_runs eligible LEFT JOIN round_attempts attempt
        ON attempt.execution_run_id=eligible.execution_run_id
       AND attempt.execution_round=eligible.round
      ${input.scope === "all" ? "" : "WHERE eligible.round=?"}
    )`;
    if (input.scope !== "all") parameters.push(input.scope);
  }
  const where: string[] = [];
  if (input.runnerId) {
    where.push("attempt.runner_id=?");
    parameters.push(input.runnerId);
  }
  if (input.executionRound) {
    where.push("scope.round=?");
    parameters.push(input.executionRound);
  }
  if (input.status === "pending") where.push("scope.attempt_id IS NULL");
  else if (input.status) {
    where.push(
      input.scope === "attempts"
        ? "COALESCE(attempt.outcome,attempt.status)=?"
        : "attempt.status=?",
    );
    parameters.push(input.status);
  }
  if (input.query?.trim()) {
    where.push("LOWER(run.display_name || ' ' || run.class_name) LIKE ? ESCAPE '\\'");
    parameters.push(`%${escapeSqliteLike(input.query.trim().toLowerCase())}%`);
  }
  const direction = input.direction === "desc" ? "DESC" : "ASC";
  const sortExpression = {
    none: "run.created_at ASC,run.id ASC,scope.round ASC",
    name: `${EXECUTION_CASE_IDENTITY_SORT_SQL} COLLATE NOCASE ${direction},run.id ${direction},scope.round ${direction}`,
    status: `CASE COALESCE(attempt.status,'pending')
      WHEN 'succeeded' THEN 0 WHEN 'failed' THEN 1 WHEN 'timed_out' THEN 2
      WHEN 'cancelled' THEN 3 WHEN 'running' THEN 4 WHEN 'assigned' THEN 5 ELSE 6 END ${direction},
      CASE WHEN attempt.status='failed'
        THEN COALESCE(NULLIF(TRIM(attempt.result_summary),''),attempt.result_code,'')
        ELSE '' END COLLATE NOCASE ${direction},
      run.display_name COLLATE NOCASE ${direction},run.id ${direction},scope.round ${direction}`,
    runner: `COALESCE(attempt.runner_id,run.assigned_runner_id,'') ${direction},run.display_name COLLATE NOCASE ${direction}`,
    duration: `CASE WHEN attempt.duration_ms IS NULL THEN 1 ELSE 0 END ASC,attempt.duration_ms ${direction},run.display_name COLLATE NOCASE ${direction}`,
  }[input.sort];
  parameters.push(input.limit, input.offset);
  return {
    sqlText: `${SQLITE_BATCH_ROUND_CTES}${scopeCte}
      SELECT scope.execution_run_id AS runId,scope.attempt_id AS attemptId,scope.round,
             COUNT(*) OVER () AS total
      FROM scope_rows scope JOIN batch_runs run ON run.id=scope.execution_run_id
      LEFT JOIN run_attempts attempt ON attempt.id=scope.attempt_id
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY ${sortExpression},attempt.attempt_number ASC LIMIT ? OFFSET ?`,
    parameters,
  };
}

function escapeSqliteLike(value: string): string {
  return value.replace(/[\\%_]/gu, (character) => `\\${character}`);
}

function toRoundRecoveryDetail(row: RoundRecoveryDetailRow): RunBatchRoundRecovery {
  return {
    ruleId: row.rule_id,
    afterRound: row.after_round,
    nextRound: row.next_round,
    jenkinsJobUrl: row.jenkins_job_url,
    waitMinutes: row.wait_minutes,
    status: row.status,
    ...(row.source_build_number === null ? {} : { sourceBuildNumber: row.source_build_number }),
    ...(row.rebuild_number === null ? {} : { rebuildNumber: row.rebuild_number }),
    ...(row.rebuild_url === null ? {} : { rebuildUrl: row.rebuild_url }),
    ...(row.activated_at === null ? {} : { activatedAt: row.activated_at }),
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
    ...(row.build_result === null ? {} : { buildResult: row.build_result }),
    ...(row.error_message === null ? {} : { errorMessage: row.error_message }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRoundConcurrency(
  row: typeof runBatchRoundConcurrencies.$inferSelect,
): RunBatchRoundConcurrency {
  return {
    round: row.executionRound,
    concurrency: row.concurrency,
    source: row.source,
    ...(row.ruleId ? { ruleId: row.ruleId } : {}),
    ...(row.previousConcurrency === null ? {} : { previousConcurrency: row.previousConcurrency }),
    recordedAt: row.recordedAt,
  };
}

function sameRoundConcurrencyTransition(
  current: { concurrency: number; source: string; ruleId: string | null },
  input: { concurrency: number; ruleId?: string },
): boolean {
  return (
    current.source === "rule_transition" &&
    current.ruleId === (input.ruleId ?? null) &&
    current.concurrency === input.concurrency
  );
}

// policy_json 为 NULL（历史数据）时返回 undefined，保留旧行为。
function batchPolicy(json: string | null): RunBatchExecutionPolicy | undefined {
  if (!json) return undefined;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const concurrency = record.concurrency;
    return {
      ...(typeof record.aiAnalysisAfterCompletion === "boolean"
        ? { aiAnalysisAfterCompletion: record.aiAnalysisAfterCompletion }
        : {}),
      ...(typeof record.aiAnalysisExecutionId === "string"
        ? { aiAnalysisExecutionId: record.aiAnalysisExecutionId }
        : {}),
      unlimitedRetries: record.unlimitedRetries === true,
      retryStopRules: Array.isArray(record.retryStopRules)
        ? (record.retryStopRules as NonNullable<RunBatchExecutionPolicy["retryStopRules"]>)
        : [],
      ...(record.retryCompletion
        ? {
            retryCompletion: record.retryCompletion as NonNullable<
              RunBatchExecutionPolicy["retryCompletion"]
            >,
          }
        : {}),
      executor: record.executor === "testng-container" ? "testng-container" : "testng",
      concurrency:
        typeof concurrency === "number" && Number.isInteger(concurrency) && concurrency >= 1
          ? concurrency
          : 4,
      ...(typeof record.projectVersionId === "string" && record.projectVersionId
        ? { projectVersionId: record.projectVersionId }
        : {}),
      ...(Array.isArray(record.testStageIds)
        ? { testStageIds: record.testStageIds.filter((id): id is string => typeof id === "string") }
        : {}),
      runnerLabels: Array.isArray(record.runnerLabels)
        ? record.runnerLabels.filter((label): label is string => typeof label === "string")
        : [],
      artifactPatterns: [],
      retryConcurrencyRules: retryConcurrencyRules(record.retryConcurrencyRules),
    };
  } catch {
    return undefined;
  }
}

function retryConcurrencyRules(
  value: unknown,
): NonNullable<RunBatchExecutionPolicy["retryConcurrencyRules"]> {
  return normalizeStoredRetryConcurrencyRules(value);
}

function retryContext(
  handle: SqliteDatabaseHandle,
  batch: RunBatch,
): NonNullable<SchedulingSnapshot["retryContext"]> {
  const remaining = handle.client
    .prepare(
      `SELECT COUNT(*) AS value FROM execution_runs
       WHERE batch_id = ? AND (
         status IN ('assigned', 'running') OR (status = 'queued' AND held_round = 0)
       )`,
    )
    .get(batch.id) as { value: number };
  if (batch.currentRound <= 1) {
    return {
      executionRound: batch.currentRound,
      previousRoundPassRate: null,
      remainingRuns: remaining.value,
    };
  }
  const previous = handle.client
    .prepare(
      `SELECT
         SUM(CASE WHEN a.status = 'succeeded' THEN 1 ELSE 0 END) AS passed,
         SUM(CASE WHEN a.status IN ('succeeded','failed','timed_out','cancelled') THEN 1 ELSE 0 END) AS completed
       FROM run_attempts a JOIN execution_runs r ON r.id = a.execution_run_id
       WHERE r.batch_id = ? AND a.execution_round = ?
         AND a.attempt_number = (
           SELECT MAX(latest.attempt_number) FROM run_attempts latest
           WHERE latest.execution_run_id = a.execution_run_id
             AND latest.execution_round = a.execution_round
         )`,
    )
    .get(batch.id, batch.currentRound - 1) as { passed: number | null; completed: number | null };
  const completed = previous.completed ?? 0;
  return {
    executionRound: batch.currentRound,
    previousRoundPassRate:
      completed === 0 ? null : Math.round(((previous.passed ?? 0) / completed) * 100),
    remainingRuns: remaining.value,
  };
}

function executionSpec(input: {
  attemptId: string;
  executionRunId: string;
  attemptNumber: number;
  batchId: string;
  className: string;
  parameters: Record<string, string>;
  source: { id: string; sha256: string; sizeBytes: number };
  caseId?: string;
  ddtScope?: DdtScope;
  adapterRuntime?: ProjectAdapterRuntime;
  environment: ExecutionEnvironmentVariable[];
  secretBindings: ExecutionEnvironmentSecretBinding[];
  executionTimeoutMs: number;
  logSilenceTimeoutMs?: number;
  uploadTimeoutMs: number;
  caseTimeoutSeconds: number;
  policy?: RunBatchExecutionPolicy;
}): ExecutionSpec {
  // 批次创建时已经把平台开关固化进策略快照；领取阶段只读快照，避免 Web 与
  // 独立 worker 的进程内配置不一致，也保证运行中的批次不会被后续设置改写。
  const runtimeInputs = input.adapterRuntime ? runtimeAssetInputs(input.adapterRuntime) : [];
  const executionInputs: ExecutionSpec["inputs"] = [
    {
      inputId: input.source.id,
      kind: "test-jar",
      targetPath: "inputs/tests.jar",
      mediaType: "application/java-archive",
      sizeBytes: input.source.sizeBytes,
      sha256: input.source.sha256,
    },
    ...runtimeInputs,
  ];
  return {
    schemaVersion: 1,
    executor: input.policy?.executor ?? "testng",
    attemptId: input.attemptId,
    executionRunId: input.executionRunId,
    batchId: input.batchId,
    className: input.className,
    methodDescriptors: [],
    parameters: input.parameters,
    ...(input.adapterRuntime
      ? {
          adapter: {
            suiteName: input.adapterRuntime.suiteName,
            testName: input.adapterRuntime.testName,
            environmentAddress: adapterEnvironmentAddress(
              input.adapterRuntime,
              input.executionRunId,
              input.attemptNumber,
            ),
            caseTimeoutSeconds: input.caseTimeoutSeconds,
            ...(input.caseId !== undefined ? { caseId: input.caseId } : {}),
            ...(input.ddtScope
              ? {
                  ddtScope: {
                    ...input.ddtScope,
                    ...(input.adapterRuntime.ddtDebug
                      ? { debug: input.adapterRuntime.ddtDebug }
                      : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
    inputs: executionInputs,
    environment: input.environment.map((entry) => ({ ...entry, secret: false })),
    secretReferences: input.secretBindings,
    runtimeRequirements: {
      os: "linux",
      architectures: ["amd64", "arm64"],
      minimumJavaMajorVersion: MINIMUM_JAVA_MAJOR_VERSION,
      testNgVersion: SUPPORTED_TESTNG_VERSION,
    },
    requiredLabels: [...REQUIRED_EXECUTION_LABELS, ...(input.policy?.runnerLabels ?? [])],
    requiredCapabilities: [
      ...projectAdapterRequiredCapabilities(
        input.adapterRuntime
          ? {
              ...input.adapterRuntime,
              requiresDdtCaseId: input.caseId !== undefined,
            }
          : undefined,
      ),
      ...(input.policy?.executor === "testng-container" ? ["executor:testng-container-v1"] : []),
    ],
    artifactRules: [],
    timeoutMs: input.executionTimeoutMs,
    ...(input.logSilenceTimeoutMs ? { logSilenceTimeoutMs: input.logSilenceTimeoutMs } : {}),
    uploadTimeoutMs: input.uploadTimeoutMs,
    resourceLimits: executionResourceLimitsForInputs(
      executionInputs.map((executionInput) => executionInput.sizeBytes),
      input.adapterRuntime !== undefined,
    ),
  };
}

function projectAdapterRuntime(
  handle: SqliteDatabaseHandle,
  projectId: string,
  adapter: CreateRunBatchRecord["adapter"],
  runs: CreateRunBatchRecord["runs"],
  projectVersionId?: string,
): ProjectAdapterRuntime | undefined {
  if (!hasTaskAdapterSettings(adapter)) return undefined;
  const configuration = handle.client
    .prepare(
      `SELECT jdk_asset_id, jar_bundle_asset_id
       FROM project_adapter_configurations WHERE project_id = ?`,
    )
    .get(projectId) as
    | {
        jdk_asset_id: string | null;
        jar_bundle_asset_id: string | null;
      }
    | undefined;
  const versionConfiguration = projectVersionId
    ? (handle.client
        .prepare(
          `SELECT jdk_asset_id, jar_bundle_asset_id
           FROM project_version_runtime_assets
           WHERE project_version_id = ? AND project_id = ?`,
        )
        .get(projectVersionId, projectId) as
        { jdk_asset_id: string | null; jar_bundle_asset_id: string | null } | undefined)
    : undefined;
  const asset = (id: string | null): RuntimeAssetSnapshot | undefined => {
    if (!id) return undefined;
    const row = handle.client
      .prepare(
        `SELECT id, source_type, url, sha256, size_bytes, archive_format, created_at
         FROM project_runtime_assets WHERE id = ? AND project_id = ?`,
      )
      .get(id, projectId) as
      | {
          id: string;
          source_type: "upload" | "url";
          url: string | null;
          sha256: string;
          size_bytes: number;
          archive_format: "zip" | "tar.gz";
          created_at: string;
        }
      | undefined;
    return row
      ? {
          id: row.id,
          sourceType: row.source_type,
          ...(row.url ? { url: row.url } : {}),
          sha256: row.sha256,
          sizeBytes: row.size_bytes,
          archiveFormat: row.archive_format,
          createdAt: row.created_at,
        }
      : undefined;
  };
  const jdk = asset(
    projectVersionId
      ? (versionConfiguration?.jdk_asset_id ?? null)
      : (configuration?.jdk_asset_id ?? null),
  );
  const jarBundle = asset(
    projectVersionId
      ? (versionConfiguration?.jar_bundle_asset_id ?? null)
      : (configuration?.jar_bundle_asset_id ?? null),
  );
  if (!jarBundle) {
    throw new DomainError(
      "ADAPTER_DEPENDENCY_ARCHIVE_MISSING",
      "CoTest 执行所需的完整依赖 JAR 压缩包尚未配置，请到项目版本的运行依赖中配置。",
    );
  }
  return {
    suiteName: adapter?.suiteName ?? "",
    requiresDdtCaseId: runs.some((run) => run.caseType === "ddt"),
    testName: adapter?.testName ?? "",
    environmentAddresses: [...(adapter?.environmentAddresses ?? [])],
    environmentAddressByRunId: assignEnvironmentAddresses(
      adapter?.environmentAddresses ?? [],
      runs,
    ),
    fallbackEnvironmentAddress: "",
    ...(jdk ? { jdk } : {}),
    jarBundle,
  };
}

function hasTaskAdapterSettings(adapter: CreateRunBatchRecord["adapter"]): boolean {
  return adapter?.enabled === true;
}

function runtimeSnapshotForRuns(
  snapshot: NonNullable<CreateRunBatchRecord["adapterRuntimeSnapshot"]>,
  runs: CreateRunBatchRecord["runs"],
): ProjectAdapterRuntime {
  return {
    ...(snapshot.ddtDebug ? { ddtDebug: snapshot.ddtDebug } : {}),
    suiteName: snapshot.suiteName,
    requiresDdtCaseId: runs.some((run) => run.caseType === "ddt"),
    testName: snapshot.testName,
    environmentAddresses: [...snapshot.environmentAddresses],
    environmentAddressByRunId: assignEnvironmentAddresses(snapshot.environmentAddresses, runs),
    fallbackEnvironmentAddress: "",
    ...(snapshot.jdk ? { jdk: { ...snapshot.jdk } } : {}),
    ...(snapshot.jarBundle ? { jarBundle: { ...snapshot.jarBundle } } : {}),
  };
}

function assignEnvironmentAddresses(
  addresses: readonly string[],
  runs: CreateRunBatchRecord["runs"],
): Record<string, string> {
  if (addresses.length === 0) return {};
  return Object.fromEntries(
    runs.map((run, index) => [run.id, addresses[index % addresses.length]!]),
  );
}

function sourceCaseLogAdapterEnvironmentAddress(
  handle: SqliteDatabaseHandle,
  parentBatchId: string,
  sourceExecutionRunId: string,
  sourceRuntime: ProjectAdapterRuntime,
): string | undefined {
  const actualAssignment = handle.db.all<{ executionSpecJson: string }>(
    sourceCaseLogAssignmentQuery(parentBatchId, sourceExecutionRunId),
  )[0];
  const actualAddress = actualAssignment
    ? adapterEnvironmentAddressFromExecutionSpec(actualAssignment.executionSpecJson)
    : undefined;
  if (actualAddress) return actualAddress;

  const latestSourceAttempt = handle.client
    .prepare(
      `SELECT attempt_number AS attemptNumber FROM run_attempts
       WHERE execution_run_id = ?
       ORDER BY attempt_number DESC, created_at DESC, id DESC LIMIT 1`,
    )
    .get(sourceExecutionRunId) as { attemptNumber: number } | undefined;
  return latestSourceAttempt
    ? adapterEnvironmentAddress(
        sourceRuntime,
        sourceExecutionRunId,
        latestSourceAttempt.attemptNumber,
      )
    : sourceRuntime.environmentAddressByRunId[sourceExecutionRunId];
}

function previousCaseLogRunnerId(
  handle: SqliteDatabaseHandle,
  parentBatchId: string,
  sourceExecutionRunId: string,
): string | undefined {
  const row = handle.db.all<{ runnerId: string }>(
    previousCaseLogRunnerQuery(parentBatchId, sourceExecutionRunId),
  )[0];
  return row?.runnerId;
}

function runtimeAssetInputs(runtime: ProjectAdapterRuntime): ExecutionSpec["inputs"] {
  return [
    ...(runtime.jdk ? [runtimeInput(runtime.jdk, "jdk-archive", "runtime-inputs/jdk")] : []),
    ...(runtime.jarBundle
      ? [runtimeInput(runtime.jarBundle, "jar-bundle", "runtime-inputs/jars")]
      : []),
  ];
}

function runtimeInput(
  asset: RuntimeAssetSnapshot,
  kind: "jdk-archive" | "jar-bundle",
  pathPrefix: string,
): ExecutionSpec["inputs"][number] {
  const suffix = asset.archiveFormat === "zip" ? ".zip" : ".tar.gz";
  return {
    inputId: asset.id,
    kind,
    targetPath: `${pathPrefix}${suffix}`,
    mediaType: asset.archiveFormat === "zip" ? "application/zip" : "application/gzip",
    sizeBytes: asset.sizeBytes,
    sha256: asset.sha256,
    ...(asset.sourceType === "url" && asset.url ? { downloadUrl: asset.url } : {}),
  };
}

function addMilliseconds(timestamp: string, milliseconds: number): string {
  return new Date(new Date(timestamp).getTime() + milliseconds).toISOString();
}

function activeReservations(
  handle: SqliteDatabaseHandle,
  runnerIds: string[],
): Map<string, number> {
  if (runnerIds.length === 0) return new Map();
  return new Map(
    handle.db
      .select({ runnerId: runAttempts.runnerId, value: count() })
      .from(runAttempts)
      .innerJoin(executionRuns, eq(executionRuns.id, runAttempts.executionRunId))
      .innerJoin(runBatches, eq(runBatches.id, executionRuns.batchId))
      .where(
        and(
          inArray(runAttempts.runnerId, runnerIds),
          inArray(runAttempts.status, [...activeAttemptStatuses]),
          inArray(executionRuns.status, [...activeAttemptStatuses]),
          inArray(runBatches.status, [...activeBatchStatuses]),
        ),
      )
      .groupBy(runAttempts.runnerId)
      .all()
      .map((row) => [row.runnerId, row.value]),
  );
}

function projectActiveRuns(handle: SqliteDatabaseHandle, projectId: string): number {
  const row = handle.client
    .prepare(
      `SELECT count(*) AS count FROM run_attempts a
       JOIN execution_runs r ON r.id=a.execution_run_id
       JOIN run_batches b ON b.id=r.batch_id
       WHERE b.project_id=?
         AND b.status IN ('queued','dispatching','scheduled','running')
         AND r.status IN ('assigned','running')
         AND a.status IN ('assigned','running')`,
    )
    .get(projectId) as { count: number };
  return row.count;
}

function batchActiveRuns(handle: SqliteDatabaseHandle, batchId: string): number {
  const row = handle.client
    .prepare(
      `SELECT count(*) AS count FROM run_attempts a
       JOIN execution_runs r ON r.id=a.execution_run_id
       WHERE r.batch_id=? AND r.status IN ('assigned','running') AND a.status IN ('assigned','running')`,
    )
    .get(batchId) as { count: number };
  return row.count;
}

function updateBatchSchedulingStatus(
  handle: SqliteDatabaseHandle,
  batchId: string,
  updatedAt: string,
  eventId: string,
): void {
  const counts = handle.db
    .select({ status: executionRuns.status, value: count() })
    .from(executionRuns)
    .where(eq(executionRuns.batchId, batchId))
    .groupBy(executionRuns.status)
    .all();
  const byStatus = new Map(counts.map((entry) => [entry.status, entry.value]));
  const queued = byStatus.get("queued") ?? 0;
  const assigned = (byStatus.get("assigned") ?? 0) + (byStatus.get("running") ?? 0);
  const status: RunBatchStatus =
    queued === 0 ? "scheduled" : assigned > 0 ? "dispatching" : "queued";
  const batch = handle.db
    .select({ status: runBatches.status, version: runBatches.version })
    .from(runBatches)
    .where(eq(runBatches.id, batchId))
    .get();
  if (!batch) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
  transitionRunBatch(batch.status, status);
  const nextVersion = batch.version + 1;
  const result = handle.db
    .update(runBatches)
    .set({ status, updatedAt, version: nextVersion })
    .where(and(eq(runBatches.id, batchId), eq(runBatches.version, batch.version)))
    .run();
  if (result.changes !== 1) {
    throw new DomainError("RUN_BATCH_VERSION_CONFLICT", "执行批次已被并发修改。");
  }
  if (batch.status !== status) {
    handle.db
      .insert(runBatchStatusEvents)
      .values({
        id: eventId,
        batchId,
        fromStatus: batch.status,
        toStatus: status,
        batchVersion: nextVersion,
        reason: "scheduling.updated",
        recordedAt: updatedAt,
      })
      .run();
  }
}

function toRunBatchStatusEvent(row: typeof runBatchStatusEvents.$inferSelect): RunBatchStatusEvent {
  return {
    id: row.id,
    batchId: row.batchId,
    ...(row.fromStatus ? { fromStatus: row.fromStatus } : {}),
    toStatus: row.toStatus,
    batchVersion: row.batchVersion,
    reason: row.reason,
    recordedAt: row.recordedAt,
  };
}

function environmentVariables(json: string): ExecutionEnvironmentVariable[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (value): value is ExecutionEnvironmentVariable =>
      typeof value === "object" &&
      value !== null &&
      typeof (value as { name?: unknown }).name === "string" &&
      typeof (value as { value?: unknown }).value === "string",
  );
}

function stringRecord(json: string): Record<string, string> {
  const parsed: unknown = JSON.parse(json);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

function secretBindings(json: string): ExecutionEnvironmentSecretBinding[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (value): value is ExecutionEnvironmentSecretBinding =>
      typeof value === "object" &&
      value !== null &&
      typeof (value as { name?: unknown }).name === "string" &&
      typeof (value as { secretId?: unknown }).secretId === "string" &&
      typeof (value as { secretVersionId?: unknown }).secretVersionId === "string",
  );
}

function toExecutionRun(row: typeof executionRuns.$inferSelect): ExecutionRun {
  return {
    id: row.id,
    batchId: row.batchId,
    caseDefinitionId: row.caseDefinitionId,
    caseVersion: row.caseVersion,
    displayName: row.displayName,
    className: row.className,
    caseType: row.caseType,
    ...(row.ddtSrNum ? { ddtSrNum: row.ddtSrNum } : {}),
    ...(row.ddtCaseKind ? { ddtCaseKind: row.ddtCaseKind } : {}),
    status: row.status,
    ...(row.assignedRunnerId ? { assignedRunnerId: row.assignedRunnerId } : {}),
    attemptCount: row.attemptCount,
    executionRound: row.executionRound,
    ...(row.schedulingScore === null ? {} : { schedulingScore: row.schedulingScore }),
    ...(row.terminalOutcome ? { terminalOutcome: row.terminalOutcome } : {}),
    ...(row.terminalReasonCode ? { terminalReasonCode: row.terminalReasonCode } : {}),
    ...(row.cancelRequestedAt ? { cancelRequestedAt: row.cancelRequestedAt } : {}),
    ...(row.heldRound > 0 ? { heldRound: row.heldRound } : {}),
    version: row.version,
    createdAt: row.createdAt,
    ...(row.assignedAt ? { assignedAt: row.assignedAt } : {}),
    updatedAt: row.updatedAt,
  };
}

function toRunAttempt(row: typeof runAttempts.$inferSelect): RunAttempt {
  return {
    id: row.id,
    executionRunId: row.executionRunId,
    runnerId: row.runnerId,
    attemptNumber: row.attemptNumber,
    executionRound: row.executionRound,
    status: row.status,
    schedulingScore: row.schedulingScore,
    version: row.version,
    ...(row.startedAt ? { startedAt: row.startedAt } : {}),
    ...(row.finishedAt ? { finishedAt: row.finishedAt } : {}),
    ...(row.outcome ? { outcome: row.outcome } : {}),
    ...(row.resultCode ? { resultCode: row.resultCode } : {}),
    ...(row.resultSummary ? { resultSummary: row.resultSummary } : {}),
    ...(row.durationMs === null ? {} : { durationMs: row.durationMs }),
    ...(row.testNgResultJson ? { testNg: storedTestNgResult(row.testNgResultJson, row.id) } : {}),
    createdAt: row.createdAt,
  };
}

function storedTestNgResult(json: string, attemptId: string): NonNullable<RunAttempt["testNg"]> {
  try {
    return testNgResultDetailsSchema.parse(JSON.parse(json));
  } catch (error) {
    throw new DomainError(
      "STORED_TESTNG_RESULT_INVALID",
      `执行尝试 ${attemptId} 的 TestNG 结果无法读取。`,
      { cause: error },
    );
  }
}

// payload_json 解析失败时丢弃 payload 字段：调度事件是诊断流水，
// 单条损坏不应阻断整页读取。
function schedulingEventFromRow(row: {
  id: string;
  batch_id: string;
  runner_id: string | null;
  execution_run_id: string | null;
  attempt_id: string | null;
  event_type: SchedulingEventType;
  message: string;
  payload_json: string | null;
  recorded_at: string;
}): SchedulingEvent {
  const payload = row.payload_json ? parseSchedulingEventPayload(row.payload_json) : undefined;
  return {
    id: row.id,
    batchId: row.batch_id,
    ...(row.runner_id ? { runnerId: row.runner_id } : {}),
    ...(row.execution_run_id ? { executionRunId: row.execution_run_id } : {}),
    ...(row.attempt_id ? { attemptId: row.attempt_id } : {}),
    eventType: row.event_type,
    message: row.message,
    ...(payload ? { payload } : {}),
    recordedAt: row.recorded_at,
  };
}

function parseSchedulingEventPayload(json: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
