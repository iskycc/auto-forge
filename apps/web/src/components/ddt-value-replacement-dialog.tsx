"use client";

import {
  DDT_CELL_MAX_TEXT_LENGTH,
  DDT_VALUE_REPLACEMENT_BATCH_SIZE,
  DDT_VALUE_REPLACEMENT_DEFERRED,
  ddtValueReplacementInputSchema,
  ddtValueReplacementPreviewSchema,
  ddtValueReplacementResultSchema,
  type DdtValueReplacementInput,
  type DdtValueReplacementPreview,
  type DdtValueReplacementResult,
} from "@autoforge/contracts";
import type { DdtScope } from "@autoforge/domain";
import { Alert, Button, Flex, Form, Input, Modal, Progress, Select, Typography } from "antd";
import { useEffect, useId, useRef, useState } from "react";
import { clearBrowserSnapshots } from "@/lib/browser-read-cache";
import { readApiError } from "@/lib/client-api";
import { ddtScopeParameters } from "@/lib/ddt-scope-query";
import type { DdtScopeLabels } from "./ddt-api-reference";

type ValueFormat = "text" | "json";
type Values = Pick<DdtValueReplacementInput, "originalValue" | "replacementValue">;
type Preview = {
  values: Values;
  matches: DdtValueReplacementPreview["matches"];
  fieldCount: number;
};

const emptyResult: DdtValueReplacementResult = { updatedCount: 0, fieldCount: 0 };

export function DdtValueReplacementDialog({
  scope,
  labels,
  initialValue,
  onChanged,
  onClose,
}: {
  scope: DdtScope;
  labels: DdtScopeLabels;
  initialValue: string;
  onChanged: () => void;
  onClose: () => void;
}) {
  const id = useId();
  const endpoint = `/api/v1/ddt/value-replacement?${ddtScopeParameters(scope)}`;
  const [format, setFormat] = useState<ValueFormat>("text");
  const [original, setOriginal] = useState(initialValue);
  const [replacement, setReplacement] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [activity, setActivity] = useState<"preview" | "apply">();
  const [scanned, setScanned] = useState(0);
  const [written, setWritten] = useState(emptyResult);
  const [finished, setFinished] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const applying = activity === "apply";
  const readOnly = activity !== undefined || finished;

  useEffect(() => () => request.current?.abort(), []);

  function clearPreview() {
    setPreview(undefined);
    setWritten(emptyResult);
    setError("");
  }

  async function previewMatches() {
    if (request.current) return;
    clearPreview();
    let input: Extract<DdtValueReplacementInput, { operation: "preview" }>;
    try {
      input = previewInput(format, original, replacement);
    } catch (failure) {
      setError(errorMessage(failure));
      return;
    }
    const active = new AbortController();
    request.current = active;
    setActivity("preview");
    setScanned(0);
    const matches: Preview["matches"] = [];
    let fieldCount = 0;
    let scannedCount = 0;
    let cursor: string | undefined;
    try {
      do {
        const page = ddtValueReplacementPreviewSchema.parse(
          await sendReplacementRequest(endpoint, { ...input, cursor }, active.signal),
        );
        matches.push(...page.matches);
        for (const item of page.matches) fieldCount += item.fieldCount;
        scannedCount += page.scannedCount;
        setScanned(scannedCount);
        if (page.nextCursor && page.nextCursor === cursor)
          throw new Error("无法继续预览，请重试。");
        cursor = page.nextCursor;
      } while (cursor);
      setPreview({
        values: { originalValue: input.originalValue, replacementValue: input.replacementValue },
        matches,
        fieldCount,
      });
    } catch (failure) {
      if (!active.signal.aborted) setError(errorMessage(failure));
    } finally {
      if (!active.signal.aborted) setActivity(undefined);
      request.current = null;
    }
  }

  async function applyReplacement() {
    if (!preview?.matches.length || request.current) return;
    const active = new AbortController();
    request.current = active;
    setActivity("apply");
    setError("");
    clearBrowserSnapshots();
    let result = emptyResult;
    try {
      for (
        let offset = 0;
        offset < preview.matches.length;
        offset += DDT_VALUE_REPLACEMENT_BATCH_SIZE
      ) {
        const cases = preview.matches
          .slice(offset, offset + DDT_VALUE_REPLACEMENT_BATCH_SIZE)
          .map(({ id, caseId, revision }) => ({ id, caseId, revision }));
        const batch = ddtValueReplacementResultSchema.parse(
          await sendReplacementRequest(
            endpoint,
            { operation: "apply", ...preview.values, cases },
            active.signal,
          ),
        );
        result = {
          updatedCount: result.updatedCount + batch.updatedCount,
          fieldCount: result.fieldCount + batch.fieldCount,
        };
        setWritten(result);
      }
      setFinished(true);
    } catch (failure) {
      if (!active.signal.aborted) {
        setPreview(undefined);
        const progress = result.updatedCount
          ? `已确认替换 ${result.updatedCount} 个用例的 ${result.fieldCount} 个字段值。`
          : "";
        setError(`${progress}${errorMessage(failure)}`);
      }
    } finally {
      clearBrowserSnapshots();
      if (!active.signal.aborted) {
        setActivity(undefined);
        onChanged();
      }
      request.current = null;
    }
  }

  return (
    <Modal
      open
      centered
      width={640}
      title="精确替换字段值"
      mask={{ closable: false }}
      closable={!applying}
      keyboard={!applying}
      onCancel={onClose}
      footer={
        <Flex justify="end" wrap gap="small">
          <Button onClick={onClose} disabled={applying}>
            {finished ? "关闭" : "取消"}
          </Button>
          {!finished && (
            <Button
              type={preview?.matches.length ? "default" : "primary"}
              loading={activity === "preview"}
              disabled={applying}
              onClick={() => void previewMatches()}
            >
              预览匹配
            </Button>
          )}
          {!finished && Boolean(preview?.matches.length) && (
            <Button
              type="primary"
              danger
              loading={applying}
              onClick={() => void applyReplacement()}
            >
              确认替换
            </Button>
          )}
        </Flex>
      }
    >
      <Flex vertical gap="middle" className="min-w-0 [overflow-wrap:anywhere]">
        <Typography.Text type="secondary">
          {labels.project} / {labels.version} / {labels.stage} /{" "}
          {scope.caseKind === "journey" ? "DDT 用户旅程" : "DDT 用例"}
        </Typography.Text>
        <Alert
          type="info"
          showIcon
          title="只替换完全相同的字段值"
          description="区分大小写、空格和数据类型。保留字段名、CaseID、srNum 和表头。"
        />
        <Form
          layout="vertical"
          className="[&_.ant-form-item]:mb-0"
          onFinish={() => void previewMatches()}
        >
          <Flex vertical gap="middle">
            <Form.Item label="值格式" htmlFor={`${id}-format`}>
              <Select
                id={`${id}-format`}
                className="w-40"
                value={format}
                disabled={readOnly}
                options={[
                  { value: "text", label: "文本" },
                  { value: "json", label: "JSON 值" },
                ]}
                onChange={(next: ValueFormat) => {
                  setFormat(next);
                  clearPreview();
                }}
              />
            </Form.Item>
            {format === "json" && (
              <Typography.Text type="secondary">
                可填写数字、布尔值、null 或带双引号的文本。
              </Typography.Text>
            )}
            <Flex gap="middle">
              <Form.Item label="原字段值" htmlFor={`${id}-original`} className="min-w-0 flex-1">
                <Input.TextArea
                  id={`${id}-original`}
                  value={original}
                  rows={3}
                  maxLength={DDT_CELL_MAX_TEXT_LENGTH}
                  disabled={readOnly}
                  placeholder={format === "text" ? "输入完整的原字段值" : "例如 123 或 true"}
                  onChange={(event) => {
                    setOriginal(event.target.value);
                    clearPreview();
                  }}
                />
              </Form.Item>
              <Form.Item label="替换为" htmlFor={`${id}-replacement`} className="min-w-0 flex-1">
                <Input.TextArea
                  id={`${id}-replacement`}
                  value={replacement}
                  rows={3}
                  maxLength={DDT_CELL_MAX_TEXT_LENGTH}
                  disabled={readOnly}
                  placeholder={format === "text" ? "留空会写入空文本" : "例如 456 或 false"}
                  onChange={(event) => {
                    setReplacement(event.target.value);
                    clearPreview();
                  }}
                />
              </Form.Item>
            </Flex>
          </Flex>
        </Form>
        {error && <Alert type="error" showIcon title={error} />}
        {activity === "preview" && (
          <Typography.Text type="secondary" role="status">
            正在查找精确匹配，已检查 {scanned} 个用例…
          </Typography.Text>
        )}
        {finished && (
          <Alert
            type="success"
            showIcon
            title={`已替换 ${written.updatedCount} 个用例中的 ${written.fieldCount} 个字段值`}
          />
        )}
        {preview && !finished && (
          <Alert
            type={preview.matches.length ? "warning" : "info"}
            showIcon
            title={
              preview.matches.length
                ? `匹配 ${preview.matches.length} 个用例中的 ${preview.fieldCount} 个字段值`
                : "未匹配到字段值"
            }
            description={
              preview.matches.length ? (
                <Flex vertical gap="small" className="min-w-0">
                  {applying ? (
                    <Progress
                      percent={Math.floor((written.updatedCount / preview.matches.length) * 100)}
                    />
                  ) : (
                    <Typography.Text>
                      {preview.matches.length > 3 ? "例如 " : ""}
                      {preview.matches
                        .slice(0, 3)
                        .map(({ caseId }) => caseId)
                        .join("、")}
                    </Typography.Text>
                  )}
                </Flex>
              ) : undefined
            }
          />
        )}
      </Flex>
    </Modal>
  );
}

function previewInput(format: ValueFormat, original: string, replacement: string) {
  const parsed = ddtValueReplacementInputSchema.safeParse({
    operation: "preview",
    originalValue: format === "text" ? original : parseJsonValue(original, "原字段值"),
    replacementValue: format === "text" ? replacement : parseJsonValue(replacement, "替换为"),
  });
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "请检查原值和新值。");
  if (parsed.data.operation !== "preview") throw new Error("字段值预览参数有误。");
  return parsed.data;
}

function parseJsonValue(input: string, label: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch (error) {
    throw new Error(`“${label}”需要填写有效的 JSON 值。`, { cause: error });
  }
  if (value !== null && typeof value === "object")
    throw new Error(`“${label}”需要填写单个字段值。`);
  return value;
}

async function sendReplacementRequest(
  endpoint: string,
  input: DdtValueReplacementInput,
  signal: AbortSignal,
): Promise<unknown> {
  const body = JSON.stringify(input);
  const retryDelays = [750, 1_500, 3_000, 4_000];
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted();
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    const error = await readApiError(response, "字段值替换失败，请重新预览。");
    if (!error) {
      const result: unknown = await response.json();
      signal.throwIfAborted();
      return result;
    }
    // A deferral is returned before a worker starts reading or writing any cases.
    const retryDelay = retryDelays[attempt];
    if (error.code !== DDT_VALUE_REPLACEMENT_DEFERRED || retryDelay === undefined) throw error;
    await new Promise<void>((resolve) => window.setTimeout(resolve, retryDelay));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "字段值替换失败，请重新预览。";
}
