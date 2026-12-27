import type {
  DdtColumnResolution,
  DdtImportColumnConflict,
  DdtImportJobStatus,
  DdtJourneyCaseIdSource,
  DdtImportFileSummary,
  DdtSearchFilter,
  DdtExecutionStatistics,
} from "@autoforge/contracts";
import type {
  DdtCase,
  DdtCaseData,
  DdtCaseHistory,
  DdtCaseSummary,
  DdtCaseTemplate,
  DdtScope,
  DdtTemplateFieldRule,
} from "@autoforge/domain";

export type DdtCaseListQuery = DdtScope & {
  categoryIds?: string[];
  caseIds?: string[];
  query?: string;
  /** CaseID fragment matching by default; prefix matching must be requested explicitly. */
  queryMatch?: "prefix" | "contains";
  srNum?: string;
  sourceName?: string;
  cursor?: string;
  limit: number;
  filters: DdtSearchFilter[];
};

export type DdtCaseListPage = {
  items: DdtCaseSummary[];
  nextCursor?: string;
};

export type DdtValueSearchCandidate = {
  id: string;
  caseId: string;
  srNum: string;
  revision: number;
  cursor: string;
  data: DdtCaseData;
};

export type DdtGroupSummary = { srNum: string; count: number };

export type DdtDashboard = {
  caseCount: number;
  groupCount: number;
  sourceCount: number;
  journeyCount: number;
  importedToday: number;
  updatedToday: number;
  groups: DdtGroupSummary[];
  timeline: Array<{ date: string; count: number }>;
  execution: DdtExecutionStatistics;
};

export type DdtDeletedCase = DdtScope & {
  id: string;
  ddtCaseId: string;
  caseId: string;
  srNum: string;
  sourceName: string;
  deletedAt: string;
  deletedBy?: string;
};

export type DdtUploadReference = {
  id: string;
  fileName: string;
  objectKey: string;
  sha256: string;
  sizeBytes: number;
  mediaType: string;
  journeyCaseIdSource?: DdtJourneyCaseIdSource;
  columnResolutions?: DdtColumnResolution[];
  columnConflicts?: DdtImportColumnConflict[];
};

export type DdtImportFile = {
  id: string;
  jobId: string;
  uploadId: string;
  fileName: string;
  archiveEntryName?: string;
  status: DdtImportFileSummary["status"];
  rowCount: number;
  insertedCount: number;
  updatedCount: number;
  unchangedCount: number;
  skippedCount: number;
  errorSummary?: string;
  createdAt: string;
  updatedAt: string;
};

export type DdtImportJob = DdtScope & {
  debugOwnerId?: string;
  id: string;
  status: DdtImportJobStatus;
  conflictStrategy?: "overwrite" | "skip" | "error";
  overwriteReason?: string;
  uploads: DdtUploadReference[];
  files: DdtImportFile[];
  progressPercent: number;
  totalFiles: number;
  validFiles: number;
  totalRows: number;
  insertedCount: number;
  updatedCount: number;
  unchangedCount: number;
  skippedCount: number;
  failedFiles: number;
  errorCode?: string;
  errorSummary?: string;
  requestedBy?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
};

export type DdtImportPreviewFile = {
  id: string;
  uploadId: string;
  fileName: string;
  archiveEntryName?: string;
  rowCount: number;
  insertedCount: number;
  updatedCount: number;
  unchangedCount: number;
  errorSummary?: string;
};

export type DdtImportCaseOutcome = "inserted" | "updated" | "unchanged" | "skipped";

export type DdtImportedRow = {
  id: string;
  caseId: string;
  srNum: string;
} & ({ data: DdtCaseData } | { readData(): DdtCaseData });

/** A pure, repeatable row decoder lets repositories materialize one case per write. */
export function readDdtImportedRow(row: DdtImportedRow): DdtCaseData {
  return "data" in row ? row.data : row.readData();
}

export type DdtImportFileResult = {
  insertedCount: number;
  updatedCount: number;
  unchangedCount: number;
  skippedCount: number;
  caseIds: Array<{ caseId: string; outcome: DdtImportCaseOutcome }>;
};

export type DdtCaseUpdateRecord = {
  scope: DdtScope;
  caseId: string;
  expectedRevision: number;
  nextData: DdtCaseData;
  history: Omit<DdtCaseHistory, "ddtCaseId" | "caseId"> & {
    id: string;
    changeType: DdtCaseHistory["changeType"];
  };
  actorId?: string;
  updatedAt: string;
};

export type DdtTemplateWriteRecord = DdtScope & {
  id: string;
  expectedRevision?: number;
  srNum: string;
  name: string;
  description: string;
  rules: DdtTemplateFieldRule[];
  actorId?: string;
  now: string;
};

export type DdtExportSelection = DdtScope & {
  caseIds?: string[];
  srNum?: string;
  categoryIds?: string[];
};

export type DdtRepositoryReadModels = {
  case: DdtCase;
  template: DdtCaseTemplate;
};
