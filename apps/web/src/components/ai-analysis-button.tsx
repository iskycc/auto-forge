"use client";
import {
  Alert,
  Button,
  Descriptions,
  Empty,
  Modal,
  Progress,
  Space,
  Table,
  Tag,
  Typography,
} from "antd";
import { RobotOutlined, PlusOutlined, MinusOutlined } from "@ant-design/icons";
import { useCallback, useEffect, useState, useRef } from "react";
import { aiBulkIssueMinimum, type AiAnalysisView } from "@autoforge/contracts";
import { readApiErrorMessage } from "@/lib/client-api";
import { createClientIdempotencyKey } from "@/lib/client-idempotency-key";
import {
  AI_ANALYSIS_REASON_LABEL,
  AI_ANALYSIS_RESULT_LABEL,
  splitAiAnalysisConclusion,
} from "@/lib/ai-analysis-presentation";

type AnalysisResultView = {
  job: Pick<
    AiAnalysisView["job"],
    "status" | "acceptingFinalResults" | "total" | "prepared" | "completed" | "failed"
  > &
    Partial<Pick<AiAnalysisView["job"], "id" | "reason" | "strategy" | "classificationReviewed">>;
  items: (Pick<AiAnalysisView["items"][number], "id" | "displayName" | "status" | "conclusion"> &
    Partial<Pick<AiAnalysisView["items"][number], "reason">>)[];
  nextCursor?: string;
};

const ACTIVE = new Set(["queued", "preparing", "analyzing", "summarizing"]);
const LABELS: Record<string, string> = {
  queued: "等待分配",
  preparing: "准备清单",
  analyzing: "正在分析",
  summarizing: "分组汇总",
  completed: "分析完成",
  partial: "部分完成",
  failed: "分析失败",
  cancelled: "已取消",
  collecting: "采集证据",
  ready: "等待分析",
  retry_wait: "退避重试",
  group_ready: "等待同栈分析",
  publishing: "回填组内建议",
  running: "正在分析",
};
export function AiAnalysisButton({
  batchId,
  attemptId,
  compact = false,
  iconOnly = false,
  waitForAutomatic = false,
  shareQuery = "",
}: {
  batchId: string;
  attemptId?: string;
  compact?: boolean;
  iconOnly?: boolean;
  waitForAutomatic?: boolean;
  shareQuery?: string;
}) {
  const readOnly = Boolean(shareQuery);
  const [open, setOpen] = useState(false);
  const requestEpoch = useRef(0);
  const pendingRequestKey = useRef<string | undefined>(undefined);
  const [view, setView] = useState<AnalysisResultView | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [cursor, setCursor] = useState("");
  const [previous, setPrevious] = useState<string[]>([]);
  const jobStatus = view?.job.status;
  const read = useCallback(
    async (signal?: AbortSignal) => {
      const epoch = requestEpoch.current;
      const parameters = new URLSearchParams({
        batchId,
        limit: "10",
        ...(attemptId ? { attemptId } : {}),
        ...(cursor ? { after: cursor } : {}),
      });
      for (const [key, value] of new URLSearchParams(shareQuery)) parameters.set(key, value);
      const response = await fetch(`/api/v1/ai-analysis?${parameters}`, {
        cache: "no-store",
        ...(signal ? { signal } : {}),
      });
      if (!response.ok)
        throw new Error((await readApiErrorMessage(response, "读取 AI 初析失败。"))!);
      const next = (await response.json()) as AnalysisResultView | null;
      if (epoch === requestEpoch.current) setView(next);
      return next;
    },
    [batchId, attemptId, cursor, shareQuery],
  );
  async function create() {
    requestEpoch.current += 1;
    setPending(true);
    setError("");
    try {
      const response = await fetch("/api/v1/ai-analysis", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          batchId,
          ...(attemptId ? { attemptId } : {}),
          requestKey:
            pendingRequestKey.current ?? (pendingRequestKey.current = createClientIdempotencyKey()),
        }),
      });
      if (!response.ok)
        throw new Error((await readApiErrorMessage(response, "发起 AI 初析失败。"))!);
      const accepted = (await response.json()) as AiAnalysisView["job"];
      pendingRequestKey.current = undefined;
      setView({ job: accepted, items: [] });
      setCursor("");
      setPrevious([]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "发起失败。");
    } finally {
      setPending(false);
    }
  }
  async function show() {
    setOpen(true);
    setError("");
    setPending(true);
    try {
      const existing = await read();
      if (!existing && !waitForAutomatic && !readOnly) await create();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取失败。");
    } finally {
      setPending(false);
    }
  }
  useEffect(() => {
    if (open)
      void read().catch((cause) => setError(cause instanceof Error ? cause.message : "读取失败。"));
  }, [open, read]);
  useEffect(() => {
    if (!open || (!ACTIVE.has(jobStatus ?? "") && !(waitForAutomatic && !jobStatus))) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        if (document.visibilityState === "visible") await read(controller.signal);
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : "进度更新失败。");
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 2000);
      }
    };
    timer = setTimeout(() => void poll(), 2000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open, jobStatus, read, waitForAutomatic]);
  const job = view?.job;
  const rows = view?.items.map((item) => ({
    ...item,
    analysis: splitAiAnalysisConclusion(item.conclusion),
  }));
  async function cancel() {
    if (readOnly || !job?.id) return;
    setPending(true);
    try {
      const response = await fetch("/api/v1/ai-analysis", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ batchId, jobId: job.id }),
      });
      if (!response.ok) throw new Error((await readApiErrorMessage(response, "取消初析失败。"))!);
      await read();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "取消失败。");
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <Button
        aria-label="AI 初步分析"
        size="middle"
        style={compact ? { paddingInline: 8 } : undefined}
        icon={<RobotOutlined />}
        onClick={() => void show()}
      >
        {iconOnly ? null : "AI 初步分析"}
      </Button>
      <Modal
        open={open}
        title={attemptId ? "用例 AI 初步分析" : "批次 AI 初步分析"}
        onCancel={() => setOpen(false)}
        width={920}
        footer={
          <div className="flex flex-wrap items-center justify-between gap-3">
            {view ? (
              <Space wrap>
                <Button
                  disabled={!previous.length}
                  onClick={() => {
                    setCursor(previous.at(-1) ?? "");
                    setPrevious((current) => current.slice(0, -1));
                  }}
                >
                  上一页
                </Button>
                <Button
                  disabled={!view.nextCursor}
                  onClick={() => {
                    setPrevious((current) => [...current, cursor]);
                    setCursor(view.nextCursor ?? "");
                  }}
                >
                  下一页
                </Button>
                <Button onClick={() => void read().catch((cause) => setError(String(cause)))}>
                  刷新进度
                </Button>
              </Space>
            ) : (
              <span />
            )}
            <Space wrap>
              {readOnly ? null : job && ACTIVE.has(job.status) ? (
                <Button onClick={() => void cancel()} loading={pending}>
                  取消分析
                </Button>
              ) : (
                <Button
                  type="primary"
                  onClick={() => void create()}
                  loading={pending}
                  disabled={waitForAutomatic}
                >
                  重新分析
                </Button>
              )}
              <Button onClick={() => setOpen(false)}>关闭</Button>
            </Space>
          </div>
        }
        styles={{ body: { maxHeight: "65vh", overflowY: "auto" } }}
      >
        <Space orientation="vertical" size="middle" style={{ width: "100%", minWidth: 0 }}>
          <Alert
            type="info"
            showIcon
            title="初步建议，待人工确认"
            description={
              job?.acceptingFinalResults && ACTIVE.has(job.status)
                ? "末轮结果持续接收中，统计仅含已结束的未通过用例；剩余用例继续执行，完成后自动加入。页面关闭不影响后台分析，资源紧张时会自动退避。"
                : "模型仅能读取证据并提交 AI 结论。页面关闭不影响后台工作；等待限流或平台资源时会自动退避。"
            }
          />
          <Typography.Text type="secondary">
            {attemptId
              ? "单例分析清理颜色后的 stdout 全文；超过 50,000 字符时取末尾 25,000 字符，并补齐首行。按上下文分片累计分析，给出分类、原因与依据。"
              : job?.strategy === "stack_groups_v2"
                ? "这份历史作业按原有堆栈组分析。重新分析可使用两阶段分类。"
                : job?.strategy === "stack_refinement_v3"
                  ? "本作业按相同堆栈分组并逐例复核。重新分析可使用跨堆栈归并。"
                  : `根据故障机制归并不同堆栈。候选组累计至少 ${aiBulkIssueMinimum(job?.strategy)} 例时逐例复核 stdout，复核后达到同一门槛的同因用例共享结论。`}
          </Typography.Text>
          {error ? <Alert type="error" title={error} showIcon /> : null}
          {job?.reason ? <Alert type="warning" title={job.reason} showIcon /> : null}
          {job ? (
            <>
              <Space wrap>
                <Tag
                  color={
                    job.status === "completed"
                      ? "success"
                      : job.status === "partial"
                        ? "warning"
                        : "processing"
                  }
                >
                  {job.acceptingFinalResults && job.status === "queued"
                    ? "等待末轮结果"
                    : (LABELS[job.status] ?? job.status)}
                </Tag>
                <Typography.Text>
                  处理 {job.completed} / {job.total} · 已采集 {job.prepared} · 异常或证据不足{" "}
                  {job.failed}
                  {job.classificationReviewed !== undefined
                    ? ` · 组内已复核 ${job.classificationReviewed}`
                    : null}
                </Typography.Text>
              </Space>
              <Progress
                percent={
                  job.total ? Math.min(100, Math.round((job.completed / job.total) * 100)) : 0
                }
                status={ACTIVE.has(job.status) ? "active" : "normal"}
              />
              <Table
                size="small"
                rowKey="id"
                loading={pending}
                dataSource={rows ?? []}
                pagination={false}
                tableLayout="fixed"
                scroll={{ x: 700 }}
                expandable={{
                  expandIcon: ({ expanded, onExpand, record }) => (
                    <Button
                      type="text"
                      size="middle"
                      aria-label={expanded ? "收起完整初析" : "查看完整初析"}
                      icon={expanded ? <MinusOutlined /> : <PlusOutlined />}
                      onClick={(event) => onExpand(record, event)}
                    />
                  ),
                  expandedRowRender: (item) =>
                    item.analysis.result ? (
                      <Descriptions
                        column={1}
                        size="small"
                        items={[
                          {
                            key: "result",
                            label: AI_ANALYSIS_RESULT_LABEL,
                            children: <AnalysisText value={item.analysis.result} />,
                          },
                          {
                            key: "reason",
                            label: AI_ANALYSIS_REASON_LABEL,
                            children: <AnalysisText value={item.analysis.reason || "—"} />,
                          },
                        ]}
                      />
                    ) : (
                      <AnalysisText value={item.reason ?? "正在后台准备详细证据。"} />
                    ),
                }}
                columns={[
                  { title: "用例", dataIndex: "displayName", width: 200, ellipsis: true },
                  {
                    title: "进度",
                    dataIndex: "status",
                    width: 112,
                    render: (value: string) => <Tag>{LABELS[value] ?? value}</Tag>,
                  },
                  {
                    title: AI_ANALYSIS_RESULT_LABEL,
                    width: 202,
                    render: (_, item) => (
                      <AnalysisText value={item.analysis.result || "—"} preview />
                    ),
                  },
                  {
                    title: AI_ANALYSIS_REASON_LABEL,
                    render: (_, item) => (
                      <AnalysisText value={item.analysis.reason || "—"} preview />
                    ),
                  },
                ]}
              />
            </>
          ) : (
            <Empty
              description={
                pending
                  ? "正在读取初析记录…"
                  : waitForAutomatic
                    ? "进入末轮后，后台将自动接收已结束的未通过用例。"
                    : "尚无初析记录"
              }
            />
          )}
        </Space>
      </Modal>
    </>
  );
}

function AnalysisText({ value, preview = false }: { value: string; preview?: boolean }) {
  return (
    <Typography.Paragraph
      ellipsis={preview ? { rows: 2, tooltip: value } : false}
      style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}
    >
      {value}
    </Typography.Paragraph>
  );
}
