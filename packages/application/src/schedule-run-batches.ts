import {
  publicSuiteExecutionContextSchema,
  type PublicSuiteExecutionContext,
} from "@autoforge/contracts";
import {
  createCaseDebugRunSchema,
  type CreateCaseDebugRunInput,
  createWorkbenchRunBatchInputSchema,
  createSingleCaseRunInputSchema,
  createVersionCaseExecutionSchema,
  type CreateVersionCaseExecutionInput,
  type VersionCaseExecutionScope,
  rerunFinalFailuresInputSchema,
  rerunCaseFromAttemptInputSchema,
  type RerunCaseFromAttemptInput,
  type CaseLogRerunConfiguration,
  type CreateWorkbenchRunBatchInput,
  runBatchCreationAuditSchema,
  type RunBatchCreationAudit,
  type CreateSingleCaseRunInput,
  type RerunFinalFailuresInput,
  type RunBatchPreflightBlocker,
  type RunBatchPreflightResult,
} from "@autoforge/contracts";
import {
  recoveryRounds,
  assessRunnerCompatibility,
  DEFAULT_EXECUTION_ADAPTER_ENABLED,
  executionAdapterNameDefaults,
  COTEST_ADAPTER_CAPABILITY,
  DDT_CASE_ID_CAPABILITY,
  DDT_INSIGHT_URL_CAPABILITY,
  DEFAULT_CASE_EXECUTION_TIMEOUT_SECONDS,
  DEFAULT_EXECUTION_RESOURCE_LIMITS,
  defaultCaseSuiteExecutionPolicy,
  DEFAULT_PROJECT_ID,
  DomainError,
  isManualCaseExecution,
  REQUIRED_EXECUTION_LABELS,
  retryConcurrencyDecisionForRound,
  roundWindowConcurrency,
  runnerOfflineBefore as offlineBefore,
  scheduleExecutionRuns,
  type CaseSuiteDetails,
  type DdtCase,
  type DdtScope,
  type RunBatch,
  type RunBatchDetails,
  type RunBatchRoundConcurrencySource,
  type RunAttemptStatus,
  type RunnerCompatibilityIssue,
  type SchedulingDecision,
  type SchedulingEventType,
  type SchedulingPlan,
  type SchedulingThresholds,
} from "@autoforge/domain";

import type {
  CaseSuiteRepository,
  CaseCatalogRepository,
  CaseLogRerunLogTarget,
  Clock,
  DdtRepository,
  CreateRunBatchRecord,
  IdGenerator,
  IdentityAccessRepository,
  JarObjectStorePort,
  ProjectStructureRepository,
  RunBatchRepository,
  RunnerLiveCapacity,
  RunnerGroupRepository,
  RunnerRepository,
  SchedulingSnapshot,
} from "./ports";
import type { DdtDebugAccess, DdtDebugRepository } from "./ddt-debug";
import { resolveVersionExecutionClass } from "./resolve-version-execution-class";
import { automaticExecutionRunnerIds } from "./automatic-execution-runners";
import { CoalescedOperation } from "./coalesced-operation";
import { securityAuditDetails } from "./security-audit";
import { setImmediate as yieldToExecutionControl } from "node:timers/promises";

const RUNNER_METRICS_THROTTLE_MS = 30_000;
const MAXIMUM_SCHEDULING_WINDOW = 4_096;
const ASSIGNMENTS_PER_RESERVATION = 64;

type ResolvedVersionCaseExecution = {
  scope: DdtScope;
  versionName: string;
  testStageName: string;
} & ({ caseDefinitionId: string } | { caseId: string });

type DerivedRuntimeAssetSource = "current_project_version" | "source_snapshot";

function derivedBatchAdapterRuntime(input: {
  snapshot: NonNullable<Awaited<ReturnType<RunBatchRepository["getRerunSnapshot"]>>>;
  runtimeAssetSource: DerivedRuntimeAssetSource;
  adapterEnvironmentAddresses?: string[];
  adapterDefaults?: ReturnType<typeof executionAdapterNameDefaults>;
}): Pick<CreateRunBatchRecord, "adapter" | "adapterRuntimeSnapshot" | "ddtDebug"> {
  const runtime = input.snapshot.adapterRuntime;
  if (!runtime) {
    if (input.runtimeAssetSource !== "current_project_version" || !input.adapterDefaults)
      throw new DomainError(
        "ADAPTER_RUNTIME_SNAPSHOT_MISSING",
        "原执行未记录 CoTest 运行配置，请以未通过用例创建任务并配置执行环境后执行。",
      );
    return {
      adapter: {
        enabled: true,
        ...input.adapterDefaults,
        environmentAddresses: [...(input.adapterEnvironmentAddresses ?? [])],
      },
    };
  }
  const environmentAddresses = [
    ...(input.adapterEnvironmentAddresses ?? runtime.environmentAddresses),
  ];

  if (input.runtimeAssetSource === "current_project_version") {
    // 日志页的单用例重跑用于验证当前环境。只继承 Adapter 的任务级设置，
    // 让仓储按 policy.projectVersionId 重新固化当前 JDK/依赖包资产。
    return {
      ...(runtime.ddtDebug ? { ddtDebug: runtime.ddtDebug } : {}),
      adapter: {
        enabled: true,
        suiteName: runtime.suiteName,
        testName: runtime.testName,
        environmentAddresses,
      },
    };
  }

  return {
    adapterRuntimeSnapshot: {
      ...runtime,
      // 整批失败重跑继续使用原批次的完整环境池和运行资产；新 run 会重新
      // 分配首轮起点，后续 attempt 再按同一池轮询，不能按失败下标裁掉环境。
      environmentAddresses,
    },
  };
}

function mergeLiveCapacities(
  target: Map<string, number>,
  capacities: readonly RunnerLiveCapacity[],
): void {
  for (const capacity of capacities) target.set(capacity.runnerId, capacity.availableSlots);
}

function takeLiveCapacities(source: Map<string, number>): RunnerLiveCapacity[] {
  const capacities = [...source].map(([runnerId, availableSlots]) => ({
    runnerId,
    availableSlots,
  }));
  source.clear();
  return capacities;
}

export type { CaseLogRerunLogTarget } from "./ports";

export type LiveSchedulingConfiguration = SchedulingThresholds & {
  metricsMaximumAgeSeconds: number;
  projectMaximumConcurrency: number;
  priorityAgingIntervalMinutes: number;
  logSilenceTimeoutMs?: number;
};

export class RunBatchSchedulingService {
  // runner_metrics 节流：记录每个 runner 最近一次写入资源快照事件的时间。
  private readonly lastRunnerMetricsAt = new Map<string, Date>();
  private readonly schedulingInFlight = new Map<
    string,
    {
      operation: CoalescedOperation<{ batch: RunBatch; reserved: number }>;
      pendingLiveCapacities: Map<string, number>;
    }
  >();

  constructor(
    private readonly batches: RunBatchRepository,
    private readonly suites: CaseSuiteRepository,
    private readonly runners: RunnerRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly thresholds: SchedulingThresholds,
    private readonly metricsMaximumAgeSeconds: number,
    private readonly executionInputs?: {
      catalog: CaseCatalogRepository;
      projects?: Pick<IdentityAccessRepository, "listProjects">;
      objectStore: JarObjectStorePort;
      ddt?: Pick<DdtRepository, "getCase" | "getCaseSummary">;
      ddtDebug?: Pick<DdtDebugRepository, "get" | "workspace">;
    },
    private readonly projectMaximumConcurrency = 128,
    private readonly priorityAgingIntervalMinutes = 5,
    private readonly projectStructures?: ProjectStructureRepository,
    private readonly runnerGroups?: RunnerGroupRepository,
    private readonly caseExecutionTimeoutMs = DEFAULT_CASE_EXECUTION_TIMEOUT_SECONDS * 1_000,
    private readonly readSchedulingConfiguration?: () => LiveSchedulingConfiguration,
    private readonly logWriteAdmission?: import("./ports").ExecutionLogWriteAdmission,
  ) {}

  private currentSchedulingConfiguration() {
    const {
      metricsMaximumAgeSeconds,
      projectMaximumConcurrency,
      priorityAgingIntervalMinutes,
      logSilenceTimeoutMs,
      ...thresholds
    } = this.readSchedulingConfiguration?.() ?? {
      ...this.thresholds,
      metricsMaximumAgeSeconds: this.metricsMaximumAgeSeconds,
      projectMaximumConcurrency: this.projectMaximumConcurrency,
      priorityAgingIntervalMinutes: this.priorityAgingIntervalMinutes,
      logSilenceTimeoutMs: 0,
    };
    return {
      thresholds,
      metricsMaximumAgeSeconds,
      projectMaximumConcurrency,
      priorityAgingIntervalMinutes,
      logSilenceTimeoutMs,
    };
  }

  async create(
    input: CreateWorkbenchRunBatchInput,
    requestedBy?: RunBatch["requestedBy"],
    publicExecution?: PublicSuiteExecutionContext,
    creationAudit?: RunBatchCreationAudit,
  ): Promise<RunBatch> {
    await this.logWriteAdmission?.requireWriteTarget();
    const audit = creationAudit ? runBatchCreationAuditSchema.parse(creationAudit) : undefined;
    const context = publicExecution
      ? publicSuiteExecutionContextSchema.parse(publicExecution)
      : undefined;
    const validated = createWorkbenchRunBatchInputSchema.parse(input);
    const suite = await this.suites.get(validated.suiteId);
    const environmentAddresses =
      context?.environmentAddresses ?? (await this.resolveExecutionEnvironment(validated, suite));

    const preflight = await this.preflightValidated(suite, environmentAddresses);
    if (!preflight.ready) {
      throw new DomainError("RUN_BATCH_PREFLIGHT_FAILED", "执行配置预检未通过。", {
        details: preflight,
      });
    }
    if (!suite) throw new DomainError("CASE_SUITE_NOT_FOUND", "指定的用例任务不存在。");
    if (suite.status === "archived") {
      throw new DomainError("CASE_SUITE_ARCHIVED", "已归档的用例任务不能创建新批次。");
    }
    if (!suite.enabled) {
      throw new DomainError("CASE_SUITE_DISABLED", "已停用的用例任务不能创建新批次。");
    }
    const enabledCases = suite.items.filter((item) => item.caseDefinition.enabled);
    const enabledDdtCases = (suite.ddtItems ?? []).filter(
      (item) => item.ddtCase.executionClass?.enabled && !item.ddtCase.executionClass.archived,
    );
    if (enabledCases.length + enabledDdtCases.length === 0) {
      throw new DomainError("RUN_BATCH_EMPTY", "用例任务中没有可执行的启用用例。");
    }
    const testStageIds = [
      ...new Set([
        ...enabledCases.flatMap(({ caseDefinition }) =>
          caseDefinition.testStageId ? [caseDefinition.testStageId] : [],
        ),
        ...enabledDdtCases.map(({ ddtCase }) => ddtCase.testStageId),
      ]),
    ];
    // 并发覆盖仅写入批次快照，其他调度策略仍读取任务保存的配置。
    const suitePolicy = suite.policy;
    const concurrency = validated.concurrency ?? suitePolicy.concurrency;
    const roundRecoveryRules = suitePolicy.roundRecoveryRules ?? [];
    const roundRecoveryCredentials =
      roundRecoveryRules.length === 0
        ? {}
        : await this.suites.getRoundRecoveryCredentials(
            suite.id,
            roundRecoveryRules.map((rule) => rule.id),
          );
    const missingRecoveryCredential = roundRecoveryRules.find(
      (rule) => !roundRecoveryCredentials[rule.id],
    );
    if (missingRecoveryCredential) {
      throw new DomainError(
        "JENKINS_CREDENTIAL_REQUIRED",
        `第 ${missingRecoveryCredential.afterRound} 轮后的 Jenkins 环境恢复缺少 API 密钥。`,
      );
    }
    const runnerIds = await this.resolveRunnerSelection(suitePolicy);
    const projectId = suite.projectId;
    await this.ensureRunnersExist(runnerIds, [
      ...(usesTaskAdapter(suitePolicy.adapter) ? [COTEST_ADAPTER_CAPABILITY] : []),
      ...(enabledDdtCases.length ? [DDT_CASE_ID_CAPABILITY, DDT_INSIGHT_URL_CAPABILITY] : []),
      ...(suitePolicy.executor === "testng-container" ? ["executor:testng-container-v1"] : []),
    ]);
    await this.logWriteAdmission?.prepareBatchWriteTarget?.();
    const createdAt = this.clock.now().toISOString();
    const scheduledFor = delayedStart(createdAt, validated.delaySeconds);
    const batchId = audit?.batchId ?? this.ids.next();
    const dispatchJob = {
      schemaVersion: 1 as const,
      messageId: this.ids.next(),
      runId: batchId,
      attempt: 1,
      createdAt,
      priority: suitePolicy.priority,
      deduplicationKey: `dispatch-batch:${batchId}:1`,
      kind: "dispatch-run" as const,
      payload: { batchId },
    };
    try {
      return await this.batches.create({
        ...(audit?.publishResult ? { publishedBy: audit.actorId } : {}),
        ...(audit
          ? {
              creationAudit: {
                id: this.ids.next(),
                actorType: "user" as const,
                actorId: audit.actorId,
                action: "run_batch.create",
                resourceType: "run_batch",
                resourceId: batchId,
                projectId,
                result: "succeeded" as const,
                requestId: audit.requestId,
                recordedAt: createdAt,
                details: securityAuditDetails(
                  "run_batch.create",
                  {
                    totalRuns: enabledCases.length + enabledDdtCases.length,
                    concurrency,
                    retryLimit: suitePolicy.retryLimit,
                    delaySeconds: validated.delaySeconds,
                    scheduledFor,
                  },
                  audit.actorName,
                ),
              },
            }
          : {}),
        ...(context
          ? {
              // The environment override belongs to the runtime snapshot, not the actor record.
              publicExecution: {
                publisher: context.publisher,
                initiator: context.initiator,
                requestKey: context.requestKey,
                ...(context.alias ? { alias: context.alias } : {}),
                ...(context.environmentRevision !== undefined
                  ? {
                      environmentRevision: context.environmentRevision,
                      environmentChange: context.environmentChange,
                    }
                  : {}),
              },
            }
          : {}),
        id: batchId,
        projectId,
        eventId: this.ids.next(),
        suiteId: suite.id,
        suiteName: suite.name,
        suiteVersion: suite.version,
        expectedSuiteRevision: suite.revision,
        ...(requestedBy ? { requestedBy: { ...requestedBy } } : {}),
        retryLimit: suitePolicy.retryLimit,
        retryMode: suitePolicy.retryMode,
        priority: suitePolicy.priority,
        queueTimeoutMs: suitePolicy.queueTimeoutMs,
        claimTimeoutMs: suitePolicy.claimTimeoutMs,
        executionTimeoutMs: this.caseExecutionTimeoutMs,
        uploadTimeoutMs: suitePolicy.uploadTimeoutMs,
        environmentVariables: [],
        secretBindings: [],
        runnerIds,
        policy: {
          unlimitedRetries: suitePolicy.unlimitedRetries ?? false,
          retryStopRules: (suitePolicy.retryStopRules ?? []).map((rule) => ({ ...rule })),
          aiAnalysisAfterCompletion: suitePolicy.aiAnalysisAfterCompletion ?? false,
          ...(suitePolicy.aiAnalysisAfterCompletion ? { aiAnalysisExecutionId: batchId } : {}),
          executor: suitePolicy.executor,
          concurrency,
          ...(suitePolicy.projectVersionId
            ? { projectVersionId: suitePolicy.projectVersionId }
            : {}),
          ...(testStageIds.length ? { testStageIds } : {}),
          runnerLabels: [...suitePolicy.runnerLabels],
          artifactPatterns: [],
          retryConcurrencyRules: (suitePolicy.retryConcurrencyRules ?? []).map((rule) => ({
            ...rule,
          })),
        },
        roundRecoveries: roundRecoveryRules.flatMap((rule) =>
          recoveryRounds(rule).map((round, index) => ({
            ruleId: index === 0 ? rule.id : this.ids.next(),
            credentialRuleId: rule.id,
            afterRound: round,
            jenkinsJobUrl: rule.jenkinsJobUrl,
            apiKeyCiphertext: roundRecoveryCredentials[rule.id]!,
            waitMinutes: rule.waitMinutes,
          })),
        ),
        adapter: {
          enabled: suitePolicy.adapter.enabled,
          suiteName: suitePolicy.adapter.suiteName,
          testName: suitePolicy.adapter.testName,
          environmentAddresses: [
            ...(environmentAddresses ?? suitePolicy.adapter.environmentAddresses),
          ],
        },
        runs: [
          ...enabledCases.map((item) => ({
            id: this.ids.next(),
            caseDefinitionId: item.caseDefinition.id,
            executionCaseDefinitionId: item.caseDefinition.id,
            caseVersion: item.caseDefinition.currentVersion,
            displayName: item.caseDefinition.displayName,
            className: item.caseDefinition.className,
            caseType: "testng" as const,
            parameters: { ...item.caseDefinition.parameters },
          })),
          ...enabledDdtCases.map((item) => ddtExecutionRun(this.ids.next(), item.ddtCase)),
        ],
        dispatchJob,
        scheduledFor,
        createdAt,
      });
    } catch (cause) {
      if (
        cause instanceof DomainError &&
        cause.code === "PUBLIC_EXECUTION_REPLAY" &&
        typeof cause.details === "string"
      )
        return this.getSummary(cause.details);
      throw cause;
    }
  }

  async createSingleCase(
    caseDefinitionId: string,
    input: CreateSingleCaseRunInput,
    requestedBy?: RunBatch["requestedBy"],
  ): Promise<RunBatch> {
    return this.createSingleExecution(caseDefinitionId, input, { requestedBy });
  }

  async createVersionCaseExecution(
    projectId: string,
    projectVersionId: string,
    input: CreateVersionCaseExecutionInput,
    requestedBy: NonNullable<RunBatch["requestedBy"]>,
    stageScope?: VersionCaseExecutionScope,
  ): Promise<RunBatch> {
    const validated = createVersionCaseExecutionSchema.parse(input);
    if (validated.execution.projectId && validated.execution.projectId !== projectId) {
      throw new DomainError("VALIDATION_FAILED", "执行配置与接口项目范围不一致。");
    }
    const target = await this.resolveVersionCaseExecutionScope(
      projectId,
      projectVersionId,
      validated,
      stageScope?.testStageId,
    );
    const { scope, versionName, testStageName } = target;
    if (!this.executionInputs?.projects) {
      throw new DomainError("SINGLE_CASE_EXECUTION_UNAVAILABLE", "当前运行时未配置项目名称查询。");
    }
    const [project] = await this.executionInputs.projects.listProjects([projectId]);
    if (!project) throw new DomainError("PROJECT_NOT_FOUND", "指定项目不存在。");
    const names = executionAdapterNameDefaults(project.name, versionName, testStageName);
    const adapter = {
      enabled: validated.execution.adapter?.enabled ?? DEFAULT_EXECUTION_ADAPTER_ENABLED,
      suiteName: validated.execution.adapter?.suiteName || names.suiteName,
      testName: validated.execution.adapter?.testName || names.testName,
      environmentAddresses: [validated.environmentIp],
    };
    const isDdt = "caseId" in target;

    const execution = {
      ...validated.execution,
      projectId,
      adapter,
      runnerIds:
        validated.execution.runnerIds.length || validated.execution.runnerGroupId
          ? validated.execution.runnerIds
          : await automaticExecutionRunnerIds(this.runners, offlineBefore(this.clock.now()), [
              ...(adapter.enabled ? [COTEST_ADAPTER_CAPABILITY] : []),
              ...(isDdt ? [DDT_CASE_ID_CAPABILITY, DDT_INSIGHT_URL_CAPABILITY] : []),
            ]),
    };
    const audit = stageScope?.audit
      ? runBatchCreationAuditSchema.parse(stageScope.audit)
      : undefined;
    if ("caseId" in target) {
      return this.createSingleDdtCase(scope, target.caseId, execution, requestedBy, {
        audit,
        expectedDdtCase: stageScope?.expectedDdtCase,
      });
    }
    return this.createSingleExecution(target.caseDefinitionId, execution, {
      executionScope: scope,
      requestedBy,
      audit,
    });
  }

  private async resolveVersionCaseExecutionScope(
    projectId: string,
    projectVersionId: string,
    input: CreateVersionCaseExecutionInput,
    testStageId?: string,
  ): Promise<ResolvedVersionCaseExecution> {
    if (!this.projectStructures || !this.executionInputs) {
      throw new DomainError("SINGLE_CASE_EXECUTION_UNAVAILABLE", "当前运行时未配置版本用例查询。");
    }
    const structure = await this.projectStructures.list(projectId);
    const version = structure.versions.find(
      (entry) => entry.id === projectVersionId && entry.status === "active",
    );
    const stages = version?.stages.filter(
      (stage) => stage.status === "active" && (!testStageId || stage.id === testStageId),
    );
    if (!version || !stages?.length) {
      throw new DomainError("CASE_SCOPE_NOT_FOUND", "指定项目版本或测试阶段不可用。");
    }
    if ("className" in input) {
      const matched = await resolveVersionExecutionClass(
        this.executionInputs.catalog,
        { projectId, projectVersionId },
        stages.map((stage) => stage.id),
        input.className,
      );
      return {
        scope: { projectId, projectVersionId, testStageId: matched.testStageId },
        versionName: version.name,
        testStageName: stages.find((stage) => stage.id === matched.testStageId)!.name,
        caseDefinitionId: matched.caseDefinitionId,
      };
    }
    if ("caseDefinitionId" in input) {
      const definition = await this.executionInputs.catalog.getCaseDefinition(
        input.caseDefinitionId,
        [projectId],
      );
      const stage = stages.find((candidate) => candidate.id === definition?.testStageId);
      if (!definition || definition.projectVersionId !== projectVersionId || !stage) {
        throw new DomainError(
          "CASE_DEFINITION_NOT_FOUND",
          "指定用例不属于当前项目版本或所选有效阶段。",
        );
      }
      return {
        scope: { projectId, projectVersionId, testStageId: stage.id },
        versionName: version.name,
        testStageName: stage.name,
        caseDefinitionId: definition.id,
      };
    }
    if (!this.executionInputs.ddt) {
      throw new DomainError("SINGLE_CASE_EXECUTION_UNAVAILABLE", "当前运行时未配置 DDT 用例查询。");
    }
    let matched: DdtScope | undefined;
    // Point lookups reuse the scope/CaseID index without loading DDT bodies or building a giant query.
    for (const stage of stages) {
      const scope = { projectId, projectVersionId, testStageId: stage.id };
      if (!(await this.executionInputs.ddt.getCaseSummary(scope, input.caseId))) continue;
      if (matched) {
        throw new DomainError(
          "DDT_CASE_SCOPE_CONFLICT",
          "该 CaseID 在当前版本的多个有效阶段中存在，请使用带 /stages/{stageId}/ 的接口 URL 指定测试阶段。",
        );
      }
      matched = scope;
    }
    if (!matched)
      throw new DomainError("DDT_CASE_NOT_FOUND", "当前版本及所选有效阶段中不存在该 DDT 用例。");
    return {
      scope: matched,
      caseId: input.caseId,
      versionName: version.name,
      testStageName: stages.find((stage) => stage.id === matched.testStageId)!.name,
    };
  }

  async createDebugCase(
    input: CreateCaseDebugRunInput,
    ownerUserId?: string,
    requestedBy?: RunBatch["requestedBy"],
  ): Promise<RunBatch> {
    const validated = createCaseDebugRunSchema.parse(input);
    if (!this.executionInputs) {
      throw new DomainError("SINGLE_CASE_EXECUTION_UNAVAILABLE", "当前运行时未配置用例输入仓储。");
    }
    const definition = await this.executionInputs.catalog.getCaseDefinition(
      validated.caseDefinitionId,
      [validated.projectId],
    );
    if (
      !definition ||
      definition.projectVersionId !== validated.projectVersionId ||
      definition.testStageId !== validated.testStageId
    ) {
      throw new DomainError("CASE_DEFINITION_NOT_FOUND", "执行类不属于当前项目、版本和测试阶段。");
    }
    if (validated.ddtCaseId && (!ownerUserId || !this.executionInputs.ddtDebug)) {
      throw new DomainError("DDT_DEBUG_USER_REQUIRED", "DDT 调试需要使用个人用户账号。");
    }
    const personalScope = { ...validated, ownerUserId: ownerUserId ?? "" };
    const ddtCase = validated.ddtCaseId
      ? await this.executionInputs.ddtDebug!.get(personalScope, validated.ddtCaseId)
      : undefined;
    const debugAccess = ddtCase
      ? await this.executionInputs.ddtDebug!.workspace(personalScope, this.ids.next())
      : undefined;
    if (validated.ddtCaseId && !ddtCase) {
      throw new DomainError("DDT_CASE_NOT_FOUND", "当前范围内找不到该 DDT 用例。");
    }
    // The explicit class applies only to this snapshot; SR mappings remain unchanged.
    return this.createSingleExecution(
      definition.id,
      { ...validated.execution, projectId: validated.projectId },
      {
        ddtCase: ddtCase ?? undefined,
        executionScope: validated,
        debug: true,
        ddtDebug: debugAccess,
        requestedBy,
      },
    );
  }

  async createSingleDdtCase(
    scope: DdtScope,
    caseId: string,
    input: CreateSingleCaseRunInput,
    requestedBy?: RunBatch["requestedBy"],
    context: Pick<VersionCaseExecutionScope, "audit" | "expectedDdtCase"> = {},
  ): Promise<RunBatch> {
    if (!this.executionInputs?.ddt) {
      throw new DomainError(
        "SINGLE_CASE_EXECUTION_UNAVAILABLE",
        "当前运行时未配置 DDT 用例输入仓储。",
      );
    }
    const validated = createSingleCaseRunInputSchema.parse(input);
    const item = await this.executionInputs.ddt.getCase(scope, caseId);
    if (!item) throw new DomainError("DDT_CASE_NOT_FOUND", "指定的 DDT 用例不存在。");
    const expected = context.expectedDdtCase;
    if (expected && (item.id !== expected.id || item.kind !== expected.kind)) {
      throw new DomainError("DDT_CASE_NOT_FOUND", "DDT 用例在确认后已变更，请重新查询后执行。");
    }
    if (!item.executionClass) {
      throw new DomainError(
        "DDT_EXECUTION_CLASS_REQUIRED",
        "请先在 SR 测试类关联页面配置当前用例的执行类。",
      );
    }

    return this.createSingleExecution(
      item.executionClass.caseDefinitionId,
      {
        ...validated,
        projectId: scope.projectId,
      },
      { ddtCase: item, requestedBy, audit: context.audit },
    );
  }

  private async createSingleExecution(
    caseDefinitionId: string,
    input: CreateSingleCaseRunInput,
    context: {
      ddtCase?: DdtCase | undefined;
      executionScope?: DdtScope;
      debug?: boolean;
      ddtDebug?: DdtDebugAccess | undefined;
      requestedBy?: RunBatch["requestedBy"];
      audit?: RunBatchCreationAudit | undefined;
    } = {},
  ): Promise<RunBatch> {
    await this.logWriteAdmission?.requireWriteTarget();
    const { ddtCase, executionScope, ddtDebug, requestedBy, audit } = context;
    if (!this.executionInputs) {
      throw new DomainError("SINGLE_CASE_EXECUTION_UNAVAILABLE", "当前运行时未配置用例输入仓储。");
    }
    const validated = createSingleCaseRunInputSchema.parse(input);
    const projectId = validated.projectId ?? DEFAULT_PROJECT_ID;
    const definition = await this.executionInputs.catalog.getCaseDefinition(caseDefinitionId, [
      projectId,
    ]);
    if (!definition || definition.archived) {
      throw new DomainError(
        "CASE_DEFINITION_NOT_FOUND",
        "指定用例不存在、已归档或不属于当前项目。",
      );
    }
    if (
      executionScope &&
      (definition.projectVersionId !== executionScope.projectVersionId ||
        definition.testStageId !== executionScope.testStageId)
    ) {
      throw new DomainError("CASE_DEFINITION_NOT_FOUND", "执行类范围已变化，请重新选择。");
    }
    if (
      ddtCase &&
      (definition.projectVersionId !== ddtCase.projectVersionId ||
        definition.testStageId !== ddtCase.testStageId)
    ) {
      throw new DomainError(
        "DDT_EXECUTION_CLASS_UNAVAILABLE",
        "执行类不属于当前 DDT 用例的项目版本和测试阶段，请刷新关联后重试。",
      );
    }
    if (!definition.enabled || !definition.methods.some((method) => method.enabled)) {
      throw new DomainError("CASE_DEFINITION_DISABLED", "已停用或没有启用方法的用例不能执行。");
    }
    const sourceRecord = await this.executionInputs.catalog.getSource(definition.sourceId);
    const source = sourceRecord?.source;
    if (sourceRecord?.inspection.executable === false) {
      throw new DomainError(
        "CASE_SOURCE_NOT_EXECUTABLE",
        "该用例来自 sources JAR，仅支持查看源码；请导入包含 .class 的测试 JAR 后执行。",
      );
    }
    if (
      !source ||
      source.projectId !== projectId ||
      source.status !== "ready" ||
      source.lifecycleStatus !== "active" ||
      !(await this.executionInputs.objectStore.exists(source.objectKey))
    ) {
      throw new DomainError("EXECUTION_INPUT_UNAVAILABLE", "用例的权威 JAR 输入不可用。");
    }
    if (!definition.projectVersionId) {
      throw new DomainError("CASE_VERSION_REQUIRED", "历史用例尚未关联项目版本，不能直接执行。");
    }
    if (this.projectStructures) {
      const structure = await this.projectStructures.list(projectId);
      const projectVersion = structure.versions.find(
        (version) => version.id === definition.projectVersionId,
      );
      if (!projectVersion || projectVersion.status !== "active") {
        throw new DomainError(
          "CASE_VERSION_UNAVAILABLE",
          "用例关联的项目版本不存在或已归档，不能执行。",
        );
      }
    }
    const runnerIds = await this.resolveRunnerSelection(validated);
    const adapterBlockers: RunBatchPreflightBlocker[] = [];
    if (usesTaskAdapter(validated.adapter)) {
      await this.inspectAdapterRuntime(projectId, adapterBlockers, definition.projectVersionId);
    }
    if (adapterBlockers.length > 0) {
      throw new DomainError("RUN_BATCH_PREFLIGHT_FAILED", "执行配置预检未通过。", {
        details: { ready: false, blockers: adapterBlockers },
      });
    }
    await this.ensureRunnersExist(runnerIds, [
      ...(usesTaskAdapter(validated.adapter) ? [COTEST_ADAPTER_CAPABILITY] : []),
      ...(ddtCase ? [DDT_CASE_ID_CAPABILITY, DDT_INSIGHT_URL_CAPABILITY] : []),
    ]);
    const createdAt = this.clock.now().toISOString();
    const scheduledFor = delayedStart(createdAt, validated.delaySeconds);
    const batchId = audit?.batchId ?? this.ids.next();
    const priority = validated.priority ?? defaultCaseSuiteExecutionPolicy.priority;
    const dispatchJob = {
      schemaVersion: 1 as const,
      messageId: this.ids.next(),
      runId: batchId,
      attempt: 1,
      createdAt,
      priority,
      deduplicationKey: `dispatch-batch:${batchId}:1`,
      kind: "dispatch-run" as const,
      payload: { batchId },
    };
    await this.batches.create({
      id: batchId,
      projectId,
      eventId: this.ids.next(),
      ...(audit
        ? {
            creationAudit: {
              id: this.ids.next(),
              actorType: "user",
              actorId: audit.actorId,
              action: "execution.version_case_create",
              resourceType: "run_batch",
              resourceId: batchId,
              projectId,
              result: "succeeded",
              requestId: audit.requestId,
              details: securityAuditDetails(
                "execution.version_case_create",
                {
                  projectVersionId: definition.projectVersionId,
                  testStageId: executionScope?.testStageId ?? ddtCase?.testStageId ?? null,
                  kind: ddtCase?.kind ?? "testng",
                },
                audit.actorName,
              ),
              recordedAt: createdAt,
            },
          }
        : {}),
      suiteId: `single:${ddtCase?.id ?? definition.id}`,
      ...(ddtDebug ? { ddtDebug } : {}),
      suiteName: `${context.debug ? "用例调试" : "单用例"} · ${ddtCase?.caseId ?? definition.displayName}`,
      suiteVersion: ddtCase?.revision ?? definition.currentVersion,
      ...(requestedBy ? { requestedBy: { ...requestedBy } } : {}),
      retryLimit: validated.retryLimit ?? defaultCaseSuiteExecutionPolicy.retryLimit,
      retryMode: validated.retryMode ?? defaultCaseSuiteExecutionPolicy.retryMode,
      priority,
      queueTimeoutMs: validated.queueTimeoutMs ?? defaultCaseSuiteExecutionPolicy.queueTimeoutMs,
      claimTimeoutMs: validated.claimTimeoutMs,
      executionTimeoutMs: this.caseExecutionTimeoutMs,
      uploadTimeoutMs: validated.uploadTimeoutMs,
      environmentVariables: [],
      secretBindings: [],
      runnerIds,
      policy: {
        executor: "testng",
        concurrency: 1,
        ...(definition.projectVersionId ? { projectVersionId: definition.projectVersionId } : {}),
        ...(definition.testStageId ? { testStageIds: [definition.testStageId] } : {}),
        runnerLabels: [],
        artifactPatterns: [],
        retryConcurrencyRules: [],
      },
      adapter: {
        enabled: validated.adapter.enabled,
        suiteName: validated.adapter.suiteName,
        testName: validated.adapter.testName,
        environmentAddresses: [...validated.adapter.environmentAddresses],
      },
      runs: [
        ddtCase
          ? ddtExecutionRun(this.ids.next(), {
              ...ddtCase,
              executionClass: {
                caseDefinitionId: definition.id,
                className: definition.className,
                displayName: definition.displayName,
                sourceId: definition.sourceId,
                currentVersion: definition.currentVersion,
                enabled: definition.enabled,
                archived: definition.archived,
              },
            })
          : {
              id: this.ids.next(),
              caseDefinitionId: definition.id,
              caseVersion: definition.currentVersion,
              displayName: definition.displayName,
              className: definition.className,
              parameters: { ...definition.parameters },
            },
      ],
      dispatchJob,
      scheduledFor,
      createdAt,
    });
    return this.schedule(batchId);
  }

  async preflight(input: unknown): Promise<RunBatchPreflightResult> {
    const parsed = createWorkbenchRunBatchInputSchema.safeParse(input);
    if (!parsed.success) {
      const blockers = parsed.error.issues.map((issue) =>
        validationBlocker(
          issue.path.filter((segment): segment is string | number =>
            ["string", "number"].includes(typeof segment),
          ),
          issue.message,
        ),
      );
      return { ready: false, blockers };
    }
    const suite = await this.suites.get(parsed.data.suiteId);
    return this.preflightValidated(
      suite,
      await this.resolveExecutionEnvironment(parsed.data, suite),
    );
  }

  private async resolveExecutionEnvironment(
    input: CreateWorkbenchRunBatchInput,
    suite: CaseSuiteDetails | null,
  ): Promise<string[] | undefined> {
    if (!suite || !input.environmentSourceBatchId) return input.environmentAddresses;
    const source = await this.getMetadata(input.environmentSourceBatchId, [suite.projectId]);
    if (source.suiteId !== suite.id) {
      throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不属于当前任务。");
    }
    if (!isTerminalBatch(source.status)) {
      throw new DomainError("RUN_BATCH_NOT_TERMINAL", "任务完全结束后才能再次执行。");
    }
    return source.environmentAddresses?.length ? source.environmentAddresses : undefined;
  }

  async list(limit = 100, projectIds?: readonly string[], projectVersionId?: string) {
    return this.batches.list(limit, projectIds, projectVersionId);
  }

  async listPage(input: import("./ports").RunBatchListQuery) {
    return this.batches.listPage(input);
  }

  async get(batchId: string, projectIds?: readonly string[]): Promise<RunBatchDetails> {
    const batch = await this.batches.get(batchId, projectIds);
    if (!batch || batch.kind === "case_log_rerun") {
      throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
    }
    return batch;
  }

  async listMetadataPage(input: import("./ports").RunBatchListQuery) {
    return this.batches.listMetadataPage(input);
  }

  async getMetadata(batchId: string, projectIds?: readonly string[]) {
    const batch = await this.batches.getMetadata(batchId, projectIds);
    if (!batch || batch.kind === "case_log_rerun")
      throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
    return batch;
  }

  async getSummary(batchId: string, projectIds?: readonly string[]): Promise<RunBatch> {
    const batch = await this.batches.getSummary(batchId, projectIds);
    if (!batch || batch.kind === "case_log_rerun") {
      throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
    }
    return batch;
  }

  async getDetailOverview(batchId: string, projectIds?: readonly string[]) {
    const overview = await this.batches.getDetailOverview(batchId, projectIds);
    if (!overview || overview.batch.kind === "case_log_rerun") {
      throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
    }
    return overview;
  }

  async listCasePage(
    input: Omit<import("./ports").RunBatchCasePageQuery, "limit" | "offset"> & {
      page: number;
      pageSize: number;
    },
  ) {
    const page = Number.isInteger(input.page) ? Math.max(1, input.page) : 1;
    const pageSize = Number.isInteger(input.pageSize)
      ? Math.min(500, Math.max(1, input.pageSize))
      : 50;
    const result = await this.batches.listCasePage({
      batchId: input.batchId,
      ...(input.projectIds ? { projectIds: input.projectIds } : {}),
      scope: input.scope,
      ...(input.runnerId ? { runnerId: input.runnerId } : {}),
      ...(input.executionRound ? { executionRound: input.executionRound } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.query ? { query: input.query.slice(0, 240) } : {}),
      sort: input.sort,
      direction: input.direction,
      offset: (page - 1) * pageSize,
      limit: pageSize,
      ...(input.includeEnvironmentIp ? { includeEnvironmentIp: true } : {}),
    });
    if (!result) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
    return result;
  }

  async getCaseLogRerunConfiguration(attemptId: string): Promise<CaseLogRerunConfiguration> {
    const environment = await this.batches.readAttemptRerunEnvironment(attemptId);
    if (!environment) throw new DomainError("RUN_ATTEMPT_NOT_FOUND", "指定的执行日志不存在。");
    if (environment.attemptStatus === "assigned" || environment.attemptStatus === "running")
      throw new DomainError("RUN_ATTEMPT_NOT_TERMINAL", "用例执行完成后才能重新执行。");
    return { adapterEnabled: true, environmentIp: environment.environmentIp };
  }

  async rerunCaseFromAttempt(
    attemptId: string,
    requestedBy: NonNullable<RunBatch["requestedBy"]>,
    input: RerunCaseFromAttemptInput = {},
  ): Promise<RunBatch> {
    const overrides = rerunCaseFromAttemptInputSchema.parse(input);
    const { snapshot, run, runIndex, rootBatchId, rootExecutionRunId, policy, configuration } =
      await this.resolveCaseLogRerunSource(attemptId);
    const environmentIp = overrides.environmentIp ?? configuration.environmentIp;
    if (!environmentIp) {
      throw new DomainError(
        "RUN_RERUN_ENVIRONMENT_UNAVAILABLE",
        "原执行未记录环境 IP，请填写本次重跑环境 IP。",
      );
    }
    return this.createDerivedBatch({
      snapshot,
      kind: "case_log_rerun",
      runtimeAssetSource: "current_project_version",
      parentBatchId: rootBatchId,
      sourceExecutionRunId: rootExecutionRunId,
      requestedBy,
      suiteName: `${snapshot.batch.suiteName} · ${run.displayName} 诊断重跑`,
      retryLimit: 0,
      retryMode: "immediate",
      policy: {
        ...policy,
        concurrency: 1,
        unlimitedRetries: false,
        retryStopRules: [],
        runnerLabels: [...policy.runnerLabels],
        artifactPatterns: [],
        retryConcurrencyRules: [],
      },
      roundRecoveries: [],
      selectedRuns: [{ run, sourceIndex: runIndex }],
      adapterEnvironmentAddresses: environmentIp ? [environmentIp] : [],
    });
  }

  private async resolveCaseLogRerunSource(attemptId: string) {
    const source = await this.batches.resolveAttemptRerunSource(attemptId);
    if (!source) throw new DomainError("RUN_ATTEMPT_NOT_FOUND", "指定的执行日志不存在。");
    if (source.attemptStatus === "assigned" || source.attemptStatus === "running") {
      throw new DomainError("RUN_ATTEMPT_NOT_TERMINAL", "用例执行完成后才能重新执行。");
    }
    const sourceBatch = await this.batches.getMetadata(source.batchId);
    if (!sourceBatch) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
    const rootBatchId =
      sourceBatch.kind === "case_log_rerun" ? sourceBatch.parentBatchId : source.batchId;
    const rootExecutionRunId =
      sourceBatch.kind === "case_log_rerun"
        ? sourceBatch.sourceExecutionRunId
        : source.executionRunId;
    if (!rootBatchId || !rootExecutionRunId) {
      throw new DomainError("RUN_RERUN_SOURCE_INVALID", "无法定位原始用例执行快照。");
    }
    const snapshot = await this.batches.getRerunSnapshot(rootBatchId, {
      executionRunId: rootExecutionRunId,
    });
    if (!snapshot) throw new DomainError("RUN_BATCH_NOT_FOUND", "原始执行批次不存在。");
    const runIndex = snapshot.runs.findIndex((run) => run.id === rootExecutionRunId);
    const run = snapshot.runs[runIndex];
    if (!run || !snapshot.batch.policy) {
      throw new DomainError("RUN_RERUN_SOURCE_INVALID", "原始执行配置快照不完整，无法重新执行。");
    }
    return {
      snapshot,
      run,
      runIndex,
      rootBatchId,
      rootExecutionRunId,
      policy: snapshot.batch.policy,
      // Keep case lineage while inheriting the viewed attempt's actual environment.
      configuration: await this.getCaseLogRerunConfiguration(attemptId),
    };
  }

  async getAttemptRerunContext(attemptId: string): Promise<{ projectId: string }> {
    const source = await this.batches.resolveAttemptRerunSource(attemptId);
    if (!source) throw new DomainError("RUN_ATTEMPT_NOT_FOUND", "指定的执行日志不存在。");
    const batch = await this.batches.getMetadata(source.batchId);
    if (!batch) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
    if (batch.kind !== "case_log_rerun") return { projectId: batch.projectId };
    if (!batch.parentBatchId) {
      throw new DomainError("RUN_RERUN_SOURCE_INVALID", "无法定位原始用例执行快照。");
    }
    const parent = await this.batches.getMetadata(batch.parentBatchId);
    if (!parent) throw new DomainError("RUN_BATCH_NOT_FOUND", "原始执行批次不存在。");
    return { projectId: parent.projectId };
  }

  /** 只读单行状态和批次元数据，不能为详情页轮询加载任务成员或日志正文。 */
  async getManualAttemptContext(attemptId: string): Promise<{
    projectId: string;
    batchId: string;
    executionRunId: string;
    attemptId: string;
    status: RunAttemptStatus;
  }> {
    const source = await this.batches.resolveAttemptRerunSource(attemptId);
    if (!source) throw new DomainError("RUN_ATTEMPT_NOT_FOUND", "指定的执行日志不存在。");
    const batch = await this.batches.getMetadata(source.batchId);
    if (!batch) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
    if (!isManualCaseExecution(batch)) {
      throw new DomainError("MANUAL_EXECUTION_REQUIRED", "该操作仅适用于手动执行的用例。");
    }
    return {
      projectId: batch.projectId,
      batchId: batch.id,
      executionRunId: source.executionRunId,
      attemptId,
      status: source.attemptStatus,
    };
  }

  /**
   * 诊断重跑不会进入普通执行历史，因此只通过这个最小查询暴露实时日志目标。
   * assignment 尚未创建时 attempt 为 null，调用方可有界轮询，避免把隐藏批次详情重新公开。
   */
  async getCaseLogRerunLogTarget(batchId: string): Promise<CaseLogRerunLogTarget> {
    const target = await this.batches.getCaseLogRerunLogTarget(batchId);
    if (!target) {
      throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的手动执行记录不存在。");
    }
    return target;
  }

  async rerunFinalFailures(
    batchId: string,
    input: RerunFinalFailuresInput,
    requestedBy: NonNullable<RunBatch["requestedBy"]>,
  ): Promise<RunBatch> {
    const validated = rerunFinalFailuresInputSchema.parse(input);
    const snapshot = await this.batches.getRerunSnapshot(batchId, { finalFailuresOnly: true });
    if (!snapshot || snapshot.batch.kind === "case_log_rerun") {
      throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
    }
    if (!isTerminalBatch(snapshot.batch.status)) {
      throw new DomainError("RUN_BATCH_NOT_TERMINAL", "任务完全结束后才能重跑最后失败用例。");
    }
    if (!snapshot.batch.policy) {
      throw new DomainError("RUN_RERUN_SOURCE_INVALID", "原始执行配置快照不完整，无法重新执行。");
    }
    const selectedRuns = snapshot.runs.map((run, sourceIndex) => ({ run, sourceIndex }));
    if (selectedRuns.length === 0) {
      throw new DomainError("RUN_BATCH_NO_FINAL_FAILURES", "最后一轮没有可重新执行的失败用例。");
    }
    return this.createDerivedBatch({
      snapshot,
      kind: "final_failure_rerun",
      runtimeAssetSource: "source_snapshot",
      parentBatchId: batchId,
      requestedBy,
      suiteName: `${snapshot.batch.suiteName} · 最后一轮失败重跑`,
      retryLimit: snapshot.batch.retryLimit,
      retryMode: snapshot.batch.retryMode,
      policy: {
        ...snapshot.batch.policy,
        concurrency: validated.concurrency,
        runnerLabels: [...snapshot.batch.policy.runnerLabels],
        artifactPatterns: [],
        retryConcurrencyRules: validated.enableRetryConcurrencyRules
          ? (snapshot.batch.policy.retryConcurrencyRules ?? []).map((rule) => ({ ...rule }))
          : [],
      },
      roundRecoveries: validated.enableRoundRecovery ? snapshot.roundRecoveries : [],
      selectedRuns,
    });
  }

  private async createDerivedBatch(input: {
    snapshot: NonNullable<Awaited<ReturnType<RunBatchRepository["getRerunSnapshot"]>>>;
    kind: "case_log_rerun" | "final_failure_rerun";
    runtimeAssetSource: DerivedRuntimeAssetSource;
    parentBatchId: string;
    sourceExecutionRunId?: string;
    requestedBy: NonNullable<RunBatch["requestedBy"]>;
    suiteName: string;
    retryLimit: number;
    retryMode: "immediate" | "round";
    policy: NonNullable<RunBatch["policy"]>;
    roundRecoveries: NonNullable<import("./ports").CreateRunBatchRecord["roundRecoveries"]>;
    selectedRuns: Array<{
      run: import("./ports").CreateRunBatchRecord["runs"][number];
      sourceIndex: number;
    }>;
    adapterEnvironmentAddresses?: string[];
  }): Promise<RunBatch> {
    await this.logWriteAdmission?.requireWriteTarget();
    const createdAt = this.clock.now().toISOString();
    const batchId = this.ids.next();
    const runs = input.selectedRuns.map(({ run }) => ({ ...run, id: this.ids.next() }));
    const adapterDefaults =
      !input.snapshot.adapterRuntime && input.runtimeAssetSource === "current_project_version"
        ? await this.legacyRerunAdapterNames(input.snapshot.batch)
        : undefined;
    const adapterRuntime = derivedBatchAdapterRuntime({
      ...input,
      ...(adapterDefaults ? { adapterDefaults } : {}),
    });
    if (input.kind === "final_failure_rerun")
      await this.logWriteAdmission?.prepareBatchWriteTarget?.();
    await this.batches.create({
      id: batchId,
      projectId: input.snapshot.batch.projectId,
      eventId: this.ids.next(),
      suiteId: input.snapshot.batch.suiteId,
      suiteName: input.suiteName,
      suiteVersion: input.snapshot.batch.suiteVersion,
      kind: input.kind,
      parentBatchId: input.parentBatchId,
      ...(input.sourceExecutionRunId ? { sourceExecutionRunId: input.sourceExecutionRunId } : {}),
      requestedBy: input.requestedBy,
      retryLimit: input.retryLimit,
      retryMode: input.retryMode,
      priority: input.snapshot.batch.priority,
      queueTimeoutMs: input.snapshot.batch.queueTimeoutMs,
      claimTimeoutMs: input.snapshot.batch.claimTimeoutMs,
      executionTimeoutMs: input.snapshot.batch.executionTimeoutMs,
      uploadTimeoutMs: input.snapshot.batch.uploadTimeoutMs,
      // 产品级执行环境和密文已经退役；派生批次只继承当前仍受支持的任务快照。
      environmentVariables: [],
      secretBindings: [],
      runnerIds: [...input.snapshot.batch.selectedRunnerIds],
      policy: freshBatchPolicy(input.policy),
      roundRecoveries: input.roundRecoveries.map((recovery) => ({ ...recovery })),
      ...adapterRuntime,
      runs,
      dispatchJob: {
        schemaVersion: 1,
        messageId: this.ids.next(),
        runId: batchId,
        attempt: 1,
        createdAt,
        priority: input.snapshot.batch.priority,
        deduplicationKey: `dispatch-batch:${batchId}:1`,
        kind: "dispatch-run",
        payload: { batchId },
      },
      createdAt,
    });
    return this.schedule(batchId);
  }

  private async legacyRerunAdapterNames(batch: Pick<RunBatch, "projectId" | "policy">) {
    if (!this.executionInputs?.projects || !this.projectStructures)
      throw new DomainError("ADAPTER_RUNTIME_UNAVAILABLE", "无法读取项目版本的 CoTest 执行配置。");
    const [projects, structure] = await Promise.all([
      this.executionInputs.projects.listProjects([batch.projectId]),
      this.projectStructures.list(batch.projectId),
    ]);
    const project = projects[0];
    const version = structure.versions.find((item) => item.id === batch.policy?.projectVersionId);
    if (!project || !version)
      throw new DomainError("CASE_VERSION_UNAVAILABLE", "原执行所属项目或版本已不可用。");
    return executionAdapterNameDefaults(
      project.name,
      version.name,
      version.stages.find((stage) => stage.status === "active")?.name,
    );
  }

  async schedule(batchId: string): Promise<RunBatch> {
    return (await this.scheduleWithCount(batchId)).batch;
  }

  private async scheduleWithCount(
    batchId: string,
    liveCapacities: readonly RunnerLiveCapacity[] = [],
  ): Promise<{ batch: RunBatch; reserved: number }> {
    const existing = this.schedulingInFlight.get(batchId);
    if (existing) {
      mergeLiveCapacities(existing.pendingLiveCapacities, liveCapacities);
      return existing.operation.requestAnotherPass();
    }
    const pendingLiveCapacities = new Map<string, number>();
    mergeLiveCapacities(pendingLiveCapacities, liveCapacities);
    const scheduling = new CoalescedOperation(() =>
      this.scheduleBatch(batchId, takeLiveCapacities(pendingLiveCapacities)),
    );
    const entry = { operation: scheduling, pendingLiveCapacities };
    this.schedulingInFlight.set(batchId, entry);
    try {
      return await scheduling.result;
    } finally {
      if (this.schedulingInFlight.get(batchId) === entry) {
        this.schedulingInFlight.delete(batchId);
      }
    }
  }

  private async scheduleBatch(
    batchId: string,
    liveCapacities: readonly RunnerLiveCapacity[],
  ): Promise<{ batch: RunBatch; reserved: number }> {
    const now = this.clock.now();
    let reserved = 0;
    // 完成上报后的补位调度绝大多数时候无 run 可分配；单个索引探针短路，
    // 避免每次完成都支付整页快照（含候选执行机与项目计数）的成本。
    await this.batches.prepareSchedulingRound(batchId, now.toISOString());
    if (!(await this.batches.hasSchedulableRuns(batchId))) {
      const batch = await this.batches.getSummary(batchId);
      if (!batch) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
      return { batch, reserved: 0 };
    }
    const configuration = this.currentSchedulingConfiguration();
    const snapshot = await this.batches.getSchedulingSnapshot(
      batchId,
      offlineBefore(now),
      Math.min(MAXIMUM_SCHEDULING_WINDOW, configuration.projectMaximumConcurrency),
    );
    if (!snapshot) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
    // 队列/outbox 的 availableAt 是第一道门；此处是权威防线，避免恢复、Runner
    // 生命周期或直接 API 调度绕过延时。
    if (
      snapshot.batch.pauseRequestedAt ||
      Date.parse(snapshot.batch.scheduledFor) > now.getTime()
    ) {
      return { batch: snapshot.batch, reserved: 0 };
    }
    if (snapshot.queuedRuns.length > 0) {
      // 批次策略的并发上限按在途（assigned+running）run 数扣减；assignedRuns 已包含 running。
      let effectiveBatchConcurrency = snapshot.batch.policy?.concurrency;
      let roundConcurrencySource: RunBatchRoundConcurrencySource = "base";
      let activeConcurrencyRuleId: string | undefined;
      let previousConcurrency: number | undefined;
      let concurrencyTransitionEvent:
        { id: string; message: string; payload: Record<string, unknown> } | undefined;
      if (snapshot.batch.policy) {
        const retryContext = snapshot.retryContext ?? {
          executionRound: snapshot.batch.currentRound,
          previousRoundPassRate: null,
          remainingRuns: snapshot.batch.queuedRuns + snapshot.batch.assignedRuns,
        };
        const decision = retryConcurrencyDecisionForRound(
          snapshot.batch.policy.concurrency,
          snapshot.batch.policy.retryConcurrencyRules ?? [],
          retryContext,
          snapshot.retryConcurrencyState,
        );
        if (decision.transition) {
          const activated = await this.batches.activateRetryConcurrency({
            batchId,
            executionRound: retryContext.executionRound,
            expectedRuleId: snapshot.retryConcurrencyState?.ruleId ?? null,
            state: decision.transition,
            updatedAt: now.toISOString(),
          });
          // 轮次已被其他完成/恢复事务推进时丢弃旧快照，等待下一次调度读取新上下文。
          if (!activated) {
            const batch = await this.batches.getSummary(batchId);
            if (!batch) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
            return { batch, reserved: 0 };
          }
          effectiveBatchConcurrency = activated.concurrency;
          roundConcurrencySource = "rule_transition";
          activeConcurrencyRuleId = activated.ruleId;
          previousConcurrency =
            snapshot.retryConcurrencyState?.concurrency ?? snapshot.batch.policy.concurrency;
          concurrencyTransitionEvent = {
            id: this.ids.next(),
            message: `第 ${retryContext.executionRound} 轮触发动态并发规则，并发数由 ${previousConcurrency} 调整为 ${activated.concurrency}`,
            payload: {
              executionRound: retryContext.executionRound,
              ruleId: activated.ruleId,
              previousConcurrency,
              concurrency: activated.concurrency,
              previousRoundPassRate: retryContext.previousRoundPassRate,
              remainingRuns: retryContext.remainingRuns,
            },
          };
        } else {
          effectiveBatchConcurrency = decision.concurrency;
          if (decision.activeState) {
            roundConcurrencySource =
              decision.activeState.activatedRound === retryContext.executionRound
                ? "rule_transition"
                : "inherited_rule";
            activeConcurrencyRuleId = decision.activeState.ruleId;
          }
        }
        await this.batches.recordRoundConcurrency({
          batchId,
          round: retryContext.executionRound,
          concurrency: effectiveBatchConcurrency,
          source: roundConcurrencySource,
          ...(activeConcurrencyRuleId ? { ruleId: activeConcurrencyRuleId } : {}),
          ...(previousConcurrency === undefined ? {} : { previousConcurrency }),
          ...(concurrencyTransitionEvent ? { transitionEvent: concurrencyTransitionEvent } : {}),
          recordedAt: now.toISOString(),
        });
      }
      effectiveBatchConcurrency = roundWindowConcurrency(
        effectiveBatchConcurrency,
        snapshot.overlappingRoundConcurrency,
      );
      const suiteMaximumAssignments =
        effectiveBatchConcurrency === undefined
          ? undefined
          : Math.max(0, effectiveBatchConcurrency - snapshot.batch.assignedRuns);
      const projectMaximumAssignments = Math.max(
        0,
        configuration.projectMaximumConcurrency - snapshot.projectActiveRuns,
      );
      const maxAssignments =
        suiteMaximumAssignments === undefined
          ? projectMaximumAssignments
          : Math.min(suiteMaximumAssignments, projectMaximumAssignments);
      const liveAvailableSlotsByRunner = new Map(
        liveCapacities.map((capacity) => [capacity.runnerId, capacity.availableSlots]),
      );
      const candidates = snapshot.candidates.map((candidate) => {
        const liveAvailableSlots = liveAvailableSlotsByRunner.get(candidate.runner.id);
        return liveAvailableSlots === undefined ? candidate : { ...candidate, liveAvailableSlots };
      });
      const plan = scheduleExecutionRuns({
        runs: snapshot.queuedRuns,
        candidates: candidates.filter(
          ({ runner }) =>
            snapshot.batch.policy?.executor !== "testng-container" ||
            runner.capabilities.includes("executor:testng-container-v1"),
        ),
        thresholds: configuration.thresholds,
        metricsFreshAfter: metricsFreshAfter(now, configuration.metricsMaximumAgeSeconds),
        excludedRunnerIdsByRun: new Map(
          Object.entries(snapshot.runnerFailureIdsByRun ?? {}).map(([runId, runnerIds]) => [
            runId,
            new Set(runnerIds),
          ]),
        ),
        runnerHistoryByRun: new Map(
          Object.entries(snapshot.runnerHistoryByRun ?? {}).map(([runId, runnerIds]) => [
            runId,
            runnerIds,
          ]),
        ),
        maxAssignments,
      });
      if (plan.decisions.length > 0) {
        const decisions = plan.decisions.map((decision) => ({
          ...decision,
          attemptId: this.ids.next(),
          assignmentId: this.ids.next(),
        }));
        // Keep each atomic reservation short. Every chunk rechecks persisted
        // Runner, batch and project budgets; the complete plan still fills all slots.
        for (let offset = 0; offset < decisions.length; offset += ASSIGNMENTS_PER_RESERVATION) {
          if (offset > 0) await yieldToExecutionControl();
          // Earlier reservations and lock retries can outlive a heartbeat window.
          // Each transaction must check freshness and establish deadlines at its own start.
          const reservationTime = this.clock.now();
          const chunk = decisions.slice(offset, offset + ASSIGNMENTS_PER_RESERVATION);
          const reservation = await this.batches.reserveAssignments({
            batchId,
            expectedCurrentRound: snapshot.batch.currentRound,
            eventId: this.ids.next(),
            projectMaximumConcurrency: configuration.projectMaximumConcurrency,
            decisions: chunk,
            thresholds: configuration.thresholds,
            offlineBefore: offlineBefore(reservationTime),
            metricsFreshAfter: metricsFreshAfter(
              reservationTime,
              configuration.metricsMaximumAgeSeconds,
            ),
            scheduledAt: reservationTime.toISOString(),
            ...(configuration.logSilenceTimeoutMs
              ? { logSilenceTimeoutMs: configuration.logSilenceTimeoutMs }
              : {}),
            ...(liveCapacities.length > 0 ? { runnerLiveCapacities: liveCapacities } : {}),
          });
          reserved += reservation.reserved;
          // 被并发调度轮抢占的决策没有创建 run_attempts，
          // 调度事件只能引用真正被接受的 attempt，否则触发外键冲突。
          const acceptedAttemptIds = new Set(reservation.acceptedAttemptIds);
          const acceptedDecisions = chunk.filter((decision) =>
            acceptedAttemptIds.has(decision.attemptId),
          );
          await this.appendSchedulingRoundEvents(
            batchId,
            snapshot,
            plan,
            acceptedDecisions,
            { assignedCount: reservation.reserved, totalAssignedCount: reserved },
            reservationTime,
          );
        }
      }
    }
    await this.batches.prepareSchedulingRound(batchId, this.clock.now().toISOString());
    const batch = await this.batches.getSummary(batchId);
    if (!batch) throw new DomainError("RUN_BATCH_NOT_FOUND", "指定的执行批次不存在。");
    return { batch, reserved };
  }

  async listSchedulingEvents(
    batchId: string,
    input: {
      runnerId?: string;
      query?: string;
      afterId?: string;
      beforeId?: string;
      latest?: boolean;
      limit: number;
    },
  ) {
    await this.getMetadata(batchId);
    return this.batches.listSchedulingEvents({ batchId, ...input });
  }

  // 记录一轮调度产生的事件。事件写入不捕获异常：应用层没有日志端口，
  // 失败由调用方（HTTP 入口/工作器）按错误处理，避免静默丢失审计数据。
  private async appendSchedulingRoundEvents(
    batchId: string,
    snapshot: SchedulingSnapshot,
    plan: SchedulingPlan,
    decisions: Array<SchedulingDecision & { attemptId: string; assignmentId: string }>,
    progress: { assignedCount: number; totalAssignedCount: number },
    now: Date,
  ): Promise<void> {
    const recordedAt = now.toISOString();
    const displayNameByRunId = new Map(snapshot.queuedRuns.map((run) => [run.id, run.displayName]));
    const events: Array<{
      id: string;
      batchId: string;
      runnerId?: string;
      executionRunId?: string;
      attemptId?: string;
      eventType: SchedulingEventType;
      message: string;
      payload?: Record<string, unknown>;
      recordedAt: string;
    }> = [];
    for (const decision of decisions) {
      const displayName =
        displayNameByRunId.get(decision.executionRunId) ?? decision.executionRunId;
      events.push({
        id: this.ids.next(),
        batchId,
        runnerId: decision.runnerId,
        executionRunId: decision.executionRunId,
        attemptId: decision.attemptId,
        eventType: "run_assigned",
        message: `调度器将用例「${displayName}」分配给执行机 ${decision.runnerId}（得分 ${decision.score.toFixed(2)}）`,
        recordedAt,
      });
    }
    const queueRemaining = Math.max(0, snapshot.queuedRuns.length - progress.totalAssignedCount);
    events.push({
      id: this.ids.next(),
      batchId,
      eventType: "batch_scheduled",
      message: `本轮调度分配 ${progress.assignedCount} 个用例，队列剩余 ${queueRemaining} 个`,
      payload: {
        assignedCount: progress.assignedCount,
        queueRemaining,
        decisions: progress.assignedCount,
      },
      recordedAt,
    });
    // runner_metrics 按 runner 节流：同一执行机 30 秒内只记录一条资源快照。
    const seenRunners = new Set<string>();
    for (const decision of decisions) {
      if (seenRunners.has(decision.runnerId)) continue;
      seenRunners.add(decision.runnerId);
      const lastAt = this.lastRunnerMetricsAt.get(decision.runnerId);
      if (lastAt !== undefined && now.getTime() - lastAt.getTime() < RUNNER_METRICS_THROTTLE_MS) {
        continue;
      }
      const evaluation = plan.evaluations.find(
        (candidate) => candidate.runnerId === decision.runnerId,
      );
      const availableSlots = evaluation?.availableSlots ?? 0;
      events.push({
        id: this.ids.next(),
        batchId,
        runnerId: decision.runnerId,
        eventType: "runner_metrics",
        message: `执行机 ${decision.runnerId} 资源快照：可用槽位 ${availableSlots}`,
        payload: {
          availableSlots,
          ...(evaluation?.score !== undefined ? { score: evaluation.score } : {}),
          blockReasons: evaluation?.blockReasons ?? [],
        },
        recordedAt,
      });
      this.lastRunnerMetricsAt.set(decision.runnerId, now);
    }
    await this.batches.appendSchedulingEvents(events);
  }

  async scheduleQueuedBatches(limit = 50): Promise<number> {
    const batchIds = await this.batches.listSchedulableBatchIds(
      limit,
      this.clock.now().toISOString(),
      this.currentSchedulingConfiguration().priorityAgingIntervalMinutes,
    );
    return this.scheduleBatchIds(batchIds);
  }

  async scheduleForRunner(
    runnerId: string,
    limit = 8,
    liveAvailableSlots?: number,
  ): Promise<number> {
    const batchIds = await this.batches.listSchedulableBatchIdsForRunner(
      runnerId,
      limit,
      this.clock.now().toISOString(),
      this.currentSchedulingConfiguration().priorityAgingIntervalMinutes,
    );
    return this.scheduleBatchIds(
      batchIds,
      liveAvailableSlots === undefined ? [] : [{ runnerId, availableSlots: liveAvailableSlots }],
    );
  }

  private async scheduleBatchIds(
    batchIds: string[],
    liveCapacities: readonly RunnerLiveCapacity[] = [],
  ): Promise<number> {
    let scheduled = 0;
    for (const batchId of batchIds) {
      scheduled += (await this.scheduleWithCount(batchId, liveCapacities)).reserved;
    }
    return scheduled;
  }

  private async preflightValidated(
    suite: CaseSuiteDetails | null,
    environmentAddresses: string[] | undefined,
  ): Promise<RunBatchPreflightResult> {
    const blockers: RunBatchPreflightBlocker[] = [];
    if (!suite) {
      blockers.push(
        blocker("CASE_SUITE_NOT_FOUND", "parameter", "指定的用例任务不存在。", {
          path: ["suiteId"],
        }),
      );
    } else if (suite.status === "archived") {
      blockers.push(
        blocker("CASE_SUITE_ARCHIVED", "parameter", "已归档的用例任务不能创建新批次。", {
          path: ["suiteId"],
        }),
      );
    } else if (!suite.enabled) {
      blockers.push(
        blocker("CASE_SUITE_DISABLED", "parameter", "已停用的用例任务不能创建新批次。", {
          path: ["suiteId"],
        }),
      );
    } else {
      for (const item of suite.items) {
        if (!item.caseDefinition.className.trim()) {
          blockers.push(
            blocker(
              "CASE_EXECUTION_CLASS_REQUIRED",
              "input",
              `普通用例 ${item.caseDefinition.displayName} 缺少测试类，请重新导入或从任务移除。`,
              { caseDefinitionId: item.caseDefinition.id },
            ),
          );
        }
      }
      const enabledCases = suite.items.filter((item) => item.caseDefinition.enabled);
      const ddtCases = suite.ddtItems ?? [];
      const enabledDdtCases = ddtCases.filter(
        (item) => item.ddtCase.executionClass?.enabled && !item.ddtCase.executionClass.archived,
      );
      await this.inspectSuiteVersion(suite, enabledCases, ddtCases, blockers);
      for (const item of ddtCases) {
        if (!item.ddtCase.executionClass?.className.trim()) {
          blockers.push(
            blocker(
              "DDT_EXECUTION_CLASS_REQUIRED",
              "input",
              `DDT 用例 ${item.ddtCase.caseId} 所属 SR ${item.ddtCase.srNum} 尚未关联测试类，请在 SR 测试类关联页面配置。`,
              { caseDefinitionId: item.ddtCase.id },
            ),
          );
        } else if (!item.ddtCase.executionClass.enabled || item.ddtCase.executionClass.archived) {
          blockers.push(
            blocker(
              "DDT_EXECUTION_CLASS_UNAVAILABLE",
              "input",
              `DDT 用例 ${item.ddtCase.caseId} 的执行类已停用或归档。`,
              { caseDefinitionId: item.ddtCase.executionClass.caseDefinitionId },
            ),
          );
        }
      }

      if (enabledCases.length + enabledDdtCases.length === 0) {
        blockers.push(
          blocker("RUN_BATCH_EMPTY", "parameter", "用例任务中没有可执行的启用用例。", {
            path: ["suiteId"],
          }),
        );
      } else {
        await this.inspectExecutionInputs(
          [
            ...enabledCases,
            ...enabledDdtCases.map((item) => ({
              caseDefinition: {
                id: item.ddtCase.executionClass!.caseDefinitionId,
                sourceId: item.ddtCase.executionClass!.sourceId,
              },
            })),
          ],
          blockers,
        );
      }
      if (usesTaskAdapter(suite.policy.adapter)) {
        for (const [field, label] of [
          ["suiteName", "Suite Name"],
          ["testName", "Test Name"],
        ] as const) {
          if (!suite.policy.adapter[field].trim())
            blockers.push(
              blocker("ADAPTER_NAME_REQUIRED", "parameter", `请在任务配置中填写 ${label}。`, {
                path: ["policy", "adapter", field],
              }),
            );
        }
        if (!(environmentAddresses ?? suite.policy.adapter.environmentAddresses).length)
          blockers.push(
            blocker("ADAPTER_ENVIRONMENT_REQUIRED", "parameter", "请配置本次执行的环境 IP。", {
              path: ["environmentAddresses"],
            }),
          );
        await this.inspectAdapterRuntime(suite.projectId, blockers, suite.policy.projectVersionId);
      }
    }
    const runnerIds = await this.resolveRunnerSelectionForPreflight(suite?.policy, blockers);
    await this.inspectRunners(
      runnerIds,
      blockers,
      suite?.policy.runnerLabels ?? [],
      suite?.policy.executor ?? "testng",
      [
        ...(suite && usesTaskAdapter(suite.policy.adapter) ? [COTEST_ADAPTER_CAPABILITY] : []),
        ...(suite?.ddtItems?.length ? [DDT_CASE_ID_CAPABILITY, DDT_INSIGHT_URL_CAPABILITY] : []),
      ],
    );
    return { ready: blockers.length === 0, blockers };
  }

  private async inspectSuiteVersion(
    suite: CaseSuiteDetails,
    enabledCases: CaseSuiteDetails["items"],
    ddtCases: CaseSuiteDetails["ddtItems"],
    blockers: RunBatchPreflightBlocker[],
  ): Promise<void> {
    const projectVersionId = suite.policy.projectVersionId;
    if (!projectVersionId) {
      blockers.push(
        blocker(
          "CASE_SUITE_VERSION_REQUIRED",
          "parameter",
          "历史任务尚未关联项目版本，请先在任务设置中选择版本。",
          { path: ["suiteId"] },
        ),
      );
      return;
    }
    if (enabledCases.some((item) => item.caseDefinition.projectVersionId !== projectVersionId)) {
      blockers.push(
        blocker(
          "CASE_SUITE_VERSION_MISMATCH",
          "input",
          "任务中包含其他项目版本的用例，请重新整理任务成员。",
          { path: ["suiteId"] },
        ),
      );
    }
    if (ddtCases.some((item) => item.ddtCase.projectVersionId !== projectVersionId)) {
      blockers.push(
        blocker(
          "DDT_CASE_SUITE_VERSION_MISMATCH",
          "input",
          "任务中包含其他项目版本的 DDT 用例，请重新整理任务成员。",
          { path: ["suiteId"] },
        ),
      );
    }
    if (!this.projectStructures) return;
    const structure = await this.projectStructures.list(suite.projectId);
    const version = structure.versions.find((entry) => entry.id === projectVersionId);
    if (!version || version.status !== "active") {
      blockers.push(
        blocker(
          "CASE_SUITE_VERSION_UNAVAILABLE",
          "input",
          "任务关联的项目版本不存在或已归档，不能执行。",
          { path: ["suiteId"] },
        ),
      );
    }
  }

  private async inspectAdapterRuntime(
    projectId: string,
    blockers: RunBatchPreflightBlocker[],
    projectVersionId?: string,
  ): Promise<void> {
    if (!this.projectStructures) {
      blockers.push(
        blocker(
          "ADAPTER_RUNTIME_PREFLIGHT_UNAVAILABLE",
          "input",
          "当前运行时未配置 Adapter 依赖资源预检端口。",
        ),
      );
      return;
    }
    const configuration = await this.projectStructures.getAdapterConfiguration(
      projectId,
      projectVersionId,
    );
    const bundle = configuration.jarBundleAsset;
    if (!bundle) {
      blockers.push(
        blocker(
          "ADAPTER_DEPENDENCY_ARCHIVE_MISSING",
          "input",
          "CoTest 执行所需的完整依赖 JAR 压缩包尚未配置，请到项目版本的运行依赖中配置。",
        ),
      );
      return;
    }
    if (bundle.sourceType !== "upload" || !bundle.objectKey || !this.executionInputs) return;
    try {
      if (!(await this.executionInputs.objectStore.exists(bundle.objectKey))) {
        blockers.push(
          blocker(
            "ADAPTER_DEPENDENCY_ARCHIVE_OBJECT_MISSING",
            "input",
            "项目配置的依赖 JAR 压缩包对象不存在，请重新上传。",
          ),
        );
      }
    } catch {
      blockers.push(
        blocker(
          "ADAPTER_DEPENDENCY_ARCHIVE_CHECK_FAILED",
          "input",
          "暂时无法核验依赖 JAR 压缩包，请稍后重试。",
        ),
      );
    }
  }

  private async inspectRunners(
    runnerIds: readonly string[],
    blockers: RunBatchPreflightBlocker[],
    policyLabels: readonly string[] = [],
    executor: "testng" | "testng-container" = "testng",
    requiredCapabilities: readonly string[] = [],
  ): Promise<void> {
    const offlineCutoff = offlineBefore(this.clock.now());
    const stored = await this.runners.listByIds(runnerIds, offlineCutoff);
    const runnerById = new Map(stored.map((runner) => [runner.id, runner]));
    for (const runnerId of runnerIds) {
      const runner = runnerById.get(runnerId) ?? null;
      if (!runner) {
        blockers.push(blocker("RUNNER_NOT_FOUND", "runner", "指定的执行机不存在。", { runnerId }));
        continue;
      }
      if (runner.state === "disabled") {
        blockers.push(
          blocker("RUNNER_DISABLED", "runner", "已禁用的执行机不能加入执行批次。", {
            runnerId,
          }),
        );
      }
      const compatibility = assessRunnerCompatibility(runner);
      for (const issue of compatibility.issues) {
        const mapped = compatibilityBlocker(issue, runnerId);
        if (mapped) blockers.push(mapped);
      }
      for (const label of [...REQUIRED_EXECUTION_LABELS, ...policyLabels]) {
        if (!runner.labels.includes(label)) {
          blockers.push(
            blocker("RUNNER_REQUIRED_LABEL_MISSING", "runner", `执行机缺少必需标签 ${label}。`, {
              runnerId,
            }),
          );
        }
      }
      if (
        executor === "testng-container" &&
        !runner.capabilities.includes("executor:testng-container-v1")
      ) {
        blockers.push(
          blocker(
            "RUNNER_CONTAINER_CAPABILITY_MISSING",
            "runner",
            "执行机未配置离线 container 执行器。",
            { runnerId },
          ),
        );
      }
      for (const capability of requiredCapabilities) {
        if (runner.capabilities.includes(capability)) continue;
        blockers.push(
          blocker(
            capability === DDT_CASE_ID_CAPABILITY
              ? "RUNNER_DDT_CASE_ID_CAPABILITY_MISSING"
              : "RUNNER_ADAPTER_CAPABILITY_MISSING",
            "toolchain",
            capability === DDT_CASE_ID_CAPABILITY
              ? "执行机不支持直接传递 DDT CaseID，请升级 Runner（包含受管 Adapter）后重试。"
              : capability === DDT_INSIGHT_URL_CAPABILITY
                ? "执行机不支持自动配置 DDT API 地址，请升级 Runner（包含受管 Adapter）后重试。"
                : "执行机未安装任务所需的 CoTest Adapter；请重新下发 Runner。",
            { runnerId },
          ),
        );
      }
    }
  }

  private async inspectExecutionInputs(
    items: Array<{ caseDefinition: { id: string; sourceId: string } }>,
    blockers: RunBatchPreflightBlocker[],
  ): Promise<void> {
    if (!this.executionInputs) {
      blockers.push(
        blocker(
          "EXECUTION_INPUT_PREFLIGHT_UNAVAILABLE",
          "input",
          "当前运行时未配置权威 JAR 预检端口。",
        ),
      );
      return;
    }
    const casesBySource = new Map<string, string[]>();
    for (const item of items) {
      const caseIds = casesBySource.get(item.caseDefinition.sourceId) ?? [];
      caseIds.push(item.caseDefinition.id);
      casesBySource.set(item.caseDefinition.sourceId, caseIds);
    }
    for (const [sourceId, caseDefinitionIds] of casesBySource) {
      const resolved = await this.executionInputs.catalog.getSource(sourceId);
      const caseDefinitionId = caseDefinitionIds[0];
      if (!resolved) {
        blockers.push(
          blocker("CASE_SOURCE_NOT_FOUND", "input", "用例引用的 JAR 来源不存在。", {
            sourceId,
            ...(caseDefinitionId ? { caseDefinitionId } : {}),
          }),
        );
        continue;
      }
      const source = resolved.source;
      if (resolved.inspection.executable === false) {
        blockers.push(
          blocker(
            "CASE_SOURCE_NOT_EXECUTABLE",
            "input",
            "用例来自 sources JAR，仅支持查看源码，不能作为 Agent 的执行输入。",
            {
              sourceId,
              ...(caseDefinitionId ? { caseDefinitionId } : {}),
            },
          ),
        );
      }
      if (source.status !== "ready") {
        blockers.push(
          blocker("CASE_SOURCE_NOT_READY", "input", "用例来源 JAR 尚未准备完成。", {
            sourceId,
            ...(caseDefinitionId ? { caseDefinitionId } : {}),
          }),
        );
      }
      if (!/^[a-f0-9]{64}$/.test(source.sha256) || source.sizeBytes <= 0) {
        blockers.push(
          blocker("CASE_SOURCE_METADATA_INVALID", "input", "用例来源 JAR 元数据无效。", {
            sourceId,
            ...(caseDefinitionId ? { caseDefinitionId } : {}),
          }),
        );
      }
      if (source.sizeBytes > DEFAULT_EXECUTION_RESOURCE_LIMITS.diskBytes) {
        blockers.push(
          blocker(
            "EXECUTION_INPUT_DISK_LIMIT_EXCEEDED",
            "resource",
            "用例来源 JAR 大小超过 attempt 磁盘限制。",
            {
              sourceId,
              ...(caseDefinitionId ? { caseDefinitionId } : {}),
            },
          ),
        );
      }
      try {
        if (!(await this.executionInputs.objectStore.exists(source.objectKey))) {
          blockers.push(
            blocker("CASE_SOURCE_OBJECT_MISSING", "input", "用例来源 JAR 对象不存在。", {
              sourceId,
              ...(caseDefinitionId ? { caseDefinitionId } : {}),
            }),
          );
        }
      } catch {
        blockers.push(
          blocker("CASE_SOURCE_OBJECT_UNAVAILABLE", "input", "无法确认用例来源 JAR 对象。", {
            sourceId,
            ...(caseDefinitionId ? { caseDefinitionId } : {}),
          }),
        );
      }
    }
  }

  policy(): SchedulingThresholds & { metricsMaximumAgeSeconds: number } {
    const configuration = this.currentSchedulingConfiguration();
    return {
      ...configuration.thresholds,
      metricsMaximumAgeSeconds: configuration.metricsMaximumAgeSeconds,
    };
  }

  private async ensureRunnersExist(
    runnerIds: string[],
    additionalCapabilities: readonly string[],
  ): Promise<void> {
    const offlineCutoff = offlineBefore(this.clock.now());
    // 单次批量读取替代逐台查询：创建/预检路径不再随执行机数量放大数据库往返。
    const stored = await this.runners.listByIds(runnerIds, offlineCutoff);
    const runnerById = new Map(stored.map((runner) => [runner.id, runner]));
    const resolved = runnerIds.map((runnerId) => runnerById.get(runnerId));
    if (resolved.some((runner) => !runner)) {
      throw new DomainError("RUNNER_NOT_FOUND", "所选执行机中包含不存在的节点。");
    }
    if (resolved.some((runner) => runner?.state === "disabled")) {
      throw new DomainError("RUNNER_DISABLED", "已禁用的执行机不能加入执行批次。");
    }
    if (resolved.some((runner) => runner && !assessRunnerCompatibility(runner).compatible)) {
      throw new DomainError(
        "RUNNER_INCOMPATIBLE",
        "所选执行机中包含协议、平台或执行能力不兼容的节点。",
      );
    }
    if (
      additionalCapabilities.includes(DDT_INSIGHT_URL_CAPABILITY) &&
      resolved.some((runner) => runner && !runner.capabilities.includes(DDT_INSIGHT_URL_CAPABILITY))
    ) {
      throw new DomainError(
        "RUNNER_INCOMPATIBLE",
        "执行机不支持自动配置 DDT API 地址，请升级 Runner（包含受管 Adapter）后重试。",
      );
    }
    if (
      resolved.some((runner) =>
        additionalCapabilities.some(
          (capability) => runner && !runner.capabilities.includes(capability),
        ),
      )
    ) {
      throw new DomainError("RUNNER_INCOMPATIBLE", "所选执行机缺少本次执行要求的能力。");
    }
  }

  private async resolveRunnerSelection(input: {
    runnerIds: readonly string[];
    runnerGroupId?: string | undefined;
  }): Promise<string[]> {
    const hasDirectSelection = input.runnerIds.length > 0;
    const hasGroupSelection = Boolean(input.runnerGroupId);
    if (hasDirectSelection === hasGroupSelection) {
      throw new DomainError(
        hasDirectSelection ? "RUNNER_SELECTION_CONFLICT" : "RUNNER_SELECTION_REQUIRED",
        hasDirectSelection
          ? "用例任务只能选择执行机或执行机组中的一种。"
          : "用例任务尚未配置执行机或执行机组。",
      );
    }
    if (!input.runnerGroupId) return [...input.runnerIds].sort();
    if (!this.runnerGroups) {
      throw new DomainError("RUNNER_GROUP_UNAVAILABLE", "当前运行时未配置执行机组仓储。");
    }
    const group = await this.runnerGroups.get(input.runnerGroupId);
    if (!group) throw new DomainError("RUNNER_GROUP_NOT_FOUND", "指定的执行机组不存在。");
    if (group.runnerIds.length === 0) {
      throw new DomainError("RUNNER_GROUP_EMPTY", "指定的执行机组没有可用成员。");
    }
    return [...group.runnerIds].sort();
  }

  private async resolveRunnerSelectionForPreflight(
    input: { runnerIds: readonly string[]; runnerGroupId?: string | undefined } | undefined,
    blockers: RunBatchPreflightBlocker[],
  ): Promise<string[]> {
    if (!input) return [];
    try {
      return await this.resolveRunnerSelection(input);
    } catch (error) {
      const code = error instanceof DomainError ? error.code : "RUNNER_GROUP_UNAVAILABLE";
      const message = error instanceof Error ? error.message : "无法读取执行机组。";
      blockers.push(blocker(code, "runner", message, { path: ["runnerGroupId"] }));
      return [];
    }
  }
}

function ddtExecutionRun(
  id: string,
  ddtCase: CaseSuiteDetails["ddtItems"][number]["ddtCase"],
): import("./ports").CreateRunBatchRecord["runs"][number] {
  const executionClass = ddtCase.executionClass;
  if (!executionClass) {
    throw new DomainError(
      "DDT_EXECUTION_CLASS_REQUIRED",
      `DDT 用例 ${ddtCase.caseId} 所属 SR ${ddtCase.srNum} 尚未关联测试类，请在 SR 测试类关联页面配置。`,
    );
  }
  return {
    id,
    caseDefinitionId: ddtCase.id,
    executionCaseDefinitionId: executionClass.caseDefinitionId,
    caseVersion: executionClass.currentVersion,
    displayName: ddtCase.caseId,
    className: executionClass.className,
    caseType: "ddt",
    ddtSrNum: ddtCase.srNum,
    ddtCaseKind: ddtCase.kind,
    parameters: {},
  };
}

function delayedStart(createdAt: string, delaySeconds: number): string {
  return new Date(Date.parse(createdAt) + delaySeconds * 1_000).toISOString();
}

function isTerminalBatch(status: RunBatch["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

function usesTaskAdapter(
  adapter:
    | {
        enabled: boolean;
        suiteName: string;
        testName: string;
        environmentAddresses: readonly string[];
      }
    | undefined,
): boolean {
  return adapter?.enabled === true;
}

function blocker(
  code: string,
  category: RunBatchPreflightBlocker["category"],
  message: string,
  details: Omit<RunBatchPreflightBlocker, "code" | "category" | "message"> = {},
): RunBatchPreflightBlocker {
  return { code, category, message, ...details };
}

function validationBlocker(
  path: Array<string | number>,
  message: string,
): RunBatchPreflightBlocker {
  const root = path[0];
  if (root === "runnerIds") {
    return blocker("RUNNER_SELECTION_INVALID", "runner", message, { path });
  }
  if (typeof root === "string" && root.endsWith("TimeoutMs")) {
    return blocker("EXECUTION_RESOURCE_PARAMETER_INVALID", "resource", message, { path });
  }
  return blocker("EXECUTION_PARAMETER_INVALID", "parameter", message, { path });
}

function compatibilityBlocker(
  issue: RunnerCompatibilityIssue,
  runnerId: string,
): RunBatchPreflightBlocker | undefined {
  const messages: Partial<Record<RunnerCompatibilityIssue, string>> = {
    protocol_unsupported: "Runner Protocol 版本不受支持。",
    platform_unsupported: "Runner 操作系统或架构不受支持。",
    testng_executor_missing: "Runner 缺少 TestNG 执行 capability。",
    // resource_isolation_missing 刻意不映射为 blocker：cgroup v2 缺失时 Agent 回退到
    // rlimit + 进程组清理的降级隔离（见 docs/architecture/runner-agent.md），执行不阻断。
    java_version_unknown: "Runner 未上报 Java 工具链版本。",
    java_version_unsupported: "Runner Java 版本低于执行基线。",
    testng_version_unknown: "Runner 未上报 TestNG 工具链版本。",
    testng_version_unsupported: "Runner TestNG 版本与执行基线不一致。",
  };
  const message = messages[issue];
  if (!message) return undefined;
  const category =
    issue.startsWith("java_") || issue.startsWith("testng_version_") ? "toolchain" : "runner";
  return blocker(`RUNNER_${issue.toUpperCase()}`, category, message, { runnerId });
}

function metricsFreshAfter(now: Date, maximumAgeSeconds: number): string {
  return new Date(now.getTime() - maximumAgeSeconds * 1_000).toISOString();
}

function freshBatchPolicy(
  source: NonNullable<RunBatch["policy"]>,
): NonNullable<RunBatch["policy"]> {
  const policy = { ...source };
  delete policy.retryCompletion;
  return policy;
}
