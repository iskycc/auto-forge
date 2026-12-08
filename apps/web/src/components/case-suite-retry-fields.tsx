"use client";

import { Checkbox } from "antd";
import type { RetryStopRule } from "@autoforge/domain";
import { RetryCompletionEditor } from "./retry-completion-editor";
import { Input, Select } from "./ui";
import { uiPatterns } from "./ui/patterns";
import { cn } from "@/lib/utils";

type RetryMode = "immediate" | "round";

export function CaseSuiteRetryFields({
  retryLimit,
  unlimitedRetries,
  retryMode,
  retryStopRules,
  disabled = false,
  onRetryLimitChange,
  onUnlimitedRetriesChange,
  onRetryModeChange,
  onRetryStopRulesChange,
}: {
  retryLimit: string;
  unlimitedRetries: boolean;
  retryMode: RetryMode;
  retryStopRules: RetryStopRule[];
  disabled?: boolean;
  onRetryLimitChange?: (value: string) => void;
  onUnlimitedRetriesChange?: (value: boolean) => void;
  onRetryModeChange?: (value: RetryMode) => void;
  onRetryStopRulesChange?: (rules: RetryStopRule[]) => void;
}) {
  return (
    <>
      <div className="grid content-start gap-2">
        <label>
          重试次数上限
          <Input
            name="retryLimit"
            type="number"
            min={0}
            disabled={disabled || unlimitedRetries}
            step={1}
            value={retryLimit}
            onChange={(event) => onRetryLimitChange?.(event.currentTarget.value)}
          />
        </label>
        <Checkbox
          className={cn("checkbox-field", uiPatterns["checkbox-field"])}
          checked={unlimitedRetries}
          disabled={disabled}
          onChange={(event) => onUnlimitedRetriesChange?.(event.target.checked)}
        >
          无限重跑
        </Checkbox>
      </div>
      <label>
        失败重跑方式
        <Select
          name="retryMode"
          value={retryMode}
          disabled={disabled}
          onChange={(event) => onRetryModeChange?.(event.currentTarget.value as RetryMode)}
        >
          <option value="immediate" disabled={unlimitedRetries || retryStopRules.length > 0}>
            立即重跑（失败后马上重试）
          </option>
          <option value="round">整轮轮次（本轮结束后统一重试）</option>
        </Select>
      </label>
      {retryMode === "round" ? (
        <div className={uiPatterns["settings-wide-field"]}>
          <RetryCompletionEditor
            disabled={disabled}
            rules={retryStopRules}
            onChange={(rules) => onRetryStopRulesChange?.(rules)}
          />
        </div>
      ) : null}
    </>
  );
}
