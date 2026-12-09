import { LinkButton } from "@/components/ui/link-button";
import { cn } from "@/lib/utils";
import { uiPatterns } from "@/components/ui/patterns";
import {
  failureAnalysisBatchSchema,
  failureAnalysisStatisticsPageSchema,
} from "@autoforge/contracts";
import { ReadModelStatusBar, ReadModelPendingPage } from "@/components/read-model-status";
import { notFound } from "next/navigation";
import { BarChart3 } from "lucide-react";

import { FailureAnalysisStatistics } from "@/components/failure-analysis-statistics";
import { requirePageProjectScope } from "@/lib/auth";
import { failureAnalysisLocation } from "@/lib/failure-analysis-location";
import { getPlatformServices } from "@/lib/services";

export const dynamic = "force-dynamic";

export default async function FailureAnalysisStatisticsPage({
  params,
}: {
  params: Promise<{ batchId: string }>;
}) {
  const { batchId } = await params;
  const { projectIds } = await requirePageProjectScope("audit.read");
  const services = await getPlatformServices();
  const { projectId, projectVersionId } = await failureAnalysisLocation(
    services,
    batchId,
    projectIds,
  );
  const batchProjection = await services.readModels.read({
    kind: "analysis_batch",
    lifecycleVersion: 2,
    projectId,
    projectVersionId,
    batchId,
  });

  const projection = await services.readModels.read({
    kind: "analysis_statistics",
    projectId,
    batchId,
    projectVersionId,
    limit: 50,
  });

  if (!projection.generation || !batchProjection.generation)
    return (
      <ReadModelPendingPage
        title="分析统计"
        snapshots={[projection.status, batchProjection.status]}
      />
    );
  if (!batchProjection.payload) notFound();
  const batch = failureAnalysisBatchSchema.parse(batchProjection.payload);
  const initialPage = failureAnalysisStatisticsPageSchema.parse(projection.payload);
  return (
    <div className={cn("page-stack failure-analysis-statistics-page", uiPatterns["page-stack"])}>
      <section className={cn("page-hero", uiPatterns["page-hero"])}>
        <div>
          <span className={cn("eyebrow", uiPatterns["eyebrow"])}>
            Failure Analysis · Statistics
          </span>
          <h1>分析统计</h1>
          <p>
            任务 #{batch.sequenceNumber} · {batch.suiteName}；仅统计这一次执行的分析进度与人员结论。
          </p>
          <LinkButton
            className={"ui-button ui-button-secondary"}
            href={`/case-analysis/${encodeURIComponent(batchId)}`}
          >
            返回当前分析任务
          </LinkButton>
        </div>
        <span className={cn("hero-icon violet", pageStyles["hero-icon"])}>
          <BarChart3 aria-hidden="true" size={24} />
        </span>
      </section>
      <ReadModelStatusBar snapshots={[projection.status, batchProjection.status]} />
      <FailureAnalysisStatistics
        initialPage={initialPage}
        failedRuns={batch.failedRuns}
        batchId={batchId}
        projectId={projectId}
        projectVersionId={projectVersionId}
      />
    </div>
  );
}

const pageStyles = {
  "hero-icon":
    "inline-flex items-center gap-2 border border-solid border-border rounded-lg p-0 bg-card text-muted-foreground text-xs font-semibold shadow-xs w-12 h-12 justify-center [&.violet]:bg-muted [&.violet]:text-info",
} as const;
