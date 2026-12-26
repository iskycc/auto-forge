"use client";

import { CheckCircleOutlined, LoadingOutlined } from "@ant-design/icons";
import { Alert, Card, Flex, Result, Tag, Typography } from "antd";
import { aiAgentResultViewSchema, type AiAgentResultView } from "@autoforge/contracts";
import Link from "next/link";
import { useEffect, useState } from "react";
import { aiAgentResultApiPath } from "@/lib/ai-agent-result-path";
import { BrandMark } from "./brand-mark";
import { ColorModeToggle } from "./color-mode-toggle";
import { DocumentationLink } from "./documentation-link";
import { SessionLoginButton } from "./session-login-button";

type View = AiAgentResultView | "sign-in" | "unavailable";
const pollIntervalMs = 2_000;
const retryIntervalMs = 5_000;

export function AiAgentResultPage({
  initial,
  platformOrigin,
}: {
  initial: View;
  platformOrigin?: string | undefined;
}) {
  const [view, setView] = useState(initial);
  const [retrying, setRetrying] = useState(false);
  const requestId = typeof view !== "string" && view.state === "processing" ? view.requestId : null;

  useEffect(() => {
    if (!requestId) return;
    const path = aiAgentResultApiPath(requestId);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;

    function schedule(delay: number) {
      clearTimeout(timer);
      if (!controller.signal.aborted && document.visibilityState === "visible")
        timer = setTimeout(refresh, delay);
    }

    async function refresh() {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      try {
        const response = await fetch(path, {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]),
        });
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) setView("sign-in");
        else if (response.status === 404) setView("unavailable");
        else {
          if (!response.ok) throw new Error("无法刷新助手请求结果。");
          const result = aiAgentResultViewSchema.parse(await response.json());
          if (controller.signal.aborted) return;
          setView(result);
          setRetrying(false);
          if (result.state === "processing") schedule(pollIntervalMs);
        }
      } catch {
        if (!controller.signal.aborted) {
          setRetrying(true);
          schedule(retryIntervalMs);
        }
      } finally {
        inFlight = false;
      }
    }

    const visibilityChanged = () => schedule(0);
    document.addEventListener("visibilitychange", visibilityChanged);
    schedule(pollIntervalMs);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [requestId]);

  const completed = typeof view !== "string" && view.state === "completed";
  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-border bg-card">
        <Flex align="center" justify="space-between" className="mx-auto max-w-6xl px-6 py-3">
          <Link href="/" className="flex items-center gap-2 font-semibold text-foreground">
            <BrandMark />
            AutoForge
          </Link>
          <Flex gap="small" align="center">
            <DocumentationLink topic="platform-settings" section="ai-agent-result-link" />
            <ColorModeToggle />
          </Flex>
        </Flex>
      </header>
      <main className="mx-auto w-full max-w-5xl px-6 py-8">
        <Card>
          <Flex align="center" justify="space-between" gap="middle" wrap>
            <Typography.Title level={1} className="!m-0 !text-2xl">
              助手请求结果
            </Typography.Title>
            {typeof view !== "string" && (
              <Tag
                color={completed ? "success" : "processing"}
                icon={completed ? <CheckCircleOutlined /> : <LoadingOutlined />}
                className="!me-0"
              >
                {completed ? "处理完成" : "正在处理"}
              </Tag>
            )}
          </Flex>
          {view === "sign-in" ? (
            <Result
              status="info"
              title="登录后查看"
              subTitle="请使用发出请求的平台账号登录。"
              extra={<SessionLoginButton label="登录查看结果" />}
            />
          ) : view === "unavailable" ? (
            <Result status="warning" title="找不到助手请求" subTitle="请核对链接和当前登录账号。" />
          ) : (
            <div className="mt-5 min-w-0" aria-live="polite" aria-atomic="true">
              {view.state === "completed" ? (
                <Typography.Paragraph className="!mb-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                  <ResultMessage message={view.message} platformOrigin={platformOrigin} />
                </Typography.Paragraph>
              ) : (
                <Alert
                  showIcon
                  type={retrying ? "warning" : "info"}
                  title={retrying ? "暂时无法更新，正在重试" : "结果将在处理完成后自动更新"}
                />
              )}
            </div>
          )}
        </Card>
      </main>
    </div>
  );
}

function ResultMessage({
  message,
  platformOrigin,
}: {
  message: string;
  platformOrigin: string | undefined;
}) {
  const parts = message.split(/((?:https?:\/\/|\/(?:run-batches|case-suites|cases)\/)[^\s<>]+)/gu);
  return parts.map((part, index) => {
    if (index % 2 === 0) return part;
    const base = platformOrigin ?? "http://autoforge.local";
    try {
      const url = new URL(part, base);
      if (
        url.origin === base &&
        !url.username &&
        !url.password &&
        /^\/(?:run-batches|case-suites|cases)\//u.test(url.pathname)
      ) {
        return (
          <Typography.Link key={index} href={url.pathname + url.search + url.hash}>
            {part}
          </Typography.Link>
        );
      }
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
    return part;
  });
}
