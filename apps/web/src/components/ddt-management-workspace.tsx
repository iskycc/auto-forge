"use client";
import { CASE_SUITE_MEMBER_REMARK_LIMIT } from "@autoforge/contracts";
import { appendDdtUploadFiles, ddtUploadFileKey } from "@/lib/ddt-upload-selection";
import { DdtRequirementCategoryFilter } from "./ddt-requirement-category-filter";
import {
  collectFilteredDdtCaseIds,
  ddtCaseFilterParameters,
} from "@/lib/ddt-filtered-case-selection";
import { DdtImportFileResults } from "./ddt-import-file-results";
import { DdtRecycleBrowser } from "./ddt-recycle-browser";
import { DdtScopeClearDialog } from "./ddt-scope-clear-dialog";
import type { DdtRecycleGroupPage } from "@autoforge/contracts";
import { ddtImportStatusLabel as statusLabel } from "@/lib/ddt-import-status";
import {
  DDT_BULK_MUTATION_LIMIT,
  ddtImportJobSummaryPageSchema,
  type DdtImportJobSummary,
} from "@autoforge/contracts";
import { DdtChangeReview } from "./ddt-change-review";
import { Radio, Upload as AntUpload } from "antd";
import { Progress } from "@/components/ui/progress";

import { Badge } from "@/components/ui/badge";

import { LoadingIcon } from "@/components/ui/loading-icon";

import { Notice } from "@/components/ui/notice";

import { EmptyState } from "@/components/ui/empty-state";

import { Tabs } from "./ui/tabs";
import { Disclosure } from "@/components/ui/disclosure";

import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { uiPatterns } from "@/components/ui/patterns";

import {
  browserCacheEpoch,
  readBrowserSnapshot,
  writeBrowserSnapshot,
  clearBrowserSnapshots,
} from "@/lib/browser-read-cache";
import type { DdtScope as Scope, DdtCaseSummary as CaseSummary, DdtCase } from "@autoforge/domain";
import {
  DdtCaseBrowser,
  DdtCaseDetail,
  type DdtEditorStatus,
  type DdtHistoryItem,
} from "@/components/ddt-case-browser";
import { formatPlatformDateTime } from "@/lib/platform-date-time";
import { parseExportFilename } from "@/lib/run-batch-export";
import { ActionDialog } from "./action-dialog";
import { DdtSrTagManager } from "./ddt-sr-tag-manager";
import { DdtCaseInspector } from "./ddt-case-inspector";
import { DdtCaseSelectionDialog } from "./ddt-case-selection-dialog";
import { RemoveDdtFromSuiteDialog } from "./remove-ddt-from-suite-dialog";
import { DdtInheritanceDialog, type DdtInheritanceVersion } from "./ddt-inheritance-dialog";
import type {
  DdtExecutionStatistics,
  DdtImportColumnConflict as ColumnConflict,
  DdtImportColumnResolution as ColumnResolution,
} from "@autoforge/contracts";
import {
  columnResolutionIdentity,
  columnResolutionKey,
  requiredConflictColumnName,
  type LocatedColumnConflict,
} from "@/lib/ddt-column-resolution";
import { DdtExecutionChart } from "./ddt-execution-chart";
import { DdtValueSearch } from "./ddt-value-search";
import { DdtApiReference, type DdtScopeLabels } from "./ddt-api-reference";

import {
  ArchiveRestore,
  AlertTriangle,
  BarChart3,
  Boxes,
  Code2,
  CopyPlus,
  Download,
  FileSpreadsheet,
  Filter,
  Globe2,
  Layers3,
  ListPlus,
  PencilLine,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { updateDirectoryLocation } from "@/lib/directory-location";
import { inheritWorkspaceHref } from "@/lib/workspace-location";
import { useWorkspaceScope } from "./workspace-navigation";
import type { ReactNode } from "react";

import { Button, Input, OperationProgress, Select, Textarea } from "@/components/ui";
import { LoadingState } from "@/components/loading-state";
import { uploadWithProgress } from "@/lib/upload-with-progress";
import { useConfirm, useToast } from "@/components/ui-feedback";
import { useConcurrentModificationFeedback } from "@/components/concurrent-modification-feedback";
import { readApiError } from "@/lib/client-api";
import { ddtImportCaseIdsCsv } from "@/lib/ddt-import-case-ids-export";
import { canAddDdtImportToTask, ddtImportTaskCaseIds } from "@/lib/ddt-import-task-selection";

type HistoryItem = DdtHistoryItem;
type Dashboard = {
  caseCount: number;
  groupCount: number;
  sourceCount: number;
  journeyCount: number;
  importedToday: number;
  updatedToday: number;
  groups: Array<{ srNum: string; count: number }>;
  timeline: Array<{ date: string; count: number }>;
  execution?: DdtExecutionStatistics;
};
type ImportFile = {
  id: string;
  fileName: string;
  archiveEntryName?: string;
  status: string;
  rowCount: number;
  insertedCount: number;
  updatedCount: number;
  unchangedCount: number;
  errorSummary?: string;
};
type ImportUpload = {
  id: string;
  fileName: string;
  columnConflicts?: ColumnConflict[];
};
type ImportJob = Scope & {
  id: string;
  status: string;
  progressPercent: number;
  totalFiles: number;
  validFiles: number;
  totalRows: number;
  insertedCount: number;
  updatedCount: number;
  unchangedCount: number;
  skippedCount: number;
  failedFiles: number;
  errorSummary?: string;
  uploads: ImportUpload[];
  files: ImportFile[];
  createdAt: string;
};
type TemplateRule = {
  field: string;
  required: boolean;
  type: "string" | "number" | "boolean" | "date";
};
type Template = Scope & {
  id: string;
  srNum: string;
  name: string;
  description: string;
  rules: TemplateRule[];
  revision: number;
};
type WorkspaceTab =
  "overview" | "cases" | "imports" | "templates" | "recycle" | "api" | "search" | "reviews";

function workspaceTab(value: string | null): WorkspaceTab {
  return value === "cases" ||
    value === "imports" ||
    value === "templates" ||
    value === "recycle" ||
    value === "api" ||
    value === "search" ||
    value === "reviews"
    ? value
    : "overview";
}

const DDT_IMPORT_FILE_ACCEPT = ".xlsx,.xls,.xlsb,.csv,.ods,.zip";
const DDT_IMPORT_FILE_EXTENSIONS = new Set(["xlsx", "xls", "xlsb", "csv", "ods", "zip"]);
const DDT_TERMINAL_IMPORT_STATES = new Set([
  "succeeded",
  "partially_succeeded",
  "failed",
  "cancelled",
]);

const discardDdtEdits = {
  title: "放弃未保存的修改",
  description: "当前用例仍有未保存的编辑，切换后这些修改将被丢弃。",
  confirmLabel: "放弃修改",
  cancelLabel: "继续编辑",
  tone: "warning",
} as const;

const emptyDashboard: Dashboard = {
  caseCount: 0,
  groupCount: 0,
  sourceCount: 0,
  journeyCount: 0,
  importedToday: 0,
  updatedToday: 0,
  groups: [],
  timeline: [],
};

export function DdtManagementWorkspace({
  scope,
  scopeLabels,
  canManage,
  canManageSuites,
  canRun,
  suites,
  versions,
}: {
  scope: Scope;
  scopeLabels: DdtScopeLabels;
  canManage: boolean;
  canManageSuites: boolean;
  canRun: boolean;
  suites: Array<{ id: string; name: string }>;
  versions: DdtInheritanceVersion[];
}) {
  const confirmAction = useConfirm();
  const showConcurrentModification = useConcurrentModificationFeedback();
  const toast = useToast();
  const router = useRouter();
  const workspaceScope = useWorkspaceScope();
  const searchParameters = useSearchParams();
  const isJourney = scope.caseKind === "journey";
  const managementTab = isJourney ? "ddt-journey" : "ddt";
  const isCurrentWorkspace = searchParameters.get("tab") === managementTab;
  const requestedTab = workspaceTab(searchParameters.get("ddtView"));
  const [tab, setActiveTab] = useState<WorkspaceTab>(requestedTab);
  const isApiTab = tab === "api";
  const isIndependentTab = isApiTab || tab === "search" || tab === "reviews" || tab === "recycle";
  const setTab = (value: WorkspaceTab) => {
    // Let the guarded URL synchronization below commit the selected tab. An
    // optimistic local change can be reverted by the previous URL snapshot.
    const url = new URL(window.location.href);
    url.searchParams.set("tab", managementTab);
    url.searchParams.set("ddtView", value);
    window.history.pushState(null, "", url.pathname + url.search);
  };
  const [dashboard, setDashboard] = useState(emptyDashboard);
  const [cases, setCases] = useState<CaseSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [templates, setTemplates] = useState<Template[]>([]);
  const [imports, setImports] = useState<DdtImportJobSummary[]>([]);
  const [deletedCaseCount, setDeletedCaseCount] = useState(0);
  const query = searchParameters.get("ddtQuery") ?? "";
  const srNum = searchParameters.get("ddtGroup") ?? "";
  const categoryIds = searchParameters.getAll("ddtCategory");
  const categoryKey = JSON.stringify(categoryIds);
  const advancedField = searchParameters.get("ddtField") ?? "";
  const advancedOperator = searchParameters.get("ddtOperator") ?? "contains";
  const advancedValue = searchParameters.get("ddtValue") ?? "";
  const linkedCaseId = searchParameters.get("ddtCaseId") ?? "";
  const requestedCaseId = linkedCaseId.length <= 512 ? linkedCaseId : "";
  const requestedPanel = searchParameters.get("ddtPanel");
  const requestedExecutionPreview =
    requestedPanel === "execution" || requestedPanel === "definition";
  const updateFilterUrl = (key: string, value: string) => {
    const url = new URL(window.location.href);
    url.searchParams.set("tab", managementTab);
    url.searchParams.set("ddtView", "cases");
    url.searchParams.delete("ddtCaseId");
    url.searchParams.delete("ddtPanel");
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
    window.history.pushState(null, "", url);
  };
  const setQuery = (value: string) => updateFilterUrl("ddtQuery", value);
  const setSrNum = (value: string) => updateFilterUrl("ddtGroup", value);
  const setAdvancedField = (value: string) => updateFilterUrl("ddtField", value);
  const setAdvancedOperator = (value: string) => updateFilterUrl("ddtOperator", value);
  const setAdvancedValue = (value: string) => updateFilterUrl("ddtValue", value);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selectionProgress, setSelectionProgress] = useState<number>();
  const selectionRequest = useRef<AbortController | null>(null);
  const [executionPreviewCaseId, setExecutionPreviewCaseId] = useState<string>();
  const [detail, setDetail] = useState<DdtCase>();
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [activeCaseId, setActiveCaseId] = useState("");
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [editorEpoch, setEditorEpoch] = useState(0);
  const editorStatus = useRef<DdtEditorStatus>("idle");
  const [editorMode, setEditorMode] = useState<DdtEditorStatus>("idle");
  const savingCase = editorMode === "saving";
  const [caseContentEpoch, setCaseContentEpoch] = useState(0);
  const detailContentEpoch = useRef(0);
  const detailRequest = useRef<AbortController | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);
  const moreRequest = useRef<AbortController | null>(null);
  const exportRequest = useRef<AbortController | null>(null);
  const [exporting, setExporting] = useState<"all" | "current">();
  useEffect(
    () => () => {
      moreRequest.current?.abort();
      exportRequest.current?.abort();
    },
    [
      query,
      srNum,
      categoryKey,
      advancedField,
      advancedOperator,
      advancedValue,
      tab,
      scope.projectId,
      scope.projectVersionId,
      scope.testStageId,
    ],
  );
  const [busy, setBusy] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [showImport, setShowImport] = useState(false);
  const [showClear, setShowClear] = useState(false);
  const [showInheritance, setShowInheritance] = useState(false);
  const [showTemplate, setShowTemplate] = useState(false);
  const [showBulk, setShowBulk] = useState(false);
  const [showAddToSuite, setShowAddToSuite] = useState(false);
  const [importTaskSelection, setImportTaskSelection] = useState<{
    jobId: string;
    caseIds: string[];
  }>();
  const [loadingImportCaseIds, setLoadingImportCaseIds] = useState<string>();
  const importSelectionRequest = useRef<AbortController | null>(null);
  useEffect(() => () => importSelectionRequest.current?.abort(), []);
  const [showRemoveFromSuite, setShowRemoveFromSuite] = useState(false);
  const [showCaseSelection, setShowCaseSelection] = useState(false);
  const [deleteProgress, setDeleteProgress] = useState<{
    completed: number;
    total: number;
    label: string;
  }>();
  const hasLoaded = useRef(false);
  const loadGeneration = useRef(0);
  const observedImportStates = useRef(new Map<string, string>());
  const appliedFilters = useRef<{ key: string; url: string } | null>(null);
  const filterKey = JSON.stringify([
    query,
    srNum,
    categoryKey,
    advancedField,
    advancedOperator,
    advancedValue,
  ]);
  useEffect(
    () => () => selectionRequest.current?.abort(),
    [filterKey, tab, scope.projectId, scope.projectVersionId, scope.testStageId],
  );

  const { projectId, projectVersionId, testStageId, caseKind } = scope;
  const endpoint = useCallback(
    (path: string, extra?: URLSearchParams) => {
      const parameters = new URLSearchParams({ projectId, projectVersionId, testStageId });
      if (caseKind) parameters.set("caseKind", caseKind);
      if (path === "dashboard") parameters.set("statisticsVersion", "2");
      extra?.forEach((value, key) => parameters.append(key, value));
      // Separate substring results from browser snapshots of the former prefix-only query.
      if (path === "cases" && parameters.has("query")) parameters.set("queryMatch", "contains");
      return `/api/v1/ddt/${path}?${parameters.toString()}`;
    },
    [projectId, projectVersionId, testStageId, caseKind],
  );

  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    if (hasLoaded.current) setRefreshing(true);
    else setBusy(true);
    setError("");
    // A cold statistical projection must not delay the bounded case list.
    void requestJson<Dashboard>(endpoint("dashboard"))
      .then((next) => {
        if (generation === loadGeneration.current) setDashboard(next);
      })
      .catch((error: unknown) => {
        if (generation === loadGeneration.current) setError(messageOf(error));
      });
    try {
      const caseParameters = ddtCaseFilterParameters({
        query,
        srNum,
        categoryIds: JSON.parse(categoryKey) as string[],
        advancedField,
        advancedOperator,
        advancedValue,
      });
      const [initialCasePage, templatePage, importPage, recyclePage] = await Promise.all([
        requestJson<{ items: CaseSummary[]; nextCursor?: string }>(
          endpoint("cases", caseParameters),
        ),
        requestJson<{ items: Template[] }>(endpoint("templates")),
        requestJson<unknown>(endpoint("imports", new URLSearchParams({ view: "summary" }))).then(
          (page) => ddtImportJobSummaryPageSchema.parse(page),
        ),
        requestJson<DdtRecycleGroupPage>(endpoint("recycle/groups")),
      ]);
      if (generation !== loadGeneration.current) return;
      let casePage = initialCasePage;
      const importCompleted = importPage.items.some(
        (job) =>
          DDT_TERMINAL_IMPORT_STATES.has(job.status) &&
          observedImportStates.current.get(job.id) !== job.status,
      );
      if (importCompleted) {
        // Parallel reads can observe the case list before commit and the import
        // status after commit. Refresh once before publishing the terminal state,
        // otherwise polling stops with a stale (possibly empty) list in cache.
        clearBrowserSnapshots();
        casePage = await requestJson<{ items: CaseSummary[]; nextCursor?: string }>(
          endpoint("cases", caseParameters),
          { cache: "reload" },
        );
        if (generation !== loadGeneration.current) return;
        setCaseContentEpoch((epoch) => epoch + 1);
      }
      observedImportStates.current = new Map(importPage.items.map((job) => [job.id, job.status]));
      setCases(casePage.items);
      setNextCursor(casePage.nextCursor);
      setTemplates(templatePage.items);
      setImports(importPage.items);
      setDeletedCaseCount(recyclePage.totalCases);
    } catch (loadError) {
      if (generation === loadGeneration.current) setError(messageOf(loadError));
    } finally {
      if (generation === loadGeneration.current) {
        hasLoaded.current = true;
        setBusy(false);
        setRefreshing(false);
      }
    }
  }, [
    advancedField,
    advancedOperator,
    advancedValue,
    endpoint,
    query,
    srNum,
    categoryKey,
    setRefreshing,
    setBusy,
    setError,
    setDashboard,
    setCases,
    setNextCursor,
    setTemplates,
    setImports,
    setDeletedCaseCount,
    setCaseContentEpoch,
  ]);

  useEffect(() => {
    if (!isCurrentWorkspace || isIndependentTab) return;
    let cancelled = false;
    const applyFilter = async () => {
      // Returning to a recently requested filter must restart its cancelled read.
      if (appliedFilters.current?.key === filterKey && editorStatus.current !== "idle") return;
      // Back/forward can change the URL without passing through the filter controls.
      if (editorStatus.current !== "idle") {
        const discard = editorStatus.current !== "saving" && (await confirmAction(discardDdtEdits));
        if (cancelled) return;
        if (!discard) {
          if (appliedFilters.current)
            window.history.replaceState(null, "", appliedFilters.current.url);
          return;
        }
        editorStatus.current = "idle";
        setEditorEpoch((epoch) => epoch + 1);
      }
      appliedFilters.current = {
        key: filterKey,
        url: window.location.pathname + window.location.search,
      };
      setSelected(new Set());
      detailRequest.current?.abort();
      setDetail(undefined);
      setDetailLoading(false);
      setActiveCaseId("");
      setExecutionPreviewCaseId(undefined);
      await load();
    };
    const timer = window.setTimeout(() => void applyFilter(), 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      loadGeneration.current += 1;
    };
  }, [confirmAction, filterKey, isCurrentWorkspace, isIndependentTab, load]);

  useEffect(() => {
    if (!isCurrentWorkspace || isIndependentTab) return;
    if (!imports.some((job) => ["queued", "running", "cancel_requested"].includes(job.status)))
      return;
    const timer = window.setInterval(() => {
      clearBrowserSnapshots();
      void load();
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [imports, isCurrentWorkspace, isIndependentTab, load]);

  const openCase = useCallback(
    async (caseId: string) => {
      detailRequest.current?.abort();
      const controller = new AbortController();
      detailRequest.current = controller;
      setActiveCaseId(caseId);
      setDetail(undefined);
      setHistory([]);
      setDetailError("");
      setDetailLoading(true);
      try {
        const [item, historyPage] = await Promise.all([
          requestJson<DdtCase>(endpoint(`cases/${encodeURIComponent(caseId)}`), {
            signal: controller.signal,
          }),
          requestJson<{ items: HistoryItem[] }>(
            endpoint(`cases/${encodeURIComponent(caseId)}/history`),
            { signal: controller.signal },
          ),
        ]);
        if (controller.signal.aborted) return;
        setDetail(item);
        setHistory(historyPage.items);
        detailContentEpoch.current = caseContentEpoch;
      } catch (openError) {
        if (!controller.signal.aborted) setDetailError(messageOf(openError));
      } finally {
        if (!controller.signal.aborted) setDetailLoading(false);
      }
    },
    [
      endpoint,
      caseContentEpoch,
      setActiveCaseId,
      setDetail,
      setHistory,
      setDetailError,
      setDetailLoading,
    ],
  );

  useEffect(() => () => detailRequest.current?.abort(), [endpoint]);

  useEffect(() => {
    if (
      !isCurrentWorkspace ||
      tab !== "cases" ||
      busy ||
      refreshing ||
      !detail ||
      !activeCaseId ||
      editorMode !== "idle" ||
      editorStatus.current !== "idle" ||
      detailContentEpoch.current === caseContentEpoch
    )
      return;
    // Imports commit outside this editor. Refresh both snapshots once it is safe
    // to replace the view; a draft retains its original revision conflict guard.
    void openCase(activeCaseId);
  }, [
    isCurrentWorkspace,
    tab,
    busy,
    refreshing,
    detail,
    activeCaseId,
    editorMode,
    caseContentEpoch,
    openCase,
  ]);

  const leaveEditor = useCallback(async (): Promise<boolean> => {
    if (editorStatus.current === "saving") return false;
    if (editorStatus.current === "editing") {
      if (!(await confirmAction(discardDdtEdits))) return false;
      editorStatus.current = "idle";
      setEditorEpoch((epoch) => epoch + 1);
    }
    return true;
  }, [confirmAction, setEditorEpoch]);

  useEffect(() => {
    if (!isCurrentWorkspace || requestedTab === tab) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const discard = await leaveEditor();
      if (cancelled) return;
      if (discard) {
        setActiveTab(requestedTab);
      } else {
        const url = new URL(window.location.href);
        url.searchParams.set("ddtView", tab);
        window.history.replaceState(null, "", url.pathname + url.search);
      }
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isCurrentWorkspace, leaveEditor, requestedTab, tab]);

  const showCase = useCallback(
    (caseId: string, execution: boolean) => {
      setSelected(new Set());
      if (execution) {
        detailRequest.current?.abort();
        setActiveCaseId(caseId);
        setExecutionPreviewCaseId(caseId);
      } else {
        setExecutionPreviewCaseId(undefined);
        void openCase(caseId);
      }
    },
    [openCase, setActiveCaseId, setExecutionPreviewCaseId, setSelected],
  );

  useEffect(() => {
    if (
      !isCurrentWorkspace ||
      tab !== "cases" ||
      busy ||
      refreshing ||
      appliedFilters.current?.key !== filterKey
    )
      return;
    const caseId = requestedCaseId || cases[0]?.caseId;
    const inspect = Boolean(requestedCaseId && requestedExecutionPreview);
    if (!caseId) return;
    if (caseId === activeCaseId && inspect === Boolean(executionPreviewCaseId)) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const allowed = await leaveEditor();
      if (cancelled || new URLSearchParams(window.location.search).get("tab") !== managementTab)
        return;
      if (!allowed) {
        updateDirectoryLocation({
          ddtCaseId: activeCaseId,
          ddtPanel: executionPreviewCaseId ? "execution" : undefined,
        });
        return;
      }
      if (!requestedCaseId) updateDirectoryLocation({ ddtCaseId: caseId, ddtPanel: undefined });
      showCase(caseId, inspect);
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    activeCaseId,
    busy,
    cases,
    executionPreviewCaseId,
    filterKey,
    isCurrentWorkspace,
    leaveEditor,
    managementTab,
    refreshing,
    requestedCaseId,
    requestedExecutionPreview,
    showCase,
    tab,
  ]);

  useEffect(() => {
    if (appliedFilters.current?.key === filterKey && requestedCaseId === activeCaseId)
      appliedFilters.current.url = window.location.pathname + window.location.search;
  }, [activeCaseId, filterKey, requestedCaseId, requestedExecutionPreview]);

  const navigateCase = async (caseId: string) => {
    if (!(await leaveEditor())) return;
    updateDirectoryLocation({ ddtCaseId: caseId, ddtPanel: undefined }, "push");
  };
  const previewCase = async (caseId: string) => {
    if (!(await leaveEditor())) return;
    updateDirectoryLocation({ ddtCaseId: caseId, ddtPanel: "execution" }, "push");
  };
  const changeFilter = async (change: () => void) => {
    if (!(await leaveEditor())) return;
    setExecutionPreviewCaseId(undefined);
    detailRequest.current?.abort();
    setDetail(undefined);
    setActiveCaseId("");
    setDetailError("");
    setCases([]);
    setNextCursor(undefined);
    setSelected(new Set());
    change();
  };
  const savedCase = async (next: DdtCase) => {
    toast.success(`已保存 ${next.caseId}`);
    setActiveCaseId(next.caseId);
    updateDirectoryLocation({ ddtCaseId: next.caseId, ddtPanel: undefined });
    setDetail(next);
    detailContentEpoch.current = caseContentEpoch;
    await load();
    try {
      const historyPage = await requestJson<{ items: HistoryItem[] }>(
        endpoint(`cases/${encodeURIComponent(next.caseId)}/history`),
      );
      setHistory(historyPage.items);
    } catch (historyError) {
      setHistory([]);
      toast.error(`用例已保存，但修改历史刷新失败：${messageOf(historyError)}`);
    }
  };

  const loadMore = async () => {
    if (!nextCursor || loadingMoreRef.current) return;
    const generation = loadGeneration.current;
    const controller = new AbortController();
    moreRequest.current = controller;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    const parameters = ddtCaseFilterParameters(
      { query, srNum, categoryIds, advancedField, advancedOperator, advancedValue },
      60,
      nextCursor,
    );
    try {
      const page = await requestJson<{ items: CaseSummary[]; nextCursor?: string }>(
        endpoint("cases", parameters),
        { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) },
      );
      if (controller.signal.aborted || generation !== loadGeneration.current) return;
      if (page.nextCursor && page.nextCursor === nextCursor)
        throw new Error("用例分页未能继续，请刷新后重试。");
      setCases((current) => {
        const ids = new Set(current.map((item) => item.id));
        return [...current, ...page.items.filter((item) => !ids.has(item.id))];
      });
      setNextCursor(page.nextCursor);
    } catch (loadError) {
      if (!controller.signal.aborted && generation === loadGeneration.current)
        setError(messageOf(loadError));
    } finally {
      moreRequest.current = null;
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  };

  const selectFilteredCases = async () => {
    if (selectionRequest.current || !(await leaveEditor())) return;
    const controller = new AbortController();
    selectionRequest.current = controller;
    setSelectionProgress(0);
    setError("");
    try {
      const caseIds = await collectFilteredDdtCaseIds(
        async (cursor) => {
          const parameters = ddtCaseFilterParameters(
            { query, srNum, categoryIds, advancedField, advancedOperator, advancedValue },
            200,
            cursor,
          );
          return requestJson<{ items: Array<{ caseId: string }>; nextCursor?: string }>(
            endpoint("cases", parameters),
            {
              cache: "reload",
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
            },
          );
        },
        controller.signal,
        setSelectionProgress,
      );
      controller.signal.throwIfAborted();
      setSelected(new Set(caseIds));
      toast.success(`已选择全部 ${caseIds.length} 条筛选结果，可加入用例任务。`);
    } catch (failure) {
      if (!controller.signal.aborted) setError(messageOf(failure));
    } finally {
      if (selectionRequest.current === controller) {
        selectionRequest.current = null;
        setSelectionProgress(undefined);
      }
    }
  };

  const deleteSelected = async () => {
    const caseIds = [...selected];
    if (
      !(await confirmAction({
        title: "删除 DDT 用例",
        description: `将 ${caseIds.length} 条 DDT 用例移入回收站，之后仍可恢复。`,
        confirmLabel: "移入回收站",
        tone: "danger",
      }))
    )
      return;
    setError("");
    setDeleteProgress({ completed: 0, total: caseIds.length, label: "正在移入回收站" });
    try {
      await requestJson(endpoint("cases/bulk-delete"), {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ caseIds }),
      });
      setDeleteProgress({
        completed: caseIds.length,
        total: caseIds.length,
        label: "删除完成，正在刷新用例列表",
      });
      toast.success(`已将 ${caseIds.length} 条用例移入回收站。`);
      setSelected(new Set());
      if (caseIds.includes(activeCaseId)) {
        detailRequest.current?.abort();
        updateDirectoryLocation({ ddtCaseId: undefined, ddtPanel: undefined });
        setActiveCaseId("");
        setDetail(undefined);
      }
      await load();
    } catch (deleteError) {
      setError(messageOf(deleteError));
    } finally {
      setDeleteProgress(undefined);
    }
  };

  const exportSelection = async (mode: "all" | "current" = "current") => {
    if (exportRequest.current) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    setExporting(mode);
    setError("");
    try {
      const response = await fetch(endpoint("export"), {
        method: "POST",
        headers: jsonHeaders,
        signal: controller.signal,
        body: JSON.stringify(
          mode === "all"
            ? {}
            : selected.size
              ? { caseIds: [...selected] }
              : { ...(srNum ? { srNum } : {}), ...(categoryIds.length ? { categoryIds } : {}) },
        ),
      });
      if (!response.ok) throw await responseError(response);
      const blob = await response.blob();
      controller.signal.throwIfAborted();
      downloadBlob(blob, parseExportFilename(response.headers.get("content-disposition")));
      toast.success(mode === "all" ? "全部 DDT 用例导出完成。" : "DDT 用例导出完成。");
    } catch (downloadError) {
      if (!controller.signal.aborted) setError(messageOf(downloadError));
    } finally {
      if (exportRequest.current === controller) {
        exportRequest.current = null;
        setExporting(undefined);
      }
    }
  };

  const activeCaseIndex = cases.findIndex((item) => item.caseId === activeCaseId);
  const previousCase = cases[activeCaseIndex - 1];
  const nextCase = activeCaseIndex >= 0 ? cases[activeCaseIndex + 1] : undefined;

  return (
    <section
      className={cn("ddt-workspace", ddtManagementWorkspaceStyles["ddt-workspace"])}
      aria-label={isJourney ? "DDT 用户旅程管理工作台" : "DDT 管理工作台"}
    >
      <Tabs
        className="ddt-subtabs"
        label="DDT 功能"
        value={tab}
        items={(
          [
            ["overview", BarChart3, "概览"],
            ["cases", FileSpreadsheet, "用例"],
            ["search", Search, "高级检索"],
            ["imports", Layers3, "导入任务"],
            ["reviews", ListPlus, "变更审核"],
            ["templates", Boxes, "字段模板"],
            ["recycle", ArchiveRestore, "回收站"],
            ["api", Globe2, "开放 API"],
          ] as const
        ).map(([value, Icon, label]) => ({
          key: value,
          disabled: savingCase,
          label: (
            <span className="inline-flex items-center gap-2">
              <Icon size={16} /> {label}
              {value === "recycle" && deletedCaseCount ? <small>{deletedCaseCount}</small> : null}
            </span>
          ),
        }))}
        onChange={(value) => {
          void (async () => {
            if (await leaveEditor()) setTab(value);
          })();
        }}
      />

      <div
        className={cn(
          "ddt-workspace-bar",
          ddtManagementWorkspaceStyles["ddt-workspace-bar"],
          tab === "reviews" && "!hidden",
        )}
      >
        <div className={tab === "cases" ? "hidden 2xl:block" : undefined}>
          <strong>DDT 工作台</strong>
          <span>
            {isJourney
              ? "每份表格一个用户旅程，CaseID 取文件名"
              : "CaseID 在当前项目版本与测试阶段内唯一"}
          </span>
        </div>
        <div
          className={cn(
            "ddt-workspace-actions flex min-w-0 flex-wrap items-center gap-2",
            tab === "cases" && "max-xl:gap-1 max-xl:[&_.ant-btn]:px-2",
          )}
        >
          <Button
            type="button"
            variant="secondary"
            disabled={exporting !== undefined || savingCase}
            aria-label="导出全部用例"
            loading={exporting === "all"}
            onClick={() => void exportSelection("all")}
          >
            <Download size={16} /> 导出全部用例
          </Button>
          {exporting ? (
            <span
              className="inline-flex items-center gap-1 text-xs text-muted-foreground"
              role="status"
            >
              {exporting === "all" ? "正在准备全部用例…" : "正在准备导出…"}
              <Button
                type="button"
                variant="ghost"
                size="compact"
                onClick={() => exportRequest.current?.abort()}
              >
                取消导出
              </Button>
            </span>
          ) : null}
          {tab === "cases" ? (
            <Button
              type="button"
              disabled={busy || savingCase}
              onClick={() => setShowCaseSelection(true)}
            >
              <ListPlus size={16} /> 按清单选择
            </Button>
          ) : null}
          {tab === "cases" && categoryIds.length ? (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={selectionProgress !== undefined || refreshing}
                onClick={() => void selectFilteredCases()}
              >
                <ListPlus size={16} /> 选择全部筛选结果
              </Button>
              {selectionProgress !== undefined ? (
                <div className="flex flex-wrap items-center gap-1" role="status">
                  <span className="text-xs text-muted-foreground">
                    已读取 {selectionProgress} 条
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => selectionRequest.current?.abort()}
                  >
                    取消选择
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
          <Button
            className={cn(
              "button button-secondary",
              uiPatterns["button"],
              uiPatterns["button-secondary"],
            )}
            type="button"
            disabled={savingCase}
            onClick={async () => {
              if (await leaveEditor())
                router.push(
                  inheritWorkspaceHref(
                    `/cases/ddt-associations?caseKind=${caseKind ?? "standard"}`,
                    workspaceScope,
                  ),
                );
            }}
          >
            <Code2 size={15} /> SR 测试类关联
          </Button>
          <DdtSrTagManager
            scope={{ projectId: scope.projectId, projectVersionId: scope.projectVersionId }}
            canManage={canManage}
          />
          {!isIndependentTab ? (
            <Button
              className={cn(
                "button button-secondary",
                uiPatterns["button"],
                uiPatterns["button-secondary"],
              )}
              type="button"
              onClick={async () => {
                if (!(await leaveEditor())) return;
                clearBrowserSnapshots();
                await load();
                if (activeCaseId) await openCase(activeCaseId);
              }}
              disabled={busy || refreshing || savingCase}
            >
              {busy || refreshing ? <LoadingIcon size={15} /> : <RefreshCw size={15} />} 刷新
            </Button>
          ) : null}
          {canManage ? (
            <Button
              type="button"
              disabled={savingCase}
              onClick={async () => {
                if (await leaveEditor()) setShowInheritance(true);
              }}
            >
              <CopyPlus size={16} /> 继承用例
            </Button>
          ) : null}
          {canManage ? (
            <Button
              className={cn(
                "button button-primary",
                uiPatterns["button"],
                uiPatterns["button-primary"],
              )}
              type="button"
              onClick={async () => {
                if (await leaveEditor()) setShowImport(true);
              }}
            >
              <Upload size={16} /> 导入表格
            </Button>
          ) : null}
          {canManage && canManageSuites && tab === "cases" ? (
            <Button
              type="button"
              variant="danger"
              disabled={savingCase}
              onClick={async () => {
                if (await leaveEditor()) setShowClear(true);
              }}
            >
              {isJourney ? "清空用户旅程" : "清空 DDT 用例"}
            </Button>
          ) : null}
        </div>
      </div>

      <div className="grid min-w-0 content-start gap-4">
        {tab === "reviews" ? (
          <Card className="min-w-0 p-4">
            <DdtChangeReview
              key={JSON.stringify(scope)}
              scope={scope}
              canReview={canManage}
              syncFilters
            />
          </Card>
        ) : null}
        {error ? (
          <Notice
            tone="error"
            className={cn("inline-notice error", uiPatterns["inline-notice"], uiPatterns["error"])}
            role="alert"
          >
            {error}
            <Button type="button" aria-label="关闭错误" onClick={() => setError("")}>
              <X size={14} />
            </Button>
          </Notice>
        ) : null}
        {deleteProgress ? (
          <OperationProgress
            detail={`已处理 ${deleteProgress.completed} / ${deleteProgress.total} 条用例`}
            indeterminate={deleteProgress.completed === 0}
            label={deleteProgress.label}
            value={
              deleteProgress.total > 0 ? (deleteProgress.completed / deleteProgress.total) * 100 : 0
            }
          />
        ) : null}

        {!isIndependentTab && busy && cases.length === 0 ? <WorkspaceLoading /> : null}

        {isApiTab ? <DdtApiReference scope={scope} labels={scopeLabels} /> : null}
        {tab === "search" ? (
          <DdtValueSearch
            key={JSON.stringify(scope)}
            scope={scope}
            labels={scopeLabels}
            canManage={canManage}
            onCaseContentChanged={() => setCaseContentEpoch((epoch) => epoch + 1)}
          />
        ) : null}

        {!busy && tab === "overview" ? (
          <div className={cn("ddt-overview", ddtManagementWorkspaceStyles["ddt-overview"])}>
            <div className={cn("ddt-metrics", ddtManagementWorkspaceStyles["ddt-metrics"])}>
              <Metric
                label="用例总数"
                value={dashboard.caseCount}
                hint={isJourney ? "按表格文件管理" : "按当前测试阶段统计"}
              />
              <Metric label="业务分组" value={dashboard.groupCount} hint="按 srNum 汇总" />
              <Metric
                label="导入来源"
                value={dashboard.sourceCount}
                hint={`今日新增 ${dashboard.importedToday}`}
              />
              <Metric label="今日更新" value={dashboard.updatedToday} hint="含导入覆盖与人工编辑" />
            </div>
            <div className={cn("ddt-chart-grid", ddtManagementWorkspaceStyles["ddt-chart-grid"])}>
              <DdtExecutionChart execution={dashboard.execution} />
              <Card
                as="article"
                className={cn(
                  "card ddt-chart-card",
                  uiPatterns["card"],
                  ddtManagementWorkspaceStyles["ddt-chart-card"],
                )}
              >
                <header>
                  <div>
                    <strong>主要业务分组</strong>
                    <span>按 srNum 用例量排序</span>
                  </div>
                </header>
                <div
                  className={cn(
                    "ddt-group-ranking",
                    ddtManagementWorkspaceStyles["ddt-group-ranking"],
                  )}
                >
                  {dashboard.groups.length ? (
                    dashboard.groups.map((group, index) => (
                      <Button
                        key={group.srNum}
                        type="button"
                        onClick={() => {
                          void changeFilter(() => {
                            setSrNum(group.srNum);
                            setTab("cases");
                          });
                        }}
                      >
                        <span>{index + 1}</span>
                        <strong>{group.srNum}</strong>
                        <i
                          style={{
                            width: `${Math.max((group.count / (dashboard.groups[0]?.count ?? 1)) * 100, 8)}%`,
                          }}
                        />
                        <small>{group.count}</small>
                      </Button>
                    ))
                  ) : (
                    <EmptyState
                      className={cn(
                        "ddt-chart-empty",
                        ddtManagementWorkspaceStyles["ddt-chart-empty"],
                      )}
                    >
                      导入后将在这里展示业务分组
                    </EmptyState>
                  )}
                </div>
              </Card>
            </div>
          </div>
        ) : null}

        {!busy && tab === "cases" ? (
          <DdtCaseBrowser
            cases={cases}
            activeCaseId={activeCaseId}
            selected={selected}
            hasMore={Boolean(nextCursor)}
            loadingMore={loadingMore}
            refreshing={refreshing}
            savingCase={savingCase}
            onLoadMore={() => void loadMore()}
            onOpen={(caseId) => void navigateCase(caseId)}
            onPreview={(caseId) => void previewCase(caseId)}
            onSelect={async (caseId) => {
              if (await leaveEditor()) setSelected((current) => toggleSet(current, caseId));
            }}
            onSelectAll={async (checked) => {
              if (await leaveEditor())
                setSelected((current) => {
                  const next = new Set(current);
                  for (const item of cases) {
                    if (checked) next.add(item.caseId);
                    else next.delete(item.caseId);
                  }
                  return next;
                });
            }}
            filters={
              <>
                <label className={"search-field"}>
                  <Search size={16} />
                  <Input
                    value={query}
                    onChange={(event) => {
                      const value = event.target.value;
                      void changeFilter(() => setQuery(value));
                    }}
                    placeholder="按 CaseID 任意片段搜索"
                    aria-label="搜索 DDT 用例"
                  />
                </label>
                <label>
                  <span>业务分组</span>
                  <Select
                    value={srNum}
                    aria-label="DDT 业务分组"
                    onChange={(event) => {
                      const value = event.target.value;
                      void changeFilter(() => setSrNum(value));
                    }}
                  >
                    <option value="">全部 srNum</option>
                    {dashboard.groups.map((group) => (
                      <option key={group.srNum}>{group.srNum}</option>
                    ))}
                  </Select>
                </label>
                <Disclosure
                  density="compact"
                  showArrow={false}
                  header={
                    <>
                      <Filter size={14} /> 高级筛选
                      {categoryIds.length ? (
                        <span
                          className="text-info"
                          aria-label={`已选 ${categoryIds.length} 个需求分类`}
                        >
                          {categoryIds.length}
                        </span>
                      ) : null}
                    </>
                  }
                  className={cn(
                    "ddt-advanced-filters",
                    ddtManagementWorkspaceStyles["ddt-advanced-filters"],
                  )}
                >
                  <div
                    className={cn(
                      "ddt-advanced-filter-fields",
                      ddtManagementWorkspaceStyles["ddt-advanced-filter-fields"],
                    )}
                  >
                    <label>
                      <span>需求分类</span>
                      <DdtRequirementCategoryFilter
                        url={endpoint("requirement-categories")}
                        value={categoryIds}
                        disabled={savingCase || selectionProgress !== undefined}
                        onChange={(ids) =>
                          void changeFilter(() => {
                            const url = new URL(window.location.href);
                            url.searchParams.delete("ddtCaseId");
                            url.searchParams.delete("ddtPanel");
                            url.searchParams.delete("ddtCategory");
                            for (const id of ids) url.searchParams.append("ddtCategory", id);
                            window.history.pushState(null, "", url);
                          })
                        }
                      />
                    </label>
                    <label>
                      <span>动态字段</span>
                      <Input
                        value={advancedField}
                        onChange={(event) => {
                          const value = event.target.value;
                          void changeFilter(() => setAdvancedField(value));
                        }}
                        placeholder="例如 owner"
                        aria-label="DDT 动态字段"
                      />
                    </label>
                    <label>
                      <span>匹配方式</span>
                      <Select
                        value={advancedOperator}
                        onChange={(event) => {
                          const value = event.target.value;
                          void changeFilter(() => setAdvancedOperator(value));
                        }}
                        aria-label="动态字段匹配方式"
                      >
                        <option value="contains">包含</option>
                        <option value="eq">等于</option>
                        <option value="prefix">前缀</option>
                        <option value="ne">不等于</option>
                        <option value="exists">存在</option>
                        <option value="gt">大于</option>
                        <option value="gte">大于等于</option>
                        <option value="lt">小于</option>
                        <option value="lte">小于等于</option>
                      </Select>
                    </label>
                    {advancedOperator !== "exists" ? (
                      <label>
                        <span>字段值</span>
                        <Input
                          value={advancedValue}
                          onChange={(event) => {
                            const value = event.target.value;
                            void changeFilter(() => setAdvancedValue(value));
                          }}
                          aria-label="动态字段值"
                        />
                      </label>
                    ) : null}
                  </div>
                </Disclosure>
                <Button
                  className={cn("text-button", uiPatterns["text-button"])}
                  type="button"
                  disabled={exporting !== undefined}
                  onClick={() => void exportSelection()}
                >
                  <Download size={15} /> 导出当前范围
                </Button>
              </>
            }
            selectionActions={
              <div
                className={cn(
                  "ddt-selection-bar",
                  ddtManagementWorkspaceStyles["ddt-selection-bar"],
                )}
              >
                <Button
                  className={cn(
                    "button button-secondary",
                    uiPatterns["button"],
                    uiPatterns["button-secondary"],
                  )}
                  type="button"
                  disabled={exporting !== undefined}
                  onClick={() => void exportSelection()}
                >
                  <Download size={15} /> 导出 {selected.size} 条
                </Button>
                {canManage ? (
                  <>
                    <Button
                      className={cn(
                        "button button-secondary",
                        uiPatterns["button"],
                        uiPatterns["button-secondary"],
                      )}
                      type="button"
                      onClick={() => setShowBulk(true)}
                    >
                      <PencilLine size={15} /> 批量修改
                    </Button>
                    <Button
                      className={cn("button button-danger", uiPatterns["button"])}
                      type="button"
                      disabled={Boolean(deleteProgress)}
                      onClick={() => void deleteSelected()}
                    >
                      {deleteProgress ? <LoadingIcon size={15} /> : <Trash2 size={15} />} 移入回收站
                    </Button>
                  </>
                ) : null}
                {canManageSuites ? (
                  <>
                    <Button
                      className={cn(
                        "button button-secondary",
                        uiPatterns["button"],
                        uiPatterns["button-secondary"],
                      )}
                      type="button"
                      onClick={() => setShowAddToSuite(true)}
                    >
                      <ListPlus size={15} /> 加入用例任务
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => setShowRemoveFromSuite(true)}
                    >
                      从用例任务移除
                    </Button>
                  </>
                ) : null}
                <Button
                  type="button"
                  className={cn("text-button", uiPatterns["text-button"])}
                  onClick={() => setSelected(new Set())}
                >
                  清空选择
                </Button>
              </div>
            }
          >
            {executionPreviewCaseId ? (
              <DdtCaseInspector
                key={executionPreviewCaseId}
                scope={scope}
                caseId={executionPreviewCaseId}
                onClose={() => void navigateCase(executionPreviewCaseId)}
              />
            ) : detailLoading ? (
              <LoadingState label="正在读取用例" description="正在加载所选用例的字段与修改历史。" />
            ) : detailError ? (
              <div
                className={cn("ddt-detail-error", ddtManagementWorkspaceStyles["ddt-detail-error"])}
              >
                <Notice
                  tone="error"
                  className={cn(
                    "inline-notice error",
                    uiPatterns["inline-notice"],
                    uiPatterns["error"],
                  )}
                  role="alert"
                >
                  {detailError}
                </Notice>
                <Button
                  type="button"
                  className={cn(
                    "button button-secondary",
                    uiPatterns["button"],
                    uiPatterns["button-secondary"],
                  )}
                  onClick={() => void openCase(activeCaseId)}
                >
                  重试读取用例
                </Button>
              </div>
            ) : detail ? (
              <DdtCaseDetail
                key={`${detail.id}:${editorEpoch}`}
                item={detail}
                history={history}
                canManage={canManage}
                canRun={canRun}
                onPreview={() => void previewCase(detail.caseId)}
                onStatusChange={(status) => {
                  editorStatus.current = status;
                  setEditorMode(status);
                }}
                onPrevious={previousCase ? () => void navigateCase(previousCase.caseId) : undefined}
                onNext={nextCase ? () => void navigateCase(nextCase.caseId) : undefined}
                onSave={async (data) => {
                  const next = await requestJson<DdtCase>(
                    endpoint(`cases/${encodeURIComponent(detail.caseId)}`),
                    {
                      method: "PATCH",
                      headers: jsonHeaders,
                      body: JSON.stringify({ expectedRevision: detail.revision, data }),
                    },
                  );
                  await savedCase(next);
                }}
                onRestore={async (historyId) => {
                  const next = await requestJson<DdtCase>(
                    endpoint(
                      `cases/${encodeURIComponent(detail.caseId)}/history/${historyId}/restore`,
                    ),
                    {
                      method: "POST",
                      headers: jsonHeaders,
                      body: JSON.stringify({ snapshot: "after" }),
                    },
                  );
                  await savedCase(next);
                }}
              />
            ) : (
              <Empty
                title="选择用例查看详情"
                description="从左侧选择 CaseID，在这里查看字段、旅程步骤和修改历史。"
              />
            )}
          </DdtCaseBrowser>
        ) : null}

        {!busy && tab === "imports" ? (
          <ImportJobs
            jobs={imports}
            fileEndpoint={(id) => endpoint(`imports/${id}/files`)}
            canManage={canManage}
            canManageSuites={canManageSuites}
            loadingCaseIds={loadingImportCaseIds}
            onAddToSuite={async (jobId) => {
              if (importSelectionRequest.current) return;
              const controller = new AbortController();
              importSelectionRequest.current = controller;
              setLoadingImportCaseIds(jobId);
              try {
                const caseIds = ddtImportTaskCaseIds(
                  await requestJson(endpoint(`imports/${jobId}/case-ids`), {
                    signal: controller.signal,
                  }),
                );
                controller.signal.throwIfAborted();
                setImportTaskSelection({ jobId, caseIds });
              } catch (cause) {
                if (!controller.signal.aborted) toast.error(messageOf(cause));
              } finally {
                if (importSelectionRequest.current === controller) {
                  importSelectionRequest.current = null;
                  setLoadingImportCaseIds(undefined);
                }
              }
            }}
            onOpen={() => setShowImport(true)}
            onCancel={async (id) => {
              await requestJson(endpoint(`imports/${id}/cancel`), { method: "POST" });
              await load();
            }}
            onExportCaseIds={async (id) => {
              const result = await requestJson<{
                items: Array<{ caseId: string; outcome: string }>;
              }>(endpoint(`imports/${id}/case-ids`));
              downloadBlob(ddtImportCaseIdsCsv(result.items), `DDT-import-${id}-CaseIDs.csv`);
            }}
          />
        ) : null}
        {!busy && tab === "templates" ? (
          <Templates
            templates={templates}
            canManage={canManage}
            onCreate={() => setShowTemplate(true)}
            onDelete={async (item) => {
              if (
                !(await confirmAction({
                  title: "删除 DDT 模板",
                  description: `确认删除模板“${item.name}”？已有用例数据不会被删除。`,
                  confirmLabel: "确认删除",
                  tone: "danger",
                }))
              )
                return;
              try {
                await requestJson(
                  endpoint(
                    `templates/${item.id}`,
                    new URLSearchParams({ revision: String(item.revision) }),
                  ),
                  { method: "DELETE" },
                );
                await load();
              } catch (deleteError) {
                if (await showConcurrentModification(deleteError)) return;
                setError(messageOf(deleteError));
              }
            }}
          />
        ) : null}
        {tab === "recycle" ? (
          <DdtRecycleBrowser
            key={`${scope.projectId}:${scope.projectVersionId}:${scope.testStageId}`}
            endpoint={endpoint}
            canManage={canManage}
            onCountChange={setDeletedCaseCount}
          />
        ) : null}
      </div>

      {showCaseSelection ? (
        <DdtCaseSelectionDialog
          key={`${scope.projectId}:${scope.projectVersionId}:${scope.testStageId}`}
          scope={scope}
          onClose={() => setShowCaseSelection(false)}
          onSelect={async (caseIds) => {
            if (!(await leaveEditor())) return false;
            setSelected((current) => new Set([...current, ...caseIds]));
            toast.success(`已勾选 ${caseIds.length} 条匹配的 DDT 用例，原有选择已保留。`);
            return true;
          }}
        />
      ) : null}
      {showClear ? (
        <DdtScopeClearDialog
          scope={scope}
          scopeLabel={`${scopeLabels.project} / ${scopeLabels.version} / ${scopeLabels.stage}`}
          onClose={() => setShowClear(false)}
          onChanged={async () => {
            detailRequest.current?.abort();
            clearBrowserSnapshots();
            updateDirectoryLocation({ ddtCaseId: undefined, ddtPanel: undefined });
            setActiveCaseId("");
            setDetail(undefined);
            setHistory([]);
            setSelected(new Set());
            await load();
          }}
        />
      ) : null}
      {showInheritance ? (
        <DdtInheritanceDialog
          scope={scope}
          scopeLabels={scopeLabels}
          versions={versions}
          onClose={() => setShowInheritance(false)}
          onChanged={async () => {
            clearBrowserSnapshots();
            await load();
          }}
        />
      ) : null}
      {showImport ? (
        <DdtImportDialog
          caseKind={caseKind}
          endpoint={endpoint}
          onClose={() => setShowImport(false)}
          onComplete={async () => {
            setShowImport(false);
            setTab("imports");
            await load();
          }}
        />
      ) : null}
      {showTemplate ? (
        <TemplateDialog
          endpoint={endpoint}
          onClose={() => setShowTemplate(false)}
          onComplete={async () => {
            setShowTemplate(false);
            setTab("templates");
            await load();
          }}
        />
      ) : null}
      {showBulk ? (
        <BulkDialog
          count={selected.size}
          endpoint={endpoint}
          caseIds={[...selected]}
          onClose={() => setShowBulk(false)}
          onComplete={async () => {
            await load();
            if (activeCaseId) await openCase(activeCaseId);
            setShowBulk(false);
            setSelected(new Set());
            router.refresh();
          }}
        />
      ) : null}
      {showAddToSuite ? (
        <AddDdtToSuiteDialog
          caseIds={[...selected]}
          scope={scope}
          suites={suites}
          initialSuiteId={searchParameters.get("targetSuiteId") ?? undefined}
          onClose={() => setShowAddToSuite(false)}
          onComplete={async (suiteName) => {
            toast.success(`已将 ${selected.size} 条 DDT 用例加入任务“${suiteName}”。`);
            setShowAddToSuite(false);
            setSelected(new Set());
            router.refresh();
          }}
        />
      ) : null}
      {importTaskSelection ? (
        <AddDdtToSuiteDialog
          key={importTaskSelection.jobId}
          caseIds={importTaskSelection.caseIds}
          scope={scope}
          suites={suites}
          sourceDescription="范围来自本次导入记录，包含新增、更新、未变及按策略跳过的已有用例；失败文件和无效行不加入。"
          initialSuiteId={searchParameters.get("targetSuiteId") ?? undefined}
          onClose={() => setImportTaskSelection(undefined)}
          onComplete={async (suiteName) => {
            toast.success(
              `已将本次导入的 ${importTaskSelection.caseIds.length} 条 DDT 用例加入任务“${suiteName}”。`,
            );
            setImportTaskSelection(undefined);
            router.refresh();
          }}
        />
      ) : null}
      {showRemoveFromSuite ? (
        <RemoveDdtFromSuiteDialog
          caseIds={[...selected]}
          scope={scope}
          suites={suites}
          initialSuiteId={searchParameters.get("targetSuiteId") ?? undefined}
          onClose={() => setShowRemoveFromSuite(false)}
          onComplete={(suiteName, matchedCount, skippedCount) => {
            toast.success(
              `任务“${suiteName}”成员移除完成：匹配 ${matchedCount} 条，跳过 ${skippedCount} 条。`,
            );
            setShowRemoveFromSuite(false);
            setSelected(new Set());
          }}
        />
      ) : null}
    </section>
  );
}

function Metric({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <Card
      as="article"
      className={cn(
        "card ddt-metric",
        uiPatterns["card"],
        ddtManagementWorkspaceStyles["ddt-metric"],
      )}
    >
      <span>{label}</span>
      <strong>{value.toLocaleString("zh-CN")}</strong>
      <small>{hint}</small>
    </Card>
  );
}

function WorkspaceLoading() {
  return (
    <LoadingState
      label="正在加载 DDT 工作台"
      description="正在读取当前项目版本与测试阶段的数据。"
    />
  );
}

function Empty({ title, description }: { title: string; description: string }) {
  return (
    <EmptyState
      className={cn(
        "empty-state ddt-empty",
        uiPatterns["empty-state"],
        ddtManagementWorkspaceStyles["ddt-empty"],
      )}
    >
      <FileSpreadsheet size={28} />
      <strong>{title}</strong>
      <p>{description}</p>
    </EmptyState>
  );
}

function ImportJobs({
  jobs,
  fileEndpoint,
  canManage,
  onOpen,
  onCancel,
  onExportCaseIds,
  canManageSuites,
  loadingCaseIds,
  onAddToSuite,
}: {
  jobs: DdtImportJobSummary[];
  fileEndpoint(id: string): string;
  canManage: boolean;
  onOpen(): void;
  onCancel(id: string): Promise<void>;
  onExportCaseIds(id: string): Promise<void>;
  canManageSuites: boolean;
  loadingCaseIds: string | undefined;
  onAddToSuite(id: string): Promise<void>;
}) {
  return (
    <div className={cn("ddt-section", ddtManagementWorkspaceStyles["ddt-section"])}>
      <header>
        <div>
          <strong>导入任务</strong>
          <span>预检、冲突策略和逐文件结果都可追溯</span>
        </div>
        {canManage ? (
          <Button
            className={cn(
              "button button-primary",
              uiPatterns["button"],
              uiPatterns["button-primary"],
            )}
            type="button"
            onClick={onOpen}
          >
            <Plus size={15} /> 新建导入
          </Button>
        ) : null}
      </header>
      {jobs.length ? (
        <div className={cn("ddt-job-list", ddtManagementWorkspaceStyles["ddt-job-list"])}>
          {jobs.map((job) => (
            <Card
              as="article"
              className={cn(
                "card ddt-job",
                uiPatterns["card"],
                ddtManagementWorkspaceStyles["ddt-job"],
              )}
              key={job.id}
              aria-label={`导入任务 ${job.id}`}
            >
              <div className={cn("ddt-job-main", ddtManagementWorkspaceStyles["ddt-job-main"])}>
                <Badge
                  className={cn(
                    ddtManagementWorkspaceStyles["ddt-status"],
                    `ddt-status ${job.status}`,
                  )}
                >
                  {statusLabel(job.status)}
                </Badge>
                <strong>
                  {job.totalFiles} 个表格 · {job.totalRows} 行
                </strong>
                <small>{formatDate(job.createdAt)}</small>
              </div>
              <div className="flex min-w-0 items-center gap-2">
                <Progress value={job.progressPercent} aria-label="导入进度" />
                <span className="shrink-0 text-xs tabular-nums">{job.progressPercent}%</span>
              </div>
              <div
                className={cn("ddt-job-results", ddtManagementWorkspaceStyles["ddt-job-results"])}
              >
                <span>
                  新增 <strong>{job.insertedCount}</strong>
                </span>
                <span>
                  更新 <strong>{job.updatedCount}</strong>
                </span>
                <span>
                  未变 <strong>{job.unchangedCount}</strong>
                </span>
                <span>
                  跳过 <strong>{job.skippedCount}</strong>
                </span>
                <span>
                  失败文件 <strong>{job.failedFiles}</strong>
                </span>
              </div>
              {job.errorSummary ? (
                <Notice
                  tone="error"
                  className={cn(
                    "inline-notice error",
                    uiPatterns["inline-notice"],
                    uiPatterns["error"],
                  )}
                  role="alert"
                >
                  {job.errorSummary}
                </Notice>
              ) : null}
              {canManage && ["previewed", "queued", "running"].includes(job.status) ? (
                <Button
                  className={cn("text-button danger", uiPatterns["text-button"])}
                  type="button"
                  onClick={() => void onCancel(job.id)}
                >
                  取消
                </Button>
              ) : null}
              <div className="flex min-w-0 flex-wrap items-center gap-2 empty:hidden">
                {["succeeded", "partially_succeeded"].includes(job.status) ? (
                  <Button
                    className={cn("text-button", uiPatterns["text-button"])}
                    type="button"
                    onClick={() => void onExportCaseIds(job.id)}
                  >
                    <Download size={14} /> 导出本任务 CaseID
                  </Button>
                ) : null}
                {canManageSuites && canAddDdtImportToTask(job) ? (
                  <Button
                    type="button"
                    loading={loadingCaseIds === job.id}
                    disabled={loadingCaseIds !== undefined}
                    onClick={() => void onAddToSuite(job.id)}
                  >
                    {loadingCaseIds !== job.id ? <ListPlus size={15} /> : null} 加入用例任务
                  </Button>
                ) : null}
              </div>
              <DdtImportFileResults filesUrl={fileEndpoint(job.id)} updatedAt={job.updatedAt} />
            </Card>
          ))}
        </div>
      ) : (
        <Empty
          title="还没有导入任务"
          description="支持 XLSX、XLS、XLSB、CSV、ODS 和 ZIP 批量导入。"
        />
      )}
    </div>
  );
}

function Templates({
  templates,
  canManage,
  onCreate,
  onDelete,
}: {
  templates: Template[];
  canManage: boolean;
  onCreate(): void;
  onDelete(item: Template): Promise<void>;
}) {
  return (
    <div className={cn("ddt-section", ddtManagementWorkspaceStyles["ddt-section"])}>
      <header>
        <div>
          <strong>字段模板</strong>
          <span>按 srNum 校验必填字段、数据类型和默认值</span>
        </div>
        {canManage ? (
          <Button
            className={cn(
              "button button-primary",
              uiPatterns["button"],
              uiPatterns["button-primary"],
            )}
            type="button"
            onClick={onCreate}
          >
            <Plus size={15} /> 新建模板
          </Button>
        ) : null}
      </header>
      {templates.length ? (
        <div className={cn("ddt-template-grid", ddtManagementWorkspaceStyles["ddt-template-grid"])}>
          {templates.map((item) => (
            <Card
              as="article"
              className={cn(
                "card ddt-template",
                uiPatterns["card"],
                ddtManagementWorkspaceStyles["ddt-template"],
              )}
              key={item.id}
            >
              <div>
                <Badge
                  className={cn("ddt-group-tag", ddtManagementWorkspaceStyles["ddt-group-tag"])}
                >
                  {item.srNum}
                </Badge>
                <strong>{item.name}</strong>
                <p>{item.description || "未填写说明"}</p>
              </div>
              <div className={cn("ddt-rule-chips", ddtManagementWorkspaceStyles["ddt-rule-chips"])}>
                {item.rules.map((rule) => (
                  <span key={rule.field}>
                    {rule.field}
                    <small>
                      {rule.type}
                      {rule.required ? " · 必填" : ""}
                    </small>
                  </span>
                ))}
              </div>
              {canManage ? (
                <Button
                  className={cn("icon-button danger", uiPatterns["icon-button"])}
                  type="button"
                  aria-label={`删除模板 ${item.name}`}
                  onClick={() => void onDelete(item)}
                >
                  <Trash2 size={16} />
                </Button>
              ) : null}
            </Card>
          ))}
        </div>
      ) : (
        <Empty
          title="还没有字段模板"
          description="模板是可选的；创建后会在预检与编辑时统一校验。"
        />
      )}
    </div>
  );
}

export function DdtImportDialog({
  caseKind,
  description,
  overwriteLabel = "覆盖并保留历史",
  endpoint,
  onClose,
  onComplete,
}: {
  caseKind?: Scope["caseKind"];
  description?: string;
  overwriteLabel?: string;
  endpoint(path: string, extra?: URLSearchParams): string;
  onClose(): void;
  onComplete(jobId: string): Promise<void>;
}) {
  const isJourney = caseKind === "journey";
  const [files, setFiles] = useState<File[]>([]);
  const [job, setJob] = useState<ImportJob>();
  const [strategy, setStrategy] = useState("overwrite");
  const [overwriteReason, setOverwriteReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showColumnConflicts, setShowColumnConflicts] = useState(false);
  const [columnConflictError, setColumnConflictError] = useState("");
  const [columnResolutions, setColumnResolutions] = useState<ColumnResolution[]>([]);
  const [uploadProgress, setUploadProgress] = useState<{
    label: string;
    detail: string;
    percent: number;
    indeterminate?: boolean;
  }>();
  const selectFiles = (selectedFiles: File[]) => {
    if (!selectedFiles.length) return;
    const unsupportedFiles = selectedFiles.filter(
      (file) => !isSupportedDdtImportFile(file, isJourney),
    );
    if (unsupportedFiles.length) {
      setError(
        `不支持以下文件：${unsupportedFiles.map((file) => file.name).join("、")}。请上传 ${isJourney ? "XLSX、XLS、XLSB、ODS 或 ZIP" : "XLSX、XLS、XLSB、CSV、ODS 或 ZIP"} 文件。`,
      );
      return;
    }
    setFiles((current) => appendDdtUploadFiles(current, selectedFiles));
    setJob(undefined);
    setShowColumnConflicts(false);
    setColumnResolutions([]);
    setError("");
  };
  const acceptPreview = (
    nextJob: ImportJob,
    previousResolutions: readonly ColumnResolution[] = [],
  ) => {
    const conflicts = importColumnConflicts(nextJob);
    setJob(nextJob);
    if (conflicts.length) {
      setColumnResolutions(defaultColumnResolutions(conflicts, previousResolutions));
      setColumnConflictError("");
      setShowColumnConflicts(true);
    } else {
      setShowColumnConflicts(false);
    }
  };
  const preview = async () => {
    setBusy(true);
    setError("");
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    const detail = `${files.length} 个文件 · ${formatBytes(totalBytes)}`;
    setUploadProgress({ label: "正在上传用例文件", detail, percent: 0 });
    try {
      const body = new FormData();
      files.forEach((file) => body.append("files", file));
      const response = await uploadWithProgress({
        url: endpoint("imports/preview"),
        body,
        onProgress: ({ percent }) =>
          setUploadProgress({ label: "正在上传用例文件", detail, percent }),
        onUploadComplete: () =>
          setUploadProgress({
            label: "上传完成，正在解析并预检",
            detail,
            percent: 100,
          }),
      });
      if (!response.ok) throw await responseError(response);
      acceptPreview((await response.json()) as ImportJob);
      setUploadProgress(undefined);
    } catch (previewError) {
      setError(messageOf(previewError));
      setUploadProgress(undefined);
    } finally {
      setBusy(false);
    }
  };
  const resolveColumns = async () => {
    if (!job) return;
    const validationError = validateColumnResolutions(
      columnResolutions,
      importColumnConflicts(job),
    );
    if (validationError) {
      setColumnConflictError(validationError);
      return;
    }
    const normalizedResolutions = columnResolutions.map((resolution) => ({
      ...resolution,
      resolvedName: resolution.resolvedName.trim(),
    }));
    setBusy(true);
    setColumnConflictError("");
    setUploadProgress({
      label: "正在应用并重新预检",
      detail: "使用服务器已保存的原始文件，无需重新上传",
      percent: 0,
      indeterminate: true,
    });
    try {
      const nextJob = await requestJson<ImportJob>(endpoint(`imports/${job.id}/resolve-columns`), {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ columnResolutions: normalizedResolutions }),
      });
      acceptPreview(nextJob, normalizedResolutions);
    } catch (resolutionError) {
      setColumnConflictError(messageOf(resolutionError));
    } finally {
      setUploadProgress(undefined);
      setBusy(false);
    }
  };
  const confirm = async () => {
    if (!job) return;
    setBusy(true);
    setError("");
    try {
      await requestJson(endpoint(`imports/${job.id}/confirm`), {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          conflictStrategy: strategy,
          ...(strategy === "overwrite" && overwriteReason.trim()
            ? { overwriteReason: overwriteReason.trim() }
            : {}),
        }),
      });
      await onComplete(job.id);
    } catch (confirmError) {
      setError(messageOf(confirmError));
      setBusy(false);
    }
  };
  const unresolvedColumnConflicts = job ? importColumnConflicts(job) : [];
  return (
    <>
      <ActionDialog
        open
        title={isJourney ? "导入 DDT 用户旅程用例" : "导入 DDT 用例"}
        description={
          description ??
          (isJourney
            ? "data 工作表只填一行。文件名去掉扩展名作为 CaseID，例如 SR123_付款.xlsx 归入 SR123。按 STEP1_、STEP2_ 等列区分步骤。"
            : "先预检，再选择冲突策略启动后台导入")
        }
        className="ddt-dialog w-[min(760px,calc(100vw-3rem))]"
        closeLabel="关闭弹窗"
        protectUnsavedChanges
        onClose={onClose}
        inactive={showColumnConflicts}
        closeDisabled={busy}
        footer={
          <>
            <Button
              type="button"
              {...(!job ? { "data-dialog-dismiss": true } : {})}
              onClick={() => (job ? setJob(undefined) : onClose())}
              disabled={busy}
            >
              {job ? "重新选择" : "取消"}
            </Button>
            <Button
              variant="primary"
              type="button"
              aria-label={job ? "确认并后台导入" : "开始预检"}
              aria-busy={busy}
              disabled={
                busy ||
                (job ? !job.validFiles || unresolvedColumnConflicts.length > 0 : !files.length)
              }
              loading={busy}
              onClick={() => void (job ? confirm() : preview())}
            >
              {job ? "确认并后台导入" : "开始预检"}
            </Button>
          </>
        }
      >
        <div className="ddt-import-dialog grid min-w-0 gap-4">
          {error ? (
            <Notice
              tone="error"
              className={cn(
                "inline-notice error",
                uiPatterns["inline-notice"],
                uiPatterns["error"],
              )}
            >
              {error}
            </Notice>
          ) : null}
          {!job ? (
            <>
              <div
                onDropCapture={(event) => {
                  if (busy) return;
                  const droppedFiles = Array.from(event.dataTransfer.files);
                  if (
                    !droppedFiles.length ||
                    droppedFiles.some((file) => !isSupportedDdtImportFile(file, isJourney))
                  ) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!droppedFiles.length)
                      setError("没有检测到可上传文件，请直接拖入文件，不要拖入文件夹。");
                    else selectFiles(droppedFiles);
                  }
                }}
              >
                <AntUpload.Dragger
                  className="ddt-dropzone"
                  multiple
                  accept={
                    isJourney ? DDT_IMPORT_FILE_ACCEPT.replace(",.csv", "") : DDT_IMPORT_FILE_ACCEPT
                  }
                  disabled={busy}
                  showUploadList={false}
                  fileList={[]}
                  beforeUpload={(file, selection) => {
                    if (file === selection[0]) selectFiles(selection);
                    return false;
                  }}
                >
                  <div className="flex flex-col items-center gap-2 px-3 py-4">
                    <Upload size={28} aria-hidden="true" className="text-primary" />
                    <strong>选择或拖入表格、ZIP 压缩包</strong>
                    <span className="text-xs text-muted-foreground">
                      {isJourney
                        ? "可分多次追加文件，支持 XLSX、XLS、XLSB、ODS、ZIP"
                        : "可分多次追加文件，支持 XLSX、XLS、XLSB、CSV、ODS、ZIP"}
                    </span>
                  </div>
                </AntUpload.Dragger>
              </div>
              {files.length ? (
                <div
                  className={cn(
                    "ddt-picked-files",
                    ddtManagementWorkspaceStyles["ddt-picked-files"],
                  )}
                >
                  {files.map((file) => (
                    <div
                      key={ddtUploadFileKey(file)}
                      className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-2 rounded-lg bg-muted px-3 py-2"
                    >
                      <FileSpreadsheet
                        size={16}
                        aria-hidden="true"
                        className="text-muted-foreground"
                      />
                      <span className="min-w-0 [overflow-wrap:anywhere]">{file.name}</span>
                      <small className="whitespace-nowrap text-muted-foreground">
                        {formatBytes(file.size)}
                      </small>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={busy}
                        aria-label={`移除文件 ${file.name}`}
                        onClick={() =>
                          setFiles((current) =>
                            current.filter(
                              (entry) => ddtUploadFileKey(entry) !== ddtUploadFileKey(file),
                            ),
                          )
                        }
                      >
                        移除
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}
              {uploadProgress ? (
                <OperationProgress
                  detail={uploadProgress.detail}
                  {...(uploadProgress.indeterminate ? { indeterminate: true } : {})}
                  label={uploadProgress.label}
                  value={uploadProgress.percent}
                />
              ) : null}
            </>
          ) : (
            <>
              <div
                className={cn(
                  "ddt-preview-summary",
                  ddtManagementWorkspaceStyles["ddt-preview-summary"],
                )}
              >
                <span>
                  <small>有效表格</small>
                  <strong>
                    {job.validFiles} / {job.totalFiles}
                  </strong>
                </span>
                <span>
                  <small>数据行</small>
                  <strong>{job.totalRows}</strong>
                </span>
                <span>
                  <small>预计新增</small>
                  <strong>{job.files.reduce((sum, file) => sum + file.insertedCount, 0)}</strong>
                </span>
                <span>
                  <small>预计更新</small>
                  <strong>{job.files.reduce((sum, file) => sum + file.updatedCount, 0)}</strong>
                </span>
              </div>
              <div
                className={cn(
                  "ddt-preview-files",
                  ddtManagementWorkspaceStyles["ddt-preview-files"],
                )}
              >
                {job.files.map((file) => (
                  <div
                    key={file.id}
                    className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-1 rounded-lg bg-muted px-3 py-2"
                  >
                    <strong className="min-w-0 font-medium [overflow-wrap:anywhere]">
                      {file.archiveEntryName ?? file.fileName}
                    </strong>
                    <span className="whitespace-nowrap text-xs text-muted-foreground">
                      {file.rowCount} 行
                    </span>
                    <Badge variant={file.errorSummary ? "destructive" : "success"}>
                      {file.errorSummary ? "不可导入" : "可导入"}
                    </Badge>
                    {file.errorSummary ? (
                      <small className="col-span-full text-destructive [overflow-wrap:anywhere]">
                        {file.errorSummary}
                      </small>
                    ) : null}
                  </div>
                ))}
              </div>
              {unresolvedColumnConflicts.length ? (
                <Notice
                  tone="warning"
                  showIcon
                  className={cn(
                    "ddt-column-conflict-notice",
                    ddtManagementWorkspaceStyles["ddt-column-conflict-notice"],
                  )}
                  role="alert"
                >
                  <span className="grid min-w-0 flex-1 gap-1">
                    <strong>发现重复列名</strong>
                    <small>
                      请先处理上方文件中的重复列名，再确认导入。暂不处理会保留当前选择。
                    </small>
                  </span>
                  <Button
                    className={cn(
                      "button button-secondary",
                      uiPatterns["button"],
                      uiPatterns["button-secondary"],
                    )}
                    type="button"
                    disabled={busy}
                    onClick={() => setShowColumnConflicts(true)}
                  >
                    处理重复列名
                  </Button>
                </Notice>
              ) : null}
              <Radio.Group
                aria-label="CaseID 冲突时"
                name="strategy"
                value={strategy}
                onChange={(event) => setStrategy(event.target.value as string)}
                disabled={busy || unresolvedColumnConflicts.length > 0}
                className="ddt-strategy w-full"
              >
                <div className="mb-2 text-xs text-muted-foreground">CaseID 冲突时</div>
                <div className="grid min-w-0 grid-cols-3 gap-2">
                  {(
                    [
                      ["overwrite", overwriteLabel],
                      ["skip", "跳过已有用例"],
                      ["error", "遇到冲突终止"],
                    ] as const
                  ).map(([value, label]) => (
                    <Radio
                      key={value}
                      value={value}
                      className={cn(
                        "min-w-0 rounded-lg border border-solid px-3 py-2.5",
                        strategy === value ? "border-primary bg-primary/5" : "border-border",
                      )}
                      styles={{ root: { marginInlineEnd: 0, alignItems: "center" } }}
                    >
                      {label}
                    </Radio>
                  ))}
                </div>
              </Radio.Group>
              {strategy === "overwrite" ? (
                <label className="grid min-w-0 gap-2 text-sm">
                  <span>覆盖说明（选填）</span>
                  <Textarea
                    aria-label="覆盖说明（选填）"
                    value={overwriteReason}
                    onChange={(event) => setOverwriteReason(event.target.value)}
                    disabled={busy}
                    maxLength={2000}
                    rows={3}
                    placeholder="说明本次覆盖原因；仅实际覆盖的用例会写入修改历史。"
                  />
                  <small className="text-muted-foreground">
                    最多 2000 字，将显示在被覆盖用例的修改历史中。
                  </small>
                </label>
              ) : null}
            </>
          )}
        </div>
      </ActionDialog>
      {showColumnConflicts && job ? (
        <ColumnConflictDialog
          conflicts={unresolvedColumnConflicts}
          resolutions={columnResolutions}
          busy={busy}
          error={columnConflictError}
          {...(uploadProgress ? { uploadProgress } : {})}
          onChange={(resolutions) => {
            setColumnConflictError("");
            setColumnResolutions(resolutions);
          }}
          onClose={() => setShowColumnConflicts(false)}
          onConfirm={() => void resolveColumns()}
        />
      ) : null}
    </>
  );
}

function ColumnConflictDialog({
  conflicts,
  resolutions,
  busy,
  error,
  uploadProgress,
  onChange,
  onClose,
  onConfirm,
}: {
  conflicts: LocatedColumnConflict[];
  resolutions: ColumnResolution[];
  busy: boolean;
  error: string;
  uploadProgress?: {
    label: string;
    detail: string;
    percent: number;
    indeterminate?: boolean;
  };
  onChange(resolutions: ColumnResolution[]): void;
  onClose(): void;
  onConfirm(): void;
}) {
  const validationError = validateColumnResolutions(resolutions, conflicts);
  const conflictColumnCount = conflicts.reduce(
    (total, conflict) => total + conflict.columns.length,
    0,
  );
  const currentConflictColumnKeys = new Set(
    conflicts.flatMap((conflict) =>
      conflict.columns.map((column) =>
        columnResolutionKey(columnResolutionIdentity(conflict, column.columnIndex)),
      ),
    ),
  );
  const deletedColumnCount = resolutions.filter(
    (resolution) =>
      resolution.deleteColumn && currentConflictColumnKeys.has(columnResolutionKey(resolution)),
  ).length;
  const affectedFileCount = new Set(
    conflicts.map((conflict) =>
      [conflict.uploadIndex, conflict.archiveEntryName ?? conflict.uploadName].join("\u0000"),
    ),
  ).size;
  const firstColumn = conflicts[0]?.columns[0];
  const firstColumnKey = firstColumn
    ? columnResolutionKey({
        uploadIndex: conflicts[0]!.uploadIndex,
        ...(conflicts[0]!.archiveEntryName
          ? { archiveEntryName: conflicts[0]!.archiveEntryName }
          : {}),
        sheetName: conflicts[0]!.sheetName,
        columnIndex: firstColumn.columnIndex,
      })
    : "";
  return (
    <Dialog
      title="解决重复列名"
      // Closing this nested view retains its draft in ImportDialog.
      dirty={false}
      subtitle="对照两列内容后选择改名保留或删除，平台会使用已保存的原文件重新预检"
      onClose={onClose}
      closeDisabled={busy}
      backdropClassName={cn(
        "ddt-column-conflict-backdrop",
        ddtManagementWorkspaceStyles["ddt-column-conflict-backdrop"],
      )}
      footer={
        <>
          <Button
            className={cn(
              "button button-secondary",
              uiPatterns["button"],
              uiPatterns["button-secondary"],
            )}
            type="button"
            disabled={busy}
            data-dialog-dismiss
            onClick={onClose}
          >
            暂不处理
          </Button>
          <Button
            className={cn(
              "button button-primary",
              uiPatterns["button"],
              uiPatterns["button-primary"],
            )}
            type="button"
            disabled={busy || conflicts.length === 0 || Boolean(validationError)}
            onClick={onConfirm}
          >
            {busy ? <LoadingIcon size={15} /> : null}
            应用并重新预检
          </Button>
        </>
      }
    >
      <div
        className={cn(
          "ddt-column-conflict-dialog",
          ddtManagementWorkspaceStyles["ddt-column-conflict-dialog"],
        )}
      >
        <div
          className={cn(
            "ddt-column-conflict-guidance",
            ddtManagementWorkspaceStyles["ddt-column-conflict-guidance"],
          )}
        >
          <AlertTriangle size={18} />
          <p>
            <strong>
              {affectedFileCount} 个文件 · {conflicts.length} 组冲突 · {conflictColumnCount}{" "}
              个重复列
            </strong>
            <span>空白列与相同数据已自动处理，请确认以下不同内容</span>
          </p>
          <Button
            className={cn(
              "button button-secondary",
              uiPatterns["button"],
              uiPatterns["button-secondary"],
            )}
            disabled={busy}
            size="compact"
            type="button"
            onClick={() => onChange(applySuggestedColumnNames(resolutions, conflicts))}
          >
            全部按建议改名
          </Button>
        </div>
        <div
          className={cn(
            "ddt-column-conflict-list",
            ddtManagementWorkspaceStyles["ddt-column-conflict-list"],
          )}
        >
          {conflicts.map((conflict, conflictIndex) => {
            const location = conflict.archiveEntryName
              ? `${conflict.uploadName} / ${conflict.archiveEntryName}`
              : conflict.uploadName;
            const retainedColumnCount = countRetainedConflictColumns(resolutions, conflict);
            return (
              <section
                key={`${conflict.uploadIndex}-${location}-${conflict.sheetName}-${conflict.normalizedName}`}
              >
                <header>
                  <div
                    className={cn(
                      "ddt-column-conflict-location",
                      ddtManagementWorkspaceStyles["ddt-column-conflict-location"],
                    )}
                  >
                    <span>
                      <FileSpreadsheet size={16} />
                      <strong title={location}>{location}</strong>
                    </span>
                    <small>
                      {conflict.sheetName} Sheet · “{conflict.columns[0]?.currentName}”重复
                    </small>
                  </div>
                  <div
                    className={cn(
                      "ddt-column-conflict-group-actions",
                      ddtManagementWorkspaceStyles["ddt-column-conflict-group-actions"],
                    )}
                  >
                    <small>
                      第 {conflictIndex + 1} / {conflicts.length} 组
                    </small>
                    <Button
                      className={cn(
                        "button button-secondary",
                        uiPatterns["button"],
                        uiPatterns["button-secondary"],
                      )}
                      disabled={busy}
                      size="compact"
                      type="button"
                      onClick={() => onChange(applySuggestedColumnNames(resolutions, [conflict]))}
                    >
                      本组全部改名保留
                    </Button>
                  </div>
                </header>
                <div>
                  {conflict.columns.map((column) => {
                    const identity = {
                      uploadIndex: conflict.uploadIndex,
                      ...(conflict.archiveEntryName
                        ? { archiveEntryName: conflict.archiveEntryName }
                        : {}),
                      sheetName: conflict.sheetName,
                      columnIndex: column.columnIndex,
                    };
                    const key = columnResolutionKey(identity);
                    const resolution = resolutions.find(
                      (candidate) => columnResolutionKey(candidate) === key,
                    );
                    const resolvedName = resolution?.resolvedName ?? column.suggestedName;
                    const deleteColumn = resolution?.deleteColumn === true;
                    return (
                      <article
                        className={cn(
                          ddtManagementWorkspaceStyles["ddt-column-choice"],
                          `ddt-column-choice${deleteColumn ? " is-deleted" : ""}`,
                        )}
                        key={key}
                      >
                        <div
                          className={cn(
                            "ddt-column-choice-heading",
                            ddtManagementWorkspaceStyles["ddt-column-choice-heading"],
                          )}
                        >
                          <span>
                            <small>第 {column.columnIndex + 1} 列</small>
                            <strong title={column.originalName}>{column.originalName}</strong>
                          </span>
                          <label
                            className={cn(
                              "ddt-column-delete-option",
                              ddtManagementWorkspaceStyles["ddt-column-delete-option"],
                            )}
                          >
                            <Input
                              type="checkbox"
                              disabled={busy}
                              checked={deleteColumn}
                              aria-label={`${location} ${conflict.sheetName} Sheet 删除第 ${column.columnIndex + 1} 列 ${column.originalName}`}
                              onChange={(event) =>
                                onChange(
                                  replaceColumnResolution(resolutions, {
                                    ...identity,
                                    resolvedName,
                                    deleteColumn: event.target.checked,
                                  }),
                                )
                              }
                            />
                            <Trash2 size={14} aria-hidden="true" />
                            删除此列
                          </label>
                        </div>
                        <div
                          className={cn(
                            "ddt-column-samples",
                            ddtManagementWorkspaceStyles["ddt-column-samples"],
                          )}
                        >
                          <header>
                            <span>内容预览</span>
                            <small>{column.nonEmptyCount} 个非空单元格</small>
                          </header>
                          {column.sampleValues.length ? (
                            <ul>
                              {column.sampleValues.map((sample) => (
                                <li key={`${sample.rowNumber}-${sample.value}`}>
                                  <small>行 {sample.rowNumber}</small>
                                  <span title={sample.value}>{sample.value}</span>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <EmptyState>该列没有非空内容</EmptyState>
                          )}
                        </div>
                        <Button
                          className={cn(
                            "ddt-column-keep-only button button-secondary",
                            ddtManagementWorkspaceStyles["ddt-column-keep-only"],
                            uiPatterns["button"],
                            uiPatterns["button-secondary"],
                          )}
                          disabled={busy || (!deleteColumn && retainedColumnCount === 1)}
                          size="compact"
                          type="button"
                          onClick={() =>
                            onChange(
                              keepOnlyConflictColumn(resolutions, conflict, column.columnIndex),
                            )
                          }
                        >
                          仅保留此列
                        </Button>
                        <label
                          className={cn(
                            "ddt-column-name-field",
                            ddtManagementWorkspaceStyles["ddt-column-name-field"],
                          )}
                        >
                          <span>{deleteColumn ? "该列将在导入时忽略" : "保留后的列名"}</span>
                          <Input
                            autoFocus={key === firstColumnKey}
                            disabled={busy || deleteColumn}
                            maxLength={256}
                            value={resolvedName}
                            aria-label={`${location} ${conflict.sheetName} Sheet 第 ${column.columnIndex + 1} 列的新列名`}
                            onChange={(event) =>
                              onChange(
                                replaceColumnResolution(resolutions, {
                                  ...identity,
                                  resolvedName: event.target.value,
                                  ...(deleteColumn ? { deleteColumn: true } : {}),
                                }),
                              )
                            }
                          />
                        </label>
                      </article>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
        {uploadProgress ? (
          <OperationProgress
            detail={uploadProgress.detail}
            {...(uploadProgress.indeterminate ? { indeterminate: true } : {})}
            label={uploadProgress.label}
            value={uploadProgress.percent}
          />
        ) : null}
        <div
          className={cn(
            "ddt-column-resolution-feedback",
            ddtManagementWorkspaceStyles["ddt-column-resolution-feedback"],
          )}
        >
          {error || validationError ? (
            <Notice
              tone="error"
              className={cn(
                "inline-notice error",
                uiPatterns["inline-notice"],
                uiPatterns["error"],
              )}
              role="alert"
            >
              {error || validationError}
            </Notice>
          ) : (
            <Notice
              tone="success"
              showIcon
              className={cn(
                "ddt-column-resolution-summary",
                ddtManagementWorkspaceStyles["ddt-column-resolution-summary"],
              )}
              aria-live="polite"
            >
              <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2">
                待应用的列名方案
                <small>
                  保留 {conflictColumnCount - deletedColumnCount} 列 · 删除 {deletedColumnCount} 列
                </small>
              </span>
            </Notice>
          )}
          <p
            className={cn(
              "ddt-column-resolution-help",
              ddtManagementWorkspaceStyles["ddt-column-resolution-help"],
            )}
          >
            对照上方内容，改名可保留全部数据，也可仅保留指定列。应用后会重新预检，此时还不会导入用例。
          </p>
        </div>
      </div>
    </Dialog>
  );
}

function TemplateDialog({
  endpoint,
  onClose,
  onComplete,
}: {
  endpoint(path: string): string;
  onClose(): void;
  onComplete(): Promise<void>;
}) {
  const [srNum, setSrNum] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [rules, setRules] = useState<TemplateRule[]>([
    { field: "", required: false, type: "string" },
  ]);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await requestJson(endpoint("templates"), {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          srNum,
          name,
          description,
          rules: rules.filter((rule) => rule.field.trim()),
        }),
      });
      await onComplete();
    } catch (saveError) {
      setError(messageOf(saveError));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      title="新建字段模板"
      subtitle="模板仅作用于当前项目版本和测试阶段"
      onClose={onClose}
      dirty={Boolean(
        srNum ||
        name ||
        description ||
        rules.length !== 1 ||
        rules.some((rule) => rule.field || rule.required || rule.type !== "string"),
      )}
      closeDisabled={saving}
      footer={
        <>
          <Button
            className={cn(
              "button button-secondary",
              uiPatterns["button"],
              uiPatterns["button-secondary"],
            )}
            type="button"
            data-dialog-dismiss
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            className={cn(
              "button button-primary",
              uiPatterns["button"],
              uiPatterns["button-primary"],
            )}
            type="button"
            disabled={saving || !srNum.trim() || !name.trim()}
            onClick={() => void save()}
          >
            创建模板
          </Button>
        </>
      }
    >
      <div
        className={cn(
          "form-grid ddt-template-form",
          ddtManagementWorkspaceStyles["form-grid"],
          ddtManagementWorkspaceStyles["ddt-template-form"],
        )}
      >
        {error ? (
          <Notice
            tone="error"
            className={cn(
              "inline-notice error full-span",
              uiPatterns["inline-notice"],
              uiPatterns["error"],
              uiPatterns["full-span"],
            )}
          >
            {error}
          </Notice>
        ) : null}
        <label>
          <span>srNum</span>
          <Input
            value={srNum}
            onChange={(event) => setSrNum(event.target.value)}
            placeholder="例如：ORDER"
          />
        </label>
        <label>
          <span>模板名称</span>
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="订单用例字段"
          />
        </label>
        <label className={cn("full-span", uiPatterns["full-span"])}>
          <span>说明</span>
          <Textarea value={description} onChange={(event) => setDescription(event.target.value)} />
        </label>
        <div
          className={cn(
            "full-span ddt-rule-builder",
            uiPatterns["full-span"],
            ddtManagementWorkspaceStyles["ddt-rule-builder"],
          )}
        >
          <div>
            <strong>字段规则</strong>
            <Button
              className={cn("text-button", uiPatterns["text-button"])}
              type="button"
              onClick={() => setRules([...rules, { field: "", required: false, type: "string" }])}
            >
              <Plus size={14} /> 添加字段
            </Button>
          </div>
          {rules.map((rule, index) => (
            <div key={index}>
              <Input
                aria-label={`字段 ${index + 1} 名称`}
                value={rule.field}
                onChange={(event) =>
                  setRules(replaceAt(rules, index, { ...rule, field: event.target.value }))
                }
                placeholder="字段名"
              />
              <Select
                aria-label={`字段 ${index + 1} 类型`}
                value={rule.type}
                onChange={(event) =>
                  setRules(
                    replaceAt(rules, index, {
                      ...rule,
                      type: event.target.value as TemplateRule["type"],
                    }),
                  )
                }
              >
                <option value="string">文本</option>
                <option value="number">数字</option>
                <option value="boolean">布尔</option>
                <option value="date">日期</option>
              </Select>
              <label>
                <Input
                  type="checkbox"
                  checked={rule.required}
                  onChange={(event) =>
                    setRules(replaceAt(rules, index, { ...rule, required: event.target.checked }))
                  }
                />{" "}
                必填
              </label>
              <Button
                className={cn("icon-button danger", uiPatterns["icon-button"])}
                type="button"
                aria-label={`删除字段 ${index + 1}`}
                onClick={() => setRules(rules.filter((_, itemIndex) => itemIndex !== index))}
              >
                <Trash2 size={15} />
              </Button>
            </div>
          ))}
        </div>
      </div>
    </Dialog>
  );
}

function BulkDialog({
  count,
  caseIds,
  endpoint,
  onClose,
  onComplete,
}: {
  count: number;
  caseIds: string[];
  endpoint(path: string): string;
  onClose(): void;
  onComplete(): Promise<void>;
}) {
  const [field, setField] = useState("");
  const [value, setValue] = useState("");
  const [stepName, setStepName] = useState("");
  const [error, setError] = useState("");
  const save = async () => {
    try {
      await requestJson(endpoint("cases/bulk-update"), {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ caseIds, field, value, ...(stepName ? { stepName } : {}) }),
      });
      await onComplete();
    } catch (saveError) {
      setError(messageOf(saveError));
    }
  };
  return (
    <Dialog
      title={`批量修改 ${count} 条用例`}
      subtitle="普通用例直接修改字段；用户旅程可指定 step1…stepN"
      onClose={onClose}
      footer={
        <>
          <Button
            className={cn(
              "button button-secondary",
              uiPatterns["button"],
              uiPatterns["button-secondary"],
            )}
            type="button"
            data-dialog-dismiss
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            className={cn(
              "button button-primary",
              uiPatterns["button"],
              uiPatterns["button-primary"],
            )}
            disabled={!field.trim()}
            type="button"
            onClick={() => void save()}
          >
            应用修改
          </Button>
        </>
      }
    >
      <div
        className={cn(
          "form-grid ddt-bulk-form",
          ddtManagementWorkspaceStyles["form-grid"],
          ddtManagementWorkspaceStyles["ddt-bulk-form"],
        )}
      >
        {error ? (
          <Notice
            tone="error"
            className={cn(
              "inline-notice error full-span",
              uiPatterns["inline-notice"],
              uiPatterns["error"],
              uiPatterns["full-span"],
            )}
          >
            {error}
          </Notice>
        ) : null}
        <label>
          <span>字段名</span>
          <Input
            value={field}
            onChange={(event) => setField(event.target.value)}
            placeholder="例如：priority"
          />
        </label>
        <label>
          <span>新值</span>
          <Input value={value} onChange={(event) => setValue(event.target.value)} />
        </label>
        <label className={cn("full-span", uiPatterns["full-span"])}>
          <span>用户旅程 Step（可选）</span>
          <Input
            value={stepName}
            onChange={(event) => setStepName(event.target.value)}
            placeholder="step1"
          />
        </label>
      </div>
    </Dialog>
  );
}

function AddDdtToSuiteDialog({
  caseIds,
  scope,
  suites,
  initialSuiteId,
  onClose,
  onComplete,
  sourceDescription,
}: {
  caseIds: string[];
  scope: Scope;
  initialSuiteId?: string | undefined;
  suites: Array<{ id: string; name: string }>;
  onClose(): void;
  onComplete(suiteName: string): Promise<void>;
  sourceDescription?: string;
}) {
  const [suiteId, setSuiteId] = useState(
    suites.some((suite) => suite.id === initialSuiteId)
      ? initialSuiteId!
      : (suites[0]?.id ?? "new"),
  );
  const [newSuiteName, setNewSuiteName] = useState("");
  const [createdSuite, setCreatedSuite] = useState<{ id: string; name: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [remark, setRemark] = useState("");
  const [completedCount, setCompletedCount] = useState(0);
  const additionRequest = useRef<AbortController | null>(null);
  useEffect(() => () => additionRequest.current?.abort(), []);
  const save = async () => {
    if (busy || !remark.trim()) return;
    const controller = new AbortController();
    additionRequest.current = controller;
    let suite = suiteId === "new" ? createdSuite : suites.find((item) => item.id === suiteId);
    setBusy(true);
    setError("");
    try {
      if (!suite && suiteId === "new") {
        suite = await requestJson<{ id: string; name: string }>("/api/v1/case-suites", {
          method: "POST",
          signal: controller.signal,
          headers: jsonHeaders,
          body: JSON.stringify({
            name: newSuiteName.trim(),
            projectId: scope.projectId,
            projectVersionId: scope.projectVersionId,
          }),
        });
        // Keep the created task on a membership failure so retrying cannot create duplicates.
        setCreatedSuite(suite);
      }
      if (!suite) throw new Error("所选任务已不可用，请重新选择活动任务。");
      for (
        let offset = completedCount;
        offset < caseIds.length;
        offset += DDT_BULK_MUTATION_LIMIT
      ) {
        const members = caseIds.slice(offset, offset + DDT_BULK_MUTATION_LIMIT);
        await requestJson(`/api/v1/case-suites/${encodeURIComponent(suite.id)}/ddt-cases`, {
          method: "POST",
          headers: jsonHeaders,
          signal: controller.signal,
          body: JSON.stringify({ testStageId: scope.testStageId, caseIds: members, remark }),
        });
        setCompletedCount(offset + members.length);
      }
      controller.signal.throwIfAborted();
      await onComplete(suite.name);
    } catch (saveError) {
      if (!controller.signal.aborted) setError(messageOf(saveError));
    } finally {
      if (additionRequest.current === controller) {
        additionRequest.current = null;
        setBusy(false);
      }
    }
  };
  return (
    <Dialog
      title={`将 ${caseIds.length} 条 DDT 用例加入任务`}
      subtitle="可加入已有任务与普通用例混合执行，也可新建仅含 DDT 的任务。执行前所有 DDT 用例必须完成 SR 测试类关联，并配置执行环境及运行依赖。"
      onClose={onClose}
      closeDisabled={busy}
      footer={
        <>
          <Button
            className={cn(
              "button button-secondary",
              uiPatterns["button"],
              uiPatterns["button-secondary"],
            )}
            type="button"
            disabled={busy}
            data-dialog-dismiss
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            className={cn(
              "button button-primary",
              uiPatterns["button"],
              uiPatterns["button-primary"],
            )}
            type="button"
            disabled={
              busy ||
              !remark.trim() ||
              (suiteId === "new" ? !newSuiteName.trim() && !createdSuite : !suiteId)
            }
            onClick={() => void save()}
          >
            {busy ? <LoadingIcon size={15} /> : <ListPlus size={15} />}
            加入任务
          </Button>
        </>
      }
    >
      <div
        className={cn(
          "form-grid ddt-add-suite-dialog",
          ddtManagementWorkspaceStyles["form-grid"],
          ddtManagementWorkspaceStyles["ddt-add-suite-dialog"],
        )}
      >
        {sourceDescription ? (
          <Notice tone="info" className="col-span-full">
            {sourceDescription}
          </Notice>
        ) : null}
        {caseIds.length > DDT_BULK_MUTATION_LIMIT ? (
          <p className="col-span-full m-0 text-sm text-muted-foreground" role="status">
            已处理 {completedCount.toLocaleString()} / {caseIds.length.toLocaleString()}{" "}
            条，分批加入任务；已完成的部分会保留，失败后可继续重试。
          </p>
        ) : null}
        {error ? (
          <Notice
            tone="error"
            className={cn(
              "inline-notice error full-span",
              uiPatterns["inline-notice"],
              uiPatterns["error"],
              uiPatterns["full-span"],
            )}
          >
            {error}
          </Notice>
        ) : null}
        <label className={cn("full-span", uiPatterns["full-span"])}>
          <span>目标用例任务</span>
          <Select
            value={suiteId}
            disabled={busy || Boolean(createdSuite) || completedCount > 0}
            onChange={(event) => setSuiteId(event.target.value)}
          >
            {suites.map((suite) => (
              <option key={suite.id} value={suite.id}>
                {suite.name}
              </option>
            ))}
            <option value="new">新建用例任务</option>
          </Select>
        </label>
        {suiteId === "new" ? (
          <label className={cn("full-span", uiPatterns["full-span"])}>
            <span>新任务名称</span>
            <Input
              value={createdSuite?.name ?? newSuiteName}
              maxLength={120}
              disabled={busy || Boolean(createdSuite)}
              onChange={(event) => setNewSuiteName(event.target.value)}
              placeholder="例如：DDT 回归测试"
            />
          </label>
        ) : null}
        <label className="col-span-full min-w-0">
          <span>加入原因（必填）</span>
          <Textarea
            aria-label="加入原因（必填）"
            aria-required="true"
            rows={2}
            value={remark}
            maxLength={CASE_SUITE_MEMBER_REMARK_LIMIT}
            disabled={busy || completedCount > 0}
            onChange={(event) => setRemark(event.target.value)}
          />
        </label>
        {createdSuite ? (
          <p className={cn("muted full-span", uiPatterns["muted"], uiPatterns["full-span"])}>
            任务“{createdSuite.name}”已创建，重新点击加入任务可重试添加所选用例。
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

function Dialog({
  title,
  subtitle,
  onClose,
  children,
  inactive = false,
  closeDisabled = false,
  backdropClassName,
  dirty,
  footer,
}: {
  title: string;
  subtitle: string;
  onClose(): void;
  children: ReactNode;
  inactive?: boolean;
  closeDisabled?: boolean;
  backdropClassName?: string;
  dirty?: boolean;
  footer?: ReactNode;
}) {
  return (
    <ActionDialog
      open
      title={title}
      description={subtitle}
      onClose={onClose}
      className={cn("ddt-dialog", ddtManagementWorkspaceStyles["ddt-dialog"])}
      closeLabel="关闭弹窗"
      footer={footer}
      protectUnsavedChanges
      {...(dirty === undefined ? {} : { dirty })}
      inactive={inactive}
      closeDisabled={closeDisabled}
      {...(backdropClassName ? { backdropClassName } : {})}
    >
      {children}
    </ActionDialog>
  );
}

const jsonHeaders = { "content-type": "application/json" };

async function requestJson<Result = unknown>(url: string, init?: RequestInit): Promise<Result> {
  const read = !init?.method || init.method === "GET";
  const cacheable = read && /\/ddt\/(?:dashboard|cases|groups|templates|recycle)\?/.test(url);
  if (cacheable && init?.cache !== "reload") {
    const cached = readBrowserSnapshot(url);
    if (cached !== undefined) return cached as Result;
  }
  if (!read) clearBrowserSnapshots();
  const epoch = browserCacheEpoch();
  const response = await fetch(url, init);
  if (!response.ok) throw await responseError(response);
  if (response.status === 204) return undefined as Result;
  const result = (await response.json()) as Result;
  if (cacheable) writeBrowserSnapshot(url, result, epoch);
  return result;
}

async function responseError(response: Response): Promise<Error> {
  return (
    (await readApiError(response, `请求失败（${response.status}）`)) ??
    new Error(`请求失败（${response.status}）`)
  );
}

function importColumnConflicts(job: ImportJob): LocatedColumnConflict[] {
  return job.uploads.flatMap((upload, uploadIndex) =>
    (upload.columnConflicts ?? []).map((conflict) => ({
      ...conflict,
      uploadIndex,
      uploadName: upload.fileName,
    })),
  );
}

function defaultColumnResolutions(
  conflicts: readonly LocatedColumnConflict[],
  previous: readonly ColumnResolution[] = [],
): ColumnResolution[] {
  const byColumn = new Map(
    previous.map((resolution) => [columnResolutionKey(resolution), resolution]),
  );
  for (const conflict of conflicts) {
    for (const column of conflict.columns) {
      const resolution: ColumnResolution = {
        uploadIndex: conflict.uploadIndex,
        ...(conflict.archiveEntryName ? { archiveEntryName: conflict.archiveEntryName } : {}),
        sheetName: conflict.sheetName,
        columnIndex: column.columnIndex,
        resolvedName: column.suggestedName,
      };
      const key = columnResolutionKey(resolution);
      if (!byColumn.has(key)) byColumn.set(key, resolution);
    }
  }
  return [...byColumn.values()].sort(
    (left, right) =>
      left.uploadIndex - right.uploadIndex ||
      (left.archiveEntryName ?? "").localeCompare(right.archiveEntryName ?? "") ||
      left.sheetName.localeCompare(right.sheetName) ||
      left.columnIndex - right.columnIndex,
  );
}

function applySuggestedColumnNames(
  resolutions: readonly ColumnResolution[],
  conflicts: readonly LocatedColumnConflict[],
): ColumnResolution[] {
  let next = [...resolutions];
  for (const conflict of conflicts) {
    for (const column of conflict.columns) {
      next = replaceColumnResolution(next, {
        ...columnResolutionIdentity(conflict, column.columnIndex),
        resolvedName: column.suggestedName,
      });
    }
  }
  return next;
}

function keepOnlyConflictColumn(
  resolutions: readonly ColumnResolution[],
  conflict: LocatedColumnConflict,
  retainedColumnIndex: number,
): ColumnResolution[] {
  const requiredName = requiredConflictColumnName(conflict.normalizedName);
  let next = [...resolutions];
  for (const column of conflict.columns) {
    const identity = columnResolutionIdentity(conflict, column.columnIndex);
    const existing = next.find(
      (resolution) => columnResolutionKey(resolution) === columnResolutionKey(identity),
    );
    const retained = column.columnIndex === retainedColumnIndex;
    next = replaceColumnResolution(next, {
      ...identity,
      resolvedName: retained
        ? (requiredName ?? existing?.resolvedName ?? column.currentName)
        : (existing?.resolvedName ?? column.suggestedName),
      ...(retained ? {} : { deleteColumn: true }),
    });
  }
  return next;
}

function countRetainedConflictColumns(
  resolutions: readonly ColumnResolution[],
  conflict: LocatedColumnConflict,
): number {
  return conflict.columns.filter((column) => {
    const key = columnResolutionKey(columnResolutionIdentity(conflict, column.columnIndex));
    return (
      resolutions.find((resolution) => columnResolutionKey(resolution) === key)?.deleteColumn !==
      true
    );
  }).length;
}

function replaceColumnResolution(
  resolutions: readonly ColumnResolution[],
  replacement: ColumnResolution,
): ColumnResolution[] {
  const key = columnResolutionKey(replacement);
  const found = resolutions.some((resolution) => columnResolutionKey(resolution) === key);
  return found
    ? resolutions.map((resolution) =>
        columnResolutionKey(resolution) === key ? replacement : resolution,
      )
    : [...resolutions, replacement];
}

function validateColumnResolutions(
  resolutions: readonly ColumnResolution[],
  conflicts: readonly LocatedColumnConflict[],
): string | undefined {
  const namesBySheet = new Map<string, Set<string>>();
  for (const resolution of resolutions) {
    if (resolution.deleteColumn) continue;
    const resolvedName = resolution.resolvedName.trim();
    if (!resolvedName) {
      return `${resolution.sheetName} Sheet 第 ${resolution.columnIndex + 1} 列的新列名不能为空。`;
    }
    const sheetKey = [
      resolution.uploadIndex,
      resolution.archiveEntryName ?? "",
      resolution.sheetName,
    ].join("\u0000");
    const names = namesBySheet.get(sheetKey) ?? new Set<string>();
    const normalizedName = resolvedName.toLocaleLowerCase("en-US");
    if (names.has(normalizedName)) {
      return `${resolution.sheetName} Sheet 的新列名“${resolvedName}”仍然重复。`;
    }
    names.add(normalizedName);
    namesBySheet.set(sheetKey, names);
  }
  const resolutionsByColumn = new Map(
    resolutions.map((resolution) => [columnResolutionKey(resolution), resolution]),
  );
  for (const conflict of conflicts) {
    const conflictResolutions = conflict.columns.flatMap((column) => {
      const key = columnResolutionKey({
        uploadIndex: conflict.uploadIndex,
        ...(conflict.archiveEntryName ? { archiveEntryName: conflict.archiveEntryName } : {}),
        sheetName: conflict.sheetName,
        columnIndex: column.columnIndex,
      });
      const resolution = resolutionsByColumn.get(key);
      return resolution ? [resolution] : [];
    });
    const retainedResolutions = conflictResolutions.filter(
      (resolution) => !resolution.deleteColumn,
    );
    if (conflictResolutions.length && !retainedResolutions.length) {
      return `${conflict.sheetName} Sheet 的重复列“${conflict.columns[0]?.currentName ?? conflict.normalizedName}”至少需要保留一列。`;
    }
    const requiredName = requiredConflictColumnName(conflict.normalizedName);
    if (!requiredName) continue;
    const conflictResolvedNames = retainedResolutions.map((resolution) =>
      resolution.resolvedName.trim(),
    );
    if (conflictResolvedNames.length && !conflictResolvedNames.includes(requiredName)) {
      return `${conflict.sheetName} Sheet 必须保留一列名为 ${requiredName}。`;
    }
  }
  return undefined;
}

function toggleSet(current: Set<string>, value: string): Set<string> {
  const next = new Set(current);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}
function replaceAt<T>(items: T[], index: number, value: T): T[] {
  return items.map((item, itemIndex) => (itemIndex === index ? value : item));
}
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "操作失败，请稍后重试。";
}
function formatDate(value: string): string {
  return formatPlatformDateTime(value, undefined, { dateStyle: "medium", timeStyle: "short" });
}
function formatBytes(value: number): string {
  return value >= 1_048_576
    ? `${(value / 1_048_576).toFixed(1)} MiB`
    : `${Math.ceil(value / 1_024)} KiB`;
}
function isSupportedDdtImportFile(file: File, isJourney: boolean): boolean {
  const extension = file.name.split(".").pop()?.toLocaleLowerCase("en-US");
  return Boolean(
    extension && DDT_IMPORT_FILE_EXTENSIONS.has(extension) && (!isJourney || extension !== "csv"),
  );
}

function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

const ddtManagementWorkspaceStyles = {
  "ddt-add-suite-dialog": "min-w-0 [&_>_label]:grid [&_>_label]:min-w-0 [&_>_label]:gap-2",
  "ddt-advanced-filter-fields":
    "absolute z-10 top-full left-0 grid w-[calc(200%_+_8px)] max-h-[var(--ddt-case-filter-max-height)] overflow-y-auto gap-2 border border-solid border-border rounded-lg p-3 bg-card shadow-xs [&_.ui-select-list]:static [&_.ui-select-list]:mt-1",
  "ddt-advanced-filters":
    "[&_.ui-disclosure-label]:flex [&_.ui-disclosure-label]:items-center [&_.ui-disclosure-label]:gap-2 [&_.ui-disclosure-label]:py-1 [&_.ui-disclosure-label]:text-xs [&_.ui-disclosure-label]:cursor-pointer [&[data-open=true]_.ui-disclosure-label]:text-primary-text relative",
  "ddt-bulk-form": "min-w-0 [&_>_label]:grid [&_>_label]:min-w-0 [&_>_label]:gap-2",
  "ddt-chart-card":
    "[&_header]:flex [&_header]:items-center [&_header_>_div]:grid [&_header_>_div]:min-w-0 [&_header_>_div]:gap-[3px] [&_header_>_div]:mr-auto [&_header_span]:text-muted-foreground [&_header_span]:text-xs min-w-0 p-5",
  "ddt-chart-empty": "m-auto text-muted-foreground",
  "ddt-chart-grid":
    "grid grid-cols-[minmax(0,_1.1fr)_minmax(0,_0.9fr)] gap-4 max-[1181px]:grid-cols-[1fr]",
  "ddt-column-choice":
    "grid min-w-0 [align-content:start] gap-2.5 border border-solid border-border rounded-lg p-[11px] bg-card transition-colors duration-150 motion-reduce:transition-none [&.is-deleted]:[border-color:color-mix(in_srgb,_var(--destructive)_32%,_var(--border))] [&.is-deleted]:[background:color-mix(in_srgb,_color-mix(in_srgb,_var(--destructive)_10%,_transparent)_55%,_var(--card))] [&.is-deleted_.ddt-column-name-field_>_span]:text-destructive",
  "ddt-column-choice-heading":
    "flex min-w-0 items-center justify-between gap-2.5 [&_>_span]:grid [&_>_span]:min-w-0 [&_strong]:overflow-hidden [&_strong]:text-ellipsis [&_strong]:whitespace-nowrap [&_small]:text-muted-foreground",
  "ddt-column-conflict-backdrop":
    "[&_.ddt-dialog]:w-[min(960px,_calc(100dvw_-_40px))] [&_.ddt-dialog]:overflow-hidden",
  "ddt-column-conflict-dialog": "flex min-h-0 min-w-0 flex-1 flex-col gap-3.5",
  "ddt-column-conflict-group-actions":
    "flex [flex:0_0_auto] items-center gap-[9px] [&_>_small]:text-muted-foreground [&_>_small]:whitespace-nowrap",
  "ddt-column-conflict-guidance":
    "flex items-start gap-2.5 rounded-lg py-[11px] px-3 bg-warning/10 text-warning [&_p]:grid [&_p]:min-w-0 [&_p]:flex-1 [&_p]:m-0 [&_p]:gap-0.5 [&_span]:text-muted-foreground [&_span]:text-xs",
  "ddt-column-conflict-list":
    "grid [grid-auto-rows:max-content] [align-content:start] min-h-0 [flex:1_1_auto] gap-2.5 overflow-auto [overscroll-behavior:contain] pr-[3px] [&_>_section]:overflow-hidden [&_>_section]:border [&_>_section]:border-solid [&_>_section]:border-border [&_>_section]:rounded-lg [&_>_section]:bg-card [&_>_section_>_header]:flex [&_>_section_>_header]:items-center [&_>_section_>_header]:justify-between [&_>_section_>_header]:gap-3 [&_>_section_>_header]:border-b [&_>_section_>_header]:border-solid [&_>_section_>_header]:border-border [&_>_section_>_header]:py-2.5 [&_>_section_>_header]:px-3 [&_>_section_>_header]:bg-muted [&_>_section_>_div]:grid [&_>_section_>_div]:grid-cols-2 [&_>_section_>_div]:gap-2 [&_>_section_>_div]:py-[11px] [&_>_section_>_div]:px-3",
  "ddt-column-conflict-location":
    "grid min-w-0 flex-1 gap-0.5 [&_>_span]:flex [&_>_span]:min-w-0 [&_>_span]:items-center [&_>_span]:gap-[7px] [&_strong]:overflow-hidden [&_strong]:text-ellipsis [&_strong]:whitespace-nowrap [&_>_small]:text-destructive",
  "ddt-column-conflict-notice":
    "mt-3 [&_.ant-alert-title]:flex [&_.ant-alert-title]:items-center [&_.ant-alert-title]:gap-3 [&_small]:text-muted-foreground",
  "ddt-column-delete-option":
    'inline-flex [flex:0_0_auto] items-center gap-[5px] text-muted-foreground text-xs cursor-pointer [&:has(input:checked)]:text-destructive [&_.ui-input[type="checkbox"]]:w-4 [&_.ui-input[type="checkbox"]]:h-4 [&_.ui-input[type="checkbox"]]:[flex-basis:16px]',
  "ddt-column-keep-only": "w-fit justify-self-end",
  "ddt-column-name-field": "grid gap-[5px] [&_>_span]:text-muted-foreground [&_>_span]:text-xs",
  "ddt-column-resolution-feedback": "grid shrink-0 gap-2",
  "ddt-column-resolution-help": "m-0 text-muted-foreground text-xs",
  "ddt-column-resolution-summary": "[&_small]:text-muted-foreground [&_small]:font-medium",
  "ddt-column-samples":
    "[&_header_small]:text-muted-foreground overflow-hidden border border-solid border-border rounded-lg bg-muted [&_>_header]:flex [&_>_header]:items-center [&_>_header]:justify-between [&_>_header]:gap-2 [&_>_header]:border-b [&_>_header]:border-solid [&_>_header]:border-border [&_>_header]:py-[7px] [&_>_header]:px-[9px] [&_>_header]:text-xs [&_ul]:grid [&_ul]:max-h-[152px] [&_ul]:m-0 [&_ul]:py-1 [&_ul]:px-0 [&_ul]:overflow-auto [&_ul]:[list-style:none] [&_li]:grid [&_li]:grid-cols-[45px_minmax(0,_1fr)] [&_li]:items-center [&_li]:gap-[7px] [&_li]:py-[5px] [&_li]:px-[9px] [&_li_+_li]:border-t [&_li_+_li]:border-solid [&_li_+_li]:border-transparent [&_li_small]:text-muted-foreground [&_li_span]:overflow-hidden [&_li_span]:text-ellipsis [&_li_span]:whitespace-nowrap [&_>_p]:m-0 [&_>_p]:py-3.5 [&_>_p]:px-[9px] [&_>_p]:text-muted-foreground [&_>_p]:text-xs [&_>_p]:text-center",
  "ddt-detail-error": "overflow-auto p-5",
  "ddt-dialog": "w-[min(760px,calc(100vw-3rem))]",
  "ddt-dropzone":
    "grid w-full min-h-[170px] place-items-center [align-content:center] gap-[7px] border border-dashed border-border rounded-lg bg-info/10 text-info transition-colors duration-150 motion-reduce:transition-none [&:hover:not(:disabled)]:border-info [&:hover:not(:disabled)]:shadow-xs [&:focus-visible]:border-info [&:focus-visible]:shadow-xs [&.drag-active]:border-info [&.drag-active]:shadow-xs [&.drag-active]:[border-style:solid] [&.drag-active]:[background:color-mix(in_srgb,_color-mix(in_srgb,_var(--info)_10%,_transparent)_72%,_var(--card))] [&.drag-active]:[transform:translateY(-1px)] [&_span]:max-w-[520px] [&_span]:text-muted-foreground [&_span]:text-center",
  "ddt-empty":
    "grid min-h-[220px] place-items-center [align-content:center] gap-2 text-muted-foreground text-center [&_strong]:text-foreground [&_p]:m-0",
  "ddt-group-ranking":
    "grid gap-2 mt-[17px] [&_button]:grid [&_button]:grid-cols-[24px_minmax(90px,_0.7fr)_minmax(80px,_1fr)_32px] [&_button]:items-center [&_button]:gap-[9px] [&_button]:border-0 [&_button]:rounded-lg [&_button]:p-[7px] [&_button]:bg-transparent [&_button]:text-foreground [&_button]:text-left [&_button:hover]:bg-muted [&_button_>_span]:grid [&_button_>_span]:h-6 [&_button_>_span]:place-items-center [&_button_>_span]:rounded-md [&_button_>_span]:bg-info/10 [&_button_>_span]:text-info [&_button_>_span]:text-xs [&_i]:h-[7px] [&_i]:rounded-md [&_i]:bg-primary",
  "ddt-group-tag":
    "inline-flex w-fit rounded-full py-1 px-2 bg-muted text-muted-foreground text-xs [font-style:normal] whitespace-nowrap",
  "ddt-job":
    "relative grid gap-[13px] p-[17px] [&_.ui-disclosure]:border-t [&_.ui-disclosure]:border-solid [&_.ui-disclosure]:border-border [&_.ui-disclosure]:pt-2.5 [&_.ui-disclosure-label]:text-muted-foreground [&_.ui-disclosure-label]:cursor-pointer",
  "ddt-job-list": "grid gap-3",
  "ddt-job-main":
    "grid grid-cols-[auto_1fr_auto] items-center gap-2.5 [&_small]:text-muted-foreground",
  "ddt-job-progress":
    "grid grid-cols-[1fr_42px] items-center gap-[9px] [&_>_div]:h-[7px] [&_>_div]:overflow-hidden [&_>_div]:rounded-md [&_>_div]:bg-muted [&_i]:block [&_i]:h-full [&_i]:rounded-xl [&_i]:bg-info",
  "ddt-job-results":
    "flex flex-wrap gap-2 [&_span]:rounded-md [&_span]:py-1.5 [&_span]:px-[9px] [&_span]:bg-muted [&_span]:text-muted-foreground [&_span]:text-xs",
  "ddt-metric":
    "grid gap-[5px] p-4.5 [&_.ui-card-content_>_span]:text-muted-foreground [&_small]:text-muted-foreground [&_strong]:text-3xl [&_strong]:tabular-nums [&_strong]:tracking-normal",
  "ddt-metrics": "grid grid-cols-4 gap-3 max-[1181px]:grid-cols-2",
  "ddt-overview": "grid min-w-0 gap-4",
  "ddt-picked-files":
    "grid min-w-0 gap-2 max-h-[min(280px,30dvh)] overflow-auto [overscroll-behavior:contain]",
  "ddt-preview-files":
    "grid min-w-0 gap-2 max-h-[min(320px,35dvh)] overflow-auto [overscroll-behavior:contain]",
  "ddt-preview-summary":
    "grid grid-cols-[repeat(4,_1fr)] gap-2 [&_span]:grid [&_span]:gap-[3px] [&_span]:rounded-lg [&_span]:p-[11px] [&_span]:bg-muted [&_small]:text-muted-foreground [&_strong]:text-lg",
  "ddt-rule-builder":
    "grid gap-2 [&_>_div]:grid [&_>_div]:grid-cols-[minmax(0,_1fr)_130px_80px_36px] [&_>_div]:items-center [&_>_div]:gap-2 [&_>_div:first-child]:flex [&_>_div:first-child]:justify-between [&_>_div_>_label]:flex [&_>_div_>_label]:items-center [&_>_div_>_label]:gap-[5px]",
  "ddt-rule-chips":
    "flex col-span-full flex-wrap gap-1.5 [&_>_span]:grid [&_>_span]:gap-px [&_>_span]:rounded-md [&_>_span]:py-1.5 [&_>_span]:px-[9px] [&_>_span]:bg-muted [&_small]:text-muted-foreground",
  "ddt-section":
    "[&_>_header]:flex [&_>_header]:items-center [&_>_header]:gap-3 [&_>_header_>_div]:grid [&_>_header_>_div]:min-w-0 [&_>_header_>_div]:gap-[3px] [&_>_header_>_div]:mr-auto [&_>_header_>_div_>_span]:text-muted-foreground [&_>_header_>_div_>_span]:text-xs grid min-w-0 gap-4",
  "ddt-selection-bar":
    "flex min-w-0 flex-wrap items-center gap-[9px] border border-solid border-border rounded-lg py-[9px] px-3 bg-info/10 [&_strong]:mr-auto [&_strong]:text-info",
  "ddt-status":
    "inline-flex w-fit rounded-full py-1 px-2 bg-muted text-muted-foreground text-xs [font-style:normal] whitespace-nowrap [&.running]:bg-info/10 [&.running]:text-info [&.queued]:bg-info/10 [&.queued]:text-info [&.succeeded]:bg-success/10 [&.succeeded]:text-success [&.failed]:bg-destructive/10 [&.failed]:text-destructive [&.previewed]:bg-warning/10 [&.previewed]:text-warning [&.partially\\_succeeded]:bg-warning/10 [&.partially\\_succeeded]:text-warning",
  "ddt-subtabs":
    "flex items-center flex-wrap gap-[3px] border-b border-solid border-border pb-2 [&_button]:inline-flex [&_button]:items-center [&_button]:gap-[7px] [&_button]:border-0 [&_button]:rounded-lg [&_button]:py-[9px] [&_button]:px-3.5 [&_button]:bg-transparent [&_button]:text-muted-foreground [&_button]:font-semibold [&_button]:relative [&_button]:shadow-none [&_button.active]:bg-info/10 [&_button.active]:text-info [&_button.active]:shadow-none [&_small]:inline-grid [&_small]:min-w-4.5 [&_small]:h-4.5 [&_small]:place-items-center [&_small]:rounded-lg [&_small]:bg-destructive/10 [&_small]:text-destructive",
  "ddt-table-shell":
    "min-w-0 overflow-hidden border border-solid border-border rounded-xl bg-card shadow-xs",
  "ddt-template":
    "relative grid gap-[13px] p-[17px] grid-cols-[minmax(0,_1fr)_auto] [&_.ui-card-content_>_div:first-child]:grid [&_.ui-card-content_>_div:first-child]:gap-[7px] [&_p]:m-0 [&_p]:text-muted-foreground",
  "ddt-template-form": "min-w-0 [&_>_label]:grid [&_>_label]:min-w-0 [&_>_label]:gap-2",
  "ddt-template-grid": "grid gap-3 grid-cols-2 max-[1181px]:grid-cols-[1fr]",
  "ddt-workspace":
    "grid min-w-0 gap-4 [&_.inline-notice]:justify-between [&_.inline-notice.success]:border-success/10 [&_.inline-notice.success]:bg-success/10 [&_.inline-notice.success]:text-success [&_.inline-notice.error]:border-destructive/10 [&_.inline-notice.error]:bg-destructive/10 [&_.inline-notice.error]:text-destructive [&_.inline-notice_button]:grid [&_.inline-notice_button]:border-0 [&_.inline-notice_button]:bg-transparent [&_.inline-notice_button]:text-current [&_.text-button]:inline-flex [&_.text-button]:min-h-8 [&_.text-button]:items-center [&_.text-button]:gap-[5px] [&_.text-button]:border-0 [&_.text-button]:p-[3px] [&_.text-button]:bg-transparent [&_.text-button]:text-info [&_.text-button]:font-semibold [&_.text-button.danger]:text-destructive [&_.icon-button.danger]:text-destructive [&_.button-danger]:border-destructive/10 [&_.button-danger]:bg-destructive/10 [&_.button-danger]:text-destructive",
  "ddt-workspace-bar":
    "flex min-w-0 flex-col items-start gap-2 xl:flex-row xl:items-center [&_>_div:first-child]:min-w-0 [&_>_div:first-child]:mr-auto [&_>_div:first-child_>_span]:text-muted-foreground [&_>_div:first-child_>_span]:text-xs [&_>_div:first-child_>_strong]:hidden",
  "form-grid":
    "grid grid-cols-[minmax(0,_0.7fr)_minmax(0,_1.3fr)] gap-3.5 [&_.field-stack]:mt-0 [&.ddt-template-form]:grid [&.ddt-template-form]:grid-cols-2 [&.ddt-template-form]:gap-[13px] [&.ddt-bulk-form]:grid [&.ddt-bulk-form]:grid-cols-2 [&.ddt-bulk-form]:gap-[13px]",
  "table-actions": "flex items-center gap-2",
} as const;
