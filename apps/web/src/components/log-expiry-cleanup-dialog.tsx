"use client";

import { Alert, Button, Flex, Modal, Skeleton, Tag, Typography } from "antd";
import { useEffect, useState } from "react";
import type { LogDatabase, LogExpiryCleanup } from "@autoforge/contracts";
import { readApiError } from "@/lib/client-api";
import { formatLocalDateTime } from "@/lib/run-batch-presentation";

const statusLabel: Record<LogExpiryCleanup["status"], string> = {
  queued: "等待清理",
  running: "正在清理",
  completed: "清理完成",
  failed: "清理失败",
};

export function LogExpiryCleanupDialog({
  database,
  onClose,
}: {
  database: LogDatabase;
  onClose(): void;
}) {
  const url = `/api/v1/settings/log-databases/${encodeURIComponent(database.id)}/expiry-cleanup`;
  const [cleanup, setCleanup] = useState<LogExpiryCleanup | null>();
  const [requesting, setRequesting] = useState(false);
  const [refreshGeneration, setRefreshGeneration] = useState(0);
  const [error, setError] = useState("");
  const active = cleanup?.status === "queued" || cleanup?.status === "running";

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const response = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw await readApiError(response, "读取日志清理状态失败。");
        const { cleanup: current } = (await response.json()) as {
          cleanup: LogExpiryCleanup | null;
        };
        if (controller.signal.aborted) return;
        setCleanup(current);
        if (current?.status === "queued" || current?.status === "running")
          timer = setTimeout(() => void refresh(), 3_000);
      } catch (cause) {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : "读取日志清理状态失败。");
          timer = setTimeout(() => void refresh(), 5_000);
        }
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [url, refreshGeneration]);

  async function start() {
    setRequesting(true);
    setError("");
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmed: true }),
      });
      if (!response.ok) throw await readApiError(response, "提交日志清理失败。");
      const result = (await response.json()) as { cleanup: LogExpiryCleanup };
      setCleanup(result.cleanup);
      setRefreshGeneration((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "提交日志清理失败。");
    } finally {
      setRequesting(false);
    }
  }

  return (
    <Modal
      open
      title="清理过期日志"
      width={560}
      onCancel={onClose}
      closable={!requesting}
      maskClosable={false}
      footer={[
        <Button key="close" disabled={requesting} onClick={onClose}>
          关闭
        </Button>,
        <Button
          key="start"
          type="primary"
          danger
          loading={requesting}
          disabled={cleanup === undefined || active}
          onClick={() => void start()}
        >
          {cleanup?.status === "failed" ? "重试清理" : "确认清理"}
        </Button>,
      ]}
    >
      <Flex vertical gap="middle">
        <Typography.Text strong className="break-words">
          {database.name}
        </Typography.Text>
        <Alert
          type="warning"
          showIcon
          title="保留最近三个月的日志及每个用例最后完成轮次的日志"
          description="只清理此日志库中已结束批次的较早轮次日志。被取消的轮次以前一次实际完成为准。提交后在后台分批处理，清理不能撤销。"
        />
        {error ? <Alert type="error" showIcon title={error} /> : null}
        {cleanup === undefined && !error ? <Skeleton active paragraph={{ rows: 1 }} /> : null}
        {cleanup ? (
          <Flex vertical gap="small" role="status" aria-label="日志清理进度">
            <Flex align="center" gap="small" wrap>
              <Tag
                color={cleanup.status === "failed" ? "error" : active ? "processing" : "success"}
              >
                {statusLabel[cleanup.status]}
              </Tag>
              <Typography.Text>
                已检查 {cleanup.checkedBatches.toLocaleString()} 个库内批次
              </Typography.Text>
            </Flex>
            <Typography.Text type="secondary">
              过期界线 {formatLocalDateTime(cleanup.cutoffAt, "Asia/Shanghai")}（北京时间）
            </Typography.Text>
            {active ? (
              <Typography.Text type="secondary">关闭弹窗后，后台任务会继续运行。</Typography.Text>
            ) : null}
            {cleanup.error ? <Alert type="error" showIcon title={cleanup.error} /> : null}
          </Flex>
        ) : null}
      </Flex>
    </Modal>
  );
}
