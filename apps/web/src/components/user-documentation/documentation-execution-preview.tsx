"use client";

import { Card, ConfigProvider, Flex, Typography, theme } from "antd";
import { CaseSuiteRetryFields } from "@/components/case-suite-retry-fields";
import { ExecutionConcurrencyField } from "@/components/execution-concurrency-field";
import {
  FailureCaseSuiteActions,
  FailureCaseSuiteFields,
} from "@/components/create-failure-case-suite-dialog";
import { RerunFinalFailuresForm } from "@/components/rerun-final-failures-dialog";
import { uiPatterns } from "@/components/ui/patterns";
import type { DocumentationSection } from "@/lib/user-documentation/model";

type ExecutionPreview = NonNullable<DocumentationSection["preview"]>;

const titles: Record<ExecutionPreview, string> = {
  "execution-concurrency": "本次执行并发",
  "retry-configuration": "基本信息与执行策略",
  "final-failure-rerun": "重新执行最后一轮",
  "create-rerun-task": "以未通过用例创建任务",
};

export function DocumentationExecutionPreview({ preview }: { preview: ExecutionPreview }) {
  const { token } = theme.useToken();
  return (
    <ConfigProvider theme={{ token: { colorTextDisabled: token.colorTextSecondary } }}>
      <Card
        role="group"
        aria-label={`${titles[preview]}界面示例`}
        title={titles[preview]}
        extra={<Typography.Text type="secondary">只读示例</Typography.Text>}
        className="my-4 max-w-[640px] [&_.ant-btn:disabled]:opacity-100! [&_.ant-input:disabled]:opacity-100!"
        size="small"
        type="inner"
      >
        {preview === "execution-concurrency" ? (
          <ExecutionConcurrencyField defaultConcurrency={12} value="24" invalid={false} disabled />
        ) : preview === "retry-configuration" ? (
          <div className={uiPatterns["settings-grid-form"]}>
            <CaseSuiteRetryFields
              retryLimit="2"
              unlimitedRetries={false}
              retryMode="round"
              retryStopRules={[
                {
                  id: "example",
                  afterRound: 2,
                  metric: "remainingRuns",
                  operator: "gt",
                  value: 10,
                },
              ]}
              disabled
            />
          </div>
        ) : preview === "final-failure-rerun" ? (
          <RerunFinalFailuresForm
            concurrency="8"
            failedCount={8}
            retryConcurrencyEnabled
            roundRecoveryEnabled
            disabled
          />
        ) : (
          <div className="grid min-w-0 gap-4">
            <FailureCaseSuiteFields
              name="示例回归任务 Rerun-20261208"
              suiteName="示例回归任务"
              nonPassedCount={10}
              disabled
            />
            <Flex wrap="wrap" justify="end" gap="small" className="border-t border-border pt-3">
              <FailureCaseSuiteActions canCreateRuns disabled />
            </Flex>
          </div>
        )}
      </Card>
    </ConfigProvider>
  );
}
