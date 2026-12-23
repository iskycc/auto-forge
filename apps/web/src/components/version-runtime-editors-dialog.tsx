"use client";

import { Alert, Button, Select, Spin } from "antd";
import { UserRoundCog } from "lucide-react";
import { useEffect, useState } from "react";
import {
  VERSION_RUNTIME_EDITOR_LIMIT,
  versionRuntimeEditorsViewSchema,
  versionRuntimeEditorSearchResultSchema,
  type VersionRuntimeEditorAccount,
} from "@autoforge/contracts";
import { throwApiErrorResponse } from "@/lib/client-api";
import { ActionDialog } from "./action-dialog";
import { useConcurrentModificationFeedback } from "./concurrent-modification-feedback";
import { useToast } from "./ui-feedback";

type Target = { projectId: string; versionId: string; versionName: string };

export function VersionRuntimeEditorsButton(target: Target) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button icon={<UserRoundCog size={15} />} onClick={() => setOpen(true)}>
        执行资源白名单
      </Button>
      {open ? <VersionRuntimeEditorsDialog {...target} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function VersionRuntimeEditorsDialog({
  projectId,
  versionId,
  versionName,
  onClose,
}: Target & { onClose: () => void }) {
  const url = `/api/v1/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/runtime-editors`;
  const toast = useToast();
  const showConcurrentModification = useConcurrentModificationFeedback();
  const [saved, setSaved] = useState<ReturnType<typeof versionRuntimeEditorsViewSchema.parse>>();
  const [editors, setEditors] = useState<VersionRuntimeEditorAccount[]>([]);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState<{
    query: string;
    accounts: VersionRuntimeEditorAccount[];
    error?: string;
  }>();
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const currentSearch = search?.query === query ? search : undefined;
  const choices = new Map(
    [...editors, ...(currentSearch?.accounts ?? [])].map((account) => [account.id, account]),
  );
  const dirty = Boolean(
    saved &&
    (saved.items.length !== editors.length ||
      editors.some(({ id }) => !saved.items.some((account) => account.id === id))),
  );

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (!response.ok) await throwApiErrorResponse(response, "无法读取版本白名单。");
        const roster = versionRuntimeEditorsViewSchema.parse(await response.json());
        if (controller.signal.aborted) return;
        setSaved(roster);
        setEditors(roster.items);
      } catch (cause) {
        if (!controller.signal.aborted) setError(errorMessage(cause, "无法读取版本白名单。"));
      }
    }
    void load();
    return () => controller.abort();
  }, [url, reload]);

  useEffect(() => {
    if (!query.trim()) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(`${url}?${new URLSearchParams({ query })}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) await throwApiErrorResponse(response, "搜索用户失败。");
        const { items } = versionRuntimeEditorSearchResultSchema.parse(await response.json());
        if (!controller.signal.aborted) setSearch({ query, accounts: items });
      } catch (cause) {
        if (!controller.signal.aborted)
          setSearch({ query, accounts: [], error: errorMessage(cause, "搜索用户失败。") });
      }
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [url, query]);

  function reloadRoster() {
    setError("");
    setSaved(undefined);
    setReload((current) => current + 1);
  }

  async function save() {
    if (!saved || !dirty || pending) return;
    setPending(true);
    setError("");
    try {
      const response = await fetch(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision: saved.revision,
          userIds: editors.map(({ id }) => id),
        }),
      });
      if (!response.ok) await throwApiErrorResponse(response, "保存版本白名单失败。");
      toast.success("当前版本执行资源白名单已保存。");
      onClose();
    } catch (cause) {
      setError(errorMessage(cause, "保存版本白名单失败。"));
      await showConcurrentModification(cause, reloadRoster);
    } finally {
      setPending(false);
    }
  }

  return (
    <ActionDialog
      open
      title="执行资源白名单"
      description={`版本 ${versionName}。已能访问项目的授权账号可上传此版本的 JDK 与依赖包，并触发已配置的 Jenkins 构建。`}
      dirty={dirty}
      protectUnsavedChanges
      closeDisabled={pending}
      onClose={onClose}
      footer={
        <>
          <Button disabled={pending} data-dialog-dismiss onClick={onClose}>
            取消
          </Button>
          <Button type="primary" disabled={!dirty} loading={pending} onClick={() => void save()}>
            保存白名单
          </Button>
        </>
      }
    >
      <div className="grid min-w-0 gap-3">
        {error ? <Alert showIcon type="error" title={error} /> : null}
        {saved ? (
          <Select<string[]>
            aria-label="白名单用户"
            className="w-full"
            mode="multiple"
            showSearch={{
              filterOption: false,
              searchValue: query,
              onSearch: (value) => setQuery(value.slice(0, 120)),
            }}
            open={searchOpen}
            onOpenChange={setSearchOpen}
            maxCount={VERSION_RUNTIME_EDITOR_LIMIT}
            disabled={pending}
            value={editors.map(({ id }) => id)}
            placeholder="按用户名或显示名称搜索已有账号"
            loading={Boolean(query.trim() && !currentSearch)}
            options={[...choices.values()].map(({ id, displayName, username, status }) => ({
              value: id,
              label: `${displayName === username ? username : `${displayName}（${username}）`}${status === "disabled" ? " · 已停用" : ""}`,
            }))}
            onChange={(ids) =>
              setEditors(
                ids.flatMap((id) => {
                  const account = choices.get(id);
                  return account ? [account] : [];
                }),
              )
            }
            onSelect={() => {
              setQuery("");
              setSearchOpen(false);
            }}
            notFoundContent={
              currentSearch?.error ?? (query.trim() ? "没有匹配的用户" : "输入关键词搜索用户")
            }
          />
        ) : error ? (
          <div>
            <Button onClick={reloadRoster}>重新加载</Button>
          </div>
        ) : (
          <div className="flex justify-center py-6">
            <Spin description="正在读取白名单" />
          </div>
        )}
      </div>
    </ActionDialog>
  );
}

function errorMessage(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}
