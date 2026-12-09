import { redirectWorkspacePage } from "@/lib/request-workspace-location";

export default async function LegacyAnalysisStatisticsPage() {
  return redirectWorkspacePage("/case-analysis");
}
