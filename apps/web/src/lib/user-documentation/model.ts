export const documentationTopics = [
  "quick-start",
  "account-access",
  "project-versions",
  "testng-cases",
  "ddt-cases",
  "case-debug",
  "sr-associations",
  "case-tasks",
  "task-maintenance",
  "run-tasks",
  "public-tasks",
  "execution-records",
  "quality-insights",
  "case-logs",
  "failure-analysis",
  "ai-analysis",
  "runners",
  "file-assets",
  "log-archives",
  "integrations",
  "platform-settings",
  "organization",
  "webhooks",
  "security-audit",
  "system-info",
] as const;

export type DocumentationTopic = (typeof documentationTopics)[number];
export type DocumentationGroup = "开始使用" | "用例资产" | "执行协作" | "平台管理";
export type DocumentationDiagram = {
  title: string;
  caption: string;
  nodes: readonly { title: string; detail: string }[];
};
export type DocumentationSection = {
  id: string;
  title: string;
  keywords?: readonly string[];
  paragraphs?: readonly string[];
  diagram?: DocumentationDiagram;
  steps?: readonly { title: string; detail: string }[];
  table?: { columns: readonly string[]; rows: readonly (readonly string[])[] };
  note?: { tone: "info" | "warning" | "success"; title: string; description: string };
  links?: readonly { label: string; topic: DocumentationTopic; section: string }[];
  preview?:
    | "execution-concurrency"
    | "retry-configuration"
    | "final-failure-rerun"
    | "create-rerun-task"
    | "task-markers";
};
export type DocumentationArticle = {
  topic: DocumentationTopic;
  label: string;
  title: string;
  group: DocumentationGroup;
  summary: string;
  keywords: readonly string[];
  diagram: DocumentationDiagram;
  sections: readonly DocumentationSection[];
  related: readonly DocumentationTopic[];
};
export type DocumentationSummary = Pick<
  DocumentationArticle,
  "topic" | "label" | "title" | "group" | "summary" | "keywords"
>;

export const documentationGroups: readonly DocumentationGroup[] = [
  "开始使用",
  "用例资产",
  "执行协作",
  "平台管理",
];

export function documentationHref(
  topic?: DocumentationTopic,
  section?: string,
  query?: string,
): string {
  const search = query ? `?${new URLSearchParams({ q: documentationSearchQuery(query) })}` : "";
  if (!topic) return `/docs${search}`;
  if (!documentationTopics.includes(topic)) throw new Error("Unknown documentation topic.");
  if (section && !/^[a-z][a-z0-9-]*$/.test(section))
    throw new Error("Invalid documentation section.");
  return `/docs/${topic}${search}${section ? `#${section}` : ""}`;
}

export function documentationSearchQuery(value: string): string {
  return value.slice(0, 80);
}
