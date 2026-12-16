import * as XLSX from "xlsx";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { parseDdtUpload } from "../src";

function workbook(rows: unknown[][], sheet = "data", bookType: "xlsx" | "xls" = "xlsx"): Buffer {
  const result = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(result, XLSX.utils.aoa_to_sheet(rows), sheet);
  return XLSX.write(result, { bookType, type: "buffer" }) as Buffer;
}

function parse(content: Uint8Array, caseKind: "journey" | "standard", fileName = "登录旅程.xlsx") {
  return parseDdtUpload({ content, caseKind, fileName, mediaType: "application/octet-stream" });
}

describe("dedicated DDT journey spreadsheets", () => {
  it.each(["xlsx", "xls"] as const)(
    "uses the shared CaseId to import each %s data row as a separate journey",
    async (extension) => {
      const content = workbook(
        [
          [
            "CaseId",
            "CaseName",
            "srNum",
            "环境",
            "STEP2_result",
            "step1_login",
            "STEP1_login",
            "STEP3_retries",
          ],
          ["登录/内网", "内网登录", "AUTH", "内网", "OK", "", "演示用户", 0],
          ["外网登录", "", "AUTH-EXT", "外网", "DENIED", "", "访客", ""],
          ["", "", "", "", "", "", "", ""],
        ],
        "data",
        extension,
      );
      const [file] = await parse(content, "journey", `登录旅程.${extension}`);
      expect(file!.errorSummary).toBeUndefined();
      expect(file!.rows).toEqual([
        {
          CaseID: "登录/内网",
          CaseName: "内网登录",
          srNum: "AUTH",
          环境: "内网",
          用户旅程: {
            step1: { CaseID: "登录/内网", srNum: "AUTH", login: "演示用户" },
            step2: { CaseID: "登录/内网", srNum: "AUTH", result: "OK" },
            step3: { CaseID: "登录/内网", srNum: "AUTH", retries: "0" },
          },
        },
        {
          CaseID: "外网登录",
          srNum: "AUTH-EXT",
          环境: "外网",
          用户旅程: {
            step1: { CaseID: "外网登录", srNum: "AUTH-EXT", login: "访客" },
            step2: { CaseID: "外网登录", srNum: "AUTH-EXT", result: "DENIED" },
            step3: { CaseID: "外网登录", srNum: "AUTH-EXT" },
          },
        },
      ]);
    },
  );

  it("resolves the workbook's duplicate columns before grouping steps", async () => {
    const [file] = await parse(
      workbook([
        ["CaseId", "STEP1_value", "STEP1_value"],
        ["case-a", "a", "b"],
      ]),
      "journey",
    );
    expect(file!.columnConflicts).toHaveLength(1);
    expect(file!.rows).toEqual([]);
  });

  it("uses the shared CaseId across ZIP entries and falls back to it when no SR is supplied", async () => {
    const content = zipSync({
      "region-a/用例.xlsx": workbook([
        ["CaseId", "STEP1_value"],
        ["支付", "支付"],
        ["支付/退款", "退款"],
      ]),
      "region-b/用例.xlsx": workbook([
        ["CaseID", "STEP1_SRID", "STEP1_value"],
        ["确认", "PAYMENT", "确认"],
      ]),
    });
    const files = await parse(content, "journey", "journeys.zip");
    expect(files.flatMap((file) => file.rows)).toMatchObject([
      { CaseID: "支付", srNum: "支付" },
      { CaseID: "支付/退款", srNum: "支付/退款" },
      { CaseID: "确认", srNum: "PAYMENT" },
    ]);
    const standardFiles = await parse(content, "standard", "journeys.zip");
    expect(standardFiles.every((file) => file.rows.length === 0)).toBe(true);
  });

  it("rejects mixed or legacy formats through the dedicated management inputs", async () => {
    const standard = workbook([
      ["CaseID", "srNum"],
      ["CASE", "AUTH"],
    ]);
    const legacy = workbook(
      [
        ["CaseID", "srNum"],
        ["CASE", "AUTH"],
      ],
      "step1",
    );
    const journey = workbook([
      ["CaseId", "STEP1_login"],
      ["one", "test"],
    ]);
    await expect(parse(journey, "standard")).resolves.toMatchObject([
      { rows: [], errorSummary: expect.stringContaining("请在 DDT 用户旅程用例中导入") },
    ]);
    await expect(parse(standard, "journey")).resolves.toMatchObject([
      { rows: [], errorSummary: expect.stringContaining("步骤列") },
    ]);
    await expect(parse(legacy, "journey")).resolves.toMatchObject([
      { rows: [], errorSummary: expect.stringContaining("data Sheet") },
    ]);
  });

  it.each([
    {
      rows: [
        ["STEP1_CaseId", "STEP1_login"],
        ["step-only", "test"],
      ],
      error: "缺少必需列 CaseID",
    },
    {
      rows: [
        ["CaseId", "STEP1_login"],
        ["one", "test"],
        [" ", "guest"],
      ],
      error: "第 3 行的 CaseID 为空",
    },
    {
      rows: [
        ["CaseId", "STEP1_login"],
        ["Case-A", "test"],
        ["case-a", "guest"],
      ],
      error: "CaseID “case-a”在 data Sheet 中重复",
    },
  ])("rejects an invalid shared CaseId with $error", async ({ rows, error }) => {
    await expect(parse(workbook(rows), "journey")).resolves.toMatchObject([
      { rows: [], errorSummary: expect.stringContaining(error) },
    ]);
  });
});
