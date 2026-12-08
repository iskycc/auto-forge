"use client";

import type { RunBatchPreflightResult } from "@autoforge/contracts";
import { ListPlus, Play } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ActionDialog } from "@/components/action-dialog";
import { Button, Input } from "@/components/ui";
import { Notice } from "@/components/ui/notice";
import { throwApiErrorResponse } from "@/lib/client-api";
import { failureCaseSuiteError, type FailureCaseSuiteError } from "@/lib/failure-case-suite-error";

export function CreateFailureCaseSuiteDialog({
  batchId,
  suiteName,
  nonPassedCount,
  canCreateRuns,
  onClose,
  onCreated,
  onStarted,
}: {
  batchId: string;
  suiteName: string;
  nonPassedCount: number;
  canCreateRuns: boolean;
  onClose: () => void;
  onCreated: (suiteId: string) => void;
  onStarted: (batchId: string) => void;
}) {
  const [name, setName] = useState("");
  const [loadingName, setLoadingName] = useState(true);
  const customName = useRef(false);
  const [pendingAction, setPendingAction] = useState<"create" | "execute">();
  const [createdSuiteId, setCreatedSuiteId] = useState<string>();
  const submitting = useRef(false);
  const [error, setError] = useState<FailureCaseSuiteError>();
  const pending = pendingAction !== undefined;

  useEffect(() => {
    const controller = new AbortController();
    async function loadName(): Promise<void> {
      try {
        const response = await fetch(
          `/api/v1/run-batches/${encodeURIComponent(batchId)}/failure-case-suite`,
          {
            cache: "no-store",
            signal: controller.signal,
          },
        );
        if (!response.ok)
          await throwApiErrorResponse(response, "生成任务名称失败，请填写任务名称。");
        const suggestion = (await response.json()) as { name?: string };
        if (!suggestion.name) throw new Error("平台未返回建议任务名称，请填写任务名称。");
        if (!customName.current) setName(suggestion.name);
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(failureCaseSuiteError(cause, "生成任务名称失败，请填写任务名称。"));
      } finally {
        if (!controller.signal.aborted) setLoadingName(false);
      }
    }
    void loadName();
    return () => controller.abort();
  }, [batchId]);

  async function createTask(): Promise<string> {
    const response = await fetch(
      `/api/v1/run-batches/${encodeURIComponent(batchId)}/failure-case-suite`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(customName.current ? { name: name.trim() } : {}),
      },
    );
    if (!response.ok) await throwApiErrorResponse(response, "以未通过用例创建任务失败。");
    const suite = (await response.json()) as { id?: string; name?: string };
    if (!suite.id) throw new Error("平台未返回新任务标识。");
    if (suite.name) setName(suite.name);
    return suite.id;
  }

  async function startTask(suiteId: string): Promise<string> {
    const request = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ suiteId, delaySeconds: 0 }),
    };
    const preflightResponse = await fetch("/api/v1/run-batches/preflight", request);
    if (!preflightResponse.ok) await throwApiErrorResponse(preflightResponse, "执行配置预检失败。");
    const preflight = (await preflightResponse.json()) as RunBatchPreflightResult;
    if (!preflight.ready)
      throw new Error(preflight.blockers.map((blocker) => blocker.message).join("；"));
    const response = await fetch("/api/v1/run-batches", request);
    if (!response.ok) await throwApiErrorResponse(response, "立即执行任务失败。");
    const batch = (await response.json()) as { id?: string };
    if (!batch.id) throw new Error("平台未返回新执行批次标识。");
    return batch.id;
  }

  async function submit(action: "create" | "execute"): Promise<void> {
    if (submitting.current || loadingName || (action === "execute" && !canCreateRuns)) return;
    if (!name.trim()) {
      setError({ message: "请填写任务名称。", details: [] });
      return;
    }
    submitting.current = true;
    setPendingAction(action);
    setError(undefined);
    let suiteId = createdSuiteId;
    try {
      if (!suiteId) {
        suiteId = await createTask();
        setCreatedSuiteId(suiteId);
      }
      if (action === "create") onCreated(suiteId);
      else onStarted(await startTask(suiteId));
    } catch (cause) {
      const problem = failureCaseSuiteError(cause, "以未通过用例创建任务失败。");
      setError({
        ...problem,
        message: suiteId ? `任务已创建，但立即执行失败：${problem.message}` : problem.message,
      });
    } finally {
      submitting.current = false;
      setPendingAction(undefined);
    }
  }

  return (
    <ActionDialog
      open
      title="以未通过用例创建任务"
      description={`将本次执行未通过的 ${nonPassedCount} 个用例保存为独立任务，配置复制本次执行快照。`}
      className="w-[min(560px,_calc(100dvw_-_40px))]"
      closeDisabled={pending}
      onClose={onClose}
      footer={
        <FailureCaseSuiteActions
          canCreateRuns={canCreateRuns}
          form="create-failure-case-suite"
          loadingName={loadingName}
          pendingAction={pendingAction}
          created={Boolean(createdSuiteId)}
          onClose={onClose}
          onExecute={() => void submit("execute")}
        />
      }
    >
      <form
        id="create-failure-case-suite"
        className="grid min-w-0 gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit("create");
        }}
      >
        <FailureCaseSuiteFields
          name={name}
          suiteName={suiteName}
          nonPassedCount={nonPassedCount}
          loadingName={loadingName}
          disabled={pending || !!createdSuiteId}
          autoFocus
          onNameChange={(value) => {
            customName.current = true;
            setName(value);
          }}
        />
        {!canCreateRuns ? (
          <Notice tone="warning">当前账号没有此项目的执行权限，仍可创建任务。</Notice>
        ) : null}
        {error ? (
          <Notice tone="error" role="alert">
            <div className="grid min-w-0 gap-2 text-sm [overflow-wrap:anywhere]">
              <span>{error.message}</span>
              {error.details.length ? (
                <ul className="m-0 grid max-h-40 gap-1 overflow-y-auto pl-4">
                  {error.details.map((detail, index) => (
                    <li key={index}>{detail}</li>
                  ))}
                </ul>
              ) : null}
              {error.requestId ? (
                <span className="text-xs text-muted-foreground">请求编号：{error.requestId}</span>
              ) : null}
            </div>
          </Notice>
        ) : null}
      </form>
    </ActionDialog>
  );
}

export function FailureCaseSuiteFields({
  name,
  suiteName,
  nonPassedCount,
  loadingName,
  disabled,
  autoFocus,
  onNameChange,
}: {
  name: string;
  suiteName: string;
  nonPassedCount: number;
  loadingName?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  onNameChange?: (value: string) => void;
}) {
  return (
    <>
      <label className="grid min-w-0 gap-2 text-sm font-semibold">
        <span>任务名称</span>
        <Input
          aria-label="任务名称"
          autoFocus={autoFocus}
          maxLength={120}
          placeholder={loadingName ? "正在生成任务名称…" : "请输入任务名称"}
          disabled={disabled}
          value={name}
          onChange={(event) => onNameChange?.(event.target.value)}
        />
      </label>
      <div className="grid min-w-0 gap-2 rounded-lg border border-border bg-muted/30 p-4 text-sm">
        <span className="text-muted-foreground">来源任务</span>
        <strong className="font-medium [overflow-wrap:anywhere]">{suiteName}</strong>
        <span className="text-muted-foreground">
          用例范围：未通过 {nonPassedCount} 个，包含未执行、失败、超时、取消、执行异常等非 Pass
          结果。
        </span>
      </div>
      <p className="m-0 text-sm leading-6 text-muted-foreground">
        选择“创建任务”进入新任务详情，或“创建并立即执行”直接启动并查看执行进度。执行计划和回调通知绑定按新任务单独配置。
      </p>
    </>
  );
}

export function FailureCaseSuiteActions({
  canCreateRuns,
  form,
  loadingName,
  pendingAction,
  created,
  disabled,
  onClose,
  onExecute,
}: {
  canCreateRuns: boolean;
  form?: string;
  loadingName?: boolean;
  pendingAction?: "create" | "execute" | undefined;
  created?: boolean;
  disabled?: boolean;
  onClose?: () => void;
  onExecute?: () => void;
}) {
  const pending = pendingAction !== undefined;
  return (
    <>
      <Button type="button" variant="secondary" disabled={disabled || pending} onClick={onClose}>
        取消
      </Button>
      <Button
        type="submit"
        form={form}
        variant="secondary"
        disabled={disabled || pending || loadingName}
      >
        <ListPlus size={16} />
        {pendingAction === "create" ? "正在创建…" : created ? "查看任务" : "创建任务"}
      </Button>
      <Button
        type="button"
        variant="primary"
        disabled={disabled || pending || loadingName || !canCreateRuns}
        onClick={onExecute}
      >
        <Play size={16} />
        {pendingAction === "execute" ? "正在创建并执行…" : created ? "重试执行" : "创建并立即执行"}
      </Button>
    </>
  );
}
