"use client";
import { BatchSchedulingButton } from "./batch-scheduling-button";

import {
  Alert,
  Card,
  Descriptions,
  Empty,
  Form,
  InputNumber,
  Select,
  Statistic,
  Tag,
  Typography,
  Collapse,
} from "antd";
import { Clock3, ExternalLink, Play, RefreshCw, Square, UserRound } from "lucide-react";
import { useRef, useState } from "react";
import type {
  PublicSuiteBatch,
  PublicSuiteView,
  PublicSuiteTerminationConfirmation,
  StartPublicSuiteExecution,
} from "@autoforge/contracts";
import { CopyableText } from "./ui/copyable-text";
import {
  publicSuiteExecutionResultSchema,
  publicSuiteEnvironmentStateSchema,
  publicSuiteLinkParameters,
} from "@autoforge/contracts";
import { Button } from "./ui/button";
import { PublicSuiteTerminationDialog } from "./public-suite-termination-dialog";
import { ColorModeToggle } from "./color-mode-toggle";
import { DocumentationLink } from "./documentation-link";
import { JenkinsTaskGuide } from "./jenkins-task-guide";
import { useLoginDialog } from "./login-dialog-provider";
import { SessionLoginButton } from "./session-login-button";
import { useConcurrentModificationFeedback } from "./concurrent-modification-feedback";
import { usePublicSuite } from "./use-public-suite";
import { PublicSuiteEnvironment } from "./public-suite-environment";
import { ExecutionEnvironmentAddresses } from "./execution-environment-addresses";
import {
  ExecutionConcurrencyField,
  parseExecutionConcurrencyOverride,
} from "./execution-concurrency-field";
import { usePlatformNow } from "./platform-time";
import { ApiClientError, throwApiErrorResponse } from "@/lib/client-api";
import { createClientIdempotencyKey } from "@/lib/client-idempotency-key";
import { overlappingEnvironmentAddresses } from "@autoforge/domain";
import { formatPlatformDateTime } from "@/lib/platform-date-time";

export function PublicSuiteExecution({
  initial,
  baseUrl,
  currentUserId,
}: {
  initial: PublicSuiteView;
  currentUserId: string | null;
  baseUrl: string | undefined;
}) {
  const {
    view,
    error: refreshError,
    linkChanged,
    refresh,
    applyEnvironment,
  } = usePublicSuite(initial);
  const { session, openLogin } = useLoginDialog();
  const showConcurrentModification = useConcurrentModificationFeedback();
  const [mode, setMode] = useState<"immediate" | "delay">("immediate");
  const [delay, setDelay] = useState<number | null>(60);
  const [concurrency, setConcurrency] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [stop, setStop] = useState<PublicSuiteBatch | null>(null);
  const [progressPath, setProgressPath] = useState("");
  const [savingEnvironment, setSavingEnvironment] = useState(false);
  const environmentSaving = useRef(false);
  const [unconfirmedRequest, setUnconfirmedRequest] = useState(false);
  const startRequest = useRef<StartPublicSuiteExecution | null>(null);
  const submitting = useRef(false);
  const authenticated = session.status === "authenticated";
  const startActionLabel = mode === "delay" ? "开始倒计时" : "执行任务";
  const endpoint = `/api/v1/public/case-suites/${encodeURIComponent(view.suiteId)}`;
  const query = publicSuiteLinkParameters(view.publisher.id, view.alias);
  const requestedAddresses = view.environment.change?.addresses ?? view.environmentAddresses;
  const concurrencyOverride = parseExecutionConcurrencyOverride(concurrency);
  const environmentConflict = view.active.find(
    (batch) =>
      requestedAddresses.length === 0 ||
      batch.environmentAddresses.length === 0 ||
      overlappingEnvironmentAddresses(requestedAddresses, batch.environmentAddresses).length > 0,
  );

  async function changeEnvironment(addresses: string[] | null, revision: number) {
    if (submitting.current || environmentSaving.current) throw new Error("请等待当前操作完成。");
    environmentSaving.current = true;
    setSavingEnvironment(true);
    try {
      const response = await fetch(`${endpoint}/environment?${query}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ addresses, revision }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) await throwApiErrorResponse(response, "环境 IP 保存失败。");
      applyEnvironment(publicSuiteEnvironmentStateSchema.parse(await response.json()));
    } catch (cause) {
      if (cause instanceof ApiClientError && cause.status === 401) openLogin();
      await showConcurrentModification(cause);
      await refresh();
      throw cause;
    } finally {
      environmentSaving.current = false;
      setSavingEnvironment(false);
    }
  }

  async function start() {
    if (submitting.current || environmentSaving.current || !concurrencyOverride.success) return;
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      startRequest.current ??= {
        requestKey: createClientIdempotencyKey(),
        delaySeconds: mode === "delay" ? (delay ?? 0) : 0,
        environmentRevision: view.environment.revision,
        concurrency: concurrencyOverride.data,
      };
      const response = await fetch(`${endpoint}/executions?${query}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(startRequest.current),
      });
      if (!response.ok) await throwApiErrorResponse(response, "执行请求失败，请重试。");
      const result = publicSuiteExecutionResultSchema.parse(await response.json());
      setProgressPath(result.progressPath);
      startRequest.current = null;
      setConcurrency("");
      setUnconfirmedRequest(false);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "执行失败。");
      await showConcurrentModification(cause);
      if (cause instanceof ApiClientError && cause.status === 401) openLogin();
      // No request was submitted if key generation failed; recovery needs no status fetch.
      if (startRequest.current) await refresh();
      if (cause instanceof ApiClientError && cause.status >= 400 && cause.status < 500)
        startRequest.current = null;
      setUnconfirmedRequest(!!startRequest.current);
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }
  async function terminate(confirmation?: PublicSuiteTerminationConfirmation) {
    if (!stop || submitting.current || linkChanged) return;
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      const response = await fetch(
        `${endpoint}/executions/${encodeURIComponent(stop.id)}/terminate?${query}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(confirmation ? { confirmation } : {}),
        },
      );
      if (!response.ok) await throwApiErrorResponse(response, "终止请求失败，请重试。");
      setStop(null);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "终止失败。");
      if (cause instanceof ApiClientError && cause.status === 401) openLogin();
      if (cause instanceof ApiClientError && cause.code === "PUBLIC_SUITE_ALIAS_REVISION_CONFLICT")
        await refresh();
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }
  return (
    <main className="min-h-screen bg-background p-6 lg:p-8">
      <div className="mx-auto grid max-w-[1360px] min-w-0 gap-6">
        <header className="flex min-w-0 items-center justify-between gap-4 border-b border-border pb-5">
          <div>
            <span className="text-sm font-bold tracking-widest text-primary">AUTOFORGE</span>
            <span className="ml-3 border-l border-border pl-3 text-sm text-muted-foreground">
              任务公开执行
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            {authenticated ? (
              <Tag icon={<UserRound size={13} className="mr-1 inline" />}>已登录</Tag>
            ) : (
              <SessionLoginButton />
            )}
            <DocumentationLink topic="public-tasks" section="run-and-control" />
            <ColorModeToggle />
          </div>
        </header>
        <Card className="min-w-0" aria-label="任务摘要">
          <div className="flex min-w-0 items-start justify-between gap-6">
            <div className="min-w-0 flex-1">
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <Tag
                  color="blue"
                  className="max-w-full !whitespace-normal [overflow-wrap:anywhere]"
                >
                  {view.projectName} · {view.versionName}
                </Tag>
                <Tag
                  color={
                    !view.executable ? "warning" : view.active.length ? "processing" : "success"
                  }
                >
                  {!view.executable ? "暂不可执行" : view.active.length ? "执行中" : "可以执行"}
                </Tag>
              </div>
              <h1 className="m-0 text-2xl font-semibold leading-snug [overflow-wrap:anywhere]">
                {view.name}
              </h1>
              <Typography.Paragraph
                className="!mb-0 !mt-3 whitespace-pre-wrap !text-muted-foreground [overflow-wrap:anywhere]"
                ellipsis={{ rows: 3, expandable: true, symbol: "展开说明" }}
              >
                {view.description || "本任务未填写说明。"}
              </Typography.Paragraph>
            </div>
            <div className="grid max-w-[180px] shrink-0 gap-2 text-right text-sm">
              <span className="text-muted-foreground">链接分享人</span>
              <span className="break-all font-medium">{view.publisher.username}</span>
            </div>
          </div>
          <div className="mt-6 grid grid-cols-4 gap-6 border-t border-border pt-5">
            <Statistic title="用例总数" value={view.caseCount} />
            <Statistic title="任务默认并发" value={view.concurrency} />
            <Statistic
              title="重跑上限"
              value={view.unlimitedRetries ? "无限" : view.retryLimit}
              suffix={view.unlimitedRetries ? undefined : "次"}
            />
            <Statistic title="当前执行批次" value={view.active.length} suffix="个" />
          </div>
        </Card>
        {error || refreshError ? (
          <Alert
            type={linkChanged ? "warning" : "error"}
            showIcon
            title={linkChanged ? refreshError : error || refreshError}
            action={
              <Button
                type="button"
                variant="ghost"
                onClick={() => (linkChanged ? window.location.reload() : void refresh())}
              >
                {linkChanged ? "刷新链接" : "重试刷新"}
              </Button>
            }
          />
        ) : null}
        <section
          className="grid min-w-0 grid-cols-[minmax(0,1fr)_320px] items-start gap-6 min-[1440px]:grid-cols-[minmax(0,1fr)_360px]"
          aria-label="任务执行与控制"
        >
          <div className="grid min-w-0 gap-6">
            <Card
              title="当前执行"
              extra={
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  {linkChanged ? "链接已变更" : "每 5 秒自动刷新"}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label="刷新任务状态"
                    disabled={linkChanged}
                    onClick={() => void refresh()}
                  >
                    <RefreshCw size={15} />
                  </Button>
                </span>
              }
            >
              {view.active.length ? (
                <div className="@container grid gap-3">
                  {view.active.map((batch) => (
                    <ExecutionRow
                      key={batch.id}
                      batch={batch}
                      schedulingEndpoint={`${endpoint}/executions/${encodeURIComponent(batch.id)}/scheduling?${query}`}
                      onSchedulingChanged={refresh}
                      canStop={authenticated && !pending && !refreshError}
                      onStop={() => {
                        setError("");
                        setStop(batch);
                      }}
                    />
                  ))}
                </div>
              ) : (
                <Empty
                  className="!my-4"
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="当前没有执行中的批次"
                />
              )}
            </Card>
            <Card
              title="最近公开执行"
              extra={<span className="text-xs text-muted-foreground">保留展示最近 5 次</span>}
            >
              {view.recent.length ? (
                <div className="@container grid gap-3">
                  {view.recent.map((batch) => (
                    <ExecutionRow key={batch.id} batch={batch} />
                  ))}
                </div>
              ) : (
                <Empty
                  className="!my-4"
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="尚无公开执行记录"
                />
              )}
            </Card>
            <Collapse
              size="small"
              items={[
                {
                  key: "configuration",
                  label: "任务配置说明",
                  children: (
                    <Descriptions
                      column={1}
                      size="small"
                      items={[
                        {
                          key: "source",
                          label: "执行配置",
                          children: "使用任务最新保存的配置，并在拉起时固化快照",
                        },
                        {
                          key: "id",
                          label: "任务 ID",
                          children: (
                            <CopyableText
                              text={view.suiteId}
                              className="font-mono text-xs [overflow-wrap:anywhere]"
                            />
                          ),
                        },
                      ]}
                    />
                  ),
                },
              ]}
            />
          </div>
          <Card
            className="self-start"
            title={
              <span className="flex items-center gap-2">
                <Play size={17} />
                执行任务
              </span>
            }
          >
            <div className="grid gap-4">
              {view.active.length || !authenticated ? (
                <p className="m-0 text-sm leading-6 text-muted-foreground">
                  {view.active.length
                    ? "任务正在执行或等待启动，使用不重叠的环境 IP 可同时拉起新批次。"
                    : "登录后即可执行，无需额外项目权限。"}
                </p>
              ) : null}
              {!view.executable ? <Alert type="warning" title={view.unavailableReason} /> : null}
              <Form layout="vertical" className="grid gap-3">
                <Form.Item label="启动方式" className="!mb-0">
                  <Select
                    aria-label="启动方式"
                    virtual={false}
                    value={mode}
                    disabled={pending || unconfirmedRequest}
                    onChange={setMode}
                    options={[
                      { value: "immediate", label: "立即执行" },
                      { value: "delay", label: "倒计时执行" },
                    ]}
                  />
                </Form.Item>
                {mode === "delay" ? (
                  <Form.Item
                    label="倒计时（秒）"
                    extra="1 秒至 7 天，提交后由服务端计时，关闭页面仍会执行。"
                    className="!mb-0"
                  >
                    <InputNumber
                      aria-label="倒计时秒数"
                      min={1}
                      max={604800}
                      precision={0}
                      value={delay}
                      onChange={setDelay}
                      disabled={pending || unconfirmedRequest}
                      className="!w-full"
                    />
                  </Form.Item>
                ) : null}
                <ExecutionConcurrencyField
                  defaultConcurrency={view.concurrency}
                  value={concurrency}
                  invalid={!concurrencyOverride.success}
                  disabled={
                    !authenticated ||
                    pending ||
                    unconfirmedRequest ||
                    !view.executable ||
                    linkChanged
                  }
                  onChange={setConcurrency}
                />
              </Form>
              {authenticated ? (
                <Button
                  type="button"
                  variant="default"
                  aria-label={startActionLabel}
                  aria-busy={pending && !stop}
                  loading={pending && !stop}
                  disabled={
                    pending ||
                    savingEnvironment ||
                    !view.executable ||
                    (!unconfirmedRequest && !!environmentConflict) ||
                    !!refreshError ||
                    !concurrencyOverride.success ||
                    (mode === "delay" && (!delay || delay < 1 || delay > 604800))
                  }
                  onClick={() => void start()}
                >
                  <Play size={16} />
                  {startActionLabel}
                </Button>
              ) : (
                <SessionLoginButton label="登录后执行任务" />
              )}
              <PublicSuiteEnvironment
                addresses={requestedAddresses}
                disabled={
                  !authenticated ||
                  pending ||
                  savingEnvironment ||
                  !!refreshError ||
                  unconfirmedRequest
                }
                environment={view.environment}
                onChange={changeEnvironment}
              />
              {environmentConflict ? (
                <Alert
                  type="warning"
                  showIcon
                  title={`环境与批次 #${environmentConflict.sequenceNumber} 冲突`}
                  description={
                    requestedAddresses.length && environmentConflict.environmentAddresses.length
                      ? "环境 IP 有重叠，请修改本次环境 IP 后再执行。"
                      : "环境 IP 未配置，无法确认环境隔离，请等待当前批次结束。"
                  }
                />
              ) : null}
              <p className="m-0 text-xs leading-6 text-muted-foreground">
                执行记录会保存链接分享人和实际拉起人。终止操作也会记录操作人。
              </p>
              {progressPath ? (
                <a
                  href={progressPath}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-center gap-2 rounded-lg border border-primary p-3 font-semibold text-primary"
                >
                  <ExternalLink size={16} />
                  新标签页查看执行进展
                </a>
              ) : null}
            </div>
          </Card>
        </section>
        <JenkinsTaskGuide suiteId={view.suiteId} baseUrl={baseUrl} />
        <footer className="text-center text-xs leading-6 text-muted-foreground">
          AutoForge · 任务配置由平台维护 · 请仅向可信人员提供此执行入口
        </footer>
        {stop && !linkChanged ? (
          <PublicSuiteTerminationDialog
            key={stop.id}
            batch={stop}
            currentUserId={currentUserId}
            pending={pending}
            error={error}
            onClose={() => setStop(null)}
            onConfirm={(confirmation) => void terminate(confirmation)}
          />
        ) : null}
      </div>
    </main>
  );
}

function ExecutionRow({
  batch,
  canStop = false,
  onStop,
  schedulingEndpoint,
  onSchedulingChanged,
}: {
  batch: PublicSuiteBatch;
  canStop?: boolean;
  onStop?: () => void;
  schedulingEndpoint?: string;
  onSchedulingChanged?: () => Promise<void>;
}) {
  const active = ["queued", "dispatching", "scheduled", "running"].includes(batch.status);
  const now = usePlatformNow(active);
  const seconds = Math.max(0, Math.ceil((Date.parse(batch.scheduledFor) - now) / 1000));
  const label =
    batch.terminationRequestedAt && active
      ? "正在终止"
      : batch.pauseRequestedAt && active
        ? batch.status === "queued"
          ? "已暂停"
          : "暂停中"
        : seconds > 0 && active
          ? "倒计时"
          : {
              queued: "排队中",
              dispatching: "调度中",
              scheduled: "待领取",
              running: "执行中",
              succeeded: "执行完成",
              failed: "执行异常",
              cancelled: "已终止",
            }[batch.status];
  return (
    <article
      className="flex min-w-0 flex-col items-stretch gap-4 rounded-lg border border-border bg-muted p-4 @3xl:flex-row @3xl:items-center @3xl:justify-between"
      aria-label={`执行批次 ${batch.sequenceNumber}`}
    >
      <div className="grid min-w-0 flex-1 gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <strong>批次 #{batch.sequenceNumber}</strong>
          <Tag color={active ? "blue" : batch.status === "failed" ? "error" : "default"}>
            {label}
          </Tag>
          <span className="text-sm text-muted-foreground">
            {batch.totalRuns} 个用例 · 第 {batch.currentRound} 轮
          </span>
          {seconds > 0 && active && !batch.pauseRequestedAt ? (
            <span className="flex items-center gap-1 text-sm text-primary">
              <Clock3 size={14} />
              {seconds} 秒后启动
            </span>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
          <span>拉起人：{batch.requestedBy ?? "未记录"}</span>
          <span>分享人：{batch.publisher ?? "平台入口"}</span>
          {batch.terminatedBy ? <span>终止人：{batch.terminatedBy}</span> : null}
          <time title={batch.createdAt}>{formatPlatformDateTime(batch.createdAt)}</time>
        </div>
        {batch.environmentAddresses.length ? (
          <div className="grid min-w-0 gap-2">
            <span className="text-xs text-muted-foreground">本次执行环境 IP</span>
            <ExecutionEnvironmentAddresses addresses={batch.environmentAddresses} />
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-3">
        {batch.progressPath ? (
          <a
            href={batch.progressPath}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1 text-sm font-semibold text-primary"
          >
            <ExternalLink size={15} />
            查看进展
          </a>
        ) : (
          <span className="text-xs text-muted-foreground">平台发起的执行</span>
        )}
        {active && batch.publicExecution && onSchedulingChanged ? (
          <BatchSchedulingButton
            batch={{
              id: batch.id,
              ...(batch.pauseRequestedAt ? { pauseRequestedAt: batch.pauseRequestedAt } : {}),
              ...(batch.terminationRequestedAt
                ? { terminationRequestedAt: batch.terminationRequestedAt }
                : {}),
            }}
            {...(schedulingEndpoint ? { endpoint: schedulingEndpoint } : {})}
            onChanged={onSchedulingChanged}
            disabled={!canStop}
          />
        ) : null}
        {active && batch.publicExecution ? (
          <Button
            type="button"
            variant="destructive"
            disabled={!canStop || !!batch.terminationRequestedAt}
            onClick={onStop}
          >
            <Square size={14} />
            {batch.terminationRequestedAt ? "正在终止" : "终止执行"}
          </Button>
        ) : null}
      </div>
    </article>
  );
}
