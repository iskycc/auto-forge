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
        if (section.diagram) expect(section.diagram.nodes).toHaveLength(4);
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
      ["case-tasks", "member-changes-and-markers"],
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

  it.each([
    ["配置搜索", "quick-start", "workbench"],
    ["账号安全", "account-access", "personal-security"],
    ["版本初始化", "project-versions", "initialize-version"],
    ["来源对比", "file-assets", "sources"],
    ["用例预览", "testng-cases", "details-history"],
    ["字段模板", "ddt-cases", "field-templates"],
    ["解决重复列名", "ddt-cases", "import"],
    ["动态字段", "ddt-cases", "advanced-search"],
    ["变更审核", "ddt-cases", "inherit-review"],
    ["新建标签", "sr-associations", "tags"],
    ["用例任务标识", "task-maintenance", "markers"],
    ["标识表列范围", "task-maintenance", "marker-workbook"],
    ["导入用例标识", "task-maintenance", "marker-workbook"],
    ["失败用例标识", "task-maintenance", "marker-results"],
    ["用例变更记录", "task-maintenance", "member-history"],
    ["生成本人的公开执行链接", "case-tasks", "execution-access"],
    ["暂停后升级平台", "run-tasks", "pause-upgrade"],
    ["导出异常原因 Excel", "execution-records", "abnormal"],
    ["结构化执行详情", "execution-records", "summary-rounds"],
    ["单个用例环境 IP", "execution-records", "summary-rounds"],
    ["搜索调度日志", "execution-records", "scheduling-logs"],
    ["不稳定用例", "quality-insights", "details"],
    ["取消认领", "failure-analysis", "assign-release"],
    ["分析证明", "failure-analysis", "proof-history"],
    ["从本任务近 5 次批跑继承", "failure-analysis", "proof-history"],
    ["终端浮窗", "runners", "monitoring-terminal"],
    ["Unable to start subsystem: sftp", "runners", "update-sftp"],
    ["新建执行机组", "runners", "groups"],
    ["触发构建", "file-assets", "jenkins"],
    ["执行资源白名单", "file-assets", "runtime-editors"],
    ["手动切换写入库", "log-archives", "configure-database"],
    ["清理过期日志", "log-archives", "expire-old-logs"],
    ["MinIO 暂存碎片自动回收", "log-archives", "temporary-objects"],
    ["归档选项", "log-archives", "create"],
    ["确认下载并删除平台归档副本", "log-archives", "delete"],
    ["删除服务账号", "platform-settings", "service-accounts"],
    ["异步助手", "platform-settings", "async-ai-agent"],
    ["25 秒直接返回", "platform-settings", "async-ai-agent"],
    ["异步助手并发", "platform-settings", "async-ai-agent"],
    ["并发槽位数量", "platform-settings", "ai-agent-execution-status"],
    ["还需要多久才能执行完", "platform-settings", "ai-agent-execution-status"],
    ["多个批次执行进展", "platform-settings", "ai-agent-execution-status"],
    ["所有版本最后执行的任务", "platform-settings", "ai-agent-execution-status"],
    ["助手并发诊断", "platform-settings", "ai-agent-diagnostics"],
    ["助手批次对比", "platform-settings", "ai-agent-history-and-operations"],
    ["超时回复", "platform-settings", "ai-agent-result-link"],
    ["一句话执行", "platform-settings", "ai-agent-single-case"],
    ["回调请求体字段映射", "platform-settings", "ai-agent-webhook-mapping"],
    ["定时汇报", "platform-settings", "ai-agent-scheduled-reports"],
    ["影响预览", "platform-settings", "retention"],
    ["分配角色", "organization", "roles"],
    ["预览模板", "webhooks", "templates"],
    ["人员与时间筛选", "security-audit", "filters"],
    ["重新投递死信任务", "system-info", "queue"],
    ["停止初析", "system-info", "ai-progress"],
  ] as const)("prioritizes the guide for the visible operation %s", (query, topic, id) => {
    expect(
      searchDocumentation(documentationSummaries, query, documentationSearchIndex)[0],
    ).toMatchObject({
      article: { topic },
      section: { id },
    });
  });

  it("returns distinct matching chapters within the same guide", () => {
    const hits = searchDocumentation(documentationSummaries, "标识", documentationSearchIndex)
      .filter(({ article }) => article.topic === "task-maintenance")
      .map(({ section }) => section?.id);
    expect(hits).toEqual(
      expect.arrayContaining(["markers", "marker-workbook", "marker-results", "copy"]),
    );
    expect(new Set(hits).size).toBe(hits.length);
    expect(documentationHref(undefined, undefined, "标识")).toBe("/docs?q=%E6%A0%87%E8%AF%86");
  });

  it("uses text from the matching chapter even when only a keyword matches", () => {
    const match = searchDocumentation(
      documentationSummaries,
      "用例任务标识",
      documentationSearchIndex,
    )[0];
    expect(match?.section?.id).toBe("markers");
    expect(match?.excerpt).toContain("可以查看及导出标识");
  });

  it("keeps exact menu names discoverable alongside matching chapters", () => {
    const results = searchDocumentation(
      documentationSummaries,
      "系统信息",
      documentationSearchIndex,
    );
    expect(results[0]).toMatchObject({ article: { topic: "system-info" } });
    expect(results[0]?.section).toBeUndefined();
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
