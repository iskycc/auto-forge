import {
  DDT_IMPORT_ARCHIVE_ENTRY_LIMIT,
  DDT_IMPORT_FILE_BYTES,
  DDT_IMPORT_TOTAL_BYTES,
  DDT_IMPORT_ZIP_SPREADSHEET_LIMIT,
} from "@autoforge/contracts";
import type { DdtCaseKind } from "@autoforge/domain";
import type {
  DdtColumnResolution,
  DdtImportColumnConflict,
  DdtImportRowShape,
  DdtJourneyCaseIdSource,
} from "@autoforge/contracts";

import { iterateSpreadsheetsFromZip, isZipFile } from "./archive";
import { parseXlsxSpreadsheet } from "./xlsx-spreadsheet";
import {
  assertResolvableColumnConflictLimit,
  DdtDuplicateColumnsError,
  parseSpreadsheet,
  type DdtSpreadsheetParseOptions,
} from "./spreadsheet";

export * from "./archive";
export * from "./spreadsheet";

export type DdtImportUpload = {
  fileName: string;
  mediaType: string;
  content: Uint8Array;
  columnResolutions?: DdtColumnResolution[];
  caseKind?: DdtCaseKind | undefined;
  journeyCaseIdSource?: DdtJourneyCaseIdSource | undefined;
};

export type DdtImportParseLimits = {
  maximumZipSpreadsheets: number;
};

export type ParsedDdtUploadFile = {
  fileName: string;
  archiveEntryName?: string;
  rows: ReturnType<typeof parseSpreadsheet>["rows"];
  errorSummary?: string;
  columnConflicts?: DdtImportColumnConflict[];
  rowShape?: DdtImportRowShape;
};

const DEFAULT_PARSE_LIMITS: DdtImportParseLimits = {
  maximumZipSpreadsheets: DDT_IMPORT_ZIP_SPREADSHEET_LIMIT,
};

export async function parseDdtUpload(
  upload: DdtImportUpload,
  limits: DdtImportParseLimits = DEFAULT_PARSE_LIMITS,
  options: { compactRows?: boolean } = {},
) {
  const parseOptions = {
    ...options,
    caseKind: upload.caseKind,
    journeyCaseIdSource: upload.journeyCaseIdSource,
  };
  if (!isZipFile(upload.fileName)) {
    return [
      await parseSpreadsheetOutcome(
        Buffer.from(upload.content),
        upload.fileName,
        (upload.columnResolutions ?? []).filter((resolution) => !resolution.archiveEntryName),
        undefined,
        parseOptions,
      ),
    ];
  }
  const extracted = iterateSpreadsheetsFromZip(Buffer.from(upload.content), {
    archiveName: upload.fileName,
    maxFiles: limits.maximumZipSpreadsheets,
    maxFileBytes: DDT_IMPORT_FILE_BYTES,
    maxTotalBytes: DDT_IMPORT_TOTAL_BYTES,
    maxEntries: DDT_IMPORT_ARCHIVE_ENTRY_LIMIT,
  });
  const parsedFiles: ParsedDdtUploadFile[] = [];
  for await (const file of extracted) {
    parsedFiles.push(
      await parseSpreadsheetOutcome(
        file.buffer,
        file.fileName,
        (upload.columnResolutions ?? []).filter(
          (resolution) => resolution.archiveEntryName === file.archiveEntryName,
        ),
        file.archiveEntryName,
        parseOptions,
      ),
    );
  }
  const conflicts = parsedFiles.flatMap((file) => file.columnConflicts ?? []);
  if (conflicts.length) {
    assertResolvableColumnConflictLimit(conflicts, "ZIP ");
  }
  return parsedFiles;
}

async function parseSpreadsheetOutcome(
  content: Buffer,
  fileName: string,
  columnResolutions: readonly DdtColumnResolution[],
  archiveEntryName?: string,
  options: DdtSpreadsheetParseOptions = {},
): Promise<ParsedDdtUploadFile> {
  try {
    const parseOptions = archiveEntryName ? { ...options, archiveEntryName } : options;
    const parsed = fileName.toLocaleLowerCase("en-US").endsWith(".xlsx")
      ? await parseXlsxSpreadsheet(content, fileName, columnResolutions, parseOptions)
      : parseSpreadsheet(content, fileName, columnResolutions, parseOptions);
    return {
      fileName: parsed.fileName,
      ...(archiveEntryName ? { archiveEntryName } : {}),
      rows: parsed.rows,
      ...(parsed.rowShape ? { rowShape: parsed.rowShape } : {}),
    };
  } catch (error) {
    const columnConflicts =
      error instanceof DdtDuplicateColumnsError
        ? error.conflicts.map((conflict) => ({
            ...conflict,
            ...(archiveEntryName ? { archiveEntryName } : {}),
          }))
        : undefined;
    return {
      fileName,
      ...(archiveEntryName ? { archiveEntryName } : {}),
      rows: [],
      errorSummary: columnConflicts
        ? "发现重复列名，请人工选择保留、改名或删除冲突列。"
        : spreadsheetErrorMessage(error),
      ...(columnConflicts ? { columnConflicts } : {}),
    };
  }
}

function spreadsheetErrorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : "DDT 表格解析失败。").slice(0, 1_000);
}

export * from "./sr-tags";
export * from "./associations";
export * from "./case-suite-markers";
