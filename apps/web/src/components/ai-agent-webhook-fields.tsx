"use client";

import { Button, Card, Flex, Form, Input, Select, Typography } from "antd";
import { Plus, Trash2 } from "lucide-react";
import {
  AI_AGENT_DEFAULT_WEBHOOK_MAPPINGS,
  AI_AGENT_WEBHOOK_FIELD_LENGTH,
  AI_AGENT_WEBHOOK_LITERAL_LENGTH,
  AI_AGENT_WEBHOOK_MAPPING_LIMIT,
  aiAgentWebhookMappingsSchema,
  type AiAgentWebhookMapping,
} from "@autoforge/contracts";

export type AiAgentWebhookMappingDraft = {
  field: string;
  source: AiAgentWebhookMapping["source"];
  value?: string;
};

export function aiAgentWebhookMappingDrafts(mappings: readonly AiAgentWebhookMapping[]) {
  return (mappings.length ? mappings : AI_AGENT_DEFAULT_WEBHOOK_MAPPINGS).map((mapping) => ({
    ...mapping,
  }));
}

export function aiAgentWebhookMappingsFromDrafts(
  drafts: readonly AiAgentWebhookMappingDraft[],
): AiAgentWebhookMapping[] {
  return drafts.map(({ field, source, value }) =>
    source === "literal" ? { field, source, value: value ?? "" } : { field, source },
  );
}

const sourceOptions = [
  { value: "username", label: "平台用户名（username）" },
  { value: "message", label: "助手回复（message）" },
  { value: "literal", label: "固定文本" },
];
const mappingLabel = "回调请求体字段映射";
const fieldColumns = "grid min-w-0 grid-cols-[minmax(0,4fr)_minmax(0,5fr)_32px] gap-x-3";

export function AiAgentWebhookFields({ initial }: { initial: AiAgentWebhookMappingDraft[] }) {
  const form = Form.useFormInstance<{ webhookMappings: AiAgentWebhookMappingDraft[] }>();
  const drafts = Form.useWatch("webhookMappings", form) ?? initial;

  return (
    <Card size="small" title={mappingLabel} role="group" aria-label={mappingLabel} className="mb-6">
      <Form.List
        name="webhookMappings"
        rules={[
          {
            async validator(_, mappings: AiAgentWebhookMappingDraft[] = []) {
              const result = aiAgentWebhookMappingsSchema.safeParse(
                aiAgentWebhookMappingsFromDrafts(mappings),
              );
              if (!result.success)
                throw new Error(result.error.issues[0]?.message ?? "请检查回调字段映射。");
            },
          },
        ]}
      >
        {(fields, { add, remove }, { errors }) => (
          <Flex vertical gap="small">
            {fields.length ? (
              <div className={fieldColumns} aria-hidden="true">
                <Typography.Text type="secondary">接收字段名</Typography.Text>
                <Typography.Text type="secondary">取值来源</Typography.Text>
              </div>
            ) : (
              <Typography.Text type="secondary">
                无自定义映射，保存后使用默认字段 username 和 content。
              </Typography.Text>
            )}
            {fields.map(({ key, name }, index) => (
              <div key={key} className={`${fieldColumns} items-start gap-y-2`}>
                <Form.Item name={[name, "field"]} className="!mb-0 min-w-0">
                  <Input
                    aria-label={`接收字段名 ${index + 1}`}
                    maxLength={AI_AGENT_WEBHOOK_FIELD_LENGTH}
                    placeholder="例如 receiver"
                    autoComplete="off"
                  />
                </Form.Item>
                <Form.Item name={[name, "source"]} className="!mb-0 min-w-0">
                  <Select
                    aria-label={`取值来源 ${index + 1}`}
                    options={sourceOptions}
                    virtual={false}
                  />
                </Form.Item>
                <Button
                  type="text"
                  danger
                  icon={<Trash2 size={15} />}
                  aria-label={`删除映射 ${index + 1}`}
                  onClick={() => remove(name)}
                />
                {drafts[name]?.source === "literal" ? (
                  <Form.Item name={[name, "value"]} className="!mb-0 col-span-2 min-w-0">
                    <Input
                      aria-label={`固定文本 ${index + 1}`}
                      maxLength={AI_AGENT_WEBHOOK_LITERAL_LENGTH}
                      placeholder="填写要发送的固定文本"
                      autoComplete="off"
                    />
                  </Form.Item>
                ) : null}
              </div>
            ))}
            <Form.ErrorList errors={errors} />
            <Flex gap="small" wrap>
              <Button
                icon={<Plus size={15} />}
                {...(fields.length >= AI_AGENT_WEBHOOK_MAPPING_LIMIT ? { disabled: true } : {})}
                onClick={() => add({ field: "", source: "message" })}
              >
                添加映射
              </Button>
              <Button
                type="text"
                onClick={() =>
                  form.setFieldValue("webhookMappings", aiAgentWebhookMappingDrafts([]))
                }
              >
                恢复默认字段
              </Button>
            </Flex>
          </Flex>
        )}
      </Form.List>
    </Card>
  );
}
