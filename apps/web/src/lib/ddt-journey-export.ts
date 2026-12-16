import "server-only";

import { setImmediate } from "node:timers/promises";
import { Zip, ZipPassThrough } from "fflate";
import { ddtJourneyWorkbookName } from "@autoforge/ddt-import";
import {
  DomainError,
  ddtCaseCell,
  ddtCommonFields,
  ddtJourneySteps,
  ddtStepNames,
  type DdtCaseData,
} from "@autoforge/domain";
import { assertDdtExportFields } from "./ddt-export-file";
import { buildStyledDdtExportWorkbook } from "./ddt-export-xlsx";
import { openTemporaryExportFile } from "./export-temporary-file";

/** XLSX entries are already compressed. Keep one workbook in memory and stream the ZIP to disk. */
export async function prepareDdtJourneyExport(
  pages: AsyncIterable<DdtCaseData[]>,
  signal: AbortSignal,
  directory: string,
) {
  const file = await openTemporaryExportFile(directory);
  let output: Uint8Array[] = [];
  let entryCount = 0;
  let sizeBytes = 0;
  const archive = new Zip((error, bytes) => {
    if (error) throw error;
    output.push(bytes);
  });
  async function flush() {
    signal.throwIfAborted();
    for (const bytes of output) {
      sizeBytes += bytes.byteLength;
      if (sizeBytes > 0xffffffff)
        throw new DomainError(
          "EXPORT_ARCHIVE_TOO_LARGE",
          "用户旅程压缩包超过 4 GiB，请缩小导出范围。",
        );
      await file.writeFile(bytes);
    }
    output = [];
  }
  try {
    for await (const page of pages) {
      for (const row of page) {
        signal.throwIfAborted();
        if (++entryCount > 65_535)
          throw new DomainError(
            "EXPORT_ARCHIVE_TOO_LARGE",
            "表格数量超过 ZIP 上限，请缩小导出范围。",
          );
        const caseId = String(ddtCaseCell(row, "CaseID") ?? "");
        const steps = ddtJourneySteps(row);
        if (!steps) throw new DomainError("EXPORT_DATA_INVALID", `用例“${caseId}”缺少旅程步骤。`);
        let name: string;
        try {
          name = ddtJourneyWorkbookName(caseId);
        } catch (cause) {
          throw new DomainError("EXPORT_DATA_INVALID", `用例“${caseId}”的名称无法用作文件名。`, {
            cause,
          });
        }
        const fields = {
          ...ddtCommonFields(row),
          ...Object.fromEntries(
            ddtStepNames(row).flatMap((step) =>
              Object.entries(steps[step]!).map(([field, value]) => [
                `${step.toUpperCase()}_${field}`,
                value,
              ]),
            ),
          ),
        };
        assertDdtExportFields(fields, caseId);
        const content = await buildStyledDdtExportWorkbook([fields]);
        const entry = new ZipPassThrough(name);
        archive.add(entry);
        entry.push(content, true);
        await flush();
        await setImmediate(undefined, { signal });
      }
    }
    if (!entryCount)
      throw new DomainError("DDT_SELECTION_REQUIRED", "没有符合条件的用户旅程可导出。");
    archive.end();
    await flush();
    return { file, sizeBytes };
  } catch (error) {
    archive.terminate();
    await file.close();
    throw error;
  }
}
