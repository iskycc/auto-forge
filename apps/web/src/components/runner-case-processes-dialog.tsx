"use client";

import { useEffect, useState } from "react";
import { Alert, Empty, Skeleton, Table, Tag, type TableColumnsType } from "antd";
import { Cpu, RefreshCw } from "lucide-react";
import { runnerCaseProcessesViewSchema, type RunnerCaseProcessesView } from "@autoforge/contracts";
import { readApiError } from "@/lib/client-api";
import { formatPlatformDateTime } from "@/lib/platform-date-time";
import { formatArtifactBytes } from "@/lib/run-batch-presentation";
import { ActionDialog } from "./action-dialog";
import { Button } from "./ui";

const REFRESH_INTERVAL_MS = 25_000;
type ProcessRow = RunnerCaseProcessesView["processes"][number];

const columns: TableColumnsType<ProcessRow> = [
  {
    title: "用例",
    key: "case",
    render: (_, row) => (
      <div className="grid min-w-0 gap-1">
        <strong className="truncate" title={row.caseName}>
          {row.caseName}
        </strong>
        <span className="truncate text-xs text-muted-foreground" title={row.className}>
          {row.className}
        </span>
        <a
          className="truncate text-xs text-primary-text"
          href={`/run-batches/${encodeURIComponent(row.batchId)}`}
          title={row.batchName}
        >
          {row.batchName} · {row.round === 1 ? "初始轮次" : `第 ${row.round - 1} 轮重跑`}
        </a>
      </div>
    ),
  },
  {
    title: "PID",
    dataIndex: "processId",
    width: 80,
    render: (pid: number | undefined) => pid ?? "—",
  },
  {
    title: "平均 CPU",
    width: 120,
    align: "right",
    render: (_, row) => (row.state === "sampled" ? `${row.averageCpuPercent.toFixed(1)}%` : "—"),
    sorter: (left, right) =>
      (left.state === "sampled" ? left.averageCpuPercent : -1) -
      (right.state === "sampled" ? right.averageCpuPercent : -1),
  },
  {
    title: "平均内存",
    width: 130,
    align: "right",
    render: (_, row) =>
      row.state === "sampled" ? formatArtifactBytes(row.averageResidentBytes) : "—",
    sorter: (left, right) =>
      (left.state === "sampled" ? left.averageResidentBytes : -1) -
      (right.state === "sampled" ? right.averageResidentBytes : -1),
  },
  {
    title: "采样",
    width: 156,
    render: (_, row) =>
      row.state === "sampled" ? (
        <div className="grid gap-1">
          <span>{row.sampleCount} 次</span>
          <time
            className="text-xs text-muted-foreground"
            dateTime={row.sampledAt}
            title={row.sampledAt}
          >
            {formatPlatformDateTime(row.sampledAt)}
          </time>
        </div>
      ) : (
        <Tag>{row.state === "waiting" ? "等待首采" : "无法采样"}</Tag>
      ),
  },
];

export function RunnerCaseProcessesButton({
  runnerId,
  runnerName,
}: {
  runnerId: string;
  runnerName: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        size="compact"
        onClick={() => setOpen(true)}
        aria-label={`查看 ${runnerName} 的用例进程`}
      >
        <Cpu size={14} aria-hidden="true" /> 用例进程
      </Button>
      {open ? (
        <RunnerCaseProcessesDialog
          runnerId={runnerId}
          runnerName={runnerName}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function RunnerCaseProcessesDialog({
  runnerId,
  runnerName,
  onClose,
}: {
  runnerId: string;
  runnerName: string;
  onClose(): void;
}) {
  const [snapshot, setSnapshot] = useState<RunnerCaseProcessesView>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let refresh: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      setLoading(true);
      try {
        const response = await fetch(
          `/api/v1/runners/${encodeURIComponent(runnerId)}/case-processes`,
          {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
          },
        );
        const failure = await readApiError(response, "读取用例进程失败，请稍后重试。");
        if (failure) throw failure;
        const result = runnerCaseProcessesViewSchema.parse(await response.json());
        if (controller.signal.aborted) return;
        setSnapshot(result);
        setError("");
      } catch (cause) {
        if (controller.signal.aborted) return;
        setSnapshot(undefined);
        setError(
          cause instanceof Error && cause.name !== "TimeoutError" && cause.name !== "ZodError"
            ? cause.message
            : "读取用例进程失败，请稍后重试。",
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          refresh = setTimeout(() => void load(), REFRESH_INTERVAL_MS);
        }
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(refresh);
    };
  }, [runnerId, revision]);

  return (
    <ActionDialog
      open
      title={`${runnerName} · 用例进程`}
      description="启动后 5 秒首采，之后每 25 秒采样。CPU 以单核为 100%，内存为常驻内存平均值。"
      className="w-[min(920px,calc(100vw-3rem))]"
      onClose={onClose}
    >
      <div className="grid min-w-0 gap-4" aria-busy={loading}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {snapshot?.state === "ready" ? <Tag>{snapshot.processes.length} 个可见进程</Tag> : null}
            {snapshot?.observedAt ? (
              <time className="text-xs text-muted-foreground" dateTime={snapshot.observedAt}>
                最近上报 {formatPlatformDateTime(snapshot.observedAt)}
              </time>
            ) : null}
          </div>
          <Button
            type="button"
            variant="secondary"
            loading={loading}
            onClick={() => setRevision((value) => value + 1)}
          >
            <RefreshCw size={14} aria-hidden="true" /> 刷新进程
          </Button>
        </div>
        {error ? <Alert type="error" showIcon title={error} /> : null}
        {snapshot?.state === "awaiting-report" ? (
          <Alert
            type="info"
            showIcon
            title="尚未收到进程指标"
            description="请确认执行节点已经升级 Runner Agent，并等待下一次心跳。"
          />
        ) : snapshot?.state === "offline" ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="执行节点当前不可用" />
        ) : snapshot ? (
          <Table
            aria-label="正在执行的用例进程"
            className="tabular-nums"
            rowKey="attemptId"
            size="small"
            tableLayout="fixed"
            columns={columns}
            dataSource={snapshot.processes}
            pagination={false}
            locale={{
              emptyText: (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="当前没有可查看的用例进程"
                />
              ),
            }}
          />
        ) : loading && !error ? (
          <Skeleton active paragraph={{ rows: 4 }} />
        ) : null}
      </div>
    </ActionDialog>
  );
}
