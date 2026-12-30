"use client";
import { authenticationDestination, loginPath } from "@/lib/authentication-return-path";
import { cn } from "@/lib/utils";
import { uiPatterns } from "@/components/ui/patterns";

import { readModelStatusSchema, type ReadModelStatus } from "@autoforge/contracts";
import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { Button } from "./ui";
import { Progress } from "./ui/progress";
import { useToast } from "./ui-feedback";
import { formatPlatformDateTime } from "@/lib/platform-date-time";
import { requestReadModelRefresh } from "@/lib/read-model-refresh";

const deferredRefreshCheckMs = 250;

export function ReadModelStatusBar({
  snapshots: initialSnapshots,
  onRefresh,
  inspectionEnabled = true,
  visibilityRef,
  qualitySections,
}: {
  snapshots: ReadModelStatus[];
  onRefresh?: () => void;
  inspectionEnabled?: boolean;
  visibilityRef?: RefObject<HTMLDivElement | null>;
  qualitySections?: Array<{ id: string; label: string }>;
}) {
  const [snapshots, setSnapshots] = useState(initialSnapshots);
  const [previousSnapshots, setPreviousSnapshots] = useState(initialSnapshots);
  if (previousSnapshots !== initialSnapshots) {
    setPreviousSnapshots(initialSnapshots);
    setSnapshots(initialSnapshots);
  }
  const ownContainer = useRef<HTMLDivElement>(null);
  const container = visibilityRef ?? ownContainer;
  const notifiedSignature = useRef<string | undefined>(undefined);
  const router = useRouter();
  const toast = useToast();
  const [refreshing, setRefreshing] = useState(false);
  const [offline, setOffline] = useState(false);
  const signature = initialSnapshots
    .map((snapshot) => notificationSignature(snapshot, Boolean(qualitySections)))
    .join(",");
  const receivedSignature = snapshots
    .map((snapshot) => notificationSignature(snapshot, Boolean(qualitySections)))
    .join(",");
  const ids = snapshots.map((snapshot) => snapshot.id).join(",");
  const pending = initialSnapshots.some((snapshot) => snapshot.generation === null);
  const updating = snapshots.some(
    (snapshot) => snapshot.state === "pending" || snapshot.state === "stale",
  );
  const failed = snapshots.some((snapshot) => snapshot.state === "failed");
  const generatedAt = initialSnapshots
    .flatMap((snapshot) => (snapshot.generatedAt ? [snapshot.generatedAt] : []))
    .sort()[0];

  useEffect(() => {
    if (!ids || !inspectionEnabled) return;
    const controller = new AbortController();
    let running = false;
    async function inspect() {
      if (
        running ||
        document.visibilityState !== "visible" ||
        !container.current?.getClientRects().length
      )
        return;
      running = true;
      try {
        const response = await fetch(`/api/v1/read-models/status?ids=${encodeURIComponent(ids)}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (response.status === 401) {
          window.location.replace(
            loginPath(authenticationDestination(new URL(window.location.href))),
          );
          return;
        }
        if (response.status === 403 || response.status === 404) {
          router.refresh();
          return;
        }
        if (!response.ok) throw new Error("无法读取更新状态。");
        const received = readModelStatusSchema
          .array()
          .parse(((await response.json()) as { items: unknown }).items);
        setOffline(false);
        setSnapshots(received);
      } catch {
        if (!controller.signal.aborted) setOffline(true);
      } finally {
        running = false;
      }
    }
    const timer = setInterval(() => void inspect(), updating && !offline ? 1_000 : 30_000);
    const initial = setTimeout(() => void inspect(), 0);
    document.addEventListener("visibilitychange", inspect);
    return () => {
      controller.abort();
      clearInterval(timer);
      clearTimeout(initial);
      document.removeEventListener("visibilitychange", inspect);
    };
  }, [ids, updating, offline, router, inspectionEnabled, container]);

  useEffect(() => {
    if (receivedSignature === signature || receivedSignature === notifiedSignature.current) return;
    let deferredRefresh: ReturnType<typeof setTimeout> | undefined;
    function applyReceivedSnapshot() {
      if (
        document.visibilityState !== "visible" ||
        !container.current?.getClientRects().length ||
        document.querySelector('[aria-modal="true"]:is([role="dialog"], [role="alertdialog"])')
      ) {
        // Modal exit motion can outlive the ready response. Retry only the local
        // visibility check, without waiting for or increasing database polling.
        deferredRefresh = setTimeout(applyReceivedSnapshot, deferredRefreshCheckMs);
        return;
      }
      notifiedSignature.current = receivedSignature;
      if (onRefresh) onRefresh();
      else router.refresh();
    }
    applyReceivedSnapshot();
    return () => clearTimeout(deferredRefresh);
  }, [receivedSignature, signature, onRefresh, router, container]);

  async function refresh() {
    setRefreshing(true);
    try {
      await requestReadModelRefresh(
        snapshots.map((snapshot) => snapshot.id),
        AbortSignal.timeout(15_000),
      );
      toast.info("已请求后台更新，当前内容仍可继续查看。");
      if (onRefresh) onRefresh();
      // Explicit refresh also reloads task metadata outside the directory projection.
      router.refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "请求更新失败。");
    } finally {
      setRefreshing(false);
    }
  }

  if (!snapshots.length) return null;
  const refreshButton = (
    <Button disabled={refreshing} onClick={() => void refresh()} type="button">
      <RefreshCw size={14} />
      刷新数据
    </Button>
  );

  if (qualitySections) {
    const available = snapshots.filter((snapshot) => snapshot.generation !== null).length;
    return (
      <div
        className="read-model-status min-w-0 flex flex-col gap-3 text-sm text-muted-foreground"
        ref={container}
      >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <span aria-live="polite">
            {offline
              ? "连接暂时不可用，保留已加载的数据。"
              : `已显示 ${available}/${qualitySections.length} 个区域 · ${updating ? "正在后台分批更新" : failed ? "部分区域更新失败，可重试" : "按需手动更新"}`}
          </span>
          {refreshButton}
        </div>
        <div className="grid min-w-0 grid-cols-3 gap-2" aria-label="质量洞察生成进度">
          {qualitySections.map((section) => (
            <QualitySectionProgress
              key={section.id}
              label={section.label}
              snapshot={snapshots.find((snapshot) => snapshot.id === section.id)}
            />
          ))}
        </div>
      </div>
    );
  }
  return (
    <div
      className={cn("read-model-status", readModelStatusStyles["read-model-status"])}
      ref={container}
    >
      <span aria-live="polite">
        {offline
          ? "连接暂时不可用，保留已加载的数据。"
          : failed
            ? "后台更新暂未完成，可稍后重试。"
            : pending
              ? "正在后台准备数据，完成后会自动显示。"
              : generatedAt
                ? `数据更新于 ${formatPlatformDateTime(generatedAt)} · 后台自动更新`
                : "后台自动更新"}
      </span>
      {refreshButton}
    </div>
  );
}

function notificationSignature(snapshot: ReadModelStatus, includeFailure: boolean): string {
  return `${snapshot.id}:${snapshot.generation ?? ""}${includeFailure && snapshot.state === "failed" ? ":failed" : ""}`;
}

function QualitySectionProgress({
  label,
  snapshot,
}: {
  label: string;
  snapshot?: ReadModelStatus | undefined;
}) {
  const progress = snapshot?.progress;
  const preparingIndexes = progress?.phase === "indexes";
  const status = progress
    ? preparingIndexes
      ? "准备统计索引"
      : progress.phase === "duration"
        ? "计算耗时分位数"
        : "分批统计中"
    : snapshot?.state === "failed"
      ? "更新失败"
      : snapshot?.state === "ready"
        ? "已生成"
        : snapshot?.generation
          ? "排队更新"
          : "等待生成";
  return (
    <div
      className="flex min-h-[84px] min-w-0 flex-col justify-center rounded-lg border border-solid border-border bg-muted/30 px-3 py-2"
      aria-label={`${label}更新状态`}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <span className="font-medium text-foreground">{label}</span>
        <span
          className={
            snapshot?.state === "failed"
              ? "text-destructive"
              : snapshot?.state === "ready"
                ? "text-success"
                : "text-info"
          }
        >
          {status}
        </span>
      </div>
      {progress ? (
        <>
          <div className="mt-1 break-words tabular-nums" aria-live="polite">
            {preparingIndexes
              ? `已就绪 ${progress.matched} / ${progress.total ?? progress.matched} 个索引`
              : `已扫描 ${progress.scanned.toLocaleString("zh-CN")} 条 · 纳入 ${progress.matched.toLocaleString("zh-CN")} 条`}
          </div>
          <Progress
            className="mt-1"
            aria-label={`${label}扫描进度`}
            value={progress.total === undefined ? null : progress.matched}
            max={progress.total || 100}
          />
        </>
      ) : null}
      <div className="mt-1 break-words tabular-nums">
        {snapshot?.generatedAt
          ? `数据更新于 ${formatPlatformDateTime(snapshot.generatedAt)}`
          : "准备完成后自动显示"}
      </div>
    </div>
  );
}

export function ReadModelPendingPage({
  title,
  snapshots,
}: {
  title: string;
  snapshots: ReadModelStatus[];
}) {
  return (
    <div className={cn("page-stack", uiPatterns["page-stack"])}>
      <section className={cn("page-hero", uiPatterns["page-hero"])}>
        <div>
          <h1>{title}</h1>
          <p>首次准备当前范围的数据。完成后会自动显示，再次访问将复用已保存的结果。</p>
        </div>
      </section>
      <ReadModelStatusBar snapshots={snapshots} />
    </div>
  );
}

const readModelStatusStyles = {
  "read-model-status":
    "flex items-center justify-between gap-3 text-muted-foreground text-sm [margin-block-end:12px] [&_>_.ui-button]:shrink-0",
} as const;
