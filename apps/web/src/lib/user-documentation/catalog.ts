import { administrationGuides } from "./admin-guides";
import { caseAssetGuides } from "./case-assets";
import { executionGuides } from "./execution-guides";
import { gettingStartedGuides } from "./getting-started";
import { platformGuides } from "./platform-guides";
import type { DocumentationArticle, DocumentationSummary } from "./model";
import { taskMaintenanceGuide } from "./task-maintenance";

// Only documentation routes load article bodies. Shared help links import model.ts.
export const documentationArticles: readonly DocumentationArticle[] = [
  ...gettingStartedGuides,
  ...caseAssetGuides,
  taskMaintenanceGuide,
  ...executionGuides,
  ...platformGuides,
  ...administrationGuides,
];

export const documentationSummaries: readonly DocumentationSummary[] = documentationArticles.map(
  ({ topic, label, title, group, summary, keywords }) => ({
    topic,
    label,
    title,
    group,
    summary,
    keywords,
  }),
);

export function findDocumentationArticle(topic: string): DocumentationArticle | undefined {
  return documentationArticles.find((article) => article.topic === topic);
}
