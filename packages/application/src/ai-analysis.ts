import {
  updateAiModelConfigurationSchema,
  createAiAnalysisSchema,
  AI_SEMANTIC_CLASSIFICATION_STRATEGY,
  aiAnalysisRuntimeSnapshotSchema,
  type AiAnalysisJob,
  type AiModelConfigurationView,
} from "@autoforge/contracts";
import {
  DomainError,
  hasPermission,
  projectIdsForPermission,
  type AuthenticatedIdentity,
  type Permission,
} from "@autoforge/domain";
import {
  isAiModelRequestError,
  type AiAnalysisRepository,
  type AiModelGatewayPort,
} from "./ai-analysis-ports";
import type {
  CachePort,
  Clock,
  IdGenerator,
  IdentityAccessRepository,
  RunBatchRepository,
  SecretCipherPort,
} from "./ports";

export const AI_KEY_PURPOSE = "ai-model-api-key-v1";
export const AI_READ_PERMISSIONS = [
  "run.read",
  "case.read",
  "log.read",
  "analysis.ai.read",
] as const;
const AI_WRITE_PERMISSIONS = ["run.read", "case.read", "log.read", "analysis.ai.create"] as const;
function hasAiPermissions(
  identity: AuthenticatedIdentity,
  projectId: string,
  permissions: readonly Permission[],
) {
  return permissions.every((permission) => hasPermission(identity, permission, projectId));
}
export function assertAiPermission(
  identity: AuthenticatedIdentity,
  projectId: string,
  write = false,
) {
  if (!hasAiPermissions(identity, projectId, write ? AI_WRITE_PERMISSIONS : AI_READ_PERMISSIONS))
    throw new DomainError("AUTH_FORBIDDEN", "没有读取本项目执行证据或进行 AI 初析的权限。");
}
export class AiAnalysisService {
  constructor(
    readonly repository: AiAnalysisRepository,
    private readonly batches: RunBatchRepository,
    private readonly cipher: SecretCipherPort,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly cache?: CachePort,
    private readonly report: (error: unknown) => void = () => {},
  ) {}
  async runtime(identity: AuthenticatedIdentity, refresh = false) {
    const runtime = await this.authorizedRuntimeSnapshot(identity, refresh);
    return {
      ...runtime,
      jobs: runtime.jobs.map(({ projectId, ...job }) => ({
        ...job,
        canCancel: hasAiPermissions(identity, projectId, AI_WRITE_PERMISSIONS),
      })),
    };
  }

  async authorizedRuntimeSnapshot(identity: AuthenticatedIdentity, refresh = false) {
    const projectPermissions = AI_READ_PERMISSIONS.filter(
      (permission) => !identity.systemPermissions.includes(permission),
    );
    const projectIds = projectPermissions.length
      ? Object.entries(identity.projectPermissions)
          .filter(([, granted]) =>
            projectPermissions.every((permission) => granted.includes(permission)),
          )
          .map(([id]) => id)
          .sort()
      : undefined;
    return this.readRuntimeSnapshot(projectIds, refresh);
  }

  private async readRuntimeSnapshot(projectIds: string[] | undefined, refresh: boolean) {
    const key = JSON.stringify(projectIds ?? null);
    const namespace = "ai-analysis-runtime";
    if (this.cache && !refresh) {
      try {
        const cached = await this.cache.get(namespace, "platform", 2, key);
        if (cached) return aiAnalysisRuntimeSnapshotSchema.parse(JSON.parse(cached));
      } catch (cause) {
        this.report(cause);
      }
    }
    const runtime = await this.repository.runtime({
      now: this.clock.now().toISOString(),
      ...(projectIds ? { projectIds } : {}),
    });
    if (this.cache) {
      try {
        await this.cache.set({
          namespace,
          tenantId: "platform",
          schemaVersion: 2,
          key,
          value: JSON.stringify(runtime),
          ttlMs: 3000,
        });
      } catch (cause) {
        this.report(cause);
      }
    }
    return runtime;
  }
  async configuration(): Promise<AiModelConfigurationView> {
    const record = await this.repository.configuration();
    return {
      revision: record.revision,
      configuration: record.configuration,
      apiKeyConfigured: !!record.encryptedKey,
    };
  }
  async configure(input: unknown) {
    const parsed = updateAiModelConfigurationSchema.parse(input);
    const current = await this.repository.configuration();
    const encryptedKey =
      parsed.apiKey === undefined
        ? current.encryptedKey
        : parsed.apiKey
          ? this.cipher.encrypt(parsed.apiKey, AI_KEY_PURPOSE)
          : null;
    if (
      !(await this.repository.saveConfiguration(
        { revision: parsed.revision + 1, configuration: parsed.configuration, encryptedKey },
        parsed.revision,
      ))
    )
      throw new DomainError("REVISION_CONFLICT", "模型配置已变更，请刷新后重试。");
    return this.configuration();
  }
  async check(input: unknown, gateway: AiModelGatewayPort, signal: AbortSignal) {
    const parsed = updateAiModelConfigurationSchema.parse(input);
    const current = await this.repository.configuration();
    const apiKey =
      parsed.apiKey ??
      (current.encryptedKey ? this.cipher.decrypt(current.encryptedKey, AI_KEY_PURPOSE) : "");
    const started = this.clock.now().getTime();
    const explicitReasoning = parsed.configuration.reasoningEffort !== "default";
    const reply = await gateway
      .complete({
        // Thinking and visible output share a budget; a 512-token probe can exhaust it before a tool call.
        configuration: explicitReasoning
          ? parsed.configuration
          : { ...parsed.configuration, outputTokens: 512 },
        apiKey,
        messages: [
          {
            role: "system",
            content:
              "这是连接与工具兼容检查，没有真实用例数据。请调用 connection_check，参数为 {}。",
          },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "connection_check",
              description: "检查工具调用能力。",
              strict: true,
              parameters: {
                type: "object",
                properties: {},
                required: [],
                additionalProperties: false,
              },
            },
          },
        ],
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(
            explicitReasoning ? parsed.configuration.timeoutSeconds * 1000 : 10000,
          ),
        ]),
      })
      .catch((cause: unknown) => {
        if (isAiModelRequestError(cause))
          throw new DomainError("AI_MODEL_CHECK_FAILED", cause.message, { cause });
        throw cause;
      });
    if (reply.tool_calls?.[0]?.function.name !== "connection_check")
      throw new DomainError("AI_TOOLS_UNSUPPORTED", "模型未返回兼容的工具调用。");
    return {
      ok: true,
      message: "模型连接与工具调用检查通过。",
      durationMs: this.clock.now().getTime() - started,
    };
  }
  async create(identity: AuthenticatedIdentity, input: unknown): Promise<AiAnalysisJob> {
    return this.createJob(identity, input, "manual");
  }

  async createAutomatic(identity: AuthenticatedIdentity, batchId: string): Promise<AiAnalysisJob> {
    return this.createJob(identity, { batchId, requestKey: "automatic" }, "automatic");
  }

  private async createJob(
    identity: AuthenticatedIdentity,
    input: unknown,
    mode: "manual" | "automatic",
  ): Promise<AiAnalysisJob> {
    const automatic = mode === "automatic";
    const parsed = createAiAnalysisSchema.parse(input);
    const batch = await this.batches.getMetadata(
      parsed.batchId,
      projectIdsForPermission(identity, "run.read"),
    );
    if (!batch) throw new DomainError("BATCH_NOT_FOUND", "执行批次不存在。");
    assertAiPermission(identity, batch.projectId, true);
    const configuration = await this.repository.configuration();
    if (!configuration.configuration?.enabled)
      throw new DomainError("AI_DISABLED", "请先在模型配置中启用 AI 初析。");
    if (
      automatic &&
      (!batch.policy?.aiAnalysisAfterCompletion ||
        batch.policy.aiAnalysisExecutionId !== batch.id ||
        (!["succeeded", "failed", "cancelled"].includes(batch.status) &&
          (batch.policy?.unlimitedRetries || (batch.currentRound ?? 1) < batch.retryLimit + 1) &&
          batch.retryMode !== "immediate"))
    )
      throw new DomainError("AI_BATCH_ACTIVE", "尚未进入最终轮次，暂不启动自动初析。");
    if (parsed.attemptId) {
      const source = await this.repository.source(parsed.attemptId);
      if (
        !source ||
        source.batch_id !== batch.id ||
        !["failed", "timed_out"].includes(String(source.outcome))
      )
        throw new DomainError("AI_ATTEMPT_INVALID", "请选择本批次已结束的失败或超时尝试。");
    } else if (!automatic && !["succeeded", "failed", "cancelled"].includes(batch.status))
      throw new DomainError(
        "AI_BATCH_ACTIVE",
        "批次初析需要等待任务结束；已完成的失败用例可单独分析。",
      );
    const now = this.clock.now().toISOString();
    const created = await this.repository.create(
      {
        id: this.ids.next(),
        batchId: batch.id,
        projectId: batch.projectId,
        attemptId: parsed.attemptId ?? null,
        strategy: parsed.attemptId ? "single_full_v2" : AI_SEMANTIC_CLASSIFICATION_STRATEGY,
        requestedBy: identity.user.id,
        status: "queued",
        createdAt: now,
        updatedAt: now,
        total: 0,
        prepared: 0,
        completed: 0,
        failed: 0,
        reason: null,
        revision: 1,
      },
      parsed.requestKey,
      automatic ? { followFinalResults: true } : undefined,
    );
    if (
      created.attemptId !== (parsed.attemptId ?? null) ||
      created.requestedBy !== identity.user.id
    )
      throw new DomainError("IDEMPOTENCY_CONFLICT", "该请求标识已用于另一项初析请求。");
    return created;
  }
  async view(identity: AuthenticatedIdentity, input: Parameters<AiAnalysisRepository["view"]>[0]) {
    const batch = await this.batches.getMetadata(
      input.batchId,
      projectIdsForPermission(identity, "run.read"),
    );
    if (!batch) throw new DomainError("BATCH_NOT_FOUND", "执行批次不存在。");
    assertAiPermission(identity, batch.projectId);
    const key = JSON.stringify(input);
    if (this.cache) {
      try {
        const cached = await this.cache.get("ai-analysis-view", batch.projectId, 1, key);
        if (cached) return JSON.parse(cached) as Awaited<ReturnType<AiAnalysisRepository["view"]>>;
      } catch (error) {
        this.report(error);
      }
    }
    const view = await this.repository.view(input);
    if (this.cache) {
      try {
        await this.cache.set({
          namespace: "ai-analysis-view",
          tenantId: batch.projectId,
          schemaVersion: 1,
          key,
          value: JSON.stringify(view),
          ttlMs: 1000,
        });
      } catch (error) {
        this.report(error);
      }
    }
    return view;
  }
  async cancel(identity: AuthenticatedIdentity, batchId: string, jobId: string) {
    const view = await this.view(identity, { batchId, jobId, limit: 1 });
    if (!view) throw new DomainError("AI_JOB_NOT_FOUND", "初析记录不存在。");
    assertAiPermission(identity, view.job.projectId, true);
    await this.repository.cancel(jobId, this.clock.now().toISOString());
  }
}

/** Re-resolve current roles, including disabled accounts, before every disclosure and publication. */
export async function resolveAiActor(
  repository: IdentityAccessRepository,
  userId: string,
): Promise<AuthenticatedIdentity | null> {
  const user = await repository.findUser(userId);
  if (!user || user.status !== "active") return null;
  const [roles, system, project] = await Promise.all([
    repository.listRoles(),
    repository.listSystemRoleBindings([userId]),
    repository.listUserProjectRoleBindings([userId]),
  ]);
  const active = new Map(
    roles.filter((role) => role.active).map((role) => [role.id, role.permissions]),
  );
  const projectPermissions: Record<string, Permission[]> = {};
  for (const binding of project)
    projectPermissions[binding.projectId] = [
      ...new Set([
        ...(projectPermissions[binding.projectId] ?? []),
        ...(active.get(binding.roleId) ?? []),
      ]),
    ];
  return {
    user,
    sessionId: "ai-background",
    systemPermissions: [...new Set(system.flatMap((binding) => active.get(binding.roleId) ?? []))],
    projectPermissions,
  };
}
