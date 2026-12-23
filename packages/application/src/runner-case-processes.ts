import {
  runnerCaseProcessSnapshotSchema,
  runnerCaseProcessesViewSchema,
  type RunnerCaseProcessSnapshot,
  type RunnerCaseProcessesView,
} from "@autoforge/contracts";
import { DomainError, type Runner } from "@autoforge/domain";
import type { CachePort, RunnerRepository } from "./ports";

const TELEMETRY_TTL_MS = 45_000;
const namespace = "runner-case-processes";
const tenant = "platform";
const version = 1;
type ScopedProcesses = Omit<RunnerCaseProcessesView, "processes"> & {
  processes: Array<RunnerCaseProcessesView["processes"][number] & { projectId: string | null }>;
};

/** The Agent owns the running average. The platform keeps only its latest live report. */
export class RunnerCaseProcessService {
  constructor(
    private readonly cache: CachePort,
    private readonly runners: Pick<RunnerRepository, "caseProcessContexts">,
  ) {}

  record(runnerId: string, snapshot: RunnerCaseProcessSnapshot): Promise<void> {
    return this.cache.set({
      namespace,
      tenantId: tenant,
      schemaVersion: version,
      key: runnerId,
      value: JSON.stringify(snapshot),
      ttlMs: TELEMETRY_TTL_MS,
    });
  }

  async read(
    runner: Runner,
    visibleProjectIds: readonly string[] | undefined,
  ): Promise<RunnerCaseProcessesView> {
    return runnerCaseProcessesViewSchema.parse(await this.readScoped(runner, visibleProjectIds));
  }

  async readScoped(
    runner: Runner,
    visibleProjectIds: readonly string[] | undefined,
  ): Promise<ScopedProcesses> {
    if (runner.purgedAt) throw new DomainError("RUNNER_NOT_FOUND", "指定的执行机不存在。");
    if (
      runner.state === "offline" ||
      runner.state === "disabled" ||
      runner.deregisteredAt ||
      runner.credentialRevokedAt
    )
      return { state: "offline", processes: [] };
    const raw = await this.cache.get(namespace, tenant, version, runner.id);
    if (raw === null) return { state: "awaiting-report", processes: [] };
    const { observedAt, processes } = runnerCaseProcessSnapshotSchema.parse(JSON.parse(raw));
    if (!processes.length || visibleProjectIds?.length === 0)
      return { state: "ready", observedAt, processes: [] };

    const reportByAttempt = new Map(processes.map((report) => [report.attemptId, report]));
    const contexts = await this.runners.caseProcessContexts(runner.id, [...reportByAttempt.keys()]);
    const visible = new Set(visibleProjectIds);
    return {
      state: "ready",
      observedAt,
      processes: contexts.flatMap(({ projectId, ...context }) => {
        const report = reportByAttempt.get(context.attemptId);
        return report && (!visibleProjectIds || (projectId !== null && visible.has(projectId)))
          ? [{ ...report, ...context, projectId }]
          : [];
      }),
    };
  }
}
