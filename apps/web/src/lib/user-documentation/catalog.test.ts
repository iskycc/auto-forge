import { describe, expect, it } from "vitest";
import { documentationArticles, documentationSummaries, findDocumentationArticle } from "./catalog";
import { documentationSearchIndex } from "./search-index";
import { searchDocumentation } from "./search";
import { documentationGroups, documentationHref, documentationTopics } from "./model";

describe("user documentation navigation", () => {
  it("provides a usable guide and diagram for every navigable topic", () => {
    expect(documentationArticles.map((entry) => entry.topic)).toEqual(documentationTopics);
    for (const article of documentationArticles) {
      expect(documentationGroups).toContain(article.group);
      expect(article.label).toMatch(/^[\p{Script=Han}]{4}$/u);
      expect(article.sections.length).toBeGreaterThanOrEqual(3);
      expect(article.diagram.nodes).toHaveLength(4);
      expect(article.diagram.caption.length).toBeGreaterThan(10);
      expect(new Set(article.sections.map((section) => section.id)).size).toBe(
        article.sections.length,
      );
      for (const section of article.sections) {
        expect(section.id).toMatch(/^[a-z][a-z0-9-]*$/);
        if (section.table)
          for (const row of section.table.rows)
            expect(row).toHaveLength(section.table.columns.length);
        for (const { topic, section: fragment } of section.links ?? [])
          expect(findDocumentationArticle(topic)?.sections.map(({ id }) => id)).toContain(fragment);
      }
      for (const topic of article.related) expect(findDocumentationArticle(topic)).toBeDefined();
    }
  });

  it("keeps contextual public links pointing to existing, stable sections", () => {
    const targets = [
      ["public-tasks", "run-and-control"],
      ["execution-records", "public-progress"],
      ["case-logs", "public-case-log"],
      ["failure-analysis", "public-analysis"],
    ] as const;
    for (const [topic, section] of targets) {
      expect(findDocumentationArticle(topic)?.sections.some((entry) => entry.id === section)).toBe(
        true,
      );
      expect(documentationHref(topic, section)).toBe(`/docs/${topic}#${section}`);
    }
    expect(documentationHref()).toBe("/docs");
    expect(findDocumentationArticle("unpublished-feature")).toBeUndefined();
  });

  it("searches user terminology, normalizes case and preserves multi-keyword intent", () => {
    const topics = (query: string) =>
      searchDocumentation(documentationSummaries, query, documentationSearchIndex).map(
        ({ article }) => article.topic,
      );
    expect(topics("ＤＤＴ")).toContain("ddt-cases");
    expect(topics("jenkins 插件")).toContain("integrations");
    expect(topics("日志 归档")).toContain("log-archives");
    expect(topics("  ")).toEqual(documentationTopics);
    expect(topics("没有这样的功能名称")).toEqual([]);
  });

  it.each([
    ["首轮 100 例通过了 92 例", "run-tasks", "retry"],
    ["失败文件和无效行不会进入清单", "ddt-cases", "import-to-task"],
    ["工作日早上 9 点触发", "case-tasks", "schedule-notifications"],
    ["源批次配置过动态并发", "execution-records", "rerun-final-failures"],
    ["全部未通过成员，包括取消", "execution-records", "rerun-final-failures"],
    ["导出并核对需要保留的数据", "ddt-cases", "recycle"],
  ] as const)("finds body text %s and targets its chapter", (query, topic, section) => {
    const match = searchDocumentation(documentationSummaries, query, documentationSearchIndex).find(
      ({ article }) => article.topic === topic,
    );
    expect(match).toMatchObject({
      section: { id: section },
      excerpt: expect.stringContaining(query),
    });
    const href = new URL(documentationHref(topic, match?.section?.id, query), "https://docs.local");
    expect(href.pathname).toBe(`/docs/${topic}`);
    expect(href.searchParams.get("q")).toBe(query);
    expect(href.hash).toBe(`#${section}`);
  });

  it("finds text that appears only in a diagram caption", () => {
    const query = "从右侧读取调试日志与结果";
    expect(searchDocumentation(documentationSummaries, query, documentationSearchIndex)).toEqual([
      expect.objectContaining({
        article: expect.objectContaining({ topic: "case-debug" }),
        excerpt: expect.stringContaining(query),
      }),
    ]);
  });
});
