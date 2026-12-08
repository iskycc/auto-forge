"use client";

import Link from "next/link";
import { ArrowRightOutlined } from "@ant-design/icons";
import { Card, Empty, Tag, Typography } from "antd";
import {
  documentationGroups,
  documentationHref,
  type DocumentationDiagram,
} from "@/lib/user-documentation/model";
import { DocumentationDiagramView } from "./documentation-diagram";
import { useDocumentationSearch } from "./documentation-search-context";

export function DocumentationHome({ diagram }: { diagram: DocumentationDiagram }) {
  const { query, status, results } = useDocumentationSearch();
  return (
    <div className="grid min-w-0 gap-6">
      {status === "idle" ? (
        <Card>
          <div className="mb-4 flex flex-wrap gap-2">
            <Tag color="blue">使用指南</Tag>
            <Tag>无需登录</Tag>
          </div>
          <Typography.Title level={1} style={{ marginTop: 0, fontSize: 30 }}>
            让每一次执行都有据可循
          </Typography.Title>
          <Typography.Paragraph type="secondary">
            从导入用例到任务执行、公开协作与结果分析，在这里找到操作步骤、流程示意和常见问题。
          </Typography.Paragraph>
          <DocumentationDiagramView diagram={diagram} />
        </Card>
      ) : (
        <header className="grid gap-2">
          <Typography.Title level={1} style={{ margin: 0, fontSize: 24 }}>
            搜索结果
          </Typography.Title>
          <Typography.Text type="secondary" className="break-all" role="status">
            {status === "ready"
              ? `搜索“${query}”，找到 ${results.length} 篇说明`
              : status === "loading"
                ? "正在加载文档索引…"
                : "文档索引加载失败。"}
          </Typography.Text>
        </header>
      )}
      {status === "ready" && !results.length ? (
        <Card>
          <Empty description="没有匹配的文档，请尝试其他关键词" />
        </Card>
      ) : null}
      {documentationGroups
        .filter((group) => results.some(({ article }) => article.group === group))
        .map((group) => (
          <section key={group} aria-label={group} className="min-w-0">
            <Typography.Title level={2} style={{ fontSize: 20, marginTop: 0 }}>
              {group}
            </Typography.Title>
            <div className="grid grid-cols-2 gap-4 2xl:grid-cols-3">
              {results
                .filter(({ article }) => article.group === group)
                .map(({ article, section, excerpt }) => (
                  <Link
                    key={article.topic}
                    href={documentationHref(
                      article.topic,
                      section?.id,
                      status === "ready" ? query : undefined,
                    )}
                    prefetch={false}
                    className="block min-w-0 text-foreground"
                  >
                    <Card hoverable className="h-full" styles={{ body: { height: "100%" } }}>
                      <div className="grid h-full grid-rows-[auto_1fr_auto] gap-2">
                        <Typography.Title level={3} style={{ fontSize: 17, margin: 0 }}>
                          {article.label}
                        </Typography.Title>
                        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
                          {excerpt ?? article.summary}
                        </Typography.Paragraph>
                        <Typography.Text className="text-primary-text">
                          {section?.title ?? "阅读指南"} <ArrowRightOutlined />
                        </Typography.Text>
                      </div>
                    </Card>
                  </Link>
                ))}
            </div>
          </section>
        ))}
    </div>
  );
}
