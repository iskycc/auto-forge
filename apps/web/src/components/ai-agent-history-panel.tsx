"use client";

import { Alert, Button, Card, Flex, Form, Input, Table, Tag, Typography } from "antd";
import { useEffect, useState } from "react";
import {
  aiAgentHistoryPageSchema,
  type AiAgentHistoryPage,
  type AiAgentRequestPhase,
} from "@autoforge/contracts";
import { readApiError } from "@/lib/client-api";
import { formatPlatformDateTime } from "@/lib/platform-date-time";

type RecordItem = AiAgentHistoryPage["items"][number];
type HistoryFilter = { username: string; cursors: string[] };
type HistoryLoad = { filter: HistoryFilter } & ({ page: AiAgentHistoryPage } | { error: string });

const phases: Record<AiAgentRequestPhase, { label: string; color: string }> = {
  queued: { label: "已排队", color: "default" },
  action: { label: "处理中", color: "processing" },
  waiting: { label: "待确认指令", color: "processing" },
  callback: { label: "待返回", color: "warning" },
  delivered: { label: "已回调", color: "success" },
  delivery_failed: { label: "回调失败", color: "error" },
};

export function AiAgentHistoryPanel() {
  const [filter, setFilter] = useState<HistoryFilter>({ username: "", cursors: [] });
  const [loaded, setLoaded] = useState<HistoryLoad>();
  const [expandedId, setExpandedId] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams();
    const cursor = filter.cursors.at(-1);
    if (cursor) query.set("cursor", cursor);
    if (filter.username) query.set("username", filter.username);

    async function readPage() {
      try {
        const response = await fetch(`/api/v1/ai-agent/history?${query}`, {
          signal: controller.signal,
        });
        if (!response.ok) throw await readApiError(response, "读取调用记录失败。");
        const page = aiAgentHistoryPageSchema.parse(await response.json());
        if (!controller.signal.aborted) setLoaded({ filter, page });
      } catch (error) {
        if (!controller.signal.aborted)
          setLoaded({
            filter,
            error: error instanceof Error ? error.message : "读取调用记录失败。",
          });
      }
    }
    void readPage();
    return () => controller.abort();
  }, [filter]);

  const current = loaded?.filter === filter ? loaded : undefined;
  const page = current && "page" in current ? current.page : undefined;
  const nextCursor = page?.nextCursor;
  const error = current && "error" in current ? current.error : undefined;

  return (
    <Card title="调用记录" role="region" aria-label="调用记录" className="min-w-0">
      <Flex vertical gap="middle" className="min-w-0">
        <Flex justify="space-between" align="center" wrap gap="small">
          <Form<{ username?: string }>
            onFinish={({ username }) =>
              setFilter({ username: username?.trim() ?? "", cursors: [] })
            }
            className="flex min-w-0 items-center gap-2"
          >
            <Form.Item name="username" noStyle>
              <Input
                aria-label="调用者用户名"
                placeholder="输入完整用户名"
                maxLength={256}
                className="w-56 min-w-0"
              />
            </Form.Item>
            <Button htmlType="submit" type="primary">
              筛选
            </Button>
          </Form>
          <Button onClick={() => setFilter({ ...filter })} disabled={!current}>
            刷新
          </Button>
        </Flex>
        {error ? <Alert type="error" showIcon title={error} /> : null}
        <Table<RecordItem>
          rowKey="id"
          size="small"
          dataSource={page?.items ?? []}
          loading={!current}
          pagination={false}
          tableLayout="fixed"
          locale={{ emptyText: current ? "暂无匹配的调用记录" : "正在加载调用记录" }}
          expandable={{
            showExpandColumn: false,
            expandedRowKeys: expandedId ? [expandedId] : [],
            expandedRowRender: (record) => <CallDetails record={record} />,
          }}
          columns={[
            {
              title: "调用时间",
              width: 156,
              render: (_, record) => (
                <time className="tabular-nums" dateTime={record.createdAt} title={record.createdAt}>
                  {formatPlatformDateTime(record.createdAt)}
                </time>
              ),
            },
            { title: "调用者", dataIndex: "username", width: "17%", ellipsis: true },
            { title: "请求内容", dataIndex: "content", ellipsis: true },
            {
              title: "状态",
              width: 100,
              render: (_, record) => {
                const status = callStatus(record);
                return (
                  <Tag className="!me-0" color={status.color}>
                    {status.label}
                  </Tag>
                );
              },
            },
            {
              title: "操作",
              width: 88,
              align: "center",
              render: (_, record) => (
                <Button
                  size="small"
                  aria-expanded={expandedId === record.id}
                  onClick={() => setExpandedId(expandedId === record.id ? undefined : record.id)}
                >
                  {expandedId === record.id ? "收起详情" : "查看详情"}
                </Button>
              ),
            },
          ]}
        />
        <Flex justify="end" align="center" gap="small" wrap>
          <Button
            disabled={!current || !filter.cursors.length}
            onClick={() => setFilter({ ...filter, cursors: filter.cursors.slice(0, -1) })}
          >
            上一页
          </Button>
          <Typography.Text type="secondary">第 {filter.cursors.length + 1} 页</Typography.Text>
          <Button
            disabled={!nextCursor}
            onClick={() =>
              nextCursor && setFilter({ ...filter, cursors: [...filter.cursors, nextCursor] })
            }
          >
            下一页
          </Button>
        </Flex>
      </Flex>
    </Card>
  );
}

function callStatus(record: RecordItem) {
  if (record.deliveredVia === "http") return { label: "已直接返回", color: "success" };
  if (record.reportScheduledFor && record.phase === "action")
    return { label: "待定时汇报", color: "blue" };
  return phases[record.phase];
}

function CallDetails({ record }: { record: RecordItem }) {
  return (
    <Flex vertical gap="small" className="min-w-0 py-1">
      <Flex wrap gap="small" align="center">
        <Typography.Text type="secondary">
          请求编号 <span className="[overflow-wrap:anywhere]">{record.id}</span>
        </Typography.Text>
        {record.sessionId ? (
          <Typography.Text type="secondary">
            会话 <span className="[overflow-wrap:anywhere]">{record.sessionId}</span> · 第{" "}
            {record.turnNumber} 轮
          </Typography.Text>
        ) : null}
        {record.reportScheduledFor ? (
          <Typography.Text type="secondary">
            计划汇报时间{" "}
            <time dateTime={record.reportScheduledFor} title={record.reportScheduledFor}>
              {formatPlatformDateTime(record.reportScheduledFor)}
            </time>
          </Typography.Text>
        ) : null}
        <Typography.Text type="secondary">回调尝试 {record.callbackAttempts} 次</Typography.Text>
      </Flex>
      <div className="grid min-w-0 grid-cols-2 gap-3">
        <CallText
          title={record.reportScheduledFor ? "汇报计划" : "请求原文"}
          text={record.content}
        />
        <CallText title="助手回复" text={record.reply ?? "正在处理，暂未生成回复。"} />
      </div>
      {record.error ? <Alert type="warning" showIcon title={record.error} /> : null}
    </Flex>
  );
}

function CallText({ title, text }: { title: string; text: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-border bg-card p-3">
      <Typography.Text strong>{title}</Typography.Text>
      <Typography.Paragraph className="!mb-0 mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
        {text}
      </Typography.Paragraph>
    </div>
  );
}
