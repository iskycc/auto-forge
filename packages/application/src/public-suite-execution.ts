import {
  publicSuiteExecutionPath,
  publicSuiteAliasPath,
  publicSuiteAliasSuffixSchema,
  type PublicSuiteAliasBinding,
  PUBLIC_SUITE_NO_ENVIRONMENT_CONFIRMATION,
  publicSuiteTerminationConfirmationSchema,
  type PublicSuiteTerminationConfirmation,
  changePublicSuiteEnvironmentSchema,
  type PublicSuiteEnvironmentState,
  type ChangePublicSuiteEnvironment,
  publicSuiteViewSchema,
  publicSuiteExecutionResultSchema,
  startPublicSuiteExecutionSchema,
  type ExecutionActor,
  type PublicSuiteBatch,
  type PublicSuiteView,
  type StartPublicSuiteExecution,
} from "@autoforge/contracts";
import { DomainError, assertCaseSuiteLockOwner, sameEnvironmentAddresses } from "@autoforge/domain";
import type {
  CaseSuiteRepository,
  Clock,
  IdentityAccessRepository,
  ProjectStructureRepository,
} from "./ports";
import type { RunBatchSchedulingService } from "./schedule-run-batches";
import type { ExecutionControlService } from "./control-executions";
import type { PublicExecutionAccessService } from "./public-execution-access";

export type PublicSuiteAlias = PublicSuiteAliasBinding & {
  projectId: string;
  publisherId: string | null;
  suiteId: string | null;
};

export interface PublicSuiteExecutionRepository {
  alias(projectId: string, suffix: string): Promise<PublicSuiteAlias | null>;
  aliasForSuite(suiteId: string, publisherId: string): Promise<PublicSuiteAliasBinding | null>;
  bindAlias(input: {
    projectId: string;
    suiteId: string;
    publisherId: string;
    suffix: string;
    expectedRevision: number;
  }): Promise<PublicSuiteAliasBinding | null>;
  revokeAlias(
    suiteId: string,
    publisherId: string,
    alias: PublicSuiteAliasBinding,
  ): Promise<boolean>;
  environment(
    suiteId: string,
    publisherId: string,
    alias?: PublicSuiteAliasBinding,
  ): Promise<PublicSuiteEnvironmentState | null>;
  changeEnvironment(
    suiteId: string,
    publisherId: string,
    input: ChangePublicSuiteEnvironment,
    actor: ExecutionActor,
    modifiedAt: string,
    alias?: PublicSuiteAliasBinding,
  ): Promise<PublicSuiteEnvironmentState>;
  publish(suiteId: string, publisherId: string, createdAt: string): Promise<void>;
  revoke(suiteId: string, publisherId: string, revokedAt: string): Promise<void>;
  publisher(
    suiteId: string,
    publisherId: string,
    alias?: PublicSuiteAliasBinding,
  ): Promise<ExecutionActor | null>;
  executions(suiteId: string): Promise<{ active: PublicSuiteBatch[]; recent: PublicSuiteBatch[] }>;
  batch(suiteId: string, batchId: string): Promise<PublicSuiteBatch | null>;
  replay(suiteId: string, publisherId: string, requestKey: string): Promise<string | null>;
}

/** A published task is an explicit execution grant; project RBAC remains at publication. */
export class PublicSuiteExecutionService {
  constructor(
    private readonly links: PublicSuiteExecutionRepository,
    private readonly suites: Pick<CaseSuiteRepository, "getSummary">,
    private readonly projects: Pick<IdentityAccessRepository, "listProjects">,
    private readonly structures: Pick<ProjectStructureRepository, "list">,
    private readonly runs: Pick<RunBatchSchedulingService, "create" | "getSummary">,
    private readonly control: Pick<
      ExecutionControlService,
      "terminateBatch" | "changeBatchScheduling"
    >,
    private readonly publicAccess: Pick<PublicExecutionAccessService, "publishBatch">,
    private readonly clock: Clock,
  ) {}

  async publish(suiteId: string, publisherId: string): Promise<string> {
    await this.requirePublishableSuite(suiteId, publisherId);
    await this.links.publish(suiteId, publisherId, this.clock.now().toISOString());
    return publicSuiteExecutionPath(suiteId, publisherId);
  }

  async aliasLink(suiteId: string, publisherId: string, projectId: string) {
    const alias = await this.links.aliasForSuite(suiteId, publisherId);
    return alias ? { ...alias, path: publicSuiteAliasPath(projectId, alias.suffix) } : null;
  }

  async publishAlias(
    suiteId: string,
    publisherId: string,
    suffix: string,
    expectedRevision?: number,
  ) {
    const normalizedSuffix = publicSuiteAliasSuffixSchema.parse(suffix);
    const suite = await this.requirePublishableSuite(suiteId, publisherId);
    const current = await this.links.alias(suite.projectId, normalizedSuffix);
    if (current && current.publisherId !== publisherId) {
      throw new DomainError("PUBLIC_SUITE_ALIAS_TAKEN", "该后缀已被此项目的其他公开链接占用。");
    }
    if (current?.suiteId === suiteId) {
      return {
        suffix: current.suffix,
        revision: current.revision,
        path: publicSuiteAliasPath(suite.projectId, current.suffix),
      };
    }
    if (await this.links.aliasForSuite(suiteId, publisherId)) {
      throw new DomainError(
        "PUBLIC_SUITE_ALIAS_TARGET_CONFLICT",
        "此任务已有自定义链接，请先解除现有绑定。",
      );
    }
    if (expectedRevision !== undefined && current?.revision !== expectedRevision) {
      throw new DomainError("PUBLIC_SUITE_ALIAS_REVISION_CONFLICT", "链接绑定已变化，请重新确认。");
    }
    if (current?.suiteId && expectedRevision === undefined) {
      const [previous, structure] = await Promise.all([
        this.suites.getSummary(current.suiteId),
        this.structures.list(suite.projectId),
      ]);
      throw new DomainError("PUBLIC_SUITE_ALIAS_MOVE_REQUIRED", "此链接已指向本项目的另一任务。", {
        details: {
          revision: current.revision,
          taskName: previous?.name ?? "原任务",
          versionName:
            structure.versions.find((version) => version.id === previous?.policy.projectVersionId)
              ?.name ?? "原版本",
        },
      });
    }
    const alias = await this.links.bindAlias({
      projectId: suite.projectId,
      suiteId,
      publisherId,
      suffix: normalizedSuffix,
      expectedRevision: current?.revision ?? 0,
    });
    if (!alias) {
      throw new DomainError("PUBLIC_SUITE_ALIAS_REVISION_CONFLICT", "链接绑定已变化，请重新确认。");
    }
    return { ...alias, path: publicSuiteAliasPath(suite.projectId, alias.suffix) };
  }

  async revokeAlias(suiteId: string, publisherId: string, alias: PublicSuiteAliasBinding) {
    assertCaseSuiteLockOwner(await this.requireSuite(suiteId), publisherId);
    if (!(await this.links.revokeAlias(suiteId, publisherId, alias))) {
      throw new DomainError(
        "PUBLIC_SUITE_ALIAS_REVISION_CONFLICT",
        "链接绑定已变化，请刷新后重试。",
      );
    }
  }

  async readAlias(projectId: string, suffix: string) {
    const link = await this.links.alias(projectId, suffix);
    if (!link?.suiteId || !link.publisherId)
      throw new DomainError("PUBLIC_SUITE_LINK_NOT_FOUND", "自定义公开执行链接暂不可用。");
    return this.read(link.suiteId, link.publisherId, {
      suffix: link.suffix,
      revision: link.revision,
    });
  }

  async revoke(suiteId: string, publisherId: string): Promise<void> {
    assertCaseSuiteLockOwner(await this.requireSuite(suiteId), publisherId);
    await this.links.revoke(suiteId, publisherId, this.clock.now().toISOString());
  }

  async linkPath(suiteId: string, publisherId: string): Promise<string | null> {
    return (await this.links.publisher(suiteId, publisherId))
      ? publicSuiteExecutionPath(suiteId, publisherId)
      : null;
  }

  async read(
    suiteId: string,
    publisherId: string,
    alias?: PublicSuiteAliasBinding,
  ): Promise<PublicSuiteView> {
    const publisher = await this.requirePublisher(suiteId, publisherId, alias);
    const suite = await this.requireSuite(suiteId);
    const [projects, structure, executions, environment] = await Promise.all([
      this.projects.listProjects([suite.projectId]),
      this.structures.list(suite.projectId),
      this.links.executions(suiteId),
      this.requireEnvironment(suiteId, publisherId, alias),
    ]);
    const unavailableReason =
      !suite.enabled || suite.status !== "active"
        ? "任务已停用或归档，暂不能执行。"
        : suite.caseCount === 0
          ? "任务没有可执行用例。"
          : null;
    return publicSuiteViewSchema.parse({
      suiteId,
      ...(alias ? { alias } : {}),
      name: suite.name,
      description: suite.description ?? "",
      projectName: projects[0]?.name ?? "所属项目",
      versionName:
        structure.versions.find((version) => version.id === suite.policy.projectVersionId)?.name ??
        "未关联版本",
      caseCount: suite.caseCount,
      concurrency: suite.policy.concurrency,
      retryLimit: suite.policy.retryLimit,
      unlimitedRetries: suite.policy.unlimitedRetries ?? false,
      adapterEnabled: true,
      environmentAddresses: suite.policy.adapter.environmentAddresses,
      publisher,
      environment,
      executable: !unavailableReason,
      unavailableReason,
      ...executions,
      generatedAt: this.clock.now().toISOString(),
    });
  }

  async changeEnvironment(
    suiteId: string,
    publisherId: string,
    input: ChangePublicSuiteEnvironment,
    actor: ExecutionActor,
    alias?: PublicSuiteAliasBinding,
  ): Promise<PublicSuiteEnvironmentState> {
    const validated = changePublicSuiteEnvironmentSchema.parse(input);
    await this.requirePublisher(suiteId, publisherId, alias);
    const suite = await this.requireSuite(suiteId);
    if (!suite.enabled || suite.status !== "active")
      throw new DomainError("CASE_SUITE_DISABLED", "任务已停用或归档，不能修改执行环境。");

    // A link grants execution configuration only; the task's lock and default policy are untouched.
    return this.links.changeEnvironment(
      suiteId,
      publisherId,
      validated,
      actor,
      this.clock.now().toISOString(),
      alias,
    );
  }

  private async requireEnvironment(
    suiteId: string,
    publisherId: string,
    alias?: PublicSuiteAliasBinding,
  ) {
    const environment = await this.links.environment(suiteId, publisherId, alias);
    if (!environment) throw publicSuiteLinkUnavailable(alias);
    return environment;
  }

  async start(
    suiteId: string,
    publisherId: string,
    input: StartPublicSuiteExecution,
    actor: ExecutionActor,
    alias?: PublicSuiteAliasBinding,
  ) {
    const validated = startPublicSuiteExecutionSchema.parse(input);
    const publisher = await this.requirePublisher(suiteId, publisherId, alias);
    const replay = await this.links.replay(suiteId, publisherId, validated.requestKey);
    const environment = replay ? null : await this.requireEnvironment(suiteId, publisherId, alias);
    if (
      environment &&
      validated.environmentRevision !== undefined &&
      environment.revision !== validated.environmentRevision
    )
      throw new DomainError(
        "PUBLIC_SUITE_ENVIRONMENT_REVISION_CONFLICT",
        "环境 IP 已被其他人修改，请刷新后确认最新 IP 再执行。",
      );
    const useShared = validated.environmentAddresses === undefined;
    const sharedEnabled = useShared && !replay;
    const batch = replay
      ? await this.runs.getSummary(replay)
      : await this.runs.create(
          {
            suiteId,
            delaySeconds: validated.delaySeconds,
            ...(validated.concurrency === undefined ? {} : { concurrency: validated.concurrency }),
          },
          { username: actor.username, source: actor.source },
          {
            publisher,
            initiator: actor,
            requestKey: validated.requestKey,
            ...(alias ? { alias } : {}),
            ...(useShared && environment
              ? {
                  environmentRevision: environment.revision,
                  environmentChange: sharedEnabled ? environment.change : null,
                  ...(sharedEnabled && environment.change?.addresses
                    ? { environmentAddresses: environment.change.addresses }
                    : {}),
                }
              : {}),
            ...(validated.environmentAddresses
              ? { environmentAddresses: validated.environmentAddresses }
              : {}),
          },
        );
    const progressPath = await this.publicAccess.publishBatch(batch.id, actor.id);
    return publicSuiteExecutionResultSchema.parse({ batchId: batch.id, progressPath });
  }

  async changeScheduling(
    suiteId: string,
    publisherId: string,
    batchId: string,
    actor: ExecutionActor,
    action: "pause" | "resume",
    alias?: PublicSuiteAliasBinding,
  ) {
    await this.requirePublisher(suiteId, publisherId, alias);
    const batch = await this.links.batch(suiteId, batchId);
    if (!batch?.publicExecution)
      throw new DomainError("RUN_BATCH_NOT_FOUND", "该批次不属于此任务的公开执行记录。");
    return this.control.changeBatchScheduling(actor.id, batchId, action);
  }

  async terminate(
    suiteId: string,
    publisherId: string,
    batchId: string,
    actor: ExecutionActor,
    confirmation?: PublicSuiteTerminationConfirmation,
    alias?: PublicSuiteAliasBinding,
  ): Promise<number> {
    await this.requirePublisher(suiteId, publisherId, alias);
    const batch = await this.links.batch(suiteId, batchId);
    // The grant controls only executions created through this task's public entry.
    if (!batch?.publicExecution)
      throw new DomainError("RUN_BATCH_NOT_FOUND", "该批次不属于此任务的公开执行记录。");
    if (batch.initiator?.id !== actor.id) {
      if (!confirmation || !batch.initiator)
        throw new DomainError(
          "PUBLIC_SUITE_TERMINATION_CONFIRMATION_REQUIRED",
          "您不是此批次的拉起人，请填写拉起人账号和本批次全部环境 IP 后再确认终止。",
        );
      const validated = publicSuiteTerminationConfirmationSchema.parse(confirmation);
      const matchesEnvironment = sameEnvironmentAddresses(
        batch.environmentAddresses,
        validated.environmentAddresses,
      );
      const confirmsEmptyEnvironment =
        batch.environmentAddresses.length > 0 ||
        validated.noEnvironmentConfirmation === PUBLIC_SUITE_NO_ENVIRONMENT_CONFIRMATION;
      if (
        validated.initiatorUsername !== batch.initiator.username ||
        !matchesEnvironment ||
        !confirmsEmptyEnvironment
      )
        throw new DomainError(
          "PUBLIC_SUITE_TERMINATION_CONFIRMATION_MISMATCH",
          "确认信息不匹配：请核对拉起人账号和该批次实际使用的全部环境 IP；不要填写任务默认 IP 或其他批次的 IP。",
        );
    }
    return this.control.terminateBatch(actor.id, batchId, "从任务公开执行页终止", actor);
  }

  private async requirePublisher(
    suiteId: string,
    publisherId: string,
    alias?: PublicSuiteAliasBinding,
  ): Promise<ExecutionActor> {
    const publisher = await this.links.publisher(suiteId, publisherId, alias);
    if (!publisher) throw publicSuiteLinkUnavailable(alias);
    return publisher;
  }

  private async requireSuite(suiteId: string) {
    const suite = await this.suites.getSummary(suiteId);
    if (!suite) throw new DomainError("PUBLIC_SUITE_LINK_NOT_FOUND", "任务已删除或暂不可用。");
    return suite;
  }

  private async requirePublishableSuite(suiteId: string, publisherId: string) {
    const suite = await this.requireSuite(suiteId);
    assertCaseSuiteLockOwner(suite, publisherId);
    if (!suite.enabled || suite.status !== "active")
      throw new DomainError("CASE_SUITE_DISABLED", "请先启用任务再生成公开执行链接。");
    return suite;
  }
}

export function publicSuiteLinkUnavailable(alias?: PublicSuiteAliasBinding) {
  return alias
    ? new DomainError(
        "PUBLIC_SUITE_ALIAS_REVISION_CONFLICT",
        "自定义链接已切换或解除绑定，请刷新页面后重试。",
      )
    : new DomainError("PUBLIC_SUITE_LINK_NOT_FOUND", "公开执行链接不存在、已撤销或分享人已停用。");
}
