import type {
  CaseSuiteChangedMember,
  CaseSuiteLockEditorAccount,
  CaseSuiteMemberChange,
  CaseSuiteMemberKind,
} from "@autoforge/contracts";
import type { CaseSuiteMarkerWrite } from "@autoforge/application";
import {
  changedSuiteMarkerTargets,
  copySuiteMemberMarkers,
  markerMember,
  membershipPage,
  recordSuiteMemberChange,
  recordSuiteMarkerChanges,
  suiteMarkerMembersQuery,
  suiteMarkerTargetQuery,
  suiteMemberChangeItemsQuery,
  suiteMemberChangesQuery,
  writeSuiteMarkers,
  type StoredMarkerMember,
  type SuiteMarkerTarget,
} from "./case-suite-membership";
import {
  listRejectedContactsQuery,
  recordRejectedContactQuery,
} from "./runner-rejected-contact-query";
import { runnerRejectedContactsPageSchema, type RunnerRejectedContact } from "@autoforge/contracts";
import { runnerPurgeValues } from "./runner-purge";
import {
  rerunArchiveCandidates,
  busyRerunCount,
  RERUN_ARCHIVE_PAGE_SIZE,
  activeSuiteBatchQuery,
} from "./rerun-suite-archive";
import { auditEventRow } from "./audit-event-row";
import { pgAuditEvents } from "./postgres-schema";
import {
  ddtClearSuiteCandidate,
  ddtClearSuiteMembers,
  ddtClearAudit,
  ddtClearInvalidate,
} from "./ddt-scope-clear";
import {
  failureSuiteMemberQuery,
  failureCopyValidationQuery,
  assertFailureCopyValidation,
  type FailureCopyValidation,
} from "./failure-case-suite-members";
import {
  toFailureCaseSuiteSource,
  failureSuiteRecoveryQuery,
  type FailureCaseSuiteRecovery,
} from "./failure-case-suite-source";
import {
  failureCaseSuiteNamePageQuery,
  FAILURE_CASE_SUITE_NAME_PAGE_SIZE,
  type FailureCaseSuiteNameRow,
} from "./failure-case-suite-name-query";
import type { RunnerResourceSample } from "@autoforge/domain";
import type { RunnerCaseProcessContext } from "@autoforge/contracts";
import { runnerCaseProcessQuery } from "./runner-case-process-query";
import {
  runPostgresTransaction,
  runPostgresDrizzleTransaction,
  retryPostgresWrite,
} from "./postgres-transaction";
import {
  ddtRequirementCategoryIdSql,
  ddtExecutionClassIdSql,
  freezeDdtSrExecutionClasses,
} from "./ddt-execution-sql";
import { getTableColumns } from "drizzle-orm";
import { caseSuitePinPriority } from "./case-suite-pins-query";
import {
  caseSuiteLockEditorAccountsById,
  EMPTY_CASE_SUITE_LOCK_EDITORS,
  readCaseSuiteLockEditors,
  searchCaseSuiteLockEditorAccounts,
  serializeCaseSuiteLockEditors,
  validateCaseSuiteLockEditorAccounts,
} from "./case-suite-lock-editors";
import { roundRecoveryCredentialSourcesQuery } from "./round-recovery-credential-sources-query";
import type { RoundRecoveryCredentialSource } from "@autoforge/contracts";
import type {
  CaseCatalogRepository,
  CaseActivity,
  CaseExecutionHistoryPage,
  CaseExecutionHistoryQuery,
  CaseListPage,
  CaseListQuery,
  CaseSourceVersionMerge,
  CaseSuiteExportPageQuery,
  CaseSuiteExportRow,
  CaseSuiteRepository,
  RoundRecoveryCredentialSourceQuery,
  FailureCaseSuiteNameRequest,
  FailureCaseSuiteSource,
  FailureCaseSuiteMember,
  CopyCaseSuiteRecord,
  CreateCaseSuiteRecord,
  CreateSourceComparisonRecord,
  DashboardSummary,
  ExistingSource,
  ImportCatalogRecord,
  LatestCaseRunOutcome,
  RegisterRunnerRecord,
  RunnerRepository,
  UpdateCaseSuiteRecord,
} from "@autoforge/application";
import {
  jarImportResultSchema,
  jarInspectionSchema,
  type JarImportJob,
  type TestNgClassCandidate,
} from "@autoforge/contracts";
import {
  DEFAULT_PROJECT_ID,
  DomainError,
  assertCaseSuiteActive,
  assertCaseSuiteEditable,
  assertCaseSuiteEditorListOwner,
  assertCaseSuiteRevision,
  assertCaseSuiteLockOwner,
  assertCaseSuiteCanArchive,
  assertCaseSuiteUpdateAllowed,
  FailureCaseSuiteNameSequence,
  buildCaseSuiteVersionSnapshot,
  defaultCaseSuiteExecutionPolicy,
  mergeCaseSuiteExecutionPolicy,
  type CaseSuiteExecutionPolicy,
  type CaseDefinitionWithMethods,
  type DdtScope,
  type CaseSource,
  type CaseSourceComparison,
  type CaseSourceSnapshotEntry,
  type CaseSuite,
  type CaseSuiteDetails,
  type CaseVersion,
  type CleanupJob,
  type DdtCase,
  type Runner,
  type TestMethod,
} from "@autoforge/domain";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  like,
  lt,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import type { PostgresDatabaseHandle } from "./postgres-database";
import { protectPostgresVersionForWrite } from "./project-structure-deletion";
import {
  caseExecutionHistoryPageQuery,
  mapCaseExecutionHistoryPage,
  type CaseExecutionHistoryRow,
} from "./case-execution-history";
import {
  batchesOf,
  POSTGRES_WRITE_BATCH_SIZE,
  RELATIONAL_ID_QUERY_BATCH_SIZE,
  RELATIONAL_WRITE_BATCH_SIZE,
} from "./database-batches";
import { mapStoredRunner } from "./runner-mapper";
import {
  pgAssignmentLeases,
  pgCaseDefinitions,
  pgCaseImportJobs,
  pgCaseSourceComparisons,
  pgCaseSources,
  pgCaseSuiteDdtItems,
  pgCaseSuiteItems,
  pgCaseSuiteRoundRecoveryCredentials,
  pgCaseSuites,
  pgCaseSuitePins,
  pgCaseSuiteVersions,
  pgCaseSuiteSchedules,
  pgCaseVersions,
  pgCleanupJobs,
  pgDdtCases,
  pgExecutionRuns,
  pgRunBatches,
  pgRunners,
  pgRunnerBootstrapUses,
  pgTestMethods,
} from "./postgres-schema";

function stringArray(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === "string")
    : [];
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

function safePolicy(json: string): Partial<CaseSuiteExecutionPolicy> {
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Partial<CaseSuiteExecutionPolicy>)
      : {};
  } catch {
    return {};
  }
}

function jsonArrayLength(json: string): number {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed.length : 0;
}

function toMethod(row: typeof pgTestMethods.$inferSelect): TestMethod {
  return {
    id: row.id,
    caseDefinitionId: row.caseDefinitionId,
    methodName: row.methodName,
    descriptor: row.descriptor,
    enabled: row.enabled,
    groups: stringArray(row.groupsJson),
    dependsOnMethods: stringArray(row.dependsOnMethodsJson),
    dependsOnGroups: stringArray(row.dependsOnGroupsJson),
    ...(row.description ? { description: row.description } : {}),
    ...(row.dataProvider ? { dataProvider: row.dataProvider } : {}),
    ...(row.priority === null ? {} : { priority: row.priority }),
    createdAt: row.createdAt,
  };
}

function toSource(row: Omit<typeof pgCaseSources.$inferSelect, "inspectionJson">): CaseSource {
  return {
    id: row.id,
    projectId: row.projectId,
    ...(row.projectVersionId ? { projectVersionId: row.projectVersionId } : {}),
    ...(row.testStageId ? { testStageId: row.testStageId } : {}),
    displayName: row.displayName,
    originalFileName: row.originalFileName,
    objectKey: row.objectKey,
    sha256: row.sha256,
    sizeBytes: row.sizeBytes,
    classCount: row.classCount,
    methodCount: row.methodCount,
    status: row.status,
    warningCount: jsonArrayLength(row.warningsJson),
    authoritative: row.authoritative,
    lifecycleStatus: row.lifecycleStatus,
    revision: row.revision,
    ...(row.importedBy ? { importedBy: row.importedBy } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toCaseDefinition(
  row: typeof pgCaseDefinitions.$inferSelect,
): Omit<CaseDefinitionWithMethods, "methods"> {
  return {
    id: row.id,
    projectId: row.projectId,
    ...(row.projectVersionId ? { projectVersionId: row.projectVersionId } : {}),
    ...(row.testStageId ? { testStageId: row.testStageId } : {}),
    directoryPath: row.directoryPath,
    sourceId: row.sourceId,
    className: row.className,
    packageName: row.packageName,
    displayName: row.displayName,
    description: row.description,
    tags: stringArray(row.tagsJson),
    enabled: row.enabled,
    archived: row.archived,
    groups: stringArray(row.groupsJson),
    parameters: stringRecord(row.parametersJson),
    currentVersion: row.currentVersion,
    revision: row.revision,
    ...(row.updatedBy ? { updatedBy: row.updatedBy } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toCaseVersion(row: typeof pgCaseVersions.$inferSelect): CaseVersion {
  return {
    id: row.id,
    caseDefinitionId: row.caseDefinitionId,
    sourceId: row.sourceId,
    version: row.version,
    snapshot: safeJson(row.snapshotJson),
    changeReason: row.changeReason,
    ...(row.createdBy ? { createdBy: row.createdBy } : {}),
    createdAt: row.createdAt,
  };
}

function testMethodInsertValues(input: {
  id: string;
  caseDefinitionId: string;
  method: TestNgClassCandidate["methods"][number];
  createdAt: string;
}) {
  return {
    id: input.id,
    caseDefinitionId: input.caseDefinitionId,
    methodName: input.method.methodName,
    descriptor: input.method.descriptor,
    enabled: input.method.enabled,
    annotationSource: input.method.annotationSource,
    groupsJson: JSON.stringify(input.method.groups),
    description: input.method.description ?? null,
    dataProvider: input.method.dataProvider ?? null,
    dependsOnMethodsJson: JSON.stringify(input.method.dependsOnMethods),
    dependsOnGroupsJson: JSON.stringify(input.method.dependsOnGroups),
    priority: input.method.priority ?? null,
    createdAt: input.createdAt,
  };
}

function toJarImportJob(row: typeof pgCaseImportJobs.$inferSelect): JarImportJob {
  return {
    id: row.id,
    projectId: row.projectId,
    ...(row.projectVersionId ? { projectVersionId: row.projectVersionId } : {}),
    ...(row.testStageId ? { testStageId: row.testStageId } : {}),
    fileName: row.fileName,
    sha256: row.sha256,
    sizeBytes: row.sizeBytes,
    status: row.status,
    progressPercent: row.progressPercent,
    ...(row.resultJson ? { result: jarImportResultSchema.parse(JSON.parse(row.resultJson)) } : {}),
    ...(row.errorCode ? { errorCode: row.errorCode } : {}),
    ...(row.errorSummary ? { errorSummary: row.errorSummary } : {}),
    ...(row.requestedBy ? { requestedBy: row.requestedBy } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.startedAt ? { startedAt: row.startedAt } : {}),
    ...(row.finishedAt ? { finishedAt: row.finishedAt } : {}),
  };
}

function safeJson(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}

// 单次查询的用例 ID 上限，避免参数过多。
const LATEST_RUN_BATCH_SIZE = 5000;

function toLatestRunOutcome(
  terminalOutcome: string | null,
  status: string,
): LatestCaseRunOutcome["outcome"] {
  if (
    terminalOutcome === "succeeded" ||
    terminalOutcome === "failed" ||
    terminalOutcome === "timed_out" ||
    terminalOutcome === "cancelled"
  ) {
    return terminalOutcome;
  }
  // terminal_outcome 为空时回退到终态 status。
  return status === "succeeded" || status === "cancelled" ? status : "failed";
}

function latestRunBatchesOf<T>(items: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size) {
    batches.push(items.slice(offset, offset + size));
  }
  return batches;
}

function toSuite(row: typeof pgCaseSuites.$inferSelect, caseCount: number): CaseSuite {
  return {
    id: row.id,
    ...(row.lockedBy ? { lockedBy: row.lockedBy } : {}),
    ...(row.lockedByName ? { lockedByName: row.lockedByName } : {}),
    ...(row.lockedAt ? { lockedAt: row.lockedAt } : {}),
    ...readCaseSuiteLockEditors(row.lockedBy, row.lockEditorsJson),
    isRerun: row.isRerun,
    projectId: row.projectId,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    version: row.version,
    revision: row.revision,
    status: row.status,
    enabled: row.enabled,
    policy: mergeCaseSuiteExecutionPolicy(
      defaultCaseSuiteExecutionPolicy,
      safePolicy(row.policyJson),
    ),
    caseCount,
    ...(row.createdBy ? { createdBy: row.createdBy } : {}),
    ...(row.updatedBy ? { updatedBy: row.updatedBy } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class PostgresCaseCatalogRepository implements CaseCatalogRepository {
  constructor(private readonly handle: PostgresDatabaseHandle) {}

  private async ready(): Promise<void> {
    await this.handle.ready;
  }

  async createJarImportJob(record: Parameters<CaseCatalogRepository["createJarImportJob"]>[0]) {
    await this.ready();
    await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const inserted = await transaction
        .insert(pgCaseImportJobs)
        .values({
          id: record.job.id,
          projectId: record.job.projectId,
          projectVersionId: record.job.projectVersionId,
          testStageId: record.job.testStageId,
          idempotencyKey: record.idempotencyKey,
          fileName: record.job.fileName,
          objectKey: record.objectKey,
          sha256: record.job.sha256,
          sizeBytes: record.job.sizeBytes,
          status: record.job.status,
          progressPercent: record.job.progressPercent,
          requestedBy: record.job.requestedBy,
          createdAt: record.job.createdAt,
          updatedAt: record.job.updatedAt,
        })
        .onConflictDoNothing()
        .returning({ id: pgCaseImportJobs.id });
      if (inserted.length === 0) return;
      await transaction.execute(sql`
        INSERT INTO transactional_outbox
          (message_id, run_id, attempt, schema_version, subject, payload_json,
           deduplication_key, created_at, available_at)
        VALUES
          (${record.dispatchJob.messageId}, ${record.dispatchJob.runId},
           ${record.dispatchJob.attempt}, ${record.dispatchJob.schemaVersion},
           ${"autoforge.jobs.v1.ready"}, ${JSON.stringify(record.dispatchJob)}::jsonb,
           ${record.dispatchJob.deduplicationKey}, ${record.dispatchJob.createdAt},
           ${record.dispatchJob.createdAt})
      `);
    });
    const [row] = await this.handle.db
      .select()
      .from(pgCaseImportJobs)
      .where(
        and(
          eq(pgCaseImportJobs.projectId, record.job.projectId),
          eq(pgCaseImportJobs.idempotencyKey, record.idempotencyKey),
          record.job.projectVersionId
            ? eq(pgCaseImportJobs.projectVersionId, record.job.projectVersionId)
            : isNull(pgCaseImportJobs.projectVersionId),
          record.job.testStageId
            ? eq(pgCaseImportJobs.testStageId, record.job.testStageId)
            : isNull(pgCaseImportJobs.testStageId),
        ),
      )
      .limit(1);
    if (!row) throw new Error("JAR import job was not persisted.");
    return toJarImportJob(row);
  }

  async getJarImportJob(jobId: string, projectIds?: readonly string[]) {
    await this.ready();
    if (projectIds?.length === 0) return null;
    const [row] = await this.handle.db
      .select()
      .from(pgCaseImportJobs)
      .where(
        projectIds
          ? and(
              eq(pgCaseImportJobs.id, jobId),
              inArray(pgCaseImportJobs.projectId, [...projectIds]),
            )
          : eq(pgCaseImportJobs.id, jobId),
      )
      .limit(1);
    return row ? toJarImportJob(row) : null;
  }

  async claimJarImportJob(input: Parameters<CaseCatalogRepository["claimJarImportJob"]>[0]) {
    await this.ready();
    const [row] = await retryPostgresWrite(() =>
      this.handle.db
        .update(pgCaseImportJobs)
        .set({
          status: "running",
          progressPercent: 5,
          startedAt: input.startedAt,
          updatedAt: input.startedAt,
        })
        .where(
          and(
            eq(pgCaseImportJobs.id, input.jobId),
            inArray(pgCaseImportJobs.status, ["queued", "failed"]),
          ),
        )
        .returning(),
    );
    return row ? { job: toJarImportJob(row), objectKey: row.objectKey } : null;
  }

  async updateJarImportJob(input: Parameters<CaseCatalogRepository["updateJarImportJob"]>[0]) {
    await this.ready();
    const [row] = await retryPostgresWrite(() =>
      this.handle.db
        .update(pgCaseImportJobs)
        .set({
          status: input.status,
          progressPercent: input.progressPercent,
          resultJson: input.result ? JSON.stringify(input.result) : null,
          errorCode: input.errorCode ?? null,
          errorSummary: input.errorSummary ?? null,
          updatedAt: input.updatedAt,
          finishedAt: input.finishedAt ?? null,
        })
        .where(eq(pgCaseImportJobs.id, input.jobId))
        .returning(),
    );
    if (!row) throw new DomainError("JAR_IMPORT_JOB_NOT_FOUND", "指定的 JAR 导入任务不存在。");
    return toJarImportJob(row);
  }

  async requestJarImportCancellation(
    input: Parameters<CaseCatalogRepository["requestJarImportCancellation"]>[0],
  ) {
    await this.ready();
    const scope = input.projectIds
      ? inArray(pgCaseImportJobs.projectId, [...input.projectIds])
      : undefined;
    await retryPostgresWrite(() =>
      this.handle.db
        .update(pgCaseImportJobs)
        .set({
          status: "cancelled",
          progressPercent: 100,
          updatedAt: input.updatedAt,
          finishedAt: input.updatedAt,
        })
        .where(
          and(eq(pgCaseImportJobs.id, input.jobId), eq(pgCaseImportJobs.status, "queued"), scope),
        ),
    );
    await retryPostgresWrite(() =>
      this.handle.db
        .update(pgCaseImportJobs)
        .set({ status: "cancel_requested", updatedAt: input.updatedAt })
        .where(
          and(eq(pgCaseImportJobs.id, input.jobId), eq(pgCaseImportJobs.status, "running"), scope),
        ),
    );
    const job = await this.getJarImportJob(input.jobId, input.projectIds);
    if (!job) throw new DomainError("JAR_IMPORT_JOB_NOT_FOUND", "指定的 JAR 导入任务不存在。");
    return job;
  }

  async retryJarImportJob(input: Parameters<CaseCatalogRepository["retryJarImportJob"]>[0]) {
    await this.ready();
    const updated = await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const scope = input.projectIds
        ? inArray(pgCaseImportJobs.projectId, [...input.projectIds])
        : undefined;
      const [row] = await transaction
        .update(pgCaseImportJobs)
        .set({
          status: "queued",
          progressPercent: 0,
          errorCode: null,
          errorSummary: null,
          resultJson: null,
          startedAt: null,
          finishedAt: null,
          updatedAt: input.updatedAt,
        })
        .where(
          and(
            eq(pgCaseImportJobs.id, input.jobId),
            inArray(pgCaseImportJobs.status, ["failed", "cancelled"]),
            scope,
          ),
        )
        .returning();
      if (!row) return undefined;
      await transaction.execute(sql`
        INSERT INTO transactional_outbox
          (message_id, run_id, attempt, schema_version, subject, payload_json,
           deduplication_key, created_at, available_at)
        VALUES
          (${input.dispatchJob.messageId}, ${input.dispatchJob.runId},
           ${input.dispatchJob.attempt}, ${input.dispatchJob.schemaVersion},
           ${"autoforge.jobs.v1.ready"}, ${JSON.stringify(input.dispatchJob)}::jsonb,
           ${input.dispatchJob.deduplicationKey}, ${input.dispatchJob.createdAt},
           ${input.dispatchJob.createdAt})
      `);
      return row;
    });
    if (!updated) {
      const current = await this.getJarImportJob(input.jobId, input.projectIds);
      if (current && ["queued", "running", "succeeded"].includes(current.status)) return current;
      throw new DomainError("JAR_IMPORT_JOB_NOT_RETRYABLE", "当前导入任务不能重试。");
    }
    return toJarImportJob(updated);
  }

  async findSourceBySha256(
    sha256: string,
    projectId = DEFAULT_PROJECT_ID,
    projectVersionId?: string,
    testStageId?: string,
  ): Promise<ExistingSource | null> {
    await this.ready();
    const [row] = await this.handle.db
      .select({
        sourceId: pgCaseSources.id,
        classCount: pgCaseSources.classCount,
        methodCount: pgCaseSources.methodCount,
      })
      .from(pgCaseSources)
      .where(
        and(
          eq(pgCaseSources.projectId, projectId),
          eq(pgCaseSources.sha256, sha256),
          projectVersionId && testStageId
            ? and(
                eq(pgCaseSources.projectVersionId, projectVersionId),
                eq(pgCaseSources.testStageId, testStageId),
              )
            : and(isNull(pgCaseSources.projectVersionId), isNull(pgCaseSources.testStageId)),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async importCatalog(record: ImportCatalogRecord): Promise<void> {
    await this.ready();
    const projectId = record.projectId ?? DEFAULT_PROJECT_ID;
    await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const scopeLockKey =
        record.projectVersionId && record.testStageId
          ? `case-import:${projectId}:${record.projectVersionId}:${record.testStageId}`
          : `case-import:${projectId}:legacy`;
      // 不同来源可能包含同一个类。按层级串行化目录合并，使“查询后更新/插入”
      // 在 PostgreSQL 多 Web 实例下仍保持单一稳定用例 ID。
      await transaction.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${scopeLockKey}))`);
      await transaction.insert(pgCaseSources).values({
        id: record.sourceId,
        projectId,
        projectVersionId: record.projectVersionId,
        testStageId: record.testStageId,
        displayName: record.displayName,
        originalFileName: record.inspection.fileName,
        objectKey: record.objectKey,
        sha256: record.inspection.sha256,
        sizeBytes: record.inspection.sizeBytes,
        classCount: record.inspection.testClassCount,
        methodCount: record.inspection.testMethodCount,
        status: "ready",
        warningsJson: JSON.stringify(record.inspection.warnings),
        inspectionJson: JSON.stringify(record.inspection),
        authoritative: false,
        lifecycleStatus: "active",
        revision: 1,
        ...(record.importedBy ? { importedBy: record.importedBy } : {}),
        createdAt: record.importedAt,
        updatedAt: record.importedAt,
      });
      const hierarchy =
        record.projectVersionId && record.testStageId
          ? and(
              eq(pgCaseDefinitions.projectVersionId, record.projectVersionId),
              eq(pgCaseDefinitions.testStageId, record.testStageId),
            )
          : and(isNull(pgCaseDefinitions.projectVersionId), isNull(pgCaseDefinitions.testStageId));
      const definitionsByClass = new Map<string, Array<typeof pgCaseDefinitions.$inferSelect>>();
      const importedClassNames = [
        ...new Set(record.cases.map((importedCase) => importedCase.candidate.className)),
      ];
      for (const classNameBatch of batchesOf(importedClassNames, RELATIONAL_ID_QUERY_BATCH_SIZE)) {
        const rows = await transaction
          .select()
          .from(pgCaseDefinitions)
          .where(
            and(
              eq(pgCaseDefinitions.projectId, projectId),
              inArray(pgCaseDefinitions.className, classNameBatch),
              hierarchy,
            ),
          )
          .orderBy(
            asc(pgCaseDefinitions.className),
            asc(pgCaseDefinitions.createdAt),
            asc(pgCaseDefinitions.id),
          );
        for (const row of rows) {
          const matching = definitionsByClass.get(row.className) ?? [];
          matching.push(row);
          definitionsByClass.set(row.className, matching);
        }
      }
      const newCases: ImportCatalogRecord["cases"][number][] = [];
      for (const importedCase of record.cases) {
        const candidate = importedCase.candidate;
        const matchingDefinitions = definitionsByClass.get(candidate.className) ?? [];
        const existingDefinition = matchingDefinitions[0];
        if (existingDefinition) {
          let latestVersion = existingDefinition.currentVersion;
          for (const duplicate of matchingDefinitions.slice(1)) {
            const duplicateVersions = await transaction
              .select()
              .from(pgCaseVersions)
              .where(eq(pgCaseVersions.caseDefinitionId, duplicate.id))
              .orderBy(asc(pgCaseVersions.version), asc(pgCaseVersions.id));
            await transaction.execute(sql`
              DELETE FROM case_suite_items AS duplicate_item
              WHERE duplicate_item.case_definition_id = ${duplicate.id}
                AND EXISTS (
                  SELECT 1 FROM case_suite_items AS canonical_item
                  WHERE canonical_item.suite_id = duplicate_item.suite_id
                    AND canonical_item.case_definition_id = ${existingDefinition.id}
                )
            `);
            await transaction
              .update(pgCaseSuiteItems)
              .set({ caseDefinitionId: existingDefinition.id })
              .where(eq(pgCaseSuiteItems.caseDefinitionId, duplicate.id));
            await transaction
              .delete(pgCaseDefinitions)
              .where(eq(pgCaseDefinitions.id, duplicate.id));
            if (duplicateVersions.length > 0) {
              await transaction.insert(pgCaseVersions).values(
                duplicateVersions.map((version, index) => ({
                  ...version,
                  caseDefinitionId: existingDefinition.id,
                  version: latestVersion + index + 1,
                })),
              );
              latestVersion += duplicateVersions.length;
            }
          }
          const nextVersion = latestVersion + 1;
          await transaction
            .update(pgCaseDefinitions)
            .set({
              directoryPath: candidate.packageName.replaceAll(".", "/"),
              sourceId: record.sourceId,
              packageName: candidate.packageName,
              parametersJson: JSON.stringify(candidate.parameters ?? {}),
              enabled: candidate.enabled,
              groupsJson: JSON.stringify(candidate.groups),
              currentVersion: nextVersion,
              revision: sql`${pgCaseDefinitions.revision} + 1`,
              ...(record.importedBy ? { updatedBy: record.importedBy } : {}),
              updatedAt: record.importedAt,
            })
            .where(eq(pgCaseDefinitions.id, existingDefinition.id));
          await transaction.insert(pgCaseVersions).values({
            id: importedCase.caseVersionId,
            caseDefinitionId: existingDefinition.id,
            sourceId: record.sourceId,
            version: nextVersion,
            snapshotJson: JSON.stringify(candidate),
            ...(record.importedBy ? { createdBy: record.importedBy } : {}),
            changeReason: "source.reimport",
            createdAt: record.importedAt,
          });
          await transaction
            .delete(pgTestMethods)
            .where(eq(pgTestMethods.caseDefinitionId, existingDefinition.id));
          await this.insertPostgresImportedMethods(
            transaction,
            existingDefinition.id,
            importedCase,
            record.importedAt,
          );
          continue;
        }

        newCases.push(importedCase);
      }
      // Each source remains atomic, but new classes share bounded statements instead
      // of holding the scope lock across three database round trips per class.
      for (const batch of batchesOf(newCases, RELATIONAL_WRITE_BATCH_SIZE)) {
        await this.insertPostgresNewCases(transaction, record, batch);
      }
    });
  }

  private async insertPostgresNewCases(
    transaction: Parameters<Parameters<PostgresDatabaseHandle["db"]["transaction"]>[0]>[0],
    record: ImportCatalogRecord,
    importedCases: ImportCatalogRecord["cases"],
  ): Promise<void> {
    await transaction.insert(pgCaseDefinitions).values(
      importedCases.map(({ caseDefinitionId, candidate }) => ({
        id: caseDefinitionId,
        projectId: record.projectId ?? DEFAULT_PROJECT_ID,
        projectVersionId: record.projectVersionId,
        testStageId: record.testStageId,
        directoryPath: candidate.packageName.replaceAll(".", "/"),
        sourceId: record.sourceId,
        className: candidate.className,
        packageName: candidate.packageName,
        displayName: candidate.simpleName,
        description: "",
        tagsJson: "[]",
        parametersJson: JSON.stringify(candidate.parameters ?? {}),
        enabled: candidate.enabled,
        archived: false,
        revision: 1,
        ...(record.importedBy ? { updatedBy: record.importedBy } : {}),
        groupsJson: JSON.stringify(candidate.groups),
        currentVersion: 1,
        createdAt: record.importedAt,
        updatedAt: record.importedAt,
      })),
    );
    await transaction.insert(pgCaseVersions).values(
      importedCases.map(({ caseDefinitionId, caseVersionId, candidate }) => ({
        id: caseVersionId,
        caseDefinitionId,
        sourceId: record.sourceId,
        version: 1,
        snapshotJson: JSON.stringify(candidate),
        ...(record.importedBy ? { createdBy: record.importedBy } : {}),
        changeReason: "source.import",
        createdAt: record.importedAt,
      })),
    );
    const methods = importedCases.flatMap(({ caseDefinitionId, candidate, methods }) =>
      methods.map(({ methodId, methodIndex }) => {
        const method = candidate.methods[methodIndex];
        if (!method) throw new Error(`Missing imported method at index ${methodIndex}.`);
        return testMethodInsertValues({
          id: methodId,
          caseDefinitionId,
          method,
          createdAt: record.importedAt,
        });
      }),
    );
    for (const batch of batchesOf(methods, RELATIONAL_WRITE_BATCH_SIZE)) {
      await transaction.insert(pgTestMethods).values(batch);
    }
  }

  private async insertPostgresImportedMethods(
    transaction: Parameters<Parameters<PostgresDatabaseHandle["db"]["transaction"]>[0]>[0],
    caseDefinitionId: string,
    importedCase: ImportCatalogRecord["cases"][number],
    importedAt: string,
  ): Promise<void> {
    if (importedCase.methods.length === 0) return;
    await transaction.insert(pgTestMethods).values(
      importedCase.methods.map(({ methodId, methodIndex }) => {
        const method = importedCase.candidate.methods[methodIndex];
        if (!method) throw new Error(`Missing imported method at index ${methodIndex}.`);
        return testMethodInsertValues({
          id: methodId,
          caseDefinitionId,
          method,
          createdAt: importedAt,
        });
      }),
    );
  }

  async listCases(query: CaseListQuery): Promise<CaseListPage> {
    await this.ready();
    if (query.projectIds?.length === 0) return { items: [] };
    const conditions: SQL[] = [];
    if (query.projectIds)
      conditions.push(inArray(pgCaseDefinitions.projectId, [...query.projectIds]));
    if (query.projectVersionId)
      conditions.push(eq(pgCaseDefinitions.projectVersionId, query.projectVersionId));
    if (query.testStageId) conditions.push(eq(pgCaseDefinitions.testStageId, query.testStageId));
    if (query.scopedOnly) {
      conditions.push(sql`${pgCaseDefinitions.projectVersionId} IS NOT NULL`);
      conditions.push(sql`${pgCaseDefinitions.testStageId} IS NOT NULL`);
    }
    const normalized = query.query?.trim().toLowerCase();
    if (normalized) {
      const search = or(
        like(sql`lower(${pgCaseDefinitions.className})`, `%${normalized}%`),
        like(sql`lower(${pgCaseDefinitions.displayName})`, `%${normalized}%`),
      );
      if (search) conditions.push(search);
    }
    if (query.cursor) conditions.push(lt(pgCaseDefinitions.id, query.cursor));
    const rows = await this.handle.db
      .select()
      .from(pgCaseDefinitions)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(pgCaseDefinitions.id))
      .limit(query.limit + 1);
    const pageRows = rows.slice(0, query.limit);
    const ids = pageRows.map((row) => row.id);
    const methodRows = ids.length
      ? await this.handle.db
          .select()
          .from(pgTestMethods)
          .where(inArray(pgTestMethods.caseDefinitionId, ids))
      : [];
    const methods = new Map<string, TestMethod[]>();
    for (const row of methodRows) {
      const values = methods.get(row.caseDefinitionId) ?? [];
      values.push(toMethod(row));
      methods.set(row.caseDefinitionId, values);
    }
    const items = pageRows.map((row): CaseDefinitionWithMethods => ({
      ...toCaseDefinition(row),
      methods: (methods.get(row.id) ?? []).sort((left, right) =>
        left.methodName.localeCompare(right.methodName),
      ),
    }));
    const last = pageRows.at(-1);
    return { items, ...(rows.length > query.limit && last ? { nextCursor: last.id } : {}) };
  }

  async findCaseDefinitionIdsByClassName(scope: DdtScope, className: string): Promise<string[]> {
    await this.ready();
    const rows = await this.handle.db
      .select({ id: pgCaseDefinitions.id })
      .from(pgCaseDefinitions)
      .innerJoin(pgCaseSources, eq(pgCaseSources.id, pgCaseDefinitions.sourceId))
      .where(
        and(
          eq(pgCaseDefinitions.projectId, scope.projectId),
          eq(pgCaseDefinitions.projectVersionId, scope.projectVersionId),
          eq(pgCaseDefinitions.testStageId, scope.testStageId),
          eq(pgCaseDefinitions.className, className),
          eq(pgCaseDefinitions.archived, false),
          eq(pgCaseSources.projectId, scope.projectId),
          eq(pgCaseSources.status, "ready"),
          eq(pgCaseSources.lifecycleStatus, "active"),
        ),
      )
      .limit(2);
    return rows.map((row) => row.id);
  }

  async getCaseDefinition(
    caseDefinitionId: string,
    projectIds?: readonly string[],
  ): Promise<CaseDefinitionWithMethods | null> {
    await this.ready();
    if (projectIds?.length === 0) return null;
    const [row] = await this.handle.db
      .select()
      .from(pgCaseDefinitions)
      .where(
        and(
          eq(pgCaseDefinitions.id, caseDefinitionId),
          ...(projectIds ? [inArray(pgCaseDefinitions.projectId, [...projectIds])] : []),
        ),
      )
      .limit(1);
    if (!row) return null;
    const methodRows = await this.handle.db
      .select()
      .from(pgTestMethods)
      .where(eq(pgTestMethods.caseDefinitionId, row.id));
    return {
      ...toCaseDefinition(row),
      methods: methodRows
        .map(toMethod)
        .sort((left, right) => left.methodName.localeCompare(right.methodName)),
    };
  }

  async listCaseActivity(caseDefinitionId: string, limit: number): Promise<CaseActivity> {
    await this.ready();
    const [executionResult, analysisResult] = await Promise.all([
      this.handle.pool.query<{
        run_id: string;
        batch_id: string;
        status: string;
        created_at: string;
        attempt_id: string | null;
        runner_id: string | null;
        result_code: string | null;
        duration_ms: string | number | null;
        finished_at: string | null;
      }>(
        `SELECT r.id AS run_id, r.batch_id, r.status, r.created_at,
                a.id AS attempt_id, a.runner_id, a.result_code, a.duration_ms, a.finished_at
         FROM execution_runs r
         JOIN run_batches b ON b.id = r.batch_id
         LEFT JOIN LATERAL (
           SELECT * FROM run_attempts latest
           WHERE latest.execution_run_id = r.id
           ORDER BY CASE
                      WHEN COALESCE(latest.outcome,latest.status)='succeeded' THEN 0
                      ELSE 1
                    END,
                    latest.attempt_number DESC
           LIMIT 1
         ) a ON TRUE
         WHERE r.case_definition_id = $1 AND b.batch_kind <> 'case_log_rerun'
         ORDER BY r.created_at DESC, r.id DESC LIMIT $2`,
        [caseDefinitionId, limit],
      ),
      this.handle.pool.query<{
        attempt_id: string;
        batch_id: string;
        outcome: string;
        result_code: string | null;
        failure_signature: string | null;
        duration_ms: string | number | null;
        passed: number;
        failed: number;
        skipped: number;
        completed_at: string;
      }>(
        `SELECT fact.attempt_id, fact.batch_id, fact.outcome, fact.result_code,
                fact.failure_signature, fact.duration_ms, fact.passed, fact.failed,
                fact.skipped, fact.completed_at
         FROM analytics_facts fact
         JOIN run_attempts attempt ON attempt.id=fact.attempt_id
         WHERE fact.case_definition_id = $1
           AND attempt.id=(
             SELECT preferred.id FROM run_attempts preferred
             WHERE preferred.execution_run_id=attempt.execution_run_id
             ORDER BY CASE
                        WHEN COALESCE(preferred.outcome,preferred.status)='succeeded' THEN 0
                        ELSE 1
                      END,
                      preferred.attempt_number DESC
             LIMIT 1
           )
         ORDER BY fact.completed_at DESC,fact.attempt_id DESC LIMIT $2`,
        [caseDefinitionId, limit],
      ),
    ]);
    return {
      executions: executionResult.rows.map((row) => ({
        runId: row.run_id,
        batchId: row.batch_id,
        status: row.status,
        ...(row.attempt_id ? { attemptId: row.attempt_id } : {}),
        ...(row.runner_id ? { runnerId: row.runner_id } : {}),
        ...(row.result_code ? { resultCode: row.result_code } : {}),
        ...(row.duration_ms === null ? {} : { durationMs: Number(row.duration_ms) }),
        createdAt: row.created_at,
        ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
      })),
      analyses: analysisResult.rows.map((row) => ({
        attemptId: row.attempt_id,
        batchId: row.batch_id,
        outcome: row.outcome,
        ...(row.result_code ? { resultCode: row.result_code } : {}),
        ...(row.failure_signature ? { failureSignature: row.failure_signature } : {}),
        ...(row.duration_ms === null ? {} : { durationMs: Number(row.duration_ms) }),
        passed: row.passed,
        failed: row.failed,
        skipped: row.skipped,
        completedAt: row.completed_at,
      })),
    };
  }

  async listCaseExecutionHistory(
    caseDefinitionId: string,
    query: CaseExecutionHistoryQuery,
  ): Promise<CaseExecutionHistoryPage> {
    await this.ready();
    const result = await this.handle.db.execute<CaseExecutionHistoryRow>(
      caseExecutionHistoryPageQuery(caseDefinitionId, query),
    );
    return mapCaseExecutionHistoryPage(result.rows, query);
  }

  async listLatestRunOutcomes(
    caseDefinitionIds: readonly string[],
  ): Promise<LatestCaseRunOutcome[]> {
    await this.ready();
    if (caseDefinitionIds.length === 0) return [];
    const outcomes: LatestCaseRunOutcome[] = [];
    for (const batch of latestRunBatchesOf(
      [...new Set(caseDefinitionIds)],
      LATEST_RUN_BATCH_SIZE,
    )) {
      const requested = batch.map((_, index) => `($${index + 1}::text)`).join(", ");
      // 每个用例只取最新一条终态 run（succeeded/failed/cancelled）；
      // created_at 相同时用 id（UUIDv7，时间有序）作为次序，保证结果确定。
      // result_code 取该 run 最后一次 attempt 的结果码，供 blocked 口径分类。
      const result = await this.handle.pool.query<{
        case_definition_id: string;
        status: string;
        terminal_outcome: string | null;
        created_at: string;
        result_code: string | null;
      }>(
        `WITH requested(case_definition_id) AS (VALUES ${requested})
         SELECT r.case_definition_id, r.status, r.terminal_outcome, r.created_at,
                (SELECT a.result_code FROM run_attempts a
                  WHERE a.execution_run_id = r.id
                  ORDER BY a.attempt_number DESC LIMIT 1) AS result_code
         FROM requested
         JOIN LATERAL (
           SELECT candidate.id,candidate.case_definition_id,candidate.status,candidate.terminal_outcome,candidate.created_at
           FROM execution_runs candidate JOIN run_batches b ON b.id=candidate.batch_id
           WHERE candidate.case_definition_id=requested.case_definition_id
             AND b.batch_kind<>'case_log_rerun' AND candidate.status IN ('succeeded','failed','cancelled')
           ORDER BY candidate.created_at DESC,candidate.id DESC LIMIT 1
         ) r ON TRUE ORDER BY r.case_definition_id`,
        batch,
      );
      for (const row of result.rows) {
        outcomes.push({
          caseDefinitionId: row.case_definition_id,
          outcome: toLatestRunOutcome(row.terminal_outcome, row.status),
          ...(row.result_code ? { resultCode: row.result_code } : {}),
          executedAt: row.created_at,
        });
      }
    }
    return outcomes;
  }

  async updateCaseDefinition(input: {
    caseDefinitionId: string;
    expectedRevision: number;
    displayName?: string;
    description?: string;
    tags?: string[];
    enabled?: boolean;
    archived?: boolean;
    actorId: string;
    updatedAt: string;
  }): Promise<CaseDefinitionWithMethods> {
    await this.ready();
    const [updated] = await retryPostgresWrite(() =>
      this.handle.db
        .update(pgCaseDefinitions)
        .set({
          ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.tags !== undefined ? { tagsJson: JSON.stringify(input.tags) } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.archived !== undefined ? { archived: input.archived } : {}),
          revision: sql`${pgCaseDefinitions.revision} + 1`,
          updatedBy: input.actorId,
          updatedAt: input.updatedAt,
        })
        .where(
          and(
            eq(pgCaseDefinitions.id, input.caseDefinitionId),
            eq(pgCaseDefinitions.revision, input.expectedRevision),
          ),
        )
        .returning(),
    );
    if (!updated) await this.throwCaseDefinitionConflict(input.caseDefinitionId);
    const definition = await this.getCaseDefinition(input.caseDefinitionId);
    if (!definition) throw new DomainError("CASE_DEFINITION_NOT_FOUND", "指定的用例不存在。");
    return definition;
  }

  async deleteCaseDefinitions(
    caseDefinitionIds: readonly string[],
    projectIds?: readonly string[],
  ) {
    await this.ready();
    const uniqueIds = [...new Set(caseDefinitionIds)];
    if (uniqueIds.length === 0) return [];
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const definitions: Array<{ id: string; projectId: string; displayName: string }> = [];
      if (projectIds?.length !== 0) {
        for (const batch of batchesOf(uniqueIds, RELATIONAL_ID_QUERY_BATCH_SIZE)) {
          definitions.push(
            ...(await transaction
              .select({
                id: pgCaseDefinitions.id,
                projectId: pgCaseDefinitions.projectId,
                displayName: pgCaseDefinitions.displayName,
              })
              .from(pgCaseDefinitions)
              .where(
                and(
                  inArray(pgCaseDefinitions.id, batch),
                  ...(projectIds ? [inArray(pgCaseDefinitions.projectId, [...projectIds])] : []),
                ),
              )
              .for("update")),
          );
        }
      }
      if (definitions.length !== uniqueIds.length) {
        throw new DomainError(
          "CASE_DEFINITION_NOT_FOUND",
          "部分用例不存在或不在当前账号可管理的项目范围内，未执行删除。",
        );
      }
      for (const batch of batchesOf(uniqueIds, POSTGRES_WRITE_BATCH_SIZE)) {
        await transaction.delete(pgCaseDefinitions).where(inArray(pgCaseDefinitions.id, batch));
      }
      const byId = new Map(definitions.map((definition) => [definition.id, definition]));
      return uniqueIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
    });
  }

  async inheritCaseDefinitions(
    input: Parameters<CaseCatalogRepository["inheritCaseDefinitions"]>[0],
  ): Promise<{ inheritedCount: number; skippedCount: number }> {
    await this.ready();
    if (input.records.length === 0) return { inheritedCount: 0, skippedCount: 0 };
    return runPostgresTransaction(this.handle, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `case-import:${input.projectId}:${input.targetProjectVersionId}:${input.targetTestStageId}`,
      ]);
      const targetStage = await client.query(
        `SELECT 1 FROM test_stages
         WHERE id = $1 AND project_id = $2 AND project_version_id = $3 FOR UPDATE`,
        [input.targetTestStageId, input.projectId, input.targetProjectVersionId],
      );
      if (targetStage.rowCount !== 1) {
        throw new DomainError(
          "TARGET_TEST_STAGE_NOT_FOUND",
          "目标测试阶段不存在或不属于目标项目版本。",
        );
      }
      let inheritedCount = 0;
      let skippedCount = 0;
      for (const record of input.records) {
        const source = await client.query<{ class_name: string; revision: number }>(
          `SELECT class_name, revision FROM case_definitions
           WHERE id = $1 AND project_id = $2 AND project_version_id = $3 AND test_stage_id = $4 FOR SHARE`,
          [
            record.sourceCaseDefinitionId,
            input.projectId,
            input.sourceProjectVersionId,
            input.sourceTestStageId,
          ],
        );
        const className = source.rows[0]?.class_name;
        if (!className) {
          throw new DomainError(
            "SOURCE_CASE_DEFINITION_NOT_FOUND",
            "继承来源用例不存在或不属于所选项目版本与测试阶段。",
          );
        }
        if (
          record.sourceRevision !== undefined &&
          source.rows[0]!.revision !== record.sourceRevision
        ) {
          throw new DomainError(
            "SOURCE_CASE_REVISION_CONFLICT",
            "来源用例刚刚更新，本批未保存，请继续继承以读取最新内容。",
          );
        }
        const existing = await client.query(
          `SELECT 1 FROM case_definitions
           WHERE project_id = $1 AND project_version_id = $2 AND test_stage_id = $3
             AND class_name = $4 LIMIT 1`,
          [input.projectId, input.targetProjectVersionId, input.targetTestStageId, className],
        );
        if (existing.rowCount === 1) {
          skippedCount += 1;
          continue;
        }
        const definition = await client.query(
          `INSERT INTO case_definitions
           (id, project_id, project_version_id, test_stage_id, directory_path, source_id,
            class_name, package_name, display_name, description, tags_json, parameters_json,
            enabled, archived, revision, updated_by, groups_json, current_version,
            created_at, updated_at)
           SELECT $1, project_id, $2, $3, directory_path, source_id, class_name, package_name,
                  display_name, description, tags_json, parameters_json, enabled, archived, 1, $4,
                  groups_json, 1, $5, $5
           FROM case_definitions WHERE id = $6`,
          [
            record.targetCaseDefinitionId,
            input.targetProjectVersionId,
            input.targetTestStageId,
            input.actorId ?? null,
            input.inheritedAt,
            record.sourceCaseDefinitionId,
          ],
        );
        if (definition.rowCount !== 1) {
          throw new DomainError("SOURCE_CASE_DEFINITION_NOT_FOUND", "继承来源用例不存在。");
        }
        const version = await client.query(
          `INSERT INTO case_versions
           (id, case_definition_id, source_id, version, snapshot_json, created_by,
            change_reason, created_at)
           SELECT $1, $2, source_id, 1, snapshot_json, $3, 'version.inherit', $4
           FROM case_versions
           WHERE case_definition_id = $5
             AND version = (SELECT current_version FROM case_definitions WHERE id = $5)`,
          [
            record.targetCaseVersionId,
            record.targetCaseDefinitionId,
            input.actorId ?? null,
            input.inheritedAt,
            record.sourceCaseDefinitionId,
          ],
        );
        if (version.rowCount !== 1) {
          throw new DomainError("SOURCE_CASE_VERSION_NOT_FOUND", "继承来源用例的当前版本不存在。");
        }
        for (const method of record.methods) {
          const insertedMethod = await client.query(
            `INSERT INTO test_methods
             (id, case_definition_id, method_name, descriptor, enabled, annotation_source,
              groups_json, description, data_provider, depends_on_methods_json,
              depends_on_groups_json, priority, created_at)
             SELECT $1, $2, method_name, descriptor, enabled, annotation_source, groups_json,
                    description, data_provider, depends_on_methods_json, depends_on_groups_json,
                    priority, $3
             FROM test_methods WHERE id = $4 AND case_definition_id = $5`,
            [
              method.targetMethodId,
              record.targetCaseDefinitionId,
              input.inheritedAt,
              method.sourceMethodId,
              record.sourceCaseDefinitionId,
            ],
          );
          if (insertedMethod.rowCount !== 1) {
            throw new DomainError("SOURCE_TEST_METHOD_NOT_FOUND", "继承来源测试方法不存在。");
          }
        }
        inheritedCount += 1;
      }

      return { inheritedCount, skippedCount };
    });
  }

  async listCaseVersions(caseDefinitionId: string, limit: number): Promise<CaseVersion[]> {
    await this.ready();
    return (
      await this.handle.db
        .select()
        .from(pgCaseVersions)
        .where(eq(pgCaseVersions.caseDefinitionId, caseDefinitionId))
        .orderBy(desc(pgCaseVersions.version))
        .limit(limit)
    ).map(toCaseVersion);
  }

  async getCaseVersion(caseDefinitionId: string, version: number): Promise<CaseVersion | null> {
    await this.ready();
    const [row] = await this.handle.db
      .select()
      .from(pgCaseVersions)
      .where(
        and(
          eq(pgCaseVersions.caseDefinitionId, caseDefinitionId),
          eq(pgCaseVersions.version, version),
        ),
      )
      .limit(1);
    return row ? toCaseVersion(row) : null;
  }

  async restoreCaseVersion(input: {
    caseDefinitionId: string;
    expectedRevision: number;
    versionId: string;
    version: number;
    sourceId: string;
    snapshot: TestNgClassCandidate;
    changeReason: string;
    methodIds: string[];
    actorId: string;
    restoredAt: string;
  }): Promise<CaseDefinitionWithMethods> {
    await this.ready();
    if (input.methodIds.length !== input.snapshot.methods.length) {
      throw new Error("Restore method identifiers must match the snapshot method count.");
    }
    await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const [updated] = await transaction
        .update(pgCaseDefinitions)
        .set({
          groupsJson: JSON.stringify(input.snapshot.groups),
          parametersJson: JSON.stringify(input.snapshot.parameters ?? {}),
          enabled: input.snapshot.enabled,
          sourceId: input.sourceId,
          currentVersion: input.version,
          revision: sql`${pgCaseDefinitions.revision} + 1`,
          updatedBy: input.actorId,
          updatedAt: input.restoredAt,
        })
        .where(
          and(
            eq(pgCaseDefinitions.id, input.caseDefinitionId),
            eq(pgCaseDefinitions.revision, input.expectedRevision),
          ),
        )
        .returning({ id: pgCaseDefinitions.id });
      if (!updated) {
        const [existing] = await transaction
          .select({ id: pgCaseDefinitions.id })
          .from(pgCaseDefinitions)
          .where(eq(pgCaseDefinitions.id, input.caseDefinitionId))
          .limit(1);
        if (!existing) throw new DomainError("CASE_DEFINITION_NOT_FOUND", "指定的用例不存在。");
        throw new DomainError(
          "CASE_DEFINITION_REVISION_CONFLICT",
          "用例已被并发修改，请刷新后重试。",
        );
      }
      await transaction
        .delete(pgTestMethods)
        .where(eq(pgTestMethods.caseDefinitionId, input.caseDefinitionId));
      if (input.snapshot.methods.length > 0) {
        await transaction.insert(pgTestMethods).values(
          input.snapshot.methods.map((method, index) =>
            testMethodInsertValues({
              id: input.methodIds[index]!,
              caseDefinitionId: input.caseDefinitionId,
              method,
              createdAt: input.restoredAt,
            }),
          ),
        );
      }
      await transaction.insert(pgCaseVersions).values({
        id: input.versionId,
        caseDefinitionId: input.caseDefinitionId,
        sourceId: input.sourceId,
        version: input.version,
        snapshotJson: JSON.stringify(input.snapshot),
        createdBy: input.actorId,
        changeReason: input.changeReason,
        createdAt: input.restoredAt,
      });
    });
    const definition = await this.getCaseDefinition(input.caseDefinitionId);
    if (!definition) throw new DomainError("CASE_DEFINITION_NOT_FOUND", "指定的用例不存在。");
    return definition;
  }

  private async throwCaseDefinitionConflict(caseDefinitionId: string): Promise<never> {
    const [existing] = await this.handle.db
      .select({ id: pgCaseDefinitions.id })
      .from(pgCaseDefinitions)
      .where(eq(pgCaseDefinitions.id, caseDefinitionId))
      .limit(1);
    if (!existing) throw new DomainError("CASE_DEFINITION_NOT_FOUND", "指定的用例不存在。");
    throw new DomainError("CASE_DEFINITION_REVISION_CONFLICT", "用例已被并发修改，请刷新后重试。");
  }

  async findExistingCaseIds(
    caseDefinitionIds: string[],
    projectId?: string,
    projectVersionId?: string,
  ): Promise<string[]> {
    await this.ready();
    if (!caseDefinitionIds.length) return [];
    const existingIds: string[] = [];
    for (const ids of batchesOf(caseDefinitionIds, RELATIONAL_ID_QUERY_BATCH_SIZE)) {
      existingIds.push(
        ...(
          await this.handle.db
            .select({ id: pgCaseDefinitions.id })
            .from(pgCaseDefinitions)
            .where(
              and(
                inArray(pgCaseDefinitions.id, ids),
                ...(projectId ? [eq(pgCaseDefinitions.projectId, projectId)] : []),
                ...(projectVersionId
                  ? [eq(pgCaseDefinitions.projectVersionId, projectVersionId)]
                  : []),
              ),
            )
        ).map((row) => row.id),
      );
    }
    return existingIds;
  }

  async getSourceExecutable(sourceId: string, projectIds?: readonly string[]) {
    await this.ready();
    if (projectIds?.length === 0) return null;
    const rows = await this.handle.db
      .select({
        executable: sql<boolean>`COALESCE((${pgCaseSources.inspectionJson}::jsonb ->> 'executable')::boolean, TRUE)`,
      })
      .from(pgCaseSources)
      .where(
        and(
          eq(pgCaseSources.id, sourceId),
          ...(projectIds ? [inArray(pgCaseSources.projectId, [...projectIds])] : []),
        ),
      )
      .limit(1);
    return rows[0] ? Boolean(rows[0].executable) : null;
  }

  async getSourceSummary(sourceId: string, projectIds?: readonly string[]) {
    await this.ready();
    if (projectIds?.length === 0) return null;
    // Source lists and authorization only need metadata, never the large inspection document.
    const columns = { ...getTableColumns(pgCaseSources), inspectionJson: sql<string>`'{}'` };
    const rows = await this.handle.db
      .select(columns)
      .from(pgCaseSources)
      .where(
        and(
          eq(pgCaseSources.id, sourceId),
          ...(projectIds ? [inArray(pgCaseSources.projectId, [...projectIds])] : []),
        ),
      )
      .limit(1);
    return rows[0] ? toSource(rows[0]) : null;
  }

  async listSourceObjectsPage(
    input: { cursor?: string; limit: number; prefix?: string },
    projectIds?: readonly string[],
  ) {
    await this.ready();
    if (projectIds?.length === 0) return { items: [] };
    const rows = await this.handle.db
      .select({
        objectKey: pgCaseSources.objectKey,
        sizeBytes: sql<number>`MAX(${pgCaseSources.sizeBytes})`,
        lastModified: sql<string>`MAX(${pgCaseSources.updatedAt})`,
        etag: sql<string>`MAX(${pgCaseSources.sha256})`,
      })
      .from(pgCaseSources)
      .where(
        and(
          ...(projectIds ? [inArray(pgCaseSources.projectId, [...projectIds])] : []),
          ...(input.cursor ? [sql`${pgCaseSources.objectKey} > ${input.cursor}`] : []),
          ...(input.prefix
            ? [sql`substr(${pgCaseSources.objectKey},1,${input.prefix.length}) = ${input.prefix}`]
            : []),
        ),
      )
      .groupBy(pgCaseSources.objectKey)
      .orderBy(asc(pgCaseSources.objectKey))
      .limit(Math.max(1, Math.min(input.limit, 500)) + 1);
    const items = rows
      .slice(0, input.limit)
      .map((row) => ({ ...row, sizeBytes: Number(row.sizeBytes) }));
    return {
      items,
      ...(rows.length > input.limit && items.at(-1) ? { nextCursor: items.at(-1)!.objectKey } : {}),
    };
  }

  async listRecentSources(limit: number, projectIds?: readonly string[]): Promise<CaseSource[]> {
    await this.ready();
    if (projectIds?.length === 0) return [];
    // Source lists and authorization only need metadata, never the large inspection document.
    const columns = { ...getTableColumns(pgCaseSources), inspectionJson: sql<string>`'{}'` };
    return (
      await this.handle.db
        .select(columns)
        .from(pgCaseSources)
        .where(projectIds ? inArray(pgCaseSources.projectId, [...projectIds]) : undefined)
        .orderBy(desc(pgCaseSources.createdAt))
        .limit(limit)
    ).map(toSource);
  }

  async listSources(
    limit: number,
    projectIds?: readonly string[],
    filter: Parameters<CaseCatalogRepository["listSources"]>[2] = {},
  ): Promise<CaseSource[]> {
    await this.ready();
    if (projectIds?.length === 0) return [];
    const columns = { ...getTableColumns(pgCaseSources), inspectionJson: sql<string>`'{}'` };
    const query = filter.query
      ?.trim()
      .toLowerCase()
      .replace(/[\\%_]/g, (character) => `\\${character}`);
    const rows = await this.handle.db
      .select(columns)
      .from(pgCaseSources)
      .where(
        and(
          ...(projectIds ? [inArray(pgCaseSources.projectId, [...projectIds])] : []),
          ...(filter.cursor ? [sql`${pgCaseSources.id} < ${filter.cursor}`] : []),
          ...(query
            ? [
                sql`(lower(${pgCaseSources.originalFileName}) LIKE ${`%${query}%`} ESCAPE '\\' OR lower(${pgCaseSources.displayName}) LIKE ${`%${query}%`} ESCAPE '\\')`,
              ]
            : []),
          ...(filter.projectVersionId
            ? [eq(pgCaseSources.projectVersionId, filter.projectVersionId)]
            : []),
          ...(filter.testStageId ? [eq(pgCaseSources.testStageId, filter.testStageId)] : []),
        ),
      )
      .orderBy(desc(pgCaseSources.id))
      .limit(Math.max(1, Math.min(201, limit)));
    return rows.map(toSource);
  }

  async getSource(sourceId: string, projectIds?: readonly string[]) {
    await this.ready();
    if (projectIds?.length === 0) return null;
    const [row] = await this.handle.db
      .select()
      .from(pgCaseSources)
      .where(
        and(
          eq(pgCaseSources.id, sourceId),
          ...(projectIds ? [inArray(pgCaseSources.projectId, [...projectIds])] : []),
        ),
      )
      .limit(1);
    if (!row) return null;
    const inspection = jarInspectionSchema.parse(JSON.parse(row.inspectionJson));
    return { source: toSource(row), inspection };
  }

  async setAuthoritativeSource(sourceId: string, projectId?: string): Promise<CaseSource> {
    await this.ready();
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const [source] = await transaction
        .select()
        .from(pgCaseSources)
        .where(eq(pgCaseSources.id, sourceId))
        .limit(1);
      if (!source || (projectId && source.projectId !== projectId)) {
        throw new Error(`Case source ${sourceId} does not exist.`);
      }
      await transaction
        .update(pgCaseSources)
        .set({ authoritative: false })
        .where(eq(pgCaseSources.projectId, source.projectId));
      const [row] = await transaction
        .update(pgCaseSources)
        .set({
          authoritative: true,
          revision: source.revision + 1,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(pgCaseSources.id, sourceId))
        .returning();
      if (!row) throw new Error(`Case source ${sourceId} does not exist.`);
      return toSource(row);
    });
  }

  async getAuthoritativeSource(projectId: string): Promise<CaseSource | null> {
    await this.ready();
    const [row] = await this.handle.db
      .select()
      .from(pgCaseSources)
      .where(and(eq(pgCaseSources.projectId, projectId), eq(pgCaseSources.authoritative, true)))
      .limit(1);
    return row ? toSource(row) : null;
  }

  async listSourceCaseSnapshots(
    sourceId: string,
  ): Promise<Array<{ caseDefinitionId: string; className: string; snapshotJson: string }>> {
    await this.ready();
    return this.handle.db
      .select({
        caseDefinitionId: pgCaseDefinitions.id,
        className: pgCaseDefinitions.className,
        snapshotJson: pgCaseVersions.snapshotJson,
      })
      .from(pgCaseDefinitions)
      .innerJoin(pgCaseVersions, eq(pgCaseVersions.caseDefinitionId, pgCaseDefinitions.id))
      .where(
        and(
          eq(pgCaseVersions.sourceId, sourceId),
          sql`${pgCaseVersions.version} = (
            SELECT MAX(source_version.version)
            FROM case_versions source_version
            WHERE source_version.case_definition_id = ${pgCaseVersions.caseDefinitionId}
              AND source_version.source_id = ${sourceId}
          )`,
        ),
      );
  }

  async createSourceComparison(
    record: CreateSourceComparisonRecord,
  ): Promise<CaseSourceComparison> {
    await this.ready();
    await retryPostgresWrite(() =>
      this.handle.db.insert(pgCaseSourceComparisons).values({
        id: record.id,
        projectId: record.projectId,
        currentSourceId: record.currentSourceId ?? null,
        candidateSourceId: record.candidateSourceId,
        addedJson: JSON.stringify(record.added),
        changedJson: JSON.stringify(record.changed),
        removedJson: JSON.stringify(record.removed),
        conflictsJson: JSON.stringify(record.conflicts),
        truncated: record.truncated,
        ...(record.createdBy ? { createdBy: record.createdBy } : {}),
        createdAt: record.createdAt,
      }),
    );
    const comparison = await this.getSourceComparison(record.id);
    if (!comparison) throw new Error(`Case source comparison ${record.id} was not persisted.`);
    return comparison;
  }

  async getSourceComparison(comparisonId: string): Promise<CaseSourceComparison | null> {
    await this.ready();
    const [row] = await this.handle.db
      .select()
      .from(pgCaseSourceComparisons)
      .where(eq(pgCaseSourceComparisons.id, comparisonId))
      .limit(1);
    return row ? toSourceComparison(row) : null;
  }

  async promoteAuthoritativeSource(input: {
    sourceId: string;
    expectedRevision: number;
    updatedAt: string;
    actorId?: string;
    versionMerges?: CaseSourceVersionMerge[];
  }): Promise<CaseSource> {
    await this.ready();
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const [target] = await transaction
        .select()
        .from(pgCaseSources)
        .where(eq(pgCaseSources.id, input.sourceId))
        .limit(1);
      if (!target) throw new DomainError("CASE_SOURCE_NOT_FOUND", "指定的 JAR 来源不存在。");
      if (target.revision !== input.expectedRevision) {
        return throwPostgresSourceConflict(transaction, input.sourceId);
      }
      const [current] = await transaction
        .select({ id: pgCaseSources.id })
        .from(pgCaseSources)
        .where(
          and(eq(pgCaseSources.projectId, target.projectId), eq(pgCaseSources.authoritative, true)),
        )
        .limit(1);
      for (const merge of input.versionMerges ?? []) {
        if (merge.methodIds.length !== merge.snapshot.methods.length) {
          throw new Error("Source sync method identifiers must match the snapshot method count.");
        }
        const [currentDefinition] = await transaction
          .select()
          .from(pgCaseDefinitions)
          .where(eq(pgCaseDefinitions.id, merge.currentCaseDefinitionId))
          .limit(1);
        const [candidateDefinition] = await transaction
          .select()
          .from(pgCaseDefinitions)
          .where(eq(pgCaseDefinitions.id, merge.candidateCaseDefinitionId))
          .limit(1);
        const [currentSourceVersion] = current
          ? await transaction
              .select({ id: pgCaseVersions.id })
              .from(pgCaseVersions)
              .where(
                and(
                  eq(pgCaseVersions.caseDefinitionId, merge.currentCaseDefinitionId),
                  eq(pgCaseVersions.sourceId, current.id),
                ),
              )
              .orderBy(desc(pgCaseVersions.version))
              .limit(1)
          : [];
        if (
          !currentDefinition ||
          !candidateDefinition ||
          !currentSourceVersion ||
          candidateDefinition.sourceId !== target.id ||
          currentDefinition.className !== candidateDefinition.className ||
          candidateDefinition.className !== merge.snapshot.className
        ) {
          throw new DomainError(
            "CASE_SOURCE_SYNC_STALE",
            "来源用例在确认同步前已变化，请重新对比。",
          );
        }
        const [suiteReference, runReference] = await Promise.all([
          transaction
            .select({ value: count() })
            .from(pgCaseSuiteItems)
            .where(eq(pgCaseSuiteItems.caseDefinitionId, candidateDefinition.id)),
          transaction
            .select({ value: count() })
            .from(pgExecutionRuns)
            .where(eq(pgExecutionRuns.caseDefinitionId, candidateDefinition.id)),
        ]);
        if ((suiteReference[0]?.value ?? 0) > 0 || (runReference[0]?.value ?? 0) > 0) {
          throw new DomainError(
            "CASE_SOURCE_SYNC_CANDIDATE_IN_USE",
            `候选来源中的 ${candidateDefinition.className} 已被任务或执行引用，不能合并到现有用例。`,
          );
        }

        await transaction
          .delete(pgCaseDefinitions)
          .where(eq(pgCaseDefinitions.id, candidateDefinition.id));
        const nextVersion = currentDefinition.currentVersion + 1;
        await transaction
          .update(pgCaseDefinitions)
          .set({
            sourceId: target.id,
            groupsJson: JSON.stringify(merge.snapshot.groups),
            parametersJson: JSON.stringify(merge.snapshot.parameters ?? {}),
            currentVersion: nextVersion,
            revision: sql`${pgCaseDefinitions.revision} + 1`,
            ...(input.actorId ? { updatedBy: input.actorId } : {}),
            updatedAt: input.updatedAt,
          })
          .where(eq(pgCaseDefinitions.id, currentDefinition.id));
        await transaction
          .delete(pgTestMethods)
          .where(eq(pgTestMethods.caseDefinitionId, currentDefinition.id));
        if (merge.snapshot.methods.length > 0) {
          await transaction.insert(pgTestMethods).values(
            merge.snapshot.methods.map((method, index) =>
              testMethodInsertValues({
                id: merge.methodIds[index]!,
                caseDefinitionId: currentDefinition.id,
                method,
                createdAt: input.updatedAt,
              }),
            ),
          );
        }
        await transaction.insert(pgCaseVersions).values({
          id: merge.caseVersionId,
          caseDefinitionId: currentDefinition.id,
          sourceId: target.id,
          version: nextVersion,
          snapshotJson: JSON.stringify(merge.snapshot),
          ...(input.actorId ? { createdBy: input.actorId } : {}),
          changeReason: "source.sync",
          createdAt: input.updatedAt,
        });
      }
      await transaction
        .update(pgCaseSources)
        .set({
          authoritative: false,
          revision: sql`${pgCaseSources.revision} + 1`,
          updatedAt: input.updatedAt,
        })
        .where(
          and(eq(pgCaseSources.projectId, target.projectId), eq(pgCaseSources.authoritative, true)),
        );
      const [row] = await transaction
        .update(pgCaseSources)
        .set({
          authoritative: true,
          revision: sql`${pgCaseSources.revision} + 1`,
          updatedAt: input.updatedAt,
        })
        .where(
          and(
            eq(pgCaseSources.id, input.sourceId),
            eq(pgCaseSources.revision, input.expectedRevision),
          ),
        )
        .returning();
      if (!row) return throwPostgresSourceConflict(transaction, input.sourceId);
      return toSource(row);
    });
  }

  async updateSourceLifecycle(input: {
    sourceId: string;
    expectedRevision: number;
    lifecycleStatus: "active" | "archived" | "deleting";
    updatedAt: string;
  }): Promise<CaseSource> {
    await this.ready();
    const [row] = await retryPostgresWrite(() =>
      this.handle.db
        .update(pgCaseSources)
        .set({
          lifecycleStatus: input.lifecycleStatus,
          revision: sql`${pgCaseSources.revision} + 1`,
          updatedAt: input.updatedAt,
        })
        .where(
          and(
            eq(pgCaseSources.id, input.sourceId),
            eq(pgCaseSources.revision, input.expectedRevision),
          ),
        )
        .returning(),
    );
    if (!row) return throwPostgresSourceConflict(this.handle.db, input.sourceId);
    return toSource(row);
  }

  async countSourceReferences(
    sourceId: string,
  ): Promise<{ caseDefinitions: number; caseVersions: number; executionRuns: number }> {
    await this.ready();
    const [caseRows, versionRows, runRows] = await Promise.all([
      this.handle.db
        .select({ value: count() })
        .from(pgCaseDefinitions)
        .where(eq(pgCaseDefinitions.sourceId, sourceId)),
      this.handle.db
        .select({ value: count() })
        .from(pgCaseVersions)
        .where(eq(pgCaseVersions.sourceId, sourceId)),
      this.handle.db
        .select({ value: count() })
        .from(pgExecutionRuns)
        .innerJoin(
          pgCaseVersions,
          and(
            eq(pgCaseVersions.caseDefinitionId, pgExecutionRuns.caseDefinitionId),
            eq(pgCaseVersions.version, pgExecutionRuns.caseVersion),
          ),
        )
        .where(eq(pgCaseVersions.sourceId, sourceId)),
    ]);
    return {
      caseDefinitions: caseRows[0]?.value ?? 0,
      caseVersions: versionRows[0]?.value ?? 0,
      executionRuns: runRows[0]?.value ?? 0,
    };
  }

  async detachSourceForCleanup(sourceId: string, objectKey: string): Promise<number> {
    await this.ready();
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      await transaction.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${"case-source-cleanup:" + objectKey}))`,
      );
      await transaction
        .delete(pgCaseSources)
        .where(and(eq(pgCaseSources.id, sourceId), eq(pgCaseSources.lifecycleStatus, "deleting")));
      const rows = await transaction
        .select({ value: count() })
        .from(pgCaseSources)
        .where(eq(pgCaseSources.objectKey, objectKey));
      return rows[0]?.value ?? 0;
    });
  }

  async enqueueSourceDeletion(input: {
    sourceId: string;
    expectedRevision: number;
    cleanupJobId: string;
    objectKey: string;
    availableAt: string;
    updatedAt: string;
  }): Promise<CaseSource> {
    await this.ready();
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const [updated] = await transaction
        .update(pgCaseSources)
        .set({
          lifecycleStatus: "deleting",
          revision: sql`${pgCaseSources.revision} + 1`,
          updatedAt: input.updatedAt,
        })
        .where(
          and(
            eq(pgCaseSources.id, input.sourceId),
            eq(pgCaseSources.revision, input.expectedRevision),
            eq(pgCaseSources.authoritative, false),
          ),
        )
        .returning();
      if (!updated) return throwPostgresSourceConflict(transaction, input.sourceId);
      await transaction
        .insert(pgCleanupJobs)
        .values({
          id: input.cleanupJobId,
          category: "case-source",
          resourceType: "case-source",
          resourceId: input.sourceId,
          objectKey: input.objectKey,
          status: "pending",
          attemptCount: 0,
          availableAt: input.availableAt,
          createdAt: input.updatedAt,
          updatedAt: input.updatedAt,
        })
        .onConflictDoNothing();
      return toSource(updated);
    });
  }

  async getCleanupJob(cleanupJobId: string): Promise<CleanupJob | null> {
    await this.ready();
    const [row] = await this.handle.db
      .select()
      .from(pgCleanupJobs)
      .where(eq(pgCleanupJobs.id, cleanupJobId))
      .limit(1);
    return row ? toCleanupJob(row) : null;
  }

  async completeCleanupJob(input: {
    id: string;
    status: "succeeded" | "failed";
    attemptCount: number;
    errorSummary?: string;
    finishedAt: string;
  }): Promise<void> {
    await this.ready();
    await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      await transaction
        .update(pgCleanupJobs)
        .set({
          status: input.status,
          attemptCount: input.attemptCount,
          errorSummary: input.errorSummary ?? null,
          updatedAt: input.finishedAt,
        })
        .where(eq(pgCleanupJobs.id, input.id));
    });
  }

  async getDashboardSummary(projectIds?: readonly string[]): Promise<DashboardSummary> {
    await this.ready();
    if (projectIds?.length === 0) {
      return { sourceCount: 0, caseCount: 0, methodCount: 0, enabledMethodCount: 0 };
    }
    const sourceScope = projectIds ? inArray(pgCaseSources.projectId, [...projectIds]) : undefined;
    const caseScope = projectIds
      ? inArray(pgCaseDefinitions.projectId, [...projectIds])
      : undefined;
    const [sources, cases, methods, enabled] = await Promise.all([
      this.handle.db.select({ value: count() }).from(pgCaseSources).where(sourceScope),
      this.handle.db.select({ value: count() }).from(pgCaseDefinitions).where(caseScope),
      this.handle.db
        .select({ value: count() })
        .from(pgTestMethods)
        .innerJoin(pgCaseDefinitions, eq(pgCaseDefinitions.id, pgTestMethods.caseDefinitionId))
        .where(caseScope),
      this.handle.db
        .select({ value: count() })
        .from(pgTestMethods)
        .innerJoin(pgCaseDefinitions, eq(pgCaseDefinitions.id, pgTestMethods.caseDefinitionId))
        .where(and(eq(pgTestMethods.enabled, true), ...(caseScope ? [caseScope] : []))),
    ]);
    return {
      sourceCount: sources[0]?.value ?? 0,
      caseCount: cases[0]?.value ?? 0,
      methodCount: methods[0]?.value ?? 0,
      enabledMethodCount: enabled[0]?.value ?? 0,
    };
  }
}

export class PostgresCaseSuiteRepository implements CaseSuiteRepository {
  constructor(private readonly handle: PostgresDatabaseHandle) {}

  async unlinkDdtScopePage(input: Parameters<CaseSuiteRepository["unlinkDdtScopePage"]>[0]) {
    await this.ready();
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const suite = (
        await transaction.execute<{ id: string; locked_by: string | null }>(
          ddtClearSuiteCandidate(input, "postgres"),
        )
      ).rows[0];
      if (!suite) return 0;
      assertCaseSuiteLockOwner({ lockedBy: suite.locked_by }, input.actorId);
      const result = await transaction.execute<{ ddt_case_id: string }>(
        ddtClearSuiteMembers(input, suite.id),
      );
      const removed = result.rows.length;
      for (const statement of recordSuiteMemberChange(
        { ...input, suiteId: suite.id, remark: "清空 DDT 范围" },
        "ddt",
        "remove",
        result.rows.map((row) => row.ddt_case_id),
      ))
        await transaction.execute(statement);
      if (!removed) return 0;
      await touchPostgresSuite(transaction, suite.id, input.actorId, input.updatedAt);
      await this.insertVersionSnapshot(
        transaction,
        suite.id,
        input.versionId,
        "suite.ddt-cases.clear-scope",
        input,
      );
      await transaction.insert(pgAuditEvents).values(ddtClearAudit(input, "tasks", removed));
      await transaction.execute(ddtClearInvalidate(input));
      return removed;
    });
  }

  async archiveReruns(input: Parameters<CaseSuiteRepository["archiveReruns"]>[0]) {
    await this.ready();
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const version = sql`suite.policy_json::jsonb->>'projectVersionId'=${input.projectVersionId}`;
      const candidates = (
        await transaction.execute<{ id: string }>(
          rerunArchiveCandidates(input.projectId, version, true, input.actorId),
        )
      ).rows;
      // A batch may have committed after the candidate statement's MVCC snapshot.
      // Recheck after locking the suites; new starts now wait for these locks.
      const eligible = candidates.length
        ? (
            await transaction.execute<{ id: string }>(sql`
        SELECT suite.id FROM case_suites suite WHERE suite.id IN (${sql.join(
          candidates.map(({ id }) => sql`${id}`),
          sql`,`,
        )})
        AND NOT EXISTS(${activeSuiteBatchQuery(sql`suite.id`)}) ORDER BY suite.id
      `)
          ).rows
        : [];
      const archivedIds = eligible.slice(0, RERUN_ARCHIVE_PAGE_SIZE).map(({ id }) => id);
      if (archivedIds.length) {
        await transaction
          .update(pgCaseSuites)
          .set({
            status: "archived",
            revision: sql`${pgCaseSuites.revision}+1`,
            updatedBy: input.actorId,
            updatedAt: input.archivedAt,
          })
          .where(inArray(pgCaseSuites.id, archivedIds));
        await transaction
          .update(pgCaseSuiteSchedules)
          .set({
            enabled: false,
            updatedAt: input.archivedAt,
            revision: sql`${pgCaseSuiteSchedules.revision}+1`,
          })
          .where(inArray(pgCaseSuiteSchedules.suiteId, archivedIds));
        await transaction.insert(pgAuditEvents).values(
          auditEventRow({
            id: input.auditId,
            actorType: "user",
            actorId: input.actorId,
            action: "case_suite.update",
            resourceType: "case_suite",
            projectId: input.projectId,
            result: "succeeded",
            requestId: input.requestId,
            recordedAt: input.archivedAt,
            details: {
              operation: "archive_reruns",
              count: archivedIds.length,
              projectVersionId: input.projectVersionId,
            },
          }),
        );
        await transaction.execute(
          sql`UPDATE read_model_snapshots SET requested_revision=requested_revision+1,failed=0,refresh_after=${input.archivedAt} WHERE project_id=${input.projectId}`,
        );
      }
      const skippedActive = Number(
        (await transaction.execute<{ count: number }>(busyRerunCount(input.projectId, version)))
          .rows[0]!.count,
      );
      return { archivedIds, hasMore: eligible.length > RERUN_ARCHIVE_PAGE_SIZE, skippedActive };
    });
  }

  async listRoundRecoveryCredentialSources(
    input: RoundRecoveryCredentialSourceQuery,
  ): Promise<RoundRecoveryCredentialSource[]> {
    await this.ready();
    if (input.projectIds?.length === 0) return [];
    return (
      await this.handle.db.execute<RoundRecoveryCredentialSource>(
        roundRecoveryCredentialSourcesQuery(
          input,
          sql`jsonb_array_elements(COALESCE(s.policy_json::jsonb->'roundRecoveryRules', '[]'::jsonb)) AS r(value)`,
          sql`r.value->>'id'`,
          sql`CAST(r.value->>'afterRound' AS INTEGER)`,
          sql`r.value->>'jenkinsJobUrl'`,
        ),
      )
    ).rows;
  }

  async suggestFailureCopyName(input: FailureCaseSuiteNameRequest): Promise<string> {
    await this.ready();
    return this.availableFailureCopyName(this.handle.db, input);
  }

  private async availableFailureCopyName(
    database: Pick<PostgresSuiteTransaction, "execute">,
    input: FailureCaseSuiteNameRequest,
  ): Promise<string> {
    const sequence = new FailureCaseSuiteNameSequence(input);
    let afterId: string | undefined;
    while (true) {
      const { rows } = await database.execute<FailureCaseSuiteNameRow>(
        failureCaseSuiteNamePageQuery(input, sql`policy_json::jsonb->>'projectVersionId'`, afterId),
      );
      sequence.observe(rows.map((row) => row.name));
      if (rows.length < FAILURE_CASE_SUITE_NAME_PAGE_SIZE) return sequence.availableName();
      afterId = rows.at(-1)!.id;
    }
  }

  private async ready(): Promise<void> {
    await this.handle.ready;
  }

  async getFailureCopySource(
    batchId: string,
    projectIds?: readonly string[],
  ): Promise<FailureCaseSuiteSource | null> {
    await this.ready();
    if (projectIds?.length === 0) return null;
    const [row] = await this.handle.db
      .select({
        suiteId: pgRunBatches.suiteId,
        suiteName: pgRunBatches.suiteName,
        projectId: pgRunBatches.projectId,
        status: pgRunBatches.status,
        kind: pgRunBatches.batchKind,
        description: sql<
          string | null
        >`${pgCaseSuiteVersions.snapshotJson}::jsonb ->> 'description'`,
        suitePolicyJson: sql<
          string | null
        >`(${pgCaseSuiteVersions.snapshotJson}::jsonb -> 'policy')::text`,
        batchPolicyJson: pgRunBatches.policyJson,
        priority: pgRunBatches.priority,
        retryLimit: pgRunBatches.retryLimit,
        retryMode: pgRunBatches.retryMode,
        queueTimeoutMs: pgRunBatches.queueTimeoutMs,
        claimTimeoutMs: pgRunBatches.claimTimeoutMs,
        uploadTimeoutMs: pgRunBatches.uploadTimeoutMs,
      })
      .from(pgRunBatches)
      .leftJoin(
        pgCaseSuiteVersions,
        and(
          eq(pgCaseSuiteVersions.suiteId, pgRunBatches.suiteId),
          eq(pgCaseSuiteVersions.version, pgRunBatches.suiteVersion),
        ),
      )
      .where(
        and(
          eq(pgRunBatches.id, batchId),
          ...(projectIds ? [inArray(pgRunBatches.projectId, [...projectIds])] : []),
        ),
      )
      .limit(1);
    if (!row) return null;
    const recoveries = (
      await this.handle.db.execute<FailureCaseSuiteRecovery>(failureSuiteRecoveryQuery(batchId))
    ).rows;
    return toFailureCaseSuiteSource(row, recoveries);
  }

  async listFinalFailureMemberPage(input: {
    batchId: string;
    projectId: string;
    projectVersionId: string;
    afterRunId?: string;
    afterCreatedAt?: string;
    limit: number;
  }): Promise<FailureCaseSuiteMember[]> {
    await this.ready();
    const result = await this.handle.db.execute<
      Omit<FailureCaseSuiteMember, "available" | "createdAt"> & {
        available: number;
        createdAt: string | Date;
      }
    >(failureSuiteMemberQuery(input));
    const rows = result.rows;
    return rows.map((row) => ({
      ...row,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
      available: Boolean(row.available),
    }));
  }

  async create(record: CreateCaseSuiteRecord): Promise<CaseSuite> {
    await this.ready();
    const [row] = await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      await protectPostgresVersionForWrite(transaction, record.policy?.projectVersionId);
      return transaction
        .insert(pgCaseSuites)
        .values({
          id: record.id,
          projectId: record.projectId ?? DEFAULT_PROJECT_ID,
          name: record.name,
          description: record.description ?? null,
          version: 1,
          status: "active",
          enabled: true,
          revision: 1,
          policyJson: JSON.stringify(record.policy ?? defaultCaseSuiteExecutionPolicy),
          ...(record.actorId ? { createdBy: record.actorId, updatedBy: record.actorId } : {}),
          createdAt: record.createdAt,
          updatedAt: record.createdAt,
        })
        .returning();
    });
    if (!row) throw new Error("PostgreSQL did not return the created case suite.");
    return toSuite(row, 0);
  }

  async list(
    limit: number,
    projectIds?: readonly string[],
    projectVersionId?: string,
    page?: { afterId?: string; status?: "active" | "archived" },
    pinnedByUserId?: string,
  ): Promise<CaseSuite[]> {
    await this.ready();
    if (projectIds?.length === 0) return [];
    const rows = await this.handle.db
      .select()
      .from(pgCaseSuites)
      .where(
        and(
          ...(page?.afterId ? [gt(pgCaseSuites.id, page.afterId)] : []),
          ...(page?.status ? [eq(pgCaseSuites.status, page.status)] : []),
          ...(projectIds ? [inArray(pgCaseSuites.projectId, [...projectIds])] : []),
          ...(projectVersionId
            ? [
                sql`(${pgCaseSuites.policyJson}::jsonb ->> 'projectVersionId') = ${projectVersionId}`,
              ]
            : []),
        ),
      )
      .orderBy(
        ...((!page || page.status) && pinnedByUserId
          ? [desc(caseSuitePinPriority(pinnedByUserId, pgCaseSuites.id))]
          : []),
        page && !page.status ? asc(pgCaseSuites.id) : desc(pgCaseSuites.updatedAt),
        asc(pgCaseSuites.id),
      )
      .limit(limit);
    if (!rows.length) return [];
    const suiteIds = rows.map((row) => row.id);
    const [counts, ddtCounts] = await Promise.all([
      this.handle.db
        .select({ suiteId: pgCaseSuiteItems.suiteId, value: count() })
        .from(pgCaseSuiteItems)
        .where(inArray(pgCaseSuiteItems.suiteId, suiteIds))
        .groupBy(pgCaseSuiteItems.suiteId),
      this.handle.db
        .select({ suiteId: pgCaseSuiteDdtItems.suiteId, value: count() })
        .from(pgCaseSuiteDdtItems)
        .where(inArray(pgCaseSuiteDdtItems.suiteId, suiteIds))
        .groupBy(pgCaseSuiteDdtItems.suiteId),
    ]);
    const countBySuite = new Map(counts.map((row) => [row.suiteId, row.value]));
    for (const row of ddtCounts) {
      countBySuite.set(row.suiteId, (countBySuite.get(row.suiteId) ?? 0) + row.value);
    }
    return rows.map((row) => toSuite(row, countBySuite.get(row.id) ?? 0));
  }

  async listOptions(
    projectId: string,
    projectVersionId: string,
    limit: number,
    includeIds: readonly string[],
  ) {
    await this.ready();
    return this.handle.db
      .select({ id: pgCaseSuites.id, name: pgCaseSuites.name })
      .from(pgCaseSuites)
      .where(
        and(
          eq(pgCaseSuites.projectId, projectId),
          sql`(${pgCaseSuites.policyJson}::jsonb ->> 'projectVersionId') = ${projectVersionId}`,
        ),
      )
      .orderBy(
        ...(includeIds.length
          ? [desc(sql`CASE WHEN ${inArray(pgCaseSuites.id, [...includeIds])} THEN 1 ELSE 0 END`)]
          : []),
        desc(pgCaseSuites.updatedAt),
        asc(pgCaseSuites.id),
      )
      .limit(limit);
  }

  async listPinnedSuiteIds(userId: string, suiteIds: readonly string[]): Promise<string[]> {
    await this.ready();
    if (!suiteIds.length) return [];
    const rows = await this.handle.db
      .select({ suiteId: pgCaseSuitePins.suiteId })
      .from(pgCaseSuitePins)
      .where(
        and(eq(pgCaseSuitePins.userId, userId), inArray(pgCaseSuitePins.suiteId, [...suiteIds])),
      );
    return rows.map((row) => row.suiteId);
  }

  async setPinned(input: {
    userId: string;
    suiteId: string;
    pinned: boolean;
    createdAt: string;
  }): Promise<void> {
    await this.ready();
    await retryPostgresWrite(async () => {
      if (input.pinned) {
        await this.handle.db
          .insert(pgCaseSuitePins)
          .values({ userId: input.userId, suiteId: input.suiteId, createdAt: input.createdAt })
          .onConflictDoNothing();
        return;
      }
      await this.handle.db
        .delete(pgCaseSuitePins)
        .where(
          and(eq(pgCaseSuitePins.userId, input.userId), eq(pgCaseSuitePins.suiteId, input.suiteId)),
        );
    });
  }

  async getSummary(suiteId: string, projectIds?: readonly string[]): Promise<CaseSuite | null> {
    await this.ready();
    if (projectIds?.length === 0) return null;
    const [rows, counts, ddtCounts] = await Promise.all([
      this.handle.db
        .select()
        .from(pgCaseSuites)
        .where(
          and(
            eq(pgCaseSuites.id, suiteId),
            ...(projectIds ? [inArray(pgCaseSuites.projectId, [...projectIds])] : []),
          ),
        )
        .limit(1),
      this.handle.db
        .select({ value: count() })
        .from(pgCaseSuiteItems)
        .where(eq(pgCaseSuiteItems.suiteId, suiteId)),
      this.handle.db
        .select({ value: count() })
        .from(pgCaseSuiteDdtItems)
        .where(eq(pgCaseSuiteDdtItems.suiteId, suiteId)),
    ]);
    const row = rows[0];
    if (!row) return null;
    return toSuite(row, (counts[0]?.value ?? 0) + (ddtCounts[0]?.value ?? 0));
  }

  async listExportRowsPage(input: CaseSuiteExportPageQuery): Promise<CaseSuiteExportRow[]> {
    await this.ready();
    if (input.projectIds?.length === 0) return [];
    const limit = Math.max(1, Math.min(input.limit, 1_000));
    if (input.memberType === "standard") {
      return this.handle.db
        .select({
          memberId: pgCaseSuiteItems.id,
          casePath: pgCaseDefinitions.className,
          displayName: pgCaseDefinitions.displayName,
        })
        .from(pgCaseSuiteItems)
        .innerJoin(pgCaseSuites, eq(pgCaseSuites.id, pgCaseSuiteItems.suiteId))
        .innerJoin(pgCaseDefinitions, eq(pgCaseDefinitions.id, pgCaseSuiteItems.caseDefinitionId))
        .where(
          and(
            eq(pgCaseSuiteItems.suiteId, input.suiteId),
            ...(input.afterMemberId ? [gt(pgCaseSuiteItems.id, input.afterMemberId)] : []),
            ...(input.projectIds ? [inArray(pgCaseSuites.projectId, [...input.projectIds])] : []),
          ),
        )
        .orderBy(asc(pgCaseSuiteItems.id))
        .limit(limit);
    }

    const rows = await this.handle.db
      .select({
        memberId: pgCaseSuiteDdtItems.id,
        casePath: pgCaseDefinitions.className,
        displayName: pgDdtCases.caseId,
      })
      .from(pgCaseSuiteDdtItems)
      .innerJoin(pgCaseSuites, eq(pgCaseSuites.id, pgCaseSuiteDdtItems.suiteId))
      .innerJoin(pgDdtCases, eq(pgDdtCases.id, pgCaseSuiteDdtItems.ddtCaseId))
      .leftJoin(
        pgCaseDefinitions,
        eq(pgCaseDefinitions.id, sql`${sql.raw(ddtExecutionClassIdSql)}`),
      )
      .where(
        and(
          eq(pgCaseSuiteDdtItems.suiteId, input.suiteId),
          ...(input.afterMemberId ? [gt(pgCaseSuiteDdtItems.id, input.afterMemberId)] : []),
          ...(input.projectIds ? [inArray(pgCaseSuites.projectId, [...input.projectIds])] : []),
        ),
      )
      .orderBy(asc(pgCaseSuiteDdtItems.id))
      .limit(limit);
    return rows.map((row) => ({ ...row, casePath: row.casePath ?? "" }));
  }

  async get(suiteId: string, projectIds?: readonly string[]): Promise<CaseSuiteDetails | null> {
    return this.readDetails(suiteId, projectIds);
  }

  async listMemberPage(input: import("@autoforge/application").CaseSuiteMemberPageQuery) {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 250)
      throw new Error("Suite member page size must be between 1 and 250.");
    const details = await this.readDetails(input.suiteId, input.projectIds, input);
    return details ? { items: details.items, ddtItems: details.ddtItems } : null;
  }

  private async readDetails(
    suiteId: string,
    projectIds?: readonly string[],
    page?: import("@autoforge/application").CaseSuiteMemberPageQuery,
  ): Promise<CaseSuiteDetails | null> {
    await this.ready();
    if (projectIds?.length === 0) return null;
    const [suite] = await this.handle.db
      .select()
      .from(pgCaseSuites)
      .where(
        and(
          eq(pgCaseSuites.id, suiteId),
          ...(projectIds ? [inArray(pgCaseSuites.projectId, [...projectIds])] : []),
        ),
      )
      .limit(1);
    if (!suite) return null;
    const itemRowsQuery = this.handle.db
      .select()
      .from(pgCaseSuiteItems)
      .where(
        and(
          eq(pgCaseSuiteItems.suiteId, suiteId),
          ...(page?.afterCaseMemberId ? [gt(pgCaseSuiteItems.id, page.afterCaseMemberId)] : []),
        ),
      )
      .orderBy(
        ...(page
          ? [asc(pgCaseSuiteItems.id)]
          : [asc(pgCaseSuiteItems.addedAt), asc(pgCaseSuiteItems.id)]),
      )
      .$dynamic();
    if (page) itemRowsQuery.limit(page.limit);
    const itemRows = await itemRowsQuery;
    const ids = itemRows.map((row) => row.caseDefinitionId);
    const definitions = [];
    const methodRows = [];
    for (const idBatch of batchesOf(ids, RELATIONAL_ID_QUERY_BATCH_SIZE)) {
      const [definitionBatch, methodBatch] = await Promise.all([
        this.handle.db
          .select()
          .from(pgCaseDefinitions)
          .where(inArray(pgCaseDefinitions.id, idBatch)),
        this.handle.db
          .select()
          .from(pgTestMethods)
          .where(inArray(pgTestMethods.caseDefinitionId, idBatch)),
      ]);
      definitions.push(...definitionBatch);
      methodRows.push(...methodBatch);
    }
    const methods = new Map<string, TestMethod[]>();
    for (const row of methodRows) {
      const values = methods.get(row.caseDefinitionId) ?? [];
      values.push(toMethod(row));
      methods.set(row.caseDefinitionId, values);
    }
    const byId = new Map(
      definitions.map((row) => [
        row.id,
        {
          id: row.id,
          projectId: row.projectId,
          ...(row.projectVersionId ? { projectVersionId: row.projectVersionId } : {}),
          ...(row.testStageId ? { testStageId: row.testStageId } : {}),
          directoryPath: row.directoryPath,
          sourceId: row.sourceId,
          className: row.className,
          packageName: row.packageName,
          displayName: row.displayName,
          description: row.description,
          tags: stringArray(row.tagsJson),
          enabled: row.enabled,
          archived: row.archived,
          groups: stringArray(row.groupsJson),
          parameters: stringRecord(row.parametersJson),
          currentVersion: row.currentVersion,
          revision: row.revision,
          ...(row.updatedBy ? { updatedBy: row.updatedBy } : {}),
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          methods: methods.get(row.id) ?? [],
        } satisfies CaseDefinitionWithMethods,
      ]),
    );
    const items = itemRows.flatMap((row) => {
      const definition = byId.get(row.caseDefinitionId);
      return definition
        ? [{ id: row.id, suiteId: row.suiteId, caseDefinition: definition, addedAt: row.addedAt }]
        : [];
    });
    const ddtItemRowsQuery = this.handle.db
      .select()
      .from(pgCaseSuiteDdtItems)
      .where(
        and(
          eq(pgCaseSuiteDdtItems.suiteId, suiteId),
          ...(page?.afterDdtMemberId ? [gt(pgCaseSuiteDdtItems.id, page.afterDdtMemberId)] : []),
        ),
      )
      .orderBy(
        ...(page
          ? [asc(pgCaseSuiteDdtItems.id)]
          : [asc(pgCaseSuiteDdtItems.addedAt), asc(pgCaseSuiteDdtItems.id)]),
      )
      .$dynamic();
    if (page) ddtItemRowsQuery.limit(page.limit);
    const ddtItemRows = await ddtItemRowsQuery;
    const ddtIds = ddtItemRows.map((item) => item.ddtCaseId);
    const loadedDdtRows = [];
    for (const idBatch of batchesOf(ddtIds, RELATIONAL_ID_QUERY_BATCH_SIZE)) {
      loadedDdtRows.push(
        ...(await this.handle.db
          .select({
            ...getTableColumns(pgDdtCases),
            requirementCategoryId: sql<string | null>`${sql.raw(ddtRequirementCategoryIdSql)}`,
            executionCaseDefinitionId: sql<string | null>`${sql.raw(ddtExecutionClassIdSql)}`,
          })
          .from(pgDdtCases)
          .where(inArray(pgDdtCases.id, idBatch))),
      );
    }
    const ddtRows = freezeDdtSrExecutionClasses(loadedDdtRows);
    const executionIds = [
      ...new Set(
        ddtRows.flatMap((row) =>
          row.executionCaseDefinitionId ? [row.executionCaseDefinitionId] : [],
        ),
      ),
    ];
    const executionRows = [];
    for (const idBatch of batchesOf(executionIds, RELATIONAL_ID_QUERY_BATCH_SIZE)) {
      executionRows.push(
        ...(await this.handle.db
          .select()
          .from(pgCaseDefinitions)
          .where(inArray(pgCaseDefinitions.id, idBatch))),
      );
    }
    const executionClasses = new Map(executionRows.map((row) => [row.id, row]));
    const ddtDefinitions = new Map<string, DdtCase>(
      ddtRows.map((row) => [
        row.id,
        {
          id: row.id,
          projectId: row.projectId,
          projectVersionId: row.projectVersionId,
          testStageId: row.testStageId,
          caseId: row.caseId,
          srNum: row.srNum,
          kind: row.caseKind,
          data: JSON.parse(row.dataJson) as DdtCase["data"],
          sourceName: row.sourceName,
          revision: row.revision,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          ...(row.updatedBy ? { updatedBy: row.updatedBy } : {}),
          ...toPostgresDdtExecutionClass(row.executionCaseDefinitionId, executionClasses),
        },
      ]),
    );
    const ddtItems = ddtItemRows.flatMap((row) => {
      const ddtCase = ddtDefinitions.get(row.ddtCaseId);
      return ddtCase ? [{ id: row.id, suiteId: row.suiteId, ddtCase, addedAt: row.addedAt }] : [];
    });
    return { ...toSuite(suite, items.length + ddtItems.length), items, ddtItems };
  }

  async getRoundRecoveryCredentials(
    suiteId: string,
    ruleIds: readonly string[],
  ): Promise<Record<string, string>> {
    await this.ready();
    if (ruleIds.length === 0) return {};
    const rows = [];
    for (const ids of batchesOf(ruleIds, RELATIONAL_ID_QUERY_BATCH_SIZE)) {
      rows.push(
        ...(await this.handle.db
          .select()
          .from(pgCaseSuiteRoundRecoveryCredentials)
          .where(
            and(
              eq(pgCaseSuiteRoundRecoveryCredentials.suiteId, suiteId),
              inArray(pgCaseSuiteRoundRecoveryCredentials.ruleId, ids),
            ),
          )),
      );
    }
    return Object.fromEntries(rows.map((row) => [row.ruleId, row.apiKeyCiphertext]));
  }

  async findMemberCaseDefinitionIds(
    suiteId: string,
    candidateIds: readonly string[],
  ): Promise<string[]> {
    await this.ready();
    if (candidateIds.length === 0) return [];
    const memberIds: string[] = [];
    for (const ids of batchesOf(candidateIds, RELATIONAL_ID_QUERY_BATCH_SIZE)) {
      const rows = await this.handle.db
        .select({ caseDefinitionId: pgCaseSuiteItems.caseDefinitionId })
        .from(pgCaseSuiteItems)
        .where(
          and(
            eq(pgCaseSuiteItems.suiteId, suiteId),
            inArray(pgCaseSuiteItems.caseDefinitionId, ids),
          ),
        );
      memberIds.push(...rows.map((row) => row.caseDefinitionId));
    }
    return memberIds;
  }

  async findMemberDdtCaseIds(suiteId: string, candidateIds: readonly string[]): Promise<string[]> {
    await this.ready();
    if (candidateIds.length === 0) return [];
    const memberIds: string[] = [];
    for (const ids of batchesOf(candidateIds, RELATIONAL_ID_QUERY_BATCH_SIZE)) {
      const rows = await this.handle.db
        .select({ ddtCaseId: pgCaseSuiteDdtItems.ddtCaseId })
        .from(pgCaseSuiteDdtItems)
        .where(
          and(
            eq(pgCaseSuiteDdtItems.suiteId, suiteId),
            inArray(pgCaseSuiteDdtItems.ddtCaseId, ids),
          ),
        );
      memberIds.push(...rows.map((row) => row.ddtCaseId));
    }
    return memberIds;
  }

  async listMemberChanges(suiteId: string, cursor: string | undefined, limit: number) {
    await this.ready();
    const rows = (await this.handle.db.execute(suiteMemberChangesQuery(suiteId, cursor, limit)))
      .rows as CaseSuiteMemberChange[];
    return membershipPage(rows, limit, (row) => row.id);
  }

  async listMemberChangeItems(
    suiteId: string,
    changeId: string,
    cursor: string | undefined,
    limit: number,
  ) {
    await this.ready();
    const rows = (
      await this.handle.db.execute(suiteMemberChangeItemsQuery(suiteId, changeId, cursor, limit))
    ).rows as CaseSuiteChangedMember[];
    return membershipPage(rows, limit, (row) => row.caseId);
  }

  async listMarkerMembers(
    suiteId: string,
    kind: CaseSuiteMemberKind,
    cursor: string | undefined,
    limit: number,
    search: string,
  ) {
    await this.ready();
    const rows = (
      await this.handle.db.execute(suiteMarkerMembersQuery(suiteId, kind, cursor, limit, search))
    ).rows as StoredMarkerMember[];
    return membershipPage(rows.map(markerMember), limit, (row) => row.memberId);
  }

  async updateMemberMarkers(input: CaseSuiteMarkerWrite): Promise<CaseSuite> {
    await this.ready();
    await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const suite = await lockPostgresSuiteMutationState(transaction, input.suiteId);
      assertCaseSuiteActive(suite);
      const [current] = await transaction
        .select({ revision: pgCaseSuites.revision })
        .from(pgCaseSuites)
        .where(eq(pgCaseSuites.id, input.suiteId));
      if (current?.revision !== input.expectedRevision)
        await throwPostgresSuiteConflict(transaction, input.suiteId);
      const affected: Record<CaseSuiteMemberKind, string[]> = { standard: [], ddt: [] };
      for (const edits of batchesOf(input.edits, 200)) {
        for (const kind of ["standard", "ddt"] as const) {
          const selected = edits.filter((row) => row.kind === kind);
          if (!selected.length) continue;
          const query = suiteMarkerTargetQuery(
            input.suiteId,
            kind,
            selected.map((row) => row.memberId),
          );
          const targets = (await transaction.execute(query)).rows as SuiteMarkerTarget[];
          const changed = changedSuiteMarkerTargets(selected, targets);
          for (const statement of writeSuiteMarkers(kind, changed))
            await transaction.execute(statement);
          affected[kind].push(...changed.map((row) => row.caseId));
        }
      }
      if (!affected.standard.length && !affected.ddt.length) return;
      for (const statement of recordSuiteMarkerChanges(input, affected))
        await transaction.execute(statement);
      await touchPostgresSuite(transaction, input.suiteId, input.actorId, input.updatedAt);
      await this.insertVersionSnapshot(
        transaction,
        input.suiteId,
        input.versionId,
        "suite.markers.update",
        input,
      );
    });
    const suite = await this.getSummary(input.suiteId);
    if (!suite) throw new Error(`Case suite ${input.suiteId} does not exist.`);
    return suite;
  }

  async addCases(input: Parameters<CaseSuiteRepository["addCases"]>[0]): Promise<CaseSuite> {
    await this.ready();
    await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      assertCaseSuiteEditable(
        await lockPostgresSuiteMutationState(transaction, input.suiteId),
        input.actorId,
        input,
      );
      if (!input.items.length) return;
      const added: string[] = [];
      for (const items of batchesOf(input.items, POSTGRES_WRITE_BATCH_SIZE)) {
        const inserted = await transaction
          .insert(pgCaseSuiteItems)
          .values(
            items.map((item) => ({
              id: item.id,
              suiteId: input.suiteId,
              caseDefinitionId: item.caseDefinitionId,
              addedAt: input.updatedAt,
            })),
          )
          .onConflictDoNothing()
          .returning({ caseId: pgCaseSuiteItems.caseDefinitionId });
        for (const row of inserted) added.push(row.caseId);
      }
      if (added.length > 0) {
        for (const statement of recordSuiteMemberChange(input, "standard", "add", added))
          await transaction.execute(statement);
        await transaction
          .update(pgCaseSuites)
          .set({
            version: sql`${pgCaseSuites.version} + 1`,
            revision: sql`${pgCaseSuites.revision} + 1`,
            ...(input.actorId ? { updatedBy: input.actorId } : {}),
            updatedAt: input.updatedAt,
          })
          .where(eq(pgCaseSuites.id, input.suiteId));
        await this.insertVersionSnapshot(
          transaction,
          input.suiteId,
          input.versionId,
          "suite.cases.add",
          input,
        );
      }
    });
    const suite = await this.getSummary(input.suiteId);
    if (!suite) throw new Error(`Case suite ${input.suiteId} does not exist.`);
    return suite;
  }

  async removeCases(input: Parameters<CaseSuiteRepository["removeCases"]>[0]): Promise<CaseSuite> {
    await this.ready();
    await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      assertCaseSuiteEditable(
        await lockPostgresSuiteMutationState(transaction, input.suiteId),
        input.actorId,
        input,
      );
      const removed: string[] = [];
      for (const ids of batchesOf(input.caseDefinitionIds, POSTGRES_WRITE_BATCH_SIZE)) {
        const deleted = await transaction
          .delete(pgCaseSuiteItems)
          .where(
            and(
              eq(pgCaseSuiteItems.suiteId, input.suiteId),
              inArray(pgCaseSuiteItems.caseDefinitionId, ids),
            ),
          )
          .returning({ caseId: pgCaseSuiteItems.caseDefinitionId });
        for (const row of deleted) removed.push(row.caseId);
      }
      if (removed.length > 0) {
        for (const statement of recordSuiteMemberChange(input, "standard", "remove", removed))
          await transaction.execute(statement);
        await transaction
          .update(pgCaseSuites)
          .set({
            version: sql`${pgCaseSuites.version} + 1`,
            revision: sql`${pgCaseSuites.revision} + 1`,
            ...(input.actorId ? { updatedBy: input.actorId } : {}),
            updatedAt: input.updatedAt,
          })
          .where(eq(pgCaseSuites.id, input.suiteId));
        await this.insertVersionSnapshot(
          transaction,
          input.suiteId,
          input.versionId,
          "suite.cases.remove-bulk",
          input,
        );
      }
    });
    const suite = await this.getSummary(input.suiteId);
    if (!suite) throw new Error(`Case suite ${input.suiteId} does not exist.`);
    return suite;
  }

  async addDdtCases(input: Parameters<CaseSuiteRepository["addDdtCases"]>[0]): Promise<CaseSuite> {
    await this.ready();
    await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      assertCaseSuiteEditable(
        await lockPostgresSuiteMutationState(transaction, input.suiteId),
        input.actorId,
        input,
      );
      const added: string[] = [];
      for (const items of batchesOf(input.items, POSTGRES_WRITE_BATCH_SIZE)) {
        const inserted = await transaction
          .insert(pgCaseSuiteDdtItems)
          .values(
            items.map((item) => ({
              id: item.id,
              suiteId: input.suiteId,
              ddtCaseId: item.ddtCaseId,
              addedAt: input.updatedAt,
            })),
          )
          .onConflictDoNothing()
          .returning({ caseId: pgCaseSuiteDdtItems.ddtCaseId });
        for (const row of inserted) added.push(row.caseId);
      }
      if (added.length > 0) {
        for (const statement of recordSuiteMemberChange(input, "ddt", "add", added))
          await transaction.execute(statement);
        await touchPostgresSuite(transaction, input.suiteId, input.actorId, input.updatedAt);
        await this.insertVersionSnapshot(
          transaction,
          input.suiteId,
          input.versionId,
          "suite.ddt-cases.add",
          input,
        );
      }
    });
    const suite = await this.getSummary(input.suiteId);
    if (!suite) throw new Error(`Case suite ${input.suiteId} does not exist.`);
    return suite;
  }

  async removeDdtCases(
    input: Parameters<CaseSuiteRepository["removeDdtCases"]>[0],
  ): Promise<CaseSuite> {
    await this.ready();
    await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      assertCaseSuiteEditable(
        await lockPostgresSuiteMutationState(transaction, input.suiteId),
        input.actorId,
        input,
      );
      const removed: string[] = [];
      for (const ids of batchesOf(input.ddtCaseIds, POSTGRES_WRITE_BATCH_SIZE)) {
        const deleted = await transaction
          .delete(pgCaseSuiteDdtItems)
          .where(
            and(
              eq(pgCaseSuiteDdtItems.suiteId, input.suiteId),
              inArray(pgCaseSuiteDdtItems.ddtCaseId, ids),
            ),
          )
          .returning({ caseId: pgCaseSuiteDdtItems.ddtCaseId });
        for (const row of deleted) removed.push(row.caseId);
      }
      if (removed.length > 0) {
        for (const statement of recordSuiteMemberChange(input, "ddt", "remove", removed))
          await transaction.execute(statement);
        await touchPostgresSuite(transaction, input.suiteId, input.actorId, input.updatedAt);
        await this.insertVersionSnapshot(
          transaction,
          input.suiteId,
          input.versionId,
          "suite.ddt-cases.remove-bulk",
          input,
        );
      }
    });
    const suite = await this.getSummary(input.suiteId);
    if (!suite) throw new Error(`Case suite ${input.suiteId} does not exist.`);
    return suite;
  }

  async updateSuite(input: UpdateCaseSuiteRecord): Promise<CaseSuite> {
    await this.ready();
    await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      await protectPostgresVersionForWrite(transaction, input.policy?.projectVersionId);
      assertCaseSuiteUpdateAllowed(
        await lockPostgresSuiteMutationState(transaction, input.suiteId),
        input,
        input.actorId,
      );
      if (input.archived === true) {
        const active = (
          await transaction.execute<{ id: string }>(activeSuiteBatchQuery(input.suiteId))
        ).rows[0];
        assertCaseSuiteCanArchive(active);
      }
      const patch: Record<string, unknown> = {
        version: sql`${pgCaseSuites.version} + 1`,
        revision: sql`${pgCaseSuites.revision} + 1`,
        updatedAt: input.updatedAt,
      };
      if (input.name !== undefined) patch.name = input.name;
      if (input.description !== undefined) patch.description = input.description;
      if (input.enabled !== undefined) patch.enabled = input.enabled;
      if (input.archived !== undefined) patch.status = input.archived ? "archived" : "active";
      if (input.policy !== undefined) patch.policyJson = JSON.stringify(input.policy);
      if (input.actorId) patch.updatedBy = input.actorId;
      const updated = await transaction
        .update(pgCaseSuites)
        .set(patch)
        .where(
          and(
            eq(pgCaseSuites.id, input.suiteId),
            eq(pgCaseSuites.revision, input.expectedRevision),
          ),
        )
        .returning({ id: pgCaseSuites.id });
      if (updated.length !== 1) await throwPostgresSuiteConflict(transaction, input.suiteId);
      if (input.archived === true)
        await transaction
          .update(pgCaseSuiteSchedules)
          .set({
            enabled: false,
            updatedAt: input.updatedAt,
            revision: sql`${pgCaseSuiteSchedules.revision} + 1`,
          })
          .where(
            and(
              eq(pgCaseSuiteSchedules.suiteId, input.suiteId),
              eq(pgCaseSuiteSchedules.enabled, true),
            ),
          );
      for (const [ruleId, apiKeyCiphertext] of Object.entries(
        input.roundRecoveryCredentialUpserts ?? {},
      )) {
        await transaction
          .insert(pgCaseSuiteRoundRecoveryCredentials)
          .values({
            suiteId: input.suiteId,
            ruleId,
            apiKeyCiphertext,
            updatedAt: input.updatedAt,
          })
          .onConflictDoUpdate({
            target: [
              pgCaseSuiteRoundRecoveryCredentials.suiteId,
              pgCaseSuiteRoundRecoveryCredentials.ruleId,
            ],
            set: { apiKeyCiphertext, updatedAt: input.updatedAt },
          });
      }
      if (input.policy) {
        const activeRuleIds = input.policy.roundRecoveryRules.map((rule) => rule.id);
        await transaction
          .delete(pgCaseSuiteRoundRecoveryCredentials)
          .where(
            activeRuleIds.length === 0
              ? eq(pgCaseSuiteRoundRecoveryCredentials.suiteId, input.suiteId)
              : and(
                  eq(pgCaseSuiteRoundRecoveryCredentials.suiteId, input.suiteId),
                  notInArray(pgCaseSuiteRoundRecoveryCredentials.ruleId, activeRuleIds),
                ),
          );
      }
      await this.insertVersionSnapshot(
        transaction,
        input.suiteId,
        input.versionId,
        input.changeReason,
        input,
      );
    });
    const suite = await this.getSummary(input.suiteId);
    if (!suite) throw new Error(`Case suite ${input.suiteId} does not exist.`);
    return suite;
  }

  async setLock(input: Parameters<CaseSuiteRepository["setLock"]>[0]): Promise<CaseSuite> {
    await this.ready();
    await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      assertCaseSuiteLockOwner(
        await lockPostgresSuiteMutationState(transaction, input.suiteId),
        input.actorId,
      );
      const [saved] = await transaction
        .update(pgCaseSuites)
        .set({
          lockedBy: input.locked ? input.actorId : null,
          lockedByName: input.locked ? input.actorName : null,
          lockedAt: input.locked ? input.updatedAt : null,
          ...(!input.locked ? { lockEditorsJson: EMPTY_CASE_SUITE_LOCK_EDITORS } : {}),
          revision: sql`${pgCaseSuites.revision} + 1`,
          updatedAt: input.updatedAt,
        })
        .where(
          and(
            eq(pgCaseSuites.id, input.suiteId),
            eq(pgCaseSuites.revision, input.expectedRevision),
          ),
        )
        .returning({ id: pgCaseSuites.id });
      if (!saved) await throwPostgresSuiteConflict(transaction, input.suiteId);
    });
    return (await this.getSummary(input.suiteId))!;
  }

  async listLockEditorAccounts(userIds: readonly string[]): Promise<CaseSuiteLockEditorAccount[]> {
    if (!userIds.length) return [];
    await this.ready();
    return (
      await this.handle.db.execute<CaseSuiteLockEditorAccount>(
        caseSuiteLockEditorAccountsById(userIds),
      )
    ).rows;
  }

  async searchLockEditorAccounts(ownerId: string, query: string, limit: number) {
    await this.ready();
    return (
      await this.handle.db.execute<CaseSuiteLockEditorAccount>(
        searchCaseSuiteLockEditorAccounts(ownerId, query, limit),
      )
    ).rows;
  }

  async setLockEditors(input: Parameters<CaseSuiteRepository["setLockEditors"]>[0]) {
    await this.ready();
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const suite = await lockPostgresSuiteMutationState(transaction, input.suiteId);
      assertCaseSuiteEditorListOwner(suite, input.actorId);
      assertCaseSuiteRevision(suite.revision, input.expectedRevision);
      const accounts = input.userIds.length
        ? (
            await transaction.execute<CaseSuiteLockEditorAccount>(
              caseSuiteLockEditorAccountsById(input.userIds),
            )
          ).rows
        : [];
      validateCaseSuiteLockEditorAccounts(
        input.userIds,
        accounts,
        input.actorId,
        suite.lockEditorIds ?? [],
      );
      const lockEditorsJson = serializeCaseSuiteLockEditors(input.userIds);
      if (suite.lockEditorsJson === lockEditorsJson)
        return { revision: suite.revision, items: accounts };
      await transaction
        .update(pgCaseSuites)
        .set({
          lockEditorsJson,
          revision: sql`${pgCaseSuites.revision} + 1`,
          updatedAt: input.updatedAt,
        })
        .where(eq(pgCaseSuites.id, input.suiteId));
      return { revision: suite.revision + 1, items: accounts };
    });
  }

  async deleteSuite(input: {
    suiteId: string;
    expectedRevision: number;
    actorId?: string;
  }): Promise<void> {
    await this.ready();
    await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      assertCaseSuiteLockOwner(
        await lockPostgresSuiteMutationState(transaction, input.suiteId),
        input.actorId,
      );
      const deleted = await transaction
        .delete(pgCaseSuites)
        .where(
          and(
            eq(pgCaseSuites.id, input.suiteId),
            eq(pgCaseSuites.revision, input.expectedRevision),
          ),
        )
        .returning({ id: pgCaseSuites.id });
      if (deleted.length !== 1) await throwPostgresSuiteConflict(transaction, input.suiteId);
      await transaction
        .delete(pgCaseSuiteSchedules)
        .where(eq(pgCaseSuiteSchedules.suiteId, input.suiteId));
      // Keep immutable versions for existing batches, including failure-task creation.
    });
  }

  async copySuite(input: CopyCaseSuiteRecord): Promise<CaseSuite> {
    const { markerSource } = input;
    const projectId = input.projectId ?? DEFAULT_PROJECT_ID;
    await this.ready();
    await runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      await protectPostgresVersionForWrite(transaction, input.policy.projectVersionId);
      let name = input.name;
      if (input.failureCopyName) {
        const scope = JSON.stringify([
          "failure-case-suite-name",
          input.failureCopyName.projectId,
          input.failureCopyName.projectVersionId,
        ]);
        // Serialize automatic name allocation across Web nodes in this project version.
        await transaction.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${scope}, 0))`);
        name = await this.availableFailureCopyName(transaction, input.failureCopyName);
      }
      if (input.failureBatchId) {
        const result = await transaction.execute<FailureCopyValidation>(
          failureCopyValidationQuery(input),
        );
        assertFailureCopyValidation(result.rows[0]!, input);
      }
      if (input.ifAbsent) {
        await transaction.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${input.id}, 0))`,
        );
        const [existing] = await transaction
          .select({ id: pgCaseSuites.id })
          .from(pgCaseSuites)
          .where(eq(pgCaseSuites.id, input.id))
          .limit(1);
        if (existing) return;
      }
      if (markerSource) {
        const [source] = await transaction
          .select({ revision: pgCaseSuites.revision })
          .from(pgCaseSuites)
          .where(
            and(eq(pgCaseSuites.id, markerSource.suiteId), eq(pgCaseSuites.projectId, projectId)),
          )
          .for("share");
        assertCaseSuiteRevision(source?.revision, markerSource.revision);
      }
      await transaction.insert(pgCaseSuites).values({
        id: input.id,
        projectId,
        name,
        isRerun: Boolean(input.failureBatchId),
        description: input.description ?? null,
        version: 1,
        status: "active",
        enabled: input.enabled ?? true,
        revision: 1,
        policyJson: JSON.stringify(input.policy),
        ...(input.actorId ? { createdBy: input.actorId, updatedBy: input.actorId } : {}),
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      });
      if (input.items.length) {
        for (const items of batchesOf(input.items, POSTGRES_WRITE_BATCH_SIZE)) {
          await transaction.insert(pgCaseSuiteItems).values(
            items.map((item) => ({
              id: item.id,
              suiteId: input.id,
              caseDefinitionId: item.caseDefinitionId,
              addedAt: input.createdAt,
            })),
          );
        }
      }
      if (input.ddtItems?.length) {
        for (const items of batchesOf(input.ddtItems, POSTGRES_WRITE_BATCH_SIZE)) {
          await transaction.insert(pgCaseSuiteDdtItems).values(
            items.map((item) => ({
              id: item.id,
              suiteId: input.id,
              ddtCaseId: item.ddtCaseId,
              addedAt: input.createdAt,
            })),
          );
        }
      }
      const recoveryCredentials = Object.entries(input.roundRecoveryCredentials ?? {});
      if (recoveryCredentials.length > 0) {
        await transaction.insert(pgCaseSuiteRoundRecoveryCredentials).values(
          recoveryCredentials.map(([ruleId, apiKeyCiphertext]) => ({
            suiteId: input.id,
            ruleId,
            apiKeyCiphertext,
            updatedAt: input.createdAt,
          })),
        );
      }
      if (markerSource) {
        for (const statement of copySuiteMemberMarkers(markerSource.suiteId, input.id)) {
          await transaction.execute(statement);
        }
      }
      await this.insertVersionSnapshot(transaction, input.id, input.versionId, "suite.copy", {
        ...(input.actorId ? { actorId: input.actorId } : {}),
        updatedAt: input.createdAt,
      });
    });
    const suite = await this.getSummary(input.id);
    if (!suite) throw new Error(`Case suite ${input.id} does not exist after copy.`);
    return suite;
  }

  // 在变更事务内基于最新状态写版本快照，版本号与 case_suites.version 保持一致。
  private async insertVersionSnapshot(
    transaction: PostgresSuiteTransaction,
    suiteId: string,
    versionId: string,
    changeReason: string,
    input: { actorId?: string; updatedAt: string },
  ): Promise<void> {
    const [row] = await transaction
      .select()
      .from(pgCaseSuites)
      .where(eq(pgCaseSuites.id, suiteId))
      .limit(1);
    if (!row) throw new DomainError("CASE_SUITE_NOT_FOUND", "指定的用例任务不存在。");
    const itemIds = (
      await transaction
        .select({ caseDefinitionId: pgCaseSuiteItems.caseDefinitionId })
        .from(pgCaseSuiteItems)
        .where(eq(pgCaseSuiteItems.suiteId, suiteId))
    ).map((item) => item.caseDefinitionId);
    const ddtItemIds = (
      await transaction
        .select({ ddtCaseId: pgCaseSuiteDdtItems.ddtCaseId })
        .from(pgCaseSuiteDdtItems)
        .where(eq(pgCaseSuiteDdtItems.suiteId, suiteId))
    ).map((item) => item.ddtCaseId);
    const snapshot = buildCaseSuiteVersionSnapshot(
      toSuite(row, itemIds.length + ddtItemIds.length),
      itemIds,
      ddtItemIds,
    );
    await transaction.insert(pgCaseSuiteVersions).values({
      id: versionId,
      suiteId,
      version: row.version,
      snapshotJson: JSON.stringify(snapshot),
      changeReason,
      ...(input.actorId ? { createdBy: input.actorId } : {}),
      createdAt: input.updatedAt,
    });
  }
}

function toPostgresDdtExecutionClass(
  executionCaseDefinitionId: string | null,
  definitions: ReadonlyMap<string, typeof pgCaseDefinitions.$inferSelect>,
): Pick<DdtCase, "executionClass"> {
  if (!executionCaseDefinitionId) return {};
  const definition = definitions.get(executionCaseDefinitionId);
  if (!definition) return {};
  return {
    executionClass: {
      caseDefinitionId: definition.id,
      className: definition.className,
      displayName: definition.displayName,
      sourceId: definition.sourceId,
      currentVersion: definition.currentVersion,
      enabled: definition.enabled,
      archived: definition.archived,
    },
  };
}

async function lockPostgresSuiteMutationState(
  transaction: PostgresSuiteTransaction,
  suiteId: string,
) {
  // Serialize member/configuration writes with archiving, without loading the member list.
  const [suite] = await transaction
    .select({
      status: pgCaseSuites.status,
      lockedBy: pgCaseSuites.lockedBy,
      revision: pgCaseSuites.revision,
      lockEditorsJson: pgCaseSuites.lockEditorsJson,
    })
    .from(pgCaseSuites)
    .where(eq(pgCaseSuites.id, suiteId))
    .for("update");
  return suite && { ...suite, ...readCaseSuiteLockEditors(suite.lockedBy, suite.lockEditorsJson) };
}

async function touchPostgresSuite(
  transaction: PostgresSuiteTransaction,
  suiteId: string,
  actorId: string | undefined,
  updatedAt: string,
): Promise<void> {
  await transaction
    .update(pgCaseSuites)
    .set({
      version: sql`${pgCaseSuites.version} + 1`,
      revision: sql`${pgCaseSuites.revision} + 1`,
      ...(actorId ? { updatedBy: actorId } : {}),
      updatedAt,
    })
    .where(eq(pgCaseSuites.id, suiteId));
}

type PostgresSuiteTransaction = Parameters<
  Parameters<PostgresDatabaseHandle["db"]["transaction"]>[0]
>[0];

async function throwPostgresSuiteConflict(
  transaction: PostgresSuiteTransaction,
  suiteId: string,
): Promise<never> {
  const [row] = await transaction
    .select({ id: pgCaseSuites.id })
    .from(pgCaseSuites)
    .where(eq(pgCaseSuites.id, suiteId))
    .limit(1);
  if (!row) throw new DomainError("CASE_SUITE_NOT_FOUND", "指定的用例任务不存在。");
  throw new DomainError("CASE_SUITE_REVISION_CONFLICT", "用例任务已被他人修改，请刷新后重试。");
}

function toSourceComparison(
  row: typeof pgCaseSourceComparisons.$inferSelect,
): CaseSourceComparison {
  return {
    id: row.id,
    projectId: row.projectId,
    ...(row.currentSourceId ? { currentSourceId: row.currentSourceId } : {}),
    candidateSourceId: row.candidateSourceId,
    added: comparisonEntries(row.addedJson),
    changed: comparisonEntries(row.changedJson),
    removed: comparisonEntries(row.removedJson),
    conflicts: comparisonEntries(row.conflictsJson),
    truncated: row.truncated,
    ...(row.createdBy ? { createdBy: row.createdBy } : {}),
    createdAt: row.createdAt,
  };
}

function comparisonEntries(json: string): CaseSourceSnapshotEntry[] {
  const parsed = safeJson(json);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (entry): entry is CaseSourceSnapshotEntry =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { className?: unknown }).className === "string" &&
      typeof (entry as { signature?: unknown }).signature === "string",
  );
}

function toCleanupJob(row: typeof pgCleanupJobs.$inferSelect): CleanupJob {
  return {
    id: row.id,
    category: row.category,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    ...(row.objectKey ? { objectKey: row.objectKey } : {}),
    status: row.status,
    attemptCount: row.attemptCount,
    availableAt: row.availableAt,
    ...(row.errorSummary ? { errorSummary: row.errorSummary } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function throwPostgresSourceConflict(
  executor: Pick<PostgresDatabaseHandle["db"], "select">,
  sourceId: string,
): Promise<never> {
  const [row] = await executor
    .select({ id: pgCaseSources.id })
    .from(pgCaseSources)
    .where(eq(pgCaseSources.id, sourceId))
    .limit(1);
  if (!row) throw new DomainError("CASE_SOURCE_NOT_FOUND", "指定的 JAR 来源不存在。");
  throw new DomainError("CASE_SOURCE_REVISION_CONFLICT", "该来源已被并发修改，请刷新后重试。");
}

export class PostgresRunnerRepository implements RunnerRepository {
  constructor(private readonly handle: PostgresDatabaseHandle) {}

  private async ready(): Promise<void> {
    await this.handle.ready;
  }

  async recordRejectedContact(
    input: Parameters<RunnerRepository["recordRejectedContact"]>[0],
  ): Promise<void> {
    await this.ready();
    await this.handle.db.execute(recordRejectedContactQuery(input, "postgres"));
  }

  async listRejectedContacts(query: Parameters<RunnerRepository["listRejectedContacts"]>[0]) {
    await this.ready();
    const result = await this.handle.db.execute<RunnerRejectedContact>(
      listRejectedContactsQuery(query),
    );
    const rows = result.rows;
    return runnerRejectedContactsPageSchema.parse({
      items: rows.slice(0, query.limit),
      ...(rows.length > query.limit ? { nextCursor: rows[query.limit - 1]!.runnerId } : {}),
    });
  }

  async register(record: RegisterRunnerRecord): Promise<Runner | null> {
    await this.ready();
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const used = await transaction
        .insert(pgRunnerBootstrapUses)
        .values({ tokenHash: record.bootstrapTokenHash, usedAt: record.recordedAt })
        .onConflictDoNothing()
        .returning({ tokenHash: pgRunnerBootstrapUses.tokenHash });
      if (used.length === 0) return null;
      if (record.recoverExistingIdentity) {
        const [recovered] = await transaction
          .update(pgRunners)
          .set({
            credentialHash: record.credentialHash,
            credentialVersion: sql`${pgRunners.credentialVersion} + 1`,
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
              eq(pgRunners.id, record.id),
              isNull(pgRunners.credentialRevokedAt),
              isNull(pgRunners.deregisteredAt),
              isNull(pgRunners.purgedAt),
            ),
          )
          .returning();
        return recovered ? mapStoredRunner(recovered) : null;
      }
      const [row] = await transaction
        .insert(pgRunners)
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
        .returning();
      if (!row) throw new Error("PostgreSQL did not return the registered runner.");
      return mapStoredRunner(row);
    });
  }

  async findByCredentialHash(credentialHash: string, now: string): Promise<Runner | null> {
    await this.ready();
    const [row] = await this.handle.db
      .select()
      .from(pgRunners)
      .where(
        or(
          eq(pgRunners.credentialHash, credentialHash),
          and(
            eq(pgRunners.previousCredentialHash, credentialHash),
            gt(pgRunners.previousCredentialValidUntil, now),
          ),
        ),
      )
      .limit(1);
    return row ? mapStoredRunner(row) : null;
  }

  async resourceSamples(
    runnerId: string,
    since: string,
    until: string,
  ): Promise<RunnerResourceSample[]> {
    await this.ready();
    return (
      await this.handle.pool.query<RunnerResourceSample>(
        `SELECT observed_at AS "observedAt", cpu_utilization_percent AS "cpuUtilizationPercent",
        memory_utilization_percent AS "memoryUtilizationPercent", load_average_1m AS "loadAverage1m",
        logical_cpu_count AS "logicalCpuCount", busy_slots AS "busySlots", max_concurrency AS "maxConcurrency"
        FROM runner_resource_samples
        WHERE runner_id = $1 AND observed_at >= $2 AND observed_at <= $3
        ORDER BY observed_at LIMIT 360`,
        [runnerId, since, until],
      )
    ).rows;
  }

  async caseProcessContexts(runnerId: string, attemptIds: readonly string[]) {
    if (!attemptIds.length) return [];
    await this.ready();
    return (
      await this.handle.db.execute<RunnerCaseProcessContext>(
        runnerCaseProcessQuery(runnerId, attemptIds),
      )
    ).rows;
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
    await this.ready();
    const [row] = await retryPostgresWrite(() =>
      this.handle.db
        .update(pgRunners)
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
        .where(eq(pgRunners.id, input.runnerId))
        .returning(),
    );
    if (!row) throw new Error(`Runner ${input.runnerId} does not exist.`);
    return mapStoredRunner(row);
  }

  async list(offlineBefore: string, limit: number): Promise<Runner[]> {
    await this.ready();
    return (
      await this.handle.db
        .select()
        .from(pgRunners)
        .where(isNull(pgRunners.purgedAt))
        .orderBy(desc(pgRunners.lastSeenAt))
        .limit(limit)
    ).map((row) => mapStoredRunner(row, offlineBefore));
  }

  async listPage(offlineBefore: string, query: { afterId?: string; limit: number }) {
    await this.ready();
    const limit = Math.max(1, Math.min(200, query.limit));
    const rows = await this.handle.db
      .select()
      .from(pgRunners)
      .where(
        and(
          isNull(pgRunners.purgedAt),
          query.afterId ? gt(pgRunners.id, query.afterId) : undefined,
        ),
      )
      .orderBy(pgRunners.id)
      .limit(limit + 1);
    return {
      items: rows.slice(0, limit).map((row) => mapStoredRunner(row, offlineBefore)),
      ...(rows.length > limit ? { nextCursor: rows[limit - 1]!.id } : {}),
    };
  }

  async get(runnerId: string, offlineBefore: string): Promise<Runner | null> {
    await this.ready();
    const [row] = await this.handle.db
      .select()
      .from(pgRunners)
      .where(eq(pgRunners.id, runnerId))
      .limit(1);
    return row ? mapStoredRunner(row, offlineBefore) : null;
  }

  async listByIds(runnerIds: readonly string[], offlineBefore: string): Promise<Runner[]> {
    await this.ready();
    if (runnerIds.length === 0) return [];
    const rows = [];
    for (const ids of batchesOf(runnerIds, RELATIONAL_ID_QUERY_BATCH_SIZE)) {
      rows.push(
        ...(await this.handle.db
          .select()
          .from(pgRunners)
          .where(inArray(pgRunners.id, [...ids]))),
      );
    }
    return rows.map((row) => mapStoredRunner(row, offlineBefore));
  }

  async setLifecycleState(input: {
    runnerId: string;
    state: "active" | "draining" | "disabled";
    updatedAt: string;
  }): Promise<Runner> {
    await this.ready();
    const [row] = await retryPostgresWrite(() =>
      this.handle.db
        .update(pgRunners)
        .set({
          disabled: input.state === "disabled",
          draining: input.state === "draining",
          updatedAt: input.updatedAt,
        })
        .where(eq(pgRunners.id, input.runnerId))
        .returning(),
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
    await this.ready();
    const [row] = await retryPostgresWrite(() =>
      this.handle.db
        .update(pgRunners)
        .set({
          previousCredentialHash: sql`${pgRunners.credentialHash}`,
          previousCredentialValidUntil: input.previousCredentialValidUntil,
          credentialHash: input.credentialHash,
          credentialVersion: sql`${pgRunners.credentialVersion} + 1`,
          credentialRotationRequestedAt: null,
          updatedAt: input.rotatedAt,
        })
        .where(eq(pgRunners.id, input.runnerId))
        .returning(),
    );
    if (!row) throw new Error(`Runner ${input.runnerId} does not exist.`);
    return mapStoredRunner(row);
  }

  async requestCredentialRotation(input: {
    runnerId: string;
    requestedAt: string;
  }): Promise<Runner> {
    await this.ready();
    const [row] = await retryPostgresWrite(() =>
      this.handle.db
        .update(pgRunners)
        .set({ credentialRotationRequestedAt: input.requestedAt, updatedAt: input.requestedAt })
        .where(eq(pgRunners.id, input.runnerId))
        .returning(),
    );
    if (!row) throw new Error(`Runner ${input.runnerId} does not exist.`);
    return mapStoredRunner(row);
  }

  async revokeCredential(input: { runnerId: string; revokedAt: string }): Promise<Runner> {
    await this.ready();
    const [row] = await retryPostgresWrite(() =>
      this.handle.db
        .update(pgRunners)
        .set({
          credentialRevokedAt: input.revokedAt,
          credentialRotationRequestedAt: null,
          previousCredentialHash: null,
          previousCredentialValidUntil: null,
          updatedAt: input.revokedAt,
        })
        .where(eq(pgRunners.id, input.runnerId))
        .returning(),
    );
    if (!row) throw new Error(`Runner ${input.runnerId} does not exist.`);
    return mapStoredRunner(row);
  }

  async deregister(input: { runnerId: string; deregisteredAt: string }): Promise<Runner> {
    await this.ready();
    return runPostgresDrizzleTransaction(this.handle, async (transaction) => {
      const [row] = await transaction
        .update(pgRunners)
        .set({
          deregisteredAt: input.deregisteredAt,
          credentialRotationRequestedAt: null,
          disabled: true,
          updatedAt: input.deregisteredAt,
        })
        .where(eq(pgRunners.id, input.runnerId))
        .returning();
      if (!row) throw new Error(`Runner ${input.runnerId} does not exist.`);
      // 活跃租约立即到期，由 recoverExpired 统一回收并重新排队。
      await transaction
        .update(pgAssignmentLeases)
        .set({ expiresAt: input.deregisteredAt })
        .where(
          and(
            eq(pgAssignmentLeases.runnerId, input.runnerId),
            eq(pgAssignmentLeases.status, "active"),
            gt(pgAssignmentLeases.expiresAt, input.deregisteredAt),
          ),
        );
      return mapStoredRunner(row);
    });
  }

  async purge(input: { runnerId: string; purgedAt: string }): Promise<Runner> {
    await this.ready();
    const [row] = await retryPostgresWrite(() =>
      this.handle.db
        .update(pgRunners)
        .set(runnerPurgeValues(input))
        .where(eq(pgRunners.id, input.runnerId))
        .returning(),
    );
    if (!row) throw new Error(`Runner ${input.runnerId} does not exist.`);
    return mapStoredRunner(row);
  }
}
