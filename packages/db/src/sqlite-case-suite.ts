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
  CaseSuiteRepository,
  RoundRecoveryCredentialSourceQuery,
  FailureCaseSuiteSource,
  FailureCaseSuiteMember,
  FailureCaseSuiteNameRequest,
  CaseSuiteExportPageQuery,
  CaseSuiteExportRow,
  CopyCaseSuiteRecord,
  CreateCaseSuiteRecord,
  UpdateCaseSuiteRecord,
} from "@autoforge/application";
import {
  DEFAULT_PROJECT_ID,
  DomainError,
  assertCaseSuiteActive,
  assertCaseSuiteEditable,
  assertCaseSuiteEditorListOwner,
  assertCaseSuiteLockOwner,
  assertCaseSuiteRevision,
  assertCaseSuiteCanArchive,
  assertCaseSuiteUpdateAllowed,
  FailureCaseSuiteNameSequence,
  buildCaseSuiteVersionSnapshot,
  defaultCaseSuiteExecutionPolicy,
  mergeCaseSuiteExecutionPolicy,
  type CaseSuiteExecutionPolicy,
  type CaseDefinitionWithMethods,
  type CaseSuite,
  type CaseSuiteDetails,
  type DdtCase,
  type TestMethod,
} from "@autoforge/domain";
import { and, asc, count, desc, eq, gt, inArray, notInArray, sql } from "drizzle-orm";
import { protectSqliteVersionForWrite } from "./project-structure-deletion";

import {
  retrySqliteLockContention,
  retrySqliteWriteTransaction,
  type SqliteDatabaseHandle,
} from "./database";
import {
  rerunArchiveCandidates,
  busyRerunCount,
  RERUN_ARCHIVE_PAGE_SIZE,
  activeSuiteBatchQuery,
} from "./rerun-suite-archive";
import { auditEventRow } from "./audit-event-row";
import {
  ddtClearSuiteCandidate,
  ddtClearSuiteMembers,
  ddtClearAudit,
  ddtClearInvalidate,
} from "./ddt-scope-clear";
import {
  batchesOf,
  RELATIONAL_ID_QUERY_BATCH_SIZE,
  RELATIONAL_WRITE_BATCH_SIZE,
} from "./database-batches";
import {
  caseDefinitions,
  auditEvents,
  caseSuiteDdtItems,
  caseSuiteItems,
  caseSuiteRoundRecoveryCredentials,
  caseSuites,
  caseSuitePins,
  caseSuiteVersions,
  caseSuiteSchedules,
  ddtCases,
  runBatches,
  testMethods,
} from "./schema";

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

function policy(json: string): CaseSuiteExecutionPolicy {
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? mergeCaseSuiteExecutionPolicy(defaultCaseSuiteExecutionPolicy, parsed)
      : { ...defaultCaseSuiteExecutionPolicy };
  } catch {
    return { ...defaultCaseSuiteExecutionPolicy };
  }
}

function toMethod(row: typeof testMethods.$inferSelect): TestMethod {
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

function toSuite(row: typeof caseSuites.$inferSelect, caseCount: number): CaseSuite {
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
    policy: policy(row.policyJson),
    caseCount,
    ...(row.createdBy ? { createdBy: row.createdBy } : {}),
    ...(row.updatedBy ? { updatedBy: row.updatedBy } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class SqliteCaseSuiteRepository implements CaseSuiteRepository {
  constructor(private readonly handle: SqliteDatabaseHandle) {}

  async unlinkDdtScopePage(input: Parameters<CaseSuiteRepository["unlinkDdtScopePage"]>[0]) {
    return retrySqliteWriteTransaction(this.handle, () => {
      const suite = this.handle.db.get<{ id: string; locked_by: string | null }>(
        ddtClearSuiteCandidate(input, "sqlite"),
      );
      if (!suite) return 0;
      assertCaseSuiteLockOwner({ lockedBy: suite.locked_by }, input.actorId);
      const affected = this.handle.db.all<{ ddt_case_id: string }>(
        ddtClearSuiteMembers(input, suite.id),
      );
      const removed = affected.length;
      for (const statement of recordSuiteMemberChange(
        { ...input, suiteId: suite.id, remark: "清空 DDT 范围" },
        "ddt",
        "remove",
        affected.map((row) => row.ddt_case_id),
      ))
        this.handle.db.run(statement);
      if (!removed) return 0;
      this.touchSuite(suite.id, input.actorId, input.updatedAt);
      this.insertVersionSnapshot(suite.id, input.versionId, "suite.ddt-cases.clear-scope", input);
      this.handle.db
        .insert(auditEvents)
        .values(ddtClearAudit(input, "tasks", removed))
        .run();
      this.handle.db.run(ddtClearInvalidate(input));
      return removed;
    });
  }

  async archiveReruns(input: Parameters<CaseSuiteRepository["archiveReruns"]>[0]) {
    return retrySqliteWriteTransaction(this.handle, () => {
      const version = sql`json_extract(suite.policy_json, '$.projectVersionId')=${input.projectVersionId}`;
      const candidates = this.handle.db.all<{ id: string }>(
        rerunArchiveCandidates(input.projectId, version, false, input.actorId),
      );
      const archivedIds = candidates.slice(0, RERUN_ARCHIVE_PAGE_SIZE).map(({ id }) => id);
      if (archivedIds.length) {
        this.handle.db
          .update(caseSuites)
          .set({
            status: "archived",
            revision: sql`${caseSuites.revision}+1`,
            updatedBy: input.actorId,
            updatedAt: input.archivedAt,
          })
          .where(inArray(caseSuites.id, archivedIds))
          .run();
        this.handle.db
          .update(caseSuiteSchedules)
          .set({
            enabled: false,
            updatedAt: input.archivedAt,
            revision: sql`${caseSuiteSchedules.revision}+1`,
          })
          .where(inArray(caseSuiteSchedules.suiteId, archivedIds))
          .run();
        this.handle.db
          .insert(auditEvents)
          .values(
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
          )
          .run();
        this.handle.client
          .prepare(
            "UPDATE read_model_snapshots SET requested_revision=requested_revision+1,failed=0,refresh_after=? WHERE project_id=?",
          )
          .run(input.archivedAt, input.projectId);
      }
      const skippedActive = Number(
        this.handle.db.get<{ count: number }>(busyRerunCount(input.projectId, version))!.count,
      );
      return { archivedIds, hasMore: candidates.length > RERUN_ARCHIVE_PAGE_SIZE, skippedActive };
    });
  }

  async listRoundRecoveryCredentialSources(
    input: RoundRecoveryCredentialSourceQuery,
  ): Promise<RoundRecoveryCredentialSource[]> {
    if (input.projectIds?.length === 0) return [];
    return this.handle.db.all<RoundRecoveryCredentialSource>(
      roundRecoveryCredentialSourcesQuery(
        input,
        sql`json_each(s.policy_json, '$.roundRecoveryRules') AS r`,
        sql`json_extract(r.value, '$.id')`,
        sql`CAST(json_extract(r.value, '$.afterRound') AS INTEGER)`,
        sql`json_extract(r.value, '$.jenkinsJobUrl')`,
      ),
    );
  }

  async suggestFailureCopyName(input: FailureCaseSuiteNameRequest): Promise<string> {
    return this.availableFailureCopyName(input);
  }

  private availableFailureCopyName(input: FailureCaseSuiteNameRequest): string {
    const sequence = new FailureCaseSuiteNameSequence(input);
    let afterId: string | undefined;
    while (true) {
      const rows = this.handle.db.all<FailureCaseSuiteNameRow>(
        failureCaseSuiteNamePageQuery(
          input,
          sql`json_extract(policy_json, '$.projectVersionId')`,
          afterId,
        ),
      );
      sequence.observe(rows.map((row) => row.name));
      if (rows.length < FAILURE_CASE_SUITE_NAME_PAGE_SIZE) return sequence.availableName();
      afterId = rows.at(-1)!.id;
    }
  }

  async getFailureCopySource(
    batchId: string,
    projectIds?: readonly string[],
  ): Promise<FailureCaseSuiteSource | null> {
    if (projectIds?.length === 0) return null;
    const row = this.handle.db
      .select({
        suiteId: runBatches.suiteId,
        suiteName: runBatches.suiteName,
        projectId: runBatches.projectId,
        status: runBatches.status,
        kind: runBatches.batchKind,
        description: sql<
          string | null
        >`json_extract(${caseSuiteVersions.snapshotJson}, '$.description')`,
        suitePolicyJson: sql<
          string | null
        >`json_extract(${caseSuiteVersions.snapshotJson}, '$.policy')`,
        batchPolicyJson: runBatches.policyJson,
        priority: runBatches.priority,
        retryLimit: runBatches.retryLimit,
        retryMode: runBatches.retryMode,
        queueTimeoutMs: runBatches.queueTimeoutMs,
        claimTimeoutMs: runBatches.claimTimeoutMs,
        uploadTimeoutMs: runBatches.uploadTimeoutMs,
      })
      .from(runBatches)
      .leftJoin(
        caseSuiteVersions,
        and(
          eq(caseSuiteVersions.suiteId, runBatches.suiteId),
          eq(caseSuiteVersions.version, runBatches.suiteVersion),
        ),
      )
      .where(
        and(
          eq(runBatches.id, batchId),
          ...(projectIds ? [inArray(runBatches.projectId, [...projectIds])] : []),
        ),
      )
      .get();
    if (!row) return null;
    const recoveries = this.handle.db.all<FailureCaseSuiteRecovery>(
      failureSuiteRecoveryQuery(batchId),
    );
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
    const rows = this.handle.db.all<
      Omit<FailureCaseSuiteMember, "available"> & { available: number }
    >(failureSuiteMemberQuery(input));
    return rows.map((row) => ({ ...row, available: Boolean(row.available) }));
  }

  async create(record: CreateCaseSuiteRecord): Promise<CaseSuite> {
    const row = await retrySqliteWriteTransaction(this.handle, () => {
      protectSqliteVersionForWrite(this.handle, record.policy?.projectVersionId);
      return this.handle.db
        .insert(caseSuites)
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
        .returning()
        .get();
    });
    return toSuite(row, 0);
  }

  async list(
    limit: number,
    projectIds?: readonly string[],
    projectVersionId?: string,
    page?: { afterId?: string; status?: "active" | "archived" },
    pinnedByUserId?: string,
  ): Promise<CaseSuite[]> {
    if (projectIds?.length === 0) return [];
    const suiteRows = this.handle.db
      .select()
      .from(caseSuites)
      .where(
        and(
          ...(page?.afterId ? [gt(caseSuites.id, page.afterId)] : []),
          ...(page?.status ? [eq(caseSuites.status, page.status)] : []),
          ...(projectIds ? [inArray(caseSuites.projectId, [...projectIds])] : []),
          ...(projectVersionId
            ? [
                sql`json_extract(${caseSuites.policyJson}, '$.projectVersionId') = ${projectVersionId}`,
              ]
            : []),
        ),
      )
      .orderBy(
        ...((!page || page.status) && pinnedByUserId
          ? [desc(caseSuitePinPriority(pinnedByUserId, caseSuites.id))]
          : []),
        page && !page.status ? asc(caseSuites.id) : desc(caseSuites.updatedAt),
        asc(caseSuites.id),
      )
      .limit(limit)
      .all();
    if (!suiteRows.length) return [];
    const suiteIds = suiteRows.map((row) => row.id);
    const countRows = this.handle.db
      .select({ suiteId: caseSuiteItems.suiteId, value: count() })
      .from(caseSuiteItems)
      .where(inArray(caseSuiteItems.suiteId, suiteIds))
      .groupBy(caseSuiteItems.suiteId)
      .all();
    const counts = new Map(countRows.map((row) => [row.suiteId, row.value]));
    const ddtCountRows = this.handle.db
      .select({ suiteId: caseSuiteDdtItems.suiteId, value: count() })
      .from(caseSuiteDdtItems)
      .where(inArray(caseSuiteDdtItems.suiteId, suiteIds))
      .groupBy(caseSuiteDdtItems.suiteId)
      .all();
    for (const row of ddtCountRows)
      counts.set(row.suiteId, (counts.get(row.suiteId) ?? 0) + row.value);
    return suiteRows.map((row) => toSuite(row, counts.get(row.id) ?? 0));
  }

  async listOptions(
    projectId: string,
    projectVersionId: string,
    limit: number,
    includeIds: readonly string[],
  ) {
    return this.handle.db
      .select({ id: caseSuites.id, name: caseSuites.name })
      .from(caseSuites)
      .where(
        and(
          eq(caseSuites.projectId, projectId),
          sql`json_extract(${caseSuites.policyJson}, '$.projectVersionId') = ${projectVersionId}`,
        ),
      )
      .orderBy(
        ...(includeIds.length
          ? [desc(sql`CASE WHEN ${inArray(caseSuites.id, [...includeIds])} THEN 1 ELSE 0 END`)]
          : []),
        desc(caseSuites.updatedAt),
        asc(caseSuites.id),
      )
      .limit(limit)
      .all();
  }

  async listPinnedSuiteIds(userId: string, suiteIds: readonly string[]): Promise<string[]> {
    if (!suiteIds.length) return [];
    return this.handle.db
      .select({ suiteId: caseSuitePins.suiteId })
      .from(caseSuitePins)
      .where(and(eq(caseSuitePins.userId, userId), inArray(caseSuitePins.suiteId, [...suiteIds])))
      .all()
      .map((row) => row.suiteId);
  }

  async setPinned(input: {
    userId: string;
    suiteId: string;
    pinned: boolean;
    createdAt: string;
  }): Promise<void> {
    await retrySqliteLockContention(() => {
      if (input.pinned) {
        this.handle.db
          .insert(caseSuitePins)
          .values({ userId: input.userId, suiteId: input.suiteId, createdAt: input.createdAt })
          .onConflictDoNothing()
          .run();
        return;
      }
      this.handle.db
        .delete(caseSuitePins)
        .where(
          and(eq(caseSuitePins.userId, input.userId), eq(caseSuitePins.suiteId, input.suiteId)),
        )
        .run();
    });
  }

  async getSummary(suiteId: string, projectIds?: readonly string[]): Promise<CaseSuite | null> {
    if (projectIds?.length === 0) return null;
    const row = this.handle.db
      .select()
      .from(caseSuites)
      .where(
        and(
          eq(caseSuites.id, suiteId),
          ...(projectIds ? [inArray(caseSuites.projectId, [...projectIds])] : []),
        ),
      )
      .get();
    if (!row) return null;
    const regularCaseCount =
      this.handle.db
        .select({ value: count() })
        .from(caseSuiteItems)
        .where(eq(caseSuiteItems.suiteId, suiteId))
        .get()?.value ?? 0;
    const ddtCaseCount =
      this.handle.db
        .select({ value: count() })
        .from(caseSuiteDdtItems)
        .where(eq(caseSuiteDdtItems.suiteId, suiteId))
        .get()?.value ?? 0;
    return toSuite(row, regularCaseCount + ddtCaseCount);
  }

  async listExportRowsPage(input: CaseSuiteExportPageQuery): Promise<CaseSuiteExportRow[]> {
    if (input.projectIds?.length === 0) return [];
    const limit = Math.max(1, Math.min(input.limit, 1_000));
    if (input.memberType === "standard") {
      return this.handle.db
        .select({
          memberId: caseSuiteItems.id,
          casePath: caseDefinitions.className,
          displayName: caseDefinitions.displayName,
        })
        .from(caseSuiteItems)
        .innerJoin(caseSuites, eq(caseSuites.id, caseSuiteItems.suiteId))
        .innerJoin(caseDefinitions, eq(caseDefinitions.id, caseSuiteItems.caseDefinitionId))
        .where(
          and(
            eq(caseSuiteItems.suiteId, input.suiteId),
            ...(input.afterMemberId ? [gt(caseSuiteItems.id, input.afterMemberId)] : []),
            ...(input.projectIds ? [inArray(caseSuites.projectId, [...input.projectIds])] : []),
          ),
        )
        .orderBy(asc(caseSuiteItems.id))
        .limit(limit)
        .all();
    }

    const rows = this.handle.db
      .select({
        memberId: caseSuiteDdtItems.id,
        casePath: caseDefinitions.className,
        displayName: ddtCases.caseId,
      })
      .from(caseSuiteDdtItems)
      .innerJoin(caseSuites, eq(caseSuites.id, caseSuiteDdtItems.suiteId))
      .innerJoin(ddtCases, eq(ddtCases.id, caseSuiteDdtItems.ddtCaseId))
      .leftJoin(caseDefinitions, eq(caseDefinitions.id, sql`${sql.raw(ddtExecutionClassIdSql)}`))
      .where(
        and(
          eq(caseSuiteDdtItems.suiteId, input.suiteId),
          ...(input.afterMemberId ? [gt(caseSuiteDdtItems.id, input.afterMemberId)] : []),
          ...(input.projectIds ? [inArray(caseSuites.projectId, [...input.projectIds])] : []),
        ),
      )
      .orderBy(asc(caseSuiteDdtItems.id))
      .limit(limit)
      .all();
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
    if (projectIds?.length === 0) return null;
    const suiteRow = this.handle.db
      .select()
      .from(caseSuites)
      .where(
        and(
          eq(caseSuites.id, suiteId),
          ...(projectIds ? [inArray(caseSuites.projectId, [...projectIds])] : []),
        ),
      )
      .get();
    if (!suiteRow) return null;

    const itemRowsQuery = this.handle.db
      .select()
      .from(caseSuiteItems)
      .where(
        and(
          eq(caseSuiteItems.suiteId, suiteId),
          ...(page?.afterCaseMemberId ? [gt(caseSuiteItems.id, page.afterCaseMemberId)] : []),
        ),
      )
      .orderBy(
        ...(page
          ? [asc(caseSuiteItems.id)]
          : [asc(caseSuiteItems.addedAt), asc(caseSuiteItems.id)]),
      )
      .$dynamic();
    if (page) itemRowsQuery.limit(page.limit);
    const itemRows = itemRowsQuery.all();
    const definitionIds = itemRows.map((row) => row.caseDefinitionId);
    const definitionRows = batchesOf(definitionIds, RELATIONAL_ID_QUERY_BATCH_SIZE).flatMap((ids) =>
      this.handle.db.select().from(caseDefinitions).where(inArray(caseDefinitions.id, ids)).all(),
    );
    const methodRows = batchesOf(definitionIds, RELATIONAL_ID_QUERY_BATCH_SIZE).flatMap((ids) =>
      this.handle.db
        .select()
        .from(testMethods)
        .where(inArray(testMethods.caseDefinitionId, ids))
        .all(),
    );
    const methods = new Map<string, TestMethod[]>();
    for (const row of methodRows) {
      const values = methods.get(row.caseDefinitionId) ?? [];
      values.push(toMethod(row));
      methods.set(row.caseDefinitionId, values);
    }
    const definitions = new Map<string, CaseDefinitionWithMethods>(
      definitionRows.map((row) => [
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
          methods: (methods.get(row.id) ?? []).sort((left, right) =>
            left.methodName.localeCompare(right.methodName),
          ),
        },
      ]),
    );

    const items = itemRows.flatMap((row) => {
      const definition = definitions.get(row.caseDefinitionId);
      return definition
        ? [{ id: row.id, suiteId: row.suiteId, caseDefinition: definition, addedAt: row.addedAt }]
        : [];
    });
    const ddtItemRowsQuery = this.handle.db
      .select()
      .from(caseSuiteDdtItems)
      .where(
        and(
          eq(caseSuiteDdtItems.suiteId, suiteId),
          ...(page?.afterDdtMemberId ? [gt(caseSuiteDdtItems.id, page.afterDdtMemberId)] : []),
        ),
      )
      .orderBy(
        ...(page
          ? [asc(caseSuiteDdtItems.id)]
          : [asc(caseSuiteDdtItems.addedAt), asc(caseSuiteDdtItems.id)]),
      )
      .$dynamic();
    if (page) ddtItemRowsQuery.limit(page.limit);
    const ddtItemRows = ddtItemRowsQuery.all();
    const ddtIds = ddtItemRows.map((item) => item.ddtCaseId);
    const ddtRows = freezeDdtSrExecutionClasses(
      batchesOf(ddtIds, RELATIONAL_ID_QUERY_BATCH_SIZE).flatMap((ids) =>
        this.handle.db
          .select({
            ...getTableColumns(ddtCases),
            requirementCategoryId: sql<string | null>`${sql.raw(ddtRequirementCategoryIdSql)}`,
            executionCaseDefinitionId: sql<string | null>`${sql.raw(ddtExecutionClassIdSql)}`,
          })
          .from(ddtCases)
          .where(inArray(ddtCases.id, ids))
          .all(),
      ),
    );
    const executionIds = [
      ...new Set(
        ddtRows.flatMap((row) =>
          row.executionCaseDefinitionId ? [row.executionCaseDefinitionId] : [],
        ),
      ),
    ];
    const executionRows = batchesOf(executionIds, RELATIONAL_ID_QUERY_BATCH_SIZE).flatMap((ids) =>
      this.handle.db.select().from(caseDefinitions).where(inArray(caseDefinitions.id, ids)).all(),
    );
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
          ...toDdtExecutionClass(row.executionCaseDefinitionId, executionClasses),
        },
      ]),
    );
    const ddtItems = ddtItemRows.flatMap((row) => {
      const ddtCase = ddtDefinitions.get(row.ddtCaseId);
      return ddtCase ? [{ id: row.id, suiteId: row.suiteId, ddtCase, addedAt: row.addedAt }] : [];
    });
    return { ...toSuite(suiteRow, items.length + ddtItems.length), items, ddtItems };
  }

  async getRoundRecoveryCredentials(
    suiteId: string,
    ruleIds: readonly string[],
  ): Promise<Record<string, string>> {
    if (ruleIds.length === 0) return {};
    const rows = batchesOf(ruleIds, RELATIONAL_ID_QUERY_BATCH_SIZE).flatMap((ids) =>
      this.handle.db
        .select()
        .from(caseSuiteRoundRecoveryCredentials)
        .where(
          and(
            eq(caseSuiteRoundRecoveryCredentials.suiteId, suiteId),
            inArray(caseSuiteRoundRecoveryCredentials.ruleId, ids),
          ),
        )
        .all(),
    );
    return Object.fromEntries(rows.map((row) => [row.ruleId, row.apiKeyCiphertext]));
  }

  async findMemberCaseDefinitionIds(
    suiteId: string,
    candidateIds: readonly string[],
  ): Promise<string[]> {
    if (candidateIds.length === 0) return [];
    return batchesOf(candidateIds, RELATIONAL_ID_QUERY_BATCH_SIZE).flatMap((ids) =>
      this.handle.db
        .select({ caseDefinitionId: caseSuiteItems.caseDefinitionId })
        .from(caseSuiteItems)
        .where(
          and(eq(caseSuiteItems.suiteId, suiteId), inArray(caseSuiteItems.caseDefinitionId, ids)),
        )
        .all()
        .map((row) => row.caseDefinitionId),
    );
  }

  async findMemberDdtCaseIds(suiteId: string, candidateIds: readonly string[]): Promise<string[]> {
    if (candidateIds.length === 0) return [];
    return batchesOf(candidateIds, RELATIONAL_ID_QUERY_BATCH_SIZE).flatMap((ids) =>
      this.handle.db
        .select({ ddtCaseId: caseSuiteDdtItems.ddtCaseId })
        .from(caseSuiteDdtItems)
        .where(
          and(eq(caseSuiteDdtItems.suiteId, suiteId), inArray(caseSuiteDdtItems.ddtCaseId, ids)),
        )
        .all()
        .map((row) => row.ddtCaseId),
    );
  }

  async listMemberChanges(suiteId: string, cursor: string | undefined, limit: number) {
    const rows = this.handle.db.all<CaseSuiteMemberChange>(
      suiteMemberChangesQuery(suiteId, cursor, limit),
    );
    return membershipPage(rows, limit, (row) => row.id);
  }

  async listMemberChangeItems(
    suiteId: string,
    changeId: string,
    cursor: string | undefined,
    limit: number,
  ) {
    const rows = this.handle.db.all<CaseSuiteChangedMember>(
      suiteMemberChangeItemsQuery(suiteId, changeId, cursor, limit),
    );
    return membershipPage(rows, limit, (row) => row.caseId);
  }

  async listMarkerMembers(
    suiteId: string,
    kind: CaseSuiteMemberKind,
    cursor: string | undefined,
    limit: number,
    search: string,
  ) {
    const rows = this.handle.db.all<StoredMarkerMember>(
      suiteMarkerMembersQuery(suiteId, kind, cursor, limit, search),
    );
    return membershipPage(rows.map(markerMember), limit, (row) => row.memberId);
  }

  async updateMemberMarkers(input: CaseSuiteMarkerWrite): Promise<CaseSuite> {
    await retrySqliteWriteTransaction(this.handle, () => {
      const suite = this.suiteMutationState(input.suiteId);
      assertCaseSuiteActive(suite);
      const current = this.handle.db
        .select({ revision: caseSuites.revision })
        .from(caseSuites)
        .where(eq(caseSuites.id, input.suiteId))
        .get();
      if (current?.revision !== input.expectedRevision)
        throwCaseSuiteConflict(this.handle, input.suiteId);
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
          const targets = this.handle.db.all<SuiteMarkerTarget>(query);
          const changed = changedSuiteMarkerTargets(selected, targets);
          for (const statement of writeSuiteMarkers(kind, changed)) this.handle.db.run(statement);
          affected[kind].push(...changed.map((row) => row.caseId));
        }
      }
      if (!affected.standard.length && !affected.ddt.length) return;
      for (const statement of recordSuiteMarkerChanges(input, affected))
        this.handle.db.run(statement);
      this.touchSuite(input.suiteId, input.actorId, input.updatedAt);
      this.insertVersionSnapshot(input.suiteId, input.versionId, "suite.markers.update", input);
    });
    const suite = await this.getSummary(input.suiteId);
    if (!suite) throw new Error(`Case suite ${input.suiteId} does not exist.`);
    return suite;
  }

  async addCases(input: Parameters<CaseSuiteRepository["addCases"]>[0]): Promise<CaseSuite> {
    await retrySqliteWriteTransaction(this.handle, () => {
      assertCaseSuiteEditable(this.suiteMutationState(input.suiteId), input.actorId, input);
      const added: string[] = [];
      for (const item of input.items) {
        const result = this.handle.db
          .insert(caseSuiteItems)
          .values({
            id: item.id,
            suiteId: input.suiteId,
            caseDefinitionId: item.caseDefinitionId,
            addedAt: input.updatedAt,
          })
          .onConflictDoNothing()
          .run();
        if (result.changes) added.push(item.caseDefinitionId);
      }
      if (added.length > 0) {
        for (const statement of recordSuiteMemberChange(input, "standard", "add", added))
          this.handle.db.run(statement);
        this.handle.db
          .update(caseSuites)
          .set({
            version: sql`${caseSuites.version} + 1`,
            revision: sql`${caseSuites.revision} + 1`,
            ...(input.actorId ? { updatedBy: input.actorId } : {}),
            updatedAt: input.updatedAt,
          })
          .where(eq(caseSuites.id, input.suiteId))
          .run();
        this.insertVersionSnapshot(input.suiteId, input.versionId, "suite.cases.add", input);
      }
    });
    const suite = await this.getSummary(input.suiteId);
    if (!suite) throw new Error(`Case suite ${input.suiteId} does not exist.`);
    return suite;
  }

  async removeCases(input: Parameters<CaseSuiteRepository["removeCases"]>[0]): Promise<CaseSuite> {
    await retrySqliteWriteTransaction(this.handle, () => {
      assertCaseSuiteEditable(this.suiteMutationState(input.suiteId), input.actorId, input);
      const removed: string[] = [];
      for (const ids of batchesOf(input.caseDefinitionIds, RELATIONAL_WRITE_BATCH_SIZE)) {
        const deleted = this.handle.db
          .delete(caseSuiteItems)
          .where(
            and(
              eq(caseSuiteItems.suiteId, input.suiteId),
              inArray(caseSuiteItems.caseDefinitionId, ids),
            ),
          )
          .returning({ caseId: caseSuiteItems.caseDefinitionId })
          .all();
        for (const row of deleted) removed.push(row.caseId);
      }
      if (removed.length > 0) {
        for (const statement of recordSuiteMemberChange(input, "standard", "remove", removed))
          this.handle.db.run(statement);
        this.handle.db
          .update(caseSuites)
          .set({
            version: sql`${caseSuites.version} + 1`,
            revision: sql`${caseSuites.revision} + 1`,
            ...(input.actorId ? { updatedBy: input.actorId } : {}),
            updatedAt: input.updatedAt,
          })
          .where(eq(caseSuites.id, input.suiteId))
          .run();
        this.insertVersionSnapshot(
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
    await retrySqliteWriteTransaction(this.handle, () => {
      assertCaseSuiteEditable(this.suiteMutationState(input.suiteId), input.actorId, input);
      const added: string[] = [];
      for (const item of input.items) {
        const result = this.handle.db
          .insert(caseSuiteDdtItems)
          .values({
            id: item.id,
            suiteId: input.suiteId,
            ddtCaseId: item.ddtCaseId,
            addedAt: input.updatedAt,
          })
          .onConflictDoNothing()
          .run();
        if (result.changes) added.push(item.ddtCaseId);
      }
      if (added.length > 0) {
        for (const statement of recordSuiteMemberChange(input, "ddt", "add", added))
          this.handle.db.run(statement);
        this.touchSuite(input.suiteId, input.actorId, input.updatedAt);
        this.insertVersionSnapshot(input.suiteId, input.versionId, "suite.ddt-cases.add", input);
      }
    });
    const suite = await this.getSummary(input.suiteId);
    if (!suite) throw new Error(`Case suite ${input.suiteId} does not exist.`);
    return suite;
  }

  async removeDdtCases(
    input: Parameters<CaseSuiteRepository["removeDdtCases"]>[0],
  ): Promise<CaseSuite> {
    await retrySqliteWriteTransaction(this.handle, () => {
      assertCaseSuiteEditable(this.suiteMutationState(input.suiteId), input.actorId, input);
      const removed: string[] = [];
      for (const ids of batchesOf(input.ddtCaseIds, RELATIONAL_WRITE_BATCH_SIZE)) {
        const deleted = this.handle.db
          .delete(caseSuiteDdtItems)
          .where(
            and(
              eq(caseSuiteDdtItems.suiteId, input.suiteId),
              inArray(caseSuiteDdtItems.ddtCaseId, ids),
            ),
          )
          .returning({ caseId: caseSuiteDdtItems.ddtCaseId })
          .all();
        for (const row of deleted) removed.push(row.caseId);
      }
      if (removed.length > 0) {
        for (const statement of recordSuiteMemberChange(input, "ddt", "remove", removed))
          this.handle.db.run(statement);
        this.touchSuite(input.suiteId, input.actorId, input.updatedAt);
        this.insertVersionSnapshot(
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
    await retrySqliteWriteTransaction(this.handle, () => {
      protectSqliteVersionForWrite(this.handle, input.policy?.projectVersionId);
      assertCaseSuiteUpdateAllowed(this.suiteMutationState(input.suiteId), input, input.actorId);
      if (input.archived === true)
        assertCaseSuiteCanArchive(
          this.handle.db.get<{ id: string }>(activeSuiteBatchQuery(input.suiteId)),
        );
      const patch: Record<string, unknown> = {
        version: sql`${caseSuites.version} + 1`,
        revision: sql`${caseSuites.revision} + 1`,
        updatedAt: input.updatedAt,
      };
      if (input.name !== undefined) patch.name = input.name;
      if (input.description !== undefined) patch.description = input.description;
      if (input.enabled !== undefined) patch.enabled = input.enabled;
      if (input.archived !== undefined) patch.status = input.archived ? "archived" : "active";
      if (input.policy !== undefined) patch.policyJson = JSON.stringify(input.policy);
      if (input.actorId) patch.updatedBy = input.actorId;
      const result = this.handle.db
        .update(caseSuites)
        .set(patch)
        .where(
          and(eq(caseSuites.id, input.suiteId), eq(caseSuites.revision, input.expectedRevision)),
        )
        .run();
      if (result.changes !== 1) throwCaseSuiteConflict(this.handle, input.suiteId);
      if (input.archived === true)
        this.handle.db
          .update(caseSuiteSchedules)
          .set({
            enabled: false,
            updatedAt: input.updatedAt,
            revision: sql`${caseSuiteSchedules.revision} + 1`,
          })
          .where(
            and(
              eq(caseSuiteSchedules.suiteId, input.suiteId),
              eq(caseSuiteSchedules.enabled, true),
            ),
          )
          .run();
      for (const [ruleId, apiKeyCiphertext] of Object.entries(
        input.roundRecoveryCredentialUpserts ?? {},
      )) {
        this.handle.db
          .insert(caseSuiteRoundRecoveryCredentials)
          .values({
            suiteId: input.suiteId,
            ruleId,
            apiKeyCiphertext,
            updatedAt: input.updatedAt,
          })
          .onConflictDoUpdate({
            target: [
              caseSuiteRoundRecoveryCredentials.suiteId,
              caseSuiteRoundRecoveryCredentials.ruleId,
            ],
            set: { apiKeyCiphertext, updatedAt: input.updatedAt },
          })
          .run();
      }
      if (input.policy) {
        const activeRuleIds = input.policy.roundRecoveryRules.map((rule) => rule.id);
        this.handle.db
          .delete(caseSuiteRoundRecoveryCredentials)
          .where(
            activeRuleIds.length === 0
              ? eq(caseSuiteRoundRecoveryCredentials.suiteId, input.suiteId)
              : and(
                  eq(caseSuiteRoundRecoveryCredentials.suiteId, input.suiteId),
                  notInArray(caseSuiteRoundRecoveryCredentials.ruleId, activeRuleIds),
                ),
          )
          .run();
      }
      this.insertVersionSnapshot(input.suiteId, input.versionId, input.changeReason, input);
    });
    const suite = await this.getSummary(input.suiteId);
    if (!suite) throw new Error(`Case suite ${input.suiteId} does not exist.`);
    return suite;
  }

  async setLock(input: Parameters<CaseSuiteRepository["setLock"]>[0]): Promise<CaseSuite> {
    await retrySqliteWriteTransaction(this.handle, () => {
      assertCaseSuiteLockOwner(this.suiteMutationState(input.suiteId), input.actorId);
      const result = this.handle.db
        .update(caseSuites)
        .set({
          lockedBy: input.locked ? input.actorId : null,
          lockedByName: input.locked ? input.actorName : null,
          lockedAt: input.locked ? input.updatedAt : null,
          ...(!input.locked ? { lockEditorsJson: EMPTY_CASE_SUITE_LOCK_EDITORS } : {}),
          revision: sql`${caseSuites.revision} + 1`,
          updatedAt: input.updatedAt,
        })
        .where(
          and(eq(caseSuites.id, input.suiteId), eq(caseSuites.revision, input.expectedRevision)),
        )
        .run();
      if (result.changes !== 1) throwCaseSuiteConflict(this.handle, input.suiteId);
    });
    return (await this.getSummary(input.suiteId))!;
  }

  async listLockEditorAccounts(userIds: readonly string[]): Promise<CaseSuiteLockEditorAccount[]> {
    if (!userIds.length) return [];
    return this.handle.db.all(caseSuiteLockEditorAccountsById(userIds));
  }

  async searchLockEditorAccounts(ownerId: string, query: string, limit: number) {
    return this.handle.db.all<CaseSuiteLockEditorAccount>(
      searchCaseSuiteLockEditorAccounts(ownerId, query, limit),
    );
  }

  async setLockEditors(input: Parameters<CaseSuiteRepository["setLockEditors"]>[0]) {
    return retrySqliteWriteTransaction(this.handle, () => {
      const suite = this.suiteMutationState(input.suiteId);
      assertCaseSuiteEditorListOwner(suite, input.actorId);
      assertCaseSuiteRevision(suite.revision, input.expectedRevision);
      const accounts = input.userIds.length
        ? this.handle.db.all<CaseSuiteLockEditorAccount>(
            caseSuiteLockEditorAccountsById(input.userIds),
          )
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
      this.handle.db
        .update(caseSuites)
        .set({
          lockEditorsJson,
          revision: sql`${caseSuites.revision} + 1`,
          updatedAt: input.updatedAt,
        })
        .where(eq(caseSuites.id, input.suiteId))
        .run();
      return { revision: suite.revision + 1, items: accounts };
    });
  }

  async deleteSuite(input: {
    suiteId: string;
    expectedRevision: number;
    actorId?: string;
  }): Promise<void> {
    await retrySqliteWriteTransaction(this.handle, () => {
      assertCaseSuiteLockOwner(this.suiteMutationState(input.suiteId), input.actorId);
      const deleted = this.handle.db
        .delete(caseSuites)
        .where(
          and(eq(caseSuites.id, input.suiteId), eq(caseSuites.revision, input.expectedRevision)),
        )
        .run();
      if (deleted.changes !== 1) throwCaseSuiteConflict(this.handle, input.suiteId);
      this.handle.db
        .delete(caseSuiteSchedules)
        .where(eq(caseSuiteSchedules.suiteId, input.suiteId))
        .run();
      // Version snapshots belong to execution history: failure-task creation still reads them.
      // Member, pin, credential and webhook associations are removed by foreign-key cascades.
    });
  }

  async copySuite(input: CopyCaseSuiteRecord): Promise<CaseSuite> {
    const { markerSource } = input;
    const projectId = input.projectId ?? DEFAULT_PROJECT_ID;
    await retrySqliteWriteTransaction(this.handle, () => {
      protectSqliteVersionForWrite(this.handle, input.policy.projectVersionId);
      if (input.failureBatchId) {
        const validation = this.handle.db.get<FailureCopyValidation>(
          failureCopyValidationQuery(input),
        );
        assertFailureCopyValidation(validation!, input);
      }
      if (
        input.ifAbsent &&
        this.handle.db
          .select({ id: caseSuites.id })
          .from(caseSuites)
          .where(eq(caseSuites.id, input.id))
          .get()
      )
        return;
      if (markerSource) {
        const source = this.handle.db
          .select({ revision: caseSuites.revision })
          .from(caseSuites)
          .where(and(eq(caseSuites.id, markerSource.suiteId), eq(caseSuites.projectId, projectId)))
          .get();
        assertCaseSuiteRevision(source?.revision, markerSource.revision);
      }
      this.handle.db
        .insert(caseSuites)
        .values({
          id: input.id,
          projectId,
          name: input.failureCopyName
            ? this.availableFailureCopyName(input.failureCopyName)
            : input.name,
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
        })
        .run();
      for (const item of input.items) {
        this.handle.db
          .insert(caseSuiteItems)
          .values({
            id: item.id,
            suiteId: input.id,
            caseDefinitionId: item.caseDefinitionId,
            addedAt: input.createdAt,
          })
          .run();
      }
      for (const item of input.ddtItems ?? []) {
        this.handle.db
          .insert(caseSuiteDdtItems)
          .values({
            id: item.id,
            suiteId: input.id,
            ddtCaseId: item.ddtCaseId,
            addedAt: input.createdAt,
          })
          .run();
      }
      for (const [ruleId, apiKeyCiphertext] of Object.entries(
        input.roundRecoveryCredentials ?? {},
      )) {
        this.handle.db
          .insert(caseSuiteRoundRecoveryCredentials)
          .values({ suiteId: input.id, ruleId, apiKeyCiphertext, updatedAt: input.createdAt })
          .run();
      }
      if (markerSource) {
        for (const statement of copySuiteMemberMarkers(markerSource.suiteId, input.id)) {
          this.handle.db.run(statement);
        }
      }
      this.insertVersionSnapshot(input.id, input.versionId, "suite.copy", {
        ...(input.actorId ? { actorId: input.actorId } : {}),
        updatedAt: input.createdAt,
      });
    });
    const suite = await this.getSummary(input.id);
    if (!suite) throw new Error(`Case suite ${input.id} does not exist after copy.`);
    return suite;
  }

  // 在变更事务内基于最新状态写版本快照，版本号与 case_suites.version 保持一致。
  private insertVersionSnapshot(
    suiteId: string,
    versionId: string,
    changeReason: string,
    input: { actorId?: string; updatedAt: string },
  ): void {
    const row = this.handle.db.select().from(caseSuites).where(eq(caseSuites.id, suiteId)).get();
    if (!row) throw new DomainError("CASE_SUITE_NOT_FOUND", "指定的用例任务不存在。");
    const itemIds = this.handle.db
      .select({ caseDefinitionId: caseSuiteItems.caseDefinitionId })
      .from(caseSuiteItems)
      .where(eq(caseSuiteItems.suiteId, suiteId))
      .all()
      .map((item) => item.caseDefinitionId);
    const ddtItemIds = this.handle.db
      .select({ ddtCaseId: caseSuiteDdtItems.ddtCaseId })
      .from(caseSuiteDdtItems)
      .where(eq(caseSuiteDdtItems.suiteId, suiteId))
      .all()
      .map((item) => item.ddtCaseId);
    const snapshot = buildCaseSuiteVersionSnapshot(
      toSuite(row, itemIds.length + ddtItemIds.length),
      itemIds,
      ddtItemIds,
    );
    this.handle.db
      .insert(caseSuiteVersions)
      .values({
        id: versionId,
        suiteId,
        version: row.version,
        snapshotJson: JSON.stringify(snapshot),
        changeReason,
        ...(input.actorId ? { createdBy: input.actorId } : {}),
        createdAt: input.updatedAt,
      })
      .run();
  }

  private suiteMutationState(suiteId: string) {
    const suite = this.handle.db
      .select({
        status: caseSuites.status,
        lockedBy: caseSuites.lockedBy,
        revision: caseSuites.revision,
        lockEditorsJson: caseSuites.lockEditorsJson,
      })
      .from(caseSuites)
      .where(eq(caseSuites.id, suiteId))
      .get();
    return (
      suite && { ...suite, ...readCaseSuiteLockEditors(suite.lockedBy, suite.lockEditorsJson) }
    );
  }

  private touchSuite(suiteId: string, actorId: string | undefined, updatedAt: string): void {
    this.handle.db
      .update(caseSuites)
      .set({
        version: sql`${caseSuites.version} + 1`,
        revision: sql`${caseSuites.revision} + 1`,
        ...(actorId ? { updatedBy: actorId } : {}),
        updatedAt,
      })
      .where(eq(caseSuites.id, suiteId))
      .run();
  }
}

function toDdtExecutionClass(
  executionCaseDefinitionId: string | null,
  definitions: ReadonlyMap<string, typeof caseDefinitions.$inferSelect>,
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

function throwCaseSuiteConflict(handle: SqliteDatabaseHandle, suiteId: string): never {
  const row = handle.db
    .select({ id: caseSuites.id })
    .from(caseSuites)
    .where(eq(caseSuites.id, suiteId))
    .get();
  if (!row) throw new DomainError("CASE_SUITE_NOT_FOUND", "指定的用例任务不存在。");
  throw new DomainError("CASE_SUITE_REVISION_CONFLICT", "用例任务已被他人修改，请刷新后重试。");
}
