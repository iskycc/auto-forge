import {
  attemptRerunEnvironmentQuery,
  mapAttemptRerunEnvironment,
  type AttemptRerunEnvironmentRow,
} from "./attempt-rerun-environment";
import { discoverableExecutionWorkSql, recoverableRoundTailSql } from "./round-dispatch-probe";
import { advancePostgresSchedulingRound } from "./postgres-round-dispatch";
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
import { publicRequestKey } from "./public-suite-execution";
import {
  assertPublicSuiteEnvironmentAvailable,
  publicSuiteEnvironmentPageQuery,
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
  projectReservationsQuery,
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
} from "./execution-exceptions-query";
import {
  runPostgresTransaction,
  runPostgresDrizzleTransaction,
  retryPostgresWrite,
} from "./postgres-transaction";
import { summarizeRunBatchCounters } from "@autoforge/domain";
import type {
  CreateRunBatchRecord,
  AttemptLogSnapshot,
  CaseLogRerunLogTarget,
  SingleCaseExecutionEntry,
  ReserveAssignmentsOutcome,
  ReserveSchedulingAssignmentsInput,
  RunBatchListQuery,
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

import type { PostgresDatabaseHandle } from "./postgres-database";
import {
  batchesOf,
  POSTGRES_WRITE_BATCH_SIZE,
  RELATIONAL_ID_QUERY_BATCH_SIZE,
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
import {
  runnerFailureIdsByExecutionRun,
  runnerHistoryIdsByExecutionRun,
} from "./runner-failure-history";
import { insertSchedulingEventDrafts } from "./scheduling-event-insert";
import {
  pgExecutionRuns,
  pgAuditEvents,
  pgRunAttempts,
  pgRunBatchRunners,
  pgRunBatchRetryConcurrencyStates,
  pgRunBatchRoundConcurrencies,
  pgRunBatches,
  pgCaseSuites,
  pgRunBatchStatusEvents,
  pgRunners,
  pgProjectAdapterConfigurations,
  pgProjectVersionRuntimeAssets,
  pgProjectRuntimeAssets,
} from "./postgres-schema";
import { mapStoredRunner } from "./runner-mapper";
import {
  assertRetryConcurrencyTransition,
  retryConcurrencyActivationDecision,
  retryConcurrencyStateFromRow,
} from "./retry-concurrency-state";
import { decodeRunBatchCursor, encodeRunBatchCursor } from "./run-batch-list";

const activeAttemptStatuses = ["assigned", "running"] as const;
const activeBatchStatuses = ["queued", "dispatching", "scheduled", "running"] as const;
const SCHEDULING_RUN_WINDOW_SIZE = 4_096;

type DatabaseTimestamp = string | Date;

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
  activated_at: DatabaseTimestamp | null;
  started_at: DatabaseTimestamp | null;
  finished_at: DatabaseTimestamp | null;
  build_result: string | null;
  error_message: string | null;
  created_at: DatabaseTimestamp;
  updated_at: DatabaseTimestamp;
};

type PostgresRoundAggregateRow = {
  round: number | string;
  totalRuns: string;
  executed: string;
  passed: string;
  failed: string;
  timedOut: string;
  cancelled: string;
  active: string;
  startedAt: DatabaseTimestamp | null;
  finishedAt: DatabaseTimestamp | null;
};

// DISTINCT ON keeps one fact per run/round without ROW_NUMBER's severe filter underestimation.
// Reports and case payloads are fetched only for the bounded visible page, never materialized here.
const POSTGRES_BATCH_ROUND_CTES = `WITH batch_runs AS MATERIALIZED (
  SELECT id,execution_round,display_name,class_name,case_type,created_at,assigned_runner_id
  FROM execution_runs WHERE batch_id=$1
), round_attempts AS MATERIALIZED (
  SELECT DISTINCT ON (attempt.execution_run_id,attempt.execution_round)
    attempt.id,attempt.execution_run_id,attempt.execution_round,attempt.attempt_number,
    attempt.status,attempt.outcome,attempt.started_at,attempt.created_at,attempt.finished_at
  FROM run_attempts attempt JOIN batch_runs run ON run.id=attempt.execution_run_id
  ORDER BY attempt.execution_run_id,attempt.execution_round,attempt.attempt_number DESC
), round_numbers(round) AS (
  SELECT 1
  UNION SELECT current_round FROM run_batches WHERE id=$1
  UNION SELECT execution_round FROM round_attempts
  UNION SELECT execution_round FROM batch_runs
), eligible_runs(execution_run_id,round) AS (
  SELECT id,1 FROM batch_runs
  UNION SELECT execution_run_id,execution_round FROM round_attempts
  UNION SELECT id,execution_round FROM batch_runs
)`;

export class PostgresRunBatchRepository
  implements RunBatchRepository, RunBatchDisplayIdentityLookupPort
{
  async hasDdtRuns(batchId: string) {
    await this.handle.ready;
    return (await this.handle.db.execute(runBatchHasDdtQuery(batchId))).rows.length > 0;
  }

  async readExportPage(input: Parameters<RunBatchRepository["readExportPage"]>[0]) {
    await this.handle.ready;
    const query = runBatchExportPageQuery(
      input,
      (field) => sql`(ddt.data_json::json -> ${field})::text`,
    );
    const result = await this.handle.db.execute(query);
    return mapRunBatchExportPage(
      result.rows as unknown as Parameters<typeof mapRunBatchExportPage>[0],
      input.limit,
    );
  }
  async readExceptionRecords(input: Parameters<RunBatchRepository["readExceptionRecords"]>[0]) {
    await this.ready();
    // Recovery writes can format TEXT timestamps through timestamptz. Normalize records and
    // cursors together before sorting, retaining microseconds to avoid skipping or replaying rows.
    const queries = executionExceptionQueries(
      input,
      (timestamp) =>
        sql`to_char(${timestamp}::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    );
    const [records, completions] = await Promise.all([
      this.handle.db.execute<ExceptionRecordRow>(queries.records),
      input.includeCompletions === false
        ? Promise.resolve({ rows: [] })
        : this.handle.db.execute<ExceptionCompletionRow>(queries.completions),
    ]);
    return mapExecutionExceptionRecords(records.rows, completions.rows);
  }

  constructor(
    private readonly handle: PostgresDatabaseHandle,
    private readonly caseExecutionTimeoutSeconds = DEFAULT_CASE_EXECUTION_TIMEOUT_SECONDS,
  ) {}

  async create(record: CreateRunBatchRecord): Promise<RunBatch> {
    await this.ready();
    const queueTimeoutMs = record.queueTimeoutMs ?? 86_400_000;
    const claimTimeoutMs = record.claimTimeoutMs ?? 300_000;
    const executionTimeoutMs = record.executionTimeoutMs ?? 3_600_000;
    const uploadTimeoutMs = record.uploadTimeoutMs ?? 600_000;
    const scheduledFor = record.scheduledFor ?? record.createdAt;
    const adapterRuntime = record.adapterRuntimeSnapshot
      ? runtimeSnapshotForRuns(record.adapterRuntimeSnapshot, record.runs)
      : await postgresProjectAdapterRuntime(
          this.handle,
          record.projectId ?? DEFAULT_PROJECT_ID,
          record.adapter,
          record.runs,
          record.policy?.projectVersionId,
        );
    if (adapterRuntime && record.ddtDebug) adapterRuntime.ddtDebug = record.ddtDebug;
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      if (record.expectedSuiteRevision !== undefined || record.publicExecution) {
        // Hold the task until the snapshot commits, so deletion and start have a defined order.
        const [suite] = await transaction
          .select({ revision: pgCaseSuites.revision })
          .from(pgCaseSuites)
          .where(eq(pgCaseSuites.id, record.suiteId))
          .for(record.publicExecution ? "update" : "share");
        if (record.expectedSuiteRevision !== undefined)
          assertCaseSuiteRevision(suite?.revision, record.expectedSuiteRevision);
        else if (!suite) throw new DomainError("CASE_SUITE_NOT_FOUND", "指定的用例任务不存在。");
      }
      if (record.publicExecution) {
        const context = record.publicExecution;
        const key = publicRequestKey(record.suiteId, context.publisher.id, context.requestKey);
        const replay = await transaction.execute(
          sql`SELECT id FROM run_batches WHERE public_request_key=${key}`,
        );
        if (replay.rows[0])
          throw new DomainError("PUBLIC_EXECUTION_REPLAY", "重复的执行请求。", {
            details: String(replay.rows[0].id),
          });
        // Lock the grant so revocation and execution creation have a defined commit order.
        const link = await transaction.execute(
          sql`SELECT l.publisher_id,l.environment_revision FROM public_suite_execution_links l JOIN users u ON u.id=l.publisher_id WHERE l.suite_id=${record.suiteId} AND l.publisher_id=${context.publisher.id} AND l.revoked_at IS NULL AND u.status='active' FOR SHARE OF l`,
        );
        if (link.rows.length === 0)
          throw new DomainError(
            "PUBLIC_SUITE_LINK_NOT_FOUND",
            "公开执行链接已撤销或分享人已停用。",
          );
        if (
          context.environmentRevision !== undefined &&
          context.environmentRevision !== Number(link.rows[0]!.environment_revision)
        )
          throw new DomainError(
            "PUBLIC_SUITE_ENVIRONMENT_REVISION_CONFLICT",
            "环境 IP 已被其他人修改，请刷新后确认最新 IP 再执行。",
          );
        let afterId = "";
        for (;;) {
          const result = await transaction.execute<PublicSuiteEnvironmentRow>(
            publicSuiteEnvironmentPageQuery("postgres", record.suiteId, afterId),
          );
          for (const row of result.rows)
            assertPublicSuiteEnvironmentAvailable(adapterRuntime?.environmentAddresses ?? [], row);
          if (result.rows.length < 100) break;
          afterId = result.rows.at(-1)!.id;
        }
      }
      const uploadIds = runtimeUploadIds(adapterRuntime);
      if (uploadIds.length > 0) {
        // Hold the snapshot inputs until the batch is visible to the delete guard.
        const uploads = await transaction
          .select({ id: pgProjectRuntimeAssets.id })
          .from(pgProjectRuntimeAssets)
          .where(inArray(pgProjectRuntimeAssets.id, uploadIds))
          .orderBy(pgProjectRuntimeAssets.id)
          .for("share");
        assertRuntimeUploadsAvailable(uploadIds.length, uploads.length);
      }
      // 展示编号在同一插入语句内取序列（nextval 不参与回滚，空洞不影响展示），
      // RETURNING 直接带回完整批次行，创建完成后无需再往返读取摘要。
      const insertedRows = await transaction
        .insert(pgRunBatches)
        .values({
          id: record.id,
          sequenceNumber: sql<number>`nextval('run_batch_sequence_numbers')`,
          projectId: record.projectId,
          environmentId: record.environmentId,
          environmentVersionId: record.environmentVersionId,
          suiteId: record.suiteId,
          suiteName: record.suiteName,
          suiteVersion: record.suiteVersion,
          batchKind: record.kind ?? "standard",
          parentBatchId: record.parentBatchId,
          sourceExecutionRunId: record.sourceExecutionRunId,
          publicExecutionJson: record.publicExecution
            ? JSON.stringify({ ...record.publicExecution, schemaVersion: 1 })
            : null,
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
        .returning();
      const createdRow = insertedRows[0];
      if (record.publicExecution)
        await transaction.execute(
          sql`INSERT INTO public_batch_access(batch_id,created_by,created_at) VALUES (${record.id},${record.publicExecution.initiator.id},${record.createdAt}) ON CONFLICT DO NOTHING`,
        );
      await transaction.insert(pgRunBatchStatusEvents).values({
        id: record.eventId ?? record.id,
        batchId: record.id,
        fromStatus: null,
        toStatus: "queued",
        batchVersion: 1,
        reason: "batch.created",
        recordedAt: record.createdAt,
      });
      await transaction.insert(pgRunBatchRoundConcurrencies).values({
        batchId: record.id,
        executionRound: 1,
        concurrency: record.policy?.concurrency ?? 4,
        source: "base",
        recordedAt: record.createdAt,
      });
      if (record.runnerIds.length > 0) {
        await transaction
          .insert(pgRunBatchRunners)
          .values(record.runnerIds.map((runnerId) => ({ batchId: record.id, runnerId })));
      }
      for (const recovery of record.roundRecoveries ?? []) {
        await transaction.execute(sql`
          INSERT INTO run_batch_round_recoveries
            (batch_id, rule_id, credential_rule_id, after_round, next_round, jenkins_job_url,
             api_key_ciphertext, wait_minutes, status, available_at, created_at, updated_at)
          VALUES
            (${record.id}, ${recovery.ruleId}, ${recovery.credentialRuleId ?? null}, ${recovery.afterRound},
             ${recovery.afterRound + 1}, ${recovery.jenkinsJobUrl},
             ${recovery.apiKeyCiphertext}, ${recovery.waitMinutes}, 'idle',
             ${record.createdAt}, ${record.createdAt}, ${record.createdAt})
        `);
      }
      const queueDeadlineAt = addMilliseconds(scheduledFor, queueTimeoutMs);
      for (const runs of batchesOf(record.runs, POSTGRES_WRITE_BATCH_SIZE)) {
        // unnest 数组批量写入：逐行 VALUES 绑定参数在数百行规模显著拖慢创建。
        await transaction.execute(sql`
          INSERT INTO execution_runs
            (id, batch_id, case_definition_id, execution_case_definition_id, case_version,
             display_name, class_name, case_type, class_data_json, class_data_size_bytes,
             class_data_sha256, ddt_sr_num, parameters_json, status, attempt_count,
             queue_deadline_at, execution_timeout_ms, upload_timeout_ms, created_at, updated_at, dispatch_order_key)
          SELECT s.id, ${record.id}, s.case_definition_id, s.execution_case_definition_id,
                 s.case_version, s.display_name, s.class_name, s.case_type, s.class_data_json,
                 s.class_data_size_bytes, s.class_data_sha256, s.ddt_sr_num,
                 s.parameters_json, 'queued', 0, ${queueDeadlineAt},
                 ${executionTimeoutMs}, ${uploadTimeoutMs}, ${record.createdAt},
                 ${record.createdAt}, s.dispatch_order_key
          FROM jsonb_to_recordset(${JSON.stringify(
            runs.map((run) => ({
              dispatch_order_key: createExecutionDispatchOrderKey(),
              id: run.id,
              case_definition_id: run.caseDefinitionId,
              execution_case_definition_id: run.executionCaseDefinitionId ?? run.caseDefinitionId,
              case_version: run.caseVersion,
              display_name: run.displayName,
              class_name: run.className,
              case_type: run.caseType ?? "testng",
              class_data_json: null,
              class_data_size_bytes: null,
              class_data_sha256: null,
              ddt_sr_num: run.ddtSrNum ?? null,
              parameters_json: JSON.stringify(run.parameters ?? {}),
            })),
          )}::jsonb)
                 AS s(id text, case_definition_id text, execution_case_definition_id text,
                      case_version integer, display_name text, class_name text, case_type text,
                      class_data_json text, class_data_size_bytes integer, class_data_sha256 text,
                      ddt_sr_num text, parameters_json text, dispatch_order_key text)`);
      }
      if (record.publishedBy) {
        await transaction.execute(sql`INSERT INTO public_batch_access(batch_id,created_by,created_at)
          VALUES (${record.id},${record.publishedBy},${record.createdAt})`);
      }
      if (record.dispatchJob) {
        await transaction.execute(sql`
          INSERT INTO transactional_outbox
            (message_id, run_id, attempt, schema_version, subject, payload_json,
             deduplication_key, created_at, available_at)
          VALUES
            (${record.dispatchJob.messageId}, ${record.dispatchJob.runId},
             ${record.dispatchJob.attempt}, ${record.dispatchJob.schemaVersion},
             ${"autoforge.jobs.v1.ready"},
             ${JSON.stringify(record.dispatchJob)}::jsonb,
             ${record.dispatchJob.deduplicationKey}, ${record.dispatchJob.createdAt},
             ${scheduledFor})
        `);
      }
      if (record.creationAudit) {
        await transaction.insert(pgAuditEvents).values(auditEventRow(record.creationAudit));
        await transaction.execute(
          sql`UPDATE read_model_snapshots SET requested_revision=requested_revision+1,failed=0,refresh_after=${record.createdAt} WHERE project_id=${record.projectId ?? DEFAULT_PROJECT_ID}`,
        );
      }
      if (!createdRow) throw new Error(`Run batch ${record.id} was not returned after creation.`);
      return this.mapBatchRow(
        createdRow,
        [...record.runnerIds].sort(),
        new Map([["queued", record.runs.length]]),
        undefined,
      );
    });
  }

  async listDisplayIdentities(batchIds: readonly string[]) {
    await this.ready();
    const uniqueBatchIds = [...new Set(batchIds)];
    if (uniqueBatchIds.length === 0) return [];
    const pages = await Promise.all(
      batchesOf(uniqueBatchIds, RELATIONAL_ID_QUERY_BATCH_SIZE).map((ids) =>
        this.handle.db
          .select({ id: pgRunBatches.id, sequenceNumber: pgRunBatches.sequenceNumber })
          .from(pgRunBatches)
          .where(inArray(pgRunBatches.id, ids)),
      ),
    );
    return pages.flat().filter((batch) => batch.sequenceNumber > 0);
  }

  async readHistorySnapshots(batches: Parameters<RunBatchRepository["readHistorySnapshots"]>[0]) {
    await this.ready();
    if (!batches.length) return [];
    const result: Array<{ id: string } & import("@autoforge/application").RunBatchCounters> = [];
    for (const page of batchesOf(batches, 200)) {
      const rows = await this.handle.db.execute<{ id: string; counters: string }>(sql`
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
      `);
      result.push(
        ...rows.rows.map((row) => ({
          id: row.id,
          ...runBatchCountersSchema.parse(JSON.parse(row.counters)),
        })),
      );
    }
    return result;
  }

  async saveHistorySnapshot(batch: RunBatch) {
    await this.ready();
    const query = historySnapshotWrite(batch);
    if (query) await retryPostgresWrite(() => this.handle.db.execute(query));
  }

  async list(
    limit: number,
    projectIds?: readonly string[],
    projectVersionId?: string,
  ): Promise<RunBatch[]> {
    await this.ready();
    if (projectIds?.length === 0) return [];
    const rows = await this.handle.db
      .select()
      .from(pgRunBatches)
      .where(
        and(
          sql`${pgRunBatches.batchKind} <> 'case_log_rerun'`,
          ...(projectIds ? [inArray(pgRunBatches.projectId, [...projectIds])] : []),
          ...(projectVersionId
            ? [
                sql`(${pgRunBatches.policyJson}::jsonb ->> 'projectVersionId') = ${projectVersionId}`,
              ]
            : []),
        ),
      )
      .orderBy(desc(pgRunBatches.createdAt))
      .limit(limit);
    return this.mapBatches(rows);
  }

  private batchPageCondition(input: RunBatchListQuery) {
    if (input.projectIds?.length === 0) return sql`FALSE`;
    const cursor = decodeRunBatchCursor(input.cursor);
    const conditions = [
      sql`${pgRunBatches.batchKind} <> 'case_log_rerun'`,
      executionRecordKindCondition(
        input.executionKind,
        pgRunBatches.suiteId,
        pgRunBatches.batchKind,
      ),
      ...(input.projectIds ? [inArray(pgRunBatches.projectId, [...input.projectIds])] : []),
      ...(input.projectId ? [eq(pgRunBatches.projectId, input.projectId)] : []),
      ...(input.projectVersionId
        ? [
            sql`(${pgRunBatches.policyJson}::jsonb ->> 'projectVersionId') = ${input.projectVersionId}`,
          ]
        : []),
      ...(input.suiteId ? [eq(pgRunBatches.suiteId, input.suiteId)] : []),
      ...(input.status ? [eq(pgRunBatches.status, input.status)] : []),
      ...(input.createdAfter ? [gte(pgRunBatches.scheduledFor, input.createdAfter)] : []),
      ...(input.createdBefore ? [lte(pgRunBatches.scheduledFor, input.createdBefore)] : []),
      ...(cursor
        ? [
            or(
              lt(pgRunBatches.createdAt, cursor.createdAt),
              and(eq(pgRunBatches.createdAt, cursor.createdAt), lt(pgRunBatches.id, cursor.id)),
            )!,
          ]
        : []),
      ...(input.caseDefinitionId
        ? [
            sql`EXISTS (SELECT 1 FROM execution_runs run WHERE run.batch_id = ${pgRunBatches.id} AND run.case_definition_id = ${input.caseDefinitionId})`,
          ]
        : []),
      ...(input.runnerId
        ? [
            sql`EXISTS (SELECT 1 FROM execution_runs run WHERE run.batch_id = ${pgRunBatches.id} AND run.assigned_runner_id = ${input.runnerId})`,
          ]
        : []),
    ];
    // 页内批次的选定执行机随页查询一次取回（有序数组聚合），列表探针往返
    // 由“页 + 执行机 + 计数预检 + 计数”收敛为“页 + 计数”两次。
    return and(...conditions);
  }

  private async readBatchPageRows(input: RunBatchListQuery) {
    await this.ready();
    const rows = await this.handle.db
      .select({
        ...getTableColumns(pgRunBatches),
        selectedRunnerIds: sql<string[]>`(SELECT COALESCE(
          array_agg(br.runner_id ORDER BY br.runner_id), ARRAY[]::text[]
        ) FROM run_batch_runners br WHERE br.batch_id = ${pgRunBatches.id})`,
      })
      .from(pgRunBatches)
      .where(this.batchPageCondition(input))
      .orderBy(desc(pgRunBatches.createdAt), desc(pgRunBatches.id))
      .limit(input.limit + 1);
    return rows;
  }

  async listPage(input: RunBatchListQuery) {
    const rows = await this.readBatchPageRows(input);
    const hasMore = rows.length > input.limit;
    const pageRows = rows.slice(0, input.limit);
    const runnerIdsByBatch = new Map<string, string[]>(
      pageRows.map((row) => [row.id, row.selectedRunnerIds ?? []]),
    );
    const items = await this.mapBatches(pageRows, runnerIdsByBatch);
    const last = pageRows.at(-1);
    return {
      items,
      ...(hasMore && last
        ? { nextCursor: encodeRunBatchCursor({ createdAt: last.createdAt, id: last.id }) }
        : {}),
    };
  }

  async listMetadataPage(input: RunBatchListQuery) {
    await this.ready();
    const columns = getTableColumns(pgRunBatches);
    const metadataColumns = Object.fromEntries(
      Object.entries(columns).filter(([name]) => name !== "adapterRuntimeJson"),
    ) as Omit<typeof columns, "adapterRuntimeJson">;
    const rows = await this.handle.db
      .select({
        ...metadataColumns,
        selectedRunnerIds: sql<
          string[]
        >`(SELECT COALESCE(array_agg(br.runner_id ORDER BY br.runner_id), ARRAY[]::text[])
        FROM run_batch_runners br WHERE br.batch_id=${pgRunBatches.id})`,
      })
      .from(pgRunBatches)
      .where(this.batchPageCondition(input))
      .orderBy(desc(pgRunBatches.createdAt), desc(pgRunBatches.id))
      .limit(input.limit + 1);
    const pageRows = rows.slice(0, input.limit);
    const items = pageRows.map((row) => this.mapBatchMetadataRow(row, row.selectedRunnerIds ?? []));
    const last = pageRows.at(-1);
    return {
      items,
      ...(rows.length > input.limit && last
        ? { nextCursor: encodeRunBatchCursor({ createdAt: last.createdAt, id: last.id }) }
        : {}),
    };
  }

  async get(batchId: string, projectIds?: readonly string[]): Promise<RunBatchDetails | null> {
    await this.ready();
    if (projectIds?.length === 0) return null;
    const [batchRow] = await this.handle.db
      .select()
      .from(pgRunBatches)
      .where(
        projectIds
          ? and(eq(pgRunBatches.id, batchId), inArray(pgRunBatches.projectId, [...projectIds]))
          : eq(pgRunBatches.id, batchId),
      )
      .limit(1);
    if (!batchRow) return null;
    const runRows = await this.handle.db
      .select()
      .from(pgExecutionRuns)
      .where(eq(pgExecutionRuns.batchId, batchId))
      .orderBy(pgExecutionRuns.createdAt, pgExecutionRuns.id);
    // attempts 用 batch_id 关联子查询定位，与 SQLite 适配保持同形：大批次（5 万+ run）
    // 下避免巨型 IN 列表，参数数量固定为 1。
    const attemptRows =
      runRows.length === 0
        ? []
        : await this.handle.db
            .select()
            .from(pgRunAttempts)
            .where(
              sql`EXISTS (SELECT 1 FROM execution_runs run WHERE run.id = ${pgRunAttempts.executionRunId} AND run.batch_id = ${batchId})`,
            )
            .orderBy(pgRunAttempts.createdAt, pgRunAttempts.id);
    const statusHistory = (
      await this.handle.db
        .select()
        .from(pgRunBatchStatusEvents)
        .where(eq(pgRunBatchStatusEvents.batchId, batchId))
        .orderBy(pgRunBatchStatusEvents.recordedAt, pgRunBatchStatusEvents.id)
    ).map(toRunBatchStatusEvent);
    const roundRecoveries = await this.handle.pool.query<RoundRecoveryDetailRow>(
      `SELECT rule_id, after_round, next_round, jenkins_job_url, wait_minutes, status,
              source_build_number, rebuild_number, rebuild_url, activated_at, started_at,
              finished_at, build_result, error_message, created_at, updated_at
       FROM run_batch_round_recoveries
       WHERE batch_id = $1
       ORDER BY after_round, rule_id`,
      [batchId],
    );
    const roundConcurrencies = await this.handle.db
      .select()
      .from(pgRunBatchRoundConcurrencies)
      .where(eq(pgRunBatchRoundConcurrencies.batchId, batchId))
      .orderBy(pgRunBatchRoundConcurrencies.executionRound);
    return {
      ...(await this.mapBatch(batchRow)),
      runs: runRows.map(toExecutionRun),
      attempts: attemptRows.map(toRunAttempt),
      roundRecoveries: roundRecoveries.rows.map(toRoundRecoveryDetail),
      roundConcurrencies: roundConcurrencies.map(toRoundConcurrency),
      statusHistory,
    };
  }

  async resolveAttemptRerunSource(attemptId: string) {
    await this.ready();
    const result = await this.handle.pool.query<{
      batchId: string;
      executionRunId: string;
      attemptStatus: RunAttempt["status"];
    }>(
      `SELECT run.batch_id AS "batchId", attempt.execution_run_id AS "executionRunId",
              attempt.status AS "attemptStatus"
       FROM run_attempts attempt
       JOIN execution_runs run ON run.id = attempt.execution_run_id
       WHERE attempt.id = $1`,
      [attemptId],
    );
    return result.rows[0] ?? null;
  }

  async readAttemptRerunEnvironment(attemptId: string) {
    await this.ready();
    const result = await this.handle.db.execute<AttemptRerunEnvironmentRow>(
      attemptRerunEnvironmentQuery("postgres", attemptId),
    );
    return result.rows[0] ? mapAttemptRerunEnvironment(result.rows[0]) : null;
  }

  async readSingleCaseExecutionEntries(
    batchIds: readonly string[],
  ): Promise<SingleCaseExecutionEntry[]> {
    if (batchIds.length === 0) return [];
    if (batchIds.length > 200)
      throw new DomainError("VALIDATION_FAILED", "单用例读取每次最多 200 条。");
    await this.ready();
    const rows = await this.handle.db
      .select({
        batchId: pgRunBatches.id,
        runId: pgExecutionRuns.id,
        caseDefinitionId: pgExecutionRuns.caseDefinitionId,
        displayName: pgExecutionRuns.displayName,
        className: pgExecutionRuns.className,
        caseType: pgExecutionRuns.caseType,
        status: pgExecutionRuns.status,
        attemptId: pgRunAttempts.id,
        attemptStatus: pgRunAttempts.status,
        outcome: pgRunAttempts.outcome,
        resultCode: pgRunAttempts.resultCode,
        startedAt: pgRunAttempts.startedAt,
        finishedAt: pgRunAttempts.finishedAt,
      })
      .from(pgRunBatches)
      .innerJoin(pgExecutionRuns, eq(pgExecutionRuns.batchId, pgRunBatches.id))
      .leftJoin(
        pgRunAttempts,
        sql`${pgRunAttempts.id} = (SELECT candidate.id FROM run_attempts candidate WHERE candidate.execution_run_id = ${pgExecutionRuns.id} ORDER BY candidate.created_at DESC, candidate.id DESC LIMIT 1)`,
      )
      .where(
        and(
          inArray(pgRunBatches.id, [...batchIds]),
          executionRecordKindCondition("single", pgRunBatches.suiteId, pgRunBatches.batchKind),
        ),
      );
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
    await this.ready();
    const [row] = await this.handle.db
      .select({
        projectId: pgRunBatches.projectId,
        batchStatus: pgRunBatches.status,
        attemptId: pgRunAttempts.id,
        attemptStatus: pgRunAttempts.status,
      })
      .from(pgRunBatches)
      .leftJoin(pgExecutionRuns, eq(pgExecutionRuns.batchId, pgRunBatches.id))
      .leftJoin(pgRunAttempts, eq(pgRunAttempts.executionRunId, pgExecutionRuns.id))
      .where(and(eq(pgRunBatches.id, batchId), eq(pgRunBatches.batchKind, "case_log_rerun")))
      .orderBy(desc(pgRunAttempts.createdAt), desc(pgRunAttempts.id))
      .limit(1);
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
    await this.ready();
    const batch = await this.getMetadata(batchId);
    if (!batch) return null;
    const [runtimeRow] = await this.handle.db
      .select({ adapterRuntimeJson: pgRunBatches.adapterRuntimeJson })
      .from(pgRunBatches)
      .where(eq(pgRunBatches.id, batchId))
      .limit(1);
    const runtime = parseProjectAdapterRuntime(runtimeRow?.adapterRuntimeJson ?? null);
    const sourceAdapterEnvironmentAddress =
      runtime && selection.executionRunId
        ? await sourceCaseLogAdapterEnvironmentAddress(
            this.handle,
            batchId,
            selection.executionRunId,
            runtime,
          )
        : undefined;
    const runSelection = and(
      eq(pgExecutionRuns.batchId, batchId),
      ...(selection.executionRunId ? [eq(pgExecutionRuns.id, selection.executionRunId)] : []),
      ...(selection.finalFailuresOnly ? [finalFailureRunCondition(pgExecutionRuns)] : []),
    );
    const runRows = await this.handle.db
      .select()
      .from(pgExecutionRuns)
      .where(runSelection)
      .orderBy(pgExecutionRuns.createdAt, pgExecutionRuns.id);
    const recoveries = await this.handle.pool.query<{
      ruleId: string;
      credentialRuleId?: string;
      afterRound: number;
      jenkinsJobUrl: string;
      apiKeyCiphertext: string;
      waitMinutes: number;
    }>(
      `SELECT rule_id AS "ruleId", credential_rule_id AS "credentialRuleId", after_round AS "afterRound",
              jenkins_job_url AS "jenkinsJobUrl", api_key_ciphertext AS "apiKeyCiphertext",
              wait_minutes AS "waitMinutes"
       FROM run_batch_round_recoveries
       WHERE batch_id = $1 ORDER BY after_round, rule_id`,
      [batchId],
    );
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
      roundRecoveries: recoveries.rows,
      runs: runRows.map((run) => ({
        id: run.id,
        caseDefinitionId: run.caseDefinitionId,
        executionCaseDefinitionId: run.executionCaseDefinitionId ?? run.caseDefinitionId,
        caseVersion: run.caseVersion,
        displayName: run.displayName,
        className: run.className,
        caseType: run.caseType,
        ...(run.ddtSrNum ? { ddtSrNum: run.ddtSrNum } : {}),
        parameters: stringRecord(run.parametersJson),
      })),
    };
  }

  async getAttemptLogSnapshot(
    batchId: string,
    executionRunId: string,
  ): Promise<AttemptLogSnapshot | null> {
    await this.ready();
    const result = await this.handle.pool.query<AttemptLogSnapshot>(
      `SELECT batch.id AS "batchId", batch.sequence_number AS "batchSequenceNumber",
              run.id AS "executionRunId", run.display_name AS "displayName",
              run.case_definition_id AS "caseDefinitionId",
              ddt.case_id AS "ddtCaseId", ddt.project_id AS "ddtProjectId",
              ddt.project_version_id AS "ddtProjectVersionId", ddt.test_stage_id AS "ddtTestStageId",
              run.class_name AS "className", run.case_type AS "caseType",
              batch.adapter_runtime_json::json #>> '{jarBundle,createdAt}' AS "dependencyUpdatedAt"
       FROM execution_runs run JOIN run_batches batch ON batch.id = run.batch_id
       LEFT JOIN ddt_cases ddt ON run.case_type = 'ddt' AND ddt.id = run.case_definition_id
       WHERE run.id = $1 AND batch.id = $2`,
      [executionRunId, batchId],
    );
    const row = result.rows[0];
    return row ? { ...row, batchSequenceNumber: Number(row.batchSequenceNumber) } : null;
  }

  async listCaseLogRerunBatches(
    parentBatchId: string,
    sourceExecutionRunId: string,
    limit: number,
  ): ReturnType<RunBatchRepository["listCaseLogRerunBatches"]> {
    await this.ready();
    const rows = await this.handle.db
      .select({
        id: pgRunBatches.id,
        requestedByUsername: pgRunBatches.requestedByUsername,
        requestedBySource: pgRunBatches.requestedBySource,
      })
      .from(pgRunBatches)
      .where(
        and(
          eq(pgRunBatches.batchKind, "case_log_rerun"),
          eq(pgRunBatches.parentBatchId, parentBatchId),
          eq(pgRunBatches.sourceExecutionRunId, sourceExecutionRunId),
        ),
      )
      .orderBy(pgRunBatches.createdAt, pgRunBatches.id)
      .limit(Math.min(Math.max(1, limit), 500));
    if (rows.length === 0) return [];
    const history = await this.handle.db
      .select({ ...this.attemptLogHistoryColumns(), batchId: pgExecutionRuns.batchId })
      .from(pgRunAttempts)
      .innerJoin(pgExecutionRuns, eq(pgRunAttempts.executionRunId, pgExecutionRuns.id))
      .where(
        inArray(
          pgExecutionRuns.batchId,
          rows.map((row) => row.id),
        ),
      )
      .orderBy(pgRunAttempts.createdAt, pgRunAttempts.id);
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
    const columns = getTableColumns(pgRunAttempts);
    return Object.fromEntries(
      Object.entries(columns).filter(([column]) => column !== "testNgResultJson"),
    ) as Omit<typeof columns, "testNgResultJson">;
  }

  async listAttemptsForExecutionRun(executionRunId: string): Promise<RunAttempt[]> {
    await this.ready();
    // Public log history only needs attempt facts; detailed TestNG reports stay in their own views.
    const rows = await this.handle.db
      .select(this.attemptLogHistoryColumns())
      .from(pgRunAttempts)
      .where(eq(pgRunAttempts.executionRunId, executionRunId))
      .orderBy(pgRunAttempts.createdAt, pgRunAttempts.id);
    return rows.map((row) => toRunAttempt({ ...row, testNgResultJson: null }));
  }

  async getMetadata(batchId: string, projectIds?: readonly string[]) {
    await this.ready();
    if (projectIds?.length === 0) return null;
    const batchColumns = getTableColumns(pgRunBatches);
    const metadataColumns = Object.fromEntries(
      Object.entries(batchColumns).filter(([column]) => column !== "adapterRuntimeJson"),
    ) as Omit<typeof batchColumns, "adapterRuntimeJson">;
    const rows = await this.handle.db
      .select({
        ...metadataColumns,
        environmentAddressesJson: sql<
          string | null
        >`coalesce(${pgRunBatches.policyJson}::jsonb ->> 'environmentAddresses', ${pgRunBatches.adapterRuntimeJson}::jsonb ->> 'environmentAddresses')`,
      })
      .from(pgRunBatches)
      .where(
        and(
          eq(pgRunBatches.id, batchId),
          ...(projectIds ? [inArray(pgRunBatches.projectId, [...projectIds])] : []),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const runners = await this.handle.db
      .select({ id: pgRunBatchRunners.runnerId })
      .from(pgRunBatchRunners)
      .where(eq(pgRunBatchRunners.batchId, batchId))
      .orderBy(pgRunBatchRunners.runnerId);
    return this.mapBatchMetadataRow(
      row,
      runners.map((runner) => runner.id),
      batchEnvironmentAddresses(row.environmentAddressesJson),
    );
  }

  async getSummary(batchId: string, projectIds?: readonly string[]): Promise<RunBatch | null> {
    await this.ready();
    if (projectIds?.length === 0) return null;
    const [row] = await this.handle.db
      .select()
      .from(pgRunBatches)
      .where(
        projectIds
          ? and(eq(pgRunBatches.id, batchId), inArray(pgRunBatches.projectId, [...projectIds]))
          : eq(pgRunBatches.id, batchId),
      )
      .limit(1);
    return row ? this.mapBatch(row) : null;
  }

  async getDetailOverview(
    batchId: string,
    projectIds?: readonly string[],
  ): Promise<RunBatchDetailOverview | null> {
    await this.ready();
    const batch = await this.getSummary(batchId, projectIds);
    if (!batch) return null;
    const [
      roundResult,
      firstPassResult,
      recoveryResult,
      concurrencyRows,
      runnerResult,
      faultResult,
      participatingResult,
    ] = await Promise.all([
      // Aggregate each side before joining rounds. A merge on round alone can otherwise
      // compare every case with every attempt in that round before filtering by run ID.
      this.handle.pool.query<PostgresRoundAggregateRow>(
        `${POSTGRES_BATCH_ROUND_CTES}
           , eligible_totals AS (
             SELECT round,COUNT(*) AS total FROM eligible_runs GROUP BY round
           ), attempt_totals AS (
             SELECT execution_round AS round,COUNT(*) AS executed,
               COUNT(*) FILTER (WHERE COALESCE(outcome,status)='succeeded') AS passed,
               COUNT(*) FILTER (WHERE COALESCE(outcome,status)='failed') AS failed,
               COUNT(*) FILTER (WHERE COALESCE(outcome,status)='timed_out') AS timed_out,
               COUNT(*) FILTER (WHERE COALESCE(outcome,status)='cancelled') AS cancelled,
               COUNT(*) FILTER (WHERE status IN ('assigned','running')) AS active,
               MIN(COALESCE(started_at,created_at)) AS started_at,MAX(finished_at) AS finished_at
             FROM round_attempts GROUP BY execution_round
           )
           SELECT rounds.round,COALESCE(eligible.total,0) AS "totalRuns",
             COALESCE(attempt.executed,0) AS executed,COALESCE(attempt.passed,0) AS passed,
             COALESCE(attempt.failed,0) AS failed,COALESCE(attempt.timed_out,0) AS "timedOut",
             COALESCE(attempt.cancelled,0) AS cancelled,COALESCE(attempt.active,0) AS active,
             attempt.started_at AS "startedAt",attempt.finished_at AS "finishedAt"
           FROM round_numbers rounds
           LEFT JOIN eligible_totals eligible ON eligible.round=rounds.round
           LEFT JOIN attempt_totals attempt ON attempt.round=rounds.round
           ORDER BY rounds.round`,
        [batchId],
      ),
      this.handle.pool.query<{ firstRound: number; count: string }>(
        `SELECT MIN(execution_round) AS "firstRound",COUNT(*) AS count FROM (
             SELECT attempt.execution_run_id,MIN(attempt.execution_round) AS execution_round
             FROM run_attempts attempt JOIN execution_runs run ON run.id=attempt.execution_run_id
             WHERE run.batch_id=$1 AND COALESCE(attempt.outcome,attempt.status)='succeeded'
             GROUP BY attempt.execution_run_id
           ) first_pass GROUP BY execution_round ORDER BY execution_round`,
        [batchId],
      ),
      this.handle.pool.query<RoundRecoveryDetailRow>(
        `SELECT rule_id,after_round,next_round,jenkins_job_url,wait_minutes,status,
                  source_build_number,rebuild_number,rebuild_url,activated_at,started_at,
                  finished_at,build_result,error_message,created_at,updated_at
           FROM run_batch_round_recoveries WHERE batch_id=$1 ORDER BY after_round,rule_id`,
        [batchId],
      ),
      this.handle.db
        .select()
        .from(pgRunBatchRoundConcurrencies)
        .where(eq(pgRunBatchRoundConcurrencies.batchId, batchId))
        .orderBy(pgRunBatchRoundConcurrencies.executionRound),
      this.handle.pool.query<{
        round: number;
        runnerId: string;
        executed: string;
        passed: string;
        failed: string;
        timedOut: string;
        lastActivity: DatabaseTimestamp;
      }>(
        `SELECT attempt.execution_round AS round,attempt.runner_id AS "runnerId",
                  COUNT(*) AS executed,
                  COUNT(*) FILTER (WHERE COALESCE(attempt.outcome,attempt.status)='succeeded') AS passed,
                  COUNT(*) FILTER (WHERE COALESCE(attempt.outcome,attempt.status)='failed') AS failed,
                  COUNT(*) FILTER (WHERE COALESCE(attempt.outcome,attempt.status)='timed_out') AS "timedOut",
                  MAX(COALESCE(attempt.finished_at,attempt.started_at,attempt.created_at)) AS "lastActivity"
           FROM run_attempts attempt JOIN execution_runs run ON run.id=attempt.execution_run_id
           WHERE run.batch_id=$1 GROUP BY attempt.execution_round,attempt.runner_id
           ORDER BY attempt.execution_round,attempt.runner_id`,
        [batchId],
      ),
      this.handle.pool.query<{
        runnerId: string;
        resultCode: string;
        summary: string;
        count: string;
        attemptNumbers: number[];
        caseNames: string | null;
        lastOccurredAt: DatabaseTimestamp;
      }>(
        `WITH faults AS (
             SELECT attempt.runner_id AS runner_id,attempt.result_code AS result_code,
                    COALESCE(NULLIF(BTRIM(attempt.result_summary),''),'执行机未提供错误描述。') AS summary,
                    attempt.attempt_number,run.display_name AS case_name,
                    COALESCE(attempt.finished_at,attempt.started_at,attempt.created_at) AS occurred_at
             FROM run_attempts attempt JOIN execution_runs run ON run.id=attempt.execution_run_id
             WHERE run.batch_id=$1 AND attempt.result_code=ANY($2::text[])
           ), grouped AS (
             SELECT runner_id,result_code,summary,COUNT(*) AS count,
                    ARRAY_AGG(DISTINCT attempt_number ORDER BY attempt_number) AS attempt_numbers,
                    MAX(occurred_at) AS last_occurred_at
             FROM faults GROUP BY runner_id,result_code,summary
             ORDER BY count DESC,last_occurred_at DESC LIMIT 100
           ), name_candidates AS (
             SELECT runner_id,result_code,summary,case_name,MAX(occurred_at) AS last_occurred_at
             FROM faults GROUP BY runner_id,result_code,summary,case_name
           ), ranked_names AS (
             SELECT *,ROW_NUMBER() OVER (
               PARTITION BY runner_id,result_code,summary ORDER BY last_occurred_at DESC,case_name
             ) AS name_rank FROM name_candidates
           ), names AS (
             SELECT runner_id,result_code,summary,
                    STRING_AGG(case_name,E'\n' ORDER BY last_occurred_at DESC,case_name) AS case_names
             FROM ranked_names WHERE name_rank<=20 GROUP BY runner_id,result_code,summary
           )
           SELECT grouped.runner_id AS "runnerId",grouped.result_code AS "resultCode",
                  grouped.summary,grouped.count,grouped.attempt_numbers AS "attemptNumbers",
                  grouped.last_occurred_at AS "lastOccurredAt",names.case_names AS "caseNames"
           FROM grouped LEFT JOIN names USING (runner_id,result_code,summary)
           ORDER BY grouped.count DESC,grouped.last_occurred_at DESC`,
        [batchId, [...RETRYABLE_RUNNER_FAILURE_RESULT_CODES]],
      ),
      this.handle.pool.query<{ runnerId: string }>(
        `SELECT DISTINCT attempt.runner_id AS "runnerId"
           FROM run_attempts attempt JOIN execution_runs run ON run.id=attempt.execution_run_id
           WHERE run.batch_id=$1 ORDER BY attempt.runner_id`,
        [batchId],
      ),
    ]);
    const roundRows = roundResult.rows.map(normalizePostgresRoundRow);
    const roundSummaries = mapPostgresRoundSummaries(
      batch,
      roundRows,
      firstPassResult.rows.map((row) => ({
        firstRound: Number(row.firstRound),
        count: Number(row.count),
      })),
    );
    const roundRecoveries = recoveryResult.rows.map(toRoundRecoveryDetail);
    return {
      batch,
      roundSummaries,
      allRoundsSummary: postgresAllRoundsSummary(roundSummaries),
      finalSummary: summarizeRunBatchCounters(batch),
      roundRecoveries,
      roundConcurrencies: concurrencyRows.map(toRoundConcurrency),
      runnerRoundSummaries: runnerResult.rows.map((row) => ({
        round: Number(row.round),
        runnerId: row.runnerId,
        executed: Number(row.executed),
        passed: Number(row.passed),
        failed: Number(row.failed),
        timedOut: Number(row.timedOut),
        lastActivity: isoTimestamp(row.lastActivity),
      })),
      runnerFaultIncidents: faultResult.rows.map((row) => ({
        key: `${row.runnerId}\u0000${row.resultCode}\u0000${row.summary}`,
        runnerId: row.runnerId,
        resultCode: row.resultCode,
        summary: row.summary,
        count: Number(row.count),
        caseNames: row.caseNames?.split("\n") ?? [],
        attemptNumbers: row.attemptNumbers.map(Number),
        lastOccurredAt: isoTimestamp(row.lastOccurredAt),
      })),
      participatingRunnerIds: participatingResult.rows.map(({ runnerId }) => runnerId),
      finishedAt: latestPostgresBatchActivity(batch.updatedAt, roundRows, recoveryResult.rows),
    };
  }

  async listCasePage(input: RunBatchCasePageQuery) {
    await this.ready();
    const batch = await this.getMetadata(input.batchId, input.projectIds);
    if (!batch) return null;
    const query = postgresCasePageQuery(input);
    const result = await this.handle.pool.query<{
      runId: string;
      attemptId: string | null;
      round: number;
      total: string;
    }>(query.sqlText, query.parameters);
    if (result.rows.length === 0) return { items: [], total: 0 };
    return {
      items: await this.readCasePageEntries(
        input.batchId,
        result.rows.map((key) => ({
          runId: key.runId,
          round: Number(key.round),
          ...(key.attemptId ? { attemptId: key.attemptId } : {}),
        })),
      ),
      total: Number(result.rows[0]?.total ?? 0),
    };
  }

  async readCasePageEntries(
    batchId: string,
    keys: readonly import("@autoforge/application").ExecutionCasePageKey[],
  ) {
    await this.ready();
    if (!keys.length) return [];
    if (keys.length > 500) throw new Error("Execution case page exceeds 500 rows.");
    const runIds = [...new Set(keys.map((row) => row.runId))];
    const attemptIds = keys.flatMap((row) => (row.attemptId ? [row.attemptId] : []));
    const [runRows, attemptRows] = await Promise.all([
      this.handle.db
        .select()
        .from(pgExecutionRuns)
        .where(and(eq(pgExecutionRuns.batchId, batchId), inArray(pgExecutionRuns.id, runIds))),
      attemptIds.length === 0
        ? Promise.resolve([])
        : this.handle.db.select().from(pgRunAttempts).where(inArray(pgRunAttempts.id, attemptIds)),
    ]);
    const runsById = new Map(runRows.map((row) => [row.id, toExecutionRun(row)]));
    const attemptsById = new Map(attemptRows.map((row) => [row.id, toRunAttempt(row)]));
    return keys.flatMap((key) => {
      const run = runsById.get(key.runId);
      if (!run) return [];
      const attempt = key.attemptId ? attemptsById.get(key.attemptId) : undefined;
      return [
        {
          run,
          ...(attempt?.executionRunId === run.id ? { attempt } : {}),
          round: Number(key.round),
        },
      ];
    });
  }

  async listReusableBatchIdsForRunner(
    runnerId: string,
    batchIds: readonly string[],
  ): Promise<string[]> {
    await this.ready();
    if (batchIds.length === 0) return [];
    return (
      await this.handle.db
        .select({ id: pgRunBatches.id })
        .from(pgRunBatches)
        .innerJoin(pgRunBatchRunners, eq(pgRunBatchRunners.batchId, pgRunBatches.id))
        .where(
          and(
            eq(pgRunBatchRunners.runnerId, runnerId),
            inArray(pgRunBatches.id, [...batchIds]),
            inArray(pgRunBatches.status, ["queued", "dispatching", "scheduled", "running"]),
            isNull(pgRunBatches.cancelRequestedAt),
          ),
        )
    ).map((row) => row.id);
  }

  async listSchedulableBatchIds(
    limit: number,
    now = new Date().toISOString(),
    agingIntervalMinutes = 5,
  ): Promise<string[]> {
    await this.ready();
    const result = await this.handle.pool.query<{ id: string }>(
      `SELECT id FROM run_batches
       WHERE status IN ('queued','dispatching','scheduled','running') AND cancel_requested_at IS NULL AND pause_requested_at IS NULL
         AND scheduled_for <= $1
         AND ${schedulableBatchCapacitySql("postgres", "run_batches")}
         AND ${discoverableExecutionWorkSql("postgres", "run_batches")}
       ORDER BY ${schedulableBatchOrderSql("postgres", "run_batches")} LIMIT $3`,
      [now, agingIntervalMinutes, limit],
    );
    return result.rows.map((row) => row.id);
  }

  async listSchedulableBatchIdsForRunner(
    runnerId: string,
    limit: number,
    now = new Date().toISOString(),
    agingIntervalMinutes = 5,
  ): Promise<string[]> {
    await this.ready();
    const result = await this.handle.pool.query<{ id: string }>(
      `SELECT b.id FROM run_batches b JOIN run_batch_runners br ON br.batch_id=b.id
       WHERE br.runner_id=$1 AND b.status IN ('queued','dispatching','scheduled','running')
         AND b.cancel_requested_at IS NULL AND b.pause_requested_at IS NULL AND b.scheduled_for <= $2
         AND ${schedulableBatchCapacitySql("postgres", "b")}
         AND ${discoverableExecutionWorkSql("postgres", "b")}
       ORDER BY ${schedulableBatchOrderSql("postgres", "b")} LIMIT $4`,
      [runnerId, now, agingIntervalMinutes, limit],
    );
    return result.rows.map((row) => row.id);
  }

  async readConcurrencySnapshot(
    batchId: string,
    offlineBefore: string,
    projectIds?: readonly string[],
  ): Promise<import("@autoforge/application").ConcurrencySnapshot | null> {
    const metadata = await this.getMetadata(batchId, projectIds);
    if (!metadata) return null;
    const countRows = await this.handle.db.execute<ConcurrencyCountRow>(
      concurrencyCountsQuery("postgres", batchId),
    );
    const counts = countRows.rows[0];
    if (!counts) return null;
    const selectedIds = metadata.selectedRunnerIds.slice(0, 64);
    const runnerColumns = getTableColumns(pgRunners);
    const safeColumns = Object.fromEntries(
      Object.entries(runnerColumns).filter(
        ([name]) => name !== "credentialHash" && name !== "previousCredentialHash",
      ),
    ) as Omit<typeof runnerColumns, "credentialHash" | "previousCredentialHash">;
    const nodes = selectedIds.length
      ? (
          await this.handle.db
            .select(safeColumns)
            .from(pgRunners)
            .where(inArray(pgRunners.id, selectedIds))
            .orderBy(pgRunners.id)
        ).map((row) => mapStoredRunner(row, offlineBefore))
      : [];
    const reservations = selectedIds.length
      ? (
          await this.handle.db.execute<RunnerReservationRow>(
            runnerReservationsQuery(batchId, selectedIds),
          )
        ).rows
      : [];
    const projectCounts = await this.handle.db.execute<{ value: string | number }>(
      projectReservationsQuery(metadata.projectId),
    );
    return concurrencySnapshot(
      metadata,
      counts,
      nodes,
      reservations,
      Number(projectCounts.rows[0]?.value ?? 0),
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
        : await this.handle.db
            .select()
            .from(pgExecutionRuns)
            .where(
              and(
                eq(pgExecutionRuns.batchId, batchId),
                eq(pgExecutionRuns.status, "queued"),
                eq(pgExecutionRuns.heldRound, 0),
              ),
            )
            .orderBy(executionDispatchOrderExpression(pgExecutionRuns), pgExecutionRuns.id)
            .limit(Math.min(SCHEDULING_RUN_WINDOW_SIZE, Math.max(1, maximumQueuedRuns)));
    const queuedRunIds = queuedRows.map((run) => run.id);
    const attemptRows = [];
    for (const ids of batchesOf(queuedRunIds, RELATIONAL_ID_QUERY_BATCH_SIZE)) {
      attemptRows.push(
        ...(await this.handle.db
          .select()
          .from(pgRunAttempts)
          .where(inArray(pgRunAttempts.executionRunId, ids))),
      );
    }
    const runnerRows =
      batch.selectedRunnerIds.length === 0
        ? []
        : await this.handle.db
            .select()
            .from(pgRunners)
            .where(inArray(pgRunners.id, batch.selectedRunnerIds));
    const [reservations, activeProjectRuns] = await Promise.all([
      this.activeReservations(batch.selectedRunnerIds),
      this.handle.pool.query<{ count: string }>(
        `SELECT count(*) AS count FROM run_attempts a
         JOIN execution_runs r ON r.id=a.execution_run_id
         JOIN run_batches b ON b.id=r.batch_id
         WHERE b.project_id=$1
           AND b.status IN ('queued','dispatching','scheduled','running')
           AND r.status IN ('assigned','running')
           AND a.status IN ('assigned','running')`,
        [batch.projectId],
      ),
    ]);
    const retryContextValue = await retryContext(this.handle, batch);
    const [runtimeRow] = await this.handle.db
      .select({
        adapterRuntimeJson: pgRunBatches.adapterRuntimeJson,
        overlappingConcurrency: sql<
          number | null
        >`${sql.raw(overlappingRoundConcurrencySql("postgres", "run_batches"))}`.mapWith(Number),
      })
      .from(pgRunBatches)
      .where(eq(pgRunBatches.id, batchId))
      .limit(1);
    const adapterRuntime = parseProjectAdapterRuntime(runtimeRow?.adapterRuntimeJson ?? null);
    if (adapterRuntime && queuedRows.some((run) => run.caseType === "ddt")) {
      adapterRuntime.requiresDdtCaseId = true;
    }
    const [retryConcurrencyStateRow] = await this.handle.db
      .select()
      .from(pgRunBatchRetryConcurrencyStates)
      .where(eq(pgRunBatchRetryConcurrencyStates.batchId, batchId))
      .limit(1);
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
        ? await previousCaseLogRunnerId(
            this.handle,
            batch.parentBatchId,
            batch.sourceExecutionRunId,
          )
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
      projectActiveRuns: Number(activeProjectRuns.rows[0]?.count ?? 0),
      ...(runtimeRow?.overlappingConcurrency == null
        ? {}
        : { overlappingRoundConcurrency: runtimeRow.overlappingConcurrency }),
      ...(retryConcurrencyStateRow
        ? { retryConcurrencyState: retryConcurrencyStateFromRow(retryConcurrencyStateRow) }
        : {}),
      retryContext: retryContextValue,
    };
  }

  async activateRetryConcurrency(
    input: Parameters<RunBatchRepository["activateRetryConcurrency"]>[0],
  ): Promise<RetryConcurrencyState | null> {
    await this.ready();
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const [batch] = await transaction
        .select({ currentRound: pgRunBatches.currentRound, policyJson: pgRunBatches.policyJson })
        .from(pgRunBatches)
        .where(eq(pgRunBatches.id, input.batchId))
        .for("no key update");
      if (!batch) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
      const [storedRow] = await transaction
        .select()
        .from(pgRunBatchRetryConcurrencyStates)
        .where(eq(pgRunBatchRetryConcurrencyStates.batchId, input.batchId))
        .limit(1);
      const storedState = storedRow ? retryConcurrencyStateFromRow(storedRow) : undefined;
      const activation = retryConcurrencyActivationDecision(storedState, batch.currentRound, input);
      if (activation.outcome === "stale") return null;
      if (activation.outcome === "unchanged") return activation.state;
      assertRetryConcurrencyTransition(
        batchPolicy(batch.policyJson),
        input.executionRound,
        input.state,
      );
      await transaction
        .insert(pgRunBatchRetryConcurrencyStates)
        .values({ batchId: input.batchId, ...input.state, updatedAt: input.updatedAt })
        .onConflictDoUpdate({
          target: pgRunBatchRetryConcurrencyStates.batchId,
          set: { ...input.state, updatedAt: input.updatedAt },
        });
      return input.state;
    });
  }

  async recordRoundConcurrency(
    input: Parameters<RunBatchRepository["recordRoundConcurrency"]>[0],
  ): Promise<"created" | "existing"> {
    await this.ready();
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const [existing] = await transaction
        .select({
          batchId: pgRunBatchRoundConcurrencies.batchId,
          concurrency: pgRunBatchRoundConcurrencies.concurrency,
          source: pgRunBatchRoundConcurrencies.source,
          ruleId: pgRunBatchRoundConcurrencies.ruleId,
        })
        .from(pgRunBatchRoundConcurrencies)
        .where(
          and(
            eq(pgRunBatchRoundConcurrencies.batchId, input.batchId),
            eq(pgRunBatchRoundConcurrencies.executionRound, input.round),
          ),
        )
        .for("update");
      if (existing) {
        if (input.transitionEvent && !sameRoundConcurrencyTransition(existing, input)) {
          await transaction
            .update(pgRunBatchRoundConcurrencies)
            .set({
              concurrency: input.concurrency,
              source: "rule_transition",
              ruleId: input.ruleId,
              previousConcurrency: input.previousConcurrency,
              recordedAt: input.recordedAt,
            })
            .where(
              and(
                eq(pgRunBatchRoundConcurrencies.batchId, input.batchId),
                eq(pgRunBatchRoundConcurrencies.executionRound, input.round),
              ),
            );
          await transaction.execute(sql`
            INSERT INTO scheduling_events
              (id, batch_id, event_type, message, payload_json, recorded_at)
            VALUES
              (${input.transitionEvent.id}, ${input.batchId},
               'retry_concurrency_changed', ${input.transitionEvent.message},
               ${JSON.stringify(input.transitionEvent.payload)}::jsonb, ${input.recordedAt})
            ON CONFLICT (id) DO NOTHING
          `);
        }
        return "existing";
      }
      const inserted = await transaction
        .insert(pgRunBatchRoundConcurrencies)
        .values({
          batchId: input.batchId,
          executionRound: input.round,
          concurrency: input.concurrency,
          source: input.source,
          ruleId: input.ruleId,
          previousConcurrency: input.previousConcurrency,
          recordedAt: input.recordedAt,
        })
        .onConflictDoNothing()
        .returning({ batchId: pgRunBatchRoundConcurrencies.batchId });
      if (inserted.length === 0) {
        const [concurrent] = await transaction
          .select({
            concurrency: pgRunBatchRoundConcurrencies.concurrency,
            source: pgRunBatchRoundConcurrencies.source,
            ruleId: pgRunBatchRoundConcurrencies.ruleId,
          })
          .from(pgRunBatchRoundConcurrencies)
          .where(
            and(
              eq(pgRunBatchRoundConcurrencies.batchId, input.batchId),
              eq(pgRunBatchRoundConcurrencies.executionRound, input.round),
            ),
          )
          .limit(1);
        if (
          input.transitionEvent &&
          concurrent &&
          !sameRoundConcurrencyTransition(concurrent, input)
        ) {
          await transaction
            .update(pgRunBatchRoundConcurrencies)
            .set({
              concurrency: input.concurrency,
              source: "rule_transition",
              ruleId: input.ruleId,
              previousConcurrency: input.previousConcurrency,
              recordedAt: input.recordedAt,
            })
            .where(
              and(
                eq(pgRunBatchRoundConcurrencies.batchId, input.batchId),
                eq(pgRunBatchRoundConcurrencies.executionRound, input.round),
              ),
            );
          await transaction.execute(sql`
            INSERT INTO scheduling_events
              (id, batch_id, event_type, message, payload_json, recorded_at)
            VALUES
              (${input.transitionEvent.id}, ${input.batchId},
               'retry_concurrency_changed', ${input.transitionEvent.message},
               ${JSON.stringify(input.transitionEvent.payload)}::jsonb, ${input.recordedAt})
            ON CONFLICT (id) DO NOTHING
          `);
        }
        return "existing";
      }
      if (input.transitionEvent) {
        await transaction.execute(sql`
          INSERT INTO scheduling_events
            (id, batch_id, event_type, message, payload_json, recorded_at)
          VALUES
            (${input.transitionEvent.id}, ${input.batchId},
             'retry_concurrency_changed', ${input.transitionEvent.message},
             ${JSON.stringify(input.transitionEvent.payload)}::jsonb, ${input.recordedAt})
        `);
      }
      return "created";
    });
  }

  async prepareSchedulingRound(batchId: string, now: string): Promise<void> {
    await this.ready();
    const pending = (
      await this.handle.pool.query(
        `SELECT 1 FROM run_batches b WHERE id=$1
      AND retry_mode='round' AND status IN ('queued','dispatching','scheduled','running') AND pause_requested_at IS NULL AND cancel_requested_at IS NULL
      AND ${recoverableRoundTailSql("postgres", "b")}`,
        [batchId],
      )
    ).rows[0];
    if (!pending) return;
    await runPostgresTransaction(this.handle, (client) =>
      advancePostgresSchedulingRound(client, batchId, now),
    );
  }

  async hasSchedulableRuns(batchId: string): Promise<boolean> {
    await this.ready();
    const result = await this.handle.pool.query<{ value: boolean }>(
      `SELECT EXISTS(
         SELECT 1 FROM execution_runs
         WHERE batch_id = $1 AND status = 'queued' AND held_round = 0
           AND EXISTS (SELECT 1 FROM run_batches b WHERE b.id=execution_runs.batch_id AND b.pause_requested_at IS NULL AND b.cancel_requested_at IS NULL)
       ) AS value`,
      [batchId],
    );
    return Boolean(result.rows[0]?.value);
  }

  async reserveAssignments(
    input: ReserveSchedulingAssignmentsInput,
  ): Promise<ReserveAssignmentsOutcome> {
    await this.ready();
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      // Wait for the shared quota before owning a batch. Otherwise another
      // task's reservation also blocks this batch's claim, completion and pause.
      // NO KEY UPDATE still serializes quota writers while allowing foreign-key
      // references from task creation, audit events and background snapshots.
      const project = await transaction.execute<{ id: string }>(sql`
        SELECT p.id FROM projects p JOIN run_batches b ON b.project_id=p.id
        WHERE b.id=${input.batchId} FOR NO KEY UPDATE OF p
      `);
      if (project.rows.length === 0)
        throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
      const [lockedBatch] = await transaction
        .select({
          projectId: pgRunBatches.projectId,
          currentRound: pgRunBatches.currentRound,
          policyJson: pgRunBatches.policyJson,
          adapterRuntimeJson: pgRunBatches.adapterRuntimeJson,
          terminationRequestedAt: pgRunBatches.cancelRequestedAt,
          pauseRequestedAt: pgRunBatches.pauseRequestedAt,
          environmentJson: pgRunBatches.environmentJson,
          secretBindingsJson: pgRunBatches.secretBindingsJson,
          priority: pgRunBatches.priority,
          claimTimeoutMs: pgRunBatches.claimTimeoutMs,
          executionTimeoutMs: pgRunBatches.executionTimeoutMs,
          uploadTimeoutMs: pgRunBatches.uploadTimeoutMs,
        })
        .from(pgRunBatches)
        .where(eq(pgRunBatches.id, input.batchId))
        .for("no key update");
      if (!lockedBatch) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
      if (lockedBatch.terminationRequestedAt || lockedBatch.pauseRequestedAt)
        return { reserved: 0, acceptedAttemptIds: [] };
      if (
        input.expectedCurrentRound !== undefined &&
        input.expectedCurrentRound !== lockedBatch.currentRound
      )
        return { reserved: 0, acceptedAttemptIds: [] };
      const [projectActive, batchActive] = await Promise.all([
        transaction
          .select({ value: count() })
          .from(pgRunAttempts)
          .innerJoin(pgExecutionRuns, eq(pgExecutionRuns.id, pgRunAttempts.executionRunId))
          .innerJoin(pgRunBatches, eq(pgRunBatches.id, pgExecutionRuns.batchId))
          .where(
            and(
              eq(pgRunBatches.projectId, lockedBatch.projectId),
              inArray(pgRunBatches.status, [...activeBatchStatuses]),
              inArray(pgExecutionRuns.status, [...activeAttemptStatuses]),
              inArray(pgRunAttempts.status, [...activeAttemptStatuses]),
            ),
          ),
        transaction
          .select({ value: count() })
          .from(pgRunAttempts)
          .innerJoin(pgExecutionRuns, eq(pgExecutionRuns.id, pgRunAttempts.executionRunId))
          .innerJoin(pgRunBatches, eq(pgRunBatches.id, pgExecutionRuns.batchId))
          .where(
            and(
              eq(pgExecutionRuns.batchId, input.batchId),
              inArray(pgRunBatches.status, [...activeBatchStatuses]),
              inArray(pgExecutionRuns.status, [...activeAttemptStatuses]),
              inArray(pgRunAttempts.status, [...activeAttemptStatuses]),
            ),
          ),
      ]);
      let remainingProjectSlots = Math.max(
        0,
        (input.projectMaximumConcurrency ?? Number.MAX_SAFE_INTEGER) -
          Number(projectActive[0]?.value ?? 0),
      );
      const policy = batchPolicy(lockedBatch.policyJson);
      const [concurrencyLimit] = await transaction
        .select({
          concurrency:
            sql<number>`${sql.raw(batchConcurrencyLimitSql("postgres", "run_batches"))}`.mapWith(
              Number,
            ),
        })
        .from(pgRunBatches)
        .where(eq(pgRunBatches.id, input.batchId))
        .limit(1);
      const batchConcurrency = concurrencyLimit!.concurrency;
      const adapterRuntime = parseProjectAdapterRuntime(lockedBatch.adapterRuntimeJson);
      let remainingBatchSlots = Math.max(0, batchConcurrency - Number(batchActive[0]?.value ?? 0));
      const selectedRunnerIds = new Set(
        (
          await transaction
            .select({ runnerId: pgRunBatchRunners.runnerId })
            .from(pgRunBatchRunners)
            .where(eq(pgRunBatchRunners.batchId, input.batchId))
        ).map((row) => row.runnerId),
      );
      const decisionRunnerIds = [...new Set(input.decisions.map((decision) => decision.runnerId))]
        .filter((runnerId) => selectedRunnerIds.has(runnerId))
        .sort();
      const lockedRunners =
        decisionRunnerIds.length === 0
          ? []
          : await transaction
              .select()
              .from(pgRunners)
              .where(inArray(pgRunners.id, decisionRunnerIds))
              .orderBy(pgRunners.id)
              // Serialize capacity reservations while allowing claim/lease foreign-key checks.
              // FOR UPDATE conflicts with their KEY SHARE lock and reverses the batch lock order.
              .for("no key update");
      const runnerById = new Map(lockedRunners.map((runner) => [runner.id, runner]));
      const reservations =
        decisionRunnerIds.length === 0
          ? new Map<string, number>()
          : new Map(
              (
                await transaction
                  .select({ runnerId: pgRunAttempts.runnerId, value: count() })
                  .from(pgRunAttempts)
                  .innerJoin(pgExecutionRuns, eq(pgExecutionRuns.id, pgRunAttempts.executionRunId))
                  .innerJoin(pgRunBatches, eq(pgRunBatches.id, pgExecutionRuns.batchId))
                  .where(
                    and(
                      inArray(pgRunAttempts.runnerId, decisionRunnerIds),
                      inArray(pgRunBatches.status, [...activeBatchStatuses]),
                      inArray(pgExecutionRuns.status, [...activeAttemptStatuses]),
                      inArray(pgRunAttempts.status, [...activeAttemptStatuses]),
                    ),
                  )
                  .groupBy(pgRunAttempts.runnerId)
              ).map((row) => [row.runnerId, row.value]),
            );
      const liveAvailableSlotsByRunner = new Map(
        (input.runnerLiveCapacities ?? []).map((capacity) => [
          capacity.runnerId,
          capacity.availableSlots,
        ]),
      );

      // 决策过滤完全在内存中按序进行（槽位扣减、运行机资格与资源评估），
      // 只有被接受的决策进入后续批量写入；单事务内每类写入各一条语句。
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
        acceptedDecisions.push({ ...decision, score: evaluation.score });
        reservations.set(decision.runnerId, (reservations.get(decision.runnerId) ?? 0) + 1);
        remainingProjectSlots -= 1;
        remainingBatchSlots -= 1;
      }

      let accepted = 0;
      const acceptedAttemptIds: string[] = [];
      if (acceptedDecisions.length > 0) {
        // 批量条件迁移：仅仍排队的 run 可被分配。被并发调度轮抢先的 run 不产生
        // attempt；其槽位本轮视为已消耗（下一调度轮自愈），保证语句有界且不回滚。
        // 大批量写入用 unnest 数组参数：每行展开的 VALUES 参数会让语句绑定开销
        // 随行数线性放大（500 行实测比等量 unnest 慢一个数量级）。
        const updatedRuns = await transaction.execute<{
          id: string;
          attempt_count: number;
          execution_round: number;
          case_definition_id: string;
          execution_case_definition_id: string | null;
          case_version: number;
          class_name: string;
          parameters_json: string;
          case_type: "testng" | "ddt";
          display_name: string;
        }>(sql`
          UPDATE execution_runs run
          SET status = 'assigned',
                 cancel_requested_at = NULL,
              assigned_runner_id = decision.runner_id,
              attempt_count = run.attempt_count + 1,
              scheduling_score = decision.score,
              dispatch_order_key = decision.dispatch_order_key,
              assigned_at = ${input.scheduledAt},
              updated_at = ${input.scheduledAt}
          FROM jsonb_to_recordset(${JSON.stringify(
            acceptedDecisions.map((decision) => ({
              run_id: decision.executionRunId,
              runner_id: decision.runnerId,
              score: decision.score,
              dispatch_order_key: createExecutionDispatchOrderKey(),
            })),
          )}::jsonb) AS decision(run_id text, runner_id text, score float8, dispatch_order_key text)
          WHERE run.id = decision.run_id
            AND run.batch_id = ${input.batchId}
            AND run.status = 'queued'
            AND run.held_round = 0
            AND (run.queue_deadline_at IS NULL OR run.queue_deadline_at > ${input.scheduledAt}
              OR EXISTS (SELECT 1 FROM run_batches b WHERE b.id=run.batch_id
                AND b.queue_resumed_at::timestamptz+b.queue_timeout_ms * interval '1 millisecond' > ${input.scheduledAt}::timestamptz))
          RETURNING run.id, run.attempt_count, run.execution_round,
                    run.case_definition_id, run.case_version,
                    run.execution_case_definition_id, run.class_name, run.parameters_json,
                    run.case_type, run.display_name`);
        const updatedRunById = new Map(updatedRuns.rows.map((row) => [row.id, row]));
        const reservedDecisions = acceptedDecisions.filter((decision) =>
          updatedRunById.has(decision.executionRunId),
        );
        if (reservedDecisions.length > 0) {
          // 一次性预取全部用例版本的来源 JAR，避免逐决策查询。
          const uniqueCaseVersions = [
            ...new Map(
              reservedDecisions.map((decision) => {
                const run = updatedRunById.get(decision.executionRunId)!;
                return [
                  `${run.execution_case_definition_id ?? run.case_definition_id}:${run.case_version}`,
                  {
                    caseDefinitionId: run.execution_case_definition_id ?? run.case_definition_id,
                    caseVersion: run.case_version,
                  },
                ] as const;
              }),
            ).values(),
          ];
          const sources = await transaction.execute<{
            case_definition_id: string;
            version: number;
            id: string;
            sha256: string;
            size_bytes: string | number;
            project_id: string;
            project_version_id: string | null;
            test_stage_id: string | null;
          }>(sql`
            SELECT cv.case_definition_id, cv.version, cs.id, cs.sha256, cs.size_bytes,
                   cd.project_id, cd.project_version_id, cd.test_stage_id
            FROM case_versions cv
            JOIN case_sources cs ON cs.id = cv.source_id
            JOIN case_definitions cd ON cd.id = cv.case_definition_id
            JOIN jsonb_to_recordset(${JSON.stringify(
              uniqueCaseVersions.map((pair) => ({
                case_definition_id: pair.caseDefinitionId,
                version: pair.caseVersion,
              })),
            )}::jsonb) AS pairs(case_definition_id text, version integer)
              ON cv.case_definition_id = pairs.case_definition_id
             AND cv.version = pairs.version`);
          const sourceByCase = new Map(
            sources.rows.map((row) => [
              `${row.case_definition_id}:${row.version}`,
              {
                id: row.id,
                sha256: row.sha256,
                sizeBytes: Number(row.size_bytes),
                ddtScope:
                  row.project_version_id && row.test_stage_id
                    ? {
                        projectId: row.project_id,
                        projectVersionId: row.project_version_id,
                        testStageId: row.test_stage_id,
                      }
                    : undefined,
              },
            ]),
          );
          const attemptRows = [];
          const assignmentRows = [];
          for (const decision of reservedDecisions) {
            const run = updatedRunById.get(decision.executionRunId)!;
            const source = sourceByCase.get(
              `${run.execution_case_definition_id ?? run.case_definition_id}:${run.case_version}`,
            );
            if (!source) throw new Error("Cannot schedule a case without its source JAR.");
            attemptRows.push({
              id: decision.attemptId,
              executionRunId: decision.executionRunId,
              runnerId: decision.runnerId,
              attemptNumber: run.attempt_count,
              executionRound: run.execution_round,
              status: "assigned" as const,
              schedulingScore: decision.score,
              createdAt: input.scheduledAt,
            });
            assignmentRows.push({
              id: decision.assignmentId,
              attemptId: decision.attemptId,
              executionRunId: decision.executionRunId,
              batchId: input.batchId,
              runnerId: decision.runnerId,
              status: "pending" as const,
              priority: lockedBatch.priority,
              executionSpecJson: JSON.stringify(
                executionSpec({
                  attemptId: decision.attemptId,
                  executionRunId: decision.executionRunId,
                  attemptNumber: run.attempt_count,
                  batchId: input.batchId,
                  className: run.class_name,
                  parameters: stringRecord(run.parameters_json),
                  source,
                  ...(run.case_type === "ddt" && source.ddtScope
                    ? { ddtScope: source.ddtScope }
                    : {}),
                  ...(run.case_type === "ddt" ? { caseId: run.display_name } : {}),
                  ...(adapterRuntime ? { adapterRuntime } : {}),
                  environment: environmentVariables(lockedBatch.environmentJson),
                  secretBindings: secretBindings(lockedBatch.secretBindingsJson),
                  executionTimeoutMs: lockedBatch.executionTimeoutMs,
                  ...(input.logSilenceTimeoutMs
                    ? { logSilenceTimeoutMs: input.logSilenceTimeoutMs }
                    : {}),
                  uploadTimeoutMs: lockedBatch.uploadTimeoutMs,
                  caseTimeoutSeconds: this.caseExecutionTimeoutSeconds,
                  ...(policy ? { policy } : {}),
                }),
              ),
              availableAt: input.scheduledAt,
              claimDeadlineAt: addMilliseconds(input.scheduledAt, lockedBatch.claimTimeoutMs),
              createdAt: input.scheduledAt,
              updatedAt: input.scheduledAt,
            });
          }
          for (const rows of batchesOf(attemptRows, POSTGRES_WRITE_BATCH_SIZE)) {
            await transaction.execute(sql`
              INSERT INTO run_attempts
                (id, execution_run_id, runner_id, attempt_number, execution_round, status,
                 scheduling_score, created_at)
              SELECT s.id, s.execution_run_id, s.runner_id, s.attempt_number,
                     s.execution_round, 'assigned', s.scheduling_score, ${input.scheduledAt}
              FROM jsonb_to_recordset(${JSON.stringify(
                rows.map((row) => ({
                  id: row.id,
                  execution_run_id: row.executionRunId,
                  runner_id: row.runnerId,
                  attempt_number: row.attemptNumber,
                  execution_round: row.executionRound,
                  scheduling_score: row.schedulingScore,
                })),
              )}::jsonb)
                     AS s(id text, execution_run_id text, runner_id text, attempt_number integer,
                          execution_round integer, scheduling_score float8)`);
          }
          for (const rows of batchesOf(assignmentRows, POSTGRES_WRITE_BATCH_SIZE)) {
            await transaction.execute(sql`
              INSERT INTO assignments
                (id, attempt_id, execution_run_id, batch_id, runner_id, status, priority,
                 execution_spec_json, available_at, claim_deadline_at, created_at, updated_at)
              SELECT s.id, s.attempt_id, s.execution_run_id, ${input.batchId}, s.runner_id,
                     'pending', s.priority, s.execution_spec_json, ${input.scheduledAt},
                     ${addMilliseconds(input.scheduledAt, lockedBatch.claimTimeoutMs)},
                     ${input.scheduledAt}, ${input.scheduledAt}
              FROM jsonb_to_recordset(${JSON.stringify(
                rows.map((row) => ({
                  id: row.id,
                  attempt_id: row.attemptId,
                  execution_run_id: row.executionRunId,
                  runner_id: row.runnerId,
                  priority: row.priority,
                  execution_spec_json: row.executionSpecJson,
                })),
              )}::jsonb)
                     AS s(id text, attempt_id text, execution_run_id text, runner_id text,
                          priority integer, execution_spec_json text)`);
          }
          accepted = reservedDecisions.length;
          acceptedAttemptIds.push(...reservedDecisions.map((decision) => decision.attemptId));
        }
      }

      const counts = await transaction
        .select({ status: pgExecutionRuns.status, value: count() })
        .from(pgExecutionRuns)
        .where(eq(pgExecutionRuns.batchId, input.batchId))
        .groupBy(pgExecutionRuns.status);
      const byStatus = new Map(counts.map((entry) => [entry.status, entry.value]));
      const queued = byStatus.get("queued") ?? 0;
      const assigned = (byStatus.get("assigned") ?? 0) + (byStatus.get("running") ?? 0);
      const status: RunBatchStatus =
        queued === 0 ? "scheduled" : assigned > 0 ? "dispatching" : "queued";
      const [batchState] = await transaction
        .select({ status: pgRunBatches.status, version: pgRunBatches.version })
        .from(pgRunBatches)
        .where(eq(pgRunBatches.id, input.batchId))
        .for("no key update");
      if (!batchState) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
      transitionRunBatch(batchState.status, status);
      const nextVersion = batchState.version + 1;
      const [updatedBatch] = await transaction
        .update(pgRunBatches)
        .set({ status, updatedAt: input.scheduledAt, version: nextVersion })
        .where(
          and(eq(pgRunBatches.id, input.batchId), eq(pgRunBatches.version, batchState.version)),
        )
        .returning({ id: pgRunBatches.id });
      if (!updatedBatch) {
        throw new DomainError("RUN_BATCH_VERSION_CONFLICT", "执行批次已被并发修改。");
      }
      if (batchState.status !== status) {
        await transaction.insert(pgRunBatchStatusEvents).values({
          id: input.eventId ?? input.decisions[0]?.assignmentId ?? input.batchId,
          batchId: input.batchId,
          fromStatus: batchState.status,
          toStatus: status,
          batchVersion: nextVersion,
          reason: "scheduling.updated",
          recordedAt: input.scheduledAt,
        });
      }
      return { reserved: accepted, acceptedAttemptIds };
    });
  }

  async appendSchedulingEvents(
    events: Parameters<RunBatchRepository["appendSchedulingEvents"]>[0],
  ): Promise<void> {
    if (events.length === 0) return;
    await this.ready();
    await retryPostgresWrite(() => insertSchedulingEventDrafts(this.handle.pool, events));
  }

  async listSchedulingEvents(
    input: Parameters<RunBatchRepository["listSchedulingEvents"]>[0],
  ): ReturnType<RunBatchRepository["listSchedulingEvents"]> {
    await this.ready();
    const limit = Math.min(Math.max(1, Math.trunc(input.limit)), 500);
    if (input.afterId !== undefined && (input.beforeId !== undefined || input.latest === true)) {
      throw new TypeError("Scheduling event cursors cannot mix forward and backward reads.");
    }
    const backwards = input.beforeId !== undefined || input.latest === true;
    const parameters: Array<string | number> = [input.batchId];
    let filters = "";
    if (input.runnerId !== undefined) {
      parameters.push(input.runnerId);
      filters += ` AND runner_id = $${parameters.length}`;
    }
    if (input.query?.trim()) {
      parameters.push(`%${escapePostgresLike(input.query.trim().toLowerCase())}%`);
      filters += ` AND LOWER(message) LIKE $${parameters.length} ESCAPE '\\'`;
    }
    if (input.afterId !== undefined) {
      // 游标用 (recorded_at, id) 元组比较定位，id 为唯一键保证边界不重复、不遗漏。
      parameters.push(input.afterId);
      filters += ` AND (recorded_at, id) > (
        SELECT recorded_at, id FROM scheduling_events WHERE id = $${parameters.length})`;
    }
    if (input.beforeId !== undefined) {
      parameters.push(input.beforeId);
      filters += ` AND (recorded_at, id) < (
        SELECT recorded_at, id FROM scheduling_events WHERE id = $${parameters.length})`;
    }
    parameters.push(limit);
    const result = await this.handle.pool.query<{
      id: string;
      batch_id: string;
      runner_id: string | null;
      execution_run_id: string | null;
      attempt_id: string | null;
      event_type: SchedulingEventType;
      message: string;
      payload_json: string | null;
      recorded_at: string;
    }>(
      `SELECT id, batch_id, runner_id, execution_run_id, attempt_id, event_type,
              message, payload_json, recorded_at
       FROM scheduling_events
       WHERE batch_id = $1${filters}
       ORDER BY recorded_at ${backwards ? "DESC" : "ASC"}, id ${backwards ? "DESC" : "ASC"}
       LIMIT $${parameters.length}`,
      parameters,
    );
    const items = result.rows.map(schedulingEventFromRow);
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

  private async ready(): Promise<void> {
    await this.handle.ready;
  }

  private async mapBatch(row: typeof pgRunBatches.$inferSelect): Promise<RunBatch> {
    const [batch] = await this.mapBatches([row]);
    if (!batch) throw new Error(`Cannot map run batch ${row.id}.`);
    return batch;
  }

  /** 列表页按绑定参数上限分批读取关联计数，查询量不再随批次数线性增长。 */
  private async mapBatches(
    rows: Array<typeof pgRunBatches.$inferSelect>,
    preloadedRunnerIds?: Map<string, string[]>,
  ): Promise<RunBatch[]> {
    if (rows.length === 0) return [];
    const batchIds = rows.map((row) => row.id);
    let runnerIdsByBatch = preloadedRunnerIds;
    if (!runnerIdsByBatch) {
      const selectedRunnerRows = (
        await Promise.all(
          batchesOf(batchIds, RELATIONAL_ID_QUERY_BATCH_SIZE).map((ids) =>
            this.handle.db
              .select({ batchId: pgRunBatchRunners.batchId, runnerId: pgRunBatchRunners.runnerId })
              .from(pgRunBatchRunners)
              .where(inArray(pgRunBatchRunners.batchId, ids))
              .orderBy(pgRunBatchRunners.batchId, pgRunBatchRunners.runnerId),
          ),
        )
      ).flat();
      runnerIdsByBatch = new Map<string, string[]>();
      for (const runner of selectedRunnerRows) {
        const ids = runnerIdsByBatch.get(runner.batchId) ?? [];
        ids.push(runner.runnerId);
        runnerIdsByBatch.set(runner.batchId, ids);
      }
    }
    const { statusRows, outcomeRows } = await this.batchRunCounts(batchIds);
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
    row: typeof pgRunBatches.$inferSelect,
    selectedRunnerIds: string[],
    byStatus: Map<string, number>,
    outcomeCount: FinalOutcomeCounts | undefined,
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
      succeededRuns: Number(outcomeCount?.succeeded ?? byStatus.get("succeeded") ?? 0),
      failedRuns: Number(outcomeCount?.failed ?? 0),
      testFailureRuns: outcomeCount?.testFailures ?? 0,
      timedOutRuns: Number(outcomeCount?.timedOut ?? 0),
      cancelledRuns: Number(outcomeCount?.cancelled ?? byStatus.get("cancelled") ?? 0),
    };
  }

  private mapBatchMetadataRow(
    row: Omit<typeof pgRunBatches.$inferSelect, "adapterRuntimeJson">,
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

  private async batchRunCounts(batchIds: readonly string[]): Promise<RunBatchCounts> {
    const rows: RunBatchCountRow[] = [];
    for (const ids of batchesOf(batchIds, RELATIONAL_ID_QUERY_BATCH_SIZE)) {
      const result = await this.handle.db.execute<RunBatchCountRow>(runBatchCountsQuery(ids));
      rows.push(...result.rows);
    }
    return mapRunBatchCounts(rows);
  }

  private async activeReservations(runnerIds: string[]): Promise<Map<string, number>> {
    if (runnerIds.length === 0) return new Map();
    return new Map(
      (
        await this.handle.db
          .select({ runnerId: pgRunAttempts.runnerId, value: count() })
          .from(pgRunAttempts)
          .innerJoin(pgExecutionRuns, eq(pgExecutionRuns.id, pgRunAttempts.executionRunId))
          .innerJoin(pgRunBatches, eq(pgRunBatches.id, pgExecutionRuns.batchId))
          .where(
            and(
              inArray(pgRunAttempts.runnerId, runnerIds),
              inArray(pgRunAttempts.status, [...activeAttemptStatuses]),
              inArray(pgExecutionRuns.status, [...activeAttemptStatuses]),
              inArray(pgRunBatches.status, [...activeBatchStatuses]),
            ),
          )
          .groupBy(pgRunAttempts.runnerId)
      ).map((row) => [row.runnerId, row.value]),
    );
  }
}

type NormalizedPostgresRoundRow = Omit<
  SqliteCompatibleRoundAggregate,
  "startedAt" | "finishedAt"
> & {
  startedAt: string | null;
  finishedAt: string | null;
};

type SqliteCompatibleRoundAggregate = {
  round: number;
  totalRuns: number;
  executed: number;
  passed: number;
  failed: number;
  timedOut: number;
  cancelled: number;
  active: number;
  startedAt: string | null;
  finishedAt: string | null;
};

function normalizePostgresRoundRow(row: PostgresRoundAggregateRow): NormalizedPostgresRoundRow {
  return {
    round: Number(row.round),
    totalRuns: Number(row.totalRuns),
    executed: Number(row.executed),
    passed: Number(row.passed),
    failed: Number(row.failed),
    timedOut: Number(row.timedOut),
    cancelled: Number(row.cancelled),
    active: Number(row.active),
    startedAt: row.startedAt ? isoTimestamp(row.startedAt) : null,
    finishedAt: row.finishedAt ? isoTimestamp(row.finishedAt) : null,
  };
}

function mapPostgresRoundSummaries(
  batch: RunBatch,
  rows: readonly NormalizedPostgresRoundRow[],
  firstPassRows: readonly { firstRound: number; count: number }[],
): RunBatchRoundSummary[] {
  let overallPassed = 0;
  const firstPassByRound = new Map(firstPassRows.map((row) => [row.firstRound, row.count]));
  return rows.map((row) => {
    overallPassed += firstPassByRound.get(row.round) ?? 0;
    const completed = row.passed + row.failed + row.timedOut + row.cancelled;
    const status = postgresRoundAggregateStatus(batch, row);
    return {
      round: row.round,
      status,
      totalRuns: row.totalRuns,
      executed: row.executed,
      passed: row.passed,
      failed: row.failed,
      timedOut: row.timedOut,
      cancelled: row.cancelled,
      notExecuted: Math.max(0, row.totalRuns - row.executed),
      roundPassRate: completed === 0 ? null : Math.round((row.passed / completed) * 100),
      overallPassed,
      overallPassRate:
        batch.totalRuns === 0 ? 0 : Math.round((overallPassed / batch.totalRuns) * 100),
      startedAt: row.startedAt,
      durationMs:
        status === "running" || !row.startedAt || !row.finishedAt
          ? null
          : Math.max(0, Date.parse(row.finishedAt) - Date.parse(row.startedAt)),
    };
  });
}

function postgresRoundAggregateStatus(
  batch: RunBatch,
  row: NormalizedPostgresRoundRow,
): RunBatchRoundSummary["status"] {
  if (row.active > 0) return "running";
  if (
    ["succeeded", "failed", "cancelled"].includes(batch.status) ||
    row.round < batch.currentRound
  ) {
    return "completed";
  }
  if (batch.retryMode === "immediate") {
    if (row.executed === 0) return "waiting";
    return row.executed < row.totalRuns ? "running" : "completed";
  }
  if (row.round > batch.currentRound || row.executed === 0) return "waiting";
  return row.executed < row.totalRuns ? "running" : "completed";
}

function postgresAllRoundsSummary(summaries: readonly RunBatchRoundSummary[]) {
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

function latestPostgresBatchActivity(
  updatedAt: string,
  rounds: readonly NormalizedPostgresRoundRow[],
  recoveries: readonly RoundRecoveryDetailRow[],
): string {
  let latest = updatedAt;
  const candidates = [
    ...rounds.map((row) => row.finishedAt),
    ...recoveries.map((recovery) => isoTimestamp(recovery.updated_at)),
  ];
  for (const candidate of candidates) {
    if (candidate && Date.parse(candidate) > Date.parse(latest)) latest = candidate;
  }
  return latest;
}

function postgresCasePageQuery(input: RunBatchCasePageQuery): {
  sqlText: string;
  parameters: unknown[];
} {
  const parameters: unknown[] = [input.batchId];
  let scopeCte: string;
  if (input.scope === "attempts") {
    scopeCte = `, scope_rows AS MATERIALIZED (
      SELECT attempt.execution_run_id,attempt.execution_round AS round,attempt.id AS attempt_id,attempt.attempt_number
      FROM run_attempts attempt JOIN batch_runs run ON run.id=attempt.execution_run_id
    )`;
  } else if (input.scope === "summary") {
    scopeCte = `, summary_attempts AS MATERIALIZED (
      SELECT DISTINCT ON (attempt.execution_run_id)
        attempt.id,attempt.execution_run_id,attempt.execution_round,attempt.attempt_number
      FROM run_attempts attempt JOIN batch_runs run ON run.id=attempt.execution_run_id
      ORDER BY attempt.execution_run_id,
        CASE WHEN COALESCE(attempt.outcome,attempt.status)='succeeded' THEN 0 ELSE 1 END,
        attempt.attempt_number DESC
    ), scope_rows AS MATERIALIZED (
      SELECT run.id AS execution_run_id,COALESCE(attempt.execution_round,1) AS round,
             attempt.id AS attempt_id,attempt.attempt_number
      FROM batch_runs run LEFT JOIN summary_attempts attempt
        ON attempt.execution_run_id=run.id
    )`;
  } else if (input.scope === "all") {
    // Most eligible run/round pairs already have an attempt. Keep those rows directly;
    // only initial/current qualifications can add a pair without an attempt.
    scopeCte = `, unattempted_qualifications AS MATERIALIZED (
      SELECT id AS execution_run_id,1 AS round FROM batch_runs
      UNION SELECT id,execution_round FROM batch_runs
    ), scope_rows AS MATERIALIZED (
      SELECT execution_run_id,execution_round AS round,id AS attempt_id,attempt_number
      FROM round_attempts
      UNION ALL
      SELECT eligible.execution_run_id,eligible.round,NULL::text,NULL::integer
      FROM unattempted_qualifications eligible
      WHERE NOT EXISTS (
        SELECT 1 FROM round_attempts attempt
        WHERE attempt.execution_run_id=eligible.execution_run_id
          AND attempt.execution_round=eligible.round
      )
    )`;
  } else {
    const roundPlaceholder = pushPostgresParameter(parameters, input.scope);
    scopeCte = `, scope_rows AS MATERIALIZED (
      SELECT eligible.execution_run_id,eligible.round,attempt.id AS attempt_id,attempt.attempt_number
      FROM eligible_runs eligible LEFT JOIN round_attempts attempt
        ON attempt.execution_run_id=eligible.execution_run_id
       AND attempt.execution_round=eligible.round
      WHERE eligible.round=${roundPlaceholder}
    )`;
  }
  const where: string[] = [];
  if (input.runnerId)
    where.push(`attempt.runner_id=${pushPostgresParameter(parameters, input.runnerId)}`);
  if (input.executionRound)
    where.push(`scope.round=${pushPostgresParameter(parameters, input.executionRound)}`);
  if (input.status === "pending") where.push("scope.attempt_id IS NULL");
  else if (input.status) {
    where.push(
      `${input.scope === "attempts" ? "COALESCE(attempt.outcome,attempt.status)" : "attempt.status"}=${pushPostgresParameter(parameters, input.status)}`,
    );
  }
  if (input.query?.trim()) {
    where.push(
      `LOWER(run.display_name || ' ' || run.class_name) LIKE ${pushPostgresParameter(parameters, `%${escapePostgresLike(input.query.trim().toLowerCase())}%`)} ESCAPE '\\'`,
    );
  }
  const direction = input.direction === "desc" ? "DESC" : "ASC";
  const ordered = (expression: string, order: "ASC" | "DESC" = direction) => ({
    expression,
    order,
  });
  const sortColumns = {
    none: [
      ordered("run.created_at", "ASC"),
      ordered("run.id", "ASC"),
      ordered("scope.round", "ASC"),
    ],
    name: [ordered(EXECUTION_CASE_IDENTITY_SORT_SQL), ordered("run.id"), ordered("scope.round")],
    status: [
      ordered(`CASE COALESCE(attempt.status,'pending')
        WHEN 'succeeded' THEN 0 WHEN 'failed' THEN 1 WHEN 'timed_out' THEN 2
        WHEN 'cancelled' THEN 3 WHEN 'running' THEN 4 WHEN 'assigned' THEN 5 ELSE 6 END`),
      ordered(`CASE WHEN attempt.status='failed'
        THEN COALESCE(NULLIF(TRIM(attempt.result_summary),''),attempt.result_code,'')
        ELSE '' END`),
      ordered("run.display_name"),
      ordered("run.id"),
      ordered("scope.round"),
    ],
    runner: [
      ordered("COALESCE(attempt.runner_id,run.assigned_runner_id,'')"),
      ordered("run.display_name"),
    ],
    duration: [
      ordered("CASE WHEN attempt.duration_ms IS NULL THEN 1 ELSE 0 END", "ASC"),
      ordered("attempt.duration_ms"),
      ordered("run.display_name"),
    ],
  }[input.sort];
  const usesAttemptFields = !!(
    input.runnerId ||
    (input.status && input.status !== "pending") ||
    ["status", "runner", "duration"].includes(input.sort)
  );
  const limit = pushPostgresParameter(parameters, input.limit);
  const offset = pushPostgresParameter(parameters, input.offset);
  return {
    // Materialize compact filtered keys before ordering. Otherwise an index-ordered LIMIT
    // can choose nested rescans even though COUNT OVER requires consuming every scoped row.
    sqlText: `${POSTGRES_BATCH_ROUND_CTES}${scopeCte}, filtered_keys AS MATERIALIZED (
      SELECT scope.execution_run_id AS "runId",scope.attempt_id AS "attemptId",scope.round,
        scope.attempt_number,
        ${sortColumns.map((column, index) => `${column.expression} AS sort_${index}`).join(",")}
      FROM scope_rows scope JOIN execution_runs run
        ON run.id=scope.execution_run_id AND run.batch_id=$1
      ${usesAttemptFields ? "LEFT JOIN run_attempts attempt ON attempt.id=scope.attempt_id" : ""}
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
    )
      SELECT "runId","attemptId",round,COUNT(*) OVER () AS total FROM filtered_keys
      ORDER BY ${sortColumns.map((column, index) => `sort_${index} ${column.order}`).join(",")},
        attempt_number ASC LIMIT ${limit} OFFSET ${offset}`,

    parameters,
  };
}

function pushPostgresParameter(parameters: unknown[], value: unknown): string {
  parameters.push(value);
  return `$${parameters.length}`;
}

function escapePostgresLike(value: string): string {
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
    ...(row.activated_at === null ? {} : { activatedAt: isoTimestamp(row.activated_at) }),
    ...(row.started_at === null ? {} : { startedAt: isoTimestamp(row.started_at) }),
    ...(row.finished_at === null ? {} : { finishedAt: isoTimestamp(row.finished_at) }),
    ...(row.build_result === null ? {} : { buildResult: row.build_result }),
    ...(row.error_message === null ? {} : { errorMessage: row.error_message }),
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at),
  };
}

function toRoundConcurrency(
  row: typeof pgRunBatchRoundConcurrencies.$inferSelect,
): RunBatchRoundConcurrency {
  return {
    round: row.executionRound,
    concurrency: row.concurrency,
    source: row.source,
    ...(row.ruleId ? { ruleId: row.ruleId } : {}),
    ...(row.previousConcurrency === null ? {} : { previousConcurrency: row.previousConcurrency }),
    recordedAt: isoTimestamp(row.recordedAt),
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

function isoTimestamp(value: DatabaseTimestamp): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toRunBatchStatusEvent(
  row: typeof pgRunBatchStatusEvents.$inferSelect,
): RunBatchStatusEvent {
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

async function retryContext(
  handle: PostgresDatabaseHandle,
  batch: RunBatch,
): Promise<NonNullable<SchedulingSnapshot["retryContext"]>> {
  const remainingResult = await handle.pool.query<{ value: string }>(
    `SELECT COUNT(*) AS value FROM execution_runs
     WHERE batch_id = $1 AND (
       status IN ('assigned', 'running') OR (status = 'queued' AND held_round = 0)
     )`,
    [batch.id],
  );
  const remainingRuns = Number(remainingResult.rows[0]?.value ?? 0);
  if (batch.currentRound <= 1) {
    return { executionRound: batch.currentRound, previousRoundPassRate: null, remainingRuns };
  }
  const previousResult = await handle.pool.query<{ passed: string; completed: string }>(
    `SELECT
       COUNT(*) FILTER (WHERE a.status = 'succeeded') AS passed,
       COUNT(*) FILTER (WHERE a.status IN ('succeeded','failed','timed_out','cancelled')) AS completed
     FROM run_attempts a JOIN execution_runs r ON r.id = a.execution_run_id
     WHERE r.batch_id = $1 AND a.execution_round = $2
       AND a.attempt_number = (
         SELECT MAX(latest.attempt_number) FROM run_attempts latest
         WHERE latest.execution_run_id = a.execution_run_id
           AND latest.execution_round = a.execution_round
       )`,
    [batch.id, batch.currentRound - 1],
  );
  const previous = previousResult.rows[0];
  const completed = Number(previous?.completed ?? 0);
  return {
    executionRound: batch.currentRound,
    previousRoundPassRate:
      completed === 0 ? null : Math.round((Number(previous?.passed ?? 0) / completed) * 100),
    remainingRuns,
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
  // 产物开关属于批次策略快照；Full worker 不再用启动时配置二次覆盖它。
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

async function postgresProjectAdapterRuntime(
  handle: PostgresDatabaseHandle,
  projectId: string,
  adapter: CreateRunBatchRecord["adapter"],
  runs: CreateRunBatchRecord["runs"],
  projectVersionId?: string,
): Promise<ProjectAdapterRuntime | undefined> {
  if (!hasTaskAdapterSettings(adapter)) return undefined;
  const [configuration] = await handle.db
    .select()
    .from(pgProjectAdapterConfigurations)
    .where(eq(pgProjectAdapterConfigurations.projectId, projectId))
    .limit(1);
  const [versionConfiguration] = projectVersionId
    ? await handle.db
        .select()
        .from(pgProjectVersionRuntimeAssets)
        .where(
          and(
            eq(pgProjectVersionRuntimeAssets.projectVersionId, projectVersionId),
            eq(pgProjectVersionRuntimeAssets.projectId, projectId),
          ),
        )
        .limit(1)
    : [];
  const selectedJdkId = projectVersionId
    ? versionConfiguration?.jdkAssetId
    : configuration?.jdkAssetId;
  const selectedJarBundleId = projectVersionId
    ? versionConfiguration?.jarBundleAssetId
    : configuration?.jarBundleAssetId;
  const assetIds = [selectedJdkId, selectedJarBundleId].filter((assetId): assetId is string =>
    Boolean(assetId),
  );
  const assets = assetIds.length
    ? await handle.db
        .select()
        .from(pgProjectRuntimeAssets)
        .where(
          and(
            eq(pgProjectRuntimeAssets.projectId, projectId),
            inArray(pgProjectRuntimeAssets.id, assetIds),
          ),
        )
    : [];
  const assetSnapshot = (assetId: string | null): RuntimeAssetSnapshot | undefined => {
    const asset = assets.find((candidate) => candidate.id === assetId);
    return asset
      ? {
          id: asset.id,
          sourceType: asset.sourceType,
          ...(asset.url ? { url: asset.url } : {}),
          sha256: asset.sha256,
          sizeBytes: asset.sizeBytes,
          archiveFormat: asset.archiveFormat,
          createdAt: asset.createdAt,
        }
      : undefined;
  };
  const jdk = assetSnapshot(selectedJdkId ?? null);
  const jarBundle = assetSnapshot(selectedJarBundleId ?? null);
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

async function sourceCaseLogAdapterEnvironmentAddress(
  handle: PostgresDatabaseHandle,
  parentBatchId: string,
  sourceExecutionRunId: string,
  sourceRuntime: ProjectAdapterRuntime,
): Promise<string | undefined> {
  const actualAssignment = await handle.db.execute<{ executionSpecJson: string }>(
    sourceCaseLogAssignmentQuery(parentBatchId, sourceExecutionRunId),
  );
  const actualAddress = actualAssignment.rows[0]
    ? adapterEnvironmentAddressFromExecutionSpec(actualAssignment.rows[0].executionSpecJson)
    : undefined;
  if (actualAddress) return actualAddress;

  const latestSourceAttempt = await handle.pool.query<{ attemptNumber: number }>(
    `SELECT attempt_number AS "attemptNumber" FROM run_attempts
     WHERE execution_run_id = $1
     ORDER BY attempt_number DESC, created_at DESC, id DESC LIMIT 1`,
    [sourceExecutionRunId],
  );
  return latestSourceAttempt.rows[0]
    ? adapterEnvironmentAddress(
        sourceRuntime,
        sourceExecutionRunId,
        latestSourceAttempt.rows[0].attemptNumber,
      )
    : sourceRuntime.environmentAddressByRunId[sourceExecutionRunId];
}

async function previousCaseLogRunnerId(
  handle: PostgresDatabaseHandle,
  parentBatchId: string,
  sourceExecutionRunId: string,
): Promise<string | undefined> {
  const result = await handle.db.execute<{ runnerId: string }>(
    previousCaseLogRunnerQuery(parentBatchId, sourceExecutionRunId),
  );
  return result.rows[0]?.runnerId;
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

function toExecutionRun(row: typeof pgExecutionRuns.$inferSelect): ExecutionRun {
  return {
    id: row.id,
    batchId: row.batchId,
    caseDefinitionId: row.caseDefinitionId,
    caseVersion: row.caseVersion,
    displayName: row.displayName,
    className: row.className,
    caseType: row.caseType,
    ...(row.ddtSrNum ? { ddtSrNum: row.ddtSrNum } : {}),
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

function toRunAttempt(row: typeof pgRunAttempts.$inferSelect): RunAttempt {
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
