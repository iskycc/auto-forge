"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { ArrowLeftOutlined, ReadOutlined, SearchOutlined } from "@ant-design/icons";
import { Button, Empty, Input, Menu, Typography } from "antd";
import { ColorModeToggle } from "@/components/color-mode-toggle";
import {
  documentationGroups,
  documentationHref,
  documentationSearchQuery,
  type DocumentationSummary,
} from "@/lib/user-documentation/model";
import {
  searchDocumentation,
  type DocumentationSearchIndex,
  type DocumentationSearchResult,
} from "@/lib/user-documentation/search";
import { DocumentationSearchContext } from "./documentation-search-context";

export function DocumentationShell({
  summaries,
  children,
}: {
  summaries: readonly DocumentationSummary[];
  children: ReactNode;
}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const query = documentationSearchQuery(searchParams.get("q") ?? "");
  const [searchText, setSearchText] = useState(query);
  const [index, setIndex] = useState<DocumentationSearchIndex | "failed">();
  const composing = useRef(false);
  const hasQuery = Boolean(query.trim());
  const status = !hasQuery ? "idle" : index === "failed" ? "failed" : index ? "ready" : "loading";
  const results: DocumentationSearchResult[] = !hasQuery
    ? summaries.map((article) => ({ article }))
    : index && index !== "failed"
      ? searchDocumentation(summaries, query, index)
      : [];
  const firstResultByTopic = new Map<DocumentationSummary["topic"], DocumentationSearchResult>();
  for (const result of results) {
    if (!firstResultByTopic.has(result.article.topic))
      firstResultByTopic.set(result.article.topic, result);
  }
  const topicResults = [...firstResultByTopic.values()];

  useEffect(() => {
    if (!hasQuery || index) return;
    let cancelled = false;
    void import("@/lib/user-documentation/search-index").then(
      ({ documentationSearchIndex }) => {
        if (!cancelled) setIndex(documentationSearchIndex);
      },
      () => {
        if (!cancelled) setIndex("failed");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [hasQuery, index]);

  useEffect(() => {
    // Next publishes URL changes asynchronously. Read the current URL after navigation so an
    // earlier render cannot overwrite newer input or interrupt a composition in progress.
    const frame = window.requestAnimationFrame(() => {
      if (composing.current) return;
      const current = new URLSearchParams(window.location.search).get("q") ?? "";
      setSearchText(documentationSearchQuery(current));
    });
    return () => window.cancelAnimationFrame(frame);
  }, [pathname, query]);

  function commitSearch(next: string) {
    const value = documentationSearchQuery(next);
    setSearchText(value);
    const url = new URL(window.location.href);
    if ((url.searchParams.get("q") ?? "") === value) return;
    if (value) url.searchParams.set("q", value);
    else url.searchParams.delete("q");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }
  return (
    <div className="min-h-screen bg-background">
      <header className="sticky top-0 z-20 border-b border-border bg-card">
        <div className="mx-auto flex h-16 max-w-[1480px] items-center justify-between gap-4 px-4 xl:px-6">
          <Link
            href="/docs"
            prefetch={false}
            className="flex min-w-0 items-center gap-3 text-foreground"
            aria-label="AutoForge 使用文档首页"
          >
            <ReadOutlined className="text-xl text-primary-text" />
            <span className="font-semibold">AutoForge</span>
            <Typography.Text type="secondary">使用文档</Typography.Text>
          </Link>
          <div className="flex shrink-0 items-center gap-2">
            <ColorModeToggle />
            <Button href="/" icon={<ArrowLeftOutlined />}>
              返回平台
            </Button>
          </div>
        </div>
      </header>
      <div className="mx-auto grid max-w-[1480px] grid-cols-[212px_minmax(0,1fr)] items-start gap-5 px-4 py-6 xl:grid-cols-[232px_minmax(0,1fr)] xl:gap-7 xl:px-6">
        <aside
          className="sticky top-[88px] grid max-h-[calc(100dvh-112px)] min-w-0 grid-rows-[auto_minmax(0,1fr)_auto] gap-3"
          aria-label="文档导航"
        >
          <Input
            aria-label="搜索使用文档"
            placeholder="搜索功能或关键词"
            prefix={<SearchOutlined />}
            allowClear
            value={searchText}
            maxLength={80}
            onChange={(event) => {
              const text = event.target.value;
              if (composing.current) setSearchText(text);
              else commitSearch(text);
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={(event) => {
              composing.current = false;
              commitSearch(event.currentTarget.value);
            }}
          />
          <nav className="min-h-0 overflow-y-auto overscroll-contain">
            {status === "loading" ? (
              <Typography.Text role="status" type="secondary">
                正在加载文档索引…
              </Typography.Text>
            ) : status === "failed" ? (
              <Button type="link" onClick={() => setIndex(undefined)}>
                重新加载文档索引
              </Button>
            ) : results.length ? (
              <Menu
                mode="inline"
                className="rounded-lg border-0 bg-transparent"
                selectedKeys={[pathname]}
                items={[
                  {
                    key: "/docs",
                    icon: hasQuery ? <SearchOutlined /> : <ReadOutlined />,
                    label: (
                      <Link href={documentationHref(undefined, undefined, query)} prefetch={false}>
                        {hasQuery ? "全部搜索结果" : "文档首页"}
                      </Link>
                    ),
                  },
                  ...documentationGroups
                    .filter((group) => topicResults.some(({ article }) => article.group === group))
                    .map((group) => ({
                      type: "group" as const,
                      key: group,
                      label: group,
                      children: topicResults
                        .filter(({ article }) => article.group === group)
                        .map(({ article, section }) => ({
                          key: documentationHref(article.topic),
                          label: (
                            <Link
                              href={documentationHref(
                                article.topic,
                                section?.id,
                                hasQuery ? query : undefined,
                              )}
                              prefetch={false}
                            >
                              {article.label}
                            </Link>
                          ),
                        })),
                    })),
                ]}
              />
            ) : (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未找到相关说明" />
            )}
          </nav>
          <div className="border-t border-border px-3 pt-3">
            <Typography.Text type="secondary">可匿名阅读 · 随平台离线提供</Typography.Text>
          </div>
        </aside>
        <main className="min-w-0" id="documentation-content">
          <DocumentationSearchContext.Provider value={{ query, status, results }}>
            {children}
          </DocumentationSearchContext.Provider>
        </main>
      </div>
    </div>
  );
}
