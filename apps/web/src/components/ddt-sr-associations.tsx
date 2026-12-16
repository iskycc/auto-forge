"use client";

import { ddtScopeParameters } from "@/lib/ddt-scope-query";
import { Badge } from "./ui/badge";
import { Switch } from "antd";
import { EmptyState } from "@/components/ui/empty-state";

import { Notice } from "@/components/ui/notice";

import { Disclosure } from "@/components/ui/disclosure";

import { Card } from "@/components/ui/card";

import { cn } from "@/lib/utils";
import { uiPatterns } from "@/components/ui/patterns";

import type {
  DdtScope,
  DdtSrExecutionMapping,
  DdtSrExecutionMappingPage,
  DdtExecutionClass,
  DdtExecutionClassRangePage,
} from "@autoforge/domain";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Code2, Link2, Search, Settings2, RefreshCw } from "lucide-react";
import { DdtAssociationFileTransfer } from "./ddt-association-file-transfer";
import { DdtRequirementCategoriesDialog } from "./ddt-requirement-categories-dialog";
import { ActionDialog } from "./action-dialog";
import { Button, Input } from "./ui";
import { useConfirm, useToast } from "./ui-feedback";
import { requestDdtJson } from "@/lib/ddt-client";
import { clearBrowserSnapshots } from "@/lib/browser-read-cache";

type Endpoint = (path: string, query?: Record<string, string>) => string;
const jsonHeaders = { "content-type": "application/json" };
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "操作失败，请重试。";
}

export function DdtSrAssociations({ scope, canManage }: { scope: DdtScope; canManage: boolean }) {
  const params = useSearchParams();
  const query = params.get("query") ?? "";
  const [result, setResult] = useState<DdtSrExecutionMappingPage>({ items: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const onlyUnlinked = params.get("srAssociation") !== "all";
  const resultRef = useRef(result);
  useEffect(() => {
    resultRef.current = result;
  }, [result]);
  const [dialog, setDialog] = useState<DdtSrExecutionMapping | "range" | "categories" | null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const endpoint: Endpoint = useCallback(
    (path, extra = {}) => {
      const query = ddtScopeParameters(scope);
      for (const [key, value] of Object.entries(extra)) query.set(key, value);
      return `/api/v1/ddt/${path}?${query}`;
    },
    [scope],
  );
  const toast = useToast();
  const confirm = useConfirm();
  const load = useCallback(
    async (cursor?: string, preserveLoaded = false) => {
      activeRequest.current?.abort();
      const controller = new AbortController();
      activeRequest.current = controller;
      setLoading(true);
      setError("");
      try {
        const targetCount = preserveLoaded ? resultRef.current.items.length : 0;
        let nextCursor = cursor;
        let page: DdtSrExecutionMappingPage;
        const items: DdtSrExecutionMapping[] = [];
        do {
          page = await requestDdtJson<DdtSrExecutionMappingPage>(
            endpoint("sr-mappings", {
              query,
              limit: "60",
              onlyUnlinked: String(onlyUnlinked),
              ...(nextCursor ? { cursor: nextCursor } : {}),
            }),
            { signal: controller.signal, ...(preserveLoaded ? { cache: "reload" as const } : {}) },
          );
          if (controller.signal.aborted) return;
          items.push(...page.items);
          nextCursor = page.nextCursor;
        } while (preserveLoaded && nextCursor && items.length < targetCount);
        setResult((previous) => ({
          ...page,
          items: cursor ? [...previous.items, ...items] : items,
        }));
      } catch (failure) {
        if (!controller.signal.aborted) setError(errorMessage(failure));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [endpoint, query, onlyUnlinked],
  );
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => {
      window.clearTimeout(timer);
      activeRequest.current?.abort();
    };
  }, [load]);
  const reload = () => {
    clearBrowserSnapshots();
    void load(undefined, true);
  };
  const unlink = async (mapping: DdtSrExecutionMapping) => {
    if (
      !(await confirm({
        title: `解除 ${mapping.srNum} 的关联`,
        description:
          "本 SR 下所有用例将没有执行类，新执行会被预检阻止。已创建的执行记录保持原快照。",
        confirmLabel: "解除关联",
      }))
    )
      return;
    setLoading(true);
    try {
      await requestDdtJson(endpoint("sr-categories"), {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          srNum: mapping.srNum,
          categoryId: null,
          expectedRevision: mapping.revision,
        }),
      });
      toast.success(`已解除 SR ${mapping.srNum} 的需求分类。`);
      reload();
    } catch (failure) {
      toast.error(errorMessage(failure));
      setLoading(false);
    }
  };
  return (
    <Card
      as="section"
      className={cn(
        "ddt-sr-associations card",
        ddtSrAssociationsStyles["ddt-sr-associations"],
        uiPatterns["card"],
      )}
      aria-label="SR 关联工作台"
    >
      <div
        className={cn(
          "ddt-association-toolbar",
          ddtSrAssociationsStyles["ddt-association-toolbar"],
        )}
      >
        <form
          className={"search-field"}
          onSubmit={(event) => {
            event.preventDefault();
            const url = new URL(window.location.href);
            const search = String(new FormData(event.currentTarget).get("query") ?? "").trim();
            if (search) url.searchParams.set("query", search);
            else url.searchParams.delete("query");
            window.history.pushState(null, "", url);
          }}
        >
          <Search size={16} />
          <Input
            aria-label="搜索 SR"
            placeholder="按 SR 前缀搜索"
            key={query}
            name="query"
            defaultValue={query}
            disabled={loading}
          />
          <Button
            className={cn(
              "button button-secondary",
              uiPatterns["button"],
              uiPatterns["button-secondary"],
            )}
            type="submit"
            disabled={loading}
          >
            搜索
          </Button>
        </form>
        <label className="flex min-h-8 shrink-0 cursor-pointer items-center gap-2 text-sm">
          <Switch
            size="small"
            aria-label="仅显示未关联 SR"
            checked={onlyUnlinked}
            onChange={(checked) => {
              const url = new URL(window.location.href);
              if (checked) url.searchParams.delete("srAssociation");
              else url.searchParams.set("srAssociation", "all");
              window.history.pushState(null, "", url);
            }}
          />
          仅显示未关联 SR
        </label>
        <Button
          className={cn(
            "button button-secondary",
            uiPatterns["button"],
            uiPatterns["button-secondary"],
          )}
          disabled={loading}
          onClick={reload}
        >
          <RefreshCw size={15} />
          刷新
        </Button>
        <Button
          className={cn(
            "button button-secondary",
            uiPatterns["button"],
            uiPatterns["button-secondary"],
          )}
          onClick={() => setDialog("range")}
        >
          <Settings2 size={15} />
          {canManage ? "配置测试类范围" : "查看测试类范围"}
        </Button>
        <Button
          className={cn(
            "button button-primary",
            uiPatterns["button"],
            uiPatterns["button-primary"],
          )}
          onClick={() => setDialog("categories")}
        >
          <Settings2 size={15} />
          {canManage ? "配置需求分类" : "查看需求分类"}
        </Button>
      </div>
      <p className={cn("ddt-association-hint", ddtSrAssociationsStyles["ddt-association-hint"])}>
        配置顺序：① 加入候选测试类 → ② 新建需求分类并绑定执行类 → ③ 给 SR 设置分类。 SR
        下全部用例继承该类，后续导入也会自动继承。
      </p>
      <DdtAssociationFileTransfer
        url={endpoint("association-config")}
        canManage={canManage}
        onImported={reload}
      />
      {!canManage ? (
        <Notice tone="info" className={cn("inline-notice", uiPatterns["inline-notice"])}>
          当前账号只可查看；配置需要用例管理权限。
        </Notice>
      ) : null}
      {error ? (
        <Notice
          tone="error"
          className={cn("inline-notice error", uiPatterns["inline-notice"], uiPatterns["error"])}
          role="alert"
        >
          {error}
          <Button
            className={cn(
              "button button-secondary",
              uiPatterns["button"],
              uiPatterns["button-secondary"],
            )}
            onClick={reload}
          >
            重试
          </Button>
        </Notice>
      ) : null}
      <div
        className={cn("ddt-sr-table", ddtSrAssociationsStyles["ddt-sr-table"])}
        aria-busy={loading}
      >
        <div
          className={cn(
            "ddt-sr-row ddt-sr-table-heading",
            ddtSrAssociationsStyles["ddt-sr-row"],
            ddtSrAssociationsStyles["ddt-sr-table-heading"],
          )}
        >
          <span>SR / 业务分组</span>
          <span>用例数</span>
          <span>需求分类 / 执行类</span>
          <span>状态</span>
          <span>操作</span>
        </div>
        {result.items.map((mapping) => (
          <div
            className={cn("ddt-sr-row", ddtSrAssociationsStyles["ddt-sr-row"])}
            key={mapping.srNum}
            data-sr={mapping.srNum}
          >
            <strong>{mapping.srNum}</strong>
            <span>{mapping.caseCount.toLocaleString()}</span>
            <div className={cn("ddt-sr-class", ddtSrAssociationsStyles["ddt-sr-class"])}>
              <strong>
                {mapping.category?.name ?? (mapping.executionClass ? "历史直接关联" : "尚未分类")}
              </strong>
              <code>
                {mapping.executionClass?.className ??
                  (mapping.category
                    ? "分类执行类已删除，请编辑分类"
                    : "本 SR 下用例共享一个测试类")}
              </code>
            </div>
            <Badge
              variant={
                mapping.legacyConflict ||
                (mapping.category && !mapping.executionClass) ||
                (mapping.executionClass &&
                  (!mapping.executionClass.enabled || mapping.executionClass.archived))
                  ? "warning"
                  : mapping.executionClass
                    ? "success"
                    : "secondary"
              }
            >
              {mapping.legacyConflict
                ? "旧关联待确认"
                : mapping.executionClass
                  ? !mapping.executionClass.enabled || mapping.executionClass.archived
                    ? "测试类不可用"
                    : "已关联"
                  : mapping.category
                    ? "测试类不可用"
                    : "未关联"}
            </Badge>
            <div className={cn("ddt-sr-actions", ddtSrAssociationsStyles["ddt-sr-actions"])}>
              {canManage ? (
                <>
                  <Button
                    className={cn(
                      "button button-secondary",
                      uiPatterns["button"],
                      uiPatterns["button-secondary"],
                    )}
                    disabled={loading}
                    onClick={() => setDialog(mapping)}
                    aria-label={`设置 ${mapping.srNum} 的分类`}
                  >
                    <Link2 size={14} />
                    {mapping.category ? "更换分类" : "设置分类"}
                  </Button>
                  {mapping.category || mapping.executionClass ? (
                    <Button
                      className={cn("button button-ghost", uiPatterns["button"])}
                      disabled={loading}
                      onClick={() => void unlink(mapping)}
                      aria-label={`解除 ${mapping.srNum} 的关联`}
                    >
                      解除
                    </Button>
                  ) : null}
                </>
              ) : (
                <span>只读</span>
              )}
            </div>
            {mapping.legacyConflict ? (
              <p className={cn("ddt-sr-conflict", ddtSrAssociationsStyles["ddt-sr-conflict"])}>
                此 SR
                原有用例关联了不同测试类，请确认统一的执行类后再执行。原始关联保留用于升级核对。
              </p>
            ) : null}
          </div>
        ))}
      </div>
      {!loading && !error && !result.items.length ? (
        <EmptyState className={cn("empty-state", uiPatterns["empty-state"])}>
          <Code2 size={24} />
          <strong>
            {query ? "没有匹配的 SR" : onlyUnlinked ? "没有待关联的 SR" : "当前范围还没有 SR"}
          </strong>
          <p>
            {onlyUnlinked
              ? "可关闭“仅显示未关联 SR”查看已有映射，或导入新的 DDT 用例。"
              : "导入 DDT 用例后，其 srNum 会显示在这里。"}
          </p>
        </EmptyState>
      ) : null}
      <footer
        className={cn("ddt-association-footer", ddtSrAssociationsStyles["ddt-association-footer"])}
      >
        <span>{loading ? "正在读取 SR 关联…" : `已显示 ${result.items.length} 个 SR`}</span>
        {result.nextCursor ? (
          <Button
            className={cn(
              "button button-secondary",
              uiPatterns["button"],
              uiPatterns["button-secondary"],
            )}
            disabled={loading}
            onClick={() => void load(result.nextCursor)}
          >
            加载更多 SR
          </Button>
        ) : null}
      </footer>
      {dialog === "range" ? (
        <DdtExecutionClassesDialog
          endpoint={endpoint}
          canManage={canManage}
          onClose={() => {
            setDialog(null);
            reload();
          }}
        />
      ) : dialog ? (
        <DdtRequirementCategoriesDialog
          endpoint={endpoint}
          mapping={dialog === "categories" ? null : dialog}
          canManage={canManage}
          onClose={() => {
            setDialog(null);
            if (dialog === "categories") reload();
          }}
          onSaved={() => {
            setDialog(null);
            reload();
          }}
        />
      ) : null}
    </Card>
  );
}

function DdtExecutionClassesDialog({
  endpoint,
  canManage,
  onClose,
}: {
  endpoint: Endpoint;
  canManage: boolean;
  onClose(): void;
}) {
  const [range, setRange] = useState<DdtExecutionClassRangePage>({ revision: 0, items: [] });
  const [candidates, setCandidates] = useState<DdtExecutionClass[]>([]);
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [selectedAdds, setSelectedAdds] = useState<string[]>([]);
  const [selectedRemoves, setSelectedRemoves] = useState<string[]>([]);
  const [progress, setProgress] = useState("");
  const [results, setResults] = useState<Array<{ name: string; message: string }>>([]);
  const available = candidates.filter(
    (item) =>
      item.enabled &&
      !item.archived &&
      !range.items.some((included) => included.caseDefinitionId === item.caseDefinitionId),
  );
  const toggle = (ids: string[], id: string) =>
    ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id];
  const activeRequest = useRef<AbortController | null>(null);
  const toast = useToast();
  const load = useCallback(
    async (cursor?: string) => {
      activeRequest.current?.abort();
      const controller = new AbortController();
      activeRequest.current = controller;
      setLoading(true);
      setError("");
      try {
        const [page, found] = await Promise.all([
          requestDdtJson<DdtExecutionClassRangePage>(
            endpoint("execution-range", {
              query: "",
              limit: "60",
              ...(cursor ? { cursor } : {}),
            }),
            { signal: controller.signal, cache: "reload" },
          ),
          !canManage
            ? Promise.resolve({ items: [] as DdtExecutionClass[] })
            : requestDdtJson<{ items: DdtExecutionClass[] }>(
                endpoint("execution-classes", { query, limit: "50" }),
                { signal: controller.signal, cache: "reload" },
              ),
        ]);
        if (controller.signal.aborted) return;
        setRange((previous) =>
          cursor ? { ...page, items: [...previous.items, ...page.items] } : page,
        );
        setCandidates(found.items);
      } catch (failure) {
        if (!controller.signal.aborted) setError(errorMessage(failure));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [endpoint, query, canManage],
  );
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => {
      window.clearTimeout(timer);
      activeRequest.current?.abort();
    };
  }, [load]);
  const changeRange = async (items: DdtExecutionClass[], included: boolean) => {
    if (saving || !items.length) return;
    setSaving(true);
    setError("");
    const outcomes: Array<{ name: string; message: string }> = [];
    let failureMessage = "";
    let revision = range.revision;
    try {
      for (const item of items) {
        setProgress(`正在保存 ${outcomes.length + 1} / ${items.length}`);
        try {
          await requestDdtJson(endpoint("execution-range"), {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({
              caseDefinitionId: item.caseDefinitionId,
              className: item.className,
              included,
              expectedRevision: revision,
            }),
          });
          // Both repository adapters advance the configuration revision once per successful mutation.
          revision += 1;
          outcomes.push({ name: item.className, message: included ? "已加入" : "已移除" });
          (included ? setSelectedAdds : setSelectedRemoves)((ids) =>
            ids.filter((id) => id !== item.caseDefinitionId),
          );
        } catch (failure) {
          failureMessage = `${item.className}：${errorMessage(failure)} 已保存 ${outcomes.length} / ${items.length} 项；后续项目未执行，请刷新后检查。`;
          outcomes.push({ name: item.className, message: errorMessage(failure) });
          break;
        }
      }
      setResults(outcomes);
      await load();
      if (failureMessage) {
        setError(failureMessage);
        toast.error(failureMessage);
      } else toast.success(`已${included ? "加入" : "移除"} ${items.length} 个测试类。`);
    } finally {
      setProgress("");
      setSaving(false);
    }
  };
  return (
    <ActionDialog
      open
      closeDisabled={saving}
      protectUnsavedChanges
      dirty={selectedAdds.length > 0 || selectedRemoves.length > 0}
      title="测试类候选范围"
      description="仅维护当前项目版本和测试阶段需要执行 DDT 的测试类。仍被需求分类或 SR 使用的类需先解除引用。"
      className={cn("ddt-association-dialog", ddtSrAssociationsStyles["ddt-association-dialog"])}
      onClose={() => {
        if (!saving) onClose();
      }}
    >
      {error ? (
        <Notice
          tone="error"
          className={cn("inline-notice error", uiPatterns["inline-notice"], uiPatterns["error"])}
          role="alert"
        >
          {error}
          <Button
            className={cn(
              "button button-secondary",
              uiPatterns["button"],
              uiPatterns["button-secondary"],
            )}
            disabled={loading || saving}
            onClick={() => {
              void load();
            }}
          >
            刷新范围
          </Button>
        </Notice>
      ) : null}
      {canManage ? (
        <form
          className={"search-field"}
          onSubmit={(event) => {
            event.preventDefault();
            setSelectedAdds([]);
            setQuery(draft.trim());
          }}
        >
          <Search size={16} />
          <Input
            aria-label="搜索测试类"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="搜索当前阶段的类名、包路径或用例名称"
            disabled={saving}
          />
          <Button
            className={cn(
              "button button-secondary",
              uiPatterns["button"],
              uiPatterns["button-secondary"],
            )}
            type="submit"
            disabled={loading || saving}
          >
            搜索
          </Button>
        </form>
      ) : null}
      <div
        className={
          !canManage
            ? cn(
                "ddt-association-class-panels single",
                ddtSrAssociationsStyles["ddt-association-class-panels"],
              )
            : cn(
                "ddt-association-class-panels",
                ddtSrAssociationsStyles["ddt-association-class-panels"],
              )
        }
      >
        <section aria-label="候选测试类范围">
          <h3>已加入范围</h3>
          {canManage ? (
            <div
              className={cn(
                "class-selection-actions",
                ddtSrAssociationsStyles["class-selection-actions"],
              )}
            >
              <Button
                type="button"
                size="compact"
                disabled={loading || saving || !range.items.length}
                onClick={() => setSelectedRemoves(range.items.map((item) => item.caseDefinitionId))}
              >
                全选已加载
              </Button>
              <Button
                type="button"
                size="compact"
                disabled={saving || !selectedRemoves.length}
                onClick={() => setSelectedRemoves([])}
              >
                取消选择
              </Button>
              <Button
                type="button"
                size="compact"
                disabled={loading || saving || !selectedRemoves.length}
                onClick={() =>
                  void changeRange(
                    range.items.filter((item) => selectedRemoves.includes(item.caseDefinitionId)),
                    false,
                  )
                }
              >
                移除选中（{selectedRemoves.length}）
              </Button>
            </div>
          ) : null}
          <div
            className={cn(
              "ddt-association-class-list",
              ddtSrAssociationsStyles["ddt-association-class-list"],
            )}
          >
            {range.items.map((item) => (
              <div
                className={cn(
                  "ddt-association-class-item",
                  ddtSrAssociationsStyles["ddt-association-class-item"],
                )}
                key={item.caseDefinitionId}
              >
                <>
                  {canManage ? (
                    <Input
                      type="checkbox"
                      aria-label={`选择移除 ${item.className}`}
                      disabled={loading || saving}
                      checked={selectedRemoves.includes(item.caseDefinitionId)}
                      onChange={() =>
                        setSelectedRemoves((ids) => toggle(ids, item.caseDefinitionId))
                      }
                    />
                  ) : null}
                  <ClassLabel item={item} />
                  {canManage ? (
                    <Button
                      className={cn(
                        "button button-secondary",
                        uiPatterns["button"],
                        uiPatterns["button-secondary"],
                      )}
                      disabled={loading || saving}
                      onClick={() => void changeRange([item], false)}
                      aria-label={`移除 ${item.className}`}
                    >
                      移除
                    </Button>
                  ) : null}
                </>
              </div>
            ))}
          </div>
          {!loading && !range.items.length ? (
            <EmptyState
              className={cn(
                "ddt-association-hint",
                ddtSrAssociationsStyles["ddt-association-hint"],
              )}
            >
              候选范围为空。从右侧加入需要执行 DDT 的测试类。
            </EmptyState>
          ) : null}
          {range.nextCursor ? (
            <Button
              className={cn(
                "button button-secondary",
                uiPatterns["button"],
                uiPatterns["button-secondary"],
              )}
              disabled={loading || saving}
              onClick={() => void load(range.nextCursor)}
            >
              加载更多候选类
            </Button>
          ) : null}
        </section>
        {canManage ? (
          <section aria-label="可加入的测试类">
            <h3>从 TestNG 用例库添加</h3>
            <div
              className={cn(
                "class-selection-actions",
                ddtSrAssociationsStyles["class-selection-actions"],
              )}
            >
              <Button
                type="button"
                size="compact"
                disabled={loading || saving || !available.length}
                onClick={() => setSelectedAdds(available.map((item) => item.caseDefinitionId))}
              >
                全选可加入
              </Button>
              <Button
                type="button"
                size="compact"
                disabled={saving || !selectedAdds.length}
                onClick={() => setSelectedAdds([])}
              >
                取消选择
              </Button>
              <Button
                type="button"
                size="compact"
                disabled={loading || saving || !selectedAdds.length}
                onClick={() =>
                  void changeRange(
                    available.filter((item) => selectedAdds.includes(item.caseDefinitionId)),
                    true,
                  )
                }
              >
                加入选中（{selectedAdds.length}）
              </Button>
            </div>
            <div
              className={cn(
                "ddt-association-class-list",
                ddtSrAssociationsStyles["ddt-association-class-list"],
              )}
            >
              {candidates.map((item) => (
                <div
                  className={cn(
                    "ddt-association-class-item",
                    ddtSrAssociationsStyles["ddt-association-class-item"],
                  )}
                  key={item.caseDefinitionId}
                >
                  <Input
                    type="checkbox"
                    aria-label={`选择加入 ${item.className}`}
                    disabled={
                      loading ||
                      saving ||
                      !available.some(
                        (candidate) => candidate.caseDefinitionId === item.caseDefinitionId,
                      )
                    }
                    checked={selectedAdds.includes(item.caseDefinitionId)}
                    onChange={() => setSelectedAdds((ids) => toggle(ids, item.caseDefinitionId))}
                  />
                  <ClassLabel item={item} />
                  <Button
                    className={cn(
                      "button button-secondary",
                      uiPatterns["button"],
                      uiPatterns["button-secondary"],
                    )}
                    disabled={
                      loading ||
                      saving ||
                      !item.enabled ||
                      item.archived ||
                      range.items.some(
                        (allowed) => allowed.caseDefinitionId === item.caseDefinitionId,
                      )
                    }
                    onClick={() => void changeRange([item], true)}
                    aria-label={`加入 ${item.className}`}
                  >
                    {range.items.some(
                      (allowed) => allowed.caseDefinitionId === item.caseDefinitionId,
                    )
                      ? "已加入"
                      : "加入"}
                  </Button>
                </div>
              ))}
            </div>
            {!loading && !candidates.length ? (
              <EmptyState
                className={cn(
                  "ddt-association-hint",
                  ddtSrAssociationsStyles["ddt-association-hint"],
                )}
              >
                没有匹配的测试类，请核对关键词及当前项目、版本和阶段，并确认 JAR 已导入且未归档。
              </EmptyState>
            ) : null}
            {candidates.length === 50 ? (
              <p
                className={cn(
                  "ddt-association-hint",
                  ddtSrAssociationsStyles["ddt-association-hint"],
                )}
              >
                显示前 50 个匹配类，请用搜索缩小范围。
              </p>
            ) : null}
          </section>
        ) : null}
      </div>
      {results.length ? (
        <Disclosure
          header={<>本次操作结果（{results.length} 项）</>}
          className={cn("class-change-results", ddtSrAssociationsStyles["class-change-results"])}
        >
          <ul>
            {results.map((item) => (
              <li key={item.name}>
                <code>{item.name}</code> · {item.message}
              </li>
            ))}
          </ul>
        </Disclosure>
      ) : null}
      <footer
        className={cn("ddt-association-footer", ddtSrAssociationsStyles["ddt-association-footer"])}
      >
        <span>
          {saving
            ? progress
            : loading
              ? "正在读取测试类…"
              : "勾选不会保存；点击加入或移除后立即保存，批量逐项顺序执行"}
        </span>
        <Button
          className={cn(
            "button button-secondary",
            uiPatterns["button"],
            uiPatterns["button-secondary"],
          )}
          data-dialog-dismiss
          disabled={saving}
          onClick={onClose}
        >
          完成
        </Button>
      </footer>
    </ActionDialog>
  );
}
function ClassLabel({ item }: { item: DdtExecutionClass }) {
  return (
    <span
      className={cn(
        "ddt-association-class-label",
        ddtSrAssociationsStyles["ddt-association-class-label"],
      )}
    >
      <strong>{item.displayName}</strong>
      <code>{item.className}</code>
      {!item.enabled || item.archived ? <small>测试类已停用或归档</small> : null}
    </span>
  );
}

const ddtSrAssociationsStyles = {
  "class-change-results": "mt-3 [overflow-wrap:anywhere] text-muted-foreground",
  "class-selection-actions": "flex flex-wrap gap-1 my-2",
  "ddt-association-class-item":
    "flex items-center gap-3 p-3 border-b border-solid border-border [&_>_.ddt-association-class-label]:flex-1 [&_label]:flex [&_label]:items-center [&_label]:gap-3 [&_label]:w-full [&_label]:cursor-pointer [&_strong]:text-sm [&_strong]:[overflow-wrap:anywhere] [&_.button]:shrink-0",
  "ddt-association-class-label":
    "flex flex-col gap-1 min-w-0 [&_code]:text-xs [&_code]:text-muted-foreground [&_code]:[overflow-wrap:anywhere]",
  "ddt-association-class-list": "max-h-[360px] overflow-y-auto",
  "ddt-association-class-panels":
    "grid grid-cols-[minmax(0,_1fr)_minmax(0,_1fr)] gap-5 [&.single]:grid-cols-[minmax(0,_1fr)] [&_h3]:text-sm [&_h3]:[margin:16px_0_8px]",
  "ddt-association-dialog":
    "w-[min(960px,_calc(100vw_-_20px))] max-w-none [&_.search-field]:flex [&_.search-field]:items-center [&_.search-field]:gap-2 [&_.search-field]:min-w-0 [&_.search-field_>.ui-field-feedback]:flex-1 [&_.search-field_>.ui-field-feedback]:w-0 [&_.search-field_input]:w-full [&_.search-field_input]:min-w-0 [&_.inline-notice]:mb-3",
  "ddt-association-footer":
    "flex items-center gap-3 mt-4 [&_>_span]:flex-1 [&_>_span]:text-muted-foreground [&_>_span]:text-sm",
  "ddt-association-hint": "text-muted-foreground text-sm leading-[1.6] my-4 mx-0",
  "ddt-association-toolbar":
    "flex items-center gap-3 [&_.search-field]:flex-1 [&_.search-field]:flex [&_.search-field]:items-center [&_.search-field]:gap-2 [&_.search-field]:min-w-0 [&_.search-field_>.ui-field-feedback]:flex-1 [&_.search-field_>.ui-field-feedback]:w-0 [&_.search-field_input]:w-full [&_.search-field_input]:min-w-0",
  "ddt-association-warning": "font-semibold",
  "ddt-sr-actions": "flex items-center gap-1 [&_.button]:px-2",
  "ddt-sr-associations": "p-5",
  "ddt-sr-class":
    "min-w-0 [overflow-wrap:anywhere] flex flex-col gap-1 [&_code]:text-xs [&_code]:text-muted-foreground [&_code]:[overflow-wrap:anywhere]",
  "ddt-sr-conflict": "col-span-full m-0 text-muted-foreground",
  "ddt-sr-row":
    "grid grid-cols-[minmax(100px,_1fr)_64px_minmax(160px,_2fr)_100px_160px] gap-3 items-center p-4 text-sm [&_+_.ddt-sr-row]:border-t [&_+_.ddt-sr-row]:border-solid [&_+_.ddt-sr-row]:border-border [&_>_strong]:min-w-0 [&_>_strong]:[overflow-wrap:anywhere]",
  "ddt-sr-table": "border border-solid border-border rounded-lg overflow-hidden",
  "ddt-sr-table-heading": "bg-muted text-muted-foreground font-semibold",
} as const;
