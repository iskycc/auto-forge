"use client";

import { Alert, Card, Form, Input, Tabs } from "antd";
import {
  publicSuiteAliasMoveSchema,
  publicSuiteAliasSuffixSchema,
  publicSuiteCustomLinkSchema,
  type PublicSuiteCustomLink,
} from "@autoforge/contracts";
import { ExternalLink, Link2 } from "lucide-react";
import { useEffect, useState } from "react";
import { CopyableText } from "./ui/copyable-text";
import { ActionDialog } from "./action-dialog";
import { Button } from "./ui/button";
import { JenkinsTaskGuide } from "./jenkins-task-guide";
import { ApiClientError, throwApiErrorResponse } from "@/lib/client-api";
import { useConcurrentModificationFeedback } from "./concurrent-modification-feedback";
import { useConfirm } from "./ui-feedback";

export function TaskExecutionAccess({
  suiteId,
  baseUrl,
  canPublish,
}: {
  suiteId: string;
  baseUrl: string | undefined;
  canPublish: boolean;
}) {
  return (
    <Card title="执行接入">
      <div className="grid min-w-0 gap-5">
        {canPublish ? <PublicTaskLink suiteId={suiteId} /> : null}
        <JenkinsTaskGuide suiteId={suiteId} baseUrl={baseUrl} />
      </div>
    </Card>
  );
}

export function TaskExecutionAccessButton({
  suiteId,
  baseUrl,
  canPublish,
}: {
  suiteId: string;
  baseUrl: string | undefined;
  canPublish: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="执行接入"
        title="公开执行链接与 Jenkins 对接"
        onClick={() => setOpen(true)}
      >
        <Link2 size={15} />
      </Button>
      <ActionDialog
        open={open}
        title="任务执行接入"
        description="提供公开执行入口或通过 Jenkins 持续集成启动任务。"
        onClose={() => setOpen(false)}
        className="!w-[min(820px,calc(100vw-64px))]"
      >
        <Tabs
          items={[
            ...(canPublish
              ? [
                  {
                    key: "public",
                    label: "公开执行链接",
                    children: <PublicTaskLink suiteId={suiteId} />,
                  },
                ]
              : []),
            {
              key: "jenkins",
              label: "Jenkins 对接",
              children: <JenkinsTaskGuide suiteId={suiteId} baseUrl={baseUrl} />,
            },
          ]}
        />
      </ActionDialog>
    </>
  );
}

function PublicTaskLink({ suiteId }: { suiteId: string }) {
  const endpoint = `/api/v1/case-suites/${encodeURIComponent(suiteId)}/execution-link`;
  const confirm = useConfirm();
  const showConcurrentModification = useConcurrentModificationFeedback();
  const [url, setUrl] = useState("");
  const [customLink, setCustomLink] = useState<PublicSuiteCustomLink | null>(null);
  const [suffix, setSuffix] = useState("");
  const [pending, setPending] = useState<"load" | "legacy" | "custom" | null>("load");
  const [error, setError] = useState("");
  const [revoked, setRevoked] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setPending("load");
      setError("");
      try {
        const response = await fetch(endpoint, {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        });
        if (!response.ok) await throwApiErrorResponse(response, "读取公开执行链接失败。");
        const result = (await response.json()) as { url: string | null; customLink?: unknown };
        if (controller.signal.aborted) return;
        setUrl(result.url ?? "");
        setCustomLink(publicSuiteCustomLinkSchema.nullish().parse(result.customLink) ?? null);
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : "读取链接失败。");
      } finally {
        if (!controller.signal.aborted) setPending(null);
      }
    }
    void load();
    return () => controller.abort();
  }, [endpoint]);
  async function change(method: "POST" | "DELETE") {
    if (pending) return;
    setPending("legacy");
    setError("");
    try {
      const response = await updateExecutionLink(endpoint, method);
      const payload = (await response.json()) as { url?: string };
      setUrl(payload.url ?? "");
      setRevoked(method === "DELETE");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败。");
    } finally {
      setPending(null);
    }
  }

  async function publishCustomLink() {
    if (pending) return;
    const validated = publicSuiteAliasSuffixSchema.safeParse(suffix);
    if (!validated.success) {
      setError("后缀为 1 至 64 个字符，可使用文字、数字、短横线和下划线，首尾须为文字或数字。");
      return;
    }
    const normalizedSuffix = validated.data;
    setPending("custom");
    setError("");
    try {
      let response: Response;
      try {
        response = await updateExecutionLink(endpoint, "POST", { suffix: normalizedSuffix });
      } catch (cause) {
        if (!(cause instanceof ApiClientError) || cause.code !== "PUBLIC_SUITE_ALIAS_MOVE_REQUIRED")
          throw cause;
        const previous = publicSuiteAliasMoveSchema.parse(cause.details);
        const accepted = await confirm({
          title: "切换固定链接目标",
          description: `后缀「${normalizedSuffix}」目前指向「${previous.versionName}」中的「${previous.taskName}」。确认后，同一个地址将指向当前任务，已运行的批次仍可通过原进展链接查看。`,
          confirmLabel: "确认切换",
          tone: "warning",
        });
        if (!accepted) return;
        response = await updateExecutionLink(endpoint, "POST", {
          suffix: normalizedSuffix,
          expectedRevision: previous.revision,
        });
      }
      const payload = (await response.json()) as { customLink: unknown };
      setCustomLink(publicSuiteCustomLinkSchema.parse(payload.customLink));
      setSuffix("");
    } catch (cause) {
      if (!(await showConcurrentModification(cause)))
        setError(cause instanceof Error ? cause.message : "保存固定链接失败。");
    } finally {
      setPending(null);
    }
  }

  async function revokeCustomLink() {
    if (pending || !customLink) return;
    const { suffix: boundSuffix, revision } = customLink;
    setPending("custom");
    setError("");
    try {
      const accepted = await confirm({
        title: "解除固定链接绑定",
        description: `后缀「${boundSuffix}」将暂时无法访问，您仍可在同项目的任务中重新绑定这个后缀。`,
        confirmLabel: "解除绑定",
        tone: "warning",
      });
      if (!accepted) return;
      await updateExecutionLink(endpoint, "DELETE", { alias: { suffix: boundSuffix, revision } });
      setCustomLink(null);
      setSuffix(boundSuffix);
    } catch (cause) {
      if (!(await showConcurrentModification(cause)))
        setError(cause instanceof Error ? cause.message : "解除固定链接绑定失败。");
    } finally {
      setPending(null);
    }
  }

  return (
    <section className="grid min-w-0 gap-4" aria-label="任务公开执行链接">
      <div>
        <h3 className="mb-2 mt-0 text-base">公开执行链接</h3>
        <p className="m-0 leading-6 text-muted-foreground">
          获得链接的用户登录后即可执行任务。执行记录会保存链接分享人和实际拉起人。
        </p>
      </div>
      <Card size="small" title="固定执行链接">
        <div className="grid min-w-0 gap-3">
          <p className="m-0 text-sm leading-6 text-muted-foreground">
            在同项目的新版本任务中填写相同后缀并确认切换，已发出的地址即可执行新任务。
          </p>
          {customLink ? (
            <div className="grid min-w-0 gap-3">
              <Input aria-label="固定执行链接" readOnly value={customLink.url} />
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <LinkActions
                  url={customLink.url}
                  copyLabel="复制固定链接"
                  openLabel="打开固定执行页"
                />
                <Button
                  type="button"
                  variant="ghost"
                  loading={pending === "custom"}
                  disabled={!!pending}
                  onClick={() => void revokeCustomLink()}
                >
                  解除绑定
                </Button>
              </div>
            </div>
          ) : (
            <Form layout="vertical" onFinish={publishCustomLink}>
              <Form.Item
                label="自定义后缀"
                htmlFor={`execution-link-suffix-${suiteId}`}
                className="!mb-0"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <Input
                    id={`execution-link-suffix-${suiteId}`}
                    value={suffix}
                    maxLength={64}
                    placeholder="例如 release-check"
                    disabled={!!pending}
                    onChange={(event) => setSuffix(event.target.value)}
                  />
                  <Button
                    type="submit"
                    variant="default"
                    className="shrink-0"
                    loading={pending === "custom"}
                    disabled={!!pending || !suffix.trim()}
                  >
                    生成固定链接
                  </Button>
                </div>
              </Form.Item>
            </Form>
          )}
        </div>
      </Card>
      {url ? (
        <div className="grid min-w-0 gap-3">
          <Input aria-label="公开执行链接" readOnly value={url} />
          <div className="flex flex-wrap items-center gap-4">
            <LinkActions url={url} copyLabel="复制链接" openLabel="打开执行页" />
            <Button
              type="button"
              variant="destructive"
              disabled={!!pending}
              loading={pending === "legacy"}
              onClick={() => void change("DELETE")}
            >
              撤销本人的链接
            </Button>
          </div>
        </div>
      ) : (
        <Button
          type="button"
          className="w-fit"
          variant="outline"
          disabled={!!pending}
          loading={pending === "legacy"}
          onClick={() => void change("POST")}
        >
          <Link2 size={16} />
          {revoked ? "重新生成公开执行链接" : "生成本人的公开执行链接"}
        </Button>
      )}
      {revoked ? <Alert type="success" title="本人的链接已撤销，已有执行记录仍保留。" /> : null}
      {error ? <Alert type="error" showIcon title={error} /> : null}
    </section>
  );
}

function LinkActions({
  url,
  copyLabel,
  openLabel,
}: {
  url: string;
  copyLabel: string;
  openLabel: string;
}) {
  return (
    <>
      <CopyableText text={url}>{copyLabel}</CopyableText>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 text-primary"
      >
        <ExternalLink size={15} />
        {openLabel}
      </a>
    </>
  );
}

async function updateExecutionLink(endpoint: string, method: "POST" | "DELETE", body?: object) {
  const response = await fetch(endpoint, {
    method,
    ...(body
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
  if (!response.ok) await throwApiErrorResponse(response, "更新公开执行链接失败。");
  return response;
}
