"use client";

import { Alert, Button, Card, Flex, Form, Input, Popconfirm, Switch, Typography } from "antd";
import { useState } from "react";
import { aiAgentSettingsSchema, type AiAgentSettings } from "@autoforge/contracts";
import { readApiError } from "@/lib/client-api";
import { ActionDialog } from "./action-dialog";
import { AiAgentHistoryPanel } from "./ai-agent-history-panel";
import {
  AiAgentWebhookFields,
  aiAgentWebhookMappingDrafts,
  aiAgentWebhookMappingsFromDrafts,
  type AiAgentWebhookMappingDraft,
} from "./ai-agent-webhook-fields";
import { useConcurrentModificationFeedback } from "./concurrent-modification-feedback";
import { useClientReadiness } from "./ui/use-client-readiness";

type SettingsForm = {
  enabled: boolean;
  webhookUrl: string;
  webhookMappings: AiAgentWebhookMappingDraft[];
};

export function AiAgentSettingsPanel({ initial }: { initial: AiAgentSettings }) {
  return (
    <div className="@container min-w-0">
      <div className="grid min-w-0 items-start gap-5 @min-[65rem]:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <AiAgentConnectionSettings initial={initial} />
        <AiAgentHistoryPanel />
      </div>
    </div>
  );
}

function AiAgentConnectionSettings({ initial }: { initial: AiAgentSettings }) {
  const [form] = Form.useForm<SettingsForm>();
  const clientReady = useClientReadiness();
  const showConflict = useConcurrentModificationFeedback();
  const [settings, setSettings] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [issuedKey, setIssuedKey] = useState<string>();
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string }>();
  const initialMappings = aiAgentWebhookMappingDrafts(initial.webhookMappings);

  async function save(values: SettingsForm, rotateKey: boolean) {
    setBusy(true);
    setNotice(undefined);
    try {
      const response = await fetch("/api/v1/ai-agent/configuration", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...values,
          webhookUrl: values.webhookUrl?.trim() || null,
          webhookMappings: aiAgentWebhookMappingsFromDrafts(values.webhookMappings),
          revision: settings.revision,
          rotateKey,
        }),
      });
      if (!response.ok) throw await readApiError(response, "无法保存异步助手配置。");
      const body = (await response.json()) as { settings: unknown; apiKey?: string };
      const saved = aiAgentSettingsSchema.parse(body.settings);
      setSettings(saved);
      form.setFieldValue("webhookMappings", aiAgentWebhookMappingDrafts(saved.webhookMappings));
      if (body.apiKey) setIssuedKey(body.apiKey);
      setNotice({ type: "success", text: "助手配置已保存。" });
    } catch (problem) {
      if (await showConflict(problem)) return;
      setNotice({ type: "error", text: problem instanceof Error ? problem.message : "保存失败。" });
    } finally {
      setBusy(false);
    }
  }

  async function rotateKey() {
    try {
      await save(await form.validateFields(), true);
    } catch {
      // Ant Design highlights invalid fields and retains the current input.
      form.scrollToField("webhookUrl");
    }
  }

  return (
    <Card
      title="接入配置"
      role="region"
      aria-label="接入配置"
      extra={
        <Typography.Link href="/docs/platform-settings#async-ai-agent">使用说明</Typography.Link>
      }
      className="min-w-0"
    >
      <Flex vertical gap="middle">
        {!settings.modelConfigured ? (
          <Alert showIcon type="info" title="请先在模型配置中保存兼容的模型端点。" />
        ) : null}
        {notice ? <Alert showIcon type={notice.type} title={notice.text} /> : null}
        <Form<SettingsForm>
          form={form}
          layout="vertical"
          validateTrigger="onBlur"
          disabled={!clientReady || busy}
          initialValues={{
            enabled: initial.enabled,
            webhookUrl: initial.webhookUrl ?? "",
            webhookMappings: initialMappings,
          }}
          onFinish={(values) => void save(values, false)}
        >
          <Form.Item>
            <label className="inline-flex min-h-8 cursor-pointer items-center gap-3">
              <Form.Item name="enabled" valuePropName="checked" noStyle>
                <Switch aria-label="启用异步助手" />
              </Form.Item>
              <Typography.Text>启用异步助手</Typography.Text>
            </label>
          </Form.Item>
          <Form.Item
            label="结果回调地址"
            name="webhookUrl"
            extra="超过 25 秒的请求和定时汇报通过下方字段映射发送 JSON 回调。"
            rules={[{ type: "url", message: "请填写完整的回调地址。" }]}
          >
            <Input
              placeholder="https://integration.example/webhook"
              maxLength={2048}
              autoComplete="off"
            />
          </Form.Item>
          <AiAgentWebhookFields initial={initialMappings} />
          <Form.Item label="提交请求地址">
            <Typography.Paragraph
              className="!mb-0 break-all font-mono [&_.ant-typography-copy]:!h-8 [&_.ant-typography-copy]:!w-8"
              copyable={{ text: "/api/v1/ai-agent/requests" }}
            >
              /api/v1/ai-agent/requests
            </Typography.Paragraph>
          </Form.Item>
          <Typography.Paragraph type="secondary">
            可信接入方核实用户身份，平台按对应账号当前的权限执行操作。
          </Typography.Paragraph>
          <Flex justify="space-between" align="center" wrap gap="small">
            <Typography.Text type="secondary">
              {settings.keyConfigured ? "接入密钥已签发" : "首次启用后签发接入密钥"}
            </Typography.Text>
            <Flex gap="small" wrap>
              {settings.keyConfigured ? (
                <Popconfirm
                  title="更换接入密钥"
                  description="更换后，原密钥立即失效。"
                  onConfirm={() => void rotateKey()}
                >
                  <Button disabled={!clientReady || busy}>更换密钥</Button>
                </Popconfirm>
              ) : null}
              <Button htmlType="submit" type="primary" loading={busy}>
                保存配置
              </Button>
            </Flex>
          </Flex>
        </Form>
      </Flex>
      {issuedKey ? (
        <ActionDialog
          open
          title="异步助手接入密钥"
          onClose={() => setIssuedKey(undefined)}
          footer={
            <Button type="primary" onClick={() => setIssuedKey(undefined)}>
              完成
            </Button>
          }
        >
          <Flex vertical gap="small">
            <Typography.Text>密钥仅在签发时展示，请保存到可信接入方的凭据存储。</Typography.Text>
            <Typography.Paragraph
              copyable={{ text: issuedKey }}
              className="!mb-0 break-all font-mono [&_.ant-typography-copy]:!h-8 [&_.ant-typography-copy]:!w-8"
              aria-label="接入密钥"
            >
              {issuedKey}
            </Typography.Paragraph>
          </Flex>
        </ActionDialog>
      ) : null}
    </Card>
  );
}
