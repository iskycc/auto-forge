import { createHash } from "node:crypto";
import * as XLSX from "xlsx";
import {
  DDT_DEFAULT_JOURNEY_CASE_ID_SOURCE,
  DDT_IMPORT_COLUMN_RESOLUTION_LIMIT,
  ddtImportRowShapeSchema,
  type DdtColumnResolution,
  type DdtImportColumnConflict,
  type DdtImportRowShape,
  type DdtJourneyCaseIdSource,
} from "@autoforge/contracts";
import {
  createDdtJourney as createJourneyCase,
  ddtCaseCell as getCaseCell,
  ddtJourneyFieldLocation,
  ddtJourneySteps as getJourneySteps,
  ddtStepNames,
  isEmptyDdtCell,
  isDdtJourneyWorkbookIdentityColumn,
  isDdtJourney as isJourneyCase,
  normalizeDdtStepName as normalizeStepName,
  type DdtCaseKind,
  type DdtCaseData as CaseData,
  type DdtCaseStep as CaseStepData,
  type DdtCellValue as CellValue,
} from "@autoforge/domain";

const SUPPORTED_EXTENSIONS = new Set(["xlsx", "xls", "xlsb", "csv", "ods"]);
export const EXPORTED_STEP_PRESENT_COLUMN = "__DDT_INSIGHT_STEP_PRESENT__";
const COLUMN_SAMPLE_LIMIT = 8;
const COLUMN_SAMPLE_VALUE_LENGTH = 256;
const NUMBERED_JOURNEY_EXPORT_DIRECTORY = "编号用例";
const utf8CsvDecoder = new TextDecoder("utf-8", { fatal: true });
const utf16LeCsvDecoder = new TextDecoder("utf-16le", { fatal: true });
const utf16BeCsvDecoder = new TextDecoder("utf-16be", { fatal: true });
const gb18030CsvDecoder = new TextDecoder("gb18030", { fatal: true });
const windows1252CsvDecoder = new TextDecoder("windows-1252");

export interface ParsedSpreadsheet {
  fileName: string;
  sizeBytes: number;
  columns: string[];
  rows: CaseData[];
  startedAt: number;
  rowShape?: DdtImportRowShape;
}

export type DdtSpreadsheetParseOptions = {
  caseKind?: DdtCaseKind | undefined;
  compactRows?: boolean;
  journeyCaseIdSource?: DdtJourneyCaseIdSource | undefined;
  archiveEntryName?: string;
};

export class DdtDuplicateColumnsError extends Error {
  readonly code = "DDT_DUPLICATE_COLUMNS";

  constructor(
    readonly fileName: string,
    readonly conflicts: DdtImportColumnConflict[],
  ) {
    const locations = conflicts.map(
      (conflict) =>
        `${conflict.sheetName} Sheet 的“${conflict.columns[0]?.currentName ?? conflict.normalizedName}”`,
    );
    super(`存在重复列名：${locations.join("、")}，请人工确认列名后重试`);
    this.name = "DdtDuplicateColumnsError";
  }
}

function extensionOf(fileName: string) {
  const extension = fileName.split(".").pop()?.toLocaleLowerCase("en-US");
  return extension ?? "";
}

export function isSupportedSpreadsheetFile(fileName: string) {
  return SUPPORTED_EXTENSIONS.has(extensionOf(fileName));
}

function decodeCsvBuffer(buffer: Buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) {
    return utf16LeCsvDecoder.decode(buffer);
  }
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    return utf16BeCsvDecoder.decode(buffer);
  }
  const sampleLength = Math.min(buffer.byteLength, 1024) & ~1;
  if (sampleLength >= 8) {
    let evenNulls = 0;
    let oddNulls = 0;
    for (let index = 0; index < sampleLength; index += 2) {
      if (buffer[index] === 0) evenNulls += 1;
      if (buffer[index + 1] === 0) oddNulls += 1;
    }
    const pairs = sampleLength / 2;
    if (oddNulls >= 4 && oddNulls / pairs >= 0.2 && oddNulls >= Math.max(1, evenNulls) * 4) {
      return utf16LeCsvDecoder.decode(buffer);
    }
    if (evenNulls >= 4 && evenNulls / pairs >= 0.2 && evenNulls >= Math.max(1, oddNulls) * 4) {
      return utf16BeCsvDecoder.decode(buffer);
    }
  }
  try {
    return utf8CsvDecoder.decode(buffer);
  } catch {
    // Excel on Chinese Windows commonly writes CSV as GBK/CP936 without a
    // BOM. Prefer it when decoding produces CJK text, then retain a Western
    // single-byte fallback for legacy CSV files from other locales.
  }
  try {
    const decoded = gb18030CsvDecoder.decode(buffer);
    const cjkCharacters =
      decoded.match(/\p{Script=Han}|[\u3000-\u30ff\uff00-\uffef]/gu)?.length ?? 0;
    if (cjkCharacters >= 2) {
      return decoded;
    }
  } catch {
    // Fall through to the always-defined Windows-1252 decoder.
  }
  return windows1252CsvDecoder.decode(buffer);
}

function normalizeCell(value: unknown): CellValue {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

interface ParsedSheet {
  name: string;
  columns: string[];
  rows: CaseStepData[];
  workbookColumns?: CaseStepData[];
}

function normalizedColumnName(column: string): string {
  return column.trim().toLocaleLowerCase("en-US");
}

function columnIndexesByName(columns: readonly (string | undefined)[]): Map<string, number[]> {
  const indexesByName = new Map<string, number[]>();
  columns.forEach((column, columnIndex) => {
    if (column === undefined) return;
    const normalized = normalizedColumnName(column);
    const indexes = indexesByName.get(normalized);
    if (indexes) indexes.push(columnIndex);
    else indexesByName.set(normalized, [columnIndex]);
  });
  return indexesByName;
}

function columnsHaveEqualValues(
  matrix: readonly unknown[][],
  leftIndex: number,
  rightIndex: number,
): boolean {
  for (let rowIndex = 1; rowIndex < matrix.length; rowIndex += 1) {
    if (
      normalizeCell(matrix[rowIndex]?.[leftIndex]) !== normalizeCell(matrix[rowIndex]?.[rightIndex])
    ) {
      return false;
    }
  }
  return true;
}

function automaticallyRetainedColumns(
  sourceColumns: readonly (string | undefined)[],
  matrix: readonly unknown[][],
): Array<string | undefined> {
  const columns = [...sourceColumns];
  for (const [normalizedName, indexes] of columnIndexesByName(sourceColumns)) {
    if (indexes.length < 2) continue;
    const retainedIndexes: number[] = [];
    const indexesByDigest = new Map<string, number[]>();
    for (const columnIndex of indexes) {
      let hasContent = false;
      const hash = createHash("sha256");
      for (let rowIndex = 1; rowIndex < matrix.length; rowIndex += 1) {
        const value = normalizeCell(matrix[rowIndex]?.[columnIndex]);
        if (String(value).trim()) hasContent = true;
        // JSON preserves cell boundaries, types and significant whitespace.
        hash.update(JSON.stringify(value)).update("\n");
      }
      if (!hasContent) {
        columns[columnIndex] = undefined;
        continue;
      }
      const digest = hash.digest("hex");
      const matchingIndexes = indexesByDigest.get(digest) ?? [];
      // Verify equal digests against every row before discarding any data.
      if (matchingIndexes.some((index) => columnsHaveEqualValues(matrix, index, columnIndex))) {
        columns[columnIndex] = undefined;
        continue;
      }
      matchingIndexes.push(columnIndex);
      indexesByDigest.set(digest, matchingIndexes);
      retainedIndexes.push(columnIndex);
    }
    if (retainedIndexes.length === 0) {
      const firstIndex = indexes[0]!;
      columns[firstIndex] = sourceColumns[firstIndex]!;
      retainedIndexes.push(firstIndex);
    }
    if (retainedIndexes.length === 1) {
      const requiredName =
        normalizedName === "caseid" ? "CaseID" : normalizedName === "srnum" ? "srNum" : undefined;
      if (requiredName) columns[retainedIndexes[0]!] = requiredName;
    }
  }
  return columns;
}

function duplicateColumnConflicts(
  sheetName: string,
  originalColumns: readonly string[],
  columns: readonly (string | undefined)[],
  matrix: readonly unknown[][],
): DdtImportColumnConflict[] {
  const indexesByName = columnIndexesByName(columns);
  const duplicateIndexes = new Set(
    [...indexesByName.values()].filter((indexes) => indexes.length > 1).flat(),
  );
  const usedNames = new Set(
    columns
      .filter(
        (column, columnIndex): column is string =>
          column !== undefined && !duplicateIndexes.has(columnIndex),
      )
      .map(normalizedColumnName),
  );

  return [...indexesByName.entries()]
    .filter(([, indexes]) => indexes.length > 1)
    .map(([normalizedName, indexes]) => {
      const suggestedNames = suggestedConflictColumnNames(
        normalizedName,
        indexes,
        columns,
        usedNames,
      );
      return {
        sheetName,
        normalizedName: normalizedName.slice(0, 256),
        columns: indexes.map((columnIndex) => ({
          columnIndex,
          originalName: originalColumns[columnIndex]!,
          currentName: columns[columnIndex]!,
          suggestedName: suggestedNames.get(columnIndex)!,
          ...columnContentSummary(matrix, columnIndex),
        })),
      };
    });
}

function suggestedConflictColumnNames(
  normalizedName: string,
  indexes: readonly number[],
  columns: readonly (string | undefined)[],
  usedNames: Set<string>,
): Map<number, string> {
  const requiredName =
    normalizedName === "caseid" ? "CaseID" : normalizedName === "srnum" ? "srNum" : undefined;
  const preferredIndex =
    (requiredName
      ? indexes.find((columnIndex) => columns[columnIndex] === requiredName)
      : undefined) ?? indexes[0]!;
  const orderedIndexes = [preferredIndex, ...indexes.filter((index) => index !== preferredIndex)];
  const suggestedNames = new Map<number, string>();
  orderedIndexes.forEach((columnIndex, suggestionIndex) => {
    const baseName = suggestionIndex === 0 && requiredName ? requiredName : columns[columnIndex]!;
    const suggestedName = availableColumnName(baseName, suggestionIndex + 1, usedNames);
    usedNames.add(normalizedColumnName(suggestedName));
    suggestedNames.set(columnIndex, suggestedName);
  });
  return suggestedNames;
}

function columnContentSummary(
  matrix: readonly unknown[][],
  columnIndex: number,
): Pick<DdtImportColumnConflict["columns"][number], "nonEmptyCount" | "sampleValues"> {
  let nonEmptyCount = 0;
  const sampleValues: Array<{ rowNumber: number; value: string }> = [];
  for (let rowIndex = 1; rowIndex < matrix.length; rowIndex += 1) {
    const value = String(matrix[rowIndex]?.[columnIndex] ?? "").trim();
    if (!value) continue;
    nonEmptyCount += 1;
    if (sampleValues.length < COLUMN_SAMPLE_LIMIT) {
      sampleValues.push({
        rowNumber: rowIndex + 1,
        value: value.replace(/\s+/gu, " ").slice(0, COLUMN_SAMPLE_VALUE_LENGTH),
      });
    }
  }
  return { nonEmptyCount, sampleValues };
}

export function assertResolvableColumnConflictLimit(
  conflicts: readonly DdtImportColumnConflict[],
  location: string,
): void {
  const conflictColumnCount = conflicts.reduce(
    (total, conflict) => total + conflict.columns.length,
    0,
  );
  if (conflictColumnCount > DDT_IMPORT_COLUMN_RESOLUTION_LIMIT) {
    throw new Error(
      `${location}中的重复列超过 ${DDT_IMPORT_COLUMN_RESOLUTION_LIMIT} 列，请先在表格中整理列名`,
    );
  }
}

function availableColumnName(baseName: string, occurrence: number, usedNames: Set<string>): string {
  let suffix = occurrence;
  let candidate = occurrence === 1 ? baseName : columnNameWithSuffix(baseName, occurrence);
  while (usedNames.has(normalizedColumnName(candidate))) {
    suffix += 1;
    candidate = columnNameWithSuffix(baseName, suffix);
  }
  return candidate;
}

function columnNameWithSuffix(baseName: string, suffix: number): string {
  const ending = `_${suffix}`;
  return `${baseName.slice(0, 256 - ending.length)}${ending}`;
}

function parseCaseSheet(
  matrix: unknown[][],
  sheetName: string,
  fileName: string,
  columnResolutions: readonly DdtColumnResolution[],
  options: DdtSpreadsheetParseOptions,
): ParsedSheet {
  if (matrix.length < 2) {
    throw new Error(`${sheetName} Sheet 中没有可导入的用例数据`);
  }

  const originalColumns = matrix[0]!.map((cell) => String(cell ?? "").trim());
  const emptyHeaderIndex = originalColumns.findIndex((column) => !column);
  if (emptyHeaderIndex >= 0) {
    throw new Error(`${sheetName} Sheet 第 ${emptyHeaderIndex + 1} 列缺少列名`);
  }
  const longHeaderIndex = originalColumns.findIndex((column) => column.length > 256);
  if (longHeaderIndex >= 0) {
    throw new Error(`${sheetName} Sheet 第 ${longHeaderIndex + 1} 列的列名超过 256 个字符`);
  }

  const resolutions = columnResolutions.filter((resolution) => resolution.sheetName === sheetName);
  const resolutionByIndex = new Map<number, { deleteColumn: boolean; resolvedName: string }>();
  for (const resolution of resolutions) {
    if (resolution.columnIndex >= originalColumns.length) {
      throw new Error(
        `${sheetName} Sheet 不存在第 ${resolution.columnIndex + 1} 列，无法应用列名冲突处理结果`,
      );
    }
    const resolvedName = resolution.resolvedName.trim();
    if (!resolvedName || resolvedName.length > 256) {
      throw new Error(`${sheetName} Sheet 第 ${resolution.columnIndex + 1} 列的新列名无效`);
    }
    if (resolutionByIndex.has(resolution.columnIndex)) {
      throw new Error(`${sheetName} Sheet 第 ${resolution.columnIndex + 1} 列存在重复处理结果`);
    }
    resolutionByIndex.set(resolution.columnIndex, {
      deleteColumn: resolution.deleteColumn === true,
      resolvedName,
    });
  }
  // Resolve from the immutable source before applying manual choices, so a deleted
  // representative cannot make an automatically discarded copy reappear on retry.
  const automaticColumns = automaticallyRetainedColumns(originalColumns, matrix);
  const resolvedColumns = automaticColumns.map((column, columnIndex) => {
    const resolution = resolutionByIndex.get(columnIndex);
    if (resolution?.deleteColumn) return undefined;
    return resolution?.resolvedName ?? column;
  });
  const removedConflictName = fullyRemovedDuplicateColumnName(originalColumns, resolvedColumns);
  if (removedConflictName) {
    throw new Error(`${sheetName} Sheet 的重复列“${removedConflictName}”至少需要保留一列`);
  }
  const columns = resolutions.length
    ? automaticallyRetainedColumns(resolvedColumns, matrix)
    : resolvedColumns;
  const conflicts = duplicateColumnConflicts(sheetName, originalColumns, columns, matrix);
  if (conflicts.length) {
    assertResolvableColumnConflictLimit(conflicts, `${sheetName} Sheet `);
    throw new DdtDuplicateColumnsError(fileName, conflicts);
  }

  const hasStepColumns = columns.some((column) => column && journeyColumn(column));
  if (options.caseKind === "standard" && hasStepColumns) {
    throw new Error("表格含有 STEP 列，请在 DDT 用户旅程用例中导入。");
  }
  if (options.caseKind === "journey" && !hasStepColumns) {
    throw new Error("用户旅程的 data Sheet 必须包含 STEP1_字段 等步骤列。");
  }

  const journey = options.caseKind === "journey";
  const caseIdSource = options.journeyCaseIdSource ?? DDT_DEFAULT_JOURNEY_CASE_ID_SOURCE;
  const useSharedCaseId = journey && caseIdSource === "column";
  const filenameCaseId =
    journey && !useSharedCaseId
      ? fileName
          .replace(/^.*[/\\]/, "")
          .replace(/\.[^.]+$/, "")
          .trim()
      : undefined;
  const caseIdIndex = columns.findIndex((column) =>
    journey ? column?.toLocaleLowerCase("en-US") === "caseid" : column === "CaseID",
  );
  const caseIdHeader = columns[caseIdIndex];
  const srNumIndex = columns.findIndex((column) => column === "srNum");
  if (filenameCaseId === undefined && caseIdIndex < 0) {
    throw new Error(`${sheetName} Sheet 缺少必需列 CaseID`);
  }
  if (!journey && srNumIndex < 0) {
    throw new Error(`${sheetName} Sheet 缺少必需列 srNum`);
  }
  if (
    caseIdIndex >= 0 &&
    (useSharedCaseId || (journey && caseIdSource === DDT_DEFAULT_JOURNEY_CASE_ID_SOURCE))
  ) {
    columns[caseIdIndex] = "CaseID";
  }

  const rows: CaseStepData[] = [];
  const workbookColumns = journey ? ([] as CaseStepData[]) : undefined;
  const seenCaseIds = new Set<string>();
  for (let index = 1; index < matrix.length; index += 1) {
    const sourceRow = matrix[index]!;
    if (sourceRow.every((value) => String(value ?? "").trim() === "")) {
      continue;
    }

    if (filenameCaseId !== undefined && rows.length) {
      throw new Error("每个用户旅程表格的 data Sheet 必须恰好有一行用例数据。");
    }

    const sharedCaseId = String(sourceRow[caseIdIndex] ?? "").trim();
    const caseId =
      filenameCaseId === undefined
        ? sharedCaseId
        : (numberedJourneyExportCaseId(options, sharedCaseId) ?? filenameCaseId);
    const srNum = String(sourceRow[srNumIndex] ?? "").trim();
    const sheetRow = index + 1;
    if (!caseId) {
      throw new Error(`${sheetName} Sheet 第 ${sheetRow} 行的 CaseID 为空`);
    }
    if (/[\r\n\u0085\u2028\u2029]/u.test(caseId)) {
      throw new Error(`${sheetName} Sheet 第 ${sheetRow} 行的 CaseID 不能包含换行符`);
    }
    if (!journey && !srNum) {
      throw new Error(`${sheetName} Sheet 第 ${sheetRow} 行的 srNum 为空`);
    }

    const normalizedCaseId = caseId.toLocaleLowerCase("en-US");
    if (seenCaseIds.has(normalizedCaseId)) {
      throw new Error(`CaseID “${caseId}”在 ${sheetName} Sheet 中重复`);
    }
    seenCaseIds.add(normalizedCaseId);

    const row: CaseStepData = Object.create(null);
    const headers: [string, CellValue][] = [];
    columns.forEach((column, columnIndex) => {
      if (column === undefined) return;
      if (options.compactRows && sourceRow[columnIndex] === undefined) return;
      const value = normalizeCell(sourceRow[columnIndex]);
      if (journey && isEmptyDdtCell(value)) return;
      row[column] = value;
      if (workbookColumns) {
        const header = columnIndex === caseIdIndex ? (caseIdHeader ?? column) : column;
        // Business values stay in the case fields. Only identity cells need their original values separately.
        headers.push([header, isDdtJourneyWorkbookIdentityColumn(header) ? value : null]);
      }
    });
    row.CaseID = caseId;
    if (srNum || !journey) row.srNum = srNum;
    rows.push(row);
    workbookColumns?.push(Object.fromEntries(headers));
    // Whole-sheet column comparisons are complete. Release each consumed
    // array before creating the next case rather than keeping two row models.
    matrix[index] = [];
  }

  if (!rows.length) {
    throw new Error(`${sheetName} Sheet 中没有可导入的有效用例`);
  }
  return {
    name: sheetName,
    columns: columns.filter((column) => column !== undefined),
    rows,
    ...(workbookColumns ? { workbookColumns } : {}),
  };
}

function journeyColumn(column: string): { step: string; field: string } | undefined {
  const location = ddtJourneyFieldLocation(column);
  if (!location && /^step\d+_/i.test(column))
    throw new Error(`用户旅程步骤列“${column}”的格式无效。`);
  return location;
}

function isPortableJourneyWorkbookName(caseId: string): boolean {
  return (
    !!caseId &&
    !/^[.]+$/u.test(caseId) &&
    !/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]/u.test(caseId) &&
    !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(caseId) &&
    Buffer.byteLength(`${caseId}.xlsx`) <= 255
  );
}

export function ddtJourneyWorkbookName(caseId: string, entryNumber: number): string {
  return isPortableJourneyWorkbookName(caseId)
    ? `${caseId}.xlsx`
    : `${NUMBERED_JOURNEY_EXPORT_DIRECTORY}/${entryNumber}.xlsx`;
}

function numberedJourneyExportCaseId(options: DdtSpreadsheetParseOptions, caseId: string) {
  if (
    options.caseKind !== "journey" ||
    (options.journeyCaseIdSource ?? DDT_DEFAULT_JOURNEY_CASE_ID_SOURCE) !==
      DDT_DEFAULT_JOURNEY_CASE_ID_SOURCE ||
    !options.archiveEntryName?.startsWith(`${NUMBERED_JOURNEY_EXPORT_DIRECTORY}/`)
  )
    return undefined;
  // Older exports used a numbered entry when the saved CaseID could not be a file name.
  const entry = options.archiveEntryName.slice(NUMBERED_JOURNEY_EXPORT_DIRECTORY.length + 1);
  return /^[1-9]\d*\.xlsx$/u.test(entry) && caseId && !isPortableJourneyWorkbookName(caseId)
    ? caseId
    : undefined;
}

function journeySrPrefix(caseId: string): string | undefined {
  const [prefix] = caseId.split(/[_-]/u, 1);
  return prefix && /^SR\S+$/iu.test(prefix) ? prefix : undefined;
}

function buildJourneys(sheet: ParsedSheet, options: DdtSpreadsheetParseOptions): CaseData[] {
  const caseIdSource = options.journeyCaseIdSource ?? DDT_DEFAULT_JOURNEY_CASE_ID_SOURCE;
  const stepColumns = new Map<string, { step: string; field: string }>();
  const fieldsByStep = new Map<string, Set<string>>();
  for (const column of sheet.columns) {
    const location = journeyColumn(column);
    if (!location) continue;
    const { step, field } = location;
    const fields = fieldsByStep.get(step) ?? new Set<string>();
    if (fields.has(field)) throw new Error(`步骤 ${step.toUpperCase()} 的字段“${field}”重复。`);
    fields.add(field);
    fieldsByStep.set(step, fields);
    stepColumns.set(column, location);
  }
  const orderedSteps = [...fieldsByStep.keys()].sort(
    (left, right) => Number(left.slice(4)) - Number(right.slice(4)),
  );
  return sheet.rows.map((row, index) => {
    const common: [string, CellValue][] = [];
    const stepEntries = new Map<string, [string, CellValue][]>(
      orderedSteps.map((step) => [step, []]),
    );
    for (const [column, value] of Object.entries(row)) {
      const location = stepColumns.get(column);
      if (location) stepEntries.get(location.step)!.push([location.field, value]);
      else common.push([column, value]);
    }
    const steps = Object.fromEntries(
      [...stepEntries].map(([step, entries]) => [step, Object.fromEntries(entries)]),
    );
    const caseId = String(row.CaseID);
    const usesFileName = caseIdSource !== "column" && !numberedJourneyExportCaseId(options, caseId);
    const stepIdentity = Object.values(steps).flatMap((fields) => [fields.srNum, fields.SRID]);
    const srNum =
      (usesFileName && caseIdSource === DDT_DEFAULT_JOURNEY_CASE_ID_SOURCE
        ? journeySrPrefix(caseId)
        : undefined) ??
      [row.srNum, row.SRID, ...stepIdentity]
        .map((value) => String(value ?? "").trim())
        .find(Boolean) ??
      caseId;
    return {
      ...Object.fromEntries(common),
      ...createJourneyCase(caseId, srNum, steps, sheet.workbookColumns?.[index]),
      ...(usesFileName ? { CaseName: caseId } : {}),
    };
  });
}

function fullyRemovedDuplicateColumnName(
  originalColumns: readonly string[],
  columns: readonly (string | undefined)[],
): string | undefined {
  const indexesByName = columnIndexesByName(originalColumns);
  const removed = [...indexesByName.values()].find(
    (indexes) =>
      indexes.length > 1 && indexes.every((columnIndex) => columns[columnIndex] === undefined),
  );
  return removed ? originalColumns[removed[0]!] : undefined;
}

export function readSpreadsheetWorkbook(
  buffer: Buffer,
  fileName: string,
  options: { maximumRows?: number; preserveCsvText?: boolean } = {},
): XLSX.WorkBook {
  const extension = extensionOf(fileName);

  if (!isSupportedSpreadsheetFile(fileName)) {
    throw new Error("不支持该文件格式。请使用 .xlsx、.xls、.xlsb、.csv 或 .ods 文件");
  }

  let workbook: XLSX.WorkBook;
  try {
    workbook =
      extension === "csv"
        ? XLSX.read(decodeCsvBuffer(buffer), {
            raw: options.preserveCsvText ?? false,
            type: "string",
            cellDates: true,
            cellHTML: false,
            dense: true,
            ...(options.maximumRows ? { sheetRows: options.maximumRows } : {}),
          })
        : XLSX.read(buffer, {
            type: "buffer",
            cellDates: true,
            cellHTML: false,
            dense: true,
            ...(options.maximumRows ? { sheetRows: options.maximumRows } : {}),
          });
  } catch {
    throw new Error("无法解析该表格，请确认文件未损坏且格式正确");
  }

  return workbook;
}

export function parseSpreadsheet(
  buffer: Buffer,
  fileName: string,
  columnResolutions: readonly DdtColumnResolution[] = [],
  options: DdtSpreadsheetParseOptions = {},
): ParsedSpreadsheet {
  const startedAt = Date.now();
  const workbook = readSpreadsheetWorkbook(buffer, fileName);
  return parseSpreadsheetSheets({
    fileName,
    sizeBytes: buffer.byteLength,
    sheetNames: workbook.SheetNames,
    columnResolutions,
    ...options,
    startedAt,
    readMatrix: (sheetName) => {
      const sheet = workbook.Sheets[sheetName];
      if (!sheet) throw new Error(`找不到 ${sheetName} Sheet`);
      const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
        header: 1,
        defval: "",
        raw: false,
        blankrows: false,
      });
      delete workbook.Sheets[sheetName];
      return matrix;
    },
  });
}

export function parseSpreadsheetSheets(
  input: {
    fileName: string;
    sizeBytes: number;
    sheetNames: string[];
    columnResolutions: readonly DdtColumnResolution[];
    startedAt: number;
    readMatrix(sheetName: string): unknown[][];
  } & DdtSpreadsheetParseOptions,
): ParsedSpreadsheet {
  const { fileName, sheetNames, columnResolutions } = input;
  const extension = extensionOf(fileName);
  const dataSheetName =
    sheetNames.find((name) => name.trim().toLocaleLowerCase("en-US") === "data") ??
    (extension === "csv" && input.caseKind !== "journey" ? sheetNames[0] : undefined);

  const stepSheetNames = sheetNames.flatMap((name) => {
    const normalized = normalizeStepName(name);
    return normalized ? [{ original: name, normalized }] : [];
  });
  if (input.caseKind && stepSheetNames.length) {
    throw new Error("请将用户旅程步骤放在 data Sheet 的 STEP1_字段 等列中，再单独导入。");
  }
  if (input.caseKind && !dataSheetName) throw new Error("未找到 data Sheet。");
  const duplicateStepName = stepSheetNames.find(
    (entry, index) =>
      stepSheetNames.findIndex((candidate) => candidate.normalized === entry.normalized) !== index,
  );
  if (duplicateStepName) {
    throw new Error(`存在多个代表 ${duplicateStepName.normalized} 的 Sheet 页`);
  }

  const orderedStepSheets = stepSheetNames.sort(
    (left, right) => Number(left.normalized.slice(4)) - Number(right.normalized.slice(4)),
  );
  if (orderedStepSheets.length) {
    for (let index = 0; index < orderedStepSheets.length; index += 1) {
      const expected = `step${index + 1}`;
      if (orderedStepSheets[index]!.normalized !== expected) {
        throw new Error(`用户旅程 Sheet 必须从 step1 开始且连续，缺少 ${expected}`);
      }
    }
  }

  if (!dataSheetName && !orderedStepSheets.length) {
    throw new Error("未找到 data Sheet，也未找到从 step1 开始的用户旅程 Sheet");
  }

  const columnConflicts: DdtImportColumnConflict[] = [];
  const parseSelectedSheet = (sheetName: string): ParsedSheet | undefined => {
    try {
      return parseCaseSheet(
        input.readMatrix(sheetName),
        sheetName,
        fileName,
        columnResolutions,
        input,
      );
    } catch (error) {
      if (!(error instanceof DdtDuplicateColumnsError)) throw error;
      columnConflicts.push(...error.conflicts);
      return undefined;
    }
  };
  const parsedDataSheet = dataSheetName ? parseSelectedSheet(dataSheetName) : undefined;
  const parsedStepCandidates = orderedStepSheets.map((entry) => ({
    normalized: entry.normalized,
    sheet: parseSelectedSheet(entry.original),
  }));
  if (columnConflicts.length) {
    assertResolvableColumnConflictLimit(columnConflicts, "当前表格");
    throw new DdtDuplicateColumnsError(fileName, columnConflicts);
  }
  if (input.caseKind === "journey") {
    const sheet = parsedDataSheet!;
    return {
      fileName,
      sizeBytes: input.sizeBytes,
      columns: sheet.columns,
      rows: buildJourneys(sheet, input),
      startedAt: input.startedAt,
    };
  }
  const parsedSteps = parsedStepCandidates.map(({ normalized, sheet }) => ({
    normalized,
    sheet: sheet!,
  }));

  const columns: string[] = [];
  const rows: CaseData[] = [];
  const seenCaseIds = new Set<string>();
  if (parsedDataSheet) {
    columns.push(...parsedDataSheet.columns);
    for (const row of parsedDataSheet.rows) {
      const caseId = String(row.CaseID);
      const normalizedCaseId = caseId.toLocaleLowerCase("en-US");
      if (seenCaseIds.has(normalizedCaseId)) {
        throw new Error(`CaseID “${caseId}”在当前表格中重复`);
      }
      seenCaseIds.add(normalizedCaseId);
      rows.push(row);
    }
  }

  if (parsedSteps.length) {
    const firstParsedStep = parsedSteps[0]!;
    const expectedRows = firstParsedStep.sheet.rows.length;
    const mismatched = parsedSteps.find(({ sheet }) => sheet.rows.length !== expectedRows);
    if (mismatched) {
      throw new Error(
        `用户旅程各 Step 的数据行数必须一致：${firstParsedStep.sheet.name} 有 ${expectedRows} 行，${mismatched.sheet.name} 有 ${mismatched.sheet.rows.length} 行`,
      );
    }

    for (const { normalized, sheet } of parsedSteps) {
      for (const column of sheet.columns) {
        if (column === EXPORTED_STEP_PRESENT_COLUMN) continue;
        columns.push(`${normalized}.${column}`);
      }
    }

    for (let rowIndex = 0; rowIndex < expectedRows; rowIndex += 1) {
      const first = firstParsedStep.sheet.rows[rowIndex]!;
      const caseId = String(first.CaseID);
      const srNum = String(first.srNum);
      for (const current of parsedSteps.slice(1)) {
        const currentRow = current.sheet.rows[rowIndex]!;
        if (String(currentRow.CaseID) !== caseId) {
          throw new Error(
            `用户旅程第 ${rowIndex + 1} 条用例的 CaseID 不一致：step1 为“${caseId}”，${current.normalized} 为“${String(currentRow.CaseID)}”`,
          );
        }
        if (String(currentRow.srNum) !== srNum) {
          throw new Error(
            `用户旅程 CaseID “${caseId}”的 srNum 不一致：step1 为“${srNum}”，${current.normalized} 为“${String(currentRow.srNum)}”`,
          );
        }
      }

      const normalizedCaseId = caseId.toLocaleLowerCase("en-US");
      if (seenCaseIds.has(normalizedCaseId)) {
        throw new Error(`CaseID “${caseId}”在当前表格中重复`);
      }
      seenCaseIds.add(normalizedCaseId);
      rows.push(
        createJourneyCase(
          caseId,
          srNum,
          Object.fromEntries(
            parsedSteps.flatMap(({ normalized, sheet }) => {
              const source = sheet.rows[rowIndex]!;
              const presentValue = String(
                source[EXPORTED_STEP_PRESENT_COLUMN] ?? "true",
              ).toLocaleLowerCase("en-US");
              if (["false", "0", "no"].includes(presentValue)) return [];
              return [
                [
                  normalized,
                  Object.fromEntries(
                    Object.entries(source).filter(
                      ([column]) => column !== EXPORTED_STEP_PRESENT_COLUMN,
                    ),
                  ),
                ],
              ];
            }),
          ),
        ),
      );
    }
  }

  return {
    fileName,
    sizeBytes: input.sizeBytes,
    columns,
    rows,
    startedAt: input.startedAt,
    ...(input.compactRows
      ? {
          rowShape: ddtImportRowShapeSchema.parse({
            schemaVersion: 1 as const,
            standard: parsedDataSheet?.columns ?? [],
            steps: Object.fromEntries(
              parsedSteps.map(({ normalized, sheet }) => [
                normalized,
                sheet.columns.filter((column) => column !== EXPORTED_STEP_PRESENT_COLUMN),
              ]),
            ),
          }),
        }
      : {}),
  };
}

type ExportColumnGroup = {
  name: string;
  fields: Set<string>;
  hasConflictingValues: boolean;
};

export class DdtExportColumnPlanner {
  private readonly groups = new Map<string, ExportColumnGroup>();

  constructor() {
    for (const name of ["CaseID", "srNum"]) {
      this.groups.set(normalizedColumnName(name), {
        name,
        fields: new Set(),
        hasConflictingValues: false,
      });
    }
  }

  add(row: CaseStepData): void {
    const valuesByColumn = new Map<string, CellValue>();
    for (const [field, value] of Object.entries(row)) {
      const normalizedName = normalizedColumnName(field);
      let group = this.groups.get(normalizedName);
      if (!group) {
        group = { name: field.trim(), fields: new Set(), hasConflictingValues: false };
        this.groups.set(normalizedName, group);
      }
      group.fields.add(field);
      if (valuesByColumn.has(normalizedName) && valuesByColumn.get(normalizedName) !== value) {
        group.hasConflictingValues = true;
      }
      valuesByColumn.set(normalizedName, value);
    }
  }

  build() {
    const columns = [...this.groups.values()].map((group) => group.name);
    // Reserve every original column before allocating suffixes, including fields discovered later.
    const usedNames = new Set(this.groups.keys());
    const headerByField = new Map<string, string>();
    for (const group of this.groups.values()) {
      const primaryField = group.fields.has(group.name)
        ? group.name
        : group.fields.values().next().value;
      for (const field of group.fields) {
        if (!group.hasConflictingValues || field === primaryField) {
          headerByField.set(field, group.name);
          continue;
        }
        // Same-row aliases with different values must remain separate throughout the sheet.
        const header = availableColumnName(field.trim(), 2, usedNames);
        usedNames.add(normalizedColumnName(header));
        columns.push(header);
        headerByField.set(field, header);
      }
    }
    return { columns, headerByField };
  }
}

function exportSheetColumns(rows: readonly CaseStepData[]) {
  const planner = new DdtExportColumnPlanner();
  for (const row of rows) planner.add(row);
  return planner.build();
}

export function buildDdtExportSheets(rows: CaseData[]) {
  if (!rows.length) throw new Error("没有符合条件的用例可导出");

  const sheets: Array<{
    name: string;
    columns: Array<{ name: string; width: number; hidden: boolean }>;
    rows: CaseStepData[];
  }> = [];
  const appendSheet = (sheetRows: CaseStepData[], sheetName: string) => {
    const { columns, headerByField } = exportSheetColumns(sheetRows);
    const normalizedRows = sheetRows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([field, value]) => [headerByField.get(field)!, value]),
      ),
    );
    sheets.push({
      name: sheetName,
      rows: normalizedRows,
      columns: columns.map((column) => ({
        name: column,
        width: Math.min(Math.max(column.length + 2, 14), 42),
        hidden: column === EXPORTED_STEP_PRESENT_COLUMN,
      })),
    });
  };

  const standardRows = rows.filter((row) => !isJourneyCase(row));
  if (standardRows.length) {
    appendSheet(
      standardRows.map(
        (row) =>
          Object.fromEntries(
            Object.entries(row).filter(([, value]) => {
              return value === null || ["string", "number", "boolean"].includes(typeof value);
            }),
          ) as CaseStepData,
      ),
      "data",
    );
  }

  const journeyRows = rows.filter(isJourneyCase);
  const stepNames = [...new Set(journeyRows.flatMap((row) => ddtStepNames(row)))].sort(
    (left, right) => Number(left.slice(4)) - Number(right.slice(4)),
  );
  for (const stepName of stepNames) {
    const hasMissingStep = journeyRows.some((row) => !getJourneySteps(row)?.[stepName]);
    appendSheet(
      journeyRows.map((row) => {
        const step = getJourneySteps(row)?.[stepName];
        if (!hasMissingStep) return step!;
        return step
          ? { ...step, [EXPORTED_STEP_PRESENT_COLUMN]: true }
          : {
              CaseID: String(getCaseCell(row, "CaseID") ?? ""),
              srNum: String(getCaseCell(row, "srNum") ?? ""),
              [EXPORTED_STEP_PRESENT_COLUMN]: false,
            };
      }),
      stepName,
    );
  }

  return sheets;
}

export function buildExportWorkbook(rows: CaseData[]) {
  const workbook = XLSX.utils.book_new();
  for (const definition of buildDdtExportSheets(rows)) {
    const sheet = XLSX.utils.json_to_sheet(definition.rows, {
      header: definition.columns.map((column) => column.name),
    });
    sheet["!autofilter"] = { ref: sheet["!ref"] ?? "A1" };
    sheet["!cols"] = definition.columns.map((column) => ({
      wch: column.width,
      hidden: column.hidden,
    }));
    XLSX.utils.book_append_sheet(workbook, sheet, definition.name);
  }
  return XLSX.write(workbook, {
    type: "buffer",
    bookType: "xlsx",
    compression: true,
  }) as Buffer;
}
