"use client";

import { Select, Tag } from "antd";
import { UserRoundCog } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import {
  CASE_SUITE_LOCK_EDITOR_LIMIT,
  caseSuiteLockEditorListSchema,
  caseSuiteLockEditorSearchResultSchema,
  type CaseSuiteLockEditorAccount,
} from "@autoforge/contracts";
import { isConcurrentModificationError, throwApiErrorResponse } from "@/lib/client-api";
import { ActionDialog } from "./action-dialog";
import { useConcurrentModificationFeedback } from "./concurrent-modification-feedback";
import { Button } from "./ui/button";
import { Notice } from "./ui/notice";
import { useToast } from "./ui-feedback";

export function CaseSuiteLockEditorsButton({
  suiteId,
  suiteName,
  compact = false,
}: {
  suiteId: string;
  suiteName: string;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        size={compact ? "icon" : "default"}
        variant="outline"
        aria-label={`可编辑人 ${suiteName}`}
        {...(compact ? { title: "可编辑人" } : {})}
        onClick={() => setOpen(true)}
      >
        <UserRoundCog size={16} />
        {compact ? null : "可编辑人"}
      </Button>
      {open ? (
        <CaseSuiteLockEditorsDialog
          suiteId={suiteId}
          suiteName={suiteName}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function CaseSuiteLockEditorsDialog({
  suiteId,
  suiteName,
  onClose,
}: {
  suiteId: string;
  suiteName: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const showConcurrentModification = useConcurrentModificationFeedback();
  const endpoint = `/api/v1/case-suites/${encodeURIComponent(suiteId)}/lock/editors`;
  const [roster, setRoster] = useState<{ revision: number; ids: string[] }>();
  const [editors, setEditors] = useState<CaseSuiteLockEditorAccount[]>([]);
  const [query, setQuery] = useState("");
  const [searchResult, setSearchResult] = useState<{
    query: string;
    items: CaseSuiteLockEditorAccount[];
    hasMore: boolean;
    error?: string;
  }>();
  const [reloadKey, setReloadKey] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const search = query.trim();
  const result = searchResult?.query === search ? searchResult : undefined;
  const atLimit = editors.length >= CASE_SUITE_LOCK_EDITOR_LIMIT;
  const dirty = Boolean(
    roster &&
    (roster.ids.length !== editors.length || editors.some(({ id }) => !roster.ids.includes(id))),
  );

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(endpoint, { cache: "no-store", signal: controller.signal });
        if (!response.ok) await throwApiErrorResponse(response, "无法读取可编辑人名单。");
        const saved = caseSuiteLockEditorListSchema.parse(await response.json());
        if (controller.signal.aborted) return;
        setEditors(saved.items);
        setRoster({ revision: saved.revision, ids: saved.items.map(({ id }) => id) });
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : "无法读取可编辑人名单。");
      }
    }
    void load();
    return () => controller.abort();
  }, [endpoint, reloadKey]);

  useEffect(() => {
    if (!search || search.length > 120) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(`${endpoint}?${new URLSearchParams({ query: search })}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) await throwApiErrorResponse(response, "搜索用户失败。");
        const found = caseSuiteLockEditorSearchResultSchema.parse(await response.json());
        if (!controller.signal.aborted) setSearchResult({ query: search, ...found });
      } catch (cause) {
        if (!controller.signal.aborted)
          setSearchResult({
            query: search,
            items: [],
            hasMore: false,
            error: cause instanceof Error ? cause.message : "搜索用户失败。",
          });
      }
    }, 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [endpoint, search]);

  function reloadRoster() {
    setRoster(undefined);
    setQuery("");
    setError("");
    setConflict(false);
    setReloadKey((current) => current + 1);
  }

  async function save() {
    if (!roster || !dirty || pending || conflict) return;
    setPending(true);
    setError("");
    try {
      const response = await fetch(endpoint, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision: roster.revision,
          userIds: editors.map(({ id }) => id),
        }),
      });
      if (!response.ok) await throwApiErrorResponse(response, "保存可编辑人失败。");
      caseSuiteLockEditorListSchema.parse(await response.json());
      toast.success("可编辑人已更新。");
      onClose();
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存可编辑人失败。");
      setConflict(isConcurrentModificationError(cause));
      await showConcurrentModification(cause, reloadRoster);
    } finally {
      setPending(false);
    }
  }

  return (
    <ActionDialog
      open
      title="可编辑人"
      description="搜索现有账号并保存授权。可编辑人可以修改本任务的配置和用例范围。"
      protectUnsavedChanges
      dirty={dirty}
      closeDisabled={pending}
      onClose={onClose}
      footer={
        <>
          <Button
            type="button"
            variant="secondary"
            data-dialog-dismiss
            disabled={pending}
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            type="button"
            disabled={!dirty || conflict}
            loading={pending}
            onClick={() => void save()}
          >
            保存名单
          </Button>
        </>
      }
    >
      <div className="grid min-w-0 gap-4">
        <p className="m-0 font-semibold [overflow-wrap:anywhere]">{suiteName}</p>
        <div className="grid min-w-0 gap-1.5">
          <label htmlFor="case-suite-editor-search" className="text-sm font-medium">
            搜索用户
          </label>
          <Select<string>
            id="case-suite-editor-search"
            aria-label="搜索用户"
            className="w-full"
            disabled={!roster || pending || atLimit || conflict}
            placeholder="输入姓名或账号"
            value={null}
            showSearch={{ filterOption: false, onSearch: setQuery }}
            loading={Boolean(search && !result && search.length <= 120)}
            options={(result?.items ?? []).map((account) => ({
              value: account.id,
              label: `${account.displayName}（${account.username}）`,
              disabled: editors.some(({ id }) => id === account.id),
            }))}
            notFoundContent={
              !search
                ? "输入姓名或账号后搜索"
                : search.length > 120
                  ? "搜索内容最多 120 个字符"
                  : result
                    ? "没有匹配的已启用用户"
                    : "正在搜索…"
            }
            onSelect={(id) => {
              const account = result?.items.find((candidate) => candidate.id === id);
              if (account)
                setEditors((current) =>
                  current.some((candidate) => candidate.id === id)
                    ? current
                    : [...current, account],
                );
              setQuery("");
            }}
          />
          {result?.hasMore ? (
            <small className="text-muted-foreground">仅显示前 20 项，请缩小搜索范围。</small>
          ) : null}
          {atLimit ? (
            <small className="text-muted-foreground">
              已达到 {CASE_SUITE_LOCK_EDITOR_LIMIT} 人上限。
            </small>
          ) : null}
          {result?.error ? (
            <Notice tone="error" role="alert">
              {result.error}
            </Notice>
          ) : null}
        </div>
        {error ? (
          <Notice tone="error" role="alert">
            {error}
            {!roster || conflict ? (
              <Button type="button" variant="secondary" className="mt-2" onClick={reloadRoster}>
                {conflict ? "放弃修改并重新读取" : "重试读取"}
              </Button>
            ) : null}
          </Notice>
        ) : null}
        <section aria-label="已选可编辑人" className="grid min-w-0 gap-2">
          <h3 className="m-0 text-sm font-semibold">
            已选可编辑人 {roster ? `（${editors.length}）` : null}
          </h3>
          {!roster ? (
            !error ? (
              <p className="m-0 text-sm text-muted-foreground" role="status">
                正在读取名单…
              </p>
            ) : null
          ) : editors.length === 0 ? (
            <p className="m-0 rounded-lg border border-dashed border-border p-3 text-sm text-muted-foreground">
              目前只有锁定人可以编辑任务。
            </p>
          ) : (
            <ul className="m-0 grid list-none divide-y divide-border rounded-lg border border-border p-0">
              {editors.map((account) => (
                <li
                  key={account.id}
                  className="flex min-w-0 items-center justify-between gap-3 px-3 py-2"
                >
                  <div className="min-w-0">
                    <strong className="block text-sm [overflow-wrap:anywhere]">
                      {account.displayName}
                    </strong>
                    <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {account.username}
                    </span>
                    {account.status === "disabled" ? <Tag className="ml-2">已停用</Tag> : null}
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    aria-label={`移除 ${account.username}`}
                    disabled={pending || conflict}
                    onClick={() =>
                      setEditors((current) => current.filter(({ id }) => id !== account.id))
                    }
                  >
                    移除
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </ActionDialog>
  );
}
