import { cn } from "@/lib/utils";
import { uiPatterns } from "@/components/ui/patterns";
import { notFound } from "next/navigation";

import { ExecutionBatchDetails } from "@/components/execution-batch-details";
import { RunBatchDetailHero } from "@/components/run-batch-detail-hero";
import type { RunnerDirectoryEntry } from "@/components/run-batch-rounds";
import { hasPermissionInAnyScope, requirePageProjectScope } from "@/lib/auth";
import { toExecutionBatchView } from "@/lib/execution-batch-view";
import { getPlatformServices } from "@/lib/services";
import { canonicalWorkspaceResource } from "@/lib/request-workspace-location";
import { isDomainError } from "@autoforge/domain";

export const dynamic = "force-dynamic";

export default async function RunBatchDetailsPage({
  params,
}: {
  params: Promise<{ batchId: string }>;
}) {
  const { identity, projectIds } = await requirePageProjectScope("run.read");
  const { batchId } = await params;
  const services = await getPlatformServices();
  let overview;
  try {
    overview = await services.executionOverview(batchId, projectIds);
  } catch {
    notFound();
  }
  const batch = overview.batch;
  const projectVersion = batch.policy?.projectVersionId
    ? (await services.projectStructures.list(batch.projectId)).versions.find(
        (version) => version.id === batch.policy?.projectVersionId,
      )
    : undefined;
  await canonicalWorkspaceResource(
    { projectId: batch.projectId, projectVersionId: batch.policy?.projectVersionId },
    projectVersion?.stages,
  );
  const requestedByName = await services.platformOperations.readExecutionInitiatorName(
    identity,
    batch,
  );
  const retrySuite = batch.suiteId.startsWith("single:")
    ? null
    : await services.caseSuites.getSummary(batch.suiteId, projectIds).catch((error: unknown) => {
        if (isDomainError(error) && error.code === "CASE_SUITE_NOT_FOUND") return null;
        throw error;
      });
  // 执行机目录把 UUID 映射为名称与实时资源快照；没有 runner.read 权限时
  // 传空目录，组件回落展示 UUID 短码，不泄露执行机清单。
  let runnerDirectory: RunnerDirectoryEntry[] = [];
  if (hasPermissionInAnyScope(identity, "runner.read")) {
    const runners = await services.runnerControl.list(500);
    const canReadTelemetry = true;
    runnerDirectory = runners.map((runner) => ({
      id: runner.id,
      name: runner.name,
      canReadTelemetry,
      ...(runner.resourceSnapshot ? { resourceSnapshot: runner.resourceSnapshot } : {}),
    }));
  }

  return (
    <div className={cn("page-stack", uiPatterns["page-stack"])}>
      <RunBatchDetailHero
        batchId={batch.id}
        sequenceNumber={batch.sequenceNumber}
        suiteName={batch.suiteName}
        suiteVersion={batch.suiteVersion}
        {...(requestedByName ? { requestedByName } : {})}
        {...(projectVersion ? { projectVersionName: projectVersion.name } : {})}
      />
      <ExecutionBatchDetails
        automaticAiAnalysis={
          batch.policy?.aiAnalysisAfterCompletion === true &&
          batch.policy.aiAnalysisExecutionId === batch.id
        }
        batch={toExecutionBatchView(overview)}
        {...(retrySuite ? { retrySuiteId: retrySuite.id } : {})}
        {...(batch.kind !== "case_log_rerun" &&
        !batch.suiteId.startsWith("single:") &&
        batch.policy?.projectVersionId &&
        canAuthorize(() =>
          services.identityAccess.authorize(identity, "case_suite.manage", batch.projectId),
        )
          ? { failureTaskConfiguration: { suiteName: batch.suiteName } }
          : {})}
        {...((batch.kind ?? "standard") === "standard" &&
        !batch.suiteId.startsWith("single:") &&
        batch.policy?.projectVersionId &&
        canAuthorize(() =>
          services.identityAccess.authorize(identity, "analysis.manage", batch.projectId),
        )
          ? {
              analysisScope: {
                projectId: batch.projectId,
                projectVersionId: batch.policy.projectVersionId,
                batchId: batch.id,
              },
            }
          : {})}
        {...(batch.policy
          ? {
              rerunConfiguration: {
                defaultConcurrency: batch.policy.concurrency,
                hasRetryConcurrencyRules: (batch.policy.retryConcurrencyRules?.length ?? 0) > 0,
              },
            }
          : {})}
        canCancelRuns={canAuthorize(() =>
          services.identityAccess.authorize(identity, "run.cancel", batch.projectId),
        )}
        canCreateRuns={canAuthorize(() =>
          services.identityAccess.authorize(identity, "run.create", batch.projectId),
        )}
        canRetryRuns={canAuthorize(() =>
          services.identityAccess.authorize(identity, "run.retry", batch.projectId),
        )}
        canReadLogs={canAuthorize(() =>
          services.identityAccess.authorize(identity, "log.read", batch.projectId),
        )}
        canReadAttemptEvents
        canReadConcurrencyDiagnostics={canAuthorize(() =>
          services.identityAccess.authorize(identity, "runner.read", batch.projectId),
        )}

        runnerDirectory={runnerDirectory}
      />
    </div>
  );
}

function canAuthorize(authorize: () => void): boolean {
  try {
    authorize();
    return true;
  } catch {
    return false;
  }
}
