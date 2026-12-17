import { createHash } from "node:crypto";

import {
  DDT_DEFAULT_JOURNEY_CASE_ID_SOURCE,
  DDT_IMPORT_FILE_LIMIT,
  DDT_IMPORT_ZIP_SPREADSHEET_LIMIT,
  ddtImportColumnConflictSchema,
  ddtImportFilesQuerySchema,
  ddtImportFileCursorSchema,
  ddtImportFilePageSchema,
  ddtImportJobSummaryPageSchema,
  type DdtColumnResolution,
  type DdtImportColumnConflict,
  type DdtImportColumnResolution,
  type JobEnvelope,
  type DdtImportRowShape,
  type DdtJourneyCaseIdSource,
} from "@autoforge/contracts";
import {
  DomainError,
  ddtCaseCell,
  omitEmptyDdtFields,
  ddtKindOf,
  validateDdtCaseAgainstTemplate,
  type DdtCaseData,
  type DdtCaseKind,
  type DdtCaseTemplate,
  type DdtScope,
} from "@autoforge/domain";

import type { DdtImportJob, DdtImportPreviewFile, DdtUploadReference } from "./ddt-types";
import type { DdtDebugRepository } from "./ddt-debug";
import { readDdtImportedRow, type DdtImportFileResult, type DdtImportedRow } from "./ddt-types";
import { normalizeImportedDdtCaseData } from "./ddt-import-row";
import type { Clock, DdtRepository, IdGenerator, JarObjectStorePort } from "./ports";

export type DdtUpload = {
  fileName: string;
  mediaType: string;
  content: Uint8Array;
  columnResolutions?: DdtColumnResolution[];
  caseKind?: DdtCaseKind;
  journeyCaseIdSource?: DdtJourneyCaseIdSource;
};

export type ParsedDdtFile = {
  fileName: string;
  archiveEntryName?: string;
  rows: DdtCaseData[];
  errorSummary?: string;
  columnConflicts?: DdtImportColumnConflict[];
  rowShape?: DdtImportRowShape;
};

export type DdtSpreadsheetLimits = {
  maximumZipSpreadsheets: number;
};

export type DdtImportLimits = DdtSpreadsheetLimits & {
  maximumUploadFiles: number;
};

export interface DdtSpreadsheetPort {
  parseUpload(upload: DdtUpload, limits: DdtSpreadsheetLimits): Promise<ParsedDdtFile[]>;
}

const defaultDdtImportLimits = (): DdtImportLimits => ({
  maximumUploadFiles: DDT_IMPORT_FILE_LIMIT,
  maximumZipSpreadsheets: DDT_IMPORT_ZIP_SPREADSHEET_LIMIT,
});

export class DdtImportService {
  constructor(
    private readonly repository: DdtRepository,
    private readonly objectStore: JarObjectStorePort,
    private readonly spreadsheets: DdtSpreadsheetPort,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly readModelInvalidation?: { invalidate(projectId: string): Promise<void> },
    private readonly importLimits: () => DdtImportLimits = defaultDdtImportLimits,
    private readonly debugRepository?: DdtDebugRepository,
  ) {}

  async preview(
    scope: DdtScope & { debugOwnerId?: string },
    uploads: DdtUpload[],
    actorId?: string,
  ): Promise<DdtImportJob> {
    if (uploads.length === 0) throw new DomainError("DDT_FILE_REQUIRED", "请选择 DDT 表格或 ZIP。");
    const limits = this.importLimits();
    if (uploads.length > limits.maximumUploadFiles) {
      throw new DomainError(
        "DDT_FILE_LIMIT_EXCEEDED",
        `一次最多上传 ${limits.maximumUploadFiles} 个表格或 ZIP。`,
      );
    }
    const spreadsheetLimits = { maximumZipSpreadsheets: limits.maximumZipSpreadsheets };
    const jobId = this.ids.next();
    const now = this.clock.now().toISOString();
    const storedUploads: DdtUploadReference[] = [];
    const previewFiles: DdtImportPreviewFile[] = [];
    const seenCaseIds = new Set<string>();
    const templates = new Map(
      (await this.repository.listTemplates(scope)).map((template) => [
        template.srNum.toLocaleLowerCase("en-US"),
        template,
      ]),
    );
    try {
      for (const upload of uploads) {
        const uploadReference: DdtUploadReference = {
          ...(await this.storeUpload(scope.projectId, jobId, upload)),
          ...(scope.caseKind === "journey"
            ? { journeyCaseIdSource: DDT_DEFAULT_JOURNEY_CASE_ID_SOURCE }
            : {}),
        };
        storedUploads.push(uploadReference);
        let parsedFiles: ParsedDdtFile[];
        try {
          parsedFiles = await this.spreadsheets.parseUpload(
            storedUploadInput(uploadReference, upload.content, scope.caseKind),
            spreadsheetLimits,
          );
        } catch (error) {
          const duplicateColumns = duplicateColumnError(error);
          if (duplicateColumns) {
            storedUploads[storedUploads.length - 1] = {
              ...uploadReference,
              columnConflicts: duplicateColumns.conflicts,
            };
          }
          previewFiles.push({
            id: this.ids.next(),
            uploadId: uploadReference.id,
            fileName: duplicateColumns?.fileName ?? upload.fileName,
            rowCount: 0,
            insertedCount: 0,
            updatedCount: 0,
            unchangedCount: 0,
            errorSummary: duplicateColumns
              ? "发现重复列名，请人工选择保留、改名或删除冲突列。"
              : errorMessage(error),
          });
          continue;
        }
        const columnConflicts = parsedFiles.flatMap((file) => file.columnConflicts ?? []);
        if (columnConflicts.length) {
          storedUploads[storedUploads.length - 1] = {
            ...uploadReference,
            columnConflicts,
          };
        }
        for (const parsed of parsedFiles) {
          if (parsed.errorSummary) {
            previewFiles.push(this.failedParsedFile(uploadReference.id, parsed));
            continue;
          }
          previewFiles.push(
            await this.previewParsedFile(scope, uploadReference.id, parsed, seenCaseIds, templates),
          );
        }
      }
      const validFiles = previewFiles.filter((file) => !file.errorSummary);
      const job: Omit<DdtImportJob, "files"> = {
        ...scope,
        id: jobId,
        status: "previewed",
        uploads: storedUploads,
        progressPercent: 0,
        totalFiles: previewFiles.length,
        validFiles: validFiles.length,
        totalRows: validFiles.reduce((total, file) => total + file.rowCount, 0),
        insertedCount: 0,
        updatedCount: 0,
        unchangedCount: 0,
        skippedCount: 0,
        failedFiles: previewFiles.length - validFiles.length,
        ...(actorId ? { requestedBy: actorId } : {}),
        createdAt: now,
        updatedAt: now,
      };
      return await this.repository.createImportPreview({ job, files: previewFiles });
    } catch (error) {
      await Promise.allSettled(
        storedUploads.map((upload) => this.objectStore.delete(upload.objectKey)),
      );
      throw error;
    }
  }

  async confirm(
    jobId: string,
    conflictStrategy: "overwrite" | "skip" | "error",
    projectIds?: readonly string[],
    overwriteReason?: string,
    actorId?: string,
  ): Promise<DdtImportJob> {
    const current = await this.repository.getImportJob(jobId, projectIds);
    if (!current) throw new DomainError("DDT_IMPORT_NOT_FOUND", "导入任务不存在。");
    const now = this.clock.now().toISOString();
    return this.repository.confirmImport({
      jobId,
      conflictStrategy,
      ...(overwriteReason?.trim() ? { overwriteReason: overwriteReason.trim() } : {}),
      ...(actorId ? { actorId } : {}),
      dispatchJob: this.jobEnvelope(
        jobId,
        now,
        current.debugOwnerId ? "ddt-debug-import" : "ddt-import",
      ),
      updatedAt: now,
      ...(projectIds ? { projectIds } : {}),
    });
  }

  async resolveColumnConflicts(
    jobId: string,
    resolutions: readonly DdtImportColumnResolution[],
    projectIds?: readonly string[],
  ): Promise<DdtImportJob> {
    const current = await this.repository.getImportJob(jobId, projectIds);
    if (!current) throw new DomainError("DDT_IMPORT_NOT_FOUND", "导入任务不存在。");
    if (current.status !== "previewed") {
      throw new DomainError("DDT_IMPORT_STATE_CONFLICT", "导入任务已启动或结束，不能再修改列名。");
    }
    validateColumnResolutionTargets(current, resolutions);

    const now = this.clock.now().toISOString();
    const templates = new Map(
      (await this.repository.listTemplates(current)).map((template) => [
        template.srNum.toLocaleLowerCase("en-US"),
        template,
      ]),
    );
    const resolutionsByUpload = groupColumnResolutions(resolutions);
    const spreadsheetLimits = {
      maximumZipSpreadsheets: this.importLimits().maximumZipSpreadsheets,
    };
    const uploads: DdtUploadReference[] = [];
    const previewFiles: DdtImportPreviewFile[] = [];
    const seenCaseIds = new Set<string>();

    for (const [uploadIndex, storedUpload] of current.uploads.entries()) {
      const content = await this.objectStore.read(storedUpload.objectKey);
      const columnResolutions = resolutionsByUpload.get(uploadIndex) ?? [];
      let nextUpload: DdtUploadReference = {
        id: storedUpload.id,
        fileName: storedUpload.fileName,
        objectKey: storedUpload.objectKey,
        sha256: storedUpload.sha256,
        sizeBytes: storedUpload.sizeBytes,
        mediaType: storedUpload.mediaType,
        ...(storedUpload.journeyCaseIdSource
          ? { journeyCaseIdSource: storedUpload.journeyCaseIdSource }
          : {}),
        ...(columnResolutions.length ? { columnResolutions } : {}),
      };
      try {
        const parsedFiles = await this.spreadsheets.parseUpload(
          storedUploadInput(nextUpload, content, current.caseKind),
          spreadsheetLimits,
        );
        const columnConflicts = parsedFiles.flatMap((file) => file.columnConflicts ?? []);
        if (columnConflicts.length) nextUpload = { ...nextUpload, columnConflicts };
        for (const parsed of parsedFiles) {
          if (parsed.errorSummary) {
            previewFiles.push(this.failedParsedFile(storedUpload.id, parsed));
            continue;
          }
          previewFiles.push(
            await this.previewParsedFile(current, storedUpload.id, parsed, seenCaseIds, templates),
          );
        }
      } catch (error) {
        const duplicateColumns = duplicateColumnError(error);
        if (duplicateColumns) {
          nextUpload = { ...nextUpload, columnConflicts: duplicateColumns.conflicts };
        }
        previewFiles.push({
          id: this.ids.next(),
          uploadId: storedUpload.id,
          fileName: duplicateColumns?.fileName ?? storedUpload.fileName,
          rowCount: 0,
          insertedCount: 0,
          updatedCount: 0,
          unchangedCount: 0,
          errorSummary: duplicateColumns
            ? "发现重复列名，请人工选择保留、改名或删除冲突列。"
            : errorMessage(error),
        });
      }
      uploads.push(nextUpload);
    }

    const validFiles = previewFiles.filter((file) => !file.errorSummary);
    return this.repository.replaceImportPreview({
      jobId,
      uploads,
      files: previewFiles,
      totalFiles: previewFiles.length,
      validFiles: validFiles.length,
      totalRows: validFiles.reduce((total, file) => total + file.rowCount, 0),
      failedFiles: previewFiles.length - validFiles.length,
      updatedAt: now,
      ...(projectIds ? { projectIds } : {}),
    });
  }

  get(jobId: string, projectIds?: readonly string[]) {
    return this.repository.getImportJob(jobId, projectIds);
  }

  list(scope: DdtScope, cursor?: string, limit = 50) {
    return this.repository.listImportJobs({
      ...scope,
      ...(cursor ? { cursor } : {}),
      limit,
    });
  }

  async listSummaries(scope: DdtScope, cursor?: string, limit = 50) {
    const query = ddtImportFilesQuerySchema.parse({ cursor, limit });
    return ddtImportJobSummaryPageSchema.parse(
      await this.repository.listImportJobSummaries({
        ...scope,
        limit: query.limit,
        ...(query.cursor ? { cursor: query.cursor } : {}),
      }),
    );
  }

  async files(scope: DdtScope, jobId: string, parameters: { cursor?: string; limit?: number }) {
    const query = ddtImportFilesQuerySchema.parse(parameters);
    const cursor = query.cursor ? decodeImportFileCursor(query.cursor, jobId) : undefined;
    const job = await this.repository.getImportJobSummary({ ...scope, jobId });
    if (!job) throw new DomainError("DDT_IMPORT_NOT_FOUND", "导入任务不存在。");
    const files = await this.repository.listImportFiles({
      ...scope,
      jobId,
      ...(cursor ? { cursor } : {}),
      limit: query.limit + 1,
    });
    const items = files.slice(0, query.limit);
    const last = items.at(-1);
    const nextCursor =
      files.length > query.limit && last
        ? Buffer.from(JSON.stringify({ jobId, createdAt: last.createdAt, id: last.id })).toString(
            "base64url",
          )
        : undefined;
    return ddtImportFilePageSchema.parse({
      items,
      totalCount: job.totalFiles,
      ...(nextCursor ? { nextCursor } : {}),
    });
  }

  async cancel(jobId: string, projectIds?: readonly string[]): Promise<DdtImportJob> {
    return this.repository.requestImportCancellation(
      jobId,
      this.clock.now().toISOString(),
      projectIds,
    );
  }

  caseIds(jobId: string, projectIds?: readonly string[]) {
    return this.repository.listImportCaseIds(jobId, projectIds);
  }

  jobHandler() {
    return async (envelope: JobEnvelope, signal: AbortSignal): Promise<void> => {
      const jobId = envelope.payload.jobId;
      if (typeof jobId !== "string") throw new Error("DDT import jobId is invalid.");
      const startedAt = this.clock.now().toISOString();
      const job = await this.repository.claimImportJob(jobId, startedAt);
      if (!job) return;
      try {
        if (Boolean(job.debugOwnerId) !== (envelope.kind === "ddt-debug-import")) {
          throw new DomainError(
            "DDT_IMPORT_TARGET_MISMATCH",
            "导入任务的数据目标与工作器类型不一致，请升级全部平台与工作器后重试。",
          );
        }
        await this.executeClaimedJob(job, signal);
      } catch (error) {
        if (signal.aborted && !(error instanceof DdtImportCancellationError)) throw error;
        const finishedAt = this.clock.now().toISOString();
        const cancelled = error instanceof DdtImportCancellationError;
        await this.repository.updateImportJob({
          jobId,
          status: cancelled ? "cancelled" : "failed",
          progressPercent: 100,
          ...(!cancelled
            ? {
                errorCode: error instanceof DomainError ? error.code : "DDT_IMPORT_FAILED",
                errorSummary: errorMessage(error),
              }
            : {}),
          updatedAt: finishedAt,
          finishedAt,
        });
        if (!cancelled) throw error;
      }
    };
  }

  private async executeClaimedJob(job: DdtImportJob, signal: AbortSignal): Promise<void> {
    if (!job.conflictStrategy) throw new Error("DDT import strategy is missing.");
    const templates = new Map(
      (await this.repository.listTemplates(job)).map((template) => [
        template.srNum.toLocaleLowerCase("en-US"),
        template,
      ]),
    );
    const parsedByFile = await this.parseJobUploads(job);
    const resumingPersonalImport =
      job.debugOwnerId &&
      job.files.some((file) => file.status === "importing" || file.status === "succeeded");
    if (job.conflictStrategy === "error" && !resumingPersonalImport) {
      const allCaseIds = job.files.flatMap((file) =>
        ["valid", "importing"].includes(file.status)
          ? (parsedByFile.get(file.id)?.rows ?? []).map((row) => String(ddtCaseCell(row, "CaseID")))
          : [],
      );
      if ((await this.findCaseData(job, allCaseIds)).size > 0) {
        throw new DomainError(
          "DDT_IMPORT_CONFLICT",
          "冲突策略为“遇到冲突终止”，当前范围已存在相同 CaseID。",
        );
      }
    }
    const completedFiles = job.files.filter((file) => file.status === "succeeded");
    let insertedCount = sum(completedFiles, (file) => file.insertedCount);
    let updatedCount = sum(completedFiles, (file) => file.updatedCount);
    let unchangedCount = sum(completedFiles, (file) => file.unchangedCount);
    let skippedCount = sum(completedFiles, (file) => file.skippedCount);
    let failedFiles = job.files.filter((file) =>
      ["excluded", "failed"].includes(file.status),
    ).length;
    let succeededFiles = completedFiles.length;
    const candidates = job.files.filter((file) => ["valid", "importing"].includes(file.status));
    for (let index = 0; index < candidates.length; index += 1) {
      await this.throwIfCancelled(job.id, signal);
      const file = candidates[index]!;
      const parsed = parsedByFile.get(file.id);
      if (!parsed) {
        failedFiles += 1;
        await this.repository.updateImportFile({
          fileId: file.id,
          status: "failed",
          errorSummary: "确认导入时未找到预检通过的表格内容。",
          updatedAt: this.clock.now().toISOString(),
        });
        continue;
      }
      try {
        // Validate the entire file before writing. Keep only identities here;
        // the repository decodes one row at a time without doing I/O in its transaction.
        const readRow = this.validatedRowReader(templates);
        const rows: DdtImportedRow[] = parsed.rows.map((row) => {
          const validated = readRow(row);
          return {
            id: this.ids.next(),
            caseId: String(ddtCaseCell(validated, "CaseID")),
            srNum: String(ddtCaseCell(validated, "srNum")),
            readData: () => readRow(row),
          };
        });
        await this.repository.updateImportFile({
          fileId: file.id,
          status: "importing",
          updatedAt: this.clock.now().toISOString(),
        });
        const result = await this.importFile(
          job,
          {
            jobId: job.id,
            fileId: file.id,
            scope: job,
            sourceName: file.fileName,
            rows,
            conflictStrategy: job.conflictStrategy,
            ...(job.overwriteReason ? { overwriteReason: job.overwriteReason } : {}),
            ...(job.requestedBy ? { actorId: job.requestedBy } : {}),
            importedAt: this.clock.now().toISOString(),
            historyIds: rows.map(() => this.ids.next()),
          },
          signal,
        );
        insertedCount += result.insertedCount;
        updatedCount += result.updatedCount;
        unchangedCount += result.unchangedCount;
        skippedCount += result.skippedCount;
        succeededFiles += 1;
        await this.repository.updateImportFile({
          fileId: file.id,
          status: "succeeded",
          result,
          updatedAt: this.clock.now().toISOString(),
        });
      } catch (error) {
        if (signal.aborted || error instanceof DdtImportCancellationError) throw error;
        failedFiles += 1;
        await this.repository.updateImportFile({
          fileId: file.id,
          status: "failed",
          errorSummary: errorMessage(error),
          updatedAt: this.clock.now().toISOString(),
        });
        if (
          job.conflictStrategy === "error" &&
          error instanceof DomainError &&
          error.code === "DDT_IMPORT_CONFLICT"
        ) {
          throw error;
        }
      }
      await this.repository.updateImportJob({
        jobId: job.id,
        status: "running",
        progressPercent: Math.max(1, Math.round(((index + 1) / candidates.length) * 95)),
        insertedCount,
        updatedCount,
        unchangedCount,
        skippedCount,
        failedFiles,
        updatedAt: this.clock.now().toISOString(),
      });
    }
    if (!job.debugOwnerId) await this.readModelInvalidation?.invalidate(job.projectId);
    const finishedAt = this.clock.now().toISOString();
    await this.repository.updateImportJob({
      jobId: job.id,
      status:
        failedFiles === 0 ? "succeeded" : succeededFiles > 0 ? "partially_succeeded" : "failed",
      progressPercent: 100,
      insertedCount,
      updatedCount,
      unchangedCount,
      skippedCount,
      failedFiles,
      ...(succeededFiles === 0 && failedFiles > 0
        ? { errorCode: "DDT_IMPORT_ALL_FILES_FAILED", errorSummary: "所有表格均导入失败。" }
        : {}),
      updatedAt: finishedAt,
      finishedAt,
    });
  }

  private async findCaseData(scope: DdtScope & { debugOwnerId?: string }, caseIds: string[]) {
    const unfiltered = { ...scope, caseKind: undefined };
    const existing = scope.debugOwnerId
      ? await this.requireDebugRepository().findCaseData(
          { ...unfiltered, ownerUserId: scope.debugOwnerId },
          caseIds,
        )
      : await this.repository.findCaseData(unfiltered, caseIds);
    const conflict =
      scope.caseKind &&
      caseIds.find((caseId) => {
        const data = existing.get(caseId.toLocaleLowerCase("en-US"));
        return data && ddtKindOf(data) !== scope.caseKind;
      });
    if (conflict) {
      throw new DomainError("DDT_CASE_KIND_CONFLICT", `CaseID“${conflict}”已用于另一种 DDT 用例。`);
    }
    return existing;
  }

  private requireDebugRepository(): DdtDebugRepository {
    if (!this.debugRepository) throw new Error("Personal DDT repository is not configured.");
    return this.debugRepository;
  }

  private async importFile(
    job: DdtImportJob,
    input: Parameters<DdtRepository["importFile"]>[0],
    signal: AbortSignal,
  ): Promise<DdtImportFileResult> {
    if (!job.debugOwnerId) return this.repository.importFile(input);
    const repository = this.requireDebugRepository();
    const result: DdtImportFileResult = {
      insertedCount: 0,
      updatedCount: 0,
      unchangedCount: 0,
      skippedCount: 0,
      caseIds: [],
    };
    for (const [index, row] of input.rows.entries()) {
      if (index % 64 === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        await this.throwIfCancelled(job.id, signal);
      }
      const outcome = await repository.write({
        scope: { ...job, ownerUserId: job.debugOwnerId },
        id: row.id,
        caseId: row.caseId,
        data: readDdtImportedRow(row),
        sourceName: input.sourceName,
        now: input.importedAt,
        strategy: input.conflictStrategy,
        importRowKey: `${job.id}:${input.fileId}:${row.caseId.toLocaleLowerCase("en-US")}`,
      });
      result[`${outcome}Count`] += 1;
      result.caseIds.push({ caseId: row.caseId, outcome });
    }
    return result;
  }

  private validatedRowReader(
    templates: ReadonlyMap<string, DdtCaseTemplate>,
  ): (row: DdtCaseData) => DdtCaseData {
    return (row) => {
      const normalized = normalizeImportedDdtCaseData(row);
      const template = templates.get(
        String(ddtCaseCell(normalized, "srNum")).toLocaleLowerCase("en-US"),
      );
      const validation = validateDdtCaseAgainstTemplate(normalized, template);
      if (validation.errors.length)
        throw new DomainError(
          "DDT_TEMPLATE_VALIDATION_FAILED",
          `${String(ddtCaseCell(normalized, "CaseID"))}：${validation.errors.map((issue) => issue.message).join("；")}`,
        );
      return omitEmptyDdtFields(validation.data);
    };
  }

  private async previewParsedFile(
    scope: DdtScope & { debugOwnerId?: string },
    uploadId: string,
    parsed: ParsedDdtFile,
    seenCaseIds: Set<string>,
    templates: ReadonlyMap<string, DdtCaseTemplate>,
  ): Promise<DdtImportPreviewFile> {
    const id = this.ids.next();
    try {
      const readRow = this.validatedRowReader(templates);
      let updatedCount = 0;
      let unchangedCount = 0;
      let existingCount = 0;
      const fileCaseIds = new Set<string>();
      // Compare bounded windows without expanding merged headers into blank parameters.
      const pageSize = 64;
      for (let offset = 0; offset < parsed.rows.length; offset += pageSize) {
        const rows = parsed.rows.slice(offset, offset + pageSize).map(readRow);
        const caseIds = rows.map((row) => String(ddtCaseCell(row, "CaseID")));
        for (const caseId of caseIds) {
          const normalizedId = caseId.toLocaleLowerCase("en-US");
          if (seenCaseIds.has(normalizedId) || fileCaseIds.has(normalizedId))
            throw new DomainError(
              "DDT_IMPORT_DUPLICATE_CASE_ID",
              `CaseID“${caseId}”在多个表格中重复。`,
            );
          fileCaseIds.add(normalizedId);
        }
        const existing = await this.findCaseData(scope, caseIds);
        existingCount += existing.size;
        for (const row of rows) {
          const current = existing.get(
            String(ddtCaseCell(row, "CaseID")).toLocaleLowerCase("en-US"),
          );
          if (!current) continue;
          if (JSON.stringify(current) === JSON.stringify(row)) unchangedCount += 1;
          else updatedCount += 1;
        }
      }
      fileCaseIds.forEach((caseId) => seenCaseIds.add(caseId));
      return {
        id,
        uploadId,
        fileName: parsed.fileName,
        ...(parsed.archiveEntryName ? { archiveEntryName: parsed.archiveEntryName } : {}),
        rowCount: parsed.rows.length,
        insertedCount: parsed.rows.length - existingCount,
        updatedCount,
        unchangedCount,
      };
    } catch (error) {
      return {
        id,
        uploadId,
        fileName: parsed.fileName,
        ...(parsed.archiveEntryName ? { archiveEntryName: parsed.archiveEntryName } : {}),
        rowCount: 0,
        insertedCount: 0,
        updatedCount: 0,
        unchangedCount: 0,
        errorSummary: errorMessage(error),
      };
    }
  }

  private failedParsedFile(uploadId: string, parsed: ParsedDdtFile): DdtImportPreviewFile {
    return {
      id: this.ids.next(),
      uploadId,
      fileName: parsed.fileName,
      ...(parsed.archiveEntryName ? { archiveEntryName: parsed.archiveEntryName } : {}),
      rowCount: 0,
      insertedCount: 0,
      updatedCount: 0,
      unchangedCount: 0,
      errorSummary: parsed.errorSummary ?? "表格解析失败。",
    };
  }

  private async parseJobUploads(job: DdtImportJob): Promise<Map<string, ParsedDdtFile>> {
    const parsedByFile = new Map<string, ParsedDdtFile>();
    const spreadsheetLimits = {
      maximumZipSpreadsheets: this.importLimits().maximumZipSpreadsheets,
    };
    for (const upload of job.uploads) {
      const content = await this.objectStore.read(upload.objectKey);
      const parsed = await this.spreadsheets.parseUpload(
        storedUploadInput(upload, content, job.caseKind),
        spreadsheetLimits,
      );
      const validParsedFiles = parsed.filter((file) => !file.errorSummary);
      const expected = job.files.filter((file) => file.uploadId === upload.id);
      for (const file of expected) {
        const match = validParsedFiles.find(
          (candidate) =>
            candidate.fileName === file.fileName &&
            candidate.archiveEntryName === file.archiveEntryName,
        );
        if (match) parsedByFile.set(file.id, match);
      }
    }
    return parsedByFile;
  }

  private async throwIfCancelled(jobId: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason ?? new Error("DDT import worker was interrupted.");
    const job = await this.repository.getImportJob(jobId);
    if (job?.status === "cancel_requested" || job?.status === "cancelled") {
      throw new DdtImportCancellationError();
    }
  }

  private async storeUpload(
    projectId: string,
    jobId: string,
    upload: DdtUpload,
  ): Promise<DdtUploadReference> {
    const id = this.ids.next();
    const sha256 = createHash("sha256").update(upload.content).digest("hex");
    const extension = safeExtension(upload.fileName);
    const objectKey = `projects/${projectId}/ddt-imports/${jobId}/${id}-${sha256.slice(0, 16)}${extension}`;
    await this.objectStore.putObject({
      objectKey,
      sha256,
      sizeBytes: upload.content.byteLength,
      mediaType: upload.mediaType || "application/octet-stream",
      content: oneChunk(upload.content),
    });
    return {
      id,
      fileName: upload.fileName,
      objectKey,
      sha256,
      sizeBytes: upload.content.byteLength,
      mediaType: upload.mediaType || "application/octet-stream",
      ...(upload.columnResolutions ? { columnResolutions: upload.columnResolutions } : {}),
    };
  }

  private jobEnvelope(
    jobId: string,
    createdAt: string,
    kind: "ddt-import" | "ddt-debug-import",
  ): JobEnvelope {
    const messageId = this.ids.next();
    return {
      schemaVersion: 1,
      messageId,
      runId: jobId,
      attempt: 1,
      createdAt,
      priority: 0,
      deduplicationKey: `ddt-import:${jobId}:${messageId}`,
      kind,
      payload: { jobId },
    };
  }
}

function storedUploadInput(
  upload: DdtUploadReference,
  content: Uint8Array,
  caseKind: DdtCaseKind | undefined,
): DdtUpload {
  return {
    fileName: upload.fileName,
    mediaType: upload.mediaType,
    content,
    ...(caseKind ? { caseKind } : {}),
    // The worker reparses stored workbooks. Preserve the identity shown in the original preview.
    ...(caseKind === "journey"
      ? { journeyCaseIdSource: upload.journeyCaseIdSource ?? "filename" }
      : {}),
    ...(upload.columnResolutions ? { columnResolutions: upload.columnResolutions } : {}),
  };
}

function decodeImportFileCursor(encoded: string, jobId: string) {
  try {
    const cursor = ddtImportFileCursorSchema.parse(
      JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")),
    );
    if (cursor.jobId === jobId) return { createdAt: cursor.createdAt, id: cursor.id };
  } catch (cause) {
    throw new DomainError("VALIDATION_ERROR", "文件清单分页参数无效，请重新展开清单。", { cause });
  }
  throw new DomainError("VALIDATION_ERROR", "文件清单分页参数与导入任务不匹配，请重新展开清单。");
}

async function* oneChunk(content: Uint8Array): AsyncGenerator<Uint8Array> {
  yield content;
}

function safeExtension(fileName: string): string {
  const match = /\.[A-Za-z0-9]{1,8}$/.exec(fileName);
  return match ? match[0].toLocaleLowerCase("en-US") : ".bin";
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : "DDT 导入失败。").slice(0, 1_000);
}

function duplicateColumnError(
  error: unknown,
): { fileName: string; conflicts: DdtImportColumnConflict[] } | undefined {
  if (
    !(error instanceof Error) ||
    !("code" in error) ||
    error.code !== "DDT_DUPLICATE_COLUMNS" ||
    !("fileName" in error) ||
    typeof error.fileName !== "string" ||
    !("conflicts" in error)
  ) {
    return undefined;
  }
  const parsed = ddtImportColumnConflictSchema.array().safeParse(error.conflicts);
  return parsed.success ? { fileName: error.fileName, conflicts: parsed.data } : undefined;
}

function validateColumnResolutionTargets(
  job: DdtImportJob,
  resolutions: readonly DdtImportColumnResolution[],
): void {
  const allowed = new Set<string>();
  const required = new Set<string>();
  for (const [uploadIndex, upload] of job.uploads.entries()) {
    for (const resolution of upload.columnResolutions ?? []) {
      allowed.add(columnTargetKey(uploadIndex, resolution));
    }
    for (const conflict of upload.columnConflicts ?? []) {
      for (const column of conflict.columns) {
        const target = {
          ...(conflict.archiveEntryName ? { archiveEntryName: conflict.archiveEntryName } : {}),
          sheetName: conflict.sheetName,
          columnIndex: column.columnIndex,
        };
        const key = columnTargetKey(uploadIndex, target);
        allowed.add(key);
        required.add(key);
      }
    }
  }

  const submitted = new Set<string>();
  for (const resolution of resolutions) {
    const key = columnTargetKey(resolution.uploadIndex, resolution);
    if (!allowed.has(key)) {
      throw new DomainError(
        "DDT_COLUMN_RESOLUTION_INVALID",
        "列名处理结果与当前导入任务中的冲突列不匹配，请刷新后重试。",
      );
    }
    if (submitted.has(key)) {
      throw new DomainError(
        "DDT_COLUMN_RESOLUTION_INVALID",
        "同一列存在多个处理结果，请仅保留一个新列名。",
      );
    }
    submitted.add(key);
  }
  if ([...required].some((key) => !submitted.has(key))) {
    throw new DomainError("DDT_COLUMN_RESOLUTION_REQUIRED", "请处理当前所有重复列。");
  }
  validateRetainedConflictColumns(job, resolutions);
  validateRequiredIdentityColumnNames(job, resolutions);
}

function validateRetainedConflictColumns(
  job: DdtImportJob,
  resolutions: readonly DdtImportColumnResolution[],
): void {
  const resolutionsByColumn = new Map(
    resolutions.map((resolution) => [
      columnTargetKey(resolution.uploadIndex, resolution),
      resolution,
    ]),
  );
  for (const [uploadIndex, upload] of job.uploads.entries()) {
    for (const conflict of upload.columnConflicts ?? []) {
      const retainedColumn = conflict.columns.some((column) => {
        const key = columnTargetKey(uploadIndex, {
          ...(conflict.archiveEntryName ? { archiveEntryName: conflict.archiveEntryName } : {}),
          sheetName: conflict.sheetName,
          columnIndex: column.columnIndex,
        });
        return resolutionsByColumn.get(key)?.deleteColumn !== true;
      });
      if (!retainedColumn) {
        throw new DomainError(
          "DDT_COLUMN_DELETE_INVALID",
          `${conflict.sheetName} Sheet 的重复列“${conflict.columns[0]?.currentName ?? conflict.normalizedName}”至少需要保留一列。`,
        );
      }
    }
  }
}

function validateRequiredIdentityColumnNames(
  job: DdtImportJob,
  resolutions: readonly DdtImportColumnResolution[],
): void {
  const resolutionsByColumn = new Map(
    resolutions.map((resolution) => [
      columnTargetKey(resolution.uploadIndex, resolution),
      resolution,
    ]),
  );
  for (const [uploadIndex, upload] of job.uploads.entries()) {
    for (const conflict of upload.columnConflicts ?? []) {
      const requiredName =
        conflict.normalizedName === "caseid"
          ? "CaseID"
          : conflict.normalizedName === "srnum"
            ? "srNum"
            : undefined;
      if (!requiredName || upload.journeyCaseIdSource === DDT_DEFAULT_JOURNEY_CASE_ID_SOURCE)
        continue;
      const preservesRequiredName = conflict.columns.some((column) => {
        const key = columnTargetKey(uploadIndex, {
          ...(conflict.archiveEntryName ? { archiveEntryName: conflict.archiveEntryName } : {}),
          sheetName: conflict.sheetName,
          columnIndex: column.columnIndex,
        });
        const resolution = resolutionsByColumn.get(key);
        if (!resolution || resolution.deleteColumn) return false;
        if (requiredName === "CaseID" && upload.journeyCaseIdSource === "column") {
          return resolution.resolvedName.toLocaleLowerCase("en-US") === "caseid";
        }
        return resolution.resolvedName === requiredName;
      });
      if (!preservesRequiredName) {
        throw new DomainError(
          "DDT_REQUIRED_COLUMN_RENAME_INVALID",
          `${conflict.sheetName} Sheet 必须保留一列名为 ${requiredName}。`,
        );
      }
    }
  }
}

function groupColumnResolutions(
  resolutions: readonly DdtImportColumnResolution[],
): Map<number, DdtColumnResolution[]> {
  const grouped = new Map<number, DdtColumnResolution[]>();
  for (const resolution of resolutions) {
    const { uploadIndex, ...columnResolution } = resolution;
    grouped.set(uploadIndex, [...(grouped.get(uploadIndex) ?? []), columnResolution]);
  }
  return grouped;
}

function columnTargetKey(
  uploadIndex: number,
  target: Pick<DdtColumnResolution, "archiveEntryName" | "sheetName" | "columnIndex">,
): string {
  return [uploadIndex, target.archiveEntryName ?? "", target.sheetName, target.columnIndex].join(
    "\u0000",
  );
}

class DdtImportCancellationError extends Error {}

function sum<Item>(items: readonly Item[], value: (item: Item) => number): number {
  return items.reduce((total, item) => total + value(item), 0);
}
