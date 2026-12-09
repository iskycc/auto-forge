"use client";
import { EmptyState } from "@/components/ui/empty-state";

import { LoadingIcon } from "@/components/ui/loading-icon";

import { Badge } from "@/components/ui/badge";

import { Notice } from "@/components/ui/notice";

import { Disclosure } from "@/components/ui/disclosure";

import { Card } from "@/components/ui/card";

import { cn } from "@/lib/utils";
import { uiPatterns } from "@/components/ui/patterns";

import { Button, OperationProgress, ProgressBar } from "@/components/ui";
import { Upload } from "antd";

import {
  apiErrorSchema,
  jarImportResultSchema,
  jarImportJobSchema,
  jarInspectionSchema,
  type JarImportResult,
  type JarImportJob,
  type JarInspection,
} from "@autoforge/contracts";
import {
  AlertCircle,
  Archive,
  Check,
  ChevronRight,
  CopyPlus,
  FileArchive,
  RotateCcw,
  ScanSearch,
  UploadCloud,
} from "lucide-react";
import { WorkspaceLink as Link } from "@/components/workspace-navigation";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { useClientReadiness } from "./ui/use-client-readiness";

import { CLASS_PREVIEW_LIMIT, uniqueInspectionClasses } from "@/lib/class-preview";
import { formatMethodSignature } from "@/lib/jvm-signature";
import { uploadWithProgress } from "@/lib/upload-with-progress";

import { TestNgInheritanceDialog } from "./testng-inheritance-dialog";
import type { InheritanceVersion } from "./version-case-inheritance-dialog";

type Phase = "idle" | "inspecting" | "ready" | "importing" | "done";

type JarUploadProgress = {
  label: string;
  detail: string;
  percent: number;
};

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / 1024 / 1024).toFixed(1)} MiB`;
}

async function errorMessage(response: Response): Promise<string> {
  const payload: unknown = await response.json().catch(() => null);
  const parsed = apiErrorSchema.safeParse(payload);
  return parsed.success ? parsed.data.error.message : `请求失败（HTTP ${response.status}）。`;
}

export function JarImporter({
  maxJarBytes,
  onImported,
  presentation = "page",
  versions,
  canInherit,
  projectId: initialProjectId,
  projectName,
  projectVersionId,
  projectVersionName,
  testStageId,
  testStageName,
}: {
  maxJarBytes: number;
  onImported?: (result: JarImportResult) => void;
  presentation?: "page" | "embedded";
  versions: InheritanceVersion[];
  canInherit: boolean;
  projectId?: string | undefined;
  projectName?: string | undefined;
  projectVersionId?: string | undefined;
  projectVersionName?: string | undefined;
  testStageId?: string | undefined;
  testStageName?: string | undefined;
}) {
  const [inheriting, setInheriting] = useState(false);
  const router = useRouter();
  const clientReady = useClientReadiness();
  const [file, setFile] = useState<File | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [inspection, setInspection] = useState<JarInspection | null>(null);
  const [result, setResult] = useState<JarImportResult | null>(null);
  const [job, setJob] = useState<JarImportJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<JarUploadProgress | null>(null);
  const importProgressAnchor = useRef<HTMLDivElement>(null);
  const importProgressRevealed = useRef(false);
  const projectId = initialProjectId ?? "";

  const applyJobState = useCallback(
    (updated: JarImportJob): void => {
      setJob(updated);
      if (updated.status === "succeeded") {
        if (updated.result) {
          const imported = jarImportResultSchema.parse(updated.result);
          setResult(imported);
          onImported?.(imported);
          setError(null);
          setPhase("done");
          router.refresh();
        } else {
          setError("后台导入已结束，但没有返回导入结果，请从来源列表确认状态。");
          setPhase("ready");
        }
      } else if (updated.status === "failed") {
        setError(updated.errorSummary ?? "后台导入失败。");
        setPhase("ready");
      } else if (updated.status === "cancelled") {
        setError("导入任务已取消，可重新发起。");
        setPhase("ready");
      }
    },
    [router, onImported],
  );

  function chooseFile(nextFile: File | null): void {
    if (nextFile && !nextFile.name.toLowerCase().endsWith(".jar")) {
      setError("仅支持 .jar 文件，请选择普通测试 JAR 或 sources JAR。");
      return;
    }
    if (nextFile && nextFile.size > maxJarBytes) {
      setError(`文件超过 ${formatBytes(maxJarBytes)} 的导入限制。`);
      return;
    }
    setFile(nextFile);
    setInspection(null);
    setResult(null);
    setJob(null);
    setError(null);
    setUploadProgress(null);
    importProgressRevealed.current = false;
    setPhase("idle");
  }

  async function sendFile(url: string, processingLabel: string): Promise<Response> {
    if (!file) throw new Error("请先选择 JAR 文件。");
    const formData = new FormData();
    formData.set("file", file);
    const target = new URL(url, window.location.origin);
    if (projectId) target.searchParams.set("projectId", projectId);
    if (projectVersionId) target.searchParams.set("projectVersionId", projectVersionId);
    if (testStageId) target.searchParams.set("testStageId", testStageId);
    const detail = `${file.name} · ${formatBytes(file.size)}`;
    setUploadProgress({ label: "正在上传 JAR", detail, percent: 0 });
    return uploadWithProgress({
      url: `${target.pathname}${target.search}`,
      body: formData,
      onProgress: ({ percent }) => setUploadProgress({ label: "正在上传 JAR", detail, percent }),
      onUploadComplete: () => setUploadProgress({ label: processingLabel, detail, percent: 100 }),
    });
  }

  async function inspectJar(): Promise<void> {
    setError(null);
    setResult(null);
    if (!file) {
      setError("请先选择 JAR 文件。");
      return;
    }
    if (file.size > maxJarBytes) {
      setError(`文件超过 ${formatBytes(maxJarBytes)} 的导入限制。`);
      return;
    }
    setPhase("inspecting");
    try {
      const response = await sendFile(
        "/api/v1/case-sources/jar/inspect",
        "上传完成，正在扫描测试类",
      );
      if (!response.ok) throw new Error(await errorMessage(response));
      const parsed = jarInspectionSchema.parse(await response.json());
      setInspection(parsed);
      setUploadProgress(null);
      setPhase("ready");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "扫描 JAR 失败。");
      setUploadProgress(null);
      setPhase("idle");
    }
  }

  async function importJar(): Promise<void> {
    if (!file || !inspection || inspection.testClassCount === 0) return;
    setError(null);
    importProgressRevealed.current = false;
    setPhase("importing");
    try {
      const response = await sendFile(
        "/api/v1/case-sources/jar/import",
        "上传完成，正在创建后台导入任务",
      );
      if (!response.ok) throw new Error(await errorMessage(response));
      const parsed = jarImportJobSchema.parse(await response.json());
      setUploadProgress(null);
      // Idempotent duplicate imports can return an already-terminal job. Apply
      // that state immediately because no progress poll will run for it. A
      // succeeded job returned directly by POST is a replay of the implicit
      // content-digest idempotency key, so describe the observable operation
      // as a duplicate even though the stored job retains its original result.
      applyJobState(
        parsed.status === "succeeded" && parsed.result
          ? { ...parsed, result: { ...parsed.result, duplicate: true } }
          : parsed,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "导入 JAR 失败。");
      setUploadProgress(null);
      setPhase("ready");
    }
  }

  useEffect(() => {
    if (!job || ["succeeded", "failed", "cancelled"].includes(job.status)) return;
    const interval = window.setInterval(async () => {
      try {
        const response = await fetch(
          `/api/v1/case-sources/jar/imports/${encodeURIComponent(job.id)}`,
          { cache: "no-store" },
        );
        if (!response.ok) throw new Error(await errorMessage(response));
        const updated = jarImportJobSchema.parse(await response.json());
        applyJobState(updated);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "读取导入进度失败。");
      }
    }, 1_000);
    return () => window.clearInterval(interval);
  }, [applyJobState, job]);

  useEffect(() => {
    if (phase !== "importing" || (!uploadProgress && !job) || importProgressRevealed.current) {
      return;
    }
    importProgressRevealed.current = true;
    importProgressAnchor.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [job, phase, uploadProgress]);

  async function cancelImport(): Promise<void> {
    if (!job) return;
    const response = await fetch(
      `/api/v1/case-sources/jar/imports/${encodeURIComponent(job.id)}/cancel`,
      { method: "POST" },
    );
    if (!response.ok) {
      setError(await errorMessage(response));
      return;
    }
    const updated = jarImportJobSchema.parse(await response.json());
    // A still-queued job transitions straight to cancelled in this response,
    // so the progress poll never observes the transition.
    applyJobState(updated);
  }

  async function retryImport(): Promise<void> {
    if (!job) return;
    setError(null);
    setPhase("importing");
    const response = await fetch(
      `/api/v1/case-sources/jar/imports/${encodeURIComponent(job.id)}/retry`,
      { method: "POST" },
    );
    if (!response.ok) {
      setError(await errorMessage(response));
      setPhase("ready");
      return;
    }
    applyJobState(jarImportJobSchema.parse(await response.json()));
  }

  const busy = phase === "inspecting" || phase === "importing";

  return (
    <div className={cn("import-workspace", jarImporterStyles["import-workspace"])}>
      {presentation === "page" ? (
        <Card
          as="section"
          className={cn("card import-card", uiPatterns["card"], jarImporterStyles["import-card"])}
        >
          <div className={cn("card-heading", uiPatterns["card-heading"])}>
            <div>
              <h2>复用已有版本</h2>
              <p>从同项目的其他版本复制 TestNG 用例，无需重新上传 JAR。</p>
            </div>
            <Button
              type="button"
              disabled={!clientReady || busy || !projectVersionId || !testStageId || !canInherit}
              onClick={() => setInheriting(true)}
            >
              <CopyPlus size={17} aria-hidden="true" /> 从其他版本继承
            </Button>
          </div>
          {!canInherit ? (
            <p className={cn("settings-note", uiPatterns["settings-note"])}>
              继承还需要当前项目的用例查看权限。
            </p>
          ) : null}
        </Card>
      ) : null}
      {inheriting && projectVersionId && testStageId ? (
        <TestNgInheritanceDialog
          key={`${projectId}:${projectVersionId}:${testStageId}`}
          scope={{ projectId, projectVersionId, testStageId }}
          scopeLabels={{
            project: projectName ?? "当前项目",
            version: projectVersionName ?? "当前版本",
            stage: testStageName ?? "当前阶段",
          }}
          versions={versions}
          onClose={() => setInheriting(false)}
        />
      ) : null}
      <Card
        as="section"
        className={cn("card import-card", uiPatterns["card"], jarImporterStyles["import-card"])}
      >
        <div className={cn("card-heading", uiPatterns["card-heading"])}>
          <div>
            <span className={cn("eyebrow", uiPatterns["eyebrow"])}>第 1 步</span>
            <h2>选择测试 JAR 或 sources JAR</h2>
            <p>
              普通 JAR 扫描 class 注解；sources JAR 扫描 Java 源码，仅静态读取且不会编译或执行。
            </p>
          </div>
          <FileArchive size={24} aria-hidden="true" />
        </div>

        <div
          className={cn("import-target-context", jarImporterStyles["import-target-context"])}
          aria-label="JAR 导入目标层级"
        >
          <span>
            <small>当前项目</small>
            <strong>{projectName ?? "尚未配置"}</strong>
          </span>
          <span>
            <small>项目版本</small>
            <strong>{projectVersionName ?? "尚未配置"}</strong>
          </span>
          <span>
            <small>测试阶段</small>
            <strong>{testStageName ?? "尚未配置"}</strong>
          </span>
          <p>导入目标严格使用顶栏当前项目、版本和测试阶段；切换后页面会自动刷新。</p>
        </div>
        {!projectVersionId || !testStageId ? (
          <Notice tone="error" className={cn("auth-error", uiPatterns["auth-error"])} role="alert">
            请先在“项目管理 → 执行配置”创建项目版本和测试阶段，并在顶栏完成选择。
          </Notice>
        ) : null}

        <Upload.Dragger
          className="file-dropzone"
          classNames={{ root: "mt-5 block min-w-0 [&_.ant-upload-btn]:table-fixed" }}
          aria-label="选择或拖入 JAR 文件"
          // Let validation report rejected files instead of silently filtering a drop.
          accept={{ format: ".jar", filter: "native" }}
          multiple
          fileList={[]}
          showUploadList={false}
          disabled={!clientReady || busy}
          beforeUpload={(selected, selection) => {
            if (!clientReady || busy) return Upload.LIST_IGNORE;
            if (selection.length !== 1) {
              setError("每次只能选择一个 JAR 文件，请分别扫描和导入。");
              return Upload.LIST_IGNORE;
            }
            chooseFile(selected);
            // Upload starts only when the user explicitly scans or confirms import.
            return Upload.LIST_IGNORE;
          }}
        >
          <div className="flex min-w-0 items-center justify-center gap-4 px-4 py-3 text-start">
            <span className="upload-icon shrink-0 text-primary">
              <UploadCloud size={32} aria-hidden="true" />
            </span>
            <div className="min-w-0 space-y-1" aria-live="polite">
              <p className="truncate text-base font-semibold" title={file?.name}>
                {file ? file.name : "点击选择或拖拽 JAR 文件到此处"}
              </p>
              <p className="text-sm text-muted-foreground">
                {file
                  ? `${formatBytes(file.size)} · 点击或拖入文件以更换`
                  : `普通 JAR 或 *-sources.jar · 每次一个 · 最大 ${formatBytes(maxJarBytes)}`}
              </p>
              <p className="text-sm text-muted-foreground">先扫描预览，再确认入库。</p>
            </div>
          </div>
        </Upload.Dragger>
        <p className={cn("settings-note", uiPatterns["settings-note"])}>
          管理员可在<Link href="/settings/platform">平台配置</Link>调整 JAR 上传上限；修改后需重启
          Web 和 worker。
        </p>

        <div className={cn("button-row", uiPatterns["button-row"])}>
          <Button
            className={cn(
              "button button-primary",
              uiPatterns["button"],
              uiPatterns["button-primary"],
            )}
            type="button"
            onClick={inspectJar}
            disabled={!clientReady || !file || busy || !projectVersionId || !testStageId}
          >
            {phase === "inspecting" ? (
              <LoadingIcon size={17} aria-hidden="true" />
            ) : (
              <ScanSearch size={17} aria-hidden="true" />
            )}
            {phase === "inspecting" ? "正在扫描" : "扫描测试类"}
          </Button>
          {file && (
            <Button
              className={cn(
                "button button-secondary",
                uiPatterns["button"],
                uiPatterns["button-secondary"],
              )}
              type="button"
              onClick={() => chooseFile(null)}
              disabled={!clientReady || busy}
            >
              <RotateCcw size={16} aria-hidden="true" /> 重置
            </Button>
          )}
        </div>
      </Card>

      {error && (
        <Notice tone="error" showIcon>
          {error}
        </Notice>
      )}

      {uploadProgress && phase === "inspecting" ? (
        <OperationProgress
          detail={uploadProgress.detail}
          label={uploadProgress.label}
          value={uploadProgress.percent}
        />
      ) : null}

      {inspection && (
        <Card
          as="section"
          className={cn(
            "card inspection-card",
            uiPatterns["card"],
            jarImporterStyles["inspection-card"],
          )}
        >
          <div className={cn("card-heading", uiPatterns["card-heading"])}>
            <div>
              <span className={cn("eyebrow", uiPatterns["eyebrow"])}>第 2 步</span>
              <h2>确认扫描结果</h2>
              <p>结果来自 TestNG `@Test` 类级和方法级注解。</p>
            </div>
            <Archive size={24} aria-hidden="true" />
          </div>

          <div className={cn("inspection-stats", jarImporterStyles["inspection-stats"])}>
            <div>
              <strong>{inspection.classFileCount}</strong>
              <span>class 文件</span>
            </div>
            <div>
              <strong>{inspection.javaSourceFileCount ?? 0}</strong>
              <span>Java 源文件</span>
            </div>
            <div>
              <strong>{inspection.testClassCount}</strong>
              <span>测试类</span>
            </div>
            <div>
              <strong>{inspection.testMethodCount}</strong>
              <span>测试方法</span>
            </div>
            <div>
              <strong>{inspection.hasRootTestNgXml ? "有" : "无"}</strong>
              <span>根 testng.xml</span>
            </div>
          </div>

          {inspection.executable === false ? (
            <Notice
              tone="info"
              className={cn("implementation-notice", jarImporterStyles["implementation-notice"])}
              role="status"
            >
              这是 sources JAR。导入后可在用例详情查看源码，但不能直接交给 Agent 执行。
            </Notice>
          ) : (inspection.javaSourceFileCount ?? 0) > 0 ? (
            <Notice
              tone="info"
              className={cn("implementation-notice", jarImporterStyles["implementation-notice"])}
              role="status"
            >
              这是混合 JAR。class 用于 Agent 执行，匹配的 Java 源文件可在用例详情中查看。
            </Notice>
          ) : null}

          {inspection.warnings.length > 0 && (
            <Notice
              tone="warning"
              className={cn("warning-list", jarImporterStyles["warning-list"])}
              aria-label="扫描警告"
            >
              {inspection.warnings.map((warning, index) => (
                <div key={`${warning.code}-${index}`}>
                  <AlertCircle size={15} aria-hidden="true" />
                  <span>
                    {warning.message}
                    {warning.entry ? `（${warning.entry}）` : ""}
                  </span>
                </div>
              ))}
            </Notice>
          )}

          {inspection.classes.length > CLASS_PREVIEW_LIMIT ? (
            <Notice
              tone="info"
              className={cn("implementation-notice", jarImporterStyles["implementation-notice"])}
              role="status"
            >
              共识别 {inspection.classes.length} 个测试类，超过 {CLASS_PREVIEW_LIMIT}{" "}
              个不再逐条展示；导入进度见下方状态，识别异常见上方扫描警告。
            </Notice>
          ) : (
            <div className={cn("class-preview-list", jarImporterStyles["class-preview-list"])}>
              {uniqueInspectionClasses(inspection.classes).map((candidate) => (
                <Disclosure
                  showArrow={false}
                  header={
                    <>
                      <span className={cn("class-icon", jarImporterStyles["class-icon"])}>
                        <Archive size={16} aria-hidden="true" />
                      </span>
                      <span className={cn("class-title", jarImporterStyles["class-title"])}>
                        <strong>{candidate.simpleName}</strong>
                        <small>{candidate.className}</small>
                      </span>
                      <span className={cn("method-count", jarImporterStyles["method-count"])}>
                        {candidate.methods.length} 个方法
                      </span>
                      {candidate.source ? (
                        <Badge className={cn("tag", uiPatterns["tag"])}>可查看源码</Badge>
                      ) : null}
                      <ChevronRight
                        className={cn("summary-chevron", jarImporterStyles["summary-chevron"])}
                        size={17}
                        aria-hidden="true"
                      />
                    </>
                  }
                  className={cn("class-preview", jarImporterStyles["class-preview"])}
                  key={candidate.className}
                  defaultOpen={inspection.classes.length <= 3}
                >
                  <div className={cn("method-list", jarImporterStyles["method-list"])}>
                    {candidate.methods.length === 0 ? (
                      <EmptyState className={cn("empty-inline", jarImporterStyles["empty-inline"])}>
                        类带有 `@Test`，但未发现可导入的 public 方法。
                      </EmptyState>
                    ) : (
                      candidate.methods.map((method) => (
                        <div
                          className={cn("method-row", jarImporterStyles["method-row"])}
                          key={`${method.methodName}${method.descriptor}`}
                        >
                          <span
                            className={cn(
                              jarImporterStyles["method-status"],
                              `method-status ${method.enabled ? cn("method-enabled", jarImporterStyles["method-enabled"]) : cn("method-disabled", jarImporterStyles["method-disabled"])}`,
                            )}
                          />
                          <code>{method.methodName}</code>
                          <span
                            className={cn(
                              "method-signature",
                              jarImporterStyles["method-signature"],
                            )}
                          >
                            {formatMethodSignature(method.descriptor)}
                          </span>
                          <span className={cn("method-origin", jarImporterStyles["method-origin"])}>
                            {method.annotationSource === "class" ? "类级 @Test" : "方法级 @Test"}
                          </span>
                          {method.groups.map((group) => (
                            <Badge className={cn("tag", uiPatterns["tag"])} key={group}>
                              {group}
                            </Badge>
                          ))}
                        </div>
                      ))
                    )}
                  </div>
                </Disclosure>
              ))}
            </div>
          )}

          <div className={cn("import-confirmation", jarImporterStyles["import-confirmation"])}>
            <div>
              <strong>将创建 {inspection.testClassCount} 个用例定义</strong>
              <span>
                JAR 使用 SHA-256 内容寻址保存，重复文件不会重复导入；sources JAR 作为只读源码资产。
              </span>
            </div>
            <Button
              className={cn(
                "button button-primary",
                uiPatterns["button"],
                uiPatterns["button-primary"],
              )}
              type="button"
              onClick={importJar}
              disabled={
                busy ||
                inspection.testClassCount === 0 ||
                phase === "done" ||
                !projectVersionId ||
                !testStageId
              }
            >
              {phase === "importing" ? <LoadingIcon size={17} /> : <Check size={17} />}
              {phase === "importing" ? "正在导入" : "确认导入"}
            </Button>
          </div>
        </Card>
      )}

      {(uploadProgress && phase === "importing") || (job && phase !== "done") ? (
        <div className={"import-progress-anchor"} ref={importProgressAnchor}>
          {uploadProgress && phase === "importing" ? (
            <OperationProgress
              detail={uploadProgress.detail}
              label={uploadProgress.label}
              value={uploadProgress.percent}
            />
          ) : null}

          {job ? (
            <Card
              as="section"
              className={cn(
                "card import-progress",
                uiPatterns["card"],
                jarImporterStyles["import-progress"],
              )}
              aria-live="polite"
            >
              <div
                className={cn(
                  "import-progress-heading",
                  jarImporterStyles["import-progress-heading"],
                )}
              >
                <strong>后台导入 · {job.progressPercent}%</strong>
                <span>{importJobStatus(job.status)}</span>
              </div>
              <ProgressBar label="导入进度" max={100} value={job.progressPercent} />
              {workerWaitWarning(job) ? (
                <Notice
                  tone="error"
                  className={cn(
                    "import-worker-warning",
                    jarImporterStyles["import-worker-warning"],
                  )}
                  role="alert"
                >
                  <AlertCircle size={17} aria-hidden="true" />
                  <span>
                    <strong>后台工作器尚未领取任务</strong>
                    <small>
                      Lite 模式会自动恢复嵌入式工作器；若持续等待，请检查 Web readiness
                      与错误日志。工作器恢复后，当前积压任务会自动继续。
                    </small>
                  </span>
                </Notice>
              ) : null}
              <div
                className={cn(
                  "import-progress-actions",
                  jarImporterStyles["import-progress-actions"],
                )}
              >
                {["queued", "running", "cancel_requested"].includes(job.status) ? (
                  <Button
                    className={cn(
                      "button button-secondary",
                      uiPatterns["button"],
                      uiPatterns["button-secondary"],
                    )}
                    type="button"
                    onClick={cancelImport}
                  >
                    取消导入
                  </Button>
                ) : null}
                {job.status === "failed" || job.status === "cancelled" ? (
                  <Button
                    className={cn(
                      "button button-secondary",
                      uiPatterns["button"],
                      uiPatterns["button-secondary"],
                    )}
                    type="button"
                    onClick={retryImport}
                  >
                    幂等重试
                  </Button>
                ) : null}
              </div>
            </Card>
          ) : null}
        </div>
      ) : null}

      {result && (
        <Notice
          tone="success"
          className={cn(
            "alert alert-success",
            jarImporterStyles["alert"],
            jarImporterStyles["alert-success"],
          )}
          role="status"
        >
          <Check size={18} aria-hidden="true" />
          <span>
            {result.duplicate
              ? "该 JAR 已导入，已返回现有用例。"
              : `已导入 ${result.importedClassCount} 个测试类、${result.importedMethodCount} 个测试方法。`}
          </span>
          <Link href="/cases">查看用例管理</Link>
        </Notice>
      )}
    </div>
  );
}

function importJobStatus(status: JarImportJob["status"]): string {
  return {
    queued: "已持久化，等待后台工作器",
    running: "正在执行有界静态发现与目录写入",
    cancel_requested: "已请求取消，将在安全阶段边界停止",
    cancelled: "已取消",
    succeeded: "已完成",
    failed: "失败，保留诊断并可幂等重试",
  }[status];
}

function workerWaitWarning(job: JarImportJob): boolean {
  if (job.status !== "queued") return false;
  const updatedAt = Date.parse(job.updatedAt);
  return Number.isFinite(updatedAt) && Date.now() - updatedAt >= 10_000;
}

const jarImporterStyles = {
  alert:
    "flex items-start gap-[9px] border border-solid border-border rounded-lg py-[13px] px-[15px] leading-[1.45] [&_svg]:[flex:0_0_auto] [&_svg]:mt-px",
  "alert-success":
    "border-success/10 bg-success/10 text-success [&_a]:ml-auto [&_a]:text-info [&_a]:font-semibold [&_a]:whitespace-nowrap",
  "class-icon": "grid w-8 h-8 place-items-center rounded-lg bg-muted text-info",
  "class-preview":
    "shrink-0 overflow-hidden border border-solid border-border rounded-lg bg-card [&_.ui-disclosure-label]:grid [&_.ui-disclosure-label]:min-h-15.5 [&_.ui-disclosure-label]:grid-cols-[34px_minmax(0,_1fr)_auto_20px] [&_.ui-disclosure-label]:items-center [&_.ui-disclosure-label]:gap-2.5 [&_.ui-disclosure-label]:py-2.5 [&_.ui-disclosure-label]:px-[13px] [&_.ui-disclosure-label]:cursor-pointer [&_.ui-disclosure-label]:[list-style:none] [&_.ui-disclosure-label::-webkit-details-marker]:hidden [&_.ui-disclosure-label:hover]:bg-muted [&[data-open=true]_.summary-chevron]:[transform:rotate(90deg)]",
  "class-preview-list": "flex max-h-[520px] flex-col gap-2 overflow-auto pr-[3px]",
  "class-title":
    "flex min-w-0 flex-col gap-[3px] [&_strong]:text-sm [&_small]:overflow-hidden [&_small]:text-muted-foreground [&_small]:font-mono [&_small]:text-xs [&_small]:text-ellipsis [&_small]:whitespace-nowrap",
  "empty-inline": "my-2 mx-0 text-muted-foreground text-xs",
  "implementation-notice":
    "mt-4 rounded-lg bg-warning/10 text-warning py-[11px] px-3 text-xs leading-[1.5]",
  "import-card": "p-5.5",
  "import-confirmation":
    "flex items-center justify-between gap-5 mt-4.5 pt-4.5 border-t border-solid border-border [&_>_div]:flex [&_>_div]:flex-col [&_>_div]:gap-[5px] [&_>_div_>_span]:text-muted-foreground [&_>_div_>_span]:text-xs",
  "import-progress": "grid min-w-0 gap-3 overflow-hidden py-4 px-4.5",
  "import-progress-actions": "flex flex-wrap gap-2.5",
  "import-progress-heading":
    "grid min-w-0 grid-cols-[minmax(0,_1fr)_auto] items-start justify-between gap-3 text-muted-foreground [&_strong]:min-w-0 [&_strong]:[overflow-wrap:anywhere] [&_span]:min-w-0 [&_span]:[overflow-wrap:anywhere] [&_span]:max-w-[min(52vw,_520px)] [&_span]:text-right",
  "import-target-context":
    "grid grid-cols-[repeat(3,_minmax(130px,_1fr))] gap-2.5 mt-4 border border-solid border-border rounded-lg p-3 bg-muted [&_>_span]:grid [&_>_span]:min-w-0 [&_>_span]:gap-[3px] [&_small]:text-muted-foreground [&_strong]:overflow-hidden [&_strong]:text-ellipsis [&_strong]:whitespace-nowrap [&_p]:col-span-full [&_p]:m-0 [&_p]:text-muted-foreground [&_p]:text-xs",
  "import-worker-warning":
    "grid grid-cols-[auto_minmax(0,_1fr)] items-start gap-[9px] rounded-lg py-2.5 px-3 bg-warning/10 text-warning [&_span]:grid [&_span]:min-w-0 [&_span]:gap-[3px] [&_small]:text-muted-foreground [&_small]:[overflow-wrap:anywhere]",
  "import-workspace": "flex flex-col gap-4",
  "inspection-card": "p-5.5",
  "inspection-stats":
    "grid grid-cols-[repeat(4,_1fr)] gap-px my-5 mx-0 overflow-hidden border border-solid border-border rounded-lg bg-border [&_>_div]:flex [&_>_div]:flex-col [&_>_div]:gap-1 [&_>_div]:p-3.5 [&_>_div]:bg-muted [&_strong]:text-2xl [&_strong]:tabular-nums [&_span]:text-muted-foreground [&_span]:text-xs",
  "method-count": "text-muted-foreground text-xs whitespace-nowrap",
  "method-disabled": "bg-muted-foreground",
  "method-enabled": "bg-success",
  "method-list": "[padding:0_13px_10px_57px]",
  "method-origin": "ml-auto whitespace-nowrap",
  "method-row":
    "flex min-h-9 items-center gap-2 border-t border-solid border-border text-muted-foreground text-xs [&_code]:text-foreground [&_code]:text-xs [&_code]:font-semibold",
  "method-signature":
    "max-w-[340px] overflow-hidden text-ellipsis whitespace-nowrap text-muted-foreground text-xs",
  "method-status": "w-[7px] h-[7px] [flex:0_0_auto] rounded-full",
  "summary-chevron":
    "text-muted-foreground transition-colors duration-150 motion-reduce:transition-none",
  "warning-list":
    "flex flex-col gap-[7px] mb-4 rounded-lg p-3 bg-warning/10 text-destructive text-xs [&_>_div]:flex [&_>_div]:items-start [&_>_div]:gap-[7px]",
} as const;
